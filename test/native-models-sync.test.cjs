'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const os = require('node:os');
const { createRequire } = require('node:module');
const vm = require('node:vm');
const { startBackend } = require('../src/runtime/backend.cjs');
const { controlFile } = require('../src/runtime/contract.cjs');
const { runtimeIdentity } = require('../src/runtime/source-identity.cjs');
const { readNativeModels, pushNativeModels } = require('../src/runtime/host/native-models.cjs');
const { collect } = require('../src/runtime/forward.cjs');
const { createManager } = require('../src/panel/manager.cjs');
const { buildCatalog, buildRoleLists, collectAllowedUids } = require('../src/catalog.cjs');
const { loadNativeCache } = require('../src/runtime/native-cache.cjs');
const { s, v } = require('../src/protocol/wire.cjs');
const API = '/exa.api_server_pb.ApiServerService/';

const fixtureJson = JSON.parse(fs.readFileSync(__dirname + '/fixtures/real-picker.json', 'utf8'));
const upstream = { clientModelConfigs: [
  ...fixtureJson.natives.map(record => ({ modelUid: record.uid, label: record.label, disabled: !!record.disabled,
    modelInfo: { harnessUids: record.harnesses || [], isModelRouter: !!record.router },
    ...(record.family?.length ? { modelFamilyMetadata: { entries: record.family.map(dim => ({ key: dim.key, value: { order: dim.order, name: dim.name } })) } } : {}) })),
  ...fixtureJson.fusions.map(record => ({ modelUid: record.uid, label: record.label, disabled: !!record.disabled,
    modelInfo: { harnessUids: ['fusion'], isModelRouter: true },
    modelFamilyMetadata: { entries: (record.family || []).map(dim => ({ key: dim.key, value: { order: dim.order, name: dim.name } })) } })),
] };

async function backendFixture(t, { natives = upstream, hold = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dfbyok-sync-'));
  fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify({
    providers: [{ id: 'load', name: 'load', baseUrl: 'https://load.invalid/v1', apiKey: 'fixture-secret', apiFormat: 'openai',
      models: [{ id: 'gpt-6-astra', label: 'gpt-6-astra' }] }] }));
  const forwarded = [], held = new Map();
  let payload = natives;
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
          forwarded.push({ target: target.href, url: req.url });
          if (/ModelConfigs|GetUserStatus/.test(req.url)) {
            options.onNativeModels?.(require('../src/catalog.cjs').collectNativeModels(payload, { rpc: 'GetCliModelConfigs', format: { json: true } }));
          }
          if (hold) held.set(req.url, res);
          else { res.writeHead(200, { 'content-type': 'text/plain' }); res.end('official'); }
        },
      };
      return realRequire(name);
    },
  }, { filename });
  const backend = await module.exports.startBackend({ initialProxy: { httpProxy: '', httpsProxy: '', noProxy: [] }, initialUpstream: null, root, port: 0, log: () => {} });
  const base = 'http://127.0.0.1:' + backend.port;
  t.after(async () => { for (const res of held.values()) res.end(); await backend.close(); fs.rmSync(root, { recursive: true, force: true }); });
  return { root, backend, base, forwarded, setPayload: value => { payload = value; } };
}

test('readNativeModels returns the backend observed catalog with dimensions intact', async t => {
  const f = await backendFixture(t);
  await fetch(f.base + API + 'GetCliModelConfigs', { method: 'POST', body: 'trigger' });
  const result = await readNativeModels({ root: f.root, port: f.backend.port });
  assert.equal(result.status, 'ready');
  const luna = result.models.find(entry => entry.uid === 'gpt-5-6-luna-high');
  assert.deepEqual(luna?.sidekickDimension, undefined, 'plain natives carry no dimension');
  const official = result.models.find(entry => entry.uid === 'fusion-claude-fable-5-1-medium-sidekick-gpt-5-6-luna-high');
  assert.deepEqual(official.sidekickDimension, { order: 6, name: 'GPT-5.6 Luna High', fastModeOrder: 0 });
  assert.ok(result.models.length >= 19, 'all sanitized upstream records are exposed');
  assert.equal(result.models.some(entry => entry.uid === 'dfbyok-provider-3490cae1-c564-42ae-afe9-cfba2b5-gpt-6-astra-801ca1a9934850b2'), false,
    'own models are excluded from native observations');
});

test('the endpoint rejects wrong and missing bearer tokens and browser origins', async t => {
  const f = await backendFixture(t);
  for (const headers of [{}, { authorization: 'Bearer deadbeef' }, { authorization: 'bearer ' + '0'.repeat(64) }]) {
    const response = await fetch(f.base + '/_runtime/native-models', { headers });
    assert.equal(response.status, 403, JSON.stringify(headers));
  }
  const control = JSON.parse(fs.readFileSync(controlFile(f.root), 'utf8'));
  const origin = await fetch(f.base + '/_runtime/native-models', { headers: { authorization: 'Bearer ' + control.token, origin: 'https://evil.invalid' } });
  assert.equal(origin.status, 403, 'Origin-bearing requests are rejected before auth');
  const healthOrigin = await fetch(f.base + '/health', { headers: { origin: 'http://localhost' } });
  assert.equal(healthOrigin.status, 403);
  const ok = await fetch(f.base + '/_runtime/native-models', { headers: { authorization: 'Bearer ' + control.token } });
  assert.equal(ok.status, 200);
  const body = await ok.json();
  assert.equal(body.instanceId, control.instanceId);
  assert.equal(body.token, undefined, 'the token never appears in responses');
});

