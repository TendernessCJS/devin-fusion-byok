'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const { EventEmitter } = require('node:events');
const { createSandboxLoader } = require('./helpers/sandbox.cjs');
const filename = path.resolve(__dirname, '../src/extension.cjs');
const realRequire = createRequire(filename);
const { controlFile } = require('../src/runtime/contract.cjs');
const { RECEIPT } = require('../src/lifecycle/owned-settings.cjs');
const next = () => new Promise(resolve => setImmediate(resolve));
function fixture(t, initial = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'fusion-extension-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const root = path.join(directory, 'User/globalStorage/local.devin-fusion-byok'), extensionPath = path.join(directory, 'extension');
  fs.mkdirSync(root, { recursive: true }); fs.mkdirSync(extensionPath);
  const appRoot = path.join(directory, 'Devin.app', 'Contents', 'Resources', 'app');
  fs.mkdirSync(appRoot, { recursive: true });
  fs.writeFileSync(path.join(appRoot, '..', '..', 'Info.plist'),
    `<?xml version="1.0"?><plist><dict><key>CFBundleShortVersionString</key>\n<string>${initial.desktopVersion || '3.17.16'}</string></dict></plist>`);
  const configFile = path.join(root, 'config.json');
  if (!initial.legacyStorage) realRequire('./config/config.cjs').admitStorage(root);
  fs.writeFileSync(configFile, JSON.stringify({ enabled: true, providers: [{ id: 'cpa', name: 'CPA', models: [] }], ...initial.config }));
  const globals = { agentEnv: { 'devin-cli': { KEEP: 'user-value' } }, agentPreferences: { 'devin-cli': { model: 'native-max', effort: 'high' } }, ...initial.globals };
  const state = new Map(Object.entries(initial.state || {})), commands = new Map(), logs = [], notices = [], watchers = [], preferenceListeners = [];
  const updates = [];
  let authInstalled = 0, managerOptions, autoContinueOptions, warningResult;
  const cacheChecks = [], executed = [], authOptions = [], authRefreshes = [], watchdogs = [];
  let authDisposed = 0, acpDisposed = 0;
  const acpObservers = [];
  let authRefreshResult = { ok: true };
  const authHandle = {
    deactivated: 0,
    deactivate() { this.deactivated += 1; },
    dispose() { authDisposed += 1; },
    refresh() { authRefreshes.push({}); return authRefreshResult; },
    status: { state: 'observing', calls: 0, rewrites: 0 },
  };
  const httpConfig = { ...(initial.http || {}) };
  const updateGates = { settings: new Map(), state: new Map() };
  const makeGate = (map, key) => { let mark, release;
    const started = new Promise(resolve => { mark = resolve; }), promise = new Promise(resolve => { release = resolve; });
    map.set(key, { mark, promise });
    return { started, release }; };
  const consumeGate = (map, key) => { const gate = map.get(key); map.delete(key); return gate; };
  const settings = {
    inspect: key => ({ globalValue: globals[key] }),
    get: () => { throw new Error('Merged workspace settings must not be copied into global settings'); },
    update: async (key, value) => { assert.ok(fs.existsSync(path.join(root, RECEIPT)));
      const gate = consumeGate(updateGates.settings, key); if (gate) { gate.mark(); await gate.promise; }
      globals[key] = value; updates.push(key); },
  };
  const vscode = {
    // The assertions below check the zh-CN copy; pin the display language so
    // automatic language selection keeps choosing it.
    env: { language: 'zh-cn', appRoot },
    ConfigurationTarget: { Global: 1 },
    // Only the http section carries a proxy; every other section is the
    // devin.acp settings object the assertions inspect.
    workspace: { getConfiguration: section => section === 'http'
        ? { get: () => undefined, inspect: key => ({ globalValue: httpConfig[key] }) }
        : settings,
      onDidChangeConfiguration: fn => { preferenceListeners.push(fn); return { dispose() {} }; } },
    extensions: { getExtension: () => ({ extensionPath: '/native', packageJSON: { main: 'main.js', version: 'test' } }) },
    commands: { registerCommand: (id, fn) => { commands.set(id, fn); return { dispose() {} }; },
      executeCommand: command => { executed.push(command); return Promise.resolve(); } },
    window: {
      createOutputChannel: () => ({ appendLine: value => logs.push(value), show() {}, dispose() {} }),
      showInformationMessage: text => notices.push(text), showErrorMessage: text => notices.push(text),
      showWarningMessage: text => { notices.push(text); return warningResult; },
      showQuickPick: async choices => choices[0],
    },
  };
  const identity = { service: 'devin-fusion-byok', version: '0.2.0', sourceId: 'expected', rootId: 'root' };
  const spawns = [];
  let fetchImpl = async () => new Response(JSON.stringify({ ...identity, draining: false, proxyProtocol: 1, proxyReady: true, upstreamProtocol: 2, upstreamReady: true }));
  let nativeRead = async () => ({ status: 'empty', models: [] });
  const pushes = [];
  let pushResult = { pushed: 0, reason: 'empty' };
  let matrixUids = new Set(), extraCatalogModels = [];
  const upstreamPushes = [];
  let upstreamResolution = { origin: null, source: 'auth-status' };
  let upstreamResolveImpl = async () => upstreamResolution;
  let upstreamPushImpl = async options => { upstreamPushes.push(options); recoveryOrder.push('upstream'); return upstreamPushResult; };
  const overrides = {
    vscode,
    'node:fs': { ...fs, watchFile: (_file, _options, callback) => watchers.push(callback), unwatchFile: () => {} },
    'node:child_process': { ...require('node:child_process'), spawn: (file, args, options) => {
      spawns.push({ file, args, options });
      const child = new EventEmitter(); child.unref = () => {};
      return child;
    } },
    './config/config.cjs': {
      readConfig: file => JSON.parse(fs.readFileSync(file, 'utf8')),
      defaultConfig: realRequire('./config/config.cjs').defaultConfig,
      admitStorage: realRequire('./config/config.cjs').admitStorage },
    './catalog.cjs': (() => {
      const fakeCatalog = config => ({ models: config.providers?.length
        ? [{ uid: 'dfbyok-own', label: 'own', kind: 'model' },
          { uid: 'fusion-dfbyok-selected', label: 'CPA Fusion', kind: 'matrix' },
          { uid: 'fusion-dfbyok-another', label: 'CPA Fusion Alt', kind: 'matrix' }, ...extraCatalogModels] : [],
      fusions: config.providers?.length ? { 'fusion-dfbyok-selected': { label: 'CPA Fusion' }, 'fusion-dfbyok-another': { label: 'CPA Fusion Alt' } } : {},
      lastFusionSelection: config.lastFusionSelection, matrixUids });
      // The read path degrades through safeCatalog now; the stub never throws,
      // so sharing the same pass-through keeps the fixture exact.
      return { staleFusionUids: () => [], staleOwnEntries: () => [], isOwnUid: realRequire('./catalog/payload.cjs').isOwnUid,
        ownEntriesSignature: realRequire('./catalog/signature.cjs').ownEntriesSignature,
        buildCatalog: fakeCatalog, safeCatalog: fakeCatalog };
    })(),
    './runtime/host/native-models.cjs': { readNativeModels: options => nativeRead(options),
      isUpstreamUid: realRequire('./runtime/host/native-models.cjs').isUpstreamUid,
      pushNativeModels: options => { pushes.push(options); return Promise.resolve(pushResult); } },
    './activation/effective-origin.cjs': {
      resolveEffectiveOrigin: options => upstreamResolveImpl(options),
      resolveEffectiveOriginWhenAvailable: options => upstreamResolveImpl(options) },
    './runtime/host/upstream.cjs': {
      pushUpstream: options => upstreamPushImpl(options),
      httpFetch: async () => { throw new Error('unused in fixture'); } },
    // Lifecycle fixtures own no control channel — the proxy handshake stub only
    // says the backend accepted a policy so the activation gate proceeds.
    './runtime/host/proxy.cjs': { pushProxy: async () => { recoveryOrder.push('proxy'); return proxyPushResult; } },
    './goal/continue-hook.cjs': { installGoalContinue: () => null },
    './runtime/host/auto-continue.cjs': { installAutoContinue: options => { autoContinueOptions = options;
      return { status: () => ({ installed: true, connections: 0, activeSessions: 0, pendingTimers: 0, autoContinueCount: 0 }), reset() {}, cancelSession: () => false, dispose() {} }; } },
    './runtime/host/acp-observer.cjs': { installAcpObserver: () => {
      // Each install is its own generation: counters and attachment live on
      // the instance, so a reinstalled observer provably starts blank.
      const observer = { attached: false, responses: 0, last: null, modelResponses: 0, lastModel: null };
      acpObservers.push(observer);
      return {
        get status() { return { attached: observer.attached, responses: observer.responses, last: observer.last,
          modelResponses: observer.modelResponses, lastModel: observer.lastModel }; },
        dispose() { acpDisposed += 1; } };
    } },
    './runtime/host/auth-status.cjs': { installAuthStatusInjection: options => {
      authInstalled += 1; authOptions.push(options);
      if (initial.authInstallError) throw new Error('fixture auth install failure');
      return authHandle;
    } },
    './runtime/host/backend-watchdog.cjs': { createBackendWatchdog: options => {
      const record = { options, started: 0, stopped: 0,
        start() { this.started += 1; }, stop() { this.stopped += 1; },
        check: async () => {}, diagnostics: () => ({ failures: 0, lastOkAt: 0, lastRestartAt: 0 }) };
      watchdogs.push(record); return record;
    } },
    './runtime/source-identity.cjs': { runtimeIdentity: () => identity },
    './runtime/contract.cjs': { ...realRequire('./runtime/contract.cjs'), rootIdentity: () => identity },
    './panel/manager.cjs': { ...realRequire('./panel/manager.cjs'), createManager: options => {
      managerOptions = options;
      return realRequire('./panel/manager.cjs').createManager(options);
    } },
    './runtime/host/cli-cache.cjs': { CACHE_NAME: /(?:)/, defaultDir: () => '/nonexistent-test-cli-cache',
      inspectCliCaches: () => ({ checked: 0, entries: [], expected: [] }),
      refreshStaleCliCaches: options => { cacheChecks.push(options); return { checked: options.expectedUids.length, refreshed: [], skipped: [], errors: [] }; } },
  };
  // Timeout-path tests get a short real drain budget; production keeps 5s.
  if (initial.managedSettingsTimeoutMs) overrides['./activation/managed-settings.cjs'] = {
    createManagedSettingsGate: options => realRequire('./activation/managed-settings.cjs')
      .createManagedSettingsGate({ timeoutMs: initial.managedSettingsTimeoutMs }),
  };
  if (initial.hostDisabled) overrides['./lifecycle/host-disabled.cjs'] = { isHostDisabled: () => true };
  const remoteCalls = { start: 0, stop: 0, ensure: 0, probe: 0 };
  let supportStarted = false, remoteSupportOptions;
  const recoveryOrder = [];
  let proxyPushResult = { ok: true, ready: true }, upstreamPushResult = { ok: true, custom: true };
  // The default is the honest answer for an unverifiable exec channel:
  // capabilities alone never prove the tunnel, so the probe rejects unless a
  // test explicitly installs a working one.
  let remoteEnsure = () => initial.workingTunnel ? Promise.resolve() : Promise.reject(new Error('remote_exec_unavailable'));
  // Installed unconditionally so a local window can assert it never starts the
  // process-global remote wrappers.
  overrides['./activation/remote-support.cjs'] = {
    discoverRemoteMain: () => null,
    describeError: () => ({ code: 'stub' }),
    // The cloud-remote predicate is part of the enable gate's contract, so the
    // stub must provide the real one rather than silently dropping the export.
    isCloudRemote: realRequire('./activation/remote-support.cjs').isCloudRemote,
    probeRemoteSupport: () => { remoteCalls.probe++; return Promise.resolve(); },
    createRemoteSupport: options => { remoteSupportOptions = options; return {
      start() {
        // The real start() no-ops on cloud remotes; the stub mirrors that
        // refusal so only genuinely supported windows count as started.
        if (realRequire('./activation/remote-support.cjs').isCloudRemote(vscode.env?.remoteName)) return Promise.resolve();
        remoteCalls.start++; supportStarted = true; return Promise.resolve();
      },
      stop() { remoteCalls.stop++; supportStarted = false; },
      status: () => [],
      // Capabilities are a spawn-wrapper shape, not a handshake: they only
      // exist while the wrappers are installed, and sshForward alone never
      // opts a window into the managed redirect.
      capabilities: () => initial.missingCapabilities ? null
        : !supportStarted ? null
        : initial.sshOnly ? { sshForward: true, tunnel: false }
        : initial.deadTunnel ? { sshForward: false, tunnel: false } : { sshForward: true, tunnel: true },
      ensureCurrentRemoteWindowTunnel() { remoteCalls.ensure++; return remoteEnsure(); },
    }; },
  };
  if (initial.remote) {
    vscode.env = { language: 'zh-cn', appRoot, remoteName: 'ssh-remote' };
    vscode.extensions.getExtension = () => undefined;
  }
  if (initial.cloud) {
    // A cloud window still resolves the local native API — the refusal must
    // come from the remote name, not from the extension lookup failing.
    vscode.env = { language: 'zh-cn', appRoot, remoteName: 'devin-cloud' };
  }
  // Tests that need authority/timeout ordering capture the long timers (the
  // replay budget is 15s of real time) instead of letting the 0ms collapse
  // fire them at the first macrotask. Captured entries only fire when the
  // test explicitly flushes them; clearTimeout marks them cancelled.
  let longTimerCapture = null;
  const shimmedSetTimeout = (fn, ms) => {
    if (longTimerCapture && ms >= 1000) {
      const entry = { fn, ms, cancelled: false, fired: false, captured: true,
        unref() { return this; }, ref() { return this; } };
      longTimerCapture.push(entry);
      return entry;
    }
    return setTimeout(fn, 0);
  };
  const shimmedClearTimeout = handle => {
    if (handle?.captured === true) { handle.cancelled = true; return; }
    return clearTimeout(handle);
  };
  const sandboxProcess = Object.assign(Object.create(process), { env: {} });
  Object.defineProperty(sandboxProcess, 'platform', { value: 'darwin' });
  const loader = createSandboxLoader({ filename, overrides, globals: {
    // Lifecycle fixtures must not inherit the developer shell's proxy policy.
    process: sandboxProcess,
    AbortController, AbortSignal, setInterval, clearInterval, setTimeout: shimmedSetTimeout, clearTimeout: shimmedClearTimeout,
    fetch: (...args) => fetchImpl(...args),
    // The managed-settings gate keeps a real drain budget: under the zero-delay
    // shim above its 5s bound collapses to 0ms, so drain always reports a
    // timeout and the tests would pass for the wrong reason.
  }, shareGlobals: file => file.includes(path.sep + 'src' + path.sep + 'activation' + path.sep) &&
    !file.endsWith('managed-settings.cjs') });
  const module = loader.module;
  // Realm boundaries break instanceof inside the sandboxed module, so the
  // matrix uid set must be built with the sandbox realm's Set constructor.
  const vmSet = vm.runInContext('Set', loader.context);
  const context = { globalStorageUri: { fsPath: root }, extensionPath, subscriptions: [],
    globalState: { get: (key, fallback) => state.has(key) ? state.get(key) : fallback,
      update: async (key, value) => { const gate = consumeGate(updateGates.state, key);
        if (gate) { gate.mark(); await gate.promise; }
        return value === undefined ? state.delete(key) : state.set(key, value); } } };
  t.after(async () => { await module.exports.deactivate(); context.subscriptions.forEach(value => value.dispose()); loader.assertStubsUsed('extension-lifecycle'); });
  return { ...module.exports, context, root, configFile, globals, state, commands, logs, notices, watchers, updates,
    preferenceListeners, managerOptions: () => managerOptions, spawns, autoContinueOptions: () => autoContinueOptions,
    setFetch: impl => { fetchImpl = impl; },
    setNativeRead: impl => { nativeRead = impl; },
    pushes: () => pushes,
    setPushResult: value => { pushResult = value; },
    setMatrixUids: uids => { matrixUids = new vmSet(uids); },
    setCatalogModels: models => { extraCatalogModels = models; },
    gateSettingsUpdate: key => makeGate(updateGates.settings, key),
    gateGlobalStateUpdate: key => makeGate(updateGates.state, key),
    setWarningResult: value => { warningResult = value; },
    firePreference: (key = 'devin.acp.agentPreferences') => Promise.all(preferenceListeners.map(fn => fn({ affectsConfiguration: name => name === key }))),
    cacheChecks: () => cacheChecks,
    executed: () => executed, authOptions: () => authOptions, watchdogs: () => watchdogs,
    authDisposed: () => authDisposed, authRefreshes: () => authRefreshes.length,
    setAuthRefreshResult: value => { authRefreshResult = value; },
    acpDisposed: () => acpDisposed, acpObservers: () => acpObservers,
    setAcpObserverAttached: value => { acpObservers.at(-1).attached = value; },
    setHttp: patch => Object.assign(httpConfig, patch),
    settle: async (ticks = 20) => { for (let index = 0; index < ticks; index++) await next(); },
    captureLongTimers: () => { longTimerCapture = []; },
    longTimers: () => (longTimerCapture || []).map(entry => ({ ms: entry.ms, cancelled: entry.cancelled, fired: entry.fired })),
    fireLongTimers: () => {
      for (const entry of (longTimerCapture || []).slice()) {
        if (!entry.cancelled && !entry.fired) { entry.fired = true; entry.fn(); }
      }
    },
    remoteCalls: () => remoteCalls,
    remoteSupportOptions: () => remoteSupportOptions,
    recoveryOrder: () => recoveryOrder,
    setUpstreamPushResult: value => { upstreamPushResult = value; },
    setUpstreamPushImpl: fn => { upstreamPushImpl = fn; },
    upstreamPushes: () => upstreamPushes,
    setUpstreamResolution: value => { upstreamResolution = value; upstreamResolveImpl = async () => upstreamResolution; },
    setUpstreamResolver: fn => { upstreamResolveImpl = fn; },
    setProxyPushResult: value => { proxyPushResult = value; },
    setRemoteEnsure: fn => { remoteEnsure = fn; },
    counts: () => ({ authInstalled, authDisposed }) };
}
test('normal window unload clears the ready sentinel without reverting shared CLI environment', async t => {
  const f = fixture(t); const api = await f.activate(f.context);
  assert.equal(api.status().state, 'ready');
  assert.equal(f.counts().authInstalled, 1);
  await f.deactivate();
  assert.equal(api.status(), undefined);
  assert.equal(f.counts().authDisposed, 1);
  assert.equal(f.globals.agentEnv['devin-cli'].WINDSURF_API_SERVER_URL, 'http://127.0.0.1:39842');
  assert.equal(f.globals.agentEnv['devin-cli'].KEEP, 'user-value');
  assert.ok(!f.logs.some(line => line.includes('error')));
});
test('activation uses a ready sentinel without any legacy injection surface', async t => {
  const f = fixture(t);
  const api = await f.activate(f.context);
  assert.equal(api.status().state, 'ready');
  assert.equal(f.authOptions().length, 1, 'the auth-status catalog channel still installs');
  assert.ok(!f.logs.some(line => line.includes('ls-injection-unsupported')), 'no transitional retirement log remains');
  assert.ok(f.logs.some(line => line.includes('"activated"')));
  assert.ok(!f.notices.some(text => text.includes('操作失败')));
});

