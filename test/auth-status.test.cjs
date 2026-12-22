'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../src/runtime/host/auth-status.cjs'), 'utf8');
const NATIVE_MAIN = '/Applications/Devin.app/Contents/Resources/app/extensions/windsurf/dist/extension.js';
const clone = value => JSON.parse(JSON.stringify(value));
const { s, v, m, str, parseFields } = require('../src/protocol/wire.cjs');
const realCatalog = require('../src/catalog.cjs');
const cat = (...parts) => Buffer.concat(parts.flat());
const modelEntry = uid => m(1, cat(s(1, uid), s(22, uid)));
// A minimal bare UserStatus: f1 `pro` varint plus the f33 model list container.
const statusPayload = (...uids) => cat(v(1, 1), m(33, cat(uids.map(modelEntry))));
const statusEntries = (...entries) => cat(v(1, 1), m(33, cat(entries)));
const wrappedEntry = inner => m(1, inner);

function fixture({ augmentResult, collectResult, catalog = { models: [] }, enabled = true, payload = statusPayload('native-1') } = {}) {
  const paths = [], logs = [], calls = [], natives = [];
  const api = { setAuthStatus(...args) { calls.push({ thisArg: this, args }); return 'native-result'; } };
  const augmentCalls = [];
  const augmentCatalog = augmentResult || ((data, options) => {
    augmentCalls.push({ data: Buffer.from(data), options });
    return realCatalog.augmentCatalog(data, options);
  });
  const collectNativeModels = collectResult || (() => []);
  const isUpstreamUid = uid => typeof uid === 'string' && !!uid && !/^(?:fusion-)?dfbyok-/.test(uid);
  const createRequire = nativePath => { paths.push(nativePath); return name => {
    assert.equal(name, 'vscode'); return { windsurfAuth: api };
  }; };
  const module = { exports: {} };
  vm.runInNewContext(source, { Buffer, module, exports: module.exports, require(name) {
    if (name === 'node:module') return { createRequire };
    if (name === '../../catalog.cjs') return { augmentCatalog, collectNativeModels, validateProtoCatalog: realCatalog.validateProtoCatalog, isOwnUid: realCatalog.isOwnUid };
    if (name === './native-models.cjs') return { isUpstreamUid };
    if (name === './auth-store.cjs') return { readAuthStatusDetailed: () => ({ value: null, reason: 'no-path' }) };
    if (name === './acp-hook.cjs') {
      const hook = { exports: {} };
      vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../src/runtime/host/acp-hook.cjs'), 'utf8'),
        { module: hook, exports: hook.exports, require: () => ({ createRequire }) }, { filename: 'acp-hook.cjs' });
      return hook.exports;
    }
    assert.fail('unexpected require ' + name);
  } }, { filename: 'auth-status.cjs' });
  const install = options => module.exports.installAuthStatusInjection({
    nativeMainPath: NATIVE_MAIN, getCatalog: () => catalog,
    log: (event, fields) => logs.push({ event, fields }),
    isEnabled: () => enabled,
    canRetire: () => true,
    onNativeModels: entries => natives.push(entries), ...options });
  const status = extra => ({
    apiKey: 'key', apiServerUrl: 'https://server.codeium.com',
    userStatusProtoBinaryBase64: payload.toString('base64'), ...extra });
  return { api, paths, logs, calls, natives, augmentCalls, install, status, payload };
}

test('rewrites the stored userStatus payload through augmentCatalog and preserves call semantics', () => {
  // A catalog with one own model makes the emit change the stored payload;
  // verification then proves the emitted entry is really inside it.
  const ownRaw = cat(s(1, 'own'), s(22, 'dfbyok-own-x'));
  const f = fixture({ catalog: { models: [{ uid: 'dfbyok-own-x', label: 'own', raw: ownRaw }] } });
  const handle = f.install(), receiver = {}, extra = {};
  const input = f.status();
  const result = f.api.setAuthStatus.call(receiver, input, extra);
  assert.equal(result, 'native-result');
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].thisArg, receiver);
  const forwarded = f.calls[0].args[0];
  assert.notEqual(forwarded, input);
  assert.equal(forwarded.apiKey, 'key');
  assert.equal(forwarded.apiServerUrl, 'https://server.codeium.com');
  const rewritten = Buffer.from(forwarded.userStatusProtoBinaryBase64, 'base64');
  assert.ok(rewritten.includes(Buffer.from('dfbyok-own-x')), 'the emitted uid lands in the stored payload');
  assert.ok(rewritten.includes(ownRaw), 'the emitted raw entry is preserved verbatim');
  assert.equal(f.calls[0].args[1], extra);
  assert.equal(f.augmentCalls.length, 1);
  assert.equal(f.augmentCalls[0].options.rpc, '/exa.language_server_pb.LanguageServerService/GetUserStatus');
  assert.equal(f.augmentCalls[0].options.retireOwn, true, 'the desktop store retires stale own entries');
  assert.deepEqual(rewritten.equals(f.payload), false);
  const log = f.logs[0];
  assert.equal(log.event, 'auth-status');
  assert.equal(log.fields.before, f.payload.length);
  assert.equal(log.fields.after, rewritten.length);
  assert.equal(log.fields.beforeOwn, 0);
  assert.equal(log.fields.afterOwn, 1);
  assert.equal(handle.status.calls, 1);
  assert.equal(handle.status.rewrites, 1);
  // The caller's object is never mutated.
  assert.equal(Buffer.from(input.userStatusProtoBinaryBase64, 'base64').equals(f.payload), true);
});

