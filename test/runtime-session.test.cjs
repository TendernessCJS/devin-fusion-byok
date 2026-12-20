'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const { createSandboxLoader } = require('./helpers/sandbox.cjs');
const { createCatalogSync } = require('../src/activation/catalog-sync.cjs');

// catalogSync-level sibling check (P1): two independently constructed syncs
// keep private catalogs and a dead one publishes nothing. This covers the
// factory itself, not two full runtime sessions — the session-level version
// is the sandboxed createRuntimeSession test below.
const entry = uid => ({ uid, label: uid + ' label', disabled: false, isModelRouter: false, harnessUids: ['h1'] });

function instance() {
  let live = true, disposed = false, gen = 0;
  const published = [];
  const panel = { publish: () => { published.push(1); return Promise.resolve(); }, updateStatusBar: () => {} };
  const sync = createCatalogSync({ root: '/nonexistent', config: () => ({}), log: () => {},
    lifecycleView: {
      isLive: () => live, isDisposed: () => disposed,
      generation: () => gen, isSuperseded: g => g !== gen,
    },
    onChange: () => {
      const p = Promise.resolve(panel.publish()).catch(() => {});
      panel.updateStatusBar();
      return p;
    } });
  return { sync, published, kill: () => { disposed = true; live = false; }, supersede: () => gen++ };
}

test('two catalogSync factories keep private catalogs and dead callbacks stay inert', async () => {
  const a = instance(), b = instance();
  a.sync.observeModels([entry('swe-2-high')]);
  assert.equal(a.sync.read().models.length, 1);
  assert.equal(b.sync.read().models.length, 0, 'each activation owns its own catalog');
  const before = a.published.length;
  assert.ok(before >= 1, 'the observe published through its own panel');
  a.kill();
  a.sync.observeModels([entry('swe-2-max')]);
  await a.sync.refresh();
  assert.equal(a.published.length, before, 'a disposed instance fires no further publishes');
  assert.equal(b.sync.read().models.length, 0, 'the newer instance is untouched');
});

test('the newer catalogSync instance keeps refreshing while the dead one stays inert', async () => {
  const a = instance(), b = instance();
  a.kill();
  b.sync.observeModels([entry('swe-2-high')]);
  assert.equal(b.published.length >= 1, true);
  assert.equal(b.sync.read().models.length, 1);
  assert.equal(a.sync.read().status === 'loading' || a.sync.read().models.length === 0, true);
});