test('activation recovers a corrupt config from backup inside the fixture store', async t => {
  const f = fixture(t);
  fs.writeFileSync(f.configFile, 'not-json');
  fs.writeFileSync(f.configFile + '.bak', JSON.stringify({ enabled: true, providers: [{ id: 'cpa', name: 'CPA', models: [] }], marker: 'backup-kept' }));
  const api = await f.activate(f.context);
  assert.equal(api.status().state, 'ready');
  const recovered = JSON.parse(fs.readFileSync(f.configFile, 'utf8'));
  assert.equal(recovered.marker, 'backup-kept');
  assert.equal(recovered.configRevision, 1);
  assert.ok(f.logs.some(line => line.includes('"config-recovered-from-backup"') && line.includes('"revision":1')));
  assert.ok(f.notices.includes('Fusion BYOK：配置文件已损坏，已从备份恢复。'));
  assert.equal(fs.readdirSync(f.root).filter(name => name.startsWith('config.json.corrupt-')).length, 1);
});

test('activation resets an unrecoverable corrupt config inside the fixture store', async t => {
  const f = fixture(t);
  fs.writeFileSync(f.configFile, 'not-json');
  fs.writeFileSync(f.configFile + '.bak', 'also-corrupt');
  const api = await f.activate(f.context);
  assert.equal(api.status().state, 'ready');
  const reset = JSON.parse(fs.readFileSync(f.configFile, 'utf8'));
  assert.equal(reset.enabled, true);
  assert.equal(reset.configRevision, 1);
  assert.ok(f.logs.some(line => line.includes('"config-reset-corrupt"')));
  assert.ok(f.notices.includes('Fusion BYOK：配置文件已损坏，已重置为默认配置。'));
  assert.equal(fs.readdirSync(f.root).filter(name => name.startsWith('config.json.corrupt-')).length, 1);
});