test('retirement waits for catalog authority: additive before ready, destructive after', () => {
  // One hook instance whose authority probe flips mid-flight: the first write
  // (catalog not yet authoritative) is additive-only — the new emit lands but
  // stale own rows and hidden natives survive; once authoritative, the same
  // input retires both while preserving the emit and the valid native.
  let authoritative = false;
  const ownRaw = cat(s(1, 'new-own'), s(22, 'dfbyok-new-x'));
  const catalog = { models: [{ uid: 'dfbyok-new-x', label: 'new-own', raw: ownRaw }],
    hiddenNativeModelUids: ['native-hidden'] };
  const payload = statusPayload('native-1', 'dfbyok-stale', 'native-hidden');
  const f = fixture({ catalog, payload });
  const handle = f.install({ canRetire: () => authoritative });
  const uidsOf = buffer => {
    const list = parseFields(buffer).find(field => field.number === 33 && field.wire === 2);
    if (!list) return [];
    return parseFields(list.value).filter(entry => entry.number === 1 && entry.wire === 2)
      .map(entry => str(entry.value, 22) || str(entry.value, 1));
  };
  // Replay rewrites destructively, so it refuses before any ordinary write.
  const refused = handle.refresh();
  assert.equal(refused.ok, false);
  assert.equal(refused.reason, 'catalog-not-ready');

  f.api.setAuthStatus(f.status());
  assert.equal(f.augmentCalls.at(-1).options.retireOwn, false, 'not yet authoritative: additive-only');
  assert.equal(f.augmentCalls.at(-1).options.preserveUnemitted, true);
  const first = uidsOf(Buffer.from(f.calls.at(-1).args[0].userStatusProtoBinaryBase64, 'base64'));
  assert.ok(first.includes('dfbyok-new-x'), 'the new emit lands even before authority');
  assert.ok(first.includes('dfbyok-stale'), 'stale own rows survive the additive pass');
  assert.ok(first.includes('native-hidden'), 'hidden natives survive the additive pass');
  assert.ok(first.includes('native-1'), 'valid natives are preserved');

  authoritative = true;
  f.api.setAuthStatus(f.status());
  assert.equal(f.augmentCalls.at(-1).options.retireOwn, true, 'authoritative: retirement active');
  assert.equal(f.augmentCalls.at(-1).options.preserveUnemitted, false);
  const second = uidsOf(Buffer.from(f.calls.at(-1).args[0].userStatusProtoBinaryBase64, 'base64'));
  assert.ok(!second.includes('dfbyok-stale'), 'stale own rows retire once authoritative');
  assert.ok(!second.includes('native-hidden'), 'hidden natives retire once authoritative');
  assert.ok(second.includes('dfbyok-new-x'), 'the emit survives retirement');
  assert.ok(second.includes('native-1'), 'the valid native survives retirement');
});

test('passes null, missing and unchanged payloads through untouched', () => {
  const f = fixture({ augmentResult: data => data }), handle = f.install();
  f.api.setAuthStatus(null);
  assert.equal(f.calls[0].args[0], null);
  f.api.setAuthStatus({ apiKey: 'key' });
  assert.deepEqual(f.calls[1].args[0], { apiKey: 'key' });
  const same = f.status();
  f.api.setAuthStatus(same);
  assert.equal(f.calls[2].args[0], same);
  assert.equal(handle.status.rewrites, 0);
  assert.equal(f.logs.filter(log => log.event === 'auth-status').length, 0,
    'unchanged payloads never produce a rewrite log');
});

test('a throwing augmenter degrades to pass-through instead of breaking auth', () => {
  const f = fixture({ augmentResult: () => { throw new Error('catalog unavailable'); } });
  const handle = f.install(), input = f.status();
  const result = f.api.setAuthStatus(input);
  assert.equal(result, 'native-result');
  assert.equal(f.calls[0].args[0], input);
  assert.equal(handle.status.rewrites, 0);
});

