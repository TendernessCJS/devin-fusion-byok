'use strict';
const { readNativeModels, pushNativeModels, isUpstreamUid } = require('../runtime/host/native-models.cjs');
const { mergeNativeEntry, normalizeNativeEntry, normalizeAllowedUids } = require('../models/native-entry.cjs');

function createCatalogSync({ root, config, lifecycleView, log, onChange, pushIntervalMs = 5000 }) {
  const nativeModels = new Map();
  // Complete-set verdict from team settings: the backend's CLI observation is
  // the only writer; the host adopts verified reads but never uploads it.
  let nativeAllowedUids = new Set();
  let nativeAllowedMode = 'unknown', nativeBackendInstance;
  let nativeCatalogStatus = 'loading', nativeAuthoritative = false;
  // Waiters for the first flip into an authoritative state. The first settled
  // refresh() promise is not that signal: a cold backend answers within
  // milliseconds with status 'unavailable' and count 0 (measured 2026-12-04),
  // so anything keyed on "the first sync landed" can still observe a half-built
  // catalog. These resolve exactly once, true at the flip and false when this
  // generation stops or the caller cancels its own wait.
  const authoritativeWaiters = new Set();
  let nativeRevision = 0, lastPushedRevision = 0, nativeSyncSize = -1;
  let nativePushStale = false;
  let pushTimer, pushAbort, lastPushAt = 0;
  let syncAbort, syncPending, syncTimer;
  // The push gate tracks what was actually accepted, not what was attempted:
  // nativeRevision increments whenever the local model catalog changes, and
  // lastPushedRevision advances only after a push the backend accepted. A
  // failed or skipped attempt therefore retries on the next refresh instead of
  // silently pinning the revision it claimed.
  const pushPayload = () => [...nativeModels.values()].filter(entry => isUpstreamUid(entry?.uid));
  // This host's own observations, kept across refreshes. The published view
  // (nativeModels) is rebuilt from this pool plus the backend's copy on
  // every refresh, so the view stays derived instead of becoming a second
  // store that can drift from the channel that produced it.
  const observed = new Map();
  // One fan-out for "the published catalog changed". Both channels must go
  // through it: a hand-rolled subset is how the `native-sync` size log ended up
  // missing on the observation channel while the refresh channel logged it,
  // which made that counter under-report.
  const commit = ({ bumpRevision }) => {
    if (lifecycleView.isDisposed()) return Promise.resolve();
    if (bumpRevision) { nativeRevision += 1; }
    if (nativeModels.size !== nativeSyncSize) { nativeSyncSize = nativeModels.size; log('native-sync', { count: nativeSyncSize }); }
    const published = Promise.resolve(onChange?.()).catch(() => {});
    pushToBackend();
    return published;
  };
  // Unsupported is a statement about the channel, not about completeness:
  // it must also drop any authority a previous ready answer established.
  const markUnsupported = () => { nativeCatalogStatus = 'unsupported'; nativeAuthoritative = false; };
  const pushToBackend = () => {
    if (!lifecycleView.isLive() || pushTimer !== undefined || pushAbort) return;
    // Nothing to offer yet: an empty payload must not advance the pushed
    // revision, or the first useful observation will look unchanged.
    if (!pushPayload().length) return;
    const forced = nativePushStale === true;
    if (!forced && !(nativeRevision > lastPushedRevision)) return;
    const generation = lifecycleView.generation();
    const wait = Math.max(0, lastPushAt + pushIntervalMs - Date.now());
    pushTimer = setTimeout(() => {
      pushTimer = undefined;
      if (!lifecycleView.isLive() || lifecycleView.isSuperseded(generation) || lifecycleView.isDisposed()) return;
      lastPushAt = Date.now();
      const revision = nativeRevision;
      const instance = nativeBackendInstance;
      const abort = new AbortController();
      pushAbort = abort;
      pushNativeModels({ root, models: pushPayload(), revision, expectedInstance: instance, signal: abort.signal })
        .then(result => {
          if (!lifecycleView.isLive() || lifecycleView.isSuperseded(generation) || lifecycleView.isDisposed() ||
              abort.signal.aborted || instance !== nativeBackendInstance) return;
          if (result?.pushed) {
            nativePushStale = false;
            if (revision > lastPushedRevision) lastPushedRevision = revision;
            if (result.revision !== undefined && result.revision !== revision) {
              log('native-push-revision-mismatch', { sent: revision, echoed: result.revision });
            }
            log('native-push', { pushed: result.pushed, count: result.count, improved: result.improved === true });
          } else if (result?.reason && result.reason !== 'empty') log('native-push-skip', { reason: result.reason });
        })
        .catch(() => {})
        .finally(() => { if (pushAbort === abort) pushAbort = undefined; });
    }, wait);
    pushTimer.unref?.();
  };
  const refresh = () => {
    if (!lifecycleView.isLive()) return Promise.resolve();
    if (syncPending) return syncPending;
    const generation = lifecycleView.generation();
    const abort = new AbortController(); syncAbort = abort;
    syncPending = (async () => {
      let result;
      try { result = await readNativeModels({ root, signal: abort.signal }); }
      catch { result = { status: 'unavailable', models: [] }; }
      if (abort.signal.aborted || lifecycleView.isSuperseded(generation) || lifecycleView.isDisposed()) return;
      if (result.instanceId && result.instanceId !== nativeBackendInstance) {
        if (nativeBackendInstance) {
          nativePushStale = true;
          lastPushedRevision = 0;
        }
        nativeBackendInstance = result.instanceId;
      }
      nativeCatalogStatus = result.status;
      // The first transition into an authoritative state must bump the
      // revision even when the models are identical: the activation-time cache
      // check ran additive-only before this point, and the owed retirement
      // has to be triggered exactly once when authority arrives. Under the v1
      // endpoint a nonempty ready answer is the strongest available signal.
      // An empty or unsupported status stays observable but cannot authorize
      // retirement.
      const authoritative = result.status === 'ready' && result.models.length > 0;
      const authorityFlip = authoritative && nativeAuthoritative !== true;
      nativeAuthoritative = authoritative;
      // The backend echo is authoritative, but only a coherent verdict may
      // replace the last verified view. Malformed or absent echoes retain the
      // previous restriction instead of widening it; the echo is processed
      // before the view decision because this channel is independent of
      // catalog completeness.
      let changed = false;
      if ((result.status === 'ready' || result.status === 'empty') && Array.isArray(result.allowedUids)) {
        const next = normalizeAllowedUids(result.allowedUids);
        const mode = result.allowedMode === 'unrestricted' && next.length === 0 ? 'unrestricted'
          : result.allowedMode === 'restricted' && next.length > 0 ? 'restricted'
          : 'unknown';
        if (mode !== 'unknown' &&
            (mode !== nativeAllowedMode || next.length !== nativeAllowedUids.size || next.some(uid => !nativeAllowedUids.has(uid)))) {
          nativeAllowedMode = mode;
          nativeAllowedUids = new Set(next);
        }
      }
      // A non-authoritative answer is not an empty catalog. Rebuilding from
      // one publishes 0 entries for as long as a backend swap takes (measured
      // 12s across a source-identity change), which the picker and the status
      // bar render as "no models". Only an authoritative answer may replace
      // the view; the entries at risk are the backend-sourced ones, since
      // locally observed ones are re-added below.
      if (!authoritative && nativeModels.size) {
        log('native-refresh-retained', { status: result.status, count: nativeModels.size });
        await commit({ bumpRevision: changed });
        return;
      }
      // A refresh rebuilds the merged view from scratch, so the revision bump
      // needs a content comparison against the previous map — same
      // JSON.stringify yardstick observeModels already uses.
      const previousByUid = new Map([...nativeModels].map(([uid, entry]) => [uid, JSON.stringify(entry)]));
      nativeModels.clear();
      // Both channels observe the same upstream catalog from different sides —
      // the backend sees the CLI's traffic, this host sees the native
      // extension's — and their copies are not equally complete. Merge instead
      // of letting the last one win: a dimension-less copy makes every native
      // Sidekick unresolvable and the mirrored combinations vanish.
      for (const entry of observed.values()) nativeModels.set(entry.uid, entry);
      // Uids this host observed itself are decided by the host copy: the
      // backend's older entry must not downgrade label/disabled. Backend-only
      // entries are adopted with the backend copy as incoming, so fields the
      // host never saw (kind/familyUid/sources) are still carried.
      for (const entry of result.models) {
        const prior = nativeModels.get(entry.uid);
        nativeModels.set(entry.uid, observed.has(entry.uid) ? mergeNativeEntry(entry, prior) : mergeNativeEntry(prior, entry));
      }
      changed = changed || authorityFlip || nativeModels.size !== previousByUid.size;
      if (!changed) {
        for (const [uid, entry] of nativeModels) {
          if (previousByUid.get(uid) !== JSON.stringify(entry)) { changed = true; break; }
        }
      }
      const published = commit({ bumpRevision: changed });
      // Release replay waiters after the merged view is in place, without
      // waiting for the asynchronous panel publication.
      if (authorityFlip) for (const finish of authoritativeWaiters) finish(true);
      await published;
    })().finally(() => { if (syncAbort === abort) { syncAbort = undefined; syncPending = undefined; } });
    return syncPending;
  };
  const start = () => {
    stop();
    syncTimer = setInterval(() => { void refresh(); }, 3000); syncTimer.unref?.();
    void refresh();
  };
  const stop = () => {
    clearInterval(syncTimer); syncTimer = undefined;
    syncAbort?.abort(); syncAbort = undefined; syncPending = undefined;
    if (pushTimer !== undefined) { clearTimeout(pushTimer); pushTimer = undefined; }
    pushAbort?.abort(); pushAbort = undefined;
    for (const finish of authoritativeWaiters) finish(false);
    // A re-enabled generation must wait for its own fresh authoritative
    // observation instead of inheriting this one's verdict. The published
    // model snapshot itself is retained for rendering.
    nativeAuthoritative = false;
    nativeCatalogStatus = 'loading';
  };
  const observeModels = entries => {
    if (!Array.isArray(entries)) return;
    let changed = false;
    for (const entry of entries) {
      const next = normalizeNativeEntry(entry);
      if (!next) continue;
      const previous = nativeModels.get(next.uid);
      const merged = mergeNativeEntry(previous, next);
      // Source authority registers on every valid observation — even one equal
      // to the current entry — so a later stale backend copy cannot win. Only
      // a real content change republishes or bumps the revision.
      observed.set(next.uid, merged);
      if (!previous || JSON.stringify(previous) !== JSON.stringify(merged)) {
        nativeModels.set(next.uid, merged); changed = true;
      }
    }
    if (changed && !lifecycleView.isDisposed()) try { void commit({ bumpRevision: true }); } catch {}
  };
  const whenAuthoritative = ({ signal } = {}) => {
    if (signal?.aborted) return Promise.resolve(false);
    if (nativeAuthoritative) return Promise.resolve(true);
    return new Promise(resolve => {
      const finish = ready => {
        authoritativeWaiters.delete(finish);
        signal?.removeEventListener('abort', cancel);
        resolve(ready);
      };
      const cancel = () => finish(false);
      authoritativeWaiters.add(finish);
      signal?.addEventListener('abort', cancel, { once: true });
    });
  };
  const read = () => ({ models: structuredClone([...nativeModels.values()]), allowedUids: new Set(nativeAllowedUids),
    allowedMode: nativeAllowedMode, status: nativeCatalogStatus, authoritative: nativeAuthoritative });
  const diagnostics = () => ({ revision: nativeRevision, lastPushedRevision, pushStale: nativePushStale,
    authoritative: nativeAuthoritative, syncSize: nativeSyncSize });
  return { read, observeModels, refresh, markUnsupported, start, stop, diagnostics, whenAuthoritative };
}

module.exports = { createCatalogSync };