test('an unsupported desktop version stops before settings, commands, hooks or backend work', async t => {
  const f = fixture(t, { desktopVersion: '3.17.15' });
  const api = await f.activate(f.context);
  assert.equal(api, undefined);
  assert.deepEqual(f.updates, []);
  assert.equal(f.commands.size, 0);
  assert.equal(f.counts().authInstalled, 0);
  assert.equal(f.authOptions().length, 0);
  assert.equal(f.spawns.length, 0);
  assert.ok(f.logs.some(line => line.includes('"desktop-support-unavailable"') && line.includes('"status":"unsupported-version"') && line.includes('"appVersion":"3.17.15"')));
  assert.ok(f.notices.includes('Fusion BYOK 需要 macOS 和可验证的 Devin 桌面版 3.17.16 或更高版本。未改动设置。'));
});
function writeHostState(root, disabled) {
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(path.join(path.dirname(root), 'state.vscdb'));
  db.exec('CREATE TABLE IF NOT EXISTS ItemTable (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB)');
  db.prepare('INSERT INTO ItemTable (key, value) VALUES (?, ?)').run('extensionsIdentifiers/disabled', JSON.stringify(disabled.map(id => ({ id }))));
  db.close();
}
test('disabling in the extension manager restores owned env on unload, keeping the plugin enabled for next time', async t => {
  const f = fixture(t); await f.activate(f.context);
  assert.equal(f.globals.agentEnv['devin-cli'].WINDSURF_API_SERVER_URL, 'http://127.0.0.1:39842');
  writeHostState(f.root, ['github.copilot-chat', 'Local.Devin-Fusion-BYOK']);
  await f.deactivate();
  assert.equal(f.counts().authDisposed, 1);
  assert.ok(!Object.hasOwn(f.globals.agentEnv['devin-cli'], 'WINDSURF_API_SERVER_URL'));
  assert.equal(f.globals.agentEnv['devin-cli'].KEEP, 'user-value');
  assert.notEqual(JSON.parse(fs.readFileSync(f.configFile, 'utf8')).enabled, false, 'the panel switch is not flipped');
});
test('an unrelated disabled list or an unreadable database keeps the shared env on unload', async t => {
  const f = fixture(t); await f.activate(f.context);
  writeHostState(f.root, ['github.copilot-chat']);
  await f.deactivate();
  assert.equal(f.globals.agentEnv['devin-cli'].WINDSURF_API_SERVER_URL, 'http://127.0.0.1:39842');
  const g = fixture(t); await g.activate(g.context);
  fs.writeFileSync(path.join(path.dirname(g.root), 'state.vscdb'), 'not a database');
  await g.deactivate();
  assert.equal(g.globals.agentEnv['devin-cli'].WINDSURF_API_SERVER_URL, 'http://127.0.0.1:39842');
});
test('explicit disable restores owned env and any own Fusion selection, preserving native preference fields', async t => {
  const f = fixture(t); await f.activate(f.context);
  await f.commands.get('devinFusionByok.selectFusion')();
  f.globals.agentPreferences['devin-cli'].model = 'fusion-dfbyok-native-sidekick';
  await f.commands.get('devinFusionByok.disable')();
  assert.equal(f.counts().authDisposed, 1);
  assert.ok(!Object.hasOwn(f.globals.agentEnv['devin-cli'], 'WINDSURF_API_SERVER_URL'));
  assert.equal(f.globals.agentEnv['devin-cli'].KEEP, 'user-value');
  assert.equal(f.globals.agentPreferences['devin-cli'].model, 'native-max');
  assert.equal(f.globals.agentPreferences['devin-cli'].effort, 'high');
  assert.equal(f.state.has('savedEnv'), false);
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.root, RECEIPT))).changes.length, 0);
});
test('disable preserves subsequent user choices for native model and server URL', async t => {
  const f = fixture(t); await f.activate(f.context); await f.commands.get('devinFusionByok.selectFusion')();
  f.globals.agentPreferences['devin-cli'].model = 'gpt-native-chosen';
  f.globals.agentEnv['devin-cli'].WINDSURF_API_SERVER_URL = 'https://user.example';
  await f.commands.get('devinFusionByok.disable')();
  assert.equal(f.globals.agentPreferences['devin-cli'].model, 'gpt-native-chosen');
  assert.equal(f.globals.agentEnv['devin-cli'].WINDSURF_API_SERVER_URL, 'https://user.example');
});
test('another window disabling stops catalog injection immediately and releases the hook on file notification', async t => {
  const f = fixture(t); await f.activate(f.context);
  assert.equal(f.authOptions()[0].getCatalog().models.length, 3);
  const config = JSON.parse(fs.readFileSync(f.configFile)); config.enabled = false; fs.writeFileSync(f.configFile, JSON.stringify(config));
  assert.equal(f.authOptions()[0].getCatalog().models.length, 0);
  f.watchers[0](); await next();
  assert.equal(f.counts().authDisposed, 1);
});
test('refreshing models while disabled does not re-enable routing', async t => {
  const f = fixture(t, { config: { enabled: false } }); await f.activate(f.context);
  await f.commands.get('devinFusionByok.refreshModels')();
  assert.equal(f.counts().authInstalled, 0);
  assert.deepEqual(f.updates, []);
  assert.equal(JSON.parse(fs.readFileSync(f.configFile)).enabled, false);
});
test('legacy env originals migrate without mutating frozen configuration values', async t => {
  const nativeEnv = Object.freeze({ WINDSURF_API_SERVER_URL: 'http://127.0.0.1:39842', HTTPS_PROXY: 'http://legacy-proxy', KEEP: 'keep' });
  const f = fixture(t, { globals: { agentEnv: Object.freeze({ 'devin-cli': nativeEnv }) },
    state: { managedEnv: { WINDSURF_API_SERVER_URL: 'http://127.0.0.1:39842', HTTPS_PROXY: 'http://legacy-proxy' },
      savedEnv: { WINDSURF_API_SERVER_URL: 'https://before-plugin.example', HTTPS_PROXY: null } } });
  await f.activate(f.context);
  assert.equal(f.globals.agentEnv['devin-cli'].HTTPS_PROXY, undefined);
  await f.commands.get('devinFusionByok.disable')();
  assert.equal(f.globals.agentEnv['devin-cli'].WINDSURF_API_SERVER_URL, 'https://before-plugin.example');
  assert.equal(nativeEnv.HTTPS_PROXY, 'http://legacy-proxy');
});
test('an official Fusion selection is respected while our remembered choice stays on record', async t => {
  const f = fixture(t, { config: { lastFusionSelection: 'fusion-dfbyok-selected' },
    globals: { agentPreferences: { 'devin-cli': { model: 'fusion-official-claude', effort: 'high' } } } });
  await f.activate(f.context);
  // The official card's own combinations are legitimate: rewriting them would
  // silently undo what the user (or Devin) chose.
  assert.equal(f.globals.agentPreferences['devin-cli'].model, 'fusion-official-claude');
  assert.equal(f.globals.agentPreferences['devin-cli'].effort, 'high');
  assert.equal(JSON.parse(fs.readFileSync(f.configFile)).lastFusionSelection, 'fusion-dfbyok-selected',
    'the remembered combination survives as the locked-fallback target');
  assert.equal(f.updates.includes('agentPreferences'), false, 'accepting an official selection writes nothing');
});
test('an official selection mid-session is never rewritten and causes no write loop', async t => {
  const f = fixture(t, { config: { lastFusionSelection: 'fusion-dfbyok-selected' } });
  await f.activate(f.context);
  assert.equal(f.globals.agentPreferences['devin-cli'].model, 'native-max');
  for (const official of ['fusion-official-claude', 'fusion-official', 'fusion-claude-fable-5-1-medium-sidekick-swe-2-medium']) {
    f.globals.agentPreferences['devin-cli'].model = official;
    const writes = f.updates.length;
    await f.firePreference();
    await f.settle();
    assert.equal(f.globals.agentPreferences['devin-cli'].model, official);
    assert.equal(f.updates.length, writes, 'an official selection triggers no preference write');
  }
  assert.equal(JSON.parse(fs.readFileSync(f.configFile)).lastFusionSelection, 'fusion-dfbyok-selected');
});
test('plain native and plain own model selections are never overwritten', async t => {
  const f = fixture(t, { config: { lastFusionSelection: 'fusion-dfbyok-selected' } });
  await f.activate(f.context);
  for (const plain of ['native-max', 'dfbyok-plain-model', 'swe-2-max']) {
    f.globals.agentPreferences['devin-cli'].model = plain;
    const writes = f.updates.length;
    await f.firePreference();
    await f.settle();
    assert.equal(f.globals.agentPreferences['devin-cli'].model, plain);
    assert.equal(f.updates.length, writes);
  }
});
test('a stale or absent remembered combination never replaces an official or missing selection', async t => {
  for (const config of [{ lastFusionSelection: 'fusion-dfbyok-removed' }, { providers: [], lastFusionSelection: 'fusion-dfbyok-selected' }, {}]) {
    const f = fixture(t, { config, globals: { agentPreferences: { 'devin-cli': { model: 'fusion-official' } } } });
    await f.activate(f.context);
    await f.firePreference();
    await f.settle();
    assert.equal(f.globals.agentPreferences['devin-cli'].model, 'fusion-official');
  }
});
test('cli cache checks are confined to the stubbed directory and see every own uid', async t => {
  const f = fixture(t);
  await f.activate(f.context);
  const calls = f.cacheChecks();
  assert.ok(calls.length >= 1, 'activation checks CLI caches at least once');
  for (const call of calls) assert.equal(call.dir, '/nonexistent-test-cli-cache');
  assert.deepEqual(calls[0].expectedUids, ['dfbyok-own', 'fusion-dfbyok-selected', 'fusion-dfbyok-another'],
    'expectedUids is the full model list, unfiltered');
});
test('an idle native sync keeps the same CLI cache report', async t => {
  const f = fixture(t); await f.activate(f.context);
  const options = f.managerOptions();
  await options.refreshNativeModels();
  const first = options.cliCacheStatus();
  assert.ok(first && typeof first.at === 'string', 'the first check records a report');
  await options.refreshNativeModels();
  assert.strictEqual(options.cliCacheStatus(), first,
    'an unchanged check must keep the same report object: a fresh `at` made every 3s tick look like a state change and re-rendered the panel forever');
  assert.ok(f.cacheChecks().length >= 2, 'the cache check still runs on every tick');
});
test('a manual cache refresh always restamps the report', async t => {
  const f = fixture(t); await f.activate(f.context);
  const options = f.managerOptions();
  await options.refreshNativeModels();
  const first = options.cliCacheStatus();
  await options.refreshCliCaches();
  assert.notStrictEqual(options.cliCacheStatus(), first, 'the 刷新缓存 button must show a fresh timestamp');
});
test('a stale matrix fusion selection rolls back while a live one is kept', async t => {
  const f = fixture(t);
  await f.activate(f.context);
  const stale = 'fusion-native-lead-sidekick-dfbyok-gone';
  f.setMatrixUids([stale]);
  f.globals.agentPreferences['devin-cli'].model = stale;
  await f.managerOptions().afterChange('setRoleModel');
  assert.equal(f.globals.agentPreferences['devin-cli'].model, undefined,
    'a matrix uid that is no longer in the catalog is rolled back');
  const live = 'fusion-native-lead-sidekick-dfbyok-live';
  f.setMatrixUids([live]);
  f.setCatalogModels([{ uid: live }]);
  f.globals.agentPreferences['devin-cli'].model = live;
  const writes = f.updates.length;
  await f.managerOptions().afterChange('setRoleModel');
  assert.equal(f.globals.agentPreferences['devin-cli'].model, live, 'a live matrix selection is preserved');
  assert.equal(f.updates.length, writes);
});
test('a saved own Fusion selection is remembered across reload and restores an emptied preference', async t => {
  const f = fixture(t);
  await f.activate(f.context);
  await f.commands.get('devinFusionByok.selectFusion')();
  assert.equal(f.globals.agentPreferences['devin-cli'].model, 'fusion-dfbyok-selected');
  assert.equal(JSON.parse(fs.readFileSync(f.configFile)).lastFusionSelection, 'fusion-dfbyok-selected');
  await f.deactivate();
  // An official selection Devin made meanwhile is left alone...
  f.globals.agentPreferences['devin-cli'].model = 'fusion-official-claude';
  await f.activate(f.context);
  assert.equal(f.globals.agentPreferences['devin-cli'].model, 'fusion-official-claude');
  // ...but a preference that ends up empty is restored from the memory.
  delete f.globals.agentPreferences['devin-cli'].model;
  await f.firePreference();
  await f.settle();
  assert.equal(f.globals.agentPreferences['devin-cli'].model, 'fusion-dfbyok-selected');
});
test('a remembered combination saved by another window applies on the config notification', async t => {
  const f = fixture(t);
  await f.activate(f.context);
  const current = JSON.parse(fs.readFileSync(f.configFile));
  current.lastFusionSelection = 'fusion-dfbyok-selected';
  fs.writeFileSync(f.configFile, JSON.stringify(current));
  f.globals.agentPreferences['devin-cli'].model = 'fusion-official';
  f.watchers[0]();
  await f.settle();
  assert.equal(f.globals.agentPreferences['devin-cli'].model, 'fusion-official', 'the official selection stands');
  delete f.globals.agentPreferences['devin-cli'].model;
  f.watchers[0]();
  await f.settle();
  assert.equal(f.globals.agentPreferences['devin-cli'].model, 'fusion-dfbyok-selected',
    'the other window memory fills an empty preference');
});
test('preference reconciliation stays inert while disabled and after unload', async t => {
  const f = fixture(t, { config: { enabled: false, lastFusionSelection: 'fusion-dfbyok-selected' },
    globals: { agentPreferences: { 'devin-cli': { model: 'fusion-official' } } } });
  await f.activate(f.context);
  await f.firePreference();
  await f.settle();
  assert.equal(f.globals.agentPreferences['devin-cli'].model, 'fusion-official');
  const enabled = fixture(t, { config: { lastFusionSelection: 'fusion-dfbyok-selected' } });
  await enabled.activate(enabled.context);
  await enabled.deactivate();
  enabled.globals.agentPreferences['devin-cli'].model = 'fusion-official';
  const writes = enabled.updates.length;
  await enabled.firePreference();
  await enabled.settle();
  assert.equal(enabled.globals.agentPreferences['devin-cli'].model, 'fusion-official');
  assert.equal(enabled.updates.length, writes);
});
test('a native preference event with a valid own Fusion records it as the remembered default', async t => {
  const f = fixture(t);
  await f.activate(f.context);
  const writes = () => f.updates.filter(key => key === 'agentPreferences').length;
  f.globals.agentPreferences['devin-cli'].model = 'fusion-dfbyok-selected';
  await f.firePreference();
  assert.equal(JSON.parse(fs.readFileSync(f.configFile)).lastFusionSelection, 'fusion-dfbyok-selected');
  assert.equal(writes(), 0);
  f.globals.agentPreferences['devin-cli'].model = 'fusion-dfbyok-another';
  await f.firePreference();
  assert.equal(JSON.parse(fs.readFileSync(f.configFile)).lastFusionSelection, 'fusion-dfbyok-another');
  delete f.globals.agentPreferences['devin-cli'].model;
  await f.firePreference();
  assert.equal(f.globals.agentPreferences['devin-cli'].model, 'fusion-dfbyok-another');
  await f.firePreference('devin.acp.agentEnv');
  await f.settle();
  assert.equal(f.globals.agentPreferences['devin-cli'].model, 'fusion-dfbyok-another');
});
test('re-enabling from the panel re-arms reconciliation after a disable', async t => {
  const f = fixture(t, { config: { lastFusionSelection: 'fusion-dfbyok-selected' } });
  await f.activate(f.context);
  const { write, afterChange } = f.managerOptions();
  write({ ...JSON.parse(fs.readFileSync(f.configFile)), enabled: false });
  await afterChange('setEnabled');
  assert.equal(f.counts().authDisposed, 1);
  assert.equal(f.globals.agentPreferences['devin-cli'].model, 'native-max');
  write({ ...JSON.parse(fs.readFileSync(f.configFile)), enabled: true });
  await afterChange('setEnabled');
  assert.equal(f.counts().authInstalled, 2);
  // Reconciliation is armed again: an official selection still stands, while an
  // emptied preference is filled from the memory it re-read.
  f.globals.agentPreferences['devin-cli'].model = 'fusion-official-claude';
  await f.firePreference();
  assert.equal(f.globals.agentPreferences['devin-cli'].model, 'fusion-official-claude');
  delete f.globals.agentPreferences['devin-cli'].model;
  await f.firePreference();
  assert.equal(f.globals.agentPreferences['devin-cli'].model, 'fusion-dfbyok-selected');
});

test('an external http.proxy edit reaches the managed CLI environment after activation', async t => {
  const f = fixture(t, { http: { proxy: 'http://127.0.0.1:7897', noProxy: ['gf.com.cn'] } });
  await f.activate(f.context);
  const managed = () => String(f.globals.agentEnv['devin-cli'].NO_PROXY || '').split(',');
  assert.ok(managed().includes('gf.com.cn'), 'the accepted policy drives the CLI bypass');
  assert.equal(f.globals.agentEnv['devin-cli'].no_proxy, f.globals.agentEnv['devin-cli'].NO_PROXY);
  assert.equal(f.globals.agentEnv['devin-cli'].KEEP, 'user-value', 'the user env keys survive the managed write');
  // The user edits http.noProxy: the new list replaces the old one instead of
  // accumulating it, and both spellings follow.
  f.setHttp({ noProxy: ['internal.example'] });
  await f.firePreference('http.proxy');
  await f.settle();
  assert.ok(managed().includes('internal.example'));
  assert.equal(managed().includes('gf.com.cn'), false, 'the dropped domain is gone from the managed env');
  assert.ok(managed().includes('localhost'), 'loopback stays exempt');
});

