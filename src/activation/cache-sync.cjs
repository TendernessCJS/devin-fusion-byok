'use strict';
const { staleFusionUids, staleOwnEntries, augmentCatalog, ownEntriesSignature, isOwnUid } = require('../catalog.cjs');
const { defaultDir: cliCacheDir, refreshStaleCliCaches } = require('../runtime/host/cli-cache.cjs');

function createCacheSync({ config, catalog, readNativeCatalog, log, publish }) {
  let cliCacheReport = null, cliCacheDeferred = false, ownShapeSignature, hiddenNativeSignature, skipSignature;
  // No picker refresh command is wired anywhere: the desktop's ACP reconnect
  // command drops every ACP connection on execution — users see "ACP
  // connection closed" and a window reload follows by ~5-35s (observed
  // 2026-10-14). The in-place CLI cache rewrite already guarantees what the
  // next session reads; test/architecture.test.cjs guards the ban.
  // The CLI intersects its picker with per-identity caches under
  // ~/.cache/devin/cli; a cache written before a config change keeps the old
  // uid digests and drops the affected entries. Only v6 is rebuilt after a
  // deletion (measured 2026-10-24) and the trigger/timing is unconfirmed, so
  // stale caches are refreshed in place by rewriting the payload through the
  // same augmentation the backend applies.
  // Retirement is only safe once the native catalog is authoritative: while it
  // is still loading or the read failed the Fusion matrix has no leads, so
  // every mirrored combination looks stale — `retire:false` pins the rewrite to
  // additive-only and stored own entries can never be deleted early (measured
  // 2026-10-24: an activation-time check stripped all 150 combos from the cache
  // because installPanel runs before ensureEnabled starts the native sync).
  const check = ({ force = false } = {}) => {
    try {
      if (config().enabled === false) return cliCacheReport;
      const native = readNativeCatalog();
      // Authority is the catalog sync's own verdict (ready with models), not
      // a status-string reading: an empty or unsupported answer is observable
      // but proves nothing about completeness, so it never licenses retirement.
      const retire = native.authoritative === true;
      if (!retire && !cliCacheDeferred) {
        cliCacheDeferred = true;
        log('cli-cache-deferred', { status: native.status });
      } else if (retire) cliCacheDeferred = false;
      const current = catalog();
      const expectedUids = current.models.map(model => model.uid);
      const emittedFusionUids = new Set(Object.keys(current.fusions || {}));
      const knownUids = new Set([...Object.keys(current.routes || {}), ...emittedFusionUids, ...native.models.map(e => e.uid)]);
      // `excludedRoleUids` carries the catalog's family expansion, so a single
      // excluded member retires every sibling uid here exactly as it does in
      // assignment. Hand-built catalogs may lack the field — empty sets keep
      // the old behaviour.
      const excluded = { lead: current.excludedRoleUids?.lead || new Set(), sidekick: current.excludedRoleUids?.sidekick || new Set() };
      const shapeSignature = ownEntriesSignature(current.models);
      const probeShape = ownShapeSignature !== shapeSignature;
      // Explicit hide-list config changes must rewrite the cache once even
      // when the own emission is byte-identical — hidden natives are removed
      // on augment. The signature keeps only valid non-owned configured uids
      // (deduped, sorted); hiddenFusionUids/allowlist jitter never force.
      const hiddenSignature = JSON.stringify([...new Set(
        (Array.isArray(config().hiddenNativeModelUids) ? config().hiddenNativeModelUids : [])
          .filter(uid => typeof uid === 'string' && uid.length > 0 && uid.length <= 256 && !isOwnUid(uid)))].sort());
      const effectiveForce = force || (retire && hiddenNativeSignature !== hiddenSignature);
      const result = refreshStaleCliCaches({ dir: cliCacheDir(), expectedUids, force: effectiveForce, retire, matrixUids: current.matrixUids,
        staleProbe: payload => {
          const fused = staleFusionUids(payload, { emitted: emittedFusionUids, known: knownUids, excluded, fastLeadUids: current.fastLeadUids, nonFastLeadUids: current.nonFastLeadUids });
          return probeShape ? [...fused, ...staleOwnEntries(payload, { models: current.models })] : fused;
        },
        // retireOwn mirrors the readiness gate: while the native catalog is
        // not authoritative the augmenter stays additive-only as well, so an
        // empty emit cannot strip the last own entry early.
        // `preserveUnemitted`/`retireOwn` mirror the readiness gate: while the
        // native catalog is not authoritative the augmenter is additive-only.
        augment: (payload, rpc, report) => augmentCatalog(payload, { rpc, format: { json: false }, catalog: current, retireOwn: retire, preserveUnemitted: !retire, onSkip: report }) });
      // The report is part of panel state, and panel state is deduplicated by
      // its JSON. Restamping `at` on every automatic check made each 3s sync
      // look like a change, so the panel re-rendered forever — killing the
      // focused search box and resetting every list scroll. Record the moment
      // the outcome was established instead, and keep the previous object when
      // the outcome is unchanged (only a manual, forced check always restamps).
      // Byte-equality is the strongest staleness check we have, but if the CLI
      // re-encodes our entries on its own it never converges — probing every
      // signature would mean rewriting two ~1.6 MB payloads every 3 seconds.
      // Each signature is therefore probed exactly once; even a run with
      // write errors stamps the signature (panel reports the failures and the
      // manual force-refresh button remains the remedy). A non-authoritative
      // check (retire=false) never stamps it: that probe is additive-only and
      // must not consume the pending signature before the authoritative run
      // can see the drift.
      if (retire) {
        ownShapeSignature = shapeSignature;
        hiddenNativeSignature = hiddenSignature;
      }
      const summary = { checked: result.checked, refreshed: result.refreshed, details: result.details || [],
        skipped: result.skipped || [], errors: result.errors || [], coverage: result.coverage };
      // backoffMs is a countdown: it changes on every poll even when nothing
      // else did, so it must stay out of the comparison and the skip
      // signature — otherwise a single throttled file restamps the report
      // (and re-logs the skip) every 3 seconds. The report itself keeps it.
      const comparableSkips = skips => (skips || []).map(({ backoffMs, ...skip }) => skip);
      const project = value => ({ checked: value.checked, refreshed: value.refreshed, details: value.details || [],
        skipped: comparableSkips(value.skipped), errors: value.errors, coverage: value.coverage });
      const previous = cliCacheReport && JSON.stringify(project(cliCacheReport));
      if (force || previous !== JSON.stringify(project(summary))) cliCacheReport = { at: new Date().toISOString(), ...summary };
      if (result.refreshed.length) log('cli-cache-refreshed', { files: result.refreshed, details: result.details, force: effectiveForce });
      const skips = result.skipped || [];
      const signature = JSON.stringify(comparableSkips(skips));
      if (signature !== skipSignature) {
        skipSignature = signature;
        for (const skip of skips) log('cli-cache-skip', { name: skip.name, reason: skip.reason,
          ...(typeof skip.missing === 'number' ? { missing: skip.missing, stale: skip.stale } : {}),
          ...(typeof skip.backoffMs === 'number' ? { backoffMs: skip.backoffMs } : {}) });
      }
      for (const error of result.errors || []) log('cli-cache-write-error', { name: error.name, code: error.code });
    } catch (error) { log('cli-cache-check-failed', { code: error?.code || 'unknown' }); }
    return cliCacheReport;
  };
  const changed = () => check();
  // Manual counterpart of the automatic check: the panel button exists so a
  // user whose picker looks stale can force the rewrite now instead of waiting
  // for the next config change or native sync. It is forced because the
  // automatic check only sees uid presence, while a payload can be complete and
  // still carry out-of-date entries (a changed dimension shape, a stale
  // label) — exactly the case the button is for.
  const refresh = async () => {
    const report = check({ force: true });
    await publish();
    return report;
  };
  const report = () => cliCacheReport;
  const diagnostics = () => ({ ownShapeSignature, hiddenNativeSignature, deferred: cliCacheDeferred });
  return { check, changed, refresh, report, diagnostics };
}

module.exports = { createCacheSync };
