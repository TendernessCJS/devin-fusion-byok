'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createBackendWatchdog } = require('../src/runtime/host/backend-watchdog.cjs');
const { rootIdentity } = require('../src/runtime/contract.cjs');

const root = '/tmp/watchdog-fixture-root';
const service = rootIdentity(root).service;
const rootId = rootIdentity(root).rootId;

function fixture({ probeResults = [], ensureError = null, intervalMs = 20000, restartCooldownMs = 30000, restartTimeoutMs } = {}) {
  const events = [];
  const calls = { fetch: 0, ensure: 0, scheduled: [] };
  let clock = 100000;
  const queue = [...probeResults];
  const state = { ensureImpl: null };
  const fetchImpl = async () => {
    calls.fetch += 1;
    const next = queue.length ? queue.shift() : { ok: true };
    if (next.error) {
      const error = new Error('probe failed');
      if (next.code) error.code = next.code;
      if (next.name) error.name = next.name;
      throw error;
    }
    return { ok: next.ok !== false, json: async () => {
      const ready = { proxyProtocol: 1, upstreamProtocol: 2, upstreamReady: next.upstreamCold !== true };
      if (next.mismatch === 'service') return { service: 'other', rootId, proxyReady: true, ...ready };
      if (next.mismatch === 'root') return { service, rootId: 'foreign-root', proxyReady: true, ...ready };
      return { service, rootId, proxyReady: next.proxyCold === true ? false : true, ...ready };
    } };
  };
  const ensure = async options => { calls.ensure += 1; calls.ensureOptions = options;
    if (ensureError) { const error = new Error('spawn failed'); error.code = ensureError; throw error; }
    if (state.ensureImpl) return state.ensureImpl(options); };
  const schedule = (fn, ms) => { calls.scheduled.push(ms); return { unref() {} }; };
  const unschedule = () => {};
  const watchdog = createBackendWatchdog({ root, extensionPath: '/tmp/ext', log: (event, data) => events.push([event, data]),
    intervalMs, restartCooldownMs, restartTimeoutMs, ensure, fetchImpl, now: () => clock, schedule, unschedule });
  const api = { watchdog, events, calls, advance: ms => { clock += ms; }, setClock: value => { clock = value; },
    setEnsureImpl: fn => { state.ensureImpl = fn; } };
  state.ensureImpl = null;
  return api;
}

test('a single failure logs a miss and does not restart', async () => {
  const { watchdog, events, calls } = fixture({ probeResults: [{ error: true, code: 'ECONNREFUSED' }] });
  await watchdog.check();
  assert.equal(calls.ensure, 0);
  const misses = events.filter(([event]) => event === 'backend-watchdog-miss');
  assert.equal(misses.length, 1);
  assert.deepEqual(misses[0][1], { failures: 1, code: 'ECONNREFUSED', phase: 'connect' });
  assert.equal(watchdog.diagnostics().failures, 1);
});

test('two consecutive failures trigger exactly one restart and the cooldown throttles the third', async () => {
  const { watchdog, events, calls } = fixture({ probeResults: [{ error: true }, { error: true }, { error: true }, { error: true }] });
  await watchdog.check();
  await watchdog.check();
  assert.equal(calls.ensure, 1, 'the second consecutive miss restarts once');
  assert.ok(events.some(([event]) => event === 'backend-watchdog-restart'));
  assert.ok(events.some(([event, data]) => event === 'backend-watchdog-restart-result' && data.ok === true));
  assert.equal(watchdog.diagnostics().failures, 0, 'a successful restart resets the streak');
  // The restart reset the streak, so the next miss is only the first of a new
  // streak — but a restart that just happened must also throttle the next
  // attempt once a new streak builds: force two more misses inside cooldown.
  await watchdog.check();
  await watchdog.check();
  assert.equal(calls.ensure, 1, 'the cooldown window blocks the second restart');
  assert.ok(events.some(([event]) => event === 'backend-watchdog-restart-throttled'));
});