test('dispose restores the native method and detaches the handle', () => {
  const f = fixture();
  const original = f.api.setAuthStatus;
  const handle = f.install();
  assert.equal(f.install(), handle);
  handle.dispose();
  assert.equal(f.api.setAuthStatus, original);
  const input = f.status();
  f.api.setAuthStatus(input);
  assert.equal(f.calls.at(-1).args[0], input);
  handle.dispose();
});

test('observed upstream entries feed back before the emit snapshot; own combos are filtered', () => {
  const f = fixture({
    catalog: { models: [], matrixUids: new Set(['fusion-swe-a-sidekick-swe-b']) },
    collectResult: () => [
      { uid: 'swe-new' }, { uid: 'dfbyok-own' }, { uid: 'fusion-swe-a-sidekick-swe-b' }, { uid: 'fusion-dfbyok-emitted' }],
  });
  let catalogUsed;
  f.install({ onNativeModels: entries => f.natives.push(entries),
    getCatalog: () => { const c = { models: [], matrixUids: new Set(['fusion-swe-a-sidekick-swe-b']) };
      catalogUsed = c; return c; } });
  assert.equal(f.calls.length, 0);
  f.api.setAuthStatus(f.status());
  assert.deepEqual(f.natives.flat().map(e => e.uid), ['swe-new'],
    'upstream uids pass; own uids and emitted matrix combinations are filtered');
});

test('a disabled generation passes calls through unaugmented', () => {
  const f = fixture({ enabled: false });
  f.install();
  const input = f.status();
  const result = f.api.setAuthStatus(input);
  assert.equal(result, 'native-result');
  assert.equal(f.augmentCalls.length, 0, 'isEnabled false means passthrough');
  assert.equal(f.calls[0].args[0], input, 'the call is forwarded untouched');
});

test('deactivate switches the wrapper to passthrough until dispose', () => {
  const f = fixture();
  const original = f.api.setAuthStatus;
  const handle = f.install();
  handle.deactivate();
  assert.equal(handle.status.state, 'passthrough');
  const input = f.status();
  const result = f.api.setAuthStatus(input);
  assert.equal(result, 'native-result', 'the original return value is preserved');
  assert.equal(f.calls.at(-1).args[0], input, 'a deactivated wrapper forwards the call untouched');
  assert.equal(f.augmentCalls.length, 0, 'no rewrite runs while deactivated');
  handle.dispose();
  assert.equal(f.api.setAuthStatus, original);
});

test('a dispose+reinstall with an unavailable store replays nothing even after a valid native write', () => {
  const ownRaw = cat(s(1, 'own'), s(22, 'dfbyok-own-x'));
  const f = fixture({ catalog: { models: [{ uid: 'dfbyok-own-x', label: 'own', raw: ownRaw }] } });
  const first = f.install({ readStore: () => null });
  first.deactivate();
  f.api.setAuthStatus(f.status());
  assert.equal(f.calls.length, 1, 'the passthrough write reached the native method');
  first.dispose();

  // No independent native identity API can tell whose account a persisted-read
  // miss belongs to, so the reinstalled handle must not resurrect bytes the
  // old generation merely observed — the write stays at one.
  const second = f.install({ readStore: () => null });
  const replayed = second.refresh();
  assert.equal(replayed.ok, false);
  assert.equal(replayed.reason, 'no-capture');
  assert.equal(f.calls.length, 1, 'zero replay writes without a usable persisted input');
  assert.equal(f.logs.filter(entry => entry.event === 'auth-status-refresh').length, 0);
  second.dispose();
});

test('a prior valid native input then cleared non-model auth still writes nothing', () => {
  const ownRaw = cat(s(1, 'own'), s(22, 'dfbyok-own-x'));
  const f = fixture({ catalog: { models: [{ uid: 'dfbyok-own-x', label: 'own', raw: ownRaw }] } });
  const first = f.install();
  f.api.setAuthStatus(f.status());
  assert.equal(f.calls.length, 1);
  first.dispose();

  // The persisted value lost its model payload (sign-out / cleared auth):
  // unusable for a replay even though this host saw a valid write before.
  const cleared = { apiKey: 'store-key-sentinel' };
  const second = f.install({ readStore: () => ({ value: cleared, reason: 'ok' }) });
  const replayed = second.refresh();
  assert.equal(replayed.ok, false);
  assert.equal(replayed.reason, 'no-capture');
  assert.equal(replayed.store, 'invalid-shape');
  assert.equal(f.calls.length, 1, 'a cleared persisted auth is never replayed');
  second.dispose();
});

test('refresh without a captured native write reports no-capture', () => {
  const f = fixture();
  const handle = f.install();
  const missing = handle.refresh();
  assert.equal(missing.ok, false);
  assert.equal(missing.reason, 'no-capture');
  assert.equal(f.calls.length, 0);
  handle.dispose();
});

