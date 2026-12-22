'use strict';
const path = require('node:path');
const { live, superseded } = require('./liveness.cjs');
const { installAcpObserver } = require('../runtime/host/acp-observer.cjs');
const { installAuthStatusInjection } = require('../runtime/host/auth-status.cjs');
const { pushUpstream } = require('../runtime/host/upstream.cjs');
const { pushProxy } = require('../runtime/host/proxy.cjs');
const { readProxySettings } = require('./proxy-settings.cjs');
const { resolveEffectiveOriginWhenAvailable } = require('./effective-origin.cjs');
const { ensureBackend } = require('./backend-handshake.cjs');
const { safeError, RuntimeError } = require('./errors.cjs');
const { translator } = require('../i18n/index.cjs');
const { describeError, createRemoteSupport, probeRemoteSupport, isCloudRemote } = require('./remote-support.cjs');
const { authStorePath } = require('../runtime/host/auth-store.cjs');
const { createBackendWatchdog } = require('../runtime/host/backend-watchdog.cjs');
const { UPSTREAM_PROTOCOL } = require('../runtime/upstream-origin.cjs');
const { updateConfig } = require('../config/store.cjs');
const { isHostDisabled } = require('../lifecycle/host-disabled.cjs');
const { teardown } = require('./teardown.cjs');

const { checkNativeContract } = require('./native-contract.cjs');

// The backend's forward target follows the upstream origin confirmed in the
// native auth-status store. Only the URL crosses; credentials never do. This is
// the single writer — auth-status must not push the same value through its own
// path. The store can still be unwritten when activation starts, so triggers
// are generation-guarded and successful pushes are deduplicated: a repeat
// trigger that resolves to the same (origin, source) sends no POST.
// A commit belongs to the trigger that produced it: the generation is checked
// again after the resolution window and once more when the turn to publish
// arrives, and commits are serialised so an older trigger's POST can never land
// after a newer one. The signal aborts an in-flight POST on supersede/disable.
function serializePush(state, task) {
  const previous = state?.upstreamPushChain || Promise.resolve();
  const run = previous.then(task, task);
  if (state) state.upstreamPushChain = run.then(() => {}, () => {});
  return run;
}

async function pushConfiguredUpstream({ root, log, state, signal, delays, shouldContinue = () => true, isLive = () => true }) {
  // A liveness check that can no longer be answered (storage gone, config
  // unreadable) is indistinguishable from a dead activation — never publish.
  const cancelled = () => {
    try { return Boolean(signal?.aborted) || !shouldContinue(); }
    catch { return true; }
  };
  // A cancelled trigger is observable exactly once — without it "no new push"
  // cannot be told apart from a dedupe hit, which deliberately stays silent.
  let skipLogged = false;
  const skipped = () => {
    if (skipLogged) return;
    skipLogged = true;
    let reason = 'superseded';
    try { if (!isLive()) reason = 'disabled'; } catch { reason = 'disabled'; }
    log('upstream-push-skipped', { reason });
  };
  try {
    const effective = await resolveEffectiveOriginWhenAvailable({ root, signal, shouldContinue, delays });
    if (cancelled()) { skipped(); return; }
    if (effective.source === 'unconfirmed') {
      log('upstream-push', { ok: false, reason: 'unconfirmed', source: 'unconfirmed' });
      return { ok: false, reason: 'unconfirmed', source: 'unconfirmed' };
    }
    // The dedupe key lives in memory only — compared, never logged or written.
    const key = JSON.stringify([state?.activationGeneration, effective.origin ?? null, effective.source]);
    return await serializePush(state, async () => {
      if (cancelled()) { skipped(); return; }
      if (state && state.upstreamPushedKey === key) return { ok: true };
      // The POST commits remote state we cannot read back: invalidate the
      // dedupe key before sending so a cancelled or failed push never leaves
      // the key claiming a state the backend may not hold.
      if (state) state.upstreamPushedKey = undefined;
      const result = await pushUpstream({ root, origin: effective.origin, source: effective.source, signal });
      if (cancelled()) { skipped(); return; }
      if (result.ok && state) state.upstreamPushedKey = key;
      // Success is logged too: a silent success makes "did the push happen?"
      // unanswerable from the log. Only flags and enums are recorded — never the host.
      if (result.ok) log('upstream-push', { ok: true, custom: result.custom === true, source: effective.source });
      else log('upstream-push', { ok: false, reason: result.reason, source: effective.source, ...(result.code ? { code: result.code } : {}), ...(result.detail ? { detail: result.detail } : {}) });
      // The commit result is the trigger's answer: recovery flows gate on it,
      // while a cancellation deliberately stays undefined (not a failure).
      return result;
    });
  } catch { if (!cancelled()) log('upstream-push', { ok: false, reason: 'unavailable' }); else skipped(); }
}

