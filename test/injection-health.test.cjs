'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { checkInjectionHealth } = require('../src/runtime/host/injection-health.cjs');

const healthy = {
  backendStatus: 'running',
  envValue: 'http://127.0.0.1:39842',
  expectedEnv: 'http://127.0.0.1:39842',
  cliCache: { checked: 3, refreshed: [], skipped: [], errors: [],
    coverage: { dirState: 'ok', supported: 3, legacy: [], unsupported: [] } },
  acpObserved: 2,
  acpOwnModels: 4,
  acpAttached: true,
  ownModels: 447,
};
const ids = result => result.items.map(item => item.id);
const stateOf = (result, id) => result.items.find(item => item.id === id)?.state;

test('every signal ok yields an all-ok verdict with the fixed item order', () => {
  const result = checkInjectionHealth(healthy);
  assert.equal(result.ok, true);
  assert.deepEqual(ids(result), ['backend', 'env', 'cache', 'acp']);
  assert.ok(result.items.every(item => item.state === 'ok'));
  assert.ok(result.items.every(item => typeof item.label === 'string' && typeof item.hint === 'string'));
});

test('a healthy checked cache uses the ok hint key', () => {
  const keys = [];
  const result = checkInjectionHealth({ ...healthy, t: key => { keys.push(key); return key; } });
  const cache = result.items.find(item => item.id === 'cache');
  assert.equal(cache.state, 'ok');
  assert.equal(cache.hint, 'health.cache.ok');
  assert.equal(keys.includes('health.cache.writeFailed'), false);
});

test('each signal independently reports bad', () => {
  assert.equal(stateOf(checkInjectionHealth({ ...healthy, backendStatus: 'stopped' }), 'backend'), 'bad');
  assert.equal(stateOf(checkInjectionHealth({ ...healthy, backendStatus: 'backend_unreachable' }), 'backend'), 'bad');
  assert.equal(stateOf(checkInjectionHealth({ ...healthy, envValue: 'http://127.0.0.1:1' }), 'env'), 'bad');
  assert.equal(stateOf(checkInjectionHealth({ ...healthy, envValue: null }), 'env'), 'bad');
  assert.equal(stateOf(checkInjectionHealth({ ...healthy, cliCache: { errors: [{ name: 'x.bin', code: 'EACCES' }],
    coverage: { dirState: 'ok', supported: 1, legacy: [], unsupported: [] } } }), 'cache'), 'bad');
  assert.equal(stateOf(checkInjectionHealth({ ...healthy, cliCache: { checked: 1, refreshed: [], skipped: [], errors: [],
    coverage: { dirState: 'ok', supported: 2, legacy: [], unsupported: [{ name: 'model_configs_v9.abcd.bin', generation: 9 }] } } }),
    'cache'), 'bad', 'an unsupported cache generation is a real problem, not a clean bill');
  assert.equal(stateOf(checkInjectionHealth({ ...healthy, acpOwnModels: 0 }), 'acp'), 'bad',
    'a session was observed but none of our models appear in it');
  for (const bad of [checkInjectionHealth({ ...healthy, backendStatus: 'stopped' }),
    checkInjectionHealth({ ...healthy, envValue: null })]) {
    assert.equal(bad.ok, false, 'a bad item fails the overall verdict');
  }
});

test('an unattached acp observer is informational and never asks for a reload', () => {
  const result = checkInjectionHealth({ ...healthy, acpObserved: 0, acpOwnModels: 0, acpAttached: false, ownModels: 447,
    t: key => key });
  const acp = result.items.find(item => item.id === 'acp');
  assert.equal(acp.state, 'unknown');
  assert.equal(acp.hint, 'health.acp.unattached');
  assert.equal(Object.hasOwn(acp, 'action'), false);
  assert.equal(result.ok, true);
});

test('an attached acp observer that has not seen a session uses the pending hint and reload action', () => {
  const result = checkInjectionHealth({ ...healthy, acpObserved: 0, acpOwnModels: 0, acpAttached: true, ownModels: 447,
    t: key => key });
  const acp = result.items.find(item => item.id === 'acp');
  assert.equal(acp.state, 'unknown');
  assert.equal(acp.hint, 'health.acp.pending');
  assert.equal(acp.action, 'reload');
  assert.equal(result.ok, true);
});

test('an attached acp observer without emitted own models keeps the generic hint and no action', () => {
  const result = checkInjectionHealth({ ...healthy, acpObserved: 0, acpOwnModels: 0, acpAttached: true, ownModels: 0,
    t: key => key });
  const acp = result.items.find(item => item.id === 'acp');
  assert.equal(acp.state, 'unknown');
  assert.equal(acp.hint, 'health.acp.hint');
  assert.equal(Object.hasOwn(acp, 'action'), false);
});

test('an observed session without own models stays bad, actionable and failing', () => {
  const result = checkInjectionHealth({ ...healthy, acpObserved: 3, acpOwnModels: 0, ownModels: 5,
    t: key => key });
  const acp = result.items.find(item => item.id === 'acp');
  assert.equal(acp.state, 'bad');
  assert.equal(acp.hint, 'health.acp.hint');
  assert.equal(acp.action, 'reload');
  assert.equal(result.ok, false);
});