test('a structurally unusable persisted value is never written despite a previous valid call', () => {
  const f = fixture();
  const first = f.install();
  f.api.setAuthStatus(f.status());
  assert.equal(f.calls.length, 1);
  first.dispose();

  const second = f.install({ readStore: () => ({ value: { apiKey: 42, userStatusProtoBinaryBase64: [] }, reason: 'ok' }) });
  const replayed = second.refresh();
  assert.equal(replayed.ok, false);
  assert.equal(replayed.reason, 'no-capture');
  assert.equal(replayed.store, 'invalid-shape');
  assert.equal(f.calls.length, 1, 'no write happens for a shape the gate refuses');
  second.dispose();
});

test('refresh replays the persisted auth status and preserves its fields', () => {
  const ownRaw = cat(s(1, 'own'), s(22, 'dfbyok-own-x'));
  const catalog = { models: [{ uid: 'dfbyok-own-x', label: 'own', raw: ownRaw }] };
  const f = fixture({ catalog });
  const first = f.install();
  first.deactivate();
  f.api.setAuthStatus(f.status({ apiKey: 'memory-key-sentinel' }));
  first.dispose();

  const stored = {
    apiKey: 'store-key-sentinel',
    apiServerUrl: 'https://store-sentinel.invalid',
    allowedCommandModelConfigsProtoBinaryBase64: ['allowed-command-a', 'allowed-command-b'],
    userStatusProtoBinaryBase64: f.payload.toString('base64'),
  };
  const second = f.install({ readStore: () => stored });
  const replayed = second.refresh();
  assert.equal(replayed.ok, true);
  assert.equal(f.calls.length, 2, 'one passthrough native call plus one refresh write');
  const forwarded = f.calls.at(-1).args[0];
  assert.equal(forwarded.apiKey, 'store-key-sentinel');
  assert.equal(forwarded.apiServerUrl, 'https://store-sentinel.invalid');
  assert.deepEqual(forwarded.allowedCommandModelConfigsProtoBinaryBase64, stored.allowedCommandModelConfigsProtoBinaryBase64);
  const rewritten = Buffer.from(forwarded.userStatusProtoBinaryBase64, 'base64');
  assert.ok(rewritten.includes(Buffer.from('dfbyok-own-x')));
  assert.ok(rewritten.length > f.payload.length);
  const log = f.logs.find(entry => entry.event === 'auth-status-refresh');
  assert.deepEqual(Object.keys(log.fields).sort(), ['after', 'afterOwn', 'before', 'beforeOwn', 'source']);
  assert.equal(log.fields.source, 'store');
  assert.equal(Object.hasOwn(log.fields, 'ageMs'), false);
  second.dispose();
});

test('refresh reports no-change when the persisted auth status already contains the emit', () => {
  const ownRaw = cat(s(1, 'own'), s(22, 'dfbyok-own-x'));
  const catalog = { models: [{ uid: 'dfbyok-own-x', label: 'own', raw: ownRaw }] };
  const augmentedSeed = realCatalog.augmentCatalog(statusPayload('native-1'), {
    rpc: '/exa.language_server_pb.LanguageServerService/GetUserStatus', format: {}, catalog, retireOwn: true,
  });
  const f = fixture({ catalog, payload: augmentedSeed });
  const stored = { apiKey: 'store-key-sentinel', userStatusProtoBinaryBase64: augmentedSeed.toString('base64') };
  const handle = f.install({ readStore: () => stored });
  const replayed = handle.refresh();
  assert.equal(replayed.ok, false);
  assert.equal(replayed.reason, 'no-change');
  assert.equal(f.calls.length, 0);
  handle.dispose();
});

test('refresh refuses to replay a store input whose own-marker footprint would shrink', () => {
  const staleOwn = wrappedEntry(cat(s(1, 'stale-label'), s(22, 'dfbyok-stale')));
  const payload = statusEntries(modelEntry('native-1'), staleOwn);
  const f = fixture({ catalog: { models: [] }, payload });
  const stored = { apiKey: 'store-key-sentinel', userStatusProtoBinaryBase64: payload.toString('base64') };
  const handle = f.install({ readStore: () => stored });
  const replayed = handle.refresh();
  assert.equal(replayed.ok, false);
  assert.equal(replayed.reason, 'degraded');
  assert.equal(f.calls.length, 0, 'a degraded replay writes nothing');
  assert.equal(f.logs.some(entry => entry.event === 'auth-status-refresh'), false,
    'a refused degradation is not logged as a successful refresh');
  handle.dispose();
});