const oldRuntimeHealth = idle => ({ service: 'devin-fusion-byok', version: '0.1.0', sourceId: 'old', rootId: 'root',
  instanceId: 'old-1', managementProtocol: 1, activeRequests: idle ? 0 : 4, draining: false,
  // A compatible old instance may release activation early only when both
  // bootstrap capabilities are already proven; either blind spot keeps it in
  // the drain path until the replacement lands.
  proxyProtocol: 1, proxyReady: true, upstreamProtocol: 2, upstreamReady: true });
const newRuntimeHealth = { service: 'devin-fusion-byok', version: '0.2.0', sourceId: 'expected', rootId: 'root',
  instanceId: 'new-1', managementProtocol: 1, activeRequests: 0, draining: false,
  proxyProtocol: 1, proxyReady: true, upstreamProtocol: 2, upstreamReady: true };
test('a busy older runtime lets activation finish and upgrades in the background once it idles', async t => {
  const f = fixture(t);
  fs.writeFileSync(controlFile(f.root), JSON.stringify({ ...oldRuntimeHealth(true), token: 'b'.repeat(64) }), { mode: 0o600 });
  let busy = true, shutdowns = 0, gone = false;
  f.setFetch(async url => {
    if (url.endsWith('/_runtime/shutdown')) { shutdowns++; return new Response('{"stopping":true}'); }
    if (busy) return new Response(JSON.stringify(oldRuntimeHealth(false)));
    if (shutdowns === 0) return new Response(JSON.stringify(oldRuntimeHealth(true)));
    if (!gone) { gone = true; throw new Error('Connection refused'); }
    return new Response(JSON.stringify(newRuntimeHealth));
  });
  await f.activate(f.context);
  assert.equal(f.counts().authInstalled, 1, 'activation finishes the hook while the old runtime is busy');
  assert.equal(f.logs.filter(line => line.includes('runtime-update-pending')).length, 1);
  assert.ok(f.logs.some(line => line.includes('runtime-update-pending') && line.includes('0.1.0')));
  assert.equal(f.spawns.length, 0);
  assert.equal(shutdowns, 0);
  busy = false;
  await f.settle(80);
  assert.equal(shutdowns, 1);
  assert.equal(f.spawns.length, 1);
  assert.ok(!f.logs.some(line => line.includes('runtime-upgrade-error')));
});
test('unloading while the old runtime stays busy aborts the background upgrade', async t => {
  const f = fixture(t);
  let shutdowns = 0;
  f.setFetch(async url => {
    if (url.endsWith('/_runtime/shutdown')) { shutdowns++; return new Response('{"stopping":true}'); }
    return new Response(JSON.stringify(oldRuntimeHealth(false)));
  });
  await f.activate(f.context);
  assert.equal(f.counts().authInstalled, 1);
  await f.deactivate();
  await f.settle(30);
  assert.equal(f.counts().authDisposed, 1);
  assert.equal(f.spawns.length, 0);
  assert.equal(shutdowns, 0);
  assert.ok(!f.logs.some(line => line.includes('runtime-upgrade-error')));
});
test('a runtime owned by another storage root fails activation before any hook installs', async t => {
  const f = fixture(t);
  f.setFetch(async () => new Response(JSON.stringify({ ...oldRuntimeHealth(true), rootId: 'other-root' })));
  await f.activate(f.context);
  assert.equal(f.counts().authInstalled, 0);
  assert.equal(f.spawns.length, 0);
  assert.ok(f.logs.some(line => line.includes('different_storage')));
});
test('a cold-start failure still gates activation and installs no hook', async t => {
  const f = fixture(t);
  f.setFetch(async () => { throw new Error('Connection refused'); });
  await f.activate(f.context);
  assert.equal(f.counts().authInstalled, 0);
  assert.equal(f.spawns.length, 1);
  assert.ok(f.logs.some(line => line.includes('startup_failed')));
});
test('another window re-enabling after a shared disable reinstalls the hook exactly once', async t => {
  const f = fixture(t);
  await f.activate(f.context);
  assert.equal(f.counts().authInstalled, 1);
  const current = JSON.parse(fs.readFileSync(f.configFile));
  fs.writeFileSync(f.configFile, JSON.stringify({ ...current, enabled: false }));
  f.watchers[0]();
  await f.settle();
  assert.equal(f.counts().authDisposed, 1);
  fs.writeFileSync(f.configFile, JSON.stringify({ ...current, enabled: true }));
  f.watchers[0](); f.watchers[0](); f.watchers[0]();
  await f.settle(40);
  assert.equal(f.counts().authInstalled, 2);
  f.watchers[0]();
  await f.settle();
  assert.equal(f.counts().authInstalled, 2);
  assert.equal(f.spawns.length, 0);
});
test('a config notification after unload never resurrects the hook', async t => {
  const f = fixture(t);
  await f.activate(f.context);
  await f.deactivate();
  f.watchers[0]();
  await f.settle();
  assert.equal(f.counts().authInstalled, 1);
  assert.equal(f.counts().authDisposed, 1);
});
test('native model observations from auth-status reach the panel and hide persists to shared config', async t => {
  const f = fixture(t);
  await f.activate(f.context);
  f.authOptions()[0].onNativeModels([{ uid: 'swe-2-max', label: 'Official SWE', disabled: false },
    { uid: 'claude-x', label: 'Claude X', disabled: true }]);
  assert.deepEqual(JSON.parse(JSON.stringify(f.managerOptions().nativeModels())), [
    { uid: 'swe-2-max', label: 'Official SWE', disabled: false, isModelRouter: false, harnessUids: [] },
    { uid: 'claude-x', label: 'Claude X', disabled: true, isModelRouter: false, harnessUids: [] }]);
  const manager = realRequire('./panel/manager.cjs').createManager(f.managerOptions());
  const state = await manager.dispatch('setNativeModelHidden', { uid: 'swe-2-max', hidden: true });
  assert.deepEqual(JSON.parse(fs.readFileSync(f.configFile)).hiddenNativeModelUids, ['swe-2-max']);
  const sweMember = state.nativeFamilies.flatMap(family => family.members).find(member => member.uid === 'swe-2-max');
  assert.equal(sweMember.hidden, true);
});

test('backend sync hydrates the actual extension manager without prior host observations and replaces empty snapshots', async t => {
  const f = fixture(t);
  const record = { uid: 'swe-2-high', label: 'SWE-2 High', disabled: false, isModelRouter: false, harnessUids: ['swe-1p6'] };
  const official = { uid: 'fusion-lead-a-sidekick-swe-2-high', label: 'F', disabled: false, isModelRouter: true, harnessUids: ['fusion'],
    sidekickDimension: { order: 2, name: 'SWE-2 High' } };
  f.setNativeRead(async () => ({ status: 'ready', models: [record, official] }));
  await f.activate(f.context); await f.settle();
  const manager = realRequire('./panel/manager.cjs').createManager(f.managerOptions());
  const state = await manager.dispatch('ready');
  assert.equal(state.nativeCatalogStatus, 'ready');
  const sweRow = state.nativeFamilies.flatMap(family => family.members).find(m => m.uid === record.uid);
  assert.ok(sweRow);
  assert.equal(sweRow.eligible, true);
  f.setNativeRead(async () => ({ status: 'empty', models: [] }));
  const retained = await manager.dispatch('refreshNativeModels');
  assert.ok(retained.nativeFamilies.length > 0,
    'an empty observation is not authoritative: the last ready view is retained');
  assert.equal(retained.nativeFamilies.flatMap(family => family.members).some(m => m.uid === record.uid), true);
});

test('late backend sync cannot publish after unload', async t => {
  const f = fixture(t); let release;
  f.setNativeRead(() => new Promise(resolve => { release = resolve; }));
  await f.activate(f.context); await f.settle();
  await f.deactivate();
  release({ status: 'ready', models: [{ uid: 'late', label: 'Late', disabled: false, isModelRouter: false, harnessUids: [] }] });
  await f.settle();
  assert.equal(f.managerOptions().nativeModels().length, 0);
});
test('auto-continue exhaustion surfaces a Chinese warning without sensitive data', async t => {
  const f = fixture(t); await f.activate(f.context);
  const options = f.autoContinueOptions();
  assert.equal(typeof options?.onStopped, 'function', 'the extension wires a stop callback');
  options.onStopped({ reason: 'error-attempt-limit', attempts: 5 });
  await f.settle();
  const notice = f.notices.at(-1);
  assert.match(notice, /自动继续/);
  assert.match(notice, /手动继续/);
  assert.doesNotMatch(notice, /s-cap|apiKey|token|标题/i);
});
test('the stop callback returns the warning promise so rejections stay contained by the caller', async t => {
  const f = fixture(t);
  f.setWarningResult(Promise.reject(new Error('toast failed')));
  await f.activate(f.context);
  const options = f.autoContinueOptions();
  const result = options.onStopped({ reason: 'error-attempt-limit', attempts: 5 });
  assert.ok(result instanceof Promise, 'the callback returns the warning promise rather than swallowing it');
  await assert.rejects(result, /toast failed/);
  assert.match(f.notices.at(-1), /自动继续/);
});
test('activate() returns the detailed auto-continue status object', async t => {
  const f = fixture(t);
  const api = await f.activate(f.context);
  assert.deepEqual(api.autoContinue(), {
    installed: true, connections: 0, activeSessions: 0, pendingTimers: 0, autoContinueCount: 0 },
    'the public surface keeps the raw status object, not the panel enum');
  const remote = fixture(t, { remote: true });
  const remoteApi = await remote.activate(remote.context);
  assert.equal(remoteApi.autoContinue(), undefined, 'no native main means no auto-continue install');
});
test('a poorer backend sync never downgrades the richer auth-status observation', async t => {
  const uid = 'fusion-live-sidekick-swe-2-high';
  const rich = { uid, label: 'F', disabled: false, isModelRouter: true, harnessUids: ['fusion'],
    sidekickDimension: { order: 2, name: 'SWE-2 High', fastModeOrder: 0 },
    fusionMetadata: [{ key: 'Sidekick', order: 2, name: 'SWE-2 High', controlType: 3 }] };
  const poor = { uid, label: 'F', disabled: false, isModelRouter: true, harnessUids: ['fusion'] };
  const f = fixture(t);
  f.setNativeRead(async () => ({ status: 'ready', models: [poor] }));
  await f.activate(f.context);
  await f.settle();
  f.authOptions().at(-1).onNativeModels([rich]);
  await f.settle();
  // The extension runs in a separate realm, so its objects never share a
  // prototype with the test's: compare serialized values.
  const find = () => JSON.parse(JSON.stringify(f.managerOptions().nativeModels().find(entry => entry.uid === uid) || null));
  assert.deepEqual(find().sidekickDimension, rich.sidekickDimension, 'the auth-status observation carried the dimensions');
  // The backend observes the CLI side of the same catalog, whose copy can lack
  // the Fusion family metadata. Letting it win would make every native Sidekick
  // unresolvable, so the mirrored combinations disappear and are then reported
  // unemitted and deleted from the CLI cache.
  await f.managerOptions().refreshNativeModels();
  await f.settle();
  assert.deepEqual(find().sidekickDimension, rich.sidekickDimension, 'the sync kept the richer copy');
  assert.deepEqual(find().fusionMetadata, rich.fusionMetadata);
  assert.equal(find().disabled, false);
  // For a uid this host observed itself the host copy is authoritative, so a
  // divergent backend scalar is masked; a genuine change still lands for uids
  // only the backend saw, so the merge never hides state.
  const backendOnly = { uid: 'backend-only-model', label: 'B', disabled: true, isModelRouter: false, harnessUids: ['h'] };
  f.setNativeRead(async () => ({ status: 'ready', models: [{ ...poor, disabled: true }, backendOnly] }));
  await f.managerOptions().refreshNativeModels();
  await f.settle();
  assert.equal(find().disabled, false, 'a stale backend scalar cannot downgrade the host-observed uid');
  assert.deepEqual(find().sidekickDimension, rich.sidekickDimension, 'and the dimensions survive it');
  assert.equal(JSON.parse(JSON.stringify(f.managerOptions().nativeModels().find(entry => entry.uid === backendOnly.uid))).disabled, true,
    'backend-only uids still adopt backend scalar changes');
});
// The push runs on a real timer, so settling by microtask/setImmediate rounds is
// not enough to observe it: wait for the effect with a deadline instead of
// assuming a tick count.
const waitFor = async (check, ms = 1000) => {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (check()) return true;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  return check();
};

