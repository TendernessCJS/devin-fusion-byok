'use strict';
// Host-side watchdog for the detached backend process. The 2026-12-09 outage
// showed the gap: when the backend truly dies (not the egress fault that
// motivated it — the process itself) nothing in the host notices or restarts
// it; only a manual reload recovers. The watchdog probes /health on a slow
// interval, restarts through the same ensureBackend path activation uses, and
// is throttled so a backend that cannot stay up is not spawn-looped. It also
// doubles as the event-loop stall witness: a gap beyond two intervals means
// the host itself was frozen, which otherwise leaves no trace in the log.
// `ensure` is a required injection: runtime/host must not depend upwards on
// activation, so the wiring layer passes ensureBackend in. The restart attempt
// is bounded by restartTimeoutMs through an AbortController — ensureBackend
// waits without a cap while the old backend is busy, and an unbounded await
// would silently kill the watchdog itself because the probing gate short-
// circuits every later check. stop() aborts that controller so a teardown
// never leaves a restart writing results into the log afterwards.
// Logs carry codes, phases and counts only — never payloads or credentials.
const { rootIdentity } = require('../contract.cjs');
const { PORT } = require('../port.cjs');
const { UPSTREAM_PROTOCOL } = require('../upstream-origin.cjs');

function createBackendWatchdog({ root, extensionPath, log = () => {}, port = PORT, intervalMs = 20000,
  probeTimeoutMs = 1500, restartCooldownMs = 30000, restartTimeoutMs = 15000, ensure, fetchImpl = fetch, now = Date.now,
  schedule = setInterval, unschedule = clearInterval }) {
  let failures = 0, lastOkAt = 0, lastRestartAt = 0, lastTickAt = 0;
  let timer = null, stopped = false, probing = false, controller = null, disabledLogged = false;
  // A recovery that started but never confirmed both bootstrap pushes must not
  // be adopted just because the process answers /health: the backend is
  // proxy-cold (or misrouted) until the recovery chain fulfils.
  let needsRecovery = false;
  const { service, rootId } = rootIdentity(root);
  const noEnsure = typeof ensure !== 'function';
  const logDisabled = () => {
    if (disabledLogged) return;
    disabledLogged = true;
    try { log('backend-watchdog-disabled', { reason: 'no-ensure' }); } catch {}
  };
  async function check() {
    if (stopped || probing) return;
    if (noEnsure) { logDisabled(); return; }
    const tick = now();
    if (lastTickAt && tick - lastTickAt > intervalMs * 2) {
      try { log('loop-stall', { gapMs: tick - lastTickAt }); } catch {}
    }
    lastTickAt = tick;
    probing = true;
    try {
      let health = null, code = 'probe_failed', phase = 'probe_failed';
      try {
        const response = await fetchImpl(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(probeTimeoutMs), redirect: 'error' });
        if (stopped) return;
        if (response?.ok) {
          health = await response.json().catch(() => null);
          if (stopped) return;
          if (!health) { phase = 'probe_failed'; }
          else if (health.service !== service || health.rootId !== rootId) phase = 'identity';
          else if (health.upstreamProtocol !== UPSTREAM_PROTOCOL || health.upstreamReady !== true) phase = 'upstream';
          else if (health.proxyReady !== true || needsRecovery) phase = 'proxy';
        } else {
          phase = 'http';
        }
      } catch (error) {
        if (stopped) return;
        if (error?.name === 'AbortError' || error?.name === 'TimeoutError') phase = 'timeout';
        else {
          const errno = typeof error?.cause?.code === 'string' ? error.cause.code
            : typeof error?.code === 'string' ? error.code : null;
          if (errno) { phase = 'connect'; code = errno; }
        }
      }
      if (health && health.service === service && health.rootId === rootId && health.proxyReady === true &&
        health.upstreamProtocol === UPSTREAM_PROTOCOL && health.upstreamReady === true && !needsRecovery) {
        if (failures > 0) try { log('backend-watchdog-recovered', { failures }); } catch {}
        failures = 0;
        lastOkAt = now();
        return;
      }
      failures += 1;
      try { log('backend-watchdog-miss', { failures, code, phase }); } catch {}
      if (failures < 2) return;
      if (now() - lastRestartAt < restartCooldownMs) {
        try { log('backend-watchdog-restart-throttled', { failures }); } catch {}
        return;
      }
      if (stopped) return;
      lastRestartAt = now();
      try { log('backend-watchdog-restart'); } catch {}
      controller = new AbortController();
      const timeoutTimer = setTimeout(() => controller?.abort(), restartTimeoutMs);
      timeoutTimer?.unref?.();
      needsRecovery = true;
      try {
        await ensure({ root, extensionPath, log, port, signal: controller.signal });
        if (stopped) return;
        // An aborted controller means the bounded wait gave up on the
        // bootstrap — the backend may be up but it is not configured, so this
        // is a failed recovery, never a success, and the flag stays set.
        if (controller.signal.aborted) throw Object.assign(new Error('aborted'), { code: 'cancelled' });
        needsRecovery = false;
        try { log('backend-watchdog-restart-result', { ok: true }); } catch {}
        failures = 0;
      } catch (error) {
        if (stopped) return;
        try { log('backend-watchdog-restart-result', { ok: false, reason: typeof error?.code === 'string' ? error.code : 'unknown' }); } catch {}
      } finally {
        clearTimeout(timeoutTimer);
        controller = null;
      }
    } catch {} finally { probing = false; }
  }
  return {
    start() {
      if (timer || stopped) return;
      if (noEnsure) { logDisabled(); return; }
      timer = schedule(() => { void check(); }, intervalMs);
      timer?.unref?.();
    },
    stop() {
      stopped = true;
      try { controller?.abort(); } catch {}
      if (timer) { try { unschedule(timer); } catch {} timer = null; }
    },
    check,
    diagnostics() { return { failures, lastOkAt, lastRestartAt }; },
  };
}

module.exports = { createBackendWatchdog };