test('refresh allows a native-only store input even when the catalog is incomplete', () => {
  const ownRaw = cat(s(1, 'own'), s(22, 'dfbyok-own-x'));
  const f = fixture({ catalog: { models: [{ uid: 'dfbyok-own-x', label: 'own', raw: ownRaw }] } });
  const stored = { apiKey: 'store-key-sentinel', userStatusProtoBinaryBase64: f.payload.toString('base64') };
  const handle = f.install({ readStore: () => stored });
  const replayed = handle.refresh();
  assert.equal(replayed.ok, true);
  assert.equal(f.calls.length, 1, 'beforeOwn zero cannot degrade, so the write is allowed');
  const log = f.logs.find(entry => entry.event === 'auth-status-refresh');
  assert.equal(log.fields.beforeOwn, 0);
  assert.equal(log.fields.afterOwn, 1);
  handle.dispose();
});

test('refresh writes when the own-marker footprint is unchanged', () => {
  const staleOwn = wrappedEntry(cat(s(1, 'stale-label'), s(22, 'dfbyok-stale')));
  const payload = statusEntries(modelEntry('native-1'), staleOwn);
  const ownRaw = cat(s(1, 'own'), s(22, 'dfbyok-own-x'));
  const f = fixture({ catalog: { models: [{ uid: 'dfbyok-own-x', label: 'own', raw: ownRaw }] }, payload });
  const stored = { apiKey: 'store-key-sentinel', userStatusProtoBinaryBase64: payload.toString('base64') };
  const handle = f.install({ readStore: () => stored });
  const replayed = handle.refresh();
  assert.equal(replayed.ok, true);
  assert.equal(f.calls.length, 1);
  const log = f.logs.find(entry => entry.event === 'auth-status-refresh');
  assert.equal(log.fields.beforeOwn, 1);
  assert.equal(log.fields.afterOwn, 1);
  handle.dispose();
});

test('refresh accepts an empty persisted command allowlist array', () => {
  const ownRaw = cat(s(1, 'own'), s(22, 'dfbyok-own-x'));
  const f = fixture({ catalog: { models: [{ uid: 'dfbyok-own-x', label: 'own', raw: ownRaw }] } });
  const stored = {
    apiKey: 'store-key-sentinel',
    userStatusProtoBinaryBase64: f.payload.toString('base64'),
    allowedCommandModelConfigsProtoBinaryBase64: [],
  };
  const handle = f.install({ readStore: () => stored });
  const replayed = handle.refresh();
  assert.equal(replayed.ok, true);
  assert.equal(f.calls.length, 1);
  assert.deepEqual(f.calls[0].args[0].allowedCommandModelConfigsProtoBinaryBase64, []);
  handle.dispose();
});

test('malformed persisted auth statuses are refused without falling back to a partial write', () => {
  const encoded = statusPayload('native-1').toString('base64');
  for (const stored of [
    { userStatusProtoBinaryBase64: encoded },
    { apiKey: 1, userStatusProtoBinaryBase64: encoded },
    { apiKey: 'store-key-sentinel', userStatusProtoBinaryBase64: 1 },
    { apiKey: 'store-key-sentinel', userStatusProtoBinaryBase64: encoded, allowedCommandModelConfigsProtoBinaryBase64: 1 },
    { apiKey: 'store-key-sentinel', userStatusProtoBinaryBase64: encoded, allowedCommandModelConfigsProtoBinaryBase64: ['ok', 1] },
    { apiKey: 'store-key-sentinel', userStatusProtoBinaryBase64: encoded, allowedCommandModelConfigsProtoBinaryBase64: {} },
  ]) {
    const f = fixture();
    const handle = f.install({ readStore: () => stored });
    const replayed = handle.refresh();
    assert.equal(replayed.ok, false);
    assert.equal(replayed.reason, 'no-capture');
    assert.equal(f.calls.length, 0);
    handle.dispose();
  }
});

test('a missing store after dispose+reinstall skips the replay instead of resurrecting auth', () => {
  const ownRaw = cat(s(1, 'own'), s(22, 'dfbyok-own-x'));
  const f = fixture({ catalog: { models: [{ uid: 'dfbyok-own-x', label: 'own', raw: ownRaw }] } });
  const first = f.install({ readStore: () => null });
  first.deactivate();
  f.api.setAuthStatus(f.status());
  first.dispose();

  const second = f.install({ readStore: () => ({ value: null, reason: 'missing' }) });
  const replayed = second.refresh();
  assert.equal(replayed.ok, false);
  assert.equal(replayed.reason, 'no-capture');
  assert.equal(replayed.store, 'missing');
  assert.equal(f.calls.length, 1, 'unavailable persisted auth means zero replay writes');
  assert.equal(f.logs.filter(entry => entry.event === 'auth-status-refresh').length, 0);
  second.dispose();
});