// The proxy push mirrors the upstream push's discipline — own generation,
// abort, serialised chain, memory-only dedupe key — but the payload is the
// compiled-at-host config object, and the key is its JSON (never logged).
// The key is invalidated before the real POST and only re-recorded on
// confirmed success, so an A→B→A sequence can never dedupe the second A.
async function pushConfiguredProxy({ root, vscode, log, state, signal, shouldContinue = () => true, isLive = () => true, env = process.env }) {
  if (!isLive()) return { ok: false, reason: 'disabled' };
  try { state.proxyPushAbort?.abort(); } catch {}
  const generation = (state.proxyPushGeneration = (state.proxyPushGeneration || 0) + 1);
  const controller = new AbortController();
  state.proxyPushAbort = controller;
  const cancelled = () =>
    (signal?.aborted ?? false) || controller.signal.aborted || !shouldContinue() ||
    state.proxyPushGeneration !== generation || !isLive();
  const composite = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
  const previous = state.proxyPushChain || Promise.resolve();
  const run = previous.then(async () => {
    try {
      if (cancelled()) return { ok: false, reason: 'superseded' };
      const { config: proxyConfig, source } = readProxySettings(vscode, env);
      const key = JSON.stringify(proxyConfig);
      if (state.proxyPushedKey === key) return { ok: true, source, skipped: 'dedupe', config: proxyConfig };
      state.proxyPushedKey = undefined;
      const result = await pushProxy({ root, config: proxyConfig, source, signal: composite });
      if (cancelled()) return { ok: false, reason: 'superseded' };
      if (result.ok) state.proxyPushedKey = key;
      log('proxy-push', { ok: result.ok === true, reason: result.reason, source });
      // The accepted config rides along for the environment write only: it is
      // memory-only, never logged, and never part of pushProxy's own result.
      return result.ok ? { ...result, config: proxyConfig } : result;
    } catch { return { ok: false, reason: 'sync_error' }; }
  });
  state.proxyPushChain = run.then(() => {}, () => {});
  state.proxyLatestResult = run;
  return run;
}

