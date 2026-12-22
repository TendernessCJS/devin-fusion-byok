'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const actualBackend = require('../src/runtime/backend.cjs');
const { controlFile } = require('../src/runtime/contract.cjs');
const { runtimeIdentity } = require('../src/runtime/source-identity.cjs');
const { PORT } = require('../src/runtime/port.cjs');
const { resolveUpstreamOrigin } = require('../src/runtime/upstream-origin.cjs');
const { collect } = require('../src/runtime/forward.cjs');
const { buildCatalog, augmentCatalog } = require('../src/catalog.cjs');
const wire = require('../src/protocol/wire.cjs');
const http = require('node:http');
const net = require('node:net');
const API = '/exa.api_server_pb.ApiServerService/';

test('same-version Anthropic adapter changes invalidate the runtime source identity', () => {
  const filename = path.resolve(__dirname, '../src/runtime/source-identity.cjs');
  const realRequire = createRequire(filename);
  let adapterChanged = false;
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), {
    module, exports: module.exports, __dirname: path.dirname(filename), process,
    require(name) {
      if (name === 'node:fs') return { ...fs, readFileSync(file, ...options) {
        const original = fs.readFileSync(file, ...options);
        return adapterChanged && path.resolve(file) === path.resolve(__dirname, '../src/protocol/anthropic.cjs')
          ? Buffer.concat([Buffer.from(original), Buffer.from('\n// synthetic adapter change\n')]) : original;
      } };
      return realRequire(name);
    },
  }, { filename });
  const loaded = module.exports.runtimeIdentity('/synthetic-runtime-root');
  adapterChanged = true;
  assert.notEqual(module.exports.runtimeIdentity('/synthetic-runtime-root', true).sourceId, loaded.sourceId);
  assert.equal(module.exports.runtimeIdentity('/synthetic-runtime-root').sourceId, loaded.sourceId);
});

async function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'devin-backend-test-'));
  // The retired preset list selected these natives; a role inclusion is the
  // current spelling of the same intent.
  const config = { providers: [{ id: 'test', name: 'Test', models: [{ id: 'model', label: 'Model' }] }], sidekicks: [{ nativeUid: 'swe-2-max', label: 'SWE-2 Max' }],
    roleInclusions: { lead: [], sidekick: ['swe-2-max', 'gpt-5-6-luna-high', 'swe-odd'].map(uid => ({ nativeUid: uid })) } };
  fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify(config));
  const forwarded = [], chats = [], logs = [];
  const held = new Map();
  let hold = false;
  let natives = null;
  let forwardHook;
  const filename = path.resolve(__dirname, '../src/runtime/backend.cjs');
  const realRequire = createRequire(filename);
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), {
    module, exports: module.exports, __dirname: path.dirname(filename),
    process, Buffer, URL, AbortController, setTimeout, clearTimeout,
    require(name) {
      if (name === './forward.cjs') return {
        collect,
        async forward(req, res, target, options) {
          const body = options.body ?? await collect(req);
          forwarded.push({ target: target.href, body });
          forwardHook?.(req, options);
          if (natives && /ModelConfigs|GetUserStatus/.test(req.url)) options.onNativeModels?.(natives, { rpc: req.url });
          if (hold) held.set(req.url, res);
          else { res.writeHead(200, { 'content-type': 'text/plain' }); res.end('official'); }
        },
      };
      if (name === '../protocol/inference.cjs') return { serveChat: async ({ route, res }) => { chats.push(route); res.end('custom'); } };
      return realRequire(name);
    },
  }, { filename });
  const backend = await module.exports.startBackend({ initialProxy: { httpProxy: '', httpsProxy: '', noProxy: [] }, initialUpstream: null, root, port: 0, log: (...event) => logs.push(event) });
  const base = 'http://127.0.0.1:' + backend.port;
  t.after(async () => {
    for (const res of held.values()) res.end();
    await backend.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const health = () => fetch(base + '/health').then(r => r.json());
  const control = () => JSON.parse(fs.readFileSync(controlFile(root), 'utf8'));
  const shutdown = (token = control().token) => fetch(base + '/_runtime/shutdown', { method: 'POST', headers: { authorization: 'Bearer ' + token } });
  return { root, config, backend, base, health, control, shutdown, forwarded, chats, logs, held,
    setHold: value => { hold = value; }, setNatives: value => { natives = value; },
    setForwardHook: value => { forwardHook = value; } };
}

test('runtime health exposes ownership and source identity without exposing its private control token', async t => {
  const f = await fixture(t);
  const health = await f.health();
  const control = f.control();
  assert.equal(health.service, 'devin-fusion-byok');
  assert.equal(health.rootId, runtimeIdentity(f.root).rootId);
  assert.match(health.sourceId, /^[a-f0-9]{64}$/);
  assert.equal(health.managementProtocol, 1);
  assert.equal(health.activeRequests, 0);
  assert.equal(health.instanceId, control.instanceId);
  const ready = f.logs.find(([event]) => event === 'ready');
  assert.equal(ready?.[2], health.instanceId, 'runtime log events carry the owning backend instance as their third callback argument');
  assert.match(control.token, /^[a-f0-9]{64}$/);
  assert.ok(!JSON.stringify(health).includes(control.token));
  assert.ok(!JSON.stringify(f.logs).includes(control.token));
  assert.equal(fs.statSync(controlFile(f.root)).mode & 0o777, 0o600);
  assert.equal((await f.shutdown('wrong-token')).status, 403);
  assert.equal((await f.health()).draining, false);
});

test('monitor is authenticated, origin-blocked, and client validates runtime identity', async t => {
  const f = await fixture(t);
  const endpoint = f.base + '/_runtime/monitor';
  assert.equal((await fetch(endpoint)).status, 403);
  const headers = { authorization: 'Bearer ' + f.control().token };
  assert.equal((await fetch(endpoint, { headers: { ...headers, origin: 'https://example.com' } })).status, 403);
  const data = await (await fetch(endpoint, { headers })).json();
  assert.equal(data.snapshot.version, 1); assert.equal(data.snapshot.records.length, 0);
  assert.ok(!JSON.stringify(data).includes(f.control().token));
  const { readMonitor } = require('../src/runtime/host/monitor-client.cjs');
  const result = await readMonitor({ root: f.root, port: f.backend.port });
  assert.equal(result.status, 'ready'); assert.equal(result.snapshot.summary.requests, 0);
  await assert.rejects(readMonitor({ root: f.root + '-wrong', port: f.backend.port }), /identity/);
});

test('readMonitor retries once on connection-level failures', async t => {
  const f = await fixture(t);
  const { readMonitor } = require('../src/runtime/host/monitor-client.cjs');
  let calls = 0;
  const request = (url, options) => {
    calls += 1;
    if (calls === 1) { const error = new TypeError('fetch failed'); error.cause = { code: 'ECONNRESET' }; return Promise.reject(error); }
    return fetch(url, options);
  };
  const result = await readMonitor({ root: f.root, port: f.backend.port, request });
  assert.equal(result.status, 'ready');
  assert.equal(calls, 3, 'the first attempt dies on /health; the retry issues /health and /_runtime/monitor');
});

test('safe shutdown refuses active RPCs and stops only after the complete response', async t => {
  const f = await fixture(t);
  f.setHold(true);
  const rpc = '/exa.seat_management_pb.SeatManagementService/GetCliTeamSettings';
  const inflight = fetch(f.base + rpc, { method: 'POST', body: 'native' });
  while (!f.held.has(rpc)) await new Promise(resolve => setImmediate(resolve));
  assert.equal((await f.health()).activeRequests, 1);
  assert.equal((await f.shutdown()).status, 409);
  assert.equal((await f.health()).draining, false);
  f.held.get(rpc).end('completed'); f.held.delete(rpc);
  assert.equal(await (await inflight).text(), 'completed');
  assert.equal((await f.health()).activeRequests, 0);
  assert.equal((await f.shutdown()).status, 200);
  await f.backend.stopped;
  assert.equal(fs.existsSync(controlFile(f.root)), false);
});

test('public-origin control calls cannot stop the daemon even with a valid token', async t => {
  const f = await fixture(t);
  const response = await fetch(f.base + '/_runtime/shutdown', { method: 'POST', headers: {
    origin: 'https://example.com', authorization: 'Bearer ' + f.control().token,
  } });
  assert.equal(response.status, 403);
  assert.equal((await f.health()).draining, false);
});

test('a second startup on the same port cannot overwrite the running runtime control file', async t => {
  const f = await fixture(t);
  const previous = fs.readFileSync(controlFile(f.root), 'utf8');
  await assert.rejects(actualBackend.startBackend({ initialProxy: { httpProxy: '', httpsProxy: '', noProxy: [] }, initialUpstream: null, root: f.root, port: f.backend.port }), { code: 'EADDRINUSE' });
  assert.equal(fs.readFileSync(controlFile(f.root), 'utf8'), previous);
});

test('native model requests, unknown model IDs and wrong RPC services never select a custom provider', async t => {
  const f = await fixture(t);
  for (const [rpc, modelUid] of [[API + 'GetChatMessage?keep=1', 'swe-2-max'], [API + 'GetChatMessage', '__proto__'], ['/exa.other_pb.OtherService/GetChatMessage', Object.keys(buildCatalog(f.config).routes)[0]]]) {
    const body = JSON.stringify({ modelUid, messages: [] });
    const response = await fetch(f.base + rpc, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
    assert.equal(await response.text(), 'official');
    assert.equal(f.forwarded.at(-1).body.toString(), body);
    assert.equal(f.forwarded.at(-1).target, 'https://server.codeium.com' + rpc);
  }
  assert.deepEqual(f.chats, []);
});

test('forwarded catalog logs carry the client peer port', async t => {
  const f = await fixture(t);
  // The real forward emits `catalog` through the log handle it is handed; here the
  // stub drives the same handle so the test sees exactly what the wrapper adds.
  f.setForwardHook((req, options) => options.log('catalog', { rpc: req.url.split('/').pop() }));
  const rpc = '/exa.seat_management_pb.SeatManagementService/GetUserStatus';
  let localPort;
  await new Promise((resolve, reject) => {
    const req = http.request(f.base + rpc, { method: 'POST' }, res => {
      res.resume();
      res.on('end', resolve);
    });
    req.on('socket', socket => {
      if (!socket.connecting) localPort = socket.localPort;
      else socket.once('connect', () => { localPort = socket.localPort; });
    });
    req.on('error', reject);
    req.end('probe');
  });
  const entries = f.logs.filter(([event]) => event === 'catalog').map(([, fields]) => fields);
  assert.ok(entries.length, 'the forwarded request produced a catalog log line');
  assert.ok(Number.isInteger(entries.at(-1).peerPort), 'peerPort is an integer');
  assert.equal(entries.at(-1).peerPort, localPort, 'peerPort identifies the connecting client socket');
});

test('native-chat census logs omit peerPort even on a live client socket', async t => {
  const f = await fixture(t);
  // The same request emits a `catalog` line as the positive control: it must still
  // carry peerPort, which proves the socket was live when the census line was written.
  f.setForwardHook((req, options) => {
    if (req.url !== API + 'GetChatMessage') return;
    options.log('catalog', { rpc: 'GetChatMessage' });
    options.log('native-chat', { rpc: 'GetChatMessage', status: 200, durationMs: 1 });
  });
  let localPort;
  await new Promise((resolve, reject) => {
    const req = http.request(f.base + API + 'GetChatMessage', { method: 'POST', headers: { 'content-type': 'application/json' } }, res => {
      res.resume();
      res.on('end', resolve);
    });
    req.on('socket', socket => {
      if (!socket.connecting) localPort = socket.localPort;
      else socket.once('connect', () => { localPort = socket.localPort; });
    });
    req.on('error', reject);
    req.end(JSON.stringify({ modelUid: 'swe-2-max', messages: [] }));
  });
  assert.ok(Number.isInteger(localPort), 'the fixture used a connected client socket');
  const control = f.logs.find(([event]) => event === 'catalog');
  assert.equal(control?.[1]?.peerPort, localPort, 'the control line proves the socket was live at log time');
  const logged = f.logs.find(([event]) => event === 'native-chat');
  assert.ok(logged, 'the passthrough produced a native-chat census line');
  const entry = { time: new Date().toISOString(), event: logged[0], ...logged[1], instanceId: logged[2] };
  assert.deepEqual(Object.keys(entry).sort(), ['durationMs', 'event', 'instanceId', 'rpc', 'status', 'time']);
  assert.equal('peerPort' in entry, false);
});

test('disabled configuration forwards even an otherwise valid custom model to the native backend', async t => {
  const f = await fixture(t);
  const modelUid = Object.keys(buildCatalog(f.config).routes)[0];
  f.config.enabled = false;
  fs.writeFileSync(path.join(f.root, 'config.json'), JSON.stringify(f.config));
  const response = await fetch(f.base + API + 'GetChatMessage', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ modelUid }) });
  assert.equal(await response.text(), 'official');
  assert.deepEqual(f.chats, []);
});