test('a persisted auth status still fails closed when augmentation cannot verify', () => {
  const f = fixture({ augmentResult: (data, options) => { options.onSkip?.('shape-unrecognized'); return data; } });
  const stored = { apiKey: 'store-key-sentinel', userStatusProtoBinaryBase64: f.payload.toString('base64') };
  const handle = f.install({ readStore: () => stored });
  const replayed = handle.refresh();
  assert.equal(replayed.ok, false);
  assert.equal(replayed.reason, 'shape-unrecognized');
  assert.equal(f.calls.length, 0);
  handle.dispose();
});

test('a persisted auth status write failure is reported without throwing', () => {
  const ownRaw = cat(s(1, 'own'), s(22, 'dfbyok-own-x'));
  const f = fixture({ catalog: { models: [{ uid: 'dfbyok-own-x', label: 'own', raw: ownRaw }] } });
  f.api.setAuthStatus = function (...args) { f.calls.push({ thisArg: this, args }); throw new Error('native write exploded'); };
  const stored = { apiKey: 'store-key-sentinel', userStatusProtoBinaryBase64: f.payload.toString('base64') };
  const handle = f.install({ readStore: () => stored });
  const replayed = handle.refresh();
  assert.equal(replayed.ok, false);
  assert.equal(replayed.reason, 'write-failed');
  assert.equal(f.calls.length, 1, 'the failed store replay was attempted exactly once');
  handle.dispose();
});

test('a payload the augmentation cannot verify passes through unrewritten', () => {
  // v(1,1) alone is legal protobuf but carries no f33 model list: the
  // augmentation cannot produce verifiable bytes, so the call is forwarded
  // untouched instead of rewritten — the native method still ran.
  const f = fixture({ payload: v(1, 1) });
  f.install();
  const input = f.status();
  const result = f.api.setAuthStatus(input);
  assert.equal(result, 'native-result');
  assert.equal(f.calls.length, 1, 'the native method still executes');
  assert.equal(f.calls[0].args[0], input, 'an unverifiable emit is never rewritten');
});

test('a skipping or throwing transform falls back to the untouched call', () => {
  for (const [name, augmentResult] of [
    ['skip', (data, options) => { options.onSkip?.('shape-unrecognized'); return data; }],
    ['throw', () => { throw new Error('catalog unavailable'); }],
  ]) {
    const f = fixture({ augmentResult });
    f.install();
    const input = f.status();
    const result = f.api.setAuthStatus(input);
    assert.equal(result, 'native-result', name + ': the original return value is preserved');
    assert.equal(f.calls.length, 1, name + ': native call preserved');
    assert.equal(f.calls[0].args[0], input, name + ': forwarded untouched, not rewritten');
  }
});

test('an idempotent verified payload passes through unrewritten', () => {
  // A payload that already contains the emit is verified as legitimate:
  // unchanged bytes are not a failure when the emit is provably inside them.
  const ownRaw = cat(s(1, 'own'), s(22, 'dfbyok-own-x'));
  const f = fixture({
    catalog: { models: [{ uid: 'dfbyok-own-x', label: 'own', raw: ownRaw }] },
  });
  const handle = f.install();
  f.api.setAuthStatus(f.status());
  const rewritten = f.calls[0].args[0];
  assert.notEqual(rewritten, f.status(), 'the first call is augmented');
  assert.equal(handle.status.rewrites, 1);
  // Replay the emitted bytes: the rewrite is idempotent, so the second call
  // forwards them untouched.
  f.api.setAuthStatus(rewritten);
  assert.equal(f.calls[1].args[0], rewritten, 'unchanged verified bytes pass through untouched');
  assert.equal(handle.status.rewrites, 1, 'an idempotent payload is not rewritten twice');
});

test('an emit missing a target entry or keeping a hidden uid is never rewritten', () => {
  const f = fixture({
    catalog: { models: [{ uid: 'dfbyok-own-x', label: 'own', raw: cat(s(1, 'own'), s(22, 'dfbyok-own-x')) }] },
    augmentResult: () => statusPayload('dfbyok-other'),
  });
  f.install();
  const input = f.status();
  f.api.setAuthStatus(input);
  assert.equal(f.calls[0].args[0], input, 'a payload missing a target entry is forwarded untouched');

  const hidden = fixture({
    catalog: { models: [], hiddenNativeModelUids: ['native-hidden'] },
    augmentResult: () => statusPayload('native-hidden'),
  });
  hidden.install();
  const hiddenInput = hidden.status();
  hidden.api.setAuthStatus(hiddenInput);
  assert.equal(hidden.calls[0].args[0], hiddenInput, 'a payload keeping a hidden uid is forwarded untouched');
});