test('a healthy probe after failures logs recovered and resets the streak', async () => {
  const { watchdog, events, calls } = fixture({ probeResults: [{ error: true }, { ok: true }] });
  await watchdog.check();
  await watchdog.check();
  assert.equal(calls.ensure, 0);
  const recovered = events.find(([event]) => event === 'backend-watchdog-recovered');
  assert.ok(recovered, 'recovery is logged');
  assert.deepEqual(recovered[1], { failures: 1 });
  assert.equal(watchdog.diagnostics().failures, 0);
  assert.ok(watchdog.diagnostics().lastOkAt > 0);
});

test('a restart failure is logged with ok false and never rejects check()', async () => {
  const { watchdog, events, calls } = fixture({ probeResults: [{ error: true }, { error: true }], ensureError: 'ENOENT' });
  await watchdog.check();
  await assert.doesNotReject(() => watchdog.check());
  assert.equal(calls.ensure, 1);
  const result = events.find(([event]) => event === 'backend-watchdog-restart-result');
  assert.deepEqual(result[1], { ok: false, reason: 'ENOENT' });
  assert.equal(watchdog.diagnostics().failures, 2, 'the streak is kept so the cooldown governs the next attempt');
});

test('a tick gap beyond twice the interval logs loop-stall with the measured gap', async () => {
  const { watchdog, events, advance } = fixture({ intervalMs: 100 });
  await watchdog.check();
  advance(250);
  await watchdog.check();
  const stall = events.find(([event]) => event === 'loop-stall');
  assert.ok(stall, 'the stall is logged');
  assert.equal(stall[1].gapMs, 250);
});

test('stop() prevents any further probing', async () => {
  const { watchdog, calls } = fixture();
  watchdog.stop();
  await watchdog.check();
  assert.equal(calls.fetch, 0, 'a stopped watchdog never probes');
});

test('start() is idempotent and never probes immediately', async () => {
  const { watchdog, calls } = fixture();
  watchdog.start();
  watchdog.start();
  assert.equal(calls.scheduled.length, 1, 'two starts register a single timer');
  assert.equal(calls.scheduled[0], 20000);
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(calls.fetch, 0, 'start does not probe right away');
});

test('a service mismatch counts as a probe failure', async () => {
  const { watchdog, events } = fixture({ probeResults: [{ mismatch: 'service' }] });
  await watchdog.check();
  const miss = events.find(([event]) => event === 'backend-watchdog-miss');
  assert.ok(miss, 'a foreign service on the port is not health');
  assert.equal(miss[1].failures, 1);
});

test('a missing ensure disables the watchdog instead of crashing', async () => {
  const events = [];
  let fetched = 0;
  const watchdog = createBackendWatchdog({ root, extensionPath: '/tmp/ext', log: (event, data) => events.push([event, data]),
    fetchImpl: async () => { fetched += 1; return { ok: true, json: async () => ({ service, rootId, proxyReady: true, upstreamProtocol: 2, upstreamReady: true }) }; } });
  watchdog.start();
  await watchdog.check();
  assert.equal(fetched, 0, 'no probing without an ensure path');
  const disabled = events.filter(([event]) => event === 'backend-watchdog-disabled');
  assert.equal(disabled.length, 1, 'the refusal is logged exactly once');
  assert.deepEqual(disabled[0][1], { reason: 'no-ensure' });
});

test('miss phases distinguish timeout, connect, http and identity failures', async () => {
  const scenarios = [
    [{ error: true, name: 'TimeoutError' }, 'timeout'],
    [{ error: true, code: 'ECONNRESET' }, 'connect'],
    [{ ok: false }, 'http'],
    [{ mismatch: 'service' }, 'identity'],
  ];
  for (const [probe, expected] of scenarios) {
    const { watchdog, events } = fixture({ probeResults: [probe] });
    await watchdog.check();
    const miss = events.find(([event]) => event === 'backend-watchdog-miss');
    assert.ok(miss, 'a miss is logged for ' + expected);
    assert.equal(miss[1].phase, expected);
    assert.equal(typeof miss[1].code, 'string');
  }
});