test('known custom model requests use their exact provider route', async t => {
  const f = await fixture(t);
  const modelUid = Object.keys(buildCatalog(f.config).routes)[0];
  const response = await fetch(f.base + API + 'GetChatMessage', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ modelUid }) });
  assert.equal(await response.text(), 'custom');
  assert.equal(f.chats.length, 1);
  assert.equal(f.chats[0].uid, modelUid);
  assert.deepEqual(f.forwarded, []);
});

test('an own plain model is listed, allowed and callable standalone against a third-party endpoint', async t => {
  const calls = [];
  const sse = 'data: {"choices":[{"index":0,"delta":{"content":"standalone-ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n';
  const provider = http.createServer(async (req, res) => {
    calls.push({ url: req.url, authorization: req.headers.authorization, body: JSON.parse((await collect(req)).toString()) });
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(sse);
  });
  await new Promise(resolve => provider.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { provider.close(resolve); provider.closeAllConnections(); }));
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'devin-backend-standalone-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const config = { providers: [{ id: 'third', name: 'Third', baseUrl: `http://127.0.0.1:${provider.address().port}/v1`,
    apiFormat: 'openai', apiKey: 'fixture-provider-key', models: [{ id: 'standalone-model', label: 'Standalone' }, { id: 'peer-model', label: 'Peer' }] }],
    sidekicks: [{ providerId: 'third', model: 'standalone-model' }] };
  fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify(config));
  const backend = await actualBackend.startBackend({ initialProxy: { httpProxy: '', httpsProxy: '', noProxy: [] }, initialUpstream: null, root, port: 0 });
  t.after(() => backend.close());
  const catalog = buildCatalog(config);
  const own = Object.keys(catalog.routes)[0];
  assert.match(own, /^dfbyok-/);
  const proto = { json: false, type: 'application/proto', framed: false };
  const allowed = augmentCatalog(wire.s(7, 'native-gpt'), { rpc: '/exa.seat_management_pb.SeatManagementService/GetCliTeamSettings', format: proto, catalog });
  const uids = wire.parseFields(allowed).filter(field => field.number === 7).map(field => field.value.toString());
  assert.equal(uids[0], 'native-gpt');
  assert.ok(uids.includes(own));
  const mirrored = Object.values(catalog.fusions);
  assert.equal(mirrored.length, 2, 'the two BYOK cross pairs are mirrored even without any native observation');
  assert.ok(mirrored.every(fusion => fusion.leadUid !== fusion.sidekickUid), 'same-family pairs are never emitted');
  const ownFusion = mirrored.find(fusion => fusion.leadUid === own);
  assert.ok(ownFusion);
  const lockedNative = Buffer.concat([wire.s(1, 'Fusion (Locked)'), wire.s(22, 'fusion-official-locked'), wire.v(4, 1), wire.m(32, wire.v(1, 1))]);
  const listed = augmentCatalog(wire.m(1, lockedNative), { rpc: API + 'GetCliModelConfigs', format: proto, catalog });
  const entries = wire.parseFields(listed).filter(field => field.number === 1 && field.wire === 2).map(field => field.value);
  const mirroredUids = new Set(mirrored.map(fusion => fusion.uid));
  assert.deepEqual(entries.slice(0, 2).map(entry => wire.str(entry, 22)).sort(), [...mirroredUids].sort(), 'mirrored combinations lead the list');
  assert.equal(wire.str(entries[2], 22), own);
  assert.equal(wire.str(entries.at(-1), 22), 'fusion-official-locked');
  assert.equal(wire.num(entries.at(-1), 4), 1);
  const response = await fetch('http://127.0.0.1:' + backend.port + API + 'GetChatMessage', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ modelUid: own, messages: [{ role: 'user', content: 'hi' }] }) });
  assert.equal(response.status, 200);
  assert.ok((await response.text()).includes('standalone-ok'));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, '/v1/chat/completions');
  assert.equal(calls[0].body.model, 'standalone-model');
  assert.equal(calls[0].authorization, 'Bearer fixture-provider-key');
});

test('a catalog observation enables AssignModel with the native Sidekick exact harness intersection', async t => {
  const f = await fixture(t);
  const observed = [
    { uid: 'swe-2-max', label: 'SWE-2 Max', disabled: false, isModelRouter: false, harnessUids: ['swe-1p5', 'other-harness'] },
    { uid: 'fusion-lead-a-sidekick-swe-2-max', label: 'F', disabled: false, isModelRouter: true, harnessUids: ['fusion'], sidekickDimension: { order: 3, name: 'SWE-2 Max' } },
  ];
  const fusion = Object.values(buildCatalog(f.config, observed).fusions).find(fusion => fusion.sidekickUid === 'swe-2-max');
  assert.ok(fusion, 'fixture config saves swe-2-max as a native Sidekick preference');
  const before = JSON.stringify({ modelRouterUid: fusion.uid, fusionLeadRouterUid: fusion.uid });
  const cold = await fetch(f.base + API + 'AssignModel', { method: 'POST', headers: { 'content-type': 'application/json' }, body: before });
  assert.equal(await cold.text(), 'official', 'before any catalog observation the combination fails closed');
  f.setNatives(observed);
  const catalogResponse = await fetch(f.base + API + 'GetCliModelConfigs', { method: 'POST', body: 'native' });
  assert.equal(await catalogResponse.text(), 'official');
  const resolved = await fetch(f.base + API + 'AssignModel', { method: 'POST', headers: { 'content-type': 'application/json' }, body: before });
  const data = JSON.parse(await resolved.text());
  assert.equal(data.assignment.modelUid, 'swe-2-max');
  assert.deepEqual(data.assignment.harnessUids, ['swe-1p5', 'other-harness']);
});

test('AssignModel fusion observation logs fixed enums without raw uids', async t => {
  const f = await fixture(t);
  const observed = [
    { uid: 'swe-2-max', label: 'SWE-2 Max', disabled: false, isModelRouter: false, harnessUids: ['swe-1p5'] },
    { uid: 'fusion-lead-a-sidekick-swe-2-max', label: 'F', disabled: false, isModelRouter: true, harnessUids: ['fusion'], sidekickDimension: { order: 3, name: 'SWE-2 Max' } },
  ];
  const fusion = Object.values(buildCatalog(f.config, observed).fusions).find(entry => entry.sidekickUid === 'swe-2-max');
  assert.ok(fusion);
  f.setNatives(observed);
  await fetch(f.base + API + 'GetCliModelConfigs', { method: 'POST', body: 'native' });
  const post = body => fetch(f.base + API + 'AssignModel', { method: 'POST',
    headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const resolved = await post({ modelRouterUid: fusion.uid });
  assert.equal(resolved.status, 200);
  const events = f.logs.filter(([event]) => event === 'assignment-fusion');
  assert.equal(events.length, 1, 'a successful fusion resolution reports exactly one fixed-enum event');
  assert.deepEqual({ ...events[0][1] }, { path: 'emitted', lead: 'byok', sidekick: 'native' });
  const serialized = JSON.stringify(events[0][1]);
  for (const uid of [fusion.uid, fusion.leadUid, fusion.sidekickUid]) {
    assert.equal(serialized.includes(uid), false, 'the observation never serializes a raw uid');
  }
  await post({ modelRouterUid: 'swe-2-max' });
  assert.equal(f.logs.filter(([event]) => event === 'assignment-fusion').length, 1,
    'a non-fusion assignment does not report fusion composition');
});

test('a saved native Sidekick preference alone never grants capability without observation', async t => {
  const f = await fixture(t);
  const fusionUid = Object.values(buildCatalog(f.config, [
    { uid: 'swe-2-max', disabled: false, isModelRouter: false, harnessUids: ['swe-1p6'] },
    { uid: 'fusion-lead-a-sidekick-swe-2-max', label: 'F', disabled: false, isModelRouter: true, harnessUids: ['fusion'], sidekickDimension: { order: 3, name: 'SWE-2 Max' } },
  ]).fusions)
    .find(fusion => fusion.sidekickUid === 'swe-2-max').uid;
  const response = await fetch(f.base + API + 'AssignModel', { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ modelRouterUid: fusionUid, fusionLeadRouterUid: fusionUid }) });
  assert.equal(await response.text(), 'official');
  assert.equal(f.forwarded.at(-1).target, 'https://server.codeium.com' + API + 'AssignModel');
});

test('a retired official preset stops voting once the complete catalog omits it', async t => {
  const f = await fixture(t);
  const kept = { uid: 'fusion-claude-opus-5-5-medium-sidekick-swe-2-1-medium', label: 'F', disabled: false, isModelRouter: true,
    harnessUids: ['fusion'], sidekickDimension: { order: 10, name: 'SWE-2.1 Medium' } };
  const retired = { uid: 'fusion-claude-fable-5-1-medium-sidekick-glm-5-2', label: 'F', disabled: false, isModelRouter: true,
    harnessUids: ['fusion'], sidekickDimension: { order: 8, name: 'GLM-5.2 High' } };
  const prune = () => f.logs.filter(([event]) => event === 'native-pruned');
  const ask = () => fetch(f.base + API + 'GetCliModelConfigs', { method: 'POST', body: 'native' });
  f.setNatives([kept, retired]);
  await ask();
  assert.deepEqual(prune(), [], 'the first complete catalog prunes nothing');
  f.setNatives([kept]);
  await ask();
  // The payload comes from the sandbox realm, so its Object.prototype differs.
  assert.equal(prune().at(-1)?.[1]?.count, 1, 'a preset missing from the complete catalog is dropped');
  // forward reports the full service path; comparing that to the bare method
  // name is what silently disabled the sync in the shipped build, so both
  // spellings have to prune identically.
  f.setNatives(null);
  f.setForwardHook((req, options) => {
    if (/GetCliModelConfigs/.test(req.url)) options.onNativeModels?.([kept, retired], { rpc: 'GetCliModelConfigs' });
  });
  await ask();
  f.setForwardHook((req, options) => {
    if (/GetCliModelConfigs/.test(req.url)) options.onNativeModels?.([kept], { rpc: 'GetCliModelConfigs' });
  });
  await ask();
  assert.equal(prune().length, 2, 'a bare method name prunes too');
  assert.equal(prune().at(-1)[1].count, 1);
});