test('validator edge cases: malformed status shapes are refused on the real helper', () => {
  const R = '/exa.language_server_pb.LanguageServerService/GetUserStatus';
  const bad = [
    cat(v(1, 1), v(1, 0), m(33, Buffer.alloc(0))),        // duplicated varint f1
    cat(s(1, 'x'), v(1, 1), m(33, modelEntry('a'))),      // wrong-wire + mixed f1
    cat(v(1, 1), m(1, m(33, modelEntry('a')))),         // valid envelope mixed with bare pro
    m(1, cat(v(1, 1), v(1, 0), m(33, modelEntry('a')))),  // duplicated inner f1
    Buffer.alloc(0), v(1, 1),                            // no f33 container at all
    cat(m(1, cat(v(1, 1), m(33, Buffer.alloc(0)))), m(33, Buffer.alloc(0))), // envelope + bare f33
  ];
  for (const data of bad) assert.equal(realCatalog.validateProtoCatalog(data, { rpc: R, allowEmpty: true }).ok, false);
  assert.equal(realCatalog.validateProtoCatalog(cat(v(1, 1), m(33, Buffer.alloc(0))), { rpc: R, allowEmpty: true }).ok, true,
    'a clean empty f33 container is legal');
  // info single-value repeats, duplicate uids refuse; unknown fields survive.
  const dup = uid => cat([modelEntry(uid), modelEntry(uid)]);
  assert.equal(realCatalog.validateProtoCatalog(cat(dup('a')), { rpc: '/exa.language_server_pb.LanguageServerService/GetCliModelConfigs' }).ok, false);
  const info = m(23, cat(v(4, 100), v(4, 200)));
  assert.equal(realCatalog.validateProtoCatalog(cat(m(1, cat(s(1, 'a'), s(22, 'a'), info))),
    { rpc: '/exa.language_server_pb.LanguageServerService/GetCliModelConfigs' }).ok, false);
  const unknown = m(1, cat(s(1, 'a'), s(22, 'a'), s(41, 'weird')));
  assert.equal(realCatalog.validateProtoCatalog(cat(unknown), { rpc: '/exa.language_server_pb.LanguageServerService/GetCliModelConfigs' }).ok, true);
});

test('isOwnUid honours real own prefixes and never a mid-string marker', () => {
  const { isOwnUid } = realCatalog;
  assert.equal(isOwnUid('native-lookalike-dfbyok-text'), false);
  assert.equal(isOwnUid('dfbyok-a'), true);
  assert.equal(isOwnUid('fusion-native-a-sidekick-dfbyok-b'), true);
  assert.equal(isOwnUid('fusion-native-a-sidekick-native-b'), false);
  assert.equal(isOwnUid('fusion-dfbyok-a-sidekick-native-b'), true);
});

test('a deferred async refresh write logs no success before resolution and exactly one after', async () => {
  const ownRaw = cat(s(1, 'own'), s(22, 'dfbyok-own-x'));
  const f = fixture({ catalog: { models: [{ uid: 'dfbyok-own-x', label: 'own', raw: ownRaw }] } });
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  f.api.setAuthStatus = function (...args) { f.calls.push({ thisArg: this, args }); return pending; };
  const stored = { apiKey: 'store-key-sentinel', userStatusProtoBinaryBase64: f.payload.toString('base64') };
  const handle = f.install({ readStore: () => stored });
  const replayed = handle.refresh();
  assert.equal(typeof replayed.then, 'function', 'an async write makes the refresh itself asynchronous');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.logs.filter(entry => entry.event === 'auth-status-refresh').length, 0,
    'no success is logged while the native write is still unsettled');
  release('late-ok');
  const outcome = await replayed;
  assert.equal(outcome.ok, true);
  assert.equal('reason' in outcome, false);
  const successes = f.logs.filter(entry => entry.event === 'auth-status-refresh');
  assert.equal(successes.length, 1, 'exactly one success log lands after resolution');
  assert.equal(successes[0].fields.source, 'store');
  assert.equal(handle.status.rewrites, 1, 'the rewrite counter moves only on settlement');
  handle.dispose();
});

test('an async refresh write rejection returns write-failed without a success log', async () => {
  const ownRaw = cat(s(1, 'own'), s(22, 'dfbyok-own-x'));
  const f = fixture({ catalog: { models: [{ uid: 'dfbyok-own-x', label: 'own', raw: ownRaw }] } });
  let reject;
  const pending = new Promise((resolve, no) => { reject = no; });
  f.api.setAuthStatus = function (...args) { f.calls.push({ thisArg: this, args }); return pending; };
  const stored = { apiKey: 'store-key-sentinel', userStatusProtoBinaryBase64: f.payload.toString('base64') };
  const handle = f.install({ readStore: () => stored });
  const replayed = handle.refresh();
  reject(new Error('native write exploded'));
  const outcome = await replayed;
  assert.equal(outcome.ok, false);
  assert.equal(outcome.reason, 'write-failed');
  assert.equal(f.logs.filter(entry => entry.event === 'auth-status-refresh').length, 0,
    'a rejected write never produces a success log');
  assert.equal(handle.status.rewrites, 0, 'the rewrite counter stays put on rejection');
  handle.dispose();
});