test('the host pushes its richer observations to the backend once they grow', async t => {
  const f = fixture(t);
  // The push must actually land: under the revision gate a failed push
  // legitimately retries on every refresh.
  f.setPushResult({ pushed: 1, count: 1 });
  f.setNativeRead(async () => ({ status: 'ready', models: [{ uid: 'swe-2-high', label: 'P', disabled: false, isModelRouter: false, harnessUids: ['swe-1p6'] }] }));
  await f.activate(f.context);
  assert.ok(await waitFor(() => f.pushes().length >= 1), 'activation already offers what it has');
  const first = f.pushes().length;
  // The payload crosses the sandbox realm, so compare serialized values.
  const offered = JSON.parse(JSON.stringify(f.pushes().at(-1).models));
  assert.deepEqual(offered.map(entry => entry.uid), ['swe-2-high']);
  assert.equal(f.pushes().at(-1).root, f.root);

  // A richer auth-status observation must be offered again, and it is the union that
  // travels: the backend only sees the CLI side of the catalog, so whatever the
  // native extension revealed has to come through here.
  f.authOptions().at(-1).onNativeModels([{ uid: 'swe-2-high', label: 'P', disabled: false, isModelRouter: false, harnessUids: ['swe-1p6'],
    sidekickDimension: { order: 2, name: 'SWE-2 High', fastModeOrder: 0 } }]);
  assert.ok(await waitFor(() => f.pushes().length > first), 'a richer observation is offered too');
  const latest = JSON.parse(JSON.stringify(f.pushes().at(-1).models)).find(entry => entry.uid === 'swe-2-high');
  assert.deepEqual(latest.sidekickDimension, { order: 2, name: 'SWE-2 High', fastModeOrder: 0 });

  // A steady state stops sending: the same key must not keep pushing forever.
  const settled = f.pushes().length;
  // Drive refreshes with the same observation set: without the "unchanged view
  // is not re-sent" gate each one schedules another push, so the window has to
  // outlast the 5s throttle for the assertion to mean anything.
  for (let i = 0; i < 3; i++) await f.managerOptions().refreshNativeModels();
  await new Promise(resolve => setTimeout(resolve, 5500));
  assert.equal(f.pushes().length, settled, 'an unchanged view is not re-sent');
});

test('a failing push is logged and never disturbs the activation flow', async t => {
  const f = fixture(t);
  f.setPushResult({ pushed: 0, reason: 'unavailable' });
  f.setNativeRead(async () => ({ status: 'ready', models: [{ uid: 'swe-2-high', label: 'P', disabled: false, isModelRouter: false, harnessUids: ['swe-1p6'] }] }));
  await f.activate(f.context);
  assert.ok(await waitFor(() => f.logs.some(line => line.includes('native-push-skip'))), 'the skip is reported');
  assert.equal(f.counts().authInstalled, 1);
  assert.ok(f.logs.every(line => !line.includes('"event":"error"')));
});

test('a failed push does not consume the revision and the next refresh retries it', async t => {
  const f = fixture(t);
  const rich = [{ uid: 'swe-2-high', label: 'P', disabled: false, isModelRouter: false, harnessUids: ['swe-1p6'] }];
  f.setNativeRead(async () => ({ status: 'ready', models: rich }));
  f.setPushResult({ pushed: 0, reason: 'unavailable' });
  await f.activate(f.context);
  assert.ok(await waitFor(() => f.pushes().length >= 1), 'the first refresh pushes');
  assert.equal(f.pushes().at(-1).revision, 1, 'the push carries the local revision');
  assert.ok(await waitFor(() => f.logs.some(line => line.includes('native-push-skip'))), 'the failure is reported');
  const failed = f.pushes().length;
  // The failure claimed nothing: the same unchanged view is retried once the
  // throttle window has passed.
  f.setPushResult({ pushed: 2, count: 1, revision: 99 });
  await f.managerOptions().refreshNativeModels();
  assert.ok(await waitFor(() => f.pushes().length > failed, 7000), 'an unchanged view retries a failed push');
  assert.equal(f.pushes().at(-1).revision, 1, 'the retry sends the same revision');
  assert.ok(f.logs.some(line => line.includes('native-push-revision-mismatch')),
    'a mismatched echo is logged as a diagnostic only');
  await f.managerOptions().refreshNativeModels();
  await new Promise(resolve => setTimeout(resolve, 250));
  assert.equal(f.pushes().length, failed + 1, 'a success settles the revision despite the echo mismatch');
});

test('catalog changes raise the revision and re-push while allowlist echoes stay off the upload path', async t => {
  const f = fixture(t);
  const rich = [{ uid: 'swe-2-high', label: 'P', disabled: false, isModelRouter: false, harnessUids: ['swe-1p6'] }];
  let allowed, allowedMode;
  f.setNativeRead(async () => ({ status: 'ready', models: rich, allowedUids: allowed, allowedMode }));
  f.setPushResult({ pushed: 1, count: 1 });
  await f.activate(f.context);
  assert.ok(await waitFor(() => f.pushes().length >= 1));
  await f.managerOptions().refreshNativeModels();
  await new Promise(resolve => setTimeout(resolve, 250));
  assert.equal(f.pushes().length, 1, 'an unchanged view after a success is not re-sent');
  // The backend echo still reaches the local UI/cache view, but the model
  // upload path neither carries it nor spends a model revision on it.
  allowed = ['swe-2-high']; allowedMode = 'restricted';
  await f.managerOptions().refreshNativeModels();
  await new Promise(resolve => setTimeout(resolve, 250));
  assert.equal(f.pushes().length, 1, 'an allowlist echo is not a model upload revision');
  assert.equal(Object.hasOwn(f.pushes().at(-1), 'allowedUids'), false);
  assert.equal(Object.hasOwn(f.pushes().at(-1), 'allowedMode'), false);
  // A changed catalog still bumps the revision and re-pushes.
  f.setNativeRead(async () => ({ status: 'ready', allowedUids: allowed, allowedMode,
    models: [...rich, { uid: 'swe-2-max', label: 'M', disabled: false, isModelRouter: false, harnessUids: ['swe-1p6'] }] }));
  await f.managerOptions().refreshNativeModels();
  assert.ok(await waitFor(() => f.pushes().length >= 2, 7000), 'a catalog change re-pushes');
  assert.equal(f.pushes().at(-1).revision, 2);
  assert.equal(f.pushes().at(-1).models.length, 2);
});

// The gate used to key off the local auth-status observations while sending the
// merged view. A first refresh that answered with nothing claimed the key, so
// the immediately following meaningful refresh looked "unchanged" and the push
// never happened — masked only by whichever timing happened to work.
test('an empty first refresh does not suppress the next push', async t => {
  const f = fixture(t);
  let calls = 0;
  const rich = [{ uid: 'swe-2-high', label: 'SWE-2 High', disabled: false, isModelRouter: false, harnessUids: ['swe-1p6'],
    sidekickDimension: { order: 2, name: 'SWE-2 High', fastModeOrder: 0 } }];
  f.setPushResult({ pushed: 1, count: 1, improved: true });
  f.setNativeRead(async () => { calls++; return calls === 1 ? { status: 'loading', models: [] } : { status: 'ready', models: rich }; });
  await f.activate(f.context);
  await new Promise(resolve => setTimeout(resolve, 250));
  assert.deepEqual(f.pushes(), [], 'an empty first refresh offers nothing and claims no key');
  // Drive the second read deterministically instead of waiting for the 3s sync
  // timer, so the assertion is about the gate rather than about timing.
  await f.managerOptions().refreshNativeModels();
  assert.ok(await waitFor(() => f.pushes().length >= 1), 'the next meaningful refresh still pushes');
  const offered = JSON.parse(JSON.stringify(f.pushes().at(-1).models));
  assert.deepEqual(offered.map(entry => entry.uid), ['swe-2-high']);
  assert.ok(f.logs.some(line => line.includes('"event":"native-push"')), 'and it is reported');
});

test('our own uids are never part of a push payload', async t => {
  const f = fixture(t);
  f.setNativeRead(async () => ({ status: 'ready', models: [{ uid: 'swe-2-high', label: 'P', disabled: false, isModelRouter: false, harnessUids: ['h'] }] }));
  await f.activate(f.context);
  assert.ok(await waitFor(() => f.pushes().length >= 1));
  // The backend's reader rejects a catalog containing our uids, so offering them
  // would break every subsequent refresh of this host.
  f.authOptions().at(-1).onNativeModels([{ uid: 'dfbyok-own', label: 'own', disabled: false, isModelRouter: false, harnessUids: ['fusion'] }]);
  await f.managerOptions().refreshNativeModels();
  await new Promise(resolve => setTimeout(resolve, 250));
  for (const push of f.pushes()) {
    assert.ok(push.models.every(entry => !/^(?:fusion-)?dfbyok-/.test(entry.uid)), 'no own uid is ever offered');
  }
});

test('a disabled plugin never pushes', async t => {
  const f = fixture(t, { config: { enabled: false } });
  await f.activate(f.context);
  await new Promise(resolve => setTimeout(resolve, 250));
  assert.deepEqual(f.pushes(), []);
});

test('activation wires the injection health snapshot into panel state', async t => {
  const f = fixture(t);
  await f.activate(f.context);
  const manager = realRequire('./panel/manager.cjs').createManager(f.managerOptions());
  const health = manager.state().health;
  assert.ok(health && Array.isArray(health.items), 'panel state carries the health snapshot');
  assert.equal(health.items.length, 5, 'backend, env, cache, acp and desktop catalog are always reported');
  assert.equal(health.items.map(item => item.id).join(','), 'backend,env,cache,acp,authStatus',
    'the sandboxed manager crosses realms, so compare the id list as a string');
});

test('an auth install failure is reported as a bad desktop catalog while the backend stays healthy', async t => {
  const f = fixture(t, { authInstallError: true });
  await f.activate(f.context);
  await f.settle();
  const manager = realRequire('./panel/manager.cjs').createManager(f.managerOptions());
  const health = manager.state().health;
  assert.equal(health.items.find(item => item.id === 'backend').state, 'ok');
  assert.equal(health.items.find(item => item.id === 'authStatus').state, 'bad');
  assert.equal(health.ok, false);
  assert.ok(f.logs.some(line => line.includes('auth-status-injection-unavailable')));
});

test('enable installs the auth hook with the event contract and no desktop refresh exists', async t => {
  const f = fixture(t);
  await f.activate(f.context);
  await f.settle();
  assert.equal(f.authOptions().length, 1, 'the auth-status hook is installed once');
  const options = f.authOptions()[0];
  for (const key of ['isEnabled', 'onNativeModels', 'getCatalog']) {
    assert.equal(typeof options[key], 'function', key + ' is wired');
  }
  assert.ok('authStoreDbPath' in options, 'enable propagates the resolved auth store path (null when the layout is unrecognised)');
  assert.equal(options.authStoreDbPath, path.join(path.dirname(f.root), 'state.vscdb'),
    'the replay reads the store that sits next to this host\'s own globalStorage, resolved from the session root');
  assert.equal(f.executed().filter(command => command === 'devin.refreshUserStatus').length, 0,
    '3.12.17 removed the desktop command — nothing may try to emit it');
  assert.equal(f.logs.filter(line => line.includes('publication')).length, 0,
    'the publication confirmation chain is gone with the command');
  // The health surface no longer carries a desktop catalog item at all.
  const manager = realRequire('./panel/manager.cjs').createManager(f.managerOptions());
  assert.equal(manager.state().health.items.some(item => item.id === 'catalog'), false,
    'no catalog item without an emitter to confirm it');
});

test('activation starts exactly one backend watchdog and teardown stops it', async t => {
  const f = fixture(t);
  await f.activate(f.context);
  await f.settle();
  assert.equal(f.watchdogs().length, 1, 'one watchdog per live generation');
  assert.equal(f.watchdogs()[0].started, 1, 'the watchdog is started once the backend gate passes');
  assert.equal(f.watchdogs()[0].stopped, 0);
  assert.equal(f.watchdogs()[0].options.root, f.root, 'the probe validates this session root identity');
  assert.equal(typeof f.watchdogs()[0].options.ensure, 'function', 'the restart path is injected from the activation layer');
  await f.deactivate();
  assert.equal(f.watchdogs()[0].stopped, 1, 'teardown stops the watchdog');
});

test('watchdog recovery repushes upstream before proxy through the serialised writers', async t => {
  const f = fixture(t, { watchRecovery: true });
  await f.activate(f.context);
  await f.settle();
  assert.equal(f.watchdogs().length, 1);
  f.recoveryOrder().length = 0;
  const controller = new AbortController();
  const health = await f.watchdogs()[0].options.ensure({ root: f.root, extensionPath: f.context.extensionPath,
    log: () => {}, port: 39842, signal: controller.signal });
  assert.ok(health && typeof health === 'object', 'a successful recovery returns the backend health');
  assert.deepEqual(f.recoveryOrder(), ['upstream', 'proxy'],
    'origin lands before the proxy gate so the backend never forwards before the confirmed upstream commit');
});

test('watchdog recovery forces both pushes even when nothing changed since activation', async t => {
  const f = fixture(t, { watchRecovery: true });
  await f.activate(f.context);
  await f.settle();
  f.recoveryOrder().length = 0;
  const controller = new AbortController();
  await f.watchdogs()[0].options.ensure({ root: f.root, extensionPath: f.context.extensionPath,
    log: () => {}, port: 39842, signal: controller.signal });
  assert.equal(f.recoveryOrder().filter(entry => entry === 'proxy').length, 1,
    'the replacement backend is proxy-cold: the push is forced past the unchanged-config dedupe');
  assert.equal(f.recoveryOrder().filter(entry => entry === 'upstream').length, 1,
    'the upstream commit is re-published after the dedupe key is invalidated');
});