test('a partial catalog response never wipes the official fusion observations', async t => {
  const f = await fixture(t);
  const row = n => ({ uid: 'fusion-lead-a-sidekick-swe-2-' + n, label: 'F', disabled: false, isModelRouter: true,
    harnessUids: ['fusion'], sidekickDimension: { order: 10, name: 'SWE' } });
  const rows = ['a', 'b', 'c', 'd'].map(row);
  const prune = () => f.logs.filter(([event]) => event === 'native-pruned');
  const skipped = () => f.logs.filter(([event]) => event === 'native-prune-skipped');
  const ask = () => fetch(f.base + API + 'GetCliModelConfigs', { method: 'POST', body: 'native' });
  f.setNatives(rows);
  await ask();
  assert.deepEqual(prune(), [], 'the seeding response prunes nothing');
  // One fusion row out of four known is below half: a partial page must not
  // delete the other three.
  f.setNatives([rows[0]]);
  await ask();
  assert.deepEqual(prune(), [], 'a partial response prunes nothing');
  assert.equal(skipped().length, 1, 'the skip is logged once');
  assert.equal(skipped()[0][1]?.known, 4);
  assert.equal(skipped()[0][1]?.seen, 1);
  // A response still holding half or more of the known rows is a reasonable
  // shrink and prunes the missing one.
  f.setNatives(rows.slice(0, 3));
  await ask();
  assert.equal(prune().at(-1)?.[1]?.count, 1, 'a reasonable shrink still prunes the retired row');
});

test('officially paired and standalone native Sidekicks assign declared harnesses', async t => {
  const f = await fixture(t);
  const observed = [
    { uid: 'gpt-5-6-luna-high', label: 'GPT-5.6 Luna High Thinking', disabled: false, isModelRouter: false, harnessUids: ['gpt-5p6'] },
    { uid: 'swe-odd', label: 'Odd', disabled: false, isModelRouter: false, harnessUids: ['odd-harness'] },
    { uid: 'fusion-official-sidekick-gpt-5-6-luna-high', label: 'F', disabled: false, isModelRouter: true, harnessUids: ['fusion'],
      sidekickDimension: { order: 4, name: 'GPT-5.6 Luna High' } },
    { uid: 'fusion-official-sidekick-swe-odd', label: 'F', disabled: true, isModelRouter: true, harnessUids: ['fusion'],
      sidekickDimension: { order: 9, name: 'Odd' } },
  ];
  const built = buildCatalog(f.config, observed);
  const luna = Object.values(built.fusions).find(fusion => fusion.sidekickUid === 'gpt-5-6-luna-high');
  assert.ok(luna, 'enabled official pairing makes the unfamiliar-harness native eligible');
  // Both natives are included as Sidekicks, so both are mirrored.
  const odd = Object.values(built.fusions).find(fusion => fusion.sidekickUid === 'swe-odd');
  assert.ok(odd, 'an unlocked standalone native is eligible once included');
  assert.deepEqual(odd.sidekickHarnessUids, ['odd-harness']);
  f.setNatives(observed);
  await fetch(f.base + API + 'GetCliModelConfigs', { method: 'POST', body: 'native' });
  const resolved = await fetch(f.base + API + 'AssignModel', { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ modelRouterUid: luna.uid, fusionLeadRouterUid: luna.uid }) });
  const data = JSON.parse(await resolved.text());
  assert.equal(data.assignment.modelUid, 'gpt-5-6-luna-high');
  assert.deepEqual(data.assignment.harnessUids, ['gpt-5p6'], 'the declared official harness is forwarded exactly');
  // `odd` is only emittable against a selected Lead, so the observation is
  // dropped first to prove the harness travels on the mirrored entry itself.
  assert.ok(Object.values(built.fusions).some(fusion => fusion.sidekickUid === 'swe-odd'));
  const oddPreset = Object.values(buildCatalog(f.config, observed).fusions).find(fusion => fusion.sidekickUid === 'swe-odd');
  assert.ok(oddPreset);
  const oddResolved = await fetch(f.base + API + 'AssignModel', { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ modelRouterUid: oddPreset.uid, fusionLeadRouterUid: oddPreset.uid }) });
  const oddData = JSON.parse(await oddResolved.text());
  assert.equal(oddData.assignment.modelUid, 'swe-odd');
  assert.deepEqual(oddData.assignment.harnessUids, ['odd-harness']);
  const disabled = observed.map(item => item.uid === 'swe-odd' ? { ...item, disabled: true } : item);
  assert.equal(Object.values(buildCatalog(f.config, disabled).fusions).some(fusion => fusion.sidekickUid === 'swe-odd'), false);
});

test('backend close waits for the monitor write queue to drain', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'devin-backend-monitor-close-'));
  fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify({ providers: [] }));
  const filename = path.resolve(__dirname, '../src/runtime/backend.cjs');
  const realRequire = createRequire(filename);
  let releaseClose, monitorClosed = false;
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), {
    module, exports: module.exports, __dirname: path.dirname(filename),
    process, Buffer, URL, AbortController, setTimeout, clearTimeout,
    require(name) {
      if (name === '../monitor/store.cjs') return { createMonitor: () => ({
        record() {},
        async snapshot() { return {}; },
        close() { monitorClosed = true; return new Promise(resolve => { releaseClose = resolve; }); },
      }) };
      return realRequire(name);
    },
  }, { filename });
  const backend = await module.exports.startBackend({ initialProxy: { httpProxy: '', httpsProxy: '', noProxy: [] }, initialUpstream: null, root, port: 0, log: () => {} });
  t.after(async () => { releaseClose?.(); await backend.close(); fs.rmSync(root, { recursive: true, force: true }); });
  let resolved = false;
  const closing = backend.close().then(() => { resolved = true; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(monitorClosed, true);
  assert.equal(resolved, false, 'close must not resolve before the monitor queue drains');
  releaseClose();
  await closing;
  assert.equal(resolved, true);
  await backend.stopped;
});

test('close drains in-flight RPCs, keeps health during the monitor flush, then releases the port', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'devin-backend-drain-'));
  fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify({ providers: [] }));
  const filename = path.resolve(__dirname, '../src/runtime/backend.cjs');
  const realRequire = createRequire(filename);
  const held = [];
  let releaseMonitor, monitorCloseStarted = false;
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), {
    module, exports: module.exports, __dirname: path.dirname(filename),
    process, Buffer, URL, AbortController, setTimeout, clearTimeout,
    require(name) {
      if (name === '../monitor/store.cjs') return { createMonitor: () => ({
        record() {},
        async snapshot() { return {}; },
        close() { monitorCloseStarted = true; return new Promise(resolve => { releaseMonitor = resolve; }); },
      }) };
      if (name === './forward.cjs') return { collect, async forward(req, res) { held.push(res); } };
      return realRequire(name);
    },
  }, { filename });
  const backend = await module.exports.startBackend({ initialProxy: { httpProxy: '', httpsProxy: '', noProxy: [] }, initialUpstream: null, root, port: 0, log: () => {} });
  const base = 'http://127.0.0.1:' + backend.port;
  const health = () => fetch(base + '/health').then(r => r.json());
  t.after(async () => {
    for (const res of held) res.end();
    for (let i = 0; i < 200 && !releaseMonitor; i++) await new Promise(resolve => setImmediate(resolve));
    releaseMonitor?.();
    await Promise.race([backend.close(), new Promise(resolve => setTimeout(resolve, 1000))]);
    fs.rmSync(root, { recursive: true, force: true });
  });

  const inflight = fetch(base + API + 'GetChatMessage', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ modelUid: 'unknown-model', messages: [] }) });
  for (let i = 0; i < 100 && !held.length; i++) await new Promise(resolve => setImmediate(resolve));
  assert.equal(held.length, 1, 'the forwarded RPC is held in flight');
  assert.equal((await health()).activeRequests, 1);

  let resolved = false;
  const closing = backend.close().then(() => { resolved = true; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(monitorCloseStarted, false, 'the monitor flush must wait for in-flight RPCs to finish');
  assert.equal(resolved, false);

  const duringDrain = await health();
  assert.equal(duringDrain.draining, true, 'health stays available and reports draining');
  assert.equal((await fetch(base + API + 'GetChatMessage', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ modelUid: 'unknown-model', messages: [] }) })).status, 503, 'new RPCs are refused while draining');

  held[0].end('done');
  await inflight;
  for (let i = 0; i < 200 && !monitorCloseStarted; i++) await new Promise(resolve => setImmediate(resolve));
  assert.equal(monitorCloseStarted, true, 'monitor flush starts once requests drain');
  assert.equal(resolved, false, 'close still waits for the monitor queue');
  const duringFlush = await health();
  assert.equal(duringFlush.draining, true, 'health stays reachable while the monitor flushes');

  releaseMonitor();
  const outcome = await Promise.race([closing.then(() => 'closed'), new Promise(resolve => setTimeout(() => resolve('hung'), 2000))]);
  assert.equal(outcome, 'closed');
  assert.equal(resolved, true);
  await backend.stopped;
  await assert.rejects(fetch(base + '/health'), 'the port is released after the flush completes');
  assert.equal(fs.existsSync(controlFile(root)), false);
});

test('close waits for both the client response and the serveChat handler so late metrics land', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'devin-backend-dual-drain-'));
  const config = { providers: [{ id: 'test', name: 'Test', models: [{ id: 'model', label: 'Model' }] }], sidekicks: [] };
  fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify(config));
  const own = Object.keys(buildCatalog(config).routes)[0];
  const filename = path.resolve(__dirname, '../src/runtime/backend.cjs');
  const realRequire = createRequire(filename);
  const events = [];
  let entered = false, releaseHandler;
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), {
    module, exports: module.exports, __dirname: path.dirname(filename),
    process, Buffer, URL, AbortController, setTimeout, clearTimeout,
    require(name) {
      if (name === '../monitor/store.cjs') return { createMonitor: () => ({
        record(data) { events.push('record'); assert.equal(events.includes('monitor-close'), false, 'late metrics must arrive before the monitor closes'); },
        async snapshot() { return {}; },
        close() { events.push('monitor-close'); return Promise.resolve(); },
      }) };
      if (name === '../protocol/inference.cjs') return { serveChat: async ({ res, onMetrics }) => {
        entered = true;
        await new Promise(resolve => { releaseHandler = resolve; });
        onMetrics({ id: 'late-1', startedAt: '2026-01-01T00:00:00Z', status: 'cancelled', model: 'm', providerId: 'p' });
        res.end('done');
      } };
      return realRequire(name);
    },
  }, { filename });
  const backend = await module.exports.startBackend({ initialProxy: { httpProxy: '', httpsProxy: '', noProxy: [] }, initialUpstream: null, root, port: 0, log: () => {} });
  const base = 'http://127.0.0.1:' + backend.port;
  t.after(async () => { releaseHandler?.(); await Promise.race([backend.close(), new Promise(r => setTimeout(r, 1000))]); fs.rmSync(root, { recursive: true, force: true }); });
  const abort = new AbortController();
  const inflight = fetch(base + API + 'GetChatMessage', { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ modelUid: own, messages: [{ role: 'user', content: 'hi' }] }), signal: abort.signal });
  inflight.catch(() => {});
  for (let i = 0; i < 200 && !entered; i++) await new Promise(resolve => setImmediate(resolve));
  assert.equal(entered, true, 'serveChat entered and holds its gate');
  abort.abort();
  for (let i = 0; i < 50; i++) await new Promise(resolve => setImmediate(resolve));
  const closing = backend.close();
  let closed = false;
  closing.then(() => { closed = true; });
  for (let i = 0; i < 50; i++) await new Promise(resolve => setImmediate(resolve));
  const health = await fetch(base + '/health').then(r => r.json());
  assert.equal(health.activeRequests, 1, 'a finished response alone must not drain the request while the handler still runs');
  assert.equal(events.includes('monitor-close'), false, 'monitor flush must not start while a handler is unfinished');
  assert.equal(closed, false);
  releaseHandler();
  const outcome = await Promise.race([closing.then(() => 'closed'), new Promise(r => setTimeout(() => r('hung'), 2000))]);
  assert.equal(outcome, 'closed');
  assert.deepEqual(events, ['record', 'monitor-close'], 'the cancelled request still records metrics before the monitor closes');
  await backend.stopped;
});

