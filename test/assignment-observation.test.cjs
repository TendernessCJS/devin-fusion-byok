'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { resolveAssignment } = require('../src/catalog.cjs');

const json = { json: true };
const emittedUid = 'fusion-dfbyok-lead-sidekick-swe-2-max';
const redirectUid = 'fusion-dfbyok-lead-sidekick-dfbyok-side';

function makeCatalog() {
  return {
    routes: { 'dfbyok-lead': {}, 'dfbyok-side': {} },
    fusions: {
      [emittedUid]: { uid: emittedUid, label: 'emitted', leadUid: 'dfbyok-lead', sidekickUid: 'swe-2-max',
        leadNative: false, sidekickNative: true, sidekickHarnessUids: ['swe-harness'] },
      [redirectUid]: { uid: redirectUid, label: 'redirect', leadUid: 'dfbyok-lead', sidekickUid: 'dfbyok-side',
        leadNative: false, sidekickNative: false },
    },
    lastFusionSelection: redirectUid,
    nativeHarnessUids: new Map([['native-split', ['split-harness']]]),
    nativeLeadHarnessUids: new Map(),
  };
}

test('an emitted fusion resolution reports exact fixed-enum composition once', () => {
  const calls = [];
  const output = resolveAssignment({ modelRouterUid: emittedUid }, json, makeCatalog(), undefined, meta => calls.push(meta));
  assert.ok(output);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], { path: 'emitted', lead: 'byok', sidekick: 'native' });
  assert.deepEqual(Object.keys(calls[0]).sort(), ['lead', 'path', 'sidekick']);
  assert.equal(Object.isFrozen(calls[0]), true);
});

test('a locked official redirect reports the locked-redirect path', () => {
  const calls = [];
  const output = resolveAssignment({ modelRouterUid: 'fusion-official-locked' }, json, makeCatalog(),
    new Set(['fusion-official-locked']), meta => calls.push(meta));
  assert.ok(output);
  assert.equal(output.redirectedFrom, 'fusion-official-locked');
  assert.deepEqual(calls, [{ path: 'locked-redirect', lead: 'byok', sidekick: 'byok' }]);
});

test('a uid-split fallback reports the uid-split path', () => {
  const calls = [];
  const output = resolveAssignment({ modelRouterUid: 'fusion-dfbyok-lead-sidekick-native-split' }, json, makeCatalog(),
    undefined, meta => calls.push(meta));
  assert.ok(output);
  assert.deepEqual(calls, [{ path: 'uid-split', lead: 'byok', sidekick: 'native' }]);
});

test('rejected fusion resolutions never call the observer', () => {
  const cases = [
    ['fast lead', catalog => {
      catalog.fusions[emittedUid].leadUid = 'dfbyok-lead-fast';
      catalog.routes['dfbyok-lead-fast'] = {};
    }, { modelRouterUid: emittedUid }],
    ['inactive fast target', catalog => {
      catalog.fastTargetLeadActive = new Map([['dfbyok-lead', false]]);
    }, { modelRouterUid: emittedUid }],
    ['excluded role', catalog => {
      catalog.excludedRoleUids = { lead: new Set(['dfbyok-lead']), sidekick: new Set() };
    }, { modelRouterUid: emittedUid }],
    ['missing sidekick harness', catalog => {
      catalog.fusions[emittedUid].sidekickHarnessUids = [];
    }, { modelRouterUid: emittedUid, fusionLeadRouterUid: emittedUid }],
  ];
  for (const [name, mutate, input] of cases) {
    const catalog = makeCatalog();
    mutate(catalog);
    const calls = [];
    const output = resolveAssignment(input, json, catalog, undefined, meta => calls.push(meta));
    assert.equal(output, null, name);
    assert.equal(calls.length, 0, name);
  }
});

test('an observer throwing does not change the resolved assignment', () => {
  const catalog = makeCatalog();
  const input = { modelRouterUid: emittedUid };
  const expected = resolveAssignment(input, json, catalog);
  const output = resolveAssignment(input, json, catalog, undefined, () => { throw new Error('observer failed'); });
  assert.deepEqual(output, expected);
});