test('readNativeModels fails closed on foreign roots, stale receipts and unsupported backends', async t => {
  const f = await backendFixture(t);
  await assert.rejects(readNativeModels({ root: f.root + '-other', port: f.backend.port }), /native_catalog_identity/,
    'a different root id is not this backend');
  const foreign = fs.mkdtempSync(path.join(os.tmpdir(), 'dfbyok-foreign-'));
  fs.writeFileSync(path.join(foreign, 'config.json'), '{}');
  const foreignBackend = await startBackend({ initialProxy: { httpProxy: '', httpsProxy: '', noProxy: [] }, root: foreign, port: 0, log: () => {} });
  t.after(async () => { await foreignBackend.close(); fs.rmSync(foreign, { recursive: true, force: true }); });
  await assert.rejects(readNativeModels({ root: f.root, port: foreignBackend.port }), /native_catalog_identity/,
    'the control file must match the live instance identity');
  const control = JSON.parse(fs.readFileSync(controlFile(f.root), 'utf8'));
  fs.writeFileSync(controlFile(f.root), JSON.stringify({ ...control, token: '0'.repeat(64) }));
  await assert.rejects(readNativeModels({ root: f.root, port: f.backend.port }), /native_catalog_unavailable/,
    'a stale receipt token is rejected by the live backend');
  await f.backend.close();
  const restarted = await startBackend({ initialProxy: { httpProxy: '', httpsProxy: '', noProxy: [] }, root: f.root, port: f.backend.port, log: () => {} });
  t.after(() => restarted.close());
  const fresh = JSON.parse(fs.readFileSync(controlFile(f.root), 'utf8'));
  assert.notEqual(fresh.instanceId, control.instanceId);
  assert.notEqual(fresh.token, control.token);
  const after = await readNativeModels({ root: f.root, port: f.backend.port });
  assert.equal(after.status, 'empty', 'a restarted backend reports only its own observations');
  const legacy = await (async () => {
    const server = require('node:http').createServer((req, res) => {
      if (req.url === '/health') { res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ...runtimeIdentity(f.root), instanceId: 'legacy', managementProtocol: 1, activeRequests: 0, draining: false })); return; }
      res.writeHead(404); res.end();
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    return server;
  })();
  t.after(() => legacy.close());
  const unsupported = await readNativeModels({ root: f.root, port: legacy.address().port });
  assert.equal(unsupported.status, 'unsupported', 'an older backend without the capability reports unsupported');
});

test('createManager.ready hydrates panel state from a synced backend with zero LS observations', async t => {
  const f = await backendFixture(t);
  await fetch(f.base + API + 'GetUserStatus', { method: 'POST', body: 'trigger' });
  const saved = JSON.parse(fs.readFileSync(path.join(f.root, 'config.json'), 'utf8'));
  let status = 'loading';
  const backendModels = [];
  const manager = createManager({
    read: () => JSON.parse(fs.readFileSync(path.join(f.root, 'config.json'), 'utf8')),
    write: next => fs.writeFileSync(path.join(f.root, 'config.json'), JSON.stringify(next)),
    nativeModels: () => backendModels,
    nativeCatalogStatus: () => status,
    refreshNativeModels: async () => {
      const result = await readNativeModels({ root: f.root, port: f.backend.port });
      status = result.status;
      backendModels.length = 0;
      backendModels.push(...result.models);
    },
  });
  const state = await manager.dispatch('ready');
  assert.equal(state.nativeCatalogStatus, 'ready');
  const members = (state.nativeFamilies || []).flatMap(family => family.members);
  const member = uid => members.find(entry => entry.uid === uid);
  const expected = { 'swe-2-medium': true, 'swe-2-high': true,
    'gpt-5-6-luna-high': true, 'gpt-5-6-sol-high': true, 'glm-5-2': true };
  for (const [uid] of Object.entries(expected)) {
    const row = member(uid);
    assert.ok(row, uid + ' must appear in the panel official list');
    assert.equal(row.eligible, true, uid + ' must be eligible via backend observations');
  }
  assert.equal(member('swe-2-max')?.eligible, true);
  assert.equal(member('gpt-5-6-luna-high-priority')?.eligible, true);
  const built = buildCatalog(saved, backendModels);
  const luna = Object.values(built.fusions).find(fusion => fusion.sidekickUid === 'gpt-5-6-luna-high');
  assert.ok(luna, 'the synced native Sidekick is mirrored once its harness is known');
  assert.deepEqual(luna.sidekickHarnessUids, ['gpt-5p6-codex', 'gpt-5p6'], 'the mirrored combination uses the synced native harness');
  assert.ok(state.fusionCount > 0, 'the mirrored combinations are reported to the panel');
  const lead = built.rolePool.lead.find(item => item.ref.providerId);
  const created = await manager.dispatch('setRoleModel', { role: 'lead', enabled: true, model: lead.ref });
  assert.ok(created.roleLists.lead.some(item => item.ref.providerId === lead.ref.providerId && item.selected));
  const fresh = buildCatalog(JSON.parse(fs.readFileSync(path.join(f.root, 'config.json'), 'utf8')), backendModels);
  assert.deepEqual(Object.values(fresh.fusions).find(fusion => fusion.sidekickUid === 'gpt-5-6-luna-high').sidekickHarnessUids, ['gpt-5p6-codex', 'gpt-5p6']);
  assert.ok(!JSON.stringify(state).includes('fixture-secret'), 'no credentials leak into public state');
  const roleLists = buildRoleLists(saved, backendModels);
  assert.ok(roleLists.lead.some(r => (r.memberUids || [r.ref.nativeUid]).includes('claude-fable-5-1-medium')), 'Claude Lead is present from backend observations');
  const nativeCreated = await manager.dispatch('setRoleModel', { role: 'lead', enabled: true, model: { nativeUid: 'claude-fable-5-1-medium' } });
  assert.ok(Object.values(buildCatalog(JSON.parse(fs.readFileSync(path.join(f.root, 'config.json'), 'utf8')), backendModels).fusions)
    .some(fusion => fusion.leadUid === 'claude-fable-5-1-medium'), 'the native Lead is mirrored too');
  // Native Leads are grouped into effort families, so the uid shows up as a member.
  assert.ok(nativeCreated.roleLists.lead.some(item =>
    (item.memberUids || [item.ref.nativeUid]).includes('claude-fable-5-1-medium') && item.selected));
});

test('backend observations remain scoped to the live instance', async t => {
  const f = await backendFixture(t);
  await fetch(f.base + API + 'GetCliModelConfigs', { method: 'POST', body: 'trigger' });
  const first = await readNativeModels({ root: f.root, port: f.backend.port });
  assert.equal(first.status, 'ready');
  f.setPayload([]);
  const control = JSON.parse(fs.readFileSync(controlFile(f.root), 'utf8'));
  const raw = await fetch(f.base + '/_runtime/native-models', { headers: { authorization: 'Bearer ' + control.token } });
  const body = await raw.json();
  assert.ok(body.models.length > 0, 'backend records persist per instance until replaced by fresh observations');
});

test('readNativeModels retries once on connection-level failures', async t => {
  const f = await backendFixture(t);
  let calls = 0;
  const request = (url, options) => {
    calls += 1;
    if (calls === 1) { const error = new TypeError('fetch failed'); error.cause = { code: 'ECONNRESET' }; return Promise.reject(error); }
    return fetch(url, options);
  };
  const result = await readNativeModels({ root: f.root, port: f.backend.port, request });
  assert.equal(result.status, 'empty');
  assert.equal(calls, 3, 'the first attempt dies on /health; the retry issues /health and /_runtime/native-models');
});

