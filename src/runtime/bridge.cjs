'use strict';
const http = require('node:http');
const https = require('node:https');
const crypto = require('node:crypto');
const wire = require('../protocol/wire.cjs');
const { augmentCatalog, collectNativeModels, collectAllowedUids } = require('../catalog.cjs');
const { createForwardAgent } = require('./upstream-proxy.cjs');
// Own uids are the only place this marker appears in a catalog payload, so a
// byte scan of the decoded body counts exactly what the old tree walk counted
// (measured equal: 207 on a 902KB GetCliModelConfigs body) at 0.31ms instead of
// 244ms — and this runs twice before the response is written.
const OWN_MARKER = Buffer.from('dfbyok-');
function countOwn(value) {
  if (Buffer.isBuffer(value)) {
    let count = 0, index = 0;
    while ((index = value.indexOf(OWN_MARKER, index)) !== -1) { count++; index += OWN_MARKER.length; }
    return count;
  }
  if (typeof value === 'string') return /^(?:fusion-)?dfbyok-/.test(value) ? 1 : 0;
  if (value && typeof value === 'object') return Object.values(value).reduce((n, v) => n + countOwn(v), 0);
  return 0;
}
const authFingerprint = headers => {
  const raw = headers?.authorization || headers?.['x-api-key'] || '';
  return raw ? crypto.createHash('sha256').update(String(raw)).digest('hex').slice(0, 12) : 'none';
};
// 原生条目按 uid 前缀（第一个 '-' 之前）计数后输出；只出计数，不落 uid 本身。
const familyHistogram = entries => {
  const counts = new Map();
  for (const entry of entries || []) {
    const uid = typeof entry?.uid === 'string' ? entry.uid : '';
    const family = /^[a-z]/.test(uid) ? uid.split('-')[0] : 'other';
    counts.set(family, (counts.get(family) || 0) + 1);
  }
  return Object.fromEntries([...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 12));
};
const CATALOG = /^\/exa\.(?:language_server_pb\.LanguageServerService|api_server_pb\.ApiServerService|seat_management_pb\.SeatManagementService)\/(?:GetUserStatus|GetCliModelConfigs|GetCascadeModelConfigs)(?:ForSite)?$|^\/exa\.seat_management_pb\.SeatManagementService\/GetCliTeamSettings$/;
// Catalog-like RPCs the whitelist does not know still forward untouched — but
// each method name is reported once per bridge so an upgrade that adds a model
// surface shows up in the persisted record instead of silently dropping BYOK.
const RPC_PATH = /^\/exa\.[a-z_]+\.[A-Za-z]+Service\/[A-Za-z]+$/;
const CATALOG_LIKE = /(?:Model|Models|ModelConfig|ModelConfigs|Catalog)/;
// Reviewed catalog-like RPCs that forward untouched by decision, not by
// omission: GetModelStatuses returns ModelStatusInfo badge hints
// (UNSPECIFIED/INFO/WARNING + message), not an availability allowlist, so a
// missing BYOK uid has no functional effect and nothing is reported.
const KNOWN_UNCHANGED = new Set(['GetModelStatuses']);
// Server-push RPCs (all long-lived pushes are Stream*/HandleStreaming*) sit
// idle between events by design, so no body idle limit applies to them: the
// response is piped straight through without buffering and a client close
// destroys the upstream, so an idle ceiling buys nothing and only kills
// legitimate streams (316 forward-timeout events over 3 days, ~30min cycle,
// all phase=body on StreamCascadePanelReactiveUpdates). `streamingIdleMs`
// remains an explicit override for injected timeouts. connect/headers stay fast.
const TEAM_SETTINGS_RPC = '/exa.seat_management_pb.SeatManagementService/GetCliTeamSettings';
const STREAMING_RPC = /\/exa\.[a-z_]+\.[A-Za-z]+Service\/(?:Stream[A-Za-z]*|HandleStreaming[A-Za-z]*)$/;
function cors(request) {
  const origin = request.headers.origin;
  return origin && /^(?:vscode-file:\/\/vscode-app|vscode-webview:\/\/[^/]+|https?:\/\/(?:[a-z0-9.-]+\.)?localhost(?::\d+)?)$/.test(origin)
    ? { 'access-control-allow-origin': origin, 'access-control-allow-credentials': 'true', vary: 'Origin' } : {};
}
async function collect(stream, limit = 64 * 1024 * 1024) {
  const chunks = []; let length = 0;
  for await (const chunk of stream) { length += chunk.length; if (length > limit) throw new Error('Message too large'); chunks.push(chunk); }
  return Buffer.concat(chunks, length);
}
function forward(request, response, target, { body, rpc = target.pathname, getCatalog, log = () => {}, onFusionStatus, onNativeModels, onAllowedUids, onEmitted, timeouts = {}, proxy } = {}) {
  const limits = { connect: 10000, headers: 120000, body: 120000 };
  for (const [key, name] of [[timeouts.connectMs, 'connect'], [timeouts.firstResponseMs, 'headers'], [timeouts.idleMs, 'body']]) {
    if (Number.isInteger(key) && key > 0 && key <= 2147483647) limits[name] = key;
  }
  const streamingIdle = Number.isInteger(timeouts.streamingIdleMs) && timeouts.streamingIdleMs > 0
    ? Math.min(timeouts.streamingIdleMs, 2147483647) : null;
  const bodyLimit = STREAMING_RPC.test(rpc) ? streamingIdle : limits.body;
  const drainLimit = Number.isSafeInteger(timeouts.drainMs) && timeouts.drainMs > 0
    ? Math.min(timeouts.drainMs, 600000) : 120000;
  const secure = target.protocol === 'https:';
  // The team-settings allowlist is a debounced streak on the receiving side,
  // so a failed request must be distinguishable from a quiet one: exactly one
  // notification per request — the parsed observation on success, null on any
  // failure — and only for this one RPC.
  const allowedTarget = rpc === TEAM_SETTINGS_RPC;
  let allowedNotified = false;
  const notifyAllowed = observation => {
    if (!allowedTarget || allowedNotified) return;
    allowedNotified = true;
    try { onAllowedUids?.(observation); } catch {}
  };
  let connectTimer, headersTimer, bodyTimer, drainTimer, connectSocket, connectListener, stopped = false;
  let blocked = false, upstreamEnded = false, finishing = false;
  function onDrain() {
    if (stopped || finishing || !blocked) return;
    blocked = false;
    clearTimeout(drainTimer);
    if (!upstreamEnded) armBody();
  }
  function onFinish() { stop(); }
  const dropConnectListeners = () => {
    if (connectSocket && connectListener) {
      connectSocket.removeListener('connect', connectListener);
      connectSocket.removeListener('secureConnect', connectListener);
      connectListener = null;
    }
  };
  const stop = () => {
    if (stopped) return;
    stopped = true;
    clearTimeout(connectTimer); clearTimeout(headersTimer); clearTimeout(bodyTimer); clearTimeout(drainTimer);
    dropConnectListeners();
    response.off('drain', onDrain);
    response.off('finish', onFinish);
    // Kills an in-flight CONNECT/TLS handshake too: the request-scoped agent
    // tracks its pending tunnel sockets and destroys them on destroy().
    requestAgent?.destroy?.();
  };
  const upstreamDone = () => {
    clearTimeout(connectTimer); clearTimeout(headersTimer); clearTimeout(bodyTimer);
    dropConnectListeners();
  };
  const armBody = () => {
    if (bodyLimit === null) return;
    if (stopped || upstreamEnded || blocked) return;
    clearTimeout(bodyTimer);
    bodyTimer = setTimeout(() => timedOut('body'), bodyLimit);
  };
  // Failure observability, added 2026-12-09 after a live egress outage read as
  // "the backend died": upstream failures used to write a bare 502 with zero
  // log lines. Exactly one failure event per request — a timeout already logs
  // `forward-timeout`, so `fail` stays quiet once that line exists. Only
  // enums and error codes are logged, never messages or payload fragments.
  let failed = false, timeoutLogged = false, lastErrorCode = null, connected = false;
  const captureError = error => { if (typeof error?.code === 'string') lastErrorCode = error.code; };
  const failurePhase = () => {
    if (!connected) return 'connect';
    if (!incoming) return 'headers';
    return response.headersSent ? 'stream' : 'body';
  };
  const timedOut = phase => {
    timeoutLogged = true;
    try { log('forward-timeout', { phase, rpc: rpc.split('/').pop() }); } catch {}
    fail();
  };
  let incoming;
  const fail = phase => {
    notifyAllowed(null);
    stop();
    incoming?.destroy();
    outbound?.destroy();
    if (failed) return;
    failed = true;
    if (response.destroyed || response.writableFinished) return;
    if (!timeoutLogged) {
      const settled = typeof phase === 'string' ? phase : failurePhase();
      try { log('forward-failed', { phase: settled, rpc: rpc.split('/').pop(), code: lastErrorCode || 'unknown' }); } catch {}
    }
    // Headers already flushed to the client means the response can no longer
    // become a clean 502: destroying it is what surfaces the truncation.
    if (response.headersSent) response.destroy();
    else { response.writeHead(502); response.end(); }
  };
  const failOnError = error => { captureError(error); fail(); };
  const headers = { ...request.headers, host: target.host };
  delete headers['proxy-connection'];
  // Proxy credentials authenticate to the CONNECT hop only; a client-supplied
  // header (or one smuggled into the request body path) must not reach the
  // upstream.
  delete headers['proxy-authorization'];
  if (body !== undefined) {
    headers['content-length'] = String(body.length);
    delete headers['transfer-encoding'];
  }
  let outbound, requestAgent;
  try {
    // Per request, per policy snapshot: policy swaps replace the compiled
    // object, so no socket can leak across two policies through this agent.
    requestAgent = createForwardAgent(target, proxy, { timeoutMs: limits.connect });
    outbound = (secure ? https : http).request(target, { method: request.method, headers, agent: requestAgent || undefined }, async upstream => {
    if (stopped) { upstream.destroy(); return; }
    incoming = upstream;
    clearTimeout(connectTimer); clearTimeout(headersTimer);
    armBody();
    upstream.on('data', armBody);
    upstream.on('pause', () => {
      if (stopped || finishing || !response.writableNeedDrain) return;
      clearTimeout(bodyTimer);
      if (!blocked) { blocked = true; drainTimer = setTimeout(() => timedOut('drain'), drainLimit); }
    });
    upstream.on('resume', armBody);
    upstream.on('end', () => { upstreamEnded = true; clearTimeout(bodyTimer); });
    response.on('drain', onDrain);
    response.on('finish', onFinish);
    upstream.on('error', failOnError);
    upstream.on('aborted', fail);
    upstream.on('close', () => { upstreamDone(); if (!upstream.complete) fail(); });
    if (!CATALOG.test(rpc) || upstream.statusCode !== 200 || !getCatalog) {
      if (allowedTarget) notifyAllowed(null);
      response.writeHead(upstream.statusCode, { ...upstream.headers, ...cors(request) }); upstream.pipe(response); return;
    }
    try {
      const original = await collect(upstream); let outgoing = original;
      const outgoingHeaders = { ...upstream.headers, ...cors(request) };
      try {
        const format = wire.decode(original, upstream.headers);
        const observed = collectNativeModels(format.data, { rpc, format });
        if (observed.length) try { onNativeModels?.(observed, { rpc }); } catch {}
        const observation = collectAllowedUids(format.data, { rpc, format });
        if (allowedTarget) notifyAllowed(observation);
        else if (observation) try { onAllowedUids?.(observation); } catch {}
        const catalog = getCatalog();
        try { onEmitted?.(catalog?.matrixUids); } catch {}
        // A skip means the payload went back untouched, which otherwise reads
        // exactly like "nothing to do". It rides on the `catalog` line, which is
        // logged for every response, so a shape that stops being recognized stays
        // visible instead of showing up once per process.
        let skipped;
        const augmented = augmentCatalog(format.data, { rpc, format, catalog, onFusionStatus,
          onSkip: code => { skipped ??= code; } });
        // Preserve transport gzip: a compressed upstream is re-compressed so
        // the rewritten catalog does not balloon on the wire. Per-message
        // compression (connect-content-encoding) stays flattened as before.
        outgoing = wire.encode(augmented, { ...format, compressed: false });
        if (!format.gzip) delete outgoingHeaders['content-encoding'];
        delete outgoingHeaders['connect-content-encoding'];
        delete outgoingHeaders['transfer-encoding']; outgoingHeaders['content-length'] = String(outgoing.length);
        log('catalog', { rpc: rpc.split('/').pop(), models: catalog.models.length, matrix: catalog.matrixUids?.size ?? 0, format: format.type, changed: !original.equals(outgoing), before: original.length, after: outgoing.length, keys: format.json ? Object.keys(format.data) : undefined, beforeOwn: countOwn(format.data), afterOwn: countOwn(augmented), auth: authFingerprint(request.headers), native: observed.length, families: familyHistogram(observed), allowedCount: observation?.uids?.length ?? -1, allowedKind: observation?.kind ?? null, ...(catalog.mirrorNativeAllowlist === true ? { mirror: catalog.nativeUids?.length ?? 0 } : {}), ...(skipped ? { skipped } : {}) });
      } catch { log('catalog-error', { code: 'catalog_transform_failed' }); notifyAllowed(null); }
      if (stopped) return;
      finishing = true;
      clearTimeout(bodyTimer); clearTimeout(drainTimer);
      drainTimer = setTimeout(() => timedOut('drain'), drainLimit);
      response.writeHead(upstream.statusCode, outgoingHeaders); response.end(outgoing);
    } catch { fail(); }
    });
  } catch { fail(); return; }
  outbound.on('socket', socket => {
    if (stopped) { socket.destroy?.(); return; }
    connectSocket = socket;
    connectListener = () => { connectListener = null; connected = true; clearTimeout(connectTimer); };
    const established = socket.connecting === false && (secure ? socket.authorized === true || outbound.reusedSocket === true : true);
    if (established) connectListener();
    else socket.once(secure ? 'secureConnect' : 'connect', connectListener);
  });
  outbound.on('error', failOnError);
  request.on('error', failOnError);
  request.on('aborted', fail);
  response.on('error', failOnError);
  response.on('close', () => { stop(); if (!response.writableFinished) { notifyAllowed(null); incoming?.destroy(); outbound.destroy(); } });
  connectTimer = setTimeout(() => timedOut('connect'), limits.connect);
  headersTimer = setTimeout(() => timedOut('headers'), limits.headers);
  if (body !== undefined) outbound.end(body); else request.pipe(outbound);
}
async function createLsBridge(originalPort, options) {
  const onActivity = options?.onActivity;
  const reported = new Set();
  const server = http.createServer((request, response) => {
    try { onActivity?.(); } catch {}
    if (request.method === 'OPTIONS') {
      response.writeHead(204, { ...cors(request), 'access-control-allow-methods': 'POST, GET, OPTIONS',
        'access-control-allow-headers': request.headers['access-control-request-headers'] || 'content-type,x-codeium-csrf-token,connect-protocol-version', 'access-control-max-age': '600' });
      response.end(); return;
    }
    // The renderer uses origin-form RPC paths. Never let an absolute URL turn
    // this per-window LS bridge into a proxy for another host.
    if (!request.url?.startsWith('/') || request.url.startsWith('//')) {
      response.writeHead(400); response.end(); return;
    }
    const rpc = request.url.split('?')[0];
    if (RPC_PATH.test(rpc) && !CATALOG.test(rpc)) {
      const method = rpc.split('/').pop();
      if (CATALOG_LIKE.test(method) && !KNOWN_UNCHANGED.has(method) && !reported.has(method)) {
        reported.add(method);
        try { options?.onUnknownCatalog?.(method); } catch {}
      }
    }
    forward(request, response, new URL('http://127.0.0.1:' + originalPort + request.url), options);
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  return { port: server.address().port, close: () => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }) };
}
module.exports = { createLsBridge, forward, collect };