test('watchdog recovery rejects when the upstream push fails and never reaches the proxy push', async t => {
  const f = fixture(t, { watchRecovery: true });
  await f.activate(f.context);
  await f.settle();
  f.recoveryOrder().length = 0;
  f.setUpstreamPushResult({ ok: false, reason: 'rejected' });
  const controller = new AbortController();
  await assert.rejects(
    f.watchdogs()[0].options.ensure({ root: f.root, extensionPath: f.context.extensionPath,
      log: () => {}, port: 39842, signal: controller.signal }),
    error => error?.code === 'upstream_unavailable');
  assert.deepEqual(f.recoveryOrder(), ['upstream'], 'no proxy push happens when the origin never landed');
});

test('watchdog recovery rejects when the proxy push fails after a landed origin', async t => {
  const f = fixture(t, { watchRecovery: true });
  await f.activate(f.context);
  await f.settle();
  f.recoveryOrder().length = 0;
  f.setProxyPushResult({ ok: false, reason: 'sync_error' });
  const controller = new AbortController();
  await assert.rejects(
    f.watchdogs()[0].options.ensure({ root: f.root, extensionPath: f.context.extensionPath,
      log: () => {}, port: 39842, signal: controller.signal }),
    error => error?.code === 'proxy_unavailable');
  assert.deepEqual(f.recoveryOrder(), ['upstream', 'proxy'], 'the proxy push was attempted before the rejection');
});

test('a remote window never starts a backend watchdog', async t => {
  const f = fixture(t, { remote: true });
  await f.activate(f.context);
  await f.settle();
  assert.equal(f.watchdogs().length, 0, 'remote windows share the backend but do not own it');
  await f.deactivate();
});

test('the auth replay waits for the catalog to turn authoritative', async t => {
  const f = fixture(t);
  f.captureLongTimers();
  const record = { uid: 'swe-2-high', label: 'P', disabled: false, isModelRouter: false, harnessUids: [] };
  let result = { status: 'empty', models: [] };
  f.setNativeRead(async () => result);
  await f.activate(f.context);
  await f.settle();
  assert.equal(f.authRefreshes(), 0, 'an empty observation is observable, not authoritative — no replay');
  assert.equal(f.longTimers().some(timer => timer.ms === 15000 && !timer.cancelled && !timer.fired), true,
    'the replay budget timer is armed while authority is pending');
  result = { status: 'unsupported', models: [] };
  await f.managerOptions().refreshNativeModels();
  await f.settle();
  assert.equal(f.authRefreshes(), 0, 'unsupported is not proof of completeness either');
  result = { status: 'ready', models: [] };
  await f.managerOptions().refreshNativeModels();
  await f.settle();
  assert.equal(f.authRefreshes(), 0, 'a ready-but-empty catalog is still not authoritative');
  result = { status: 'ready', models: [record] };
  await f.managerOptions().refreshNativeModels();
  await f.settle();
  assert.equal(f.authRefreshes(), 1, 'the replay fires exactly once after authority arrives');
  assert.equal(f.longTimers().some(timer => timer.ms === 15000 && timer.cancelled), true,
    'the replay cancels its timeout once authority wins the race');
});

test('an unavailable first sync does not replay; authority arriving later fires exactly once', async t => {
  const f = fixture(t);
  f.captureLongTimers();
  let result = { status: 'unavailable', models: [] };
  f.setNativeRead(async () => result);
  await f.activate(f.context);
  await f.settle();
  assert.equal(f.counts().authInstalled, 1, 'activation itself completed');
  assert.equal(f.authRefreshes(), 0, 'an unavailable first sync is not authoritative — no replay');
  result = { status: 'ready', models: [{ uid: 'swe-2-high', label: 'P', disabled: false, isModelRouter: false, harnessUids: [] }] };
  await f.managerOptions().refreshNativeModels();
  await f.settle();
  assert.equal(f.authRefreshes(), 1, 'the replay fires once authority arrives');
  await f.managerOptions().refreshNativeModels();
  await f.settle();
  assert.equal(f.authRefreshes(), 1, 'the replay fires exactly once per activation');
});

test('a no-capture replay verdict is logged with its store detail instead of staying silent', async t => {
  const f = fixture(t);
  f.captureLongTimers();
  f.setAuthRefreshResult({ ok: false, reason: 'no-capture', store: 'locked' });
  f.setNativeRead(async () => ({ status: 'ready', models: [{ uid: 'swe-2-high', label: 'P', disabled: false, isModelRouter: false, harnessUids: [] }] }));
  await f.activate(f.context);
  await f.settle();
  assert.equal(f.authRefreshes(), 1, 'the replay fired once authority arrived');
  const line = f.logs.find(entry => entry.includes('auth-status-refresh-skipped'));
  assert.ok(line, 'no-capture is no longer a silent branch');
  assert.ok(line.includes('no-capture'), 'the verdict reason is logged');
  assert.ok(line.includes('locked'), 'the store detail is logged with it');
});

test('the replay times out with catalog-not-ready and a late authority does not replay', async t => {
  const f = fixture(t);
  f.captureLongTimers();
  f.setNativeRead(async () => ({ status: 'unavailable', models: [] }));
  await f.activate(f.context);
  await f.settle();
  assert.equal(f.authRefreshes(), 0);
  f.fireLongTimers();
  await f.settle();
  assert.ok(f.logs.some(line => line.includes('auth-status-refresh-skipped') && line.includes('catalog-not-ready')),
    'the timeout is observable as a fixed-reason skip');
  f.setNativeRead(async () => ({ status: 'ready', models: [{ uid: 'swe-2-high', label: 'P', disabled: false, isModelRouter: false, harnessUids: [] }] }));
  await f.managerOptions().refreshNativeModels();
  await f.settle();
  assert.equal(f.authRefreshes(), 0, 'authority arriving after the timeout must not replay anymore');
});

test('disable before the catalog turns authoritative suppresses the auth replay', async t => {
  const f = fixture(t);
  f.captureLongTimers();
  let release;
  f.setNativeRead(() => new Promise(resolve => { release = resolve; }));
  await f.activate(f.context);
  await f.settle();
  await f.commands.get('devinFusionByok.disable')();
  release({ status: 'ready', models: [{ uid: 'swe-2-high', label: 'P', disabled: false, isModelRouter: false, harnessUids: [] }] });
  await f.settle();
  assert.equal(f.authRefreshes(), 0, 'a torn-down generation never replays after the late authority');
  assert.ok(!f.logs.some(line => line.includes('catalog-not-ready')),
    'a torn-down generation does not even log the timeout skip');
});

test('disable reports the settings restored and never touches a desktop restore', async t => {
  const f = fixture(t);
  await f.activate(f.context);
  await f.settle();
  await f.commands.get('devinFusionByok.disable')();
  assert.ok(!f.logs.some(line => line.includes('desktop-catalog-restore')),
    'no restore verdict exists without a refresh command to probe through');
  assert.deepEqual(f.notices.filter(text => text.startsWith('Fusion BYOK 已停用')),
    ['Fusion BYOK 已停用，连接设置已恢复。']);
});

test('the disable command serializes teardown across concurrent invocations', async t => {
  const f = fixture(t);
  await f.activate(f.context);
  await f.settle();
  const disable = f.commands.get('devinFusionByok.disable');
  await Promise.all([disable(), disable()]);
  assert.equal(f.notices.filter(text => text.startsWith('Fusion BYOK 已停用')).length, 1,
    'concurrent disable invocations share one teardown');
  assert.ok(f.authDisposed() >= 1, 'the hook is removed by the teardown');
});

test('a normal unload disposes the hook without firing a refresh', async t => {
  const f = fixture(t);
  await f.activate(f.context);
  await f.settle();
  const refreshes = f.executed().length;
  await f.deactivate();
  assert.equal(f.executed().length, refreshes, 'deactivate issues no refresh commands');
  assert.ok(f.authDisposed() >= 1);
});

test('external enabled=false through the watcher shares the same serialized disable path', async t => {
  const f = fixture(t);
  await f.activate(f.context);
  await f.settle();
  const config = JSON.parse(fs.readFileSync(f.configFile, 'utf8'));
  config.enabled = false;
  fs.writeFileSync(f.configFile, JSON.stringify(config));
  await f.watchers[0]();
  await f.settle();
  assert.deepEqual(f.notices.filter(text => text.startsWith('Fusion BYOK 已停用')),
    ['Fusion BYOK 已停用，连接设置已恢复。'],
    'the watcher path runs the same disable-and-report flow as the command');
});

test('ensureEnabled waits out an in-flight disable before reinstalling', async t => {
  const f = fixture(t);
  await f.activate(f.context);
  await f.settle();
  assert.equal(f.authOptions().length, 1);
  // Gate the owned-settings restore inside teardown so the disable is provably
  // still running when the external enable path fires through the real watcher.
  const gate = f.gateSettingsUpdate('agentEnv'); t.after(() => gate.release());
  const pending = f.commands.get('devinFusionByok.disable')();
  await gate.started;
  f.managerOptions().write({ ...JSON.parse(fs.readFileSync(f.configFile)), enabled: true });
  // The watcher path awaits ensureEnabled internally; awaiting it here would
  // deadlock against the gated restore, so it is fired and let to queue.
  const enabling = f.managerOptions().afterChange('setEnabled');
  await f.settle(5);
  assert.equal(f.authOptions().length, 1, 'the pending enable cannot install while the disable owns teardown');
  gate.release();
  await pending;
  await enabling;
  await f.settle();
  assert.equal(f.authOptions().length, 2, 'the new generation installs exactly one fresh hook');
  assert.equal(f.authDisposed(), 1, 'the old generation handle is disposed, the new one alive');
});