test('readNativeModels never retries identity rejections', async t => {
  const f = await backendFixture(t);
  let calls = 0;
  const request = (url, options) => { calls += 1; return fetch(url, options); };
  await assert.rejects(readNativeModels({ root: f.root + '-other', port: f.backend.port, request }), /native_catalog_identity/);
  assert.equal(calls, 1, 'identity failures are not connection failures and must not be retried');
});

test('pushNativeModels pins the expected backend instance before control access or POST', async t => {
  const f = await backendFixture(t);
  const model = { uid: 'swe-2-high', label: 'P', disabled: false, isModelRouter: false, harnessUids: ['h'] };
  const requested = [];
  const request = (url, options) => {
    requested.push({ url: String(url), method: options?.method || 'GET' });
    return fetch(url, options);
  };
  const originalRead = fs.readFileSync;
  let controlReads = 0;
  fs.readFileSync = (file, ...args) => {
    if (String(file).endsWith('runtime-control.json')) controlReads += 1;
    return originalRead(file, ...args);
  };
  let result;
  try {
    result = await pushNativeModels({ root: f.root, port: f.backend.port, models: [model], expectedInstance: 'not-this-backend', request });
  } finally { fs.readFileSync = originalRead; }
  assert.deepEqual(result, { pushed: 0, reason: 'identity' });
  assert.equal(controlReads, 0, 'an instance mismatch must stop before opening the control receipt');
  assert.deepEqual(requested, [{ url: f.base + '/health', method: 'GET' }], 'the mismatch never reaches the ingest POST');
});

// A minimal stand-in backend: the real backend only ever serves normalized
// entries, so proving the reader keeps failing closed on malformed payloads
// needs a server that can emit them.
async function fakeCatalogBackend(t, { models, allowedUids, allowedMode }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dfbyok-fake-'));
  const identity = runtimeIdentity(root);
  const instanceId = 'fake-instance';
  const token = 'f'.repeat(64);
  fs.writeFileSync(controlFile(root), JSON.stringify({ rootId: identity.rootId, instanceId, sourceId: identity.sourceId, token }));
  let payload = { instanceId, models, ...(allowedUids ? { allowedUids } : {}), ...(allowedMode ? { allowedMode } : {}) };
  const server = http.createServer((req, res) => {
    if (req.url === '/health') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ...identity, instanceId, nativeModelsProtocol: 1 }));
      return;
    }
    if (req.url === '/_runtime/native-models' && req.headers.authorization === 'Bearer ' + token) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(payload));
      return;
    }
    res.writeHead(403); res.end();
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { server.close(); fs.rmSync(root, { recursive: true, force: true }); });
  return { root, port: server.address().port, setPayload: next => { payload = { instanceId, ...next }; } };
}

test('readNativeModels returns canonical observation fields through the shared normalizer', async t => {
  const backend = await fakeCatalogBackend(t, { models: [
    { uid: 'swe-full', label: 'SWE Full', disabled: false, isModelRouter: false, harnessUids: ['h1'],
      familyUid: 'fam-full', kind: 3, pickerListed: false, sources: ['cli'],
      maxTokens: 200000, maxOutputTokens: 4096, supportsImages: true,
      sidekickDimension: { order: 2, name: 'S', fastModeOrder: 1 },
      fusionMetadata: [{ key: 'Sidekick', order: 2, name: 'S' }] },
  ], allowedUids: ['swe-full', 'dfbyok-own', 'swe-full'], allowedMode: 'restricted' });
  const result = await readNativeModels({ root: backend.root, port: backend.port });
  assert.equal(result.status, 'ready');
  assert.equal(result.instanceId, 'fake-instance');
  const [record] = result.models;
  assert.equal(record.familyUid, 'fam-full');
  assert.equal(record.kind, 3);
  assert.equal(record.pickerListed, false, 'a false verdict survives the endpoint round trip');
  assert.deepEqual(record.sources, ['cli']);
  assert.deepEqual(record.sidekickDimension, { order: 2, name: 'S', fastModeOrder: 1 });
  assert.deepEqual(record.fusionMetadata, [{ key: 'Sidekick', order: 2, name: 'S', controlType: 0 }]);
  assert.equal(record.maxTokens, 200000);
  assert.equal(record.maxOutputTokens, 4096);
  assert.equal(record.supportsImages, true);
  assert.deepEqual(result.allowedUids, ['swe-full'], 'the allowlist is deduped, sorted and stripped of own uids');
  assert.equal(result.allowedMode, 'restricted');
});

test('readNativeModels requires an explicit empty array for unrestricted mode', async t => {
  const f = await fakeCatalogBackend(t, { models: [] });
  f.setPayload({ models: [], allowedMode: 'unrestricted' });
  assert.equal((await readNativeModels({ root: f.root, port: f.port })).allowedMode, 'unknown',
    'a missing uid array is not proof of unrestricted access');
  f.setPayload({ models: [], allowedMode: 'unrestricted', allowedUids: ['swe-full'] });
  assert.equal((await readNativeModels({ root: f.root, port: f.port })).allowedMode, 'unknown',
    'a nonempty uid array contradicts unrestricted mode');
  f.setPayload({ models: [], allowedMode: 'unrestricted', allowedUids: [] });
  assert.equal((await readNativeModels({ root: f.root, port: f.port })).allowedMode, 'unrestricted');
  f.setPayload({ models: [], allowedMode: 'restricted', allowedUids: ['swe-full'] });
  assert.equal((await readNativeModels({ root: f.root, port: f.port })).allowedMode, 'restricted');
});

test('readNativeModels still fails closed on malformed catalog entries', async t => {
  const f = await fakeCatalogBackend(t, { models: [] });
  const valid = { uid: 'swe-ok', disabled: false, isModelRouter: false, harnessUids: ['h'] };
  for (const models of [
    [{ ...valid, disabled: 'yes' }],
    [{ ...valid, isModelRouter: 'no' }],
    [{ ...valid, harnessUids: 'h' }],
    [{ ...valid, harnessUids: [7] }],
    [{ uid: 'dfbyok-leftover', disabled: false, isModelRouter: false, harnessUids: [] }],
    [{ uid: 'x'.repeat(300), disabled: false, isModelRouter: false, harnessUids: [] }],
    [{ ...valid, fusionMetadata: 'nope' }],
    [{ ...valid, fusionMetadata: [{ key: 'Sidekick', order: 1 }] }],
    [{ ...valid, fusionMetadata: [{ key: 'A', order: 1, name: 'a' }, { key: 'A', order: 2, name: 'b' }] }],
    [valid, { uid: 'bad', disabled: 'maybe', isModelRouter: false, harnessUids: [] }],
  ]) {
    f.setPayload({ models });
    await assert.rejects(readNativeModels({ root: f.root, port: f.port }), /native_catalog_invalid/,
      'a malformed entry must reject the whole read, not be skipped');
  }
  f.setPayload({ models: [valid] });
  const ok = await readNativeModels({ root: f.root, port: f.port });
  assert.equal(ok.status, 'ready', 'a structurally valid entry still reads back');
});

