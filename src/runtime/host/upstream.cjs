'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { rootIdentity, controlFile } = require('../contract.cjs');
const { UPSTREAM_PROTOCOL } = require('../upstream-origin.cjs');
const { PORT } = require('../port.cjs');
const { isConnectionFailure } = require('./retry.cjs');
const { httpFetch } = require('./control-transport.cjs');
// Pushes the confirmed native upstream origin to the backend so forwarded RPCs
// follow the account's real upstream. Only the URL ever crosses this channel —
// credentials never do. A failure leaves the backend in its previous state; a
// cold backend therefore remains unable to forward rather than assuming SaaS.
// Connection-layer failures must reach the retry loop, so they are rethrown
// here instead of being flattened into 'unavailable'. The activation push lands
// exactly in the window where a freshly installed backend replaces the running
// one on the same port.
async function attempt({ root, origin, port = PORT, signal, request = httpFetch }) {
  const timeout = signal ? AbortSignal.any([signal, AbortSignal.timeout(4000)]) : AbortSignal.timeout(4000);
  const base = 'http://127.0.0.1:' + port;
  let health;
  try {
    const response = await request(base + '/health', { signal: timeout, redirect: 'error' });
    if (!response.ok) return { ok: false, reason: 'unavailable' };
    health = await response.json();
  } catch (error) {
    if (isConnectionFailure(error)) throw error;
    return { ok: false, reason: 'unavailable' };
  }
  const expected = rootIdentity(root);
  // `detail` is a stable enum for diagnosis — values never leave the process.
  // A foreign service/root is a real mismatch — never retryable. But the
  // instance pair (control file vs health) can disagree legitimately for the
  // few hundred ms a same-port handover takes, so that class is retriable.
  if (health.service !== expected.service || !health.instanceId) return { ok: false, reason: 'identity', detail: 'service' };
  if (health.rootId !== expected.rootId) return { ok: false, reason: 'identity', detail: 'root' };
  // An older backend cannot prove the explicit-origin gate, so it is unsupported.
  if (health.upstreamProtocol !== UPSTREAM_PROTOCOL) return { ok: false, reason: 'unsupported' };
  let control;
  try { control = JSON.parse(fs.readFileSync(controlFile(root), 'utf8')); } catch { return { ok: false, reason: 'identity', detail: 'control', retriable: true }; }
  if (control.rootId !== health.rootId) return { ok: false, reason: 'identity', detail: 'root' };
  if (control.instanceId !== health.instanceId) return { ok: false, reason: 'identity', detail: 'instance', retriable: true };
  if (!/^[a-f0-9]{64}$/.test(control.sourceId || '') || !/^[a-f0-9]{64}$/.test(health.sourceId || '') ||
      control.sourceId !== health.sourceId) return { ok: false, reason: 'identity', detail: 'source', retriable: true };
  if (!/^[a-f0-9]{64}$/.test(control.token || '')) return { ok: false, reason: 'identity', detail: 'token', retriable: true };
  try {
    const response = await request(base + '/_runtime/upstream', {
      method: 'POST', signal: timeout, redirect: 'error',
      headers: { authorization: 'Bearer ' + control.token, 'content-type': 'application/json' },
      body: JSON.stringify({ origin: origin ?? null }),
    });
    if (!response.ok) return { ok: false, reason: response.status === 400 ? 'invalid' : 'rejected' };
    const result = await response.json();
    if (result.instanceId !== health.instanceId) return { ok: false, reason: 'identity', detail: 'post-instance', retriable: true };
    return { ok: true, custom: result.custom === true };
  } catch (error) {
    if (isConnectionFailure(error)) throw error;
    return { ok: false, reason: 'unavailable' };
  }
}
const RETRY_PAUSES = [100, 250, 500];
function wait(ms, signal) {
  return new Promise(resolve => {
    if (signal?.aborted) { resolve(); return; }
    let timer;
    const done = () => { clearTimeout(timer); signal?.removeEventListener('abort', done); resolve(); };
    timer = setTimeout(done, ms);
    signal?.addEventListener('abort', done, { once: true });
  });
}
async function pushUpstream(options) {
  let result;
  for (let index = 0; index <= RETRY_PAUSES.length; index++) {
    // Never start another attempt for an aborted caller — the pause between
    // attempts is exactly where a superseding trigger lands.
    if (options.signal?.aborted) { result ??= { ok: false, reason: 'unavailable' }; break; }
    try { result = await attempt(options); }
    catch (error) {
      const code = error?.cause?.code ?? error?.code;
      if (index === RETRY_PAUSES.length || options.signal?.aborted) { result = { ok: false, reason: 'unavailable', code: String(code) }; break; }
      await wait(RETRY_PAUSES[index], options.signal);
      continue;
    }
    // A retriable identity mismatch is the same handover race as a dead socket:
    // the health answer arrived, it just described the old instance. It shares
    // the same bounded pauses — four attempts total.
    if (!result?.retriable || index === RETRY_PAUSES.length || options.signal?.aborted) break;
    await wait(RETRY_PAUSES[index], options.signal);
  }
  // `retriable` is internal control flow only — it must never reach the log or
  // the receipt, so strip it explicitly rather than relying on the shape.
  if (result) {
    delete result.retriable;
    // `source` is a caller-supplied enum (currently auth-status), safe to keep.
    if (typeof options?.source === 'string') result.source = options.source;
  }
  // The host's own log line goes to the extension output channel, which is never
  // persisted, so a later reader cannot tell whether a push happened at all.
  // Record the outcome in a receipt next to the control file: same payload rules
  // as the log — the boolean and the reason only, never the origin.
  try {
    fs.writeFileSync(path.join(options.root, 'upstream-push.json'),
      JSON.stringify({ at: new Date().toISOString(), ...result }));
  } catch {}
  return result;
}
module.exports = { pushUpstream, httpFetch };