test('a promise returned by the native method keeps its identity through the wrapper', async () => {
  const f = fixture();
  const pending = Promise.resolve('late-result');
  f.api.setAuthStatus = function (...args) { f.calls.push({ thisArg: this, args }); return pending; };
  f.install();
  const returned = f.api.setAuthStatus(f.status());
  assert.equal(returned, pending, 'the original promise identity is preserved');
  assert.equal(await returned, 'late-result');
});

test('a locked store read surfaces as no-capture carrying the store reason, with zero writes', () => {
  const f = fixture();
  const handle = f.install({ readStore: () => ({ value: null, reason: 'locked' }) });
  const replayed = handle.refresh();
  assert.equal(replayed.ok, false);
  assert.equal(replayed.reason, 'no-capture');
  assert.equal(replayed.store, 'locked', 'the store detail travels with the verdict');
  assert.equal(f.calls.length, 0, 'nothing is written when neither source yields an input');
  handle.dispose();
});

test('a missing store path propagates store no-path through the no-capture verdict', () => {
  const f = fixture();
  const handle = f.install({ readStore: () => ({ value: null, reason: 'no-path' }) });
  const replayed = handle.refresh();
  assert.equal(replayed.ok, false);
  assert.equal(replayed.reason, 'no-capture');
  assert.equal(replayed.store, 'no-path');
  assert.equal(f.calls.length, 0);
  handle.dispose();
});

test('a detailed reader with a valid value is used as the store source exactly like the raw shape', () => {
  const ownRaw = cat(s(1, 'own'), s(22, 'dfbyok-own-x'));
  const f = fixture({ catalog: { models: [{ uid: 'dfbyok-own-x', label: 'own', raw: ownRaw }] } });
  const stored = { apiKey: 'store-key-sentinel', userStatusProtoBinaryBase64: f.payload.toString('base64') };
  const handle = f.install({ readStore: () => ({ value: stored, reason: 'ok' }) });
  const replayed = handle.refresh();
  assert.equal(replayed.ok, true);
  assert.equal(f.calls.length, 1, 'the detailed store value drives exactly one write');
  const forwarded = f.calls.at(-1).args[0];
  assert.equal(forwarded.apiKey, 'store-key-sentinel');
  const log = f.logs.find(entry => entry.event === 'auth-status-refresh');
  assert.equal(log.fields.source, 'store');
  handle.dispose();
});

test('a store value that fails the shape gate is reported as invalid-shape, not silently used', () => {
  const f = fixture();
  const handle = f.install({ readStore: () => ({ value: { userStatusProtoBinaryBase64: 'AAAA' }, reason: 'ok' }) });
  const replayed = handle.refresh();
  assert.equal(replayed.ok, false);
  assert.equal(replayed.reason, 'no-capture');
  assert.equal(replayed.store, 'invalid-shape', 'a shape rejection is distinguishable from a read failure');
  assert.equal(f.calls.length, 0);
  handle.dispose();
});

test('a detailed ok verdict with no value surfaces as store unreadable, never store ok', () => {
  const f = fixture();
  const handle = f.install({ readStore: () => ({ value: null, reason: 'ok' }) });
  const replayed = handle.refresh();
  assert.equal(replayed.ok, false);
  assert.equal(replayed.reason, 'no-capture');
  assert.equal(replayed.store, 'unreadable', 'ok without a value is meaningless and never surfaces as-is');
  assert.equal(f.calls.length, 0);
  handle.dispose();
});

test('a no-change verdict from the store source carries source store', () => {
  const ownRaw = cat(s(1, 'own'), s(22, 'dfbyok-own-x'));
  const catalog = { models: [{ uid: 'dfbyok-own-x', label: 'own', raw: ownRaw }] };
  const augmentedSeed = realCatalog.augmentCatalog(statusPayload('native-1'), {
    rpc: '/exa.language_server_pb.LanguageServerService/GetUserStatus', format: {}, catalog, retireOwn: true,
  });
  const f = fixture({ catalog, payload: augmentedSeed });
  const stored = { apiKey: 'store-key-sentinel', userStatusProtoBinaryBase64: augmentedSeed.toString('base64') };
  const handle = f.install({ readStore: () => stored });
  const replayed = handle.refresh();
  assert.equal(replayed.ok, false);
  assert.equal(replayed.reason, 'no-change');
  assert.equal(replayed.source, 'store', 'the verdict says which input it compared');
  assert.equal(f.calls.length, 0);
  handle.dispose();
});