// Minimal createCatalogSync harness: only ../runtime/host/native-models.cjs is
// stubbed, so the push/read paths never reach a real backend.
function syncFixture({ read = async () => ({ status: 'ready', models: [] }), pushIntervalMs = 5000,
  push = () => Promise.resolve({ pushed: 0, reason: 'unavailable' }) } = {}) {
  const logs = [], pushes = [];
  const filename = path.resolve(__dirname, '../src/activation/catalog-sync.cjs');
  const realRequire = createRequire(filename);
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), {
    module, exports: module.exports,
    AbortController, setTimeout, clearTimeout, setInterval, clearInterval, structuredClone,
    require(name) {
      if (name === '../runtime/host/native-models.cjs') return {
        isUpstreamUid: realRequire('../runtime/host/native-models.cjs').isUpstreamUid,
        readNativeModels: read,
        pushNativeModels: options => { pushes.push(options); return push(options); },
      };
      if (name.startsWith('.') || name.startsWith('node:')) return realRequire(name);
      assert.fail('unexpected require ' + name);
    },
  }, { filename });
  const { live, superseded } = realRequire('./liveness.cjs');
  const lifecycle = { activationDisposed: false, activationGeneration: 0 };
  const config = () => ({});
  let changes = 0;
  const sync = module.exports.createCatalogSync({ root: '/nonexistent', config,
    lifecycleView: {
      isLive: () => live(lifecycle, config),
      isDisposed: () => lifecycle.activationDisposed,
      generation: () => lifecycle.activationGeneration,
      isSuperseded: generation => superseded(lifecycle, config, generation),
    },
    log: (event, data) => logs.push({ event, data }),
    onChange: () => { changes += 1; }, pushIntervalMs });
  return { sync, logs, pushes, changes: () => changes };
}

const OBSERVED_ENTRY = { uid: 'swe-2-high', label: 'P', disabled: false, isModelRouter: false, harnessUids: ['swe-1p6'] };

test('the observation channel reports the synced catalog size too', () => {
  const f = syncFixture();
  f.sync.observeModels([OBSERVED_ENTRY]);
  const entry = f.logs.find(line => line.event === 'native-sync');
  assert.ok(entry, 'observeNativeModels must log native-sync just like refresh does');
  assert.equal(entry.data.count, 1);
  assert.equal(f.changes(), 1, 'the observation channel commits through onChange exactly once');
});

test('local observations survive a backend-empty refresh in the published view', async () => {
  const f = syncFixture();
  f.sync.observeModels([OBSERVED_ENTRY]);
  await f.sync.refresh();
  assert.ok(f.sync.read().models.some(e => e.uid === 'swe-2-high'),
    'the retained observation pool must repopulate the rebuilt view');
});

test('a failed read keeps the published catalog instead of wiping it', async () => {
  const BACKEND_ENTRY = { uid: 'gpt-5-6-luna-high', label: 'L', disabled: false, isModelRouter: false, harnessUids: ['gpt-5p6'] };
  let result = { status: 'ready', models: [BACKEND_ENTRY] };
  const f = syncFixture({ read: async () => result });
  await f.sync.refresh();
  assert.ok(f.sync.read().models.some(e => e.uid === 'gpt-5-6-luna-high'));
  const revision = f.sync.diagnostics().revision;
  result = { status: 'unavailable', models: [] };
  await f.sync.refresh();
  assert.ok(f.sync.read().models.some(e => e.uid === 'gpt-5-6-luna-high'),
    'an unavailable read must not wipe backend-sourced entries');
  assert.equal(f.sync.read().status, 'unavailable');
  assert.equal(f.sync.diagnostics().revision, revision,
    'retaining the view must not advance the revision');
  assert.ok(f.logs.some(line => line.event === 'native-refresh-retained'),
    'the guard must be observable in logs');
  assert.equal(f.changes(), 2, 'each refresh commits through onChange exactly once, including the retained path');
});

test('empty and unsupported answers are not authoritative: the view is retained and the wait stays pending', async () => {
  for (const status of ['empty', 'unsupported']) {
    const BACKEND_ENTRY = { uid: 'gpt-5-6-luna-high', label: 'L', disabled: false, isModelRouter: false, harnessUids: ['gpt-5p6'] };
    let result = { status: 'ready', models: [BACKEND_ENTRY] };
    const f = syncFixture({ read: async () => result });
    await f.sync.refresh();
    assert.ok(f.sync.read().models.some(e => e.uid === 'gpt-5-6-luna-high'));
    result = { status, models: [] };
    await f.sync.refresh();
    let resolved = false;
    void f.sync.whenAuthoritative().then(() => { resolved = true; });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.sync.read().models.some(e => e.uid === 'gpt-5-6-luna-high'), true,
      status + ' is observable but not proof of completeness — backend-sourced entries are retained');
    assert.equal(f.sync.read().status, status, 'the status itself is still reported');
    assert.equal(resolved, false, status + ' never releases a waiter that authority already dropped');
    assert.equal(f.sync.read().authoritative, false);
    // A later ready answer with models re-establishes authority and releases
    // waiters registered during the non-authoritative spell.
    result = { status: 'ready', models: [BACKEND_ENTRY] };
    await f.sync.refresh();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(resolved, true, 'ready with models releases the pending wait');
    assert.equal(f.sync.read().authoritative, true);
  }
});

test('readNativeModels passes a valid family uid through and ignores malformed ones', async t => {
  const f = await backendFixture(t, { natives: { clientModelConfigs: [
    { modelUid: 'glm-5-2', label: 'GLM', disabled: false, modelInfo: { harnessUids: ['h'], isModelRouter: false, modelFamilyUid: 'glm-5.2' } },
    { modelUid: 'glm-5-2-1m', label: 'GLM 1M', disabled: false, modelInfo: { harnessUids: ['h'], isModelRouter: false, modelFamilyUid: 'x'.repeat(200) } },
    { modelUid: 'swe-x', label: 'SWE', disabled: false, modelInfo: { harnessUids: ['h'], isModelRouter: false, modelFamilyUid: 42 } },
  ] } });
  await fetch(f.base + API + 'GetCliModelConfigs', { method: 'POST', body: 'trigger' });
  const result = await readNativeModels({ root: f.root, port: f.backend.port });
  assert.equal(result.status, 'ready');
  assert.equal(result.models.find(e => e.uid === 'glm-5-2')?.familyUid, 'glm-5.2');
  assert.equal(result.models.find(e => e.uid === 'glm-5-2-1m')?.familyUid, undefined,
    'overlong family ids are dropped, not thrown');
  assert.equal(result.models.find(e => e.uid === 'swe-x')?.familyUid, undefined,
    'non-string family ids are dropped, not thrown');
});