test('an observed session with own models is ok and has no action', () => {
  const result = checkInjectionHealth({ ...healthy, acpObserved: 3, acpOwnModels: 5, ownModels: 447,
    t: key => key });
  const acp = result.items.find(item => item.id === 'acp');
  assert.equal(acp.state, 'ok');
  assert.equal(Object.hasOwn(acp, 'action'), false);
  assert.equal(result.ok, true);
});

test('unknown states keep the overall verdict ok', () => {
  const pending = checkInjectionHealth({
    backendStatus: 'starting', envValue: healthy.envValue,
    expectedEnv: healthy.expectedEnv, cliCache: null, acpObserved: 0,
  });
  assert.deepEqual(pending.items.map(item => item.state), ['unknown', 'ok', 'unknown', 'unknown']);
  assert.equal(pending.ok, true);
  assert.equal(stateOf(checkInjectionHealth({ ...healthy, backendStatus: undefined }), 'backend'), 'unknown');
  for (const cliCache of [undefined, { checked: 2, refreshed: [], skipped: [], errors: [] },
    { checked: 0, refreshed: [], skipped: [], errors: [], coverage: { dirState: 'missing', supported: 0, legacy: [], unsupported: [] } },
    { checked: 0, refreshed: [], skipped: [], errors: [], coverage: { dirState: 'unreadable', supported: 0, legacy: [], unsupported: [] } }]) {
    assert.equal(stateOf(checkInjectionHealth({ ...healthy, cliCache }), 'cache'), 'unknown',
      'an unchecked cache or unreadable directory is unverified, not green: ' + JSON.stringify(cliCache));
  }
  assert.equal(stateOf(checkInjectionHealth({ ...healthy, cliCache: { checked: 0, refreshed: [], skipped: [], errors: [],
    coverage: { dirState: 'ok', supported: 1, legacy: [{ name: 'model_configs.bin', generation: 1 }], unsupported: [] } } }),
    'cache'), 'ok', 'historical leftover files are informational only');
});

test('attached and unsupported desktop catalog surfaces are observational unknowns', () => {
  for (const authStatus of ['attached', 'unsupported', 'pending']) {
    const result = checkInjectionHealth({ ...healthy, authStatus, t: key => key });
    const item = result.items.find(entry => entry.id === 'authStatus');
    assert.equal(item.state, 'unknown');
    assert.equal(item.hint, 'health.authStatus.' + authStatus);
    assert.equal(result.ok, true, authStatus + ' is not proof of failure or disk publication');
    assert.deepEqual(ids(result), ['backend', 'env', 'cache', 'acp', 'authStatus']);
  }
});

test('shadowed or unavailable desktop catalog surfaces fail the overall health verdict', () => {
  for (const authStatus of ['shadowed', 'unavailable']) {
    const result = checkInjectionHealth({ ...healthy, authStatus, t: key => key });
    assert.equal(stateOf(result, 'authStatus'), 'bad');
    assert.equal(result.items.find(entry => entry.id === 'authStatus').hint, 'health.authStatus.' + authStatus);
    assert.equal(result.ok, false);
  }
});

test('a disabled plugin reports every signal unknown and still ok', () => {
  const result = checkInjectionHealth({ ...healthy, enabled: false, backendStatus: 'stopped', envValue: null });
  assert.equal(result.ok, true);
  assert.deepEqual(ids(result), ['backend', 'env', 'cache', 'acp']);
  assert.ok(result.items.every(item => item.state === 'unknown'));
  const withCatalog = checkInjectionHealth({ ...healthy, enabled: false, backendStatus: 'stopped', envValue: null, authStatus: 'attached' });
  assert.deepEqual(ids(withCatalog), ['backend', 'env', 'cache', 'acp', 'authStatus']);
  assert.ok(withCatalog.items.every(item => item.state === 'unknown'));
});

test('the result carries no timestamp or otherwise unstable field', () => {
  const result = checkInjectionHealth(healthy);
  assert.deepEqual(Object.keys(result).sort(), ['items', 'ok']);
  for (const item of result.items) {
    assert.deepEqual(Object.keys(item).sort(), ['hint', 'id', 'label', 'state'],
      'panel state is deduplicated by JSON — any per-call field would re-render the panel every 3s');
  }
  assert.equal(JSON.stringify(checkInjectionHealth(healthy)), JSON.stringify(result),
    'identical inputs produce byte-identical output');
});

test('an attached observation with zero expected own models reads ok rather than bad', () => {
  const result = checkInjectionHealth({ ...healthy, acpObserved: 3, acpOwnModels: 0, ownModels: 0,
    t: key => key });
  const acp = result.items.find(item => item.id === 'acp');
  assert.equal(acp.state, 'ok', 'nothing is missing when the catalog expects nothing');
  assert.equal(Object.hasOwn(acp, 'action'), false, 'zero expectation never asks for a reload');
  assert.equal(result.ok, true);
});

test('counts from an unattached observer never read as a proven observation', () => {
  const result = checkInjectionHealth({ ...healthy, acpObserved: 3, acpOwnModels: 4, acpAttached: false, ownModels: 447,
    t: key => key });
  const acp = result.items.find(item => item.id === 'acp');
  assert.equal(acp.state, 'unknown', 'a stale counter is not evidence');
  assert.equal(acp.hint, 'health.acp.unattached');
  assert.equal(Object.hasOwn(acp, 'action'), false);
});