test('same-version monitor stats changes invalidate the runtime source identity', () => {
  const filename = path.resolve(__dirname, '../src/runtime/source-identity.cjs');
  const realRequire = createRequire(filename);
  let statsChanged = false;
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), {
    module, exports: module.exports, __dirname: path.dirname(filename), process,
    require(name) {
      if (name === 'node:fs') return { ...fs, readFileSync(file, ...options) {
        const original = fs.readFileSync(file, ...options);
        return statsChanged && path.resolve(file) === path.resolve(__dirname, '../src/monitor/stats.cjs')
          ? Buffer.concat([Buffer.from(original), Buffer.from('\n// synthetic stats change\n')]) : original;
      } };
      return realRequire(name);
    },
  }, { filename });
  const loaded = module.exports.runtimeIdentity('/synthetic-runtime-root');
  statsChanged = true;
  assert.notEqual(module.exports.runtimeIdentity('/synthetic-runtime-root', true).sourceId, loaded.sourceId);
  assert.equal(module.exports.runtimeIdentity('/synthetic-runtime-root').sourceId, loaded.sourceId);
});

test('the host can push its richer observations and the backend serves them', async t => {
  const f = await fixture(t);
  const { pushNativeModels } = require('../src/runtime/host/native-models.cjs');
  const health = await f.health();
  assert.equal(health.nativeModelsIngest, 2, 'the ingest capability is advertised');
  const endpoint = f.base + '/_runtime/native-models';
  // The shape the native extension really reports: the model itself plus the
  // official pairing entry that binds it as a Sidekick.
  const rich = [
    { uid: 'swe-2-high', label: 'SWE-2 High', disabled: false, isModelRouter: false, harnessUids: ['swe-1p6'],
      fusionMetadata: [{ key: 'Effort', order: 3, name: 'High', controlType: 1 }] },
    { uid: 'fusion-swe-2-high-sidekick-swe-2-high', label: 'F', disabled: false, isModelRouter: true, harnessUids: ['fusion'],
      sidekickDimension: { order: 2, name: 'SWE-2 High', fastModeOrder: 0 } },
  ];

  // Auth and origin are enforced exactly like the read endpoint.
  assert.equal((await fetch(endpoint, { method: 'POST', body: '{}' })).status, 403);
  assert.equal((await fetch(endpoint, { method: 'POST', headers: { authorization: 'Bearer ' + f.control().token, origin: 'https://example.com' }, body: '{}' })).status, 403);
  assert.equal((await fetch(endpoint, { method: 'POST', headers: { authorization: 'Bearer ' + f.control().token }, body: '"not-an-object"' })).status, 400);
  assert.equal((await fetch(endpoint, { method: 'POST', headers: { authorization: 'Bearer ' + f.control().token }, body: JSON.stringify({ models: 'nope' }) })).status, 400);

  const pushed = await pushNativeModels({ root: f.root, port: f.backend.port, models: rich });
  assert.equal(pushed.pushed, 2);
  assert.equal(pushed.improved, true, 'the backend had nothing, so the push improved it');
  const read = await (await fetch(endpoint, { headers: { authorization: 'Bearer ' + f.control().token } })).json();
  assert.deepEqual(read.models, rich, 'the backend now serves the pushed observations');
  // A second identical push is accepted but changes nothing, so a throttled
  // host can repeat it without churning the cache file.
  const again = await pushNativeModels({ root: f.root, port: f.backend.port, models: rich });
  assert.equal(again.pushed, 2);
  assert.equal(again.improved, false);

  // The point of the push: the backend's own catalog now resolves the native
  // Sidekick, so the payload and allowlist it serves agree with the host
  // instead of mirroring only the configurations the CLI happened to reveal.
  const built = buildCatalog(f.config, read.models);
  assert.ok(Object.values(built.fusions).some(fusion => fusion.sidekickUid === 'swe-2-high'),
    'the pushed binding produces the native Sidekick combinations');
  assert.ok(built.matrixUids.size >= 1);
});

test('a push is refused when identity, capability or the payload do not line up', async t => {
  const f = await fixture(t);
  const { pushNativeModels } = require('../src/runtime/host/native-models.cjs');
  const models = [{ uid: 'swe-2-high', label: 'F', disabled: false, isModelRouter: false, harnessUids: ['swe-1p6'] }];
  assert.deepEqual(await pushNativeModels({ root: f.root + '-wrong', port: f.backend.port, models }), { pushed: 0, reason: 'identity' });
  // Our own uids are never upstream observations, so a payload of only those is
  // not worth sending.
  assert.deepEqual(await pushNativeModels({ root: f.root, port: f.backend.port,
    models: [{ uid: 'dfbyok-own', label: 'x', disabled: false, isModelRouter: false, harnessUids: ['fusion'] }] }), { pushed: 0, reason: 'empty' });
  assert.deepEqual(await pushNativeModels({ root: f.root, port: f.backend.port, models: [] }), { pushed: 0, reason: 'empty' });
  // A dead port is a skip, never a throw: the host keeps its own richer view.
  assert.deepEqual((await pushNativeModels({ root: f.root, port: 1, models })).reason, 'unavailable');
  // Missing and v1 ingest capabilities are older contract shapes: neither may
  // receive a models-only v2 push.
  for (const capability of [undefined, 1]) {
    const legacy = await fixture(t);
    const legacyFetch = async (url, options) => {
      if (String(url).endsWith('/health')) return { ok: true, json: async () => ({ ...(await legacy.health()), nativeModelsIngest: capability }) };
      throw new Error('must not push');
    };
    assert.deepEqual(await pushNativeModels({ root: legacy.root, port: legacy.backend.port, models, request: legacyFetch }),
      { pushed: 0, reason: 'unsupported' });
  }
});

test('the ingest endpoint validates and echoes the push revision', async t => {
  const f = await fixture(t);
  const { pushNativeModels } = require('../src/runtime/host/native-models.cjs');
  const endpoint = f.base + '/_runtime/native-models';
  const models = [{ uid: 'swe-2-high', label: 'F', disabled: false, isModelRouter: false, harnessUids: ['swe-1p6'] }];
  const post = body => fetch(endpoint, { method: 'POST',
    headers: { authorization: 'Bearer ' + f.control().token, 'content-type': 'application/json' },
    body: JSON.stringify(body) });
  // A revision, when present, must be a non-negative safe integer.
  for (const bad of [-1, 1.5, 'v2', Number.MAX_SAFE_INTEGER + 1, null]) {
    assert.equal((await post({ models, revision: bad })).status, 400, `revision ${bad} is refused`);
  }
  const pushed = await pushNativeModels({ root: f.root, port: f.backend.port, models, revision: 3 });
  assert.equal(pushed.pushed, 1);
  assert.equal(pushed.revision, 3, 'the backend echoes the sent revision');
  // An older host may omit it entirely and still ingest.
  const plain = await post({ models });
  assert.equal(plain.status, 200);
  assert.equal((await plain.json()).revision, undefined);
});

// A half-read SSE stream can leave a response that is neither finished nor
// closed, so release() never runs and an unbounded drain never completes. That
// made close() hang, which in turn made SIGTERM a no-op (its handler awaits
// close()) and left an orphan backend only SIGKILL could remove.
async function stuckFixture(t, drainTimeoutMs = 60) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'devin-backend-stuck-'));
  fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify({ providers: [] }));
  const filename = path.resolve(__dirname, '../src/runtime/backend.cjs');
  const realRequire = createRequire(filename);
  const held = [], logs = [];
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), {
    module, exports: module.exports, __dirname: path.dirname(filename),
    process, Buffer, URL, AbortController, setTimeout, clearTimeout,
    require(name) {
      // The RPC is accepted and then never answered: exactly the shape a dropped
      // stream leaves behind.
      if (name === './forward.cjs') return { collect, async forward(req, res) { held.push(res); } };
      return realRequire(name);
    },
  }, { filename });
  const backend = await module.exports.startBackend({ initialProxy: { httpProxy: '', httpsProxy: '', noProxy: [] }, initialUpstream: null, root, port: 0, log: (...event) => logs.push(event), drainTimeoutMs });
  t.after(async () => {
    for (const res of held) res.destroy?.();
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { root, backend, base: 'http://127.0.0.1:' + backend.port, held, logs, controlFile: controlFile(root) };
}

test('a request that never settles cannot block shutdown forever', async t => {
  const f = await stuckFixture(t);
  const inflight = fetch(f.base + API + 'GetChatMessage', { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ modelUid: 'unknown-model', messages: [] }) }).catch(() => {});
  for (let i = 0; i < 100 && !f.held.length; i++) await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.held.length, 1, 'the forwarded RPC is held in flight');

  const outcome = await Promise.race([
    f.backend.close().then(() => 'closed'),
    new Promise(resolve => setTimeout(() => resolve('hung'), 1500)),
  ]);
  assert.equal(outcome, 'closed', 'close must resolve even with an unsettled request');
  assert.ok(f.logs.some(([event]) => event === 'drain-timeout'), 'the abandoned drain is reported');
  await f.backend.stopped;
  assert.equal(fs.existsSync(f.controlFile), false, 'the control file is released so the next start is clean');
  // The listening socket is released too: a fresh connect is refused, so a
  // replacement backend can bind immediately instead of losing the race.
  await assert.rejects(fetch(f.base + '/health'), 'the port is no longer served');
  f.held[0].destroy?.();
  await inflight;
});

test('close resolves promptly when nothing is in flight', async t => {
  const f = await stuckFixture(t);
  const started = Date.now();
  await f.backend.close();
  assert.ok(Date.now() - started < 1000, 'an idle close does not wait for the timeout');
  assert.ok(!f.logs.some(([event]) => event === 'drain-timeout'), 'no drain was abandoned');
  await f.backend.stopped;
});

// `server.close()` only waits for connections to fall away; no request work
// overlaps it because `draining` already refuses new ones. Before this had its
// own budget it shared the drain timeout, so every runtime handover that caught
// one lingering socket burned five seconds of 503s.
async function lingeringFixture(t, { drainTimeoutMs = 5000, socketCloseTimeoutMs = 80 } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'devin-backend-linger-'));
  fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify({ providers: [] }));
  const logs = [];
  const backend = await actualBackend.startBackend({ initialProxy: { httpProxy: '', httpsProxy: '', noProxy: [] }, initialUpstream: null, root, port: 0, log: (event, data) => logs.push([event, data]),
    drainTimeoutMs, socketCloseTimeoutMs });
  // A half-written request line is neither idle nor a counted request: the
  // idle sweep skips it and the drain never sees it, exactly like the sockets
  // that made production shutdowns time out.
  const socket = net.connect(backend.port, '127.0.0.1');
  t.after(() => { socket.destroy(); fs.rmSync(root, { recursive: true, force: true }); });
  await new Promise((resolve, reject) => { socket.once('connect', resolve); socket.once('error', reject); });
  socket.write('POST /exa.test.SomeService/Do HTTP/1.1\r\nHost: 127.0.0.1\r\n');
  for (let i = 0; i < 100; i++) await new Promise(resolve => setImmediate(resolve));
  return { root, backend, logs, socket };
}