test('verified backend echoes transition the allowlist without moving the model revision', async () => {
  const base = { status: 'ready', models: [OBSERVED_ENTRY], instanceId: 'backend-a' };
  let result = { ...base, allowedUids: ['A1'], allowedMode: 'restricted' };
  const f = syncFixture({ read: async () => result });
  assert.equal(f.sync.read().allowedMode, 'unknown', 'cold start has no verified allowlist verdict');
  await f.sync.refresh();
  assert.equal(f.sync.read().allowedMode, 'restricted');
  assert.deepEqual([...f.sync.read().allowedUids], ['A1']);
  const revision = f.sync.diagnostics().revision;
  const changes = f.changes();

  result = { ...base, allowedUids: ['A2'], allowedMode: 'restricted' };
  await f.sync.refresh();
  assert.deepEqual([...f.sync.read().allowedUids], ['A2']);
  result = { ...base, allowedUids: [], allowedMode: 'unrestricted' };
  await f.sync.refresh();
  assert.equal(f.sync.read().allowedMode, 'unrestricted');
  assert.equal(f.sync.read().allowedUids.size, 0);
  result = { ...base, allowedUids: ['B1'], allowedMode: 'restricted' };
  await f.sync.refresh();
  assert.equal(f.sync.read().allowedMode, 'restricted');
  assert.deepEqual([...f.sync.read().allowedUids], ['B1']);
  assert.equal(f.sync.diagnostics().revision, revision,
    'allowlist-only transitions are UI/cache state, not a model upload revision');
  assert.equal(f.changes(), changes + 3, 'every echo refresh still commits the UI/cache publication');
});

test('missing or malformed echoes retain the last verified allowlist', async () => {
  const base = { status: 'ready', models: [OBSERVED_ENTRY], instanceId: 'backend-a' };
  let result = { ...base, allowedUids: ['B1'], allowedMode: 'restricted' };
  const f = syncFixture({ read: async () => result });
  await f.sync.refresh();
  assert.deepEqual([...f.sync.read().allowedUids], ['B1']);
  for (const next of [
    { status: 'unavailable', models: [] },
    { ...base },
    { ...base, allowedUids: ['X1'], allowedMode: 'unrestricted' },
    { ...base, allowedUids: ['X1'], allowedMode: 'unknown' },
    { status: 'empty', models: [], instanceId: 'backend-a', allowedUids: [], allowedMode: 'restricted' },
  ]) {
    result = next;
    await f.sync.refresh();
    assert.equal(f.sync.read().allowedMode, 'restricted');
    assert.deepEqual([...f.sync.read().allowedUids], ['B1']);
  }
});

test('a host-observed uid wins label and disabled over a stale backend copy', async () => {
  const f = syncFixture({ read: async () => ({ status: 'ready', models: [
    { uid: 'swe-2-high', label: 'Stale', disabled: true, isModelRouter: false, harnessUids: ['swe-1p6'], familyUid: 'fam' }] }) });
  f.sync.observeModels([{ uid: 'swe-2-high', label: 'Host', disabled: false, isModelRouter: false, harnessUids: ['swe-1p6'] }]);
  await f.sync.refresh();
  const entry = f.sync.read().models.find(e => e.uid === 'swe-2-high');
  assert.equal(entry.label, 'Host', 'the host observation wins scalar fields');
  assert.equal(entry.disabled, false, 'a stale disabled flag must not downgrade the host copy');
  assert.equal(entry.familyUid, 'fam', 'fields the host never saw are still carried from the backend copy');
});

test('backend-only entries are still adopted into the published view', async () => {
  const f = syncFixture({ read: async () => ({ status: 'ready', models: [
    { uid: 'swe-2-max', label: 'B', disabled: false, isModelRouter: false, harnessUids: ['h'] }] }) });
  f.sync.observeModels([OBSERVED_ENTRY]);
  await f.sync.refresh();
  assert.ok(f.sync.read().models.some(e => e.uid === 'swe-2-max'), 'a uid the host never observed still comes in from the backend');
  assert.ok(f.sync.read().models.some(e => e.uid === 'swe-2-high'));
});

test('host observations push models only', async () => {
  const f = syncFixture({ pushIntervalMs: 0, push: () => Promise.resolve({ pushed: 1, count: 1 }) });
  f.sync.observeModels([OBSERVED_ENTRY]);
  const deadline = Date.now() + 1000;
  while (!f.pushes.length && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5));
  assert.ok(f.pushes.length, 'the observation eventually reaches the push path');
  const push = f.pushes.at(-1);
  assert.deepEqual(JSON.parse(JSON.stringify(push.models.map(entry => entry.uid))), ['swe-2-high']);
  assert.equal(Object.hasOwn(push, 'allowedUids'), false, 'the host never uploads the backend-owned uid list');
  assert.equal(Object.hasOwn(push, 'allowedMode'), false, 'the host never uploads the backend-owned mode');
});

test('a verified backend replacement forces a models-only repopulation push', async () => {
  let result = { status: 'ready', models: [], instanceId: 'backend-a', allowedUids: ['A1'], allowedMode: 'restricted' };
  const f = syncFixture({ read: async () => result, pushIntervalMs: 0, push: () => Promise.resolve({ pushed: 1, count: 1 }) });
  await f.sync.refresh();
  f.sync.observeModels([OBSERVED_ENTRY]);
  let deadline = Date.now() + 1000;
  while (!f.pushes.length && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(f.pushes.length, 1, 'the initial observation push has landed');
  const before = f.pushes.length;
  result = { ...result, instanceId: 'backend-b' };
  await f.sync.refresh();
  deadline = Date.now() + 1000;
  while (f.pushes.length === before && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5));
  assert.ok(f.pushes.length > before, 'a verified replacement must repopulate the model payload even without a revision change');
  const push = f.pushes.at(-1);
  assert.equal(Object.hasOwn(push, 'allowedUids'), false);
  assert.equal(Object.hasOwn(push, 'allowedMode'), false);
  assert.equal(push.expectedInstance, 'backend-b', 'the push pins itself to the backend instance observed before scheduling');
  assert.equal(f.sync.diagnostics().pushStale, false, 'an accepted repopulation clears the forced-push state');
});