function createRuntimeSession({ root, extensionPath, subscriptions, config, configFile, vscode, context, nativeMain, log, catalog, catalogSync, settingsOwner, selection, continuation, onPublish, env = process.env, t = translator() }) {
  const state = {
    activationDisposed: false, activationGeneration: 0, reconcileHalted: true,
    connection: undefined, acpObserver: undefined, authStatus: undefined, authStatusUnavailable: false,
    remoteSupport: undefined, nativeContract: undefined, runtimeWaitAbort: undefined,
    upstreamPushGeneration: 0, upstreamPushAbort: undefined, upstreamPushChain: undefined,
    upstreamPushedKey: undefined, upstreamLatestResult: undefined, upstreamSubscription: undefined,
    proxyPushGeneration: 0, proxyPushAbort: undefined, proxyPushChain: undefined,
    proxyLatestResult: undefined, proxyPushedKey: undefined, proxySubscription: undefined,
  };
  let backendStatus = 'stopped', disablePromise = null, enableQueue = Promise.resolve(), lastRemoteRetry = -Infinity;
  const isLive = () => live(state, config);
  const isDisposed = () => state.activationDisposed;
  const isSuperseded = generation => superseded(state, config, generation);
  const generation = () => state.activationGeneration;
  const isReconcileHalted = () => state.reconcileHalted;
  const status = () => state.connection?.status;
  const backendStatusValue = () => backendStatus;
  // Counts come from the observer instance itself rather than closure
  // variables: a disposed-then-reinstalled observer starts blank, which is
  // exactly what the injection-health predicate needs to tell a fresh
  // generation apart from a proven one.
  const acpObservation = () => {
    try {
      const status = state.acpObserver?.status;
      return { seq: status?.modelResponses ?? 0, ownModels: status?.lastModel?.ownModels ?? 0, attached: status?.attached === true };
    } catch { return { seq: 0, ownModels: 0, attached: false }; }
  };
  const authStatusObservation = () => {
    if (!isLive()) return 'pending';
    if (vscode.env?.remoteName && !nativeMain) return 'unsupported';
    if (state.authStatusUnavailable) return 'unavailable';
    if (!state.authStatus) return 'pending';
    try { return state.authStatus.shadowed?.() ? 'shadowed' : 'attached'; } catch { return 'shadowed'; }
  };
  const nativeContract = () => state.nativeContract || null;
  const publishPanel = () => { try { void Promise.resolve(onPublish?.()).catch(() => {}); } catch {} };

  const triggerPush = ({ signal, immediate = false } = {}) => {
    // A newer trigger supersedes any in-flight resolution window.
    const pushGeneration = (state.upstreamPushGeneration = (state.upstreamPushGeneration || 0) + 1);
    try { state.upstreamPushAbort?.abort(); } catch {}
    const controller = new AbortController();
    state.upstreamPushAbort = controller;
    const composite = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    const run = pushConfiguredUpstream({ root, log, state, signal: composite,
      delays: immediate ? [] : undefined,
      shouldContinue: () => isLive() && state.upstreamPushGeneration === pushGeneration,
      isLive });
    state.upstreamLatestResult = run;
    return run;
  };

  const prepareHostSupport = () => {
    // Remote windows keep this extension UI-side while the native extension
    // lives on the remote: catalog injection is impossible there, so remote
    // support only wraps the remote extension's ssh spawn / authority resolver
    // to establish a reverse tunnel back to the local backend. The wrappers
    // must be in place before the window resolves its remote authority, hence
    // the eager start inside remote windows only: a local window needs no
    // tunnel and must not install process-level patches it can never use.
    const remoteWindow = Boolean(vscode.env?.remoteName);
    let remoteSupport;
    try {
      remoteSupport = createRemoteSupport({ vscode, root, nativeMain, log,
        isEnabled: () => isLive(),
        onCurrentTunnelLost: () => {
          if (!isLive() || isDisposed()) return;
          const wasReady = state.connection?.remote === true;
          state.activationGeneration++;
          state.connection = undefined;
          backendStatus = 'remote_support_unavailable';
          publishPanel();
          if (wasReady && Date.now() - lastRemoteRetry >= 30000) {
            lastRemoteRetry = Date.now();
            void ensureEnabled().catch(() => {});
          }
        } });
    } catch (error) { log('remote-support-unavailable', describeError(error)); }
    state.remoteSupport = remoteSupport;
    if (remoteWindow) { if (config().enabled !== false) void remoteSupport?.start(); }
    // Local windows keep the wrappers out but still report whether this host can
    // be patched at all — otherwise the first remote window is where it fails.
    // The probe is a read-only diagnostic, so it must not depend on the switch:
    // an activation that started disabled would otherwise stay unprobed forever.
    else void probeRemoteSupport({ vscode, root, nativeMain, log });
  };

  const ensureEnabled = () => {
    const operation = enableQueue.then(async () => {
      // A disable in flight owns the teardown until its restore verdict lands:
      // enabling now must wait it out instead of installing hooks that the old
      // finally block would strip again underneath.
      const disabling = disablePromise;
      if (disabling) { try { await disabling; } catch {} }
      if (!isLive()) return;
      const existing = state.connection;
      if (existing) return;
      return enable();
    });
    enableQueue = operation.catch(() => {});
    return operation;
  };

  async function enable() {
    const generation = ++state.activationGeneration;
    // The remote/native split is decided before any managed write or backend
    // work: a window that can never be supported must fail with the settings
    // untouched, not write the loopback redirect first and roll it back after.
    const remoteName = vscode.env?.remoteName;
    const native = vscode.extensions.getExtension('codeium.windsurf');
    const support = state.remoteSupport;
    if (isCloudRemote(remoteName)) throw new RuntimeError('remote_support_unavailable');
    if (!native) {
      if (!remoteName) throw new Error('未找到 Devin 原生扩展'); // i18n-data: matched by activation/errors.cjs safeError
      // Remote window: the native extension runs on the remote side, so no
      // catalog injection is possible — the only deliverable is the reverse
      // tunnel plus the agentEnv write. Check capability before writing.
      if (!support?.capabilities?.()) await support?.start?.();
      if (isSuperseded(generation)) return;
      // Capabilities are not a handshake: sshForward is merely a spawn
      // wrapper shape, so only an actual tunnel capability opts this window
      // into the managed redirect. The exec probe itself runs below, after
      // the backend gate and before the first managed write.
      if (support?.capabilities?.()?.tunnel !== true) throw new RuntimeError('remote_support_unavailable');
    }
    state.runtimeWaitAbort?.abort();
    const waiting = new AbortController(); state.runtimeWaitAbort = waiting;
    backendStatus = 'starting';
    let compatible;
    const compatibleReady = new Promise(resolve => { compatible = resolve; });
    const upgrade = ensureBackend({ root, extensionPath, signal: waiting.signal, log,
      onCompatibleRuntime: health => {
        if (waiting.signal.aborted) return;
        log('runtime-update-pending', { version: health.version });
        // Early compatibility only releases enable() when the running copy can
        // already answer both bootstrap gates — a stale backend without a
        // policy or confirmed upstream must keep waiting for the replacement.
        // Remote windows never adopt early: only their final health proves the
        // shared local backend was already confirmed by a local window.
        if (!native) return;
        if (health.proxyProtocol !== 1 || health.proxyReady !== true ||
            health.upstreamProtocol !== UPSTREAM_PROTOCOL || health.upstreamReady !== true) return;
        backendStatus = 'running'; publishPanel();
        compatible(health);
      } });
    void upgrade.finally(() => { if (state.runtimeWaitAbort === waiting) state.runtimeWaitAbort = undefined; })
      .catch(error => { const code = safeError(error).code; if (code !== 'cancelled') log('runtime-upgrade-error', { code }); });
    // A late rejection must not overwrite state owned by a newer generation or
    // a disabled session — no unconditional 'running' write exists here: the
    // status only flips after the proxy gate below actually converges.
    upgrade.then(() => {},
      error => {
        if (state.activationGeneration !== generation || !isLive()) return;
        const code = safeError(error).code;
        if (code !== 'cancelled') { backendStatus = code; publishPanel(); }
      });
    // One convergence discipline for every sync: enqueue, then keep reading
    // the newest settled result. A superseded intermediate generation is not
    // a failure — the latest settled result is authoritative.
    const syncProxy = async ({ force = false, signal = waiting.signal } = {}) => {
      if (force) state.proxyPushedKey = undefined;
      void pushConfiguredProxy({ root, vscode, log, state, env, signal,
        shouldContinue: () => !isSuperseded(generation) && config().enabled !== false, isLive });
      let selected, result;
      do {
        selected = state.proxyLatestResult;
        result = await selected;
      } while (!signal?.aborted && !isSuperseded(generation) && isLive() && selected !== state.proxyLatestResult);
      return result;
    };
    const syncUpstream = async ({ force = false, signal = waiting.signal, immediate = false } = {}) => {
      if (force) state.upstreamPushedKey = undefined;
      void triggerPush({ signal, immediate });
      let selected, result;
      do {
        selected = state.upstreamLatestResult;
        result = await selected;
      } while (!signal?.aborted && !isSuperseded(generation) && isLive() && selected !== state.upstreamLatestResult);
      return result;
    };
    const outcome = await Promise.race([
      upgrade.then(health => ({ health, final: true })),
      compatibleReady.then(health => ({ health, final: false })),
    ]);
    if (isSuperseded(generation)) return;
    // Native setting changes re-converge the single upstream writer. One
    // subscription serves every generation; the settings are only triggers.
    if (native && !state.upstreamSubscription) {
      state.upstreamSubscription = vscode.workspace.onDidChangeConfiguration?.(event => {
        const sources = ['codeium.apiServerUrl', 'devin.portalUrl', 'windsurf.portalUrl', 'windsurf.serviceUrl', 'devin.environment'];
        if (typeof event?.affectsConfiguration === 'function' && !sources.some(s => event.affectsConfiguration(s))) return;
        if (!isLive()) return;
        return triggerPush();
      });
      if (state.upstreamSubscription) subscriptions.push(state.upstreamSubscription);
    }
    // The upstream gate is as hard as the proxy gate: a cold or blind backend
    // must never open native passthrough onto an unconfirmed origin, and a
    // remote window may only use a shared backend whose local origin was
    // already proven. Remote windows never resolve or choose an origin here.
    if (native) {
      const upstreamResult = await syncUpstream({ force: true });
      if (isSuperseded(generation) || !isLive()) return;
      if (!upstreamResult?.ok) {
        backendStatus = 'upstream_unavailable'; publishPanel();
        throw new RuntimeError('upstream_unavailable');
      }
    } else if (outcome.health?.upstreamProtocol !== UPSTREAM_PROTOCOL || outcome.health.upstreamReady !== true) {
      backendStatus = 'upstream_unavailable'; publishPanel();
      throw new RuntimeError('upstream_unavailable');
    }
    if (!outcome.final) {
      // Serving on the old instance while the replacement warms up. The new
      // backend starts proxy-cold and originless, so its arrival must force a
      // fresh upstream sync before the proxy sync; an upstream failure must
      // never fall through to a proxy-enabled but originless runtime.
      const seenGeneration = generation;
      upgrade.then(async () => {
        if (waiting.signal.aborted || isSuperseded(seenGeneration) || !isLive() || config().enabled === false) return;
        const origin = await syncUpstream({ force: true });
        if (isSuperseded(seenGeneration) || !isLive()) return;
        if (!origin?.ok) {
          backendStatus = 'upstream_unavailable'; publishPanel();
          log('upstream-push', { ok: false, reason: origin?.reason, phase: 'upgrade' });
          return;
        }
        return syncProxy({ force: true });
      }).then(result => {
        if (!result || isSuperseded(seenGeneration) || !isLive()) return;
        if (result.ok) {
          backendStatus = 'running'; publishPanel();
        } else {
          backendStatus = 'proxy_unavailable'; publishPanel();
          log('proxy-push', { ok: false, reason: result.reason, phase: 'upgrade' });
        }
      }, () => {});
    }
    // The first proxy sync is a hard gate: the backend refuses every upstream
    // forward until a policy lands, so an unsynchronised start must surface as
    // an error instead of silently writing hooks/env on a crippled runtime.
    // Remote windows share this local backend, so they sync too.
    const proxyResult = await syncProxy({ force: true });
    if (isSuperseded(generation)) return;
    if (!proxyResult.ok) throw new RuntimeError('proxy_unavailable');
    // Remote preflight: the tunnel must be proven before the first managed
    // write — a failed bootstrap here must never touch shared global settings
    // (another window may own them), it simply never writes at all.
    if (!native) {
      try { await support.ensureCurrentRemoteWindowTunnel(); } catch {
        if (isSuperseded(generation) || !isLive()) return;
        backendStatus = 'remote_support_unavailable'; publishPanel();
        throw new RuntimeError('remote_support_unavailable');
      }
      if (isSuperseded(generation) || !isLive()) return;
    }
    settingsOwner.openWrites();
    // The subscription lives before the remote/native split so remote windows
    // (which share this backend) get hot updates too. workspace-level values
    // are never read: every event re-resolves the global value, and an
    // identical result dedupes against the in-memory key. The managed CLI env
    // follows the policy the backend actually accepted — a rejected policy
    // leaves the previous environment in place rather than announcing a bypass
    // list the runtime does not honour.
    try { state.proxySubscription?.dispose?.(); } catch {}
    const onConfigChange = vscode.workspace?.onDidChangeConfiguration;
    if (typeof onConfigChange === 'function') {
      try {
        state.proxySubscription = onConfigChange.call(vscode.workspace, event => {
          if (event?.affectsConfiguration?.('http.proxy') || event?.affectsConfiguration?.('http.noProxy') ||
              event?.affectsConfiguration === undefined) {
            if (isDisposed() || !isLive() || config().enabled === false) return;
            // Returning the promise keeps the handler awaitable in tests; the
            // host ignores listener return values.
            return (async () => {
              const result = await syncProxy();
              if (!result?.ok || isSuperseded(generation) || !isLive()) return;
              await settingsOwner.applyEnvironment(result.config);
            })().catch(error => {
              if (safeError(error).code !== 'cancelled') log('proxy-environment-sync-failed');
            });
          }
        });
      } catch {}
    }
    // The first push raced any concurrent config edit; one closing read +
    // dedupe closes that window. enable() waits for the newest settled result
    // before env writes — a superseded intermediate run is not a failure, but
    // the latest settled result is authoritative.
    const latest = await syncProxy();
    if (isSuperseded(generation)) return;
    if (!latest.ok) throw new RuntimeError('proxy_unavailable');
    backendStatus = 'running'; publishPanel();
    state.reconcileHalted = false;
    try {
      await settingsOwner.applyEnvironment(latest.config);
      // The preference write registers through saveFusionChoice's own gate
      // entry instead of nesting inside this critical section.
      if (isSuperseded(generation)) return;
      await selection.reconcilePreference();
    } catch (error) {
      if (error?.code === 'cancelled') throw new RuntimeError('cancelled');
      throw error;
    }
    if (isSuperseded(generation)) return;
    if (!native) {
      // Only publish a ready connection after the tunnel and managed writes succeeded.
      state.connection = {
        get status() { return { state: 'ready', tunnels: support.status?.() || [] }; },
        dispose() {},
        remote: true,
      };
      // No auth-status hook runs on this side, so the desktop catalog can never
      // be observed here: say so instead of polling forever.
      catalogSync.markUnsupported();
      log('activated-remote', { tunnel: true });
      return;
    }
    state.connection = { status: Object.freeze({ state: 'ready' }), dispose() {} };
    // One watchdog per generation, created only after the backend gate has
    // passed, this generation is still live, and the single writers for both
    // bootstrap pushes exist. Remote windows return above and never reach
    // this line — they share the backend but do not own it. start()
    // deliberately skips the immediate probe: activation just put the backend
    // under its heaviest load. A restart is not adoption: the replacement is
    // proxy-cold and originless, so the recovery path re-runs both bootstrap
    // pushes through the same serialised writers before the health is
    // accepted. Origin goes first so forwarding never opens before the
    // confirmed upstream lands; `immediate` skips the auth-store confirmation
    // backoff because the whole recovery must fit the restart budget.
    // Recovery errors are reported by the watchdog without logging any origin.
    try { state.backendWatchdog?.stop(); } catch {}
    state.backendWatchdog = undefined;
    if (isLive()) {
      const recoverBackend = async options => {
        const { signal } = options;
        const cancelled = () => signal.aborted || isSuperseded(generation) || !isLive();
        if (cancelled()) throw new RuntimeError('cancelled');
        const health = await ensureBackend(options);
        if (cancelled()) throw new RuntimeError('cancelled');
        const origin = await syncUpstream({ force: true, signal, immediate: true });
        if (cancelled()) throw new RuntimeError('cancelled');
        if (!origin?.ok) throw new RuntimeError('upstream_unavailable');
        const proxy = await syncProxy({ force: true, signal });
        if (cancelled()) throw new RuntimeError('cancelled');
        if (!proxy?.ok) throw new RuntimeError('proxy_unavailable');
        return health;
      };
      const watchdog = createBackendWatchdog({ root, extensionPath, log, ensure: recoverBackend });
      state.backendWatchdog = watchdog;
      watchdog.start();
    }
    try {
      state.authStatusUnavailable = false;
      state.authStatus?.dispose?.();
      // root is this session's proven storage path (it is logged as the
      // activation storage), so it is the primary source; the Uri shape is
      // only a fallback — a host whose Uri object fails the shape check would
      // otherwise never even attempt the disk replay.
      const storeDbPath = authStorePath(root) || authStorePath(context?.globalStorageUri);
      if (!storeDbPath) log('auth-store-path-unresolved', { uri: Boolean(context?.globalStorageUri) });
      state.authStatus = installAuthStatusInjection({ nativeMainPath: nativeMain, getCatalog: catalog, log,
        isEnabled: () => !isSuperseded(generation) && !state.activationDisposed,
        canRetire: () => catalogSync.read().authoritative === true,
        authStoreDbPath: storeDbPath,
        onNativeModels: entries => { try { catalogSync.observeModels(entries); } catch {} } });
      // A foreign wrapper that won the method after our install leaves the hook
      // deaf; there is no publication status to degrade anymore, so the only
      // channel left is the output-channel event.
      if (state.authStatus?.shadowed?.()) log('auth-status-shadowed');
    } catch {
      state.authStatusUnavailable = true;
      log('auth-status-injection-unavailable');
    }
    try { if (nativeMain) { state.acpObserver?.dispose?.(); state.acpObserver = installAcpObserver({ nativeMainPath: nativeMain, log }); } }
    catch { log('acp-observer-error'); }
    catalogSync.start();
    // 停用期间原生会用自己的目录写这份存储，启用后必须主动补写一次，
    // 否则 picker 要等下一次经钩子的原生写才恢复。回放必须等目录首次进入权威状态，
    // 而不是等首次同步落地：backend 冷启动时首次同步会在几毫秒内以 unavailable
    // 快速落空（2026-12-04 实测 3ms、count 0），权威同步几秒后才到；拿首次落地
    // 当信号会把 fusion 矩阵还没同步回来的半成品目录写进 picker 闸门。权威迟迟
    // 不到不能无限等——超时按 catalog-not-ready 放弃，本代不再回放。
    const replayHandle = state.authStatus;
    const replayAbort = new AbortController();
    let authoritativeReady;
    try { authoritativeReady = catalogSync.whenAuthoritative({ signal: replayAbort.signal }); } catch { authoritativeReady = null; }
    let replaySettled = false;
    const replayTimeout = setTimeout(() => {
      if (replaySettled) return;
      replaySettled = true;
      replayAbort.abort();
      // A torn-down generation stays silent: the skip verdict describes an
      // activation that is still alive but never got an authoritative catalog.
      if (!replayHandle || !isLive() || isSuperseded(generation) || state.authStatus !== replayHandle) return;
      log('auth-status-refresh-skipped', { reason: 'catalog-not-ready' });
    }, 15000);
    replayTimeout.unref?.();
    const fire = async () => {
      if (replaySettled) return;
      replaySettled = true;
      clearTimeout(replayTimeout);
      if (!replayHandle || !isLive() || isSuperseded(generation) || state.authStatus !== replayHandle) return;
      try {
        // The write may settle asynchronously; the skip verdict is logged only
        // if this generation still owns the hook when the outcome lands.
        const replayed = await replayHandle.refresh?.();
        if (!isLive() || isSuperseded(generation) || state.authStatus !== replayHandle) return;
        if (replayed && replayed.ok === false && replayed.reason) {
          // Every verdict is logged — including no-capture, which now carries
          // the store read detail (locked/missing/no-path/…) so the silent
          // 13/13 activations become diagnosable. Reason strings only: never
          // the value itself.
          const full = { reason: replayed.reason };
          if (typeof replayed.store === 'string') full.store = replayed.store;
          if (replayed.source === 'store') full.source = replayed.source;
          log('auth-status-refresh-skipped', full);
        }
      } catch {}
    };
    if (authoritativeReady) void Promise.resolve(authoritativeReady).then(ready => {
      if (ready !== false) return fire();
      clearTimeout(replayTimeout);
      replaySettled = true;
    }).catch(() => {});
    log('activated', { nativeVersion: native.packageJSON.version, storage: root });
    // Post-activation drift probe: async and unobserved by the flow; the
    // result is surfaced through `state.nativeContract` for the panel.
    void checkNativeContract({
      extensionPath: native.extensionPath,
      cacheFile: path.join(root, 'native-contract.json'),
      log
    }).then(result => { if (!isLive() || isSuperseded(generation) || state.activationDisposed) return; state.nativeContract = result; publishPanel(); }).catch(() => {});
  }

  // Every disable path (panel switch, disable command, external enabled=false
  // edit) serializes through the same in-flight promise so a config watcher
  // firing mid-teardown cannot start a second teardown in parallel.
  const disable = () => {
    disablePromise ??= (async () => {
      try { continuation.suspend({ reason: 'disabled' }); } catch { log('goal-suspend-failed'); }
      backendStatus = 'stopped';
      updateConfig(configFile, current => { if (current.enabled === false) return false; current.enabled = false; return true; });
      const drained = await settingsOwner.drainWrites();
      if (!drained) log('managed-settings-drain-timeout');
      // Owned settings restore must run even when teardown throws — a broken
      // connection can never orphan the user's environment values.
      try { await teardown(state, { continuation, catalogSync }); }
      finally { await settingsOwner.restore({ keepReceipt: drained === false }); }
      if (drained) vscode.window.showInformationMessage(t('notify.disabled'));
      else vscode.window.showWarningMessage(t('notify.disabledPending'));
    })().finally(() => { disablePromise = null; });
    return disablePromise;
  };

  const deactivate = async () => {
    state.activationDisposed = true;
    continuation.dispose();
    // Closing the gate here ends the window for new managed writes and waits for
    // the one that is running; a queued write is cancelled by the same drain.
    // A plain reload or quit still keeps the shared settings — only a host
    // disable restores them.
    const drained = await settingsOwner.drainWrites();
    if (!drained) log('managed-settings-drain-timeout', { phase: 'deactivate' });
    try { await teardown(state, { continuation, catalogSync }); }
    finally {
      // Disabling in the extension manager restarts the extension host and never
      // runs the disable command; without this the native CLI keeps pointing at
      // a runtime that no longer starts.
      try {
        if (isHostDisabled({ storageRoot: root })) {
          await settingsOwner.restore({ keepReceipt: drained === false });
          log(drained ? 'host-disabled-settings-restored' : 'host-disabled-settings-restore-pending');
        }
      } catch {}
    }
  };

  return { ensureEnabled, disable, deactivate, prepareHostSupport,
    isLive, isDisposed, isSuperseded, generation, isReconcileHalted,
    status, backendStatus: backendStatusValue, acpObservation, authStatusObservation, nativeContract };
}

module.exports = { createRuntimeSession };