test('a lingering socket is force-closed on the socket budget, not the drain budget', async t => {
  const f = await lingeringFixture(t);
  const started = Date.now();
  const outcome = await Promise.race([f.backend.close().then(() => 'closed'),
    new Promise(resolve => setTimeout(() => resolve('hung'), 2000))]);
  const elapsed = Date.now() - started;
  assert.equal(outcome, 'closed', 'a lingering connection still reaches stopped');
  assert.ok(elapsed < 1000, `the socket budget must not inherit the drain budget (waited ${elapsed}ms)`);
  assert.ok(!f.logs.some(([event]) => event === 'drain-timeout'), 'the half-written request was never counted as in flight');
  const entry = f.logs.find(([event]) => event === 'close-timeout');
  assert.ok(entry, 'the forced close is reported');
  assert.equal(typeof entry[1]?.connections, 'number', 'the event says how many connections were attached');
  assert.ok(entry[1].connections >= 1, 'the lingering socket is counted before the sweep');
  await f.backend.stopped;
});

test('the socket budget does not change an otherwise clean close', async t => {
  const f = await lingeringFixture(t, { socketCloseTimeoutMs: 5000 });
  f.socket.destroy();
  for (let i = 0; i < 100; i++) await new Promise(resolve => setImmediate(resolve));
  await f.backend.close();
  assert.ok(!f.logs.some(([event]) => event === 'close-timeout'), 'no forced close without a lingering connection');
  await f.backend.stopped;
});

test('a stuck monitor flush cannot block shutdown either', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'devin-backend-monitor-stuck-'));
  fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify({ providers: [] }));
  const filename = path.resolve(__dirname, '../src/runtime/backend.cjs');
  const realRequire = createRequire(filename);
  const logs = [];
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), {
    module, exports: module.exports, __dirname: path.dirname(filename),
    process, Buffer, URL, AbortController, setTimeout, clearTimeout,
    require(name) {
      // A queue that never drains: close() must not inherit its hang.
      if (name === '../monitor/store.cjs') return { createMonitor: () => ({ record() {}, async snapshot() { return {}; }, close: () => new Promise(() => {}) }) };
      return realRequire(name);
    },
  }, { filename });
  const backend = await module.exports.startBackend({ initialProxy: { httpProxy: '', httpsProxy: '', noProxy: [] }, initialUpstream: null, root, port: 0, log: (...event) => logs.push(event), drainTimeoutMs: 60 });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const outcome = await Promise.race([
    backend.close().then(() => 'closed'),
    new Promise(resolve => setTimeout(() => resolve('hung'), 1500)),
  ]);
  assert.equal(outcome, 'closed');
  assert.ok(logs.some(([event]) => event === 'monitor-close-timeout'), 'the abandoned flush is reported');
  await backend.stopped;
});

// The host's reader treats a served dfbyok uid as an invalid catalog and fails
// the whole refresh, so the backend must never store one — even if a future
// caller forgets to filter its payload.
test('the backend never stores our own uids, so a read cannot be poisoned', async t => {
  const f = await fixture(t);
  const endpoint = f.base + '/_runtime/native-models';
  const headers = { authorization: 'Bearer ' + f.control().token, 'content-type': 'application/json' };
  const pushed = await fetch(endpoint, { method: 'POST', headers, body: JSON.stringify({ models: [
    { uid: 'dfbyok-provider-x-model-y-1111', label: 'own', disabled: false, isModelRouter: false, harnessUids: ['fusion'] },
    { uid: 'fusion-dfbyok-preset-2222', label: 'own fusion', disabled: false, isModelRouter: true, harnessUids: ['fusion'] },
    { uid: 'swe-2-high', label: 'SWE-2 High', disabled: false, isModelRouter: false, harnessUids: ['swe-1p6'] },
  ] }) });
  assert.equal(pushed.status, 200);
  const result = await pushed.json();
  assert.equal(result.accepted, 1, 'only the upstream entry is accepted');
  const read = await (await fetch(endpoint, { headers })).json();
  assert.deepEqual(read.models.map(entry => entry.uid), ['swe-2-high']);
  // And the host's own reader agrees the payload is usable.
  const { readNativeModels } = require('../src/runtime/host/native-models.cjs');
  const seen = await readNativeModels({ root: f.root, port: f.backend.port });
  assert.equal(seen.status, 'ready');
  assert.deepEqual(seen.models.map(entry => entry.uid), ['swe-2-high']);
});

test('native ingest is authenticated, origin-blocked, filters bad and own entries, and publishes deduped state', async t => {
  const f = await fixture(t);
  const endpoint = f.base + '/_runtime/native-models';
  const headers = { authorization: 'Bearer ' + f.control().token, 'content-type': 'application/json' };
  const payload = { models: [
    { uid: 'native-alpha', label: 'Alpha', disabled: false, isModelRouter: false, harnessUids: ['h1'] },
    { uid: 'dfbyok-own', label: 'Own', disabled: false, isModelRouter: false, harnessUids: ['fusion'] },
    { uid: '', label: 'Broken' },
    null,
  ] };
  f.setForwardHook((req, options) => options.onAllowedUids?.({ kind: 'restricted',
    uids: ['native-beta', 'dfbyok-own', 'native-alpha', 'native-alpha'] }));
  await fetch(f.base + API + 'GetUserStatus', { method: 'POST', body: 'native' });
  assert.equal((await fetch(endpoint)).status, 403, 'the read is authenticated too');
  const pushed = await fetch(endpoint, { method: 'POST', headers, body: JSON.stringify(payload) });
  assert.equal(pushed.status, 200);
  const result = await pushed.json();
  assert.equal(result.accepted, 1, 'only the well-formed upstream entry is accepted');
  assert.equal(result.count, 1);
  assert.ok(!JSON.stringify(result).includes(f.control().token), 'the response never echoes the control token');
  const listed = await (await fetch(endpoint, { headers })).json();
  assert.deepEqual(listed.models.map(entry => entry.uid), ['native-alpha']);
  assert.equal(listed.models[0].label, 'Alpha');
  assert.deepEqual(listed.allowedUids, ['native-alpha', 'native-beta'],
    'the allowlist is deduplicated, sorted and stripped of our own uids');

  assert.equal((await fetch(endpoint, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) })).status, 403);
  assert.equal((await fetch(endpoint, { method: 'POST', headers: { authorization: 'Bearer wrong', 'content-type': 'application/json' }, body: JSON.stringify(payload) })).status, 403);
  assert.equal((await fetch(endpoint, { method: 'POST', headers: { ...headers, origin: 'https://example.com' }, body: JSON.stringify(payload) })).status, 403);
  assert.equal((await fetch(endpoint, { method: 'POST', headers, body: '{broken' })).status, 400);
  const after = await (await fetch(endpoint, { headers })).json();
  assert.deepEqual(after, listed, 'rejected writes never move the stored catalog or allowlist');
});

test('legacy allowlist writes are rejected before mutating entries or CLI-owned state', async t => {
  const f = await fixture(t);
  const endpoint = f.base + '/_runtime/native-models';
  const headers = { authorization: 'Bearer ' + f.control().token, 'content-type': 'application/json' };
  const post = payload => fetch(endpoint, { method: 'POST', headers, body: JSON.stringify(payload) });
  const read = async () => (await fetch(endpoint, { headers })).json();
  const entry = { uid: 'swe-2-high', label: 'P', disabled: false, isModelRouter: false, harnessUids: ['h'] };
  const extra = { uid: 'swe-2-extra', label: 'X', disabled: false, isModelRouter: false, harnessUids: ['h'] };
  f.setForwardHook((req, options) => options.onAllowedUids?.({ kind: 'restricted', uids: ['swe-2-max'] }));
  await fetch(f.base + API + 'GetUserStatus', { method: 'POST', body: 'native' });
  assert.equal((await post({ models: [entry] })).status, 200);
  const before = await read();
  assert.equal(before.allowedMode, 'restricted');
  assert.deepEqual(before.allowedUids, ['swe-2-max']);
  for (const legacy of [
    { allowedUids: ['injected'] },
    { allowedMode: 'unrestricted' },
    { allowedMode: 'unrestricted', allowedUids: ['injected'] },
  ]) {
    assert.equal((await post({ models: [extra], ...legacy })).status, 400,
      JSON.stringify(Object.keys(legacy)) + ' is a legacy write shape');
  }
  const after = await read();
  assert.deepEqual(after, before, 'the rejections happened before entries or the CLI-owned allowlist mutated');
});

test('close is bounded: an abandoned in-flight request hits drain-timeout and stopped still resolves', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'devin-backend-drain-'));
  fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify({ providers: [] }));
  const filename = path.resolve(__dirname, '../src/runtime/backend.cjs');
  const realRequire = createRequire(filename);
  const logs = [], held = new Map();
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), {
    module, exports: module.exports, __dirname: path.dirname(filename),
    process, Buffer, URL, AbortController, setTimeout, clearTimeout,
    require(name) {
      // Responses are written but never ended, so the request drains never.
      if (name === './forward.cjs') return { collect, async forward(req, res) { res.writeHead(200); held.set(req.url, res); } };
      return realRequire(name);
    },
  }, { filename });
  // Both budgets pinned: this test is about the drain stage being bounded, not
  // about how long closing the listening socket may take.
  const backend = await module.exports.startBackend({ initialProxy: { httpProxy: '', httpsProxy: '', noProxy: [] }, initialUpstream: null, root, port: 0, drainTimeoutMs: 20, socketCloseTimeoutMs: 20, log: (...event) => logs.push(event) });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const base = 'http://127.0.0.1:' + backend.port;
  const rpc = '/exa.seat_management_pb.SeatManagementService/GetCliTeamSettings';
  const inflight = fetch(base + rpc, { method: 'POST', body: 'native' }).then(response => response.status, () => 0);
  const deadline = Date.now() + 2000;
  while (!held.has(rpc)) {
    assert.ok(Date.now() < deadline, 'the RPC never reached the held forwarder');
    await new Promise(resolve => setImmediate(resolve));
  }
  const outcome = await Promise.race([
    backend.close().then(() => 'closed'),
    new Promise(resolve => setTimeout(() => resolve('hung'), 1000)),
  ]);
  assert.equal(outcome, 'closed', 'close() is bounded even with a stuck in-flight request');
  await backend.stopped;
  assert.ok(logs.some(([event]) => event === 'drain-timeout'), 'the abandoned request is reported as a drain timeout');
  assert.equal(fs.existsSync(controlFile(root)), false);
  for (const res of held.values()) res.end();
  await inflight;
  await assert.rejects(fetch(base + '/health'), 'the port is released once stopped resolves');
});

test('the collect limit stops pulling the stream at the boundary, not after 64 MiB', async () => {
  const { Readable } = require('node:stream');
  let pulled = 0;
  const stream = new Readable({ read() { pulled += 1; this.push(Buffer.alloc(1024 * 1024)); } });
  await assert.rejects(collect(stream, 4 * 1024 * 1024));
  assert.ok(pulled < 10, '超限后必须立刻停止消费，而不是先读完 64 MiB（实测会拉到 64+ 次）');
  const exact = new Readable({ read() { this.push(this._sent >= 4 ? null : (this._sent = (this._sent || 0) + 1, Buffer.alloc(1024 * 1024))); } });
  assert.equal((await collect(exact, 4 * 1024 * 1024)).length, 4 * 1024 * 1024,
    'exactly 4 MiB stays inside the limit');
});

