'use strict';

const { createRequire } = require('node:module');
const { augmentCatalog, collectNativeModels, validateProtoCatalog } = require('../../catalog.cjs');
const { isUpstreamUid } = require('./native-models.cjs');
const { restoreMember } = require('./acp-hook.cjs');
const { readAuthStatusDetailed } = require('./auth-store.cjs');

const INSTANCE = Symbol.for('devin-fusion-byok.auth-status.v1');
const USER_STATUS_RPC = '/exa.language_server_pb.LanguageServerService/GetUserStatus';

// Diagnostic only: raw marker occurrences. A uid appears once per model entry
// and again inside sort groups, so this signals presence, not entry count.
function ownMarkers(buffer) {
  const marker = Buffer.from('dfbyok-');
  let count = 0, index = 0;
  while ((index = buffer.indexOf(marker, index)) !== -1) { count++; index += marker.length; }
  return count;
}

// The new agent window's picker filters ACP configOptions against the stored
// `userStatus.cascadeModelConfigData`; the store is written through
// `windsurfAuth.setAuthStatus`, so rewriting it here is the one interception
// point that reaches the picker regardless of which transport fetched the
// status. `userStatusProtoBinaryBase64` is the bare UserStatus message (model
// list at f33); the command allowlist field is deliberately left untouched.
// This wrapper now has exactly three jobs: rewrite the stored userStatus so
// the picker sees the merged catalog, observe native entries back into the
// catalog sync, and counter-observe our own entries. The publication
// confirmation chain died with Devin 3.12.17 — the desktop command it
// refreshed through no longer exists — so calls settle without emitting any
// coordination events.
function installAuthStatusInjection({ nativeMainPath, getCatalog, log = () => {},
  isEnabled = () => true, canRetire = () => false, onNativeModels,
  authStoreDbPath, readStore = () => readAuthStatusDetailed({ dbPath: authStoreDbPath }) } = {}) {
  if (typeof nativeMainPath !== 'string' || !nativeMainPath || typeof getCatalog !== 'function') {
    throw new TypeError('nativeMainPath and a getCatalog function are required');
  }
  const nativeRequire = createRequire(nativeMainPath);
  const api = nativeRequire('vscode')?.windsurfAuth;
  if (!api || typeof api.setAuthStatus !== 'function') {
    throw new Error('Native windsurfAuth injection API is unavailable');
  }
  if (api[INSTANCE]) return api[INSTANCE];

  const descriptor = Object.getOwnPropertyDescriptor(api, 'setAuthStatus');
  const original = api.setAuthStatus;
  let disposed = false, active = true, calls = 0, rewrites = 0;

  const enabled = () => {
    if (disposed || !active) return false;
    try { return isEnabled() !== false; } catch { return false; }
  };

  // Feeds freshly observed upstream entries back to the catalog sync before
  // the catalog snapshot is taken — the observation may enrich the catalog
  // synchronously, and the snapshot must describe what this call actually
  // rewrites against. Only entries this extension cannot have emitted are
  // eligible: upstream uids minus the emitted matrix combinations.
  function collect(value) {
    try {
      const encoded = value?.userStatusProtoBinaryBase64;
      if (typeof encoded !== 'string' || !encoded) return;
      const observed = collectNativeModels(Buffer.from(encoded, 'base64'), { rpc: USER_STATUS_RPC, format: {} });
      const matrixUids = getCatalog()?.matrixUids;
      const foreign = observed.filter(entry => isUpstreamUid(entry?.uid) &&
        !(matrixUids && typeof matrixUids.has === 'function' && matrixUids.has(entry.uid)));
      if (foreign.length) try { onNativeModels?.(foreign); } catch {}
    } catch {}
  }

  // The rewrite decision needs the current catalog only; no signature is
  // computed anymore now that nothing confirms a publication.
  function snapshot() {
    try { return getCatalog(); } catch { return null; }
  }

  // The committed bytes must provably contain the emit: every target model's
  // uid resolves to its exact raw entry and no directly hidden uid survives.
  // Verifying the output (not the input) is what lets a legitimately
  // idempotent payload pass through unrewritten.
  function verify(next, catalog, retireOwn) {
    const verdict = validateProtoCatalog(next, { rpc: USER_STATUS_RPC, allowEmpty: true });
    if (!verdict.ok) return { ok: false, code: verdict.code };
    const models = Array.isArray(catalog?.models) ? catalog.models : [];
    const hidden = new Set([...(catalog?.hiddenNativeModelUids || []), ...(catalog?.hiddenFusionUids || [])]);
    const present = new Map();
    for (let index = 0; index < verdict.entries.length; index++) present.set(verdict.uids[index], verdict.entries[index]);
    for (const model of models) {
      const entry = present.get(model.uid);
      if (!entry || !Buffer.isBuffer(model.raw) || !entry.equals(model.raw)) return { ok: false, code: 'emit-unverified' };
    }
    // Non-authoritative mode is deliberately additive-only: with the native
    // catalog not yet authoritative, neither stale own entries nor the hide
    // list are removed, so the verification must not demand their absence.
    if (retireOwn) for (const uid of hidden) if (present.has(uid)) return { ok: false, code: 'emit-unverified' };
    return { ok: true, entries: verdict.entries, uids: verdict.uids };
  }

  function augment(value, catalog, retireOwn) {
    const encoded = value.userStatusProtoBinaryBase64;
    const payload = Buffer.from(encoded, 'base64');
    if (!payload.length) return { ok: false, code: 'malformed-payload' };
    const skipped = [];
    let next;
    try {
      next = augmentCatalog(payload, { rpc: USER_STATUS_RPC, format: {}, catalog, retireOwn, preserveUnemitted: !retireOwn,
        onSkip: code => { if (typeof code === 'string') skipped.push(code); } });
    } catch { return { ok: false, code: 'transform-failed' }; }
    if (skipped.length) return { ok: false, code: skipped[0] };
    if (!Buffer.isBuffer(next) || !next.length) return { ok: false, code: 'transform-failed' };
    const checked = verify(next, catalog, retireOwn);
    if (!checked.ok) return { ok: false, code: checked.code };
    return { ok: true, next };
  }

  function setAuthStatus(...args) {
    calls++;
    const input = args[0];
    const encoded = input && typeof input === 'object' && !Array.isArray(input) ? input.userStatusProtoBinaryBase64 : null;
    if (typeof encoded === 'string' && encoded && enabled()) {
      collect(input);
      const catalog = snapshot();
      let retireOwn = false;
      try { retireOwn = canRetire() === true; } catch {}
      const rewritten = augment(input, catalog, retireOwn);
      // A transform that cannot produce verifiable bytes degrades to the
      // untouched call: the native write still runs, nothing is rewritten.
      if (rewritten.ok && !nextEquals(input, rewritten.next)) {
        rewrites++;
        try {
          log('auth-status', { before: Buffer.from(encoded, 'base64').length, after: rewritten.next.length,
            beforeOwn: ownMarkers(Buffer.from(encoded, 'base64')), afterOwn: ownMarkers(rewritten.next) });
        } catch {}
        args = [{ ...input, userStatusProtoBinaryBase64: rewritten.next.toString('base64') }, ...args.slice(1)];
      }
    }
    return Reflect.apply(original, this, args);
  }

  function nextEquals(input, next) {
    try { return Buffer.from(input.userStatusProtoBinaryBase64, 'base64').equals(next); } catch { return false; }
  }

  function usableStoreInput(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    if (typeof value.apiKey !== 'string' || !value.apiKey) return null;
    if (typeof value.userStatusProtoBinaryBase64 !== 'string' || !value.userStatusProtoBinaryBase64) return null;
    const allowedConfigs = value.allowedCommandModelConfigsProtoBinaryBase64;
    if (allowedConfigs !== undefined && typeof allowedConfigs !== 'string' &&
        (!Array.isArray(allowedConfigs) || allowedConfigs.some(item => typeof item !== 'string'))) return null;
    return value;
  }

  // Injected readers may answer either the detailed `{ value, reason }` shape
  // or a bare value/null (the original test contract); both are accepted and
  // normalized here so the store detail can travel with a no-capture verdict.
  function readStoreDetailed() {
    let stored;
    try { stored = readStore(); } catch { stored = null; }
    if (stored && typeof stored === 'object' && !Array.isArray(stored) &&
        typeof stored.reason === 'string' && Object.hasOwn(stored, 'value')) {
      return { value: stored.value ?? null, reason: stored.reason };
    }
    if (stored && typeof stored === 'object' && !Array.isArray(stored)) return { value: stored, reason: 'ok' };
    return { value: null, reason: 'unreadable' };
  }

  function replayInput() {
    const detail = readStoreDetailed();
    const storeInput = usableStoreInput(detail.value);
    if (storeInput) return { input: storeInput, source: 'store' };
    // A read that produced a value the shape gate rejected is an invalid-shape
    // store; a read that produced nothing carries the reader's own reason
    // (no-path/missing/locked/open-failed/invalid-json/invalid-shape/unreadable
    // — 'ok' with no value is meaningless and degrades to 'unreadable').
    // No memory capture replay exists anymore: there is no independent
    // native identity API to tell whose account a persisted-read miss belongs
    // to, so resurrecting bytes an old generation merely observed could write
    // one account's auth over another's. A store miss stays a skip.
    const storeReason = detail.value ? 'invalid-shape' : (detail.reason === 'ok' ? 'unreadable' : detail.reason);
    return { reason: 'no-capture', store: storeReason };
  }

  function refreshCaptured() {
    if (disposed || !active) return { ok: false, reason: 'inactive' };
    // Replay rewrites destructively (retireOwn), so it must wait for the
    // authoritative native catalog — failing closed when the probe throws.
    let ready = false;
    try { ready = canRetire() === true; } catch { ready = false; }
    if (!ready) return { ok: false, reason: 'catalog-not-ready' };
    const replay = replayInput();
    if (!replay.input) {
      const verdict = { ok: false, reason: replay.reason };
      if (replay.store) verdict.store = replay.store;
      return verdict;
    }
    const input = replay.input;
    const catalog = snapshot();
    const rewritten = augment(input, catalog, true);
    if (!rewritten.ok) return { ok: false, reason: rewritten.code };
    if (nextEquals(input, rewritten.next)) return { ok: false, reason: 'no-change', source: replay.source };
    const before = Buffer.from(input.userStatusProtoBinaryBase64, 'base64');
    const beforeOwn = ownMarkers(before);
    const afterOwn = ownMarkers(rewritten.next);
    // A replay must never shrink the own-marker footprint: an incomplete
    // catalog would otherwise overwrite a richer store and strand the picker.
    // Legitimate shrinks while the extension was disabled are refused here too;
    // they belong to the ordinary setAuthStatus rewrite path, not replay.
    if (afterOwn < beforeOwn) return { ok: false, reason: 'degraded' };
    // Success is counted and logged only once the write actually settles: the
    // native method may answer asynchronously, and a success logged before
    // settlement would report a replay the store never received.
    const written = () => {
      rewrites++;
      try {
        const fields = { before: before.length, after: rewritten.next.length,
          beforeOwn, afterOwn, source: replay.source };
        log('auth-status-refresh', fields);
      } catch {}
      return { ok: true };
    };
    const failed = () => ({ ok: false, reason: 'write-failed' });
    try {
      const result = Reflect.apply(original, api, [{ ...input, userStatusProtoBinaryBase64: rewritten.next.toString('base64') }]);
      return result && typeof result.then === 'function' ? Promise.resolve(result).then(written, failed) : written();
    } catch { return failed(); }
  }

  const handle = {
    get status() {
      return Object.freeze({ state: disposed ? 'disposed' : active ? 'observing' : 'passthrough', calls, rewrites });
    },
    refresh() {
      try { return refreshCaptured(); } catch { return { ok: false, reason: 'write-failed' }; }
    },
    // The wrapper is shadowed when another extension overwrote ours after
    // installation; callers treat that like the hook being unavailable.
    shadowed() { try { return api.setAuthStatus !== setAuthStatus; } catch { return true; } },
    // Stops augmenting but keeps the wrapper installed: calls in the disable
    // window pass through untouched until dispose restores the member.
    deactivate() { active = false; },
    dispose() {
      if (disposed) return;
      disposed = true; active = false;
      try { restoreMember(api, 'setAuthStatus', setAuthStatus, descriptor); } catch {}
      if (api[INSTANCE] === handle) delete api[INSTANCE];
    },
  };

  try {
    api.setAuthStatus = setAuthStatus;
    if (api.setAuthStatus !== setAuthStatus) throw new Error('setAuthStatus could not be wrapped');
    Object.defineProperty(api, INSTANCE, { value: handle, configurable: true });
  } catch (error) {
    try { restoreMember(api, 'setAuthStatus', setAuthStatus, descriptor); } catch {}
    throw error;
  }
  return handle;
}

module.exports = { installAuthStatusInjection };