test('a re-enable replaces the previous generation hook exactly once', async t => {
  const f = fixture(t);
  await f.activate(f.context);
  await f.settle();
  await f.commands.get('devinFusionByok.disable')();
  f.managerOptions().write({ ...JSON.parse(fs.readFileSync(f.configFile)), enabled: true });
  await f.managerOptions().afterChange('setEnabled');
  await f.settle();
  assert.equal(f.authOptions().length, 2, 'the new generation installs exactly one fresh hook');
  assert.equal(f.authDisposed(), 1, 'the old generation handle is disposed, the new one alive');
});
test('disable waits for an in-flight managed settings write before restoring', async t => {
  const f = fixture(t);
  await f.activate(f.context); await f.settle();
  await f.commands.get('devinFusionByok.disable')();
  const gate = f.gateSettingsUpdate('agentEnv'); t.after(() => gate.release());
  f.managerOptions().write({ ...JSON.parse(fs.readFileSync(f.configFile)), enabled: true });
  const enabling = f.managerOptions().afterChange('setEnabled').catch(() => {});
  await gate.started;
  const disabling = f.commands.get('devinFusionByok.disable')();
  const early = await Promise.race([
    disabling.then(() => 'done'),
    f.settle(10).then(() => 'pending'),
  ]);
  assert.equal(early, 'pending', 'disable must wait for the in-flight managed write');
  gate.release();
  await Promise.allSettled([enabling, disabling]);
  await f.settle();
  assert.ok(!Object.hasOwn(f.globals.agentEnv['devin-cli'], 'WINDSURF_API_SERVER_URL'));
  assert.equal(f.globals.agentEnv['devin-cli'].KEEP, 'user-value');
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.root, RECEIPT))).changes.length, 0);
});
test('disable waits through the globalState leg of a managed settings write', async t => {
  const f = fixture(t);
  await f.activate(f.context); await f.settle();
  await f.commands.get('devinFusionByok.disable')();
  const gate = f.gateGlobalStateUpdate('savedEnv');
  f.managerOptions().write({ ...JSON.parse(fs.readFileSync(f.configFile)), enabled: true });
  const enabling = f.managerOptions().afterChange('setEnabled').catch(() => {});
  await gate.started;
  const disabling = f.commands.get('devinFusionByok.disable')();
  const early = await Promise.race([
    disabling.then(() => 'done'),
    f.settle(10).then(() => 'pending'),
  ]);
  assert.equal(early, 'pending', 'disable must wait for the in-flight managed write');
  gate.release();
  await Promise.allSettled([enabling, disabling]);
  await f.settle();
  assert.ok(!Object.hasOwn(f.globals.agentEnv['devin-cli'], 'WINDSURF_API_SERVER_URL'));
  assert.equal(f.globals.agentEnv['devin-cli'].KEEP, 'user-value');
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.root, RECEIPT))).changes.length, 0);
});
test('disable waits for an in-flight panel fusion choice and restore still wins', { timeout: 5000 }, async t => {
  const f = fixture(t);
  await f.activate(f.context); await f.settle();
  const gate = f.gateSettingsUpdate('agentPreferences'); t.after(() => gate.release());
  const choosing = f.managerOptions().selectFusion('fusion-dfbyok-selected').catch(() => {});
  await gate.started;
  const disabling = f.commands.get('devinFusionByok.disable')();
  const early = await Promise.race([
    disabling.then(() => 'done'),
    f.settle(10).then(() => 'pending'),
  ]);
  assert.equal(early, 'pending', 'disable must wait for the in-flight preference write');
  gate.release();
  await Promise.allSettled([choosing, disabling]);
  await f.settle();
  assert.equal(f.globals.agentPreferences['devin-cli'].model, 'native-max');
  assert.equal(f.globals.agentPreferences['devin-cli'].effort, 'high');
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.root, RECEIPT))).changes.length, 0);
  assert.equal(JSON.parse(fs.readFileSync(f.configFile)).enabled, false);
  assert.equal(f.counts().authDisposed, 1);
  const receiptBefore = fs.readFileSync(path.join(f.root, RECEIPT), 'utf8');
  await assert.rejects(f.managerOptions().selectFusion('fusion-dfbyok-selected'),
    error => error?.code === 'cancelled');
  assert.equal(fs.readFileSync(path.join(f.root, RECEIPT), 'utf8'), receiptBefore,
    'a write attempted after close is cancelled, not applied');
});
test('disable waits for the enable-time preference write from the remembered combination', { timeout: 5000 }, async t => {
  const f = fixture(t, { config: { lastFusionSelection: 'fusion-dfbyok-selected' },
    globals: { agentPreferences: { 'devin-cli': { effort: 'high' } } } });
  const gate = f.gateSettingsUpdate('agentPreferences'); t.after(() => gate.release());
  const activating = f.activate(f.context).catch(() => {});
  await gate.started;
  const disabling = f.commands.get('devinFusionByok.disable')();
  const early = await Promise.race([
    disabling.then(() => 'done'),
    f.settle(10).then(() => 'pending'),
  ]);
  assert.equal(early, 'pending');
  gate.release();
  await Promise.allSettled([activating, disabling]);
  await f.settle();
  assert.equal(f.globals.agentPreferences['devin-cli'].model, undefined);
  assert.equal(f.globals.agentPreferences['devin-cli'].effort, 'high');
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.root, RECEIPT))).changes.length, 0);
  assert.equal(f.counts().authInstalled, 0, 'the superseded enable must not install a late hook');
});
test('disable waits for a preference reconciliation write in flight', { timeout: 5000 }, async t => {
  const f = fixture(t, { config: { lastFusionSelection: 'fusion-dfbyok-selected' } });
  await f.activate(f.context); await f.settle();
  delete f.globals.agentPreferences['devin-cli'].model;
  const gate = f.gateSettingsUpdate('agentPreferences'); t.after(() => gate.release());
  const firing = f.firePreference().catch(() => {});
  await gate.started;
  const disabling = f.commands.get('devinFusionByok.disable')();
  const early = await Promise.race([
    disabling.then(() => 'done'),
    f.settle(10).then(() => 'pending'),
  ]);
  assert.equal(early, 'pending');
  gate.release();
  await Promise.allSettled([firing, disabling]);
  await f.settle();
  assert.equal(f.globals.agentPreferences['devin-cli'].model, undefined);
  assert.equal(f.globals.agentPreferences['devin-cli'].effort, 'high');
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.root, RECEIPT))).changes.length, 0);
});
test('disable waits for a selection reconciliation write in flight', { timeout: 5000 }, async t => {
  const f = fixture(t);
  await f.activate(f.context); await f.settle();
  const stale = 'fusion-native-lead-sidekick-dfbyok-gone';
  f.setMatrixUids([stale]);
  f.globals.agentPreferences['devin-cli'].model = stale;
  const gate = f.gateSettingsUpdate('agentPreferences'); t.after(() => gate.release());
  const reconciling = f.managerOptions().afterChange('setRoleModel').catch(() => {});
  await gate.started;
  const disabling = f.commands.get('devinFusionByok.disable')();
  const early = await Promise.race([
    disabling.then(() => 'done'),
    f.settle(10).then(() => 'pending'),
  ]);
  assert.equal(early, 'pending');
  gate.release();
  await Promise.allSettled([reconciling, disabling]);
  await f.settle();
  assert.equal(f.globals.agentPreferences['devin-cli'].model, undefined,
    'the stale own selection must not survive restore');
});
test('a drain timeout keeps evidence, warns instead of claiming restore, and a later disable finishes', { timeout: 5000 }, async t => {
  const f = fixture(t, { managedSettingsTimeoutMs: 30 });
  await f.activate(f.context); await f.settle();
  await f.commands.get('devinFusionByok.disable')();
  const gate = f.gateSettingsUpdate('agentEnv'); t.after(() => gate.release());
  f.managerOptions().write({ ...JSON.parse(fs.readFileSync(f.configFile)), enabled: true });
  const enabling = f.managerOptions().afterChange('setEnabled').catch(() => {});
  await gate.started;
  const noticesBefore = f.notices.length;
  await f.commands.get('devinFusionByok.disable')();
  const notices = f.notices.slice(noticesBefore);
  assert.ok(notices.some(notice => notice.includes('恢复尚未确认')),
    'a timed-out drain must not claim the settings were restored');
  assert.ok(!notices.some(notice => notice.includes('已恢复')),
    'both success wordings are reserved for a completed drain');
  assert.ok(JSON.parse(fs.readFileSync(path.join(f.root, RECEIPT))).changes.length > 0,
    'the receipt stays as compensation evidence');
  assert.ok(f.state.has('savedEnv') && f.state.has('managedEnv'),
    'the saved originals stay for the same reason');
  gate.release();
  await Promise.allSettled([enabling]);
  await f.settle();
  await f.commands.get('devinFusionByok.disable')();
  await f.settle();
  assert.ok(!Object.hasOwn(f.globals.agentEnv['devin-cli'], 'WINDSURF_API_SERVER_URL'),
    'the retained receipt lets the next disable finish the cleanup');
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.root, RECEIPT))).changes.length, 0);
});
test('a host-disable drain timeout logs pending rather than restored', { timeout: 5000 }, async t => {
  const f = fixture(t, { managedSettingsTimeoutMs: 30, hostDisabled: true });
  await f.activate(f.context); await f.settle();
  await f.commands.get('devinFusionByok.disable')();
  const gate = f.gateSettingsUpdate('agentEnv'); t.after(() => gate.release());
  f.managerOptions().write({ ...JSON.parse(fs.readFileSync(f.configFile)), enabled: true });
  const enabling = f.managerOptions().afterChange('setEnabled').catch(() => {});
  await gate.started;
  await f.deactivate();
  assert.ok(f.logs.some(line => line.includes('host-disabled-settings-restore-pending')),
    'a timed-out host-disable restore must log pending');
  assert.ok(!f.logs.some(line => line.includes('host-disabled-settings-restored')),
    'the restored event is reserved for a completed drain');
  gate.release();
  await Promise.allSettled([enabling]);
});

test('deactivate waits for the running managed write and cancels the queued one', async t => {
  const f = fixture(t);
  await f.activate(f.context); await f.settle();
  // Hold the first environment write, then let a second configuration change
  // queue behind it: only the running one may land.
  const gate = f.gateSettingsUpdate('agentEnv'); t.after(() => gate.release());
  f.setHttp({ proxy: 'http://127.0.0.1:7901', noProxy: ['running.example'] });
  const running = f.firePreference('http.proxy');
  await gate.started;
  f.setHttp({ proxy: 'http://127.0.0.1:7902', noProxy: ['queued.example'] });
  const queued = f.firePreference('http.proxy');
  await f.settle();
  const deactivating = f.deactivate();
  gate.release();
  await Promise.allSettled([running, queued, deactivating]);
  const env = f.globals.agentEnv['devin-cli'];
  const managed = String(env.NO_PROXY || '').split(',');
  assert.ok(managed.includes('running.example'), 'the write that had started completed before teardown');
  assert.equal(managed.includes('queued.example'), false, 'the queued write never landed after deactivate');
  assert.ok(!f.logs.some(line => line.includes('managed-settings-drain-timeout')),
    'a completed drain reports no timeout');
});

test('a plain reload keeps the managed settings and only closes the write gate', async t => {
  const f = fixture(t);
  await f.activate(f.context); await f.settle();
  assert.ok(Object.hasOwn(f.globals.agentEnv['devin-cli'], 'WINDSURF_API_SERVER_URL'));
  await f.deactivate();
  assert.ok(Object.hasOwn(f.globals.agentEnv['devin-cli'], 'WINDSURF_API_SERVER_URL'),
    'a reload or quit keeps the shared managed settings');
  assert.ok(!f.logs.some(line => line.includes('host-disabled-settings')),
    'host-disable bookkeeping is reserved for an actual disable');
});

test('a local window never installs the process-global remote wrappers', async t => {
  const f = fixture(t);
  await f.activate(f.context);
  await f.settle();
  assert.equal(f.remoteCalls().start, 0, 'a local window has no remote authority to tunnel');
  assert.equal(f.remoteCalls().ensure, 0);
  assert.equal(f.remoteCalls().probe, 1, 'the local window still proves the host can be patched');
  assert.equal(f.counts().authInstalled, 1, 'the local path completes activation');
  assert.ok(!f.logs.some(line => line.includes('remote-support-unavailable')));
});

test('an initially-disabled local window still probes remote support without installing it', async t => {
  const f = fixture(t, { config: { enabled: false } });
  await f.activate(f.context);
  await f.settle();
  assert.equal(f.remoteCalls().start, 0, 'a local window never installs the process-global wrappers');
  assert.equal(f.remoteCalls().ensure, 0);
  assert.equal(f.remoteCalls().probe, 1, 'the read-only probe does not depend on the panel switch');
  assert.equal(f.counts().authInstalled, 0, 'the disabled plugin does not activate');
});

test('acp attachment reaches injection health and disappears after teardown without throwing', async t => {
  const f = fixture(t);
  await f.activate(f.context);
  await f.settle();
  const acpItem = () => f.managerOptions().health().items.find(item => item.id === 'acp');
  assert.equal(acpItem().state, 'unknown');
  assert.equal(acpItem().hint, '本宿主没有与 ACP 会话建立观测连接，因此无法判断当前会话的模型列表；这不代表模型不可用。若模型选择器里没有本插件的模型，重新打开模型选择器即可，通常不需要重载窗口。');
  assert.equal(Object.hasOwn(acpItem(), 'action'), false, 'an unattached observer never asks for a reload');
  f.setAcpObserverAttached(true);
  assert.equal(acpItem().hint, '本次启用后还没观测到会话建立：当前会话可能建立于插件启用之前，因此看不到本插件的模型。新建对话或重新打开模型选择器；仍看不到时重载窗口。');
  assert.equal(acpItem().action, 'reload', 'a live observer that has not seen a session is actionable');
  await f.deactivate();
  assert.equal(Object.hasOwn(acpItem(), 'action'), false, 'teardown clears the observer instead of leaving a stale attachment');
  assert.equal(acpItem().hint, '本宿主没有与 ACP 会话建立观测连接，因此无法判断当前会话的模型列表；这不代表模型不可用。若模型选择器里没有本插件的模型，重新打开模型选择器即可，通常不需要重载窗口。');
});

test('a re-enabled generation starts with a blank observer instead of inheriting prior observations', async t => {
  const f = fixture(t);
  await f.activate(f.context);
  await f.settle();
  const acpItem = () => f.managerOptions().health().items.find(item => item.id === 'acp');
  const first = f.acpObservers().at(-1);
  first.attached = true; first.responses = 3; first.last = { ownModels: 5, plainModels: 5, fusionModels: 0, uniqueModels: 20 };
  first.modelResponses = 3; first.lastModel = first.last;
  assert.equal(acpItem().state, 'ok', 'the first generation proves its observation');
  await f.commands.get('devinFusionByok.disable')();
  const config = JSON.parse(fs.readFileSync(f.configFile)); config.enabled = true;
  fs.writeFileSync(f.configFile, JSON.stringify(config));
  f.watchers[0]();
  await f.settle();
  const second = f.acpObservers().at(-1);
  assert.notEqual(second, first, 're-enable installs a fresh observer');
  assert.equal(second.responses, 0);
  assert.equal(second.last, null);
  assert.equal(acpItem().state, 'unknown', 'a blank observer is unverified, never a carried-over verdict');
  assert.equal(Object.hasOwn(acpItem(), 'action'), false, 'no reload is demanded on a fresh generation');
});

test('a remote window without the native extension activates through the reverse tunnel only', async t => {
  const f = fixture(t, { remote: true, workingTunnel: true });
  const api = await f.activate(f.context);
  await f.settle();
  assert.equal(f.globals.agentEnv['devin-cli'].WINDSURF_API_SERVER_URL, 'http://127.0.0.1:39842',
    'the agentEnv write still routes the remote CLI at the local backend');
  assert.equal(f.remoteCalls().start, 1, 'the install-time eager start is the only one — no redundant start in enable');
  assert.equal(f.remoteCalls().ensure, 1, 'the preflight probes the current window tunnel exactly once');
  assert.equal(api.status().state, 'ready');
  assert.deepEqual(api.status().tunnels, []);
  assert.equal(f.counts().authInstalled, 0, 'the remote path uses no local auth hook');
  assert.ok(f.logs.some(line => line.includes('activated-remote')));
  await f.deactivate();
  assert.equal(f.remoteCalls().stop, 1, 'teardown stops the tunnel support');
});