test('an oversized native-models push is refused without changing served state', async t => {
  const f = await fixture(t);
  const endpoint = f.base + '/_runtime/native-models';
  const before = await (await fetch(endpoint, { headers: { authorization: 'Bearer ' + f.control().token } })).json();
  const oversized = JSON.stringify({ models: [], pad: 'x'.repeat(5 * 1024 * 1024) });
  const response = await fetch(endpoint, { method: 'POST',
    headers: { authorization: 'Bearer ' + f.control().token, 'content-type': 'application/json' }, body: oversized });
  assert.equal(response.status, 400);
  assert.equal((await response.json()).error, 'invalid_payload');
  const after = await (await fetch(endpoint, { headers: { authorization: 'Bearer ' + f.control().token } })).json();
  assert.deepEqual(after, before, 'a refused ingest must not modify served state');
});

test('resolveUpstreamOrigin normalizes valid origins and rejects every unsafe shape', () => {
  const resolve = resolveUpstreamOrigin;
  assert.equal(resolve('https://server-beta.codeium.com'), 'https://server-beta.codeium.com');
  assert.equal(resolve('https://h/p/'), 'https://h/p', 'a path prefix keeps its path and drops trailing slashes');
  assert.equal(resolve('http://127.0.0.1:1234'), 'http://127.0.0.1:1234', 'loopback http is allowed');
  assert.equal(resolve(null), null, 'null resets to the default upstream');
  assert.equal(resolve(undefined), null, 'an absent value resets to the default upstream');
  for (const value of ['ftp://example.com', 'http://example.com', 'https://user:pw@example.com',
    'https://example.com/x?y=1', 'https://example.com/x#y', '', 42, 'https://',
    'http://127.0.0.1:' + PORT, 'x'.repeat(2049)]) {
    assert.throws(() => resolve(value), /invalid_origin/, `rejected: ${String(value).slice(0, 60)}`);
  }
});

test('a production-cold backend never forwards before an explicit upstream commit', async t => {
  const filename = path.resolve(__dirname, '../src/runtime/backend.cjs');
  const realRequire = createRequire(filename);
  const forwarded = [];
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), {
    module, exports: module.exports, __dirname: path.dirname(filename),
    process, Buffer, URL, AbortController, setTimeout, clearTimeout,
    require(name) {
      if (name === './forward.cjs') return { collect, async forward(req, res, target) {
        forwarded.push(target.href);
        res.writeHead(200, { 'content-type': 'text/plain' }); res.end('official');
      } };
      return realRequire(name);
    },
  }, { filename });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'devin-backend-cold-upstream-'));
  fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify({ providers: [] }));
  const backend = await module.exports.startBackend({ root, port: 0,
    initialProxy: { httpProxy: '', httpsProxy: '', noProxy: [] } });
  t.after(async () => { await backend.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const base = 'http://127.0.0.1:' + backend.port;
  const health = async () => (await fetch(base + '/health')).json();
  assert.equal((await health()).upstreamReady, false);
  const rpc = API + 'GetUserStatus';
  const cold = await fetch(base + rpc, { method: 'POST', body: 'native' });
  assert.equal(cold.status, 503);
  assert.deepEqual(await cold.json(), { error: 'upstream_unavailable' });
  assert.equal(forwarded.length, 0, 'a cold backend performs zero upstream invocations');

  const control = JSON.parse(fs.readFileSync(controlFile(root), 'utf8'));
  const postUpstream = body => fetch(base + '/_runtime/upstream', { method: 'POST',
    headers: { authorization: 'Bearer ' + control.token, 'content-type': 'application/json' }, body });
  assert.equal((await postUpstream('{}')).status, 400);
  assert.equal((await health()).upstreamReady, false, 'a payload without its own origin field leaves the backend cold');
  await fetch(base + rpc, { method: 'POST', body: 'native' });
  assert.equal(forwarded.length, 0);

  assert.equal((await postUpstream(JSON.stringify({ origin: 'http://127.0.0.1:54321' }))).status, 200);
  assert.equal((await health()).upstreamReady, true);
  await fetch(base + rpc, { method: 'POST', body: 'native' });
  assert.equal(forwarded.at(-1), 'http://127.0.0.1:54321' + rpc);
  assert.equal((await postUpstream(JSON.stringify({ origin: null }))).status, 200);
  await fetch(base + rpc, { method: 'POST', body: 'native' });
  assert.equal(forwarded.at(-1), 'https://server.codeium.com' + rpc, 'explicit null is the deliberate SaaS transition');
});

test('upstream control authenticates, validates, caps the body and reports custom state', async t => {
  const f = await fixture(t);
  assert.equal((await f.health()).upstreamProtocol, 2);
  assert.equal((await f.health()).upstreamReady, true);
  const endpoint = f.base + '/_runtime/upstream';
  const post = body => fetch(endpoint, { method: 'POST',
    headers: { authorization: 'Bearer ' + f.control().token, 'content-type': 'application/json' }, body });
  assert.equal((await fetch(endpoint, { method: 'POST', body: '{}' })).status, 403);
  const missing = await post('{}');
  assert.equal(missing.status, 400);
  assert.equal((await missing.json()).error, 'invalid_payload');
  const invalid = await post(JSON.stringify({ origin: 'http://example.com' }));
  assert.equal(invalid.status, 400);
  assert.equal((await invalid.json()).error, 'invalid_origin');
  const oversized = await post(JSON.stringify({ origin: null, pad: 'x'.repeat(5 * 1024) }));
  assert.equal(oversized.status, 400);
  assert.equal((await oversized.json()).error, 'invalid_payload');
  const applied = await (await post(JSON.stringify({ origin: 'http://127.0.0.1:54321' }))).json();
  assert.equal(applied.custom, true);
  await fetch(f.base + API + 'GetUserStatus', { method: 'POST', body: 'native' });
  assert.equal(f.forwarded.at(-1).target, 'http://127.0.0.1:54321' + API + 'GetUserStatus');
  const reset = await (await post(JSON.stringify({ origin: null }))).json();
  assert.equal(reset.custom, false);
  await fetch(f.base + API + 'GetUserStatus', { method: 'POST', body: 'native' });
  assert.equal(f.forwarded.at(-1).target, 'https://server.codeium.com' + API + 'GetUserStatus');
  const upstreamLogs = f.logs.filter(([event]) => event === 'upstream-origin').map(([, fields]) => fields.custom);
  assert.deepEqual(upstreamLogs, [true, false]);
  assert.ok(!JSON.stringify(f.logs).includes('54321'), 'the pushed host string never reaches the log');
});

test('a pushed upstream origin receives forwarded RPCs and never the control token', async t => {
  const seen = [];
  const upstream = http.createServer((req, res) => {
    seen.push({ url: req.url, authorization: req.headers.authorization });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"clientModelConfigs":[]}');
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { upstream.close(resolve); upstream.closeAllConnections(); }));
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'devin-backend-upstream-'));
  fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify({ providers: [] }));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const backend = await actualBackend.startBackend({ initialProxy: { httpProxy: '', httpsProxy: '', noProxy: [] }, initialUpstream: null, root, port: 0 });
  t.after(() => backend.close());
  const base = 'http://127.0.0.1:' + backend.port;
  const { pushUpstream } = require('../src/runtime/host/upstream.cjs');
  const origin = 'http://127.0.0.1:' + upstream.address().port;
  const pushed = await pushUpstream({ root, origin, port: backend.port });
  assert.deepEqual(pushed, { ok: true, custom: true });
  const rpc = API + 'GetUserStatus';
  const response = await fetch(base + rpc, { method: 'POST', body: 'native' });
  assert.equal(response.status, 200);
  assert.ok(seen.some(entry => entry.url === rpc), 'the forwarded RPC reached the configured upstream');
  const reset = await pushUpstream({ root, origin: null, port: backend.port });
  assert.deepEqual(reset, { ok: true, custom: false });
});

test('a path-prefixed upstream origin still receives the augmented catalog', async t => {
  const seen = [];
  const upstream = http.createServer((req, res) => {
    seen.push({ url: req.url });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"clientModelConfigs":[]}');
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { upstream.close(resolve); upstream.closeAllConnections(); }));
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'devin-backend-upstream-prefix-'));
  fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify({
    providers: [{ id: 'p', name: 'P', models: [{ id: 'foo', label: 'Foo' }] }],
  }));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const logs = [];
  const backend = await actualBackend.startBackend({ initialProxy: { httpProxy: '', httpsProxy: '', noProxy: [] }, initialUpstream: null, root, port: 0, log: (event, data) => logs.push([event, data]) });
  t.after(() => backend.close());
  const base = 'http://127.0.0.1:' + backend.port;
  const { pushUpstream } = require('../src/runtime/host/upstream.cjs');
  const rpc = API + 'GetCliModelConfigs';

  // The deployment route keeps its path prefix on the wire…
  const prefixed = 'http://127.0.0.1:' + upstream.address().port + '/_route/api_server';
  assert.deepEqual(await pushUpstream({ root, origin: prefixed, port: backend.port }), { ok: true, custom: true });
  const response = await fetch(base + rpc, { method: 'POST', body: 'native' });
  assert.equal(response.status, 200);
  assert.equal(seen.at(-1).url, '/_route/api_server' + rpc, 'the prefix survives into the real upstream request');
  assert.match(await response.text(), /dfbyok-/, 'a prefixed origin still gets the augmented catalog');
  const catalogLog = logs.find(([event]) => event === 'catalog');
  assert.equal(catalogLog?.[1]?.rpc, 'GetCliModelConfigs');

  // …and the same request against a bare origin still works (no regression).
  assert.deepEqual(await pushUpstream({ root, origin: 'http://127.0.0.1:' + upstream.address().port, port: backend.port }),
    { ok: true, custom: true });
  const bare = await fetch(base + rpc, { method: 'POST', body: 'native' });
  assert.equal(bare.status, 200);
  assert.match(await bare.text(), /dfbyok-/, 'the unprefixed path still augments');
});

test('pushUpstream refuses a foreign runtime without sending anything', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'devin-backend-upstream-id-'));
  fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify({ providers: [] }));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const backend = await actualBackend.startBackend({ initialProxy: { httpProxy: '', httpsProxy: '', noProxy: [] }, initialUpstream: null, root, port: 0 });
  t.after(() => backend.close());
  const { pushUpstream } = require('../src/runtime/host/upstream.cjs');
  let calls = 0, posts = 0;
  const counting = (url, options) => { calls += 1; if (options?.method === 'POST') posts += 1; return fetch(url, options); };
  const wrong = await pushUpstream({ root: root + '-wrong', origin: 'http://127.0.0.1:1', port: backend.port, request: counting });
  assert.deepEqual(wrong, { ok: false, reason: 'identity', detail: 'root' });
  assert.equal(calls, 1, 'a real identity mismatch is not retried');
  assert.equal(posts, 0, 'an identity mismatch never issues the push');
});