test('a failed backend replacement repopulation stays eligible until success', async () => {
  let result = { status: 'ready', models: [], instanceId: 'backend-a', allowedUids: ['A1'], allowedMode: 'restricted' };
  let fail = false;
  const f = syncFixture({ read: async () => result, pushIntervalMs: 0,
    push: () => Promise.resolve(fail ? { pushed: 0, reason: 'unavailable' } : { pushed: 1, count: 1 }) });
  await f.sync.refresh();
  f.sync.observeModels([OBSERVED_ENTRY]);
  let deadline = Date.now() + 1000;
  while (!f.pushes.length && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(f.pushes.length, 1, 'the initial observation push has landed');
  fail = true;
  result = { ...result, instanceId: 'backend-b' };
  const beforeFailure = f.pushes.length;
  await f.sync.refresh();
  deadline = Date.now() + 1000;
  while (f.pushes.length === beforeFailure && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5));
  assert.ok(f.pushes.length > beforeFailure, 'the replacement repopulation is attempted');
  assert.equal(f.sync.diagnostics().pushStale, true, 'failure must not consume the forced repush');
  fail = false;
  const beforeSuccess = f.pushes.length;
  await f.sync.refresh();
  deadline = Date.now() + 1000;
  while (f.pushes.length === beforeSuccess && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5));
  assert.ok(f.pushes.length > beforeSuccess, 'the still-stale payload is retried on a later refresh');
  assert.equal(f.sync.diagnostics().pushStale, false, 'only actual success clears the forced repush');
});

test('the control endpoint rejects legacy allowlist keys before mutating state', async t => {
  const f = await backendFixture(t);
  const control = JSON.parse(fs.readFileSync(controlFile(f.root), 'utf8'));
  const auth = { authorization: 'Bearer ' + control.token };
  const entry = { uid: 'swe-2-high', label: 'P', disabled: false, isModelRouter: false, harnessUids: ['h'] };
  const post = payload => fetch(f.base + '/_runtime/native-models', { method: 'POST',
    headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify(payload) });
  const get = async () => (await fetch(f.base + '/_runtime/native-models', { headers: auth })).json();
  for (const legacy of [{ allowedUids: ['sneaky'] }, { allowedMode: 'unrestricted' }]) {
    const response = await post({ models: [entry], ...legacy });
    assert.equal(response.status, 400, JSON.stringify(Object.keys(legacy)) + ' is no longer a writable field');
  }
  let body = await get();
  assert.equal(body.models.length, 0, 'the rejected payload never reached the model entries');
  assert.equal(body.allowedMode, 'restricted', 'the rejected payload never reached the allowlist');
  assert.deepEqual(body.allowedUids, []);
  const response = await post({ models: [entry] });
  assert.equal(response.status, 200, 'the models-only payload remains accepted');
  body = await get();
  assert.equal(body.models.length, 1);
  assert.equal(body.allowedMode, 'restricted', 'a models-only ingest cannot widen the CLI-owned allowlist');
  assert.deepEqual(body.allowedUids, []);
});

test('a legacy cache without allowedMode stays restricted', async t => {
  const cacheRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dfbyok-cache-'));
  t.after(() => fs.rmSync(cacheRoot, { recursive: true, force: true }));
  const file = path.join(cacheRoot, 'native-cache.json');
  fs.writeFileSync(file, JSON.stringify({ version: 1, savedAt: new Date().toISOString(), models: [], allowedUids: ['a1', 'a2'] }));
  const seeded = loadNativeCache(file);
  assert.equal(seeded.allowedMode, 'restricted', 'a missing key can never lift a restriction');
  assert.deepEqual(seeded.allowedUids, ['a1', 'a2']);
});

test('collectAllowedUids reports a three-state verdict', () => {
  const seat = '/exa.seat_management_pb.SeatManagementService/GetCliTeamSettings';
  const proto = {};
  assert.deepEqual(collectAllowedUids(s(1, 'other'), { rpc: seat, format: proto }), { kind: 'unrestricted' },
    'a parsed payload without field 7 is confirmed unrestricted');
  assert.equal(collectAllowedUids(Buffer.concat([s(7, 'a'), v(7, 1)]), { rpc: seat, format: proto }), null,
    'a non-length-delimited field 7 is malformed');
  assert.equal(collectAllowedUids(s(7, 'a'), { rpc: 'GetCliModelConfigs', format: proto }), null, 'other RPCs report nothing');
  assert.equal(collectAllowedUids('not-a-buffer', { rpc: seat, format: proto }), null);
  const json = { json: true };
  assert.deepEqual(collectAllowedUids({}, { rpc: seat, format: json }), { kind: 'unrestricted' });
  assert.deepEqual(collectAllowedUids({ allowedModelUids: [] }, { rpc: seat, format: json }), { kind: 'unrestricted' });
  assert.equal(collectAllowedUids({ allowedModelUids: ['ok', 1] }, { rpc: seat, format: json }), null,
    'illegal elements still read as a malformed shape');
  assert.deepEqual(collectAllowedUids({ allowedModelUids: ['a', 'b'] }, { rpc: seat, format: json }),
    { kind: 'restricted', uids: ['a', 'b'] });
});

test('a same-value host observation still establishes source authority', async () => {
  const HOST = { uid: 'swe-2-high', label: 'Host', disabled: false, isModelRouter: false, harnessUids: ['swe-1p6'] };
  let result = { status: 'ready', models: [{ ...HOST }] };
  const f = syncFixture({ read: async () => result });
  await f.sync.refresh();
  const revision = f.sync.diagnostics().revision;
  f.sync.observeModels([{ ...HOST }]);
  assert.equal(f.sync.diagnostics().revision, revision, 'an unchanged observation must not bump the revision');
  result = { status: 'ready', models: [
    { uid: 'swe-2-high', label: 'Stale', disabled: true, isModelRouter: false, harnessUids: ['swe-1p6'], familyUid: 'fam' }] };
  await f.sync.refresh();
  const entry = f.sync.read().models.find(e => e.uid === 'swe-2-high');
  assert.equal(entry.label, 'Host', 'the host observation is authoritative even when it matched the backend copy');
  assert.equal(entry.disabled, false);
  assert.equal(entry.familyUid, 'fam');
});