test('a remote window without a working tunnel never writes managed settings at all', async t => {
  const f = fixture(t, { remote: true, deadTunnel: true });
  await f.activate(f.context);
  await f.settle();
  assert.equal(Object.hasOwn(f.globals.agentEnv['devin-cli'], 'WINDSURF_API_SERVER_URL'), false,
    'no loopback redirect is written when no remote path can be established');
  assert.equal(f.globals.agentEnv['devin-cli'].KEEP, 'user-value');
  assert.deepEqual(f.updates, [], 'the failure happens before any managed write, not write-then-restore');
  assert.equal(f.counts().authInstalled, 0, 'no local auth hook is installed');
  assert.equal(f.spawns.length, 0, 'the backend is never started for an unsupported remote');
  assert.equal(f.remoteCalls().ensure, 0, 'no tunnel is even requested without capabilities');
  assert.ok(f.notices.some(text => text.includes('无法建立到本机连接服务的隧道')));
});

test('a devin-cloud window is refused before any write even when the native extension resolves locally', async t => {
  const f = fixture(t, { cloud: true });
  await f.activate(f.context);
  await f.settle();
  assert.deepEqual(f.updates, [], 'a cloud remote writes no managed settings');
  assert.equal(f.counts().authInstalled, 0, 'no local auth hook is installed');
  assert.equal(f.spawns.length, 0, 'the backend is never started');
  assert.equal(f.remoteCalls().start, 0, 'remote support is not started for a cloud window');
  assert.ok(f.notices.some(text => text.includes('无法建立到本机连接服务的隧道')),
    'the refusal surfaces as the fixed remote-support notice');
});

test('an initially-disabled remote window starts the tunnel only on enable', async t => {
  const f = fixture(t, { remote: true, config: { enabled: false }, workingTunnel: true });
  const api = await f.activate(f.context);
  await f.settle();
  assert.equal(f.remoteCalls().start, 0, 'disabled activation installs no process-global wrappers');
  assert.equal(f.remoteCalls().ensure, 0);
  const config = JSON.parse(fs.readFileSync(f.configFile)); config.enabled = true;
  fs.writeFileSync(f.configFile, JSON.stringify(config));
  f.watchers[0]();
  await f.settle();
  assert.equal(f.remoteCalls().start, 1, 'enable starts the support lazily');
  assert.equal(f.remoteCalls().ensure, 1);
  assert.equal(api.status().state, 'ready');
});

test('disable then re-enable restarts remote support on the same window', async t => {
  const f = fixture(t, { remote: true, workingTunnel: true });
  const api = await f.activate(f.context);
  await f.settle();
  assert.equal(api.status().state, 'ready');
  await f.commands.get('devinFusionByok.disable')();
  assert.equal(f.remoteCalls().stop, 1);
  const config = JSON.parse(fs.readFileSync(f.configFile)); config.enabled = true;
  fs.writeFileSync(f.configFile, JSON.stringify(config));
  f.watchers[0]();
  await f.settle();
  assert.equal(f.remoteCalls().start, 2, 'one eager start plus one lazy restart after teardown stopped the wrappers');
  assert.equal(f.remoteCalls().ensure, 2, 'each activation preflights the tunnel once');
  assert.equal(api.status().state, 'ready');
});

test('a failed tunnel preflight writes no managed settings and a later retry recovers', async t => {
  const f = fixture(t, { remote: true });
  const api = await f.activate(f.context);
  await f.settle();
  assert.equal(f.remoteCalls().ensure, 1, 'the preflight probe ran');
  assert.equal(f.counts().authInstalled, 0);
  assert.deepEqual(f.updates, [], 'a failed preflight never writes — there is nothing to restore');
  assert.equal(Object.hasOwn(f.globals.agentEnv['devin-cli'], 'WINDSURF_API_SERVER_URL'), false,
    'the loopback redirect is never written on a failed bootstrap');
  assert.equal(api.status(), undefined, 'no ready connection exists after the refusal');
  f.setRemoteEnsure(() => Promise.resolve());
  f.watchers[0]();
  await f.settle();
  assert.equal(f.remoteCalls().ensure, 2, 'a later enable trigger re-runs the idempotent handshake');
  assert.equal(api.status().state, 'ready', 'the recovered window converges');
  assert.equal(f.globals.agentEnv['devin-cli'].WINDSURF_API_SERVER_URL, 'http://127.0.0.1:39842');
  f.watchers[0]();
  await f.settle();
  assert.equal(f.remoteCalls().ensure, 2, 'a ready connection stays idempotent');
});

test('a remote window with null capabilities after install writes nothing and spawns nothing', async t => {
  const f = fixture(t, { remote: true, missingCapabilities: true, workingTunnel: true });
  await f.activate(f.context);
  await f.settle();
  assert.deepEqual(f.updates, [], 'no capability object means no managed writes at all');
  assert.equal(f.spawns.length, 0, 'the backend is never started');
  assert.equal(f.counts().authInstalled, 0);
  assert.equal(f.remoteCalls().ensure, 0, 'the exec probe is never attempted');
  assert.ok(f.notices.some(text => text.includes('无法建立到本机连接服务的隧道')),
    'the refusal surfaces as the fixed remote-support notice');
});

test('an sshForward wrapper without tunnel capability is never usable', async t => {
  const f = fixture(t, { remote: true, sshOnly: true, workingTunnel: true });
  await f.activate(f.context);
  await f.settle();
  assert.deepEqual(f.updates, [], 'a spawn-wrapper shape alone never opts into managed writes');
  assert.equal(f.remoteCalls().ensure, 0, 'the exec probe is not even attempted');
  assert.equal(f.spawns.length, 0, 'the backend is never started');
  assert.equal(f.counts().authInstalled, 0);
});

test('a disable during the deferred tunnel preflight cancels without writes', async t => {
  const f = fixture(t, { remote: true });
  let release;
  f.setRemoteEnsure(() => new Promise(resolve => { release = resolve; }));
  const activation = f.activate(f.context);
  await f.settle(30);
  assert.equal(f.remoteCalls().ensure, 1, 'the preflight is in flight');
  const disabling = f.commands.get('devinFusionByok.disable')();
  release();
  await Promise.allSettled([activation, disabling]);
  await f.settle();
  assert.deepEqual(f.updates.filter(key => key === 'devin.acp.agentEnv'), [],
    'the cancelled preflight never reaches the managed writes');
  assert.equal(Object.hasOwn(f.globals.agentEnv['devin-cli'], 'WINDSURF_API_SERVER_URL'), false,
    'a disable mid-handshake leaves the shared settings untouched');
});
test('a delayed upstream confirmation writes no environment and never reaches the proxy gate until released', async t => {
  const f = fixture(t);
  let release;
  f.setUpstreamResolver(() => new Promise(resolve => { release = () => resolve({ origin: null, source: 'auth-status' }); }));
  const activation = f.activate(f.context);
  await f.settle();
  assert.equal(Object.hasOwn(f.globals.agentEnv['devin-cli'], 'WINDSURF_API_SERVER_URL'), false,
    'the managed redirect is gated on upstream confirmation');
  assert.deepEqual(f.recoveryOrder(), [], 'neither bootstrap push commits while resolution is pending');
  release();
  await activation;
  await f.settle();
  assert.equal(f.globals.agentEnv['devin-cli'].WINDSURF_API_SERVER_URL, 'http://127.0.0.1:39842');
  assert.deepEqual(f.recoveryOrder().slice(0, 2), ['upstream', 'proxy'], 'origin is committed before the proxy gate');
});

test('a failed upstream push rejects before proxy, and a later configuration retry succeeds', async t => {
  const f = fixture(t);
  f.setUpstreamPushResult({ ok: false, reason: 'unavailable' });
  await f.activate(f.context);
  await f.settle();
  assert.equal(Object.hasOwn(f.globals.agentEnv['devin-cli'], 'WINDSURF_API_SERVER_URL'), false);
  assert.deepEqual(f.recoveryOrder(), ['upstream'], 'the proxy writer is never invoked after upstream failure');
  assert.equal(f.counts().authInstalled, 0);

  f.setUpstreamPushResult({ ok: true, custom: false });
  const config = JSON.parse(fs.readFileSync(f.configFile));
  fs.writeFileSync(f.configFile, JSON.stringify(config));
  f.watchers[0]();
  await f.settle(40);
  assert.equal(f.counts().authInstalled, 1, 'the next ordinary config reconciliation retries activation');
  assert.equal(f.globals.agentEnv['devin-cli'].WINDSURF_API_SERVER_URL, 'http://127.0.0.1:39842');
  assert.deepEqual(f.recoveryOrder().slice(0, 3), ['upstream', 'upstream', 'proxy']);
});

test('a proxy-capable but upstream-blind old runtime stays in the drain path', async t => {
  const f = fixture(t);
  const blind = idle => {
    const health = oldRuntimeHealth(idle);
    delete health.upstreamProtocol;
    delete health.upstreamReady;
    return health;
  };
  fs.writeFileSync(controlFile(f.root), JSON.stringify({ ...blind(true), token: 'b'.repeat(64) }), { mode: 0o600 });
  let busy = true, shutdowns = 0, gone = false, settled = false;
  f.setFetch(async url => {
    if (url.endsWith('/_runtime/shutdown')) { shutdowns++; return new Response('{"stopping":true}'); }
    if (busy) return new Response(JSON.stringify(blind(false)));
    if (shutdowns === 0) return new Response(JSON.stringify(blind(true)));
    if (!gone) { gone = true; throw new Error('Connection refused'); }
    return new Response(JSON.stringify(newRuntimeHealth));
  });
  const activation = f.activate(f.context).then(() => { settled = true; });
  await f.settle(30);
  assert.equal(settled, false, 'early adoption is impossible without upstream protocol readiness');
  assert.equal(f.counts().authInstalled, 0);
  assert.equal(shutdowns, 0, 'the busy old runtime is still draining rather than being replaced');
  busy = false;
  await activation;
  await f.settle(40);
  assert.equal(f.counts().authInstalled, 1, 'activation completes only after the replacement handshake');
  assert.equal(shutdowns, 1);
});

test('a remote window refuses a backend without confirmed upstream before tunnel preflight or managed writes', async t => {
  const f = fixture(t, { remote: true, workingTunnel: true });
  f.setFetch(async () => new Response(JSON.stringify({ ...identity, draining: false,
    proxyProtocol: 1, proxyReady: true, upstreamProtocol: 2, upstreamReady: false })));
  await f.activate(f.context);
  await f.settle();
  assert.deepEqual(f.updates, [], 'upstream blindness stops before every managed write');
  assert.equal(Object.hasOwn(f.globals.agentEnv['devin-cli'], 'WINDSURF_API_SERVER_URL'), false);
  assert.equal(f.remoteCalls().ensure, 0, 'the remote tunnel preflight is never attempted');
  assert.equal(f.counts().authInstalled, 0);
});

test('stdio tunnel loss invalidates readiness, a failed re-preflight writes nothing, and a later retry recovers', async t => {
  let tunnelWorks = true;
  const f = fixture(t, { remote: true });
  f.setRemoteEnsure(() => tunnelWorks ? Promise.resolve() : Promise.reject(new Error('remote_exec_unavailable')));
  const api = await f.activate(f.context);
  await f.settle();
  assert.equal(api.status().state, 'ready');
  assert.equal(f.remoteCalls().ensure, 1);
  const initialWrites = f.updates.length;

  tunnelWorks = false;
  f.remoteSupportOptions().onCurrentTunnelLost();
  await f.settle(40);
  assert.equal(api.status(), undefined, 'the ready sentinel disappears as soon as the live stdio tunnel is lost');
  assert.equal(f.remoteCalls().ensure, 2, 'the loss callback reruns preflight through activation');
  assert.equal(f.updates.length, initialWrites, 'the failed reactivation makes no additional managed writes');

  tunnelWorks = true;
  const config = JSON.parse(fs.readFileSync(f.configFile));
  fs.writeFileSync(f.configFile, JSON.stringify(config));
  f.watchers[0]();
  await f.settle(50);
  assert.equal(f.remoteCalls().ensure, 3, 'an ordinary configuration retry reruns the preflight');
  assert.equal(api.status().state, 'ready');
});

test('activation rejects an unmarked legacy store without changing it', async t => {
  const f = fixture(t, { legacyStorage: true, config: { updateProxy: 'http://legacy-proxy:9', lastFusionSelection: 'fusion-dfbyok-selected' } });
  const before = fs.readFileSync(f.configFile, 'utf8');
  assert.equal(await f.activate(f.context), undefined);
  assert.deepEqual(fs.readdirSync(f.root), ['config.json']);
  assert.equal(fs.readFileSync(f.configFile, 'utf8'), before);
  assert.equal(f.commands.size, 0);
  assert.deepEqual(f.updates, []);
  assert.match(f.notices.join('\n'), /仅支持干净安装/);
});