test('stop() aborts an in-flight restart and no restart-result is logged afterwards', async () => {
  const f = fixture({ probeResults: [{ error: true }, { error: true }] });
  f.setEnsureImpl(options => new Promise((resolve, reject) => {
    options.signal.addEventListener('abort', () => { const error = new Error('cancelled'); error.code = 'cancelled'; reject(error); });
  }));
  await f.watchdog.check();
  const pending = f.watchdog.check();
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(f.calls.ensure, 1, 'the restart is in flight');
  f.watchdog.stop();
  await pending;
  assert.equal(f.calls.ensureOptions.signal.aborted, true, 'stop aborts the ensure signal');
  assert.ok(!f.events.some(([event]) => event === 'backend-watchdog-restart-result'),
    'a stopped watchdog writes no restart result');
});

test('restartTimeoutMs aborts a stuck restart attempt', async () => {
  const f = fixture({ probeResults: [{ error: true }, { error: true }], restartTimeoutMs: 20 });
  f.setEnsureImpl(options => new Promise((resolve, reject) => {
    options.signal.addEventListener('abort', () => { const error = new Error('cancelled'); error.code = 'cancelled'; reject(error); });
  }));
  await f.watchdog.check();
  await f.watchdog.check();
  assert.equal(f.calls.ensure, 1);
  assert.equal(f.calls.ensureOptions.signal.aborted, true, 'the bounded wait aborts the signal');
  const result = f.events.find(([event]) => event === 'backend-watchdog-restart-result');
  assert.ok(result, 'the bounded restart still settles');
  assert.deepEqual(result[1], { ok: false, reason: 'cancelled' });
});

test('a same-service response from a foreign root is an identity miss', async () => {
  const { watchdog, events } = fixture({ probeResults: [{ mismatch: 'root' }] });
  await watchdog.check();
  const miss = events.find(([event]) => event === 'backend-watchdog-miss');
  assert.ok(miss, 'another storage owning the port is not health');
  assert.equal(miss[1].phase, 'identity');
});

test('a proxy-cold backend is a proxy miss even when identity matches', async () => {
  const { watchdog, events } = fixture({ probeResults: [{ proxyCold: true }] });
  await watchdog.check();
  const miss = events.find(([event]) => event === 'backend-watchdog-miss');
  assert.ok(miss, 'a backend without a synced policy cannot serve');
  assert.equal(miss[1].phase, 'proxy');
});

test('an upstream-cold backend is an upstream miss even when proxy readiness is true', async () => {
  const { watchdog, events, calls } = fixture({ probeResults: [{ upstreamCold: true }, { upstreamCold: true }, { ok: true }] });
  await watchdog.check();
  await watchdog.check();
  assert.equal(calls.ensure, 1, 'the second consecutive upstream miss starts one bounded recovery');
  const misses = events.filter(([event, data]) => event === 'backend-watchdog-miss' && data.phase === 'upstream');
  assert.equal(misses.length, 2);
  await watchdog.check();
  assert.equal(calls.ensure, 1, 'a healthy probe after recovery does not restart again');
});

test('a healthy-looking response after a failed recovery still retries instead of adopting the backend', async () => {
  const f = fixture({ probeResults: [{ error: true }, { error: true }, { ok: true }, { ok: true }], ensureError: 'spawn_failed' });
  const { watchdog, events, calls } = f;
  await watchdog.check();
  await watchdog.check();
  assert.equal(calls.ensure, 1, 'the first recovery attempt ran');
  assert.ok(events.some(([event, data]) => event === 'backend-watchdog-restart-result' && data.ok === false));
  await watchdog.check();
  const proxyMiss = events.filter(([event, data]) => event === 'backend-watchdog-miss' && data.phase === 'proxy');
  assert.ok(proxyMiss.length >= 1, 'the unrecovered backend is never adopted as healthy');
  assert.ok(!events.some(([event]) => event === 'backend-watchdog-recovered'), 'no recovery is logged for a bootstrap that failed');
  assert.equal(calls.ensure, 1, 'the cooldown still governs the retry');
  f.advance(31000);
  await watchdog.check();
  assert.equal(calls.ensure, 2, 'the pending recovery retries once the cooldown elapses despite healthy-looking answers');
});