test('a pushed upstream origin is scoped to its own backend instance', async t => {
  // Two backends sharing one module instance: a push to A must not retarget B.
  const filename = path.resolve(__dirname, '../src/runtime/backend.cjs');
  const realRequire = createRequire(filename);
  const forwarded = [];
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), {
    module, exports: module.exports, __dirname: path.dirname(filename),
    process, Buffer, URL, AbortController, setTimeout, clearTimeout,
    require(name) {
      if (name === './forward.cjs') return { collect, async forward(req, res, target) {
        forwarded.push(target.href);
        res.writeHead(200, { 'content-type': 'text/plain' }); res.end('official');
      } };
      return realRequire(name);
    },
  }, { filename });
  const roots = ['a', 'b'].map(tag => fs.mkdtempSync(path.join(os.tmpdir(), 'devin-backend-scope-' + tag + '-')));
  for (const root of roots) fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify({ providers: [] }));
  const a = await module.exports.startBackend({ initialProxy: { httpProxy: '', httpsProxy: '', noProxy: [] }, initialUpstream: null, root: roots[0], port: 0 });
  const b = await module.exports.startBackend({ initialProxy: { httpProxy: '', httpsProxy: '', noProxy: [] }, initialUpstream: null, root: roots[1], port: 0 });
  t.after(async () => {
    await Promise.all([a.close(), b.close()]);
    for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
  });
  const { pushUpstream } = require('../src/runtime/host/upstream.cjs');
  const pushed = await pushUpstream({ root: roots[0], origin: 'http://127.0.0.1:54321', port: a.port });
  assert.deepEqual(pushed, { ok: true, custom: true });
  const rpc = API + 'GetUserStatus';
  await fetch('http://127.0.0.1:' + a.port + rpc, { method: 'POST', body: 'native' });
  await fetch('http://127.0.0.1:' + b.port + rpc, { method: 'POST', body: 'native' });
  assert.equal(forwarded.at(-2), 'http://127.0.0.1:54321' + rpc, 'A forwards to its pushed origin');
  assert.equal(forwarded.at(-1), 'https://server.codeium.com' + rpc, 'B keeps the default origin');
});

test('pushUpstream records an origin-free receipt for success and failure', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'devin-backend-receipt-'));
  fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify({ providers: [] }));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const backend = await actualBackend.startBackend({ initialProxy: { httpProxy: '', httpsProxy: '', noProxy: [] }, initialUpstream: null, root, port: 0 });
  t.after(() => backend.close());
  const { pushUpstream } = require('../src/runtime/host/upstream.cjs');
  const receiptFile = path.join(root, 'upstream-push.json');
  const receipt = () => JSON.parse(fs.readFileSync(receiptFile, 'utf8'));

  const origin = 'http://127.0.0.1:54321';
  const pushed = await pushUpstream({ root, origin, port: backend.port, source: 'auth-status' });
  assert.equal(pushed.ok, true);
  const success = receipt();
  assert.match(success.at, /^\d{4}-\d{2}-\d{2}T/, 'receipt timestamp is ISO');
  assert.deepEqual(Object.keys(success).sort(), ['at', 'custom', 'ok', 'source']);
  assert.equal(success.ok, true);
  assert.equal(success.custom, true);
  assert.equal(success.source, 'auth-status');
  assert.ok(!fs.readFileSync(receiptFile, 'utf8').includes(origin), 'the receipt never carries the pushed origin');

  const wrongRoot = root + '-wrong';
  fs.mkdirSync(wrongRoot, { recursive: true });
  const wrong = await pushUpstream({ root: wrongRoot, origin, port: backend.port, source: 'auth-status' });
  assert.equal(wrong.ok, false);
  const failure = JSON.parse(fs.readFileSync(path.join(wrongRoot, 'upstream-push.json'), 'utf8'));
  assert.match(failure.at, /^\d{4}-\d{2}-\d{2}T/);
  assert.equal(failure.source, 'auth-status');
  assert.equal('retriable' in failure, false, 'internal control flow never reaches the receipt');
  assert.deepEqual({ ok: failure.ok, reason: failure.reason }, { ok: false, reason: 'identity' });
  fs.rmSync(wrongRoot, { recursive: true, force: true });
});

test('connection failures are retried and the push still lands', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'devin-backend-push-retry-'));
  fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify({ providers: [] }));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const backend = await actualBackend.startBackend({ initialProxy: { httpProxy: '', httpsProxy: '', noProxy: [] }, initialUpstream: null, root, port: 0 });
  t.after(() => backend.close());
  const { pushUpstream } = require('../src/runtime/host/upstream.cjs');
  let calls = 0;
  const flaky = (url, options) => {
    calls += 1;
    if (calls <= 2) return Promise.reject(Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } }));
    return fetch(url, options);
  };
  const origin = 'http://127.0.0.1:54321';
  const pushed = await pushUpstream({ root, origin, port: backend.port, request: flaky });
  assert.equal(pushed.ok, true);
  assert.equal(pushed.custom, true);
  const receipt = JSON.parse(fs.readFileSync(path.join(root, 'upstream-push.json'), 'utf8'));
  assert.match(receipt.at, /^\d{4}-\d{2}-\d{2}T/);
  assert.equal(receipt.ok, true);
  assert.equal(receipt.custom, true);
  assert.ok(!fs.readFileSync(path.join(root, 'upstream-push.json'), 'utf8').includes(origin));
});

test('a non-connection failure is not retried and is recorded with its code-free reason', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'devin-backend-push-fail-'));
  fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify({ providers: [] }));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const backend = await actualBackend.startBackend({ initialProxy: { httpProxy: '', httpsProxy: '', noProxy: [] }, initialUpstream: null, root, port: 0 });
  t.after(() => backend.close());
  const { pushUpstream } = require('../src/runtime/host/upstream.cjs');
  let calls = 0;
  const boom = () => { calls += 1; return Promise.reject(new Error('boom')); };
  const result = await pushUpstream({ root, origin: 'http://127.0.0.1:54321', port: backend.port, request: boom });
  assert.equal(calls, 1, 'a plain error is not a retryable connection failure');
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'unavailable');
  const receipt = JSON.parse(fs.readFileSync(path.join(root, 'upstream-push.json'), 'utf8'));
  assert.deepEqual({ ok: receipt.ok, reason: receipt.reason, code: receipt.code },
    { ok: false, reason: 'unavailable', code: undefined });
});

test('exhausted connection retries record the transport code', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'devin-backend-push-exhaust-'));
  fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify({ providers: [] }));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const backend = await actualBackend.startBackend({ initialProxy: { httpProxy: '', httpsProxy: '', noProxy: [] }, initialUpstream: null, root, port: 0 });
  t.after(() => backend.close());
  const { pushUpstream } = require('../src/runtime/host/upstream.cjs');
  let calls = 0;
  const refused = () => { calls += 1; return Promise.reject(Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } })); };
  const result = await pushUpstream({ root, origin: 'http://127.0.0.1:54321', port: backend.port, request: refused });
  assert.equal(calls, 4, 'the first attempt plus three bounded retries');
  assert.deepEqual({ ok: result.ok, reason: result.reason, code: result.code },
    { ok: false, reason: 'unavailable', code: 'ECONNREFUSED' });
  const receipt = JSON.parse(fs.readFileSync(path.join(root, 'upstream-push.json'), 'utf8'));
  assert.deepEqual({ ok: receipt.ok, reason: receipt.reason, code: receipt.code },
    { ok: false, reason: 'unavailable', code: 'ECONNREFUSED' });
});

test('an AssignModel body with unknown top-level fields is observed, never rejected', async t => {
  const f = await fixture(t);
  const post = body => fetch(f.base + API + 'AssignModel', { method: 'POST',
    headers: { 'content-type': 'application/proto' }, body });
  await post(Buffer.concat([wire.m(2, wire.s(1, 'some-uid')), wire.m(9, wire.s(1, 'x'))]));
  const events = f.logs.filter(([event]) => event === 'assignment-request-unknown');
  assert.equal(events.length, 1, 'an out-of-contract field is reported exactly once');
  assert.deepEqual(events[0][1].fields, [9], 'only the unknown field number is recorded');
  await post(Buffer.concat([wire.m(2, wire.s(1, 'some-uid')), wire.m(6, wire.s(1, 'other-uid'))]));
  assert.equal(f.logs.filter(([event]) => event === 'assignment-request-unknown').length, 1,
    'a conforming f2/f6 request reports nothing');
});

test('the AssignModel field table matches 3.11.228 and only out-of-table fields report', async t => {
  const f = await fixture(t);
  const unknown = () => f.logs.filter(([event]) => event === 'assignment-request-unknown').length;
  const postProto = body => fetch(f.base + API + 'AssignModel', { method: 'POST',
    headers: { 'content-type': 'application/proto' }, body });
  // The verified AssignModelRequest table: f1 metadata, f2 model_router_uid,
  // f3 cascade_id, f5 chat_message_prompt, f6 fusion_lead_router_uid.
  await postProto(Buffer.concat([wire.m(1, wire.s(1, 'm')), wire.m(2, wire.s(1, 'u')), wire.m(3, wire.s(1, 'c')),
    wire.m(5, wire.s(1, 'p')), wire.m(6, wire.s(1, 'fl'))]));
  assert.equal(unknown(), 0, 'a fully populated 3.11.228 request reports nothing');
  await postProto(wire.m(4, wire.s(1, 'x')));
  await postProto(wire.m(7, wire.s(1, 'x')));
  const events = f.logs.filter(([event]) => event === 'assignment-request-unknown');
  assert.equal(events.length, 2);
  // `fields` arrays are built inside the vm realm; spread re-owns them so the
  // deepStrictEqual against test-realm literals is meaningful.
  assert.deepEqual([...events[0][1].fields], [4]);
  assert.deepEqual([...events[1][1].fields], [7]);
  const postJson = body => fetch(f.base + API + 'AssignModel', { method: 'POST',
    headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  await postJson({ metadata: {}, modelRouterUid: 'u', cascadeId: 'c', fusionLeadRouterUid: 'fl' });
  assert.equal(f.logs.filter(([event]) => event === 'assignment-request-unknown').length, 2,
    'the JSON spelling of known fields reports nothing');
  await postJson({ assignmentJwt: 'x' });
  const last = f.logs.filter(([event]) => event === 'assignment-request-unknown').at(-1);
  assert.deepEqual([...last[1].fields], ['assignmentJwt'],
    'a response-only field showing up in a request is exactly the drift signal');
});

test('a stale-instance health answer during handover is retried until identities agree', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'devin-backend-push-stale-'));
  fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify({ providers: [] }));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const backend = await actualBackend.startBackend({ initialProxy: { httpProxy: '', httpsProxy: '', noProxy: [] }, initialUpstream: null, root, port: 0 });
  t.after(() => backend.close());
  const { pushUpstream } = require('../src/runtime/host/upstream.cjs');
  const realHealth = await (await fetch('http://127.0.0.1:' + backend.port + '/health')).json();
  let healthCalls = 0;
  const staleThenReal = (url, init) => {
    if (url.endsWith('/health')) {
      healthCalls += 1;
      // First answer pretends a pooled socket served the previous instance:
      // every health field is real except the instance the control file knows.
      if (healthCalls === 1) {
        return Promise.resolve({ ok: true, json: async () => ({ ...realHealth, instanceId: 'previous-instance' }) });
      }
    }
    return fetch(url, init);
  };
  const pushed = await pushUpstream({ root, origin: null, port: backend.port, request: staleThenReal });
  assert.deepEqual(pushed, { ok: true, custom: false });
  assert.equal(healthCalls, 2, 'the retriable identity mismatch earns one more health read');
  const receipt = JSON.parse(fs.readFileSync(path.join(root, 'upstream-push.json'), 'utf8'));
  assert.match(receipt.at, /^\d{4}-\d{2}-\d{2}T/);
  assert.equal(receipt.ok, true);
  assert.equal(receipt.custom, false);
  assert.ok(!('retriable' in receipt), 'internal control flow never reaches the receipt');
});

test('the default control transport opens an independent connection per attempt', async t => {
  const { httpFetch } = require('../src/runtime/host/upstream.cjs');
  const remotePorts = [];
  const server = http.createServer((req, res) => res.end('{}'));
  server.on('connection', socket => remotePorts.push(socket.remotePort));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const url = 'http://127.0.0.1:' + server.address().port + '/health';
  const first = await httpFetch(url);
  const second = await httpFetch(url);
  assert.equal(first.ok, true);
  assert.equal(second.ok, true);
  assert.equal(remotePorts.length, 2, 'agent:false gives each request its own socket');
  assert.notEqual(remotePorts[0], remotePorts[1], 'no connection is ever reused');
});