// Real backend + real forward, with only the upstream URL swapped to a local
// server: exercises the raw CLI allowlist channel end to end, including the
// debounce and failure-reset semantics the mock-forward fixture cannot reach.
async function rawForwardFixture(t, respond) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dfbyok-raw-'));
  fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify({ providers: [] }));
  const filename = path.resolve(__dirname, '../src/runtime/backend.cjs');
  const realRequire = createRequire(filename);
  const realForward = realRequire('./forward.cjs');
  const module = { exports: {} };
  const upstream = http.createServer(async (req, res) => {
    req.resume();
    try { await respond(req, res); } catch { if (!res.headersSent) res.writeHead(500); res.end(); }
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), {
    module, exports: module.exports, __dirname: path.dirname(filename),
    process, Buffer, URL, AbortController, setTimeout, clearTimeout,
    require(name) {
      if (name === './forward.cjs') return {
        collect: realForward.collect,
        forward: (request, response, target, options) =>
          realForward.forward(request, response, new URL(request.url, 'http://127.0.0.1:' + upstream.address().port), options),
      };
      return realRequire(name);
    },
  }, { filename });
  const backend = await module.exports.startBackend({ initialProxy: { httpProxy: '', httpsProxy: '', noProxy: [] }, initialUpstream: null, root, port: 0, log: () => {} });
  t.after(async () => {
    await backend.close();
    await new Promise(resolve => upstream.close(resolve));
    upstream.closeAllConnections();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const base = 'http://127.0.0.1:' + backend.port;
  const auth = () => ({ authorization: 'Bearer ' + JSON.parse(fs.readFileSync(controlFile(root), 'utf8')).token });
  const get = async () => (await fetch(base + '/_runtime/native-models', { headers: auth() })).json();
  // Responses are always fully consumed so later requests never race a
  // half-read body; callers get the status code and nothing dangles.
  const post = async payload => { const r = await fetch(base + '/_runtime/native-models', { method: 'POST',
    headers: { ...auth(), 'content-type': 'application/json' }, body: JSON.stringify(payload) }); await r.arrayBuffer(); return r.status; };
  const cli = async () => { const r = await fetch(base + '/exa.seat_management_pb.SeatManagementService/GetCliTeamSettings',
    { method: 'POST', body: '{}' }); await r.arrayBuffer(); return r.status; };
  const other = async () => { const r = await fetch(base + '/exa.language_server_pb.LanguageServerService/GetUserStatus',
    { method: 'POST', body: '{}' }); await r.arrayBuffer(); return r.status; };
  return { get, post, cli, other };
}

test('the raw CLI channel needs three consecutive empty verdicts to lift a restriction', async t => {
  let statusCode = 200, payload = { allowedModelUids: ['A1'] };
  const f = await rawForwardFixture(t, (req, res) => {
    res.writeHead(statusCode, { 'content-type': 'application/json' });
    res.end(JSON.stringify(payload));
  });
  const entry = { uid: 'swe-2-high', label: 'P', disabled: false, isModelRouter: false, harnessUids: ['h'] };
  assert.equal(await f.post({ models: [entry] }), 200);
  await f.cli();
  payload = { allowedModelUids: [] };
  let seeded = await f.get();
  assert.equal(seeded.allowedMode, 'restricted');
  assert.deepEqual(seeded.allowedUids, ['A1']);
  await f.cli();
  assert.equal((await f.get()).allowedMode, 'restricted', 'one empty verdict is a weak signal');
  await f.cli();
  await f.other();
  assert.equal((await f.get()).allowedMode, 'restricted', 'an unrelated RPC must not interrupt the streak');
  await f.cli();
  let body = await f.get();
  assert.equal(body.allowedMode, 'unrestricted', 'two empties plus an unrelated RPC then a third still flip');
  assert.deepEqual(body.allowedUids, []);
  payload = { allowedModelUids: ['B1'] };
  await f.cli();
  body = await f.get();
  assert.equal(body.allowedMode, 'restricted', 'a raw restricted verdict applies immediately');
  assert.deepEqual(body.allowedUids, ['B1']);
  payload = { allowedModelUids: [] };
  await f.cli();
  await f.cli();
  statusCode = 500; await f.cli(); statusCode = 200;
  await f.cli();
  assert.equal((await f.get()).allowedMode, 'restricted', 'empty, empty, failed, empty is not three consecutive');
  await f.cli();
  await f.cli();
  assert.equal((await f.get()).allowedMode, 'unrestricted', 'three clean empties after the failure flip again');
  payload = { allowedModelUids: ['C1'] };
  await f.cli();
  payload = { allowedModelUids: [] };
  await f.cli();
  await f.cli();
  body = await f.get();
  assert.equal(body.allowedMode, 'restricted');
  assert.deepEqual(body.allowedUids, ['C1']);
  const extra = { uid: 'swe-2-extra', label: 'X', disabled: false, isModelRouter: false, harnessUids: ['h'] };
  assert.equal(await f.post({ models: [extra], allowedUids: ['D1'] }), 400,
    'a legacy allowlist write is rejected before ingest');
  body = await f.get();
  assert.equal(body.models.some(model => model.uid === 'swe-2-extra'), false,
    'the rejected payload never mutated the model entries');
  assert.equal(body.allowedMode, 'restricted');
  assert.deepEqual(body.allowedUids, ['C1'], 'the rejected payload never mutated the CLI-owned list');
  assert.equal(await f.post({ models: [extra] }), 200, 'models-only ingest remains accepted');
  body = await f.get();
  assert.equal(body.models.some(model => model.uid === 'swe-2-extra'), true);
  assert.equal(body.allowedMode, 'restricted');
  assert.deepEqual(body.allowedUids, ['C1'], 'models-only ingest preserves the CLI-owned list');
  await f.cli();
  assert.equal((await f.get()).allowedMode, 'unrestricted',
    'neither accepted nor rejected host ingests reset the raw empty streak');
});

test('a status flip into authority bumps the revision even with identical models', async () => {
  let result = { status: 'ready', models: [OBSERVED_ENTRY] };
  const f = syncFixture({ read: async () => result });
  await f.sync.refresh();
  const baseline = f.sync.diagnostics().revision;
  result = { status: 'unavailable', models: [] };
  await f.sync.refresh();
  const retained = f.sync.diagnostics().revision;
  assert.equal(f.sync.read().status, 'unavailable');
  // The retained branch keeps the model set — an identical-content flip back
  // to authoritative must still republish once.
  const before = f.sync.read().models.length;
  result = { status: 'ready', models: [OBSERVED_ENTRY] };
  await f.sync.refresh();
  assert.equal(f.sync.read().models.length, before, 'the model content is unchanged');
  assert.ok(f.sync.diagnostics().revision > retained, 'the authority flip alone advances the revision');
});

test('whenAuthoritative resolves only on a ready answer carrying models', async () => {
  const READY_MODEL = { uid: 'swe-2-high', label: 'P', disabled: false, isModelRouter: false, harnessUids: ['h'] };
  for (const result of [
    { status: 'ready', models: [READY_MODEL], expected: true },
    { status: 'ready', models: [], expected: false },
    { status: 'empty', models: [], expected: false },
    { status: 'unsupported', models: [], expected: false },
  ]) {
    const f = syncFixture({ read: async () => result });
    let resolved = false;
    void f.sync.whenAuthoritative().then(() => { resolved = true; });
    await f.sync.refresh();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(resolved, result.expected,
      `${result.status} with ${result.models.length} models: only ready+models is authoritative`);
  }
});

test('whenAuthoritative stays pending on unavailable and resolves when authority later arrives', async () => {
  let result = { status: 'unavailable', models: [] };
  const f = syncFixture({ read: async () => result });
  let resolved = false;
  void f.sync.whenAuthoritative().then(() => { resolved = true; });
  await f.sync.refresh();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(resolved, false, 'an unavailable answer is not authoritative');
  assert.equal(f.sync.diagnostics().authoritative, false);
  result = { status: 'ready', models: [OBSERVED_ENTRY] };
  await f.sync.refresh();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(resolved, true, 'the same pending wait resolves at the later flip');
});

test('whenAuthoritative resolves immediately once the catalog is already authoritative', async () => {
  const f = syncFixture({ read: async () => ({ status: 'ready', models: [OBSERVED_ENTRY] }) });
  await f.sync.refresh();
  let resolved = false;
  void f.sync.whenAuthoritative().then(() => { resolved = true; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(resolved, true, 'no further refresh is needed once authority is established');
});

test('whenAuthoritative resolves false when the generation stops', async () => {
  const f = syncFixture({ read: async () => ({ status: 'unavailable', models: [] }) });
  let settled = false, ready;
  void f.sync.whenAuthoritative().then(value => { settled = true; ready = value; }, () => { settled = true; });
  await f.sync.refresh();
  f.sync.stop();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(settled, true, 'stop settles the wait without rejecting it');
  assert.equal(ready, false, 'a stopped generation reports no authority');
});

test('an aborted authoritative wait resolves false while a later wait still flips true', async () => {
  let result = { status: 'unavailable', models: [] };
  const f = syncFixture({ read: async () => result });
  const abort = new AbortController();
  const values = [];
  void f.sync.whenAuthoritative({ signal: abort.signal }).then(value => values.push(value));
  await f.sync.refresh();
  abort.abort();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(values, [false], 'caller cancellation resolves only its own wait as false');
  void f.sync.whenAuthoritative().then(value => values.push(value));
  result = { status: 'ready', models: [OBSERVED_ENTRY] };
  await f.sync.refresh();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(values, [false, true], 'a new waiter survives the older cancellation and follows authority');
});

test('stop aborts an in-flight push and its late success cannot acknowledge the revision', async () => {
  let finishPush;
  const pending = new Promise(resolve => { finishPush = resolve; });
  const f = syncFixture({ pushIntervalMs: 0, push: () => pending });
  f.sync.observeModels([OBSERVED_ENTRY]);
  const deadline = Date.now() + 1000;
  while (!f.pushes.length && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(f.pushes.length, 1, 'the push is in flight');
  assert.equal(f.sync.diagnostics().lastPushedRevision, 0);
  f.sync.stop();
  assert.equal(f.pushes[0].signal.aborted, true, 'stop cancels the in-flight push');
  finishPush({ pushed: 1, count: 1 });
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.sync.diagnostics().lastPushedRevision, 0, 'the late response must not advance the acknowledgement');
});

test('read() snapshots cannot mutate the published catalog', () => {
  const f = syncFixture();
  f.sync.observeModels([{ ...OBSERVED_ENTRY,
    sidekickDimension: { order: 1, name: 'dim', fastModeOrder: 2 },
    fusionMetadata: [{ key: 'k', value: 'v' }] }]);
  const revisionBefore = f.sync.diagnostics().revision;
  const first = f.sync.read();
  first.models.push({ uid: 'injected' });
  first.allowedUids.add('injected');
  first.models[0].label = 'changed-outside';
  first.models[0].harnessUids.push('outside');
  first.models[0].sidekickDimension.name = 'mutated';
  first.models[0].fusionMetadata[0].value = 'mutated';
  const second = f.sync.read();
  assert.equal(second.models.length, 1);
  assert.equal(second.models.some(e => e.uid === 'injected'), false);
  assert.equal(second.allowedUids.has('injected'), false);
  assert.equal(second.models[0].label, 'P', 'scalar entry fields do not leak back');
  assert.deepEqual(second.models[0].harnessUids, ['swe-1p6'], 'nested arrays do not leak back');
  assert.equal(second.models[0].sidekickDimension.name, 'dim', 'nested objects do not leak back');
  assert.deepEqual(second.models[0].fusionMetadata, [{ key: 'k', value: 'v' }]);
  assert.equal(f.sync.diagnostics().revision, revisionBefore,
    'external snapshot mutation never moves the catalog revision');
});

test('stop() drops authority and the status so a restarted generation waits for a fresh observation', async t => {
  let result = { status: 'ready', models: [OBSERVED_ENTRY] };
  const f = syncFixture({ read: async () => result });
  await f.sync.refresh();
  assert.equal(f.sync.read().authoritative, true);
  const snapshot = f.sync.read().models.length;
  f.sync.stop();
  assert.equal(f.sync.read().authoritative, false, 'authority never survives a stop');
  assert.equal(f.sync.read().status, 'loading', 'the status rewinds to loading');
  assert.equal(f.sync.read().models.length, snapshot, 'the published snapshot is retained for rendering');
  // A waiter registered now must not resolve from the retired verdict, even
  // though the exact same catalog bytes are still published.
  let resolved = false;
  void f.sync.whenAuthoritative().then(() => { resolved = true; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(resolved, false, 'the retired verdict must not release a new wait on its own');
  f.sync.start();
  t.after(() => f.sync.stop());
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(resolved, true, 'the fresh authoritative observation releases the new wait');
});

test('stop() then start() resumes refreshing', async t => {
  let reads = 0;
  const f = syncFixture({ read: async () => { reads += 1; return { status: 'ready', models: [] }; } });
  f.sync.stop();
  f.sync.start();
  t.after(() => f.sync.stop());
  let deadline = Date.now() + 2000;
  while (reads === 0 && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
  assert.ok(reads >= 1, 'start triggers an immediate refresh');
  const afterFirst = reads;
  f.sync.stop();
  f.sync.start();
  deadline = Date.now() + 2000;
  while (reads === afterFirst && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
  assert.ok(reads > afterFirst, 'a stopped sync starts again and refreshes immediately');
});