// Two real createRuntimeSession instances from the same sandboxed module:
// the legacy injection race is gone with the retired surface. Enabling now
// publishes only a ready sentinel, and disposing one sibling must not touch
// the other. No legacy injection or bridge stub exists here: if enable.js still
// required either module, the sandbox loader would fail closed.
test('sibling sessions use independent ready sentinels and disposal stays scoped', async t => {
  let authInstalls = 0, acpInstalls = 0, catalogStarts = 0, pushes = 0;
  const loader = createSandboxLoader({
    filename: path.resolve(__dirname, '../src/activation/enable.cjs'),
    overrides: {
      './backend-handshake.cjs': { ensureBackend: ({ onCompatibleRuntime }) => {
        onCompatibleRuntime?.({ version: 'test' });
        return Promise.resolve();
      } },
      '../runtime/host/acp-observer.cjs': { installAcpObserver: () => { acpInstalls += 1; return { dispose() {} }; } },
      '../runtime/host/auth-status.cjs': { installAuthStatusInjection: () => { authInstalls += 1; return { dispose() {} }; } },
      '../runtime/host/upstream.cjs': { pushUpstream: async () => { pushes += 1; return { ok: true }; } },
      '../runtime/host/proxy.cjs': { pushProxy: async () => ({ ok: true, ready: true }) },
      './effective-origin.cjs': { resolveEffectiveOriginWhenAvailable: async () => ({ origin: null, source: 'auth-status' }) },
      './native-contract.cjs': { checkNativeContract: async () => ({ ok: true }) },
    },
  });
  t.after(() => loader.assertStubsUsed('runtime-session'));
  const vscode = {
    extensions: { getExtension: () => ({ extensionPath: '/native', packageJSON: { main: 'main.js', version: 'test' } }) },
    workspace: { onDidChangeConfiguration: () => ({ dispose() {} }) },
    window: { showInformationMessage: () => {}, showWarningMessage: () => {}, showErrorMessage: () => {} },
  };
  const catalogSyncStub = () => ({
    read: () => ({ models: [], allowedUids: new Set(), allowedMode: 'restricted', status: 'loading' }),
    observeModels: () => {}, observeAllowed: () => {}, refresh: async () => {},
    markUnsupported: () => {}, start: () => { catalogStarts += 1; }, stop: () => {},
    diagnostics: () => ({}),
  });
  const make = () => loader.module.exports.createRuntimeSession({
    root: '/nonexistent', extensionPath: '/ext', subscriptions: [],
    config: () => ({}), configFile: '/nonexistent/config.json',
    vscode, context: { subscriptions: [] }, nativeMain: '/native/main.js', log: () => {},
    catalog: () => ({ models: [] }), catalogSync: catalogSyncStub(),
    settingsOwner: { openWrites: () => {}, drainWrites: async () => true, applyEnvironment: async () => {},
      saveModel: async () => {}, modelPreference: () => undefined, reconcileSelection: async () => {},
      restore: async () => {} },
    selection: { saveFusionChoice: async () => {}, reconcilePreference: async () => {}, reconcileSelection: async () => {} },
    continuation: { start: () => {}, suspend: () => {}, resetAutoContinue: () => {}, cancelAutoContinueSession: () => {},
      dispose: () => {}, autoContinueStatus: () => 'unavailable', goalController: () => undefined },
    onPublish: () => Promise.resolve() });
  const a = make(), b = make();
  t.after(async () => { await b.deactivate(); });
  t.after(async () => { await a.deactivate(); });
  await a.ensureEnabled();
  await b.ensureEnabled();
  assert.equal(a.status().state, 'ready');
  assert.equal(b.status().state, 'ready');
  await a.deactivate();
  assert.equal(a.status(), undefined, 'the disposed sibling clears only its own sentinel');
  assert.equal(b.status().state, 'ready', 'the live sibling remains ready');
  assert.equal(authInstalls, 2);
  assert.equal(acpInstalls, 2);
  assert.equal(catalogStarts, 2);
  assert.equal(pushes, 2);
});

test('a runtime session exposes only queries and returns copies', () => {
  const { createRuntimeSession } = require('../src/activation/enable.cjs');
  const session = createRuntimeSession({
    root: '/nonexistent', extensionPath: '/nonexistent', subscriptions: [],
    config: () => ({ enabled: false }), configFile: '/nonexistent/config.json',
    vscode: {}, context: {}, nativeMain: null, log: () => {},
    catalog: () => ({ models: [] }),
    catalogSync: { read: () => ({ models: [], allowedUids: new Set(), allowedMode: 'restricted', status: 'loading' }),
      observeModels: () => {}, observeAllowed: () => {}, refresh: async () => {},
      markUnsupported: () => {}, start: () => {}, stop: () => {} },
    settingsOwner: { openWrites: () => {}, drainWrites: async () => true, applyEnvironment: async () => {},
      saveModel: async () => {}, modelPreference: () => undefined, reconcileSelection: async () => {},
      restore: async () => {} },
    selection: { saveFusionChoice: async () => {}, reconcilePreference: async () => {}, reconcileSelection: async () => {} },
    continuation: { start: () => {}, suspend: () => {}, resetAutoContinue: () => {}, cancelAutoContinueSession: () => {},
      dispose: () => {}, autoContinueStatus: () => 'unavailable', goalController: () => undefined },
    onPublish: () => {} });
  assert.equal(session.isLive(), false, 'a disabled config is never live');
  assert.equal(session.backendStatus(), 'stopped');
  assert.equal(session.status(), undefined);
  assert.equal(session.generation(), 0);
  assert.equal(session.nativeContract(), null);
  const observed = session.acpObservation();
  observed.seq = 99; observed.ownModels = 99;
  assert.deepEqual(session.acpObservation(), { seq: 0, ownModels: 0, attached: false },
    'mutating a returned snapshot cannot reach the session state');
});