test('a retriable identity failure lands in the receipt with its detail enum', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'devin-backend-push-detail-'));
  fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify({ providers: [] }));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const backend = await actualBackend.startBackend({ initialProxy: { httpProxy: '', httpsProxy: '', noProxy: [] }, initialUpstream: null, root, port: 0 });
  t.after(() => backend.close());
  const { pushUpstream } = require('../src/runtime/host/upstream.cjs');
  const realHealth = await (await fetch('http://127.0.0.1:' + backend.port + '/health')).json();
  // The control file and the health answer disagree on sourceId — exactly the
  // handover window this detail exists to distinguish.
  const foreignSource = (url, init) => url.endsWith('/health')
    ? Promise.resolve({ ok: true, json: async () => ({ ...realHealth, sourceId: '0'.repeat(64) }) })
    : fetch(url, init);
  const result = await pushUpstream({ root, origin: null, port: backend.port, request: foreignSource });
  assert.deepEqual({ ok: result.ok, reason: result.reason, detail: result.detail, retriable: result.retriable },
    { ok: false, reason: 'identity', detail: 'source', retriable: undefined },
    'a retriable mismatch exhausts the pauses and strips the control-flow flag');
  const receipt = JSON.parse(fs.readFileSync(path.join(root, 'upstream-push.json'), 'utf8'));
  assert.deepEqual(Object.keys(receipt).sort(), ['at', 'detail', 'ok', 'reason'], 'receipt keys stay enumerable');
  assert.equal(receipt.detail, 'source');
  assert.equal(receipt.reason, 'identity');
  assert.ok(!('retriable' in receipt));
});

test('pushUpstream rejects when health and control both omit sourceId', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'devin-backend-push-no-source-'));
  fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify({ providers: [] }));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const backend = await actualBackend.startBackend({ initialProxy: { httpProxy: '', httpsProxy: '', noProxy: [] }, initialUpstream: null, root, port: 0 });
  t.after(() => backend.close());
  const { pushUpstream } = require('../src/runtime/host/upstream.cjs');
  const control = JSON.parse(fs.readFileSync(controlFile(root), 'utf8'));
  delete control.sourceId;
  fs.writeFileSync(controlFile(root), JSON.stringify(control));
  const realHealth = await (await fetch('http://127.0.0.1:' + backend.port + '/health')).json();
  let posts = 0;
  const missingSource = (url, init) => {
    if (url.endsWith('/health')) {
      const health = { ...realHealth };
      delete health.sourceId;
      return Promise.resolve({ ok: true, json: async () => health });
    }
    posts += 1;
    return fetch(url, init);
  };
  const result = await pushUpstream({ root, origin: null, port: backend.port, request: missingSource });
  assert.deepEqual({ ok: result.ok, reason: result.reason, detail: result.detail },
    { ok: false, reason: 'identity', detail: 'source' },
    'two missing sourceIds must never authenticate by comparing equal');
  assert.equal(posts, 0, 'the bearer endpoint is never reached');
});

test('an already-aborted signal rejects httpFetch instead of crashing the host', async () => {
  const { httpFetch } = require('../src/runtime/host/upstream.cjs');
  const { isConnectionFailure } = require('../src/runtime/host/retry.cjs');
  // Deactivation can hand an aborted signal to a push that has not connected
  // yet. Destroying the request before any 'error' listener existed would emit
  // an unhandled error event and take the extension host down with it.
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(httpFetch('http://127.0.0.1:9/health', { signal: controller.signal }),
    error => isConnectionFailure(error), 'an aborted control request is a connection-layer failure');
});

test('the mirror option widens the catalog scope while the stored allowlist stays restricted', async t => {
  const f = await fixture(t);
  const headers = { authorization: 'Bearer ' + f.control().token, 'content-type': 'application/json' };
  f.setForwardHook((req, options) => options.onAllowedUids?.({ kind: 'restricted', uids: ['swe-2-max'] }));
  await fetch(f.base + API + 'GetUserStatus', { method: 'POST', body: 'native' });
  const pushed = await fetch(f.base + '/_runtime/native-models', { method: 'POST', headers, body: JSON.stringify({ models: [
    { uid: 'swe-2-max', label: 'SWE-2 Max', disabled: false, isModelRouter: false, harnessUids: ['swe-1p6'] },
    { uid: 'swe-odd', label: 'Odd', disabled: false, isModelRouter: false, harnessUids: ['odd-harness'] },
    { uid: 'gpt-5-6-luna-high', label: 'GPT-5.6 Luna High', disabled: false, isModelRouter: false, harnessUids: ['gpt-5p6'] },
  ] }) });
  assert.equal(pushed.status, 200);
  const listed = await (await fetch(f.base + '/_runtime/native-models', { headers })).json();
  assert.equal(listed.allowedMode, 'restricted');
  assert.deepEqual(listed.allowedUids, ['swe-2-max']);
  let getCatalog;
  f.setForwardHook((req, options) => { getCatalog ??= options.getCatalog; });
  await fetch(f.base + API + 'GetUserStatus', { method: 'POST', body: 'native' });
  assert.ok(getCatalog, 'forward captured the live catalog builder');
  const config = JSON.parse(fs.readFileSync(path.join(f.root, 'config.json'), 'utf8'));
  const matrix = catalog => [...catalog.matrixUids].sort();
  const roleUids = catalog => Object.values(catalog.rolePool).flatMap(items => items.map(item => item.uid)).sort();
  // This fixture cannot exercise the restricted scope itself: backend.cjs runs
  // in a vm realm, so its `allowedUids` Set fails `instanceof Set` inside the
  // main-realm buildRoleLists and always reads as unrestricted. The restricted
  // vs open comparison lives in panel-manager.test.cjs (single realm). What
  // stays assertable here: the mirrored catalog equals an unrestricted build,
  // and the stored allowlist verdict is untouched by the wider scope.
  const restricted = getCatalog();
  assert.deepEqual(matrix(restricted), matrix(buildCatalog(config, listed.models, null)),
    'in this vm harness the stored Set always reads as unrestricted (see comment above)');
  const mirrorConfig = { ...config, mirrorNativeAllowlist: true };
  fs.writeFileSync(path.join(f.root, 'config.json'), JSON.stringify(mirrorConfig));
  const mirrored = getCatalog();
  const expectedOpen = buildCatalog(mirrorConfig, listed.models, null);
  assert.deepEqual(matrix(mirrored), matrix(expectedOpen), 'the mirrored scope matches an unrestricted allowlist');
  assert.deepEqual(roleUids(mirrored), roleUids(expectedOpen));
  assert.equal(mirrored.mirrorNativeAllowlist, true);
  const after = await (await fetch(f.base + '/_runtime/native-models', { headers })).json();
  assert.equal(after.allowedMode, 'restricted', 'the stored mode is untouched by the wider catalog scope');
  assert.deepEqual(after.allowedUids, ['swe-2-max']);
});

test('picker group fields survive the push/read roundtrip and invalid values are dropped', async t => {
  const f = await fixture(t);
  const { pushNativeModels } = require('../src/runtime/host/native-models.cjs');
  const endpoint = f.base + '/_runtime/native-models';
  const rich = [
    { uid: 'swe-2-high', label: 'SWE-2 High', disabled: false, isModelRouter: false, harnessUids: ['swe-1p6'],
      pickerGroup: 'Official', pickerGroupRank: 2 },
    { uid: 'swe-2-low', label: 'SWE-2 Low', disabled: false, isModelRouter: false, harnessUids: ['swe-1p6'],
      pickerGroup: 'x'.repeat(65), pickerGroupRank: -4 },
  ];
  const pushed = await pushNativeModels({ root: f.root, port: f.backend.port, models: rich });
  assert.equal(pushed.pushed, 2);
  const read = await (await fetch(endpoint, { headers: { authorization: 'Bearer ' + f.control().token } })).json();
  const high = read.models.find(entry => entry.uid === 'swe-2-high');
  assert.deepEqual([high.pickerGroup, high.pickerGroupRank], ['Official', 2], 'valid group fields round-trip verbatim');
  const low = read.models.find(entry => entry.uid === 'swe-2-low');
  assert.ok(low, 'an entry with invalid group fields is still ingested');
  assert.equal(low.pickerGroup, undefined, 'an overlong group name is dropped, not stored');
  assert.equal(low.pickerGroupRank, undefined, 'a negative rank is dropped, not stored');
});

test('a server error is logged with its code and does not settle stopped', async t => {
  const f = await fixture(t);
  let settled = false;
  f.backend.stopped.then(() => { settled = true; });
  f.backend.server.emit('error', Object.assign(new Error('synthetic'), { code: 'EMFILE' }));
  await new Promise(resolve => setImmediate(resolve));
  const event = f.logs.find(([name]) => name === 'server-error');
  assert.ok(event, 'the async server error is observed');
  assert.equal(event[1].code, 'EMFILE');
  assert.equal(settled, false, 'an error event alone never settles the runtime');
  assert.equal((await f.health()).service, 'devin-fusion-byok', 'the server keeps answering');
});

test('fatalFrames projects only allowlisted relative frames, never messages or function names', () => {
  const { fatalFrames } = actualBackend;
  const backendPath = path.resolve(__dirname, '../src/runtime/backend.cjs');
  const error = {
    stack: [
      'Error: secret-token-xyz must never propagate',
      `    at leakSecret (${backendPath}:10:5)`,
      '    at evilFn (/tmp/unknown/evil.cjs:1:1)',
      '    at assert (node:internal/assert:14:3)',
      '    at node:net:100:20',
    ].join('\n'),
  };
  const frames = fatalFrames(error);
  assert.deepEqual(frames, ['runtime/backend.cjs:10:5', 'node:internal/assert:14:3', 'node:net:100:20']);
  const rendered = JSON.stringify(frames);
  assert.ok(!rendered.includes('secret'), 'message text never propagates');
  assert.ok(!rendered.includes('leakSecret'), 'function names never propagate');
  assert.ok(!rendered.includes('evil'), 'unknown paths never propagate');
  assert.ok(!rendered.includes(backendPath), 'absolute paths never propagate');
  assert.deepEqual(fatalFrames(null), []);
  assert.deepEqual(fatalFrames({}), []);
  assert.deepEqual(fatalFrames({ stack: 42 }), []);
  // Output is bounded at four frames even when more sanctioned frames exist.
  const many = {
    stack: ['Error: x',
      ...Array.from({ length: 10 }, (_, index) => `    at f${index} (${backendPath}:${index + 1}:1)`)].join('\n'),
  };
  const bounded = fatalFrames(many);
  assert.equal(bounded.length, 4);
  assert.deepEqual(bounded, ['runtime/backend.cjs:1:1', 'runtime/backend.cjs:2:1', 'runtime/backend.cjs:3:1', 'runtime/backend.cjs:4:1']);
});

test('close logs stopping before server-closed with the draining flag set', async t => {
  const f = await fixture(t);
  await f.backend.close();
  const names = f.logs.map(([name]) => name);
  const stopping = names.indexOf('stopping');
  const closed = names.indexOf('server-closed');
  assert.ok(stopping !== -1, 'stopping is logged');
  assert.ok(closed !== -1, 'server-closed is logged');
  assert.ok(stopping < closed, 'stopping precedes server-closed');
  const closedFields = f.logs[closed][1];
  assert.equal(closedFields.draining, true, 'the close event observes the draining state');
});
