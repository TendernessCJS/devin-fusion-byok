'use strict';

// Unit tests for the unified ACP injection registry in acp-hook.cjs. Fake
// layers tag their wrappers so the observable call order on a connector can be
// asserted; no real instrumentation module is loaded.

const test = require('node:test');
const assert = require('node:assert/strict');
const { createAcpRegistry } = require('../src/runtime/host/acp-hook.cjs');

function fixture() {
  const events = [];
  const api = {
    registerConnection(connector) {
      events.push('register');
      return { dispose() { events.push('native-dispose'); } };
    },
  };
  const originalRegister = api.registerConnection;
  const connector = { sendRequest() { events.push('native'); return 'result'; } };
  const originalSend = connector.sendRequest;

  // A fake layer wraps connector.sendRequest and tags each call. Once its
  // registry handle reports !attached the wrapper turns pass-through, mirroring
  // the real modules' own disposed flags.
  function layer(id, priority) {
    let handle;
    const wrappers = new Map();
    handle = createAcpRegistry(api).addLayer({
      id, priority,
      attach(target) {
        const prev = target.sendRequest;
        const status = () => handle.status().attached;
        const wrapper = function (...args) {
          if (status()) events.push(id);
          return prev.apply(this, args);
        };
        wrappers.set(target, { prev, wrapper });
        target.sendRequest = wrapper;
        events.push(`attach:${id}`);
        return target;
      },
      detach(target) {
        const record = wrappers.get(target);
        if (!record) return;
        events.push(`detach:${id}`);
        if (target.sendRequest === record.wrapper) target.sendRequest = record.prev;
        else delete target.sendRequest;
        wrappers.delete(target);
      },
    });
    return handle;
  }

  return { api, connector, events, originalRegister, originalSend, layer };
}

test('connector wrap order follows priority regardless of layer install order', () => {
  for (const order of [['goal-continue', 'auto-continue', 'acp-observer'],
                       ['acp-observer', 'auto-continue', 'goal-continue']]) {
    const f = fixture();
    const priority = { 'auto-continue': 10, 'goal-continue': 20, 'acp-observer': 30 };
    for (const id of order) f.layer(id, priority[id]);
    f.api.registerConnection(f.connector);
    f.events.length = 0;
    assert.equal(f.connector.sendRequest({}), 'result');
    assert.deepEqual(f.events, ['acp-observer', 'goal-continue', 'auto-continue', 'native']);
  }
});

test('removing a buried layer makes it pass-through and drains it when it reaches the top', () => {
  const f = fixture();
  const auto = f.layer('auto-continue', 10);
  const goal = f.layer('goal-continue', 20);
  const observer = f.layer('acp-observer', 30);
  f.api.registerConnection(f.connector);

  // auto-continue is innermost; removing it cannot detach physically yet.
  auto.remove();
  f.events.length = 0;
  f.connector.sendRequest({});
  assert.deepEqual(f.events, ['acp-observer', 'goal-continue', 'native']);
  assert.equal(f.api.registerConnection === f.originalRegister, false);

  observer.remove();
  assert.deepEqual(f.events.filter(e => e.startsWith('detach:')), ['detach:acp-observer']);
  f.events.length = 0;
  f.connector.sendRequest({});
  assert.deepEqual(f.events, ['goal-continue', 'native']);

  goal.remove();
  assert.deepEqual(f.events.filter(e => e.startsWith('detach:')), ['detach:goal-continue', 'detach:auto-continue']);
  assert.equal(f.connector.sendRequest, f.originalSend);
  assert.equal(f.api.registerConnection, f.originalRegister);
});

test('duplicate layer ids are rejected and remove is idempotent', () => {
  const f = fixture();
  const handle = f.layer('goal-continue', 20);
  assert.throws(() => f.layer('goal-continue', 99), /Duplicate ACP injection layer id/);
  f.api.registerConnection(f.connector);
  handle.remove();
  assert.doesNotThrow(() => handle.remove());
  assert.equal(f.connector.sendRequest, f.originalSend);
  assert.equal(f.api.registerConnection, f.originalRegister);
});

test('a layer whose attach throws neither blocks registration nor participates in detach', () => {
  const f = fixture();
  const registry = createAcpRegistry(f.api);
  registry.addLayer({ id: 'broken', priority: 5,
    attach() { throw new Error('attach failure'); },
    detach() { f.events.push('detach:broken'); } });
  f.layer('acp-observer', 30);
  const registration = f.api.registerConnection(f.connector);
  assert.equal(typeof registration.dispose, 'function');
  f.events.length = 0;
  registration.dispose();
  assert.deepEqual(f.events, ['detach:acp-observer', 'native-dispose']);
  assert.equal(f.connector.sendRequest, f.originalSend);
});

test('registration dispose detaches the connector layers in reverse attach order first', () => {
  const f = fixture();
  f.layer('auto-continue', 10);
  f.layer('goal-continue', 20);
  f.layer('acp-observer', 30);
  const registration = f.api.registerConnection(f.connector);
  f.events.length = 0;
  registration.dispose();
  assert.deepEqual(f.events, ['detach:acp-observer', 'detach:goal-continue', 'detach:auto-continue', 'native-dispose']);
  assert.equal(f.connector.sendRequest, f.originalSend);
});

test('a third-party wrapper on top of a fully removed registry stays resident without recursion', () => {
  const f = fixture();
  const first = f.layer('goal-continue', 20);
  f.api.registerConnection(f.connector);

  // Foreign override that chains into our wrapper, as real extensions do.
  const registry = createAcpRegistry(f.api);
  assert.equal(registry.shadowed(), false);
  const foreignCalls = [];
  const ours = f.api.registerConnection;
  const foreign = function (...args) { foreignCalls.push(args[0]); return ours.apply(this, args); };
  f.api.registerConnection = foreign;
  assert.equal(registry.shadowed(), true);
  first.remove();
  assert.equal(f.api.registerConnection, foreign);
  assert.equal(registry.shadowed(), true);

  // Re-adding a layer must not re-wrap: our registerConnection stays buried
  // under the foreign one and keeps attaching layers to new connectors.
  const second = f.layer('acp-observer', 30);
  const originalSend = function () { return 'ok'; };
  const other = { sendRequest: originalSend };
  f.api.registerConnection(other);
  assert.equal(foreignCalls.length, 1);
  assert.equal(f.events.filter(e => e === 'attach:acp-observer').length, 1);
  assert.notEqual(other.sendRequest, originalSend);
  assert.equal(second.status().connectors, 1);
  assert.equal(second.status().attached, true);
  assert.deepEqual(createAcpRegistry(f.api).inspect(),
    [{ id: 'acp-observer', priority: 30, connectors: 1, attached: true }]);
  second.remove();
});

test('shadowed reports false while our wrapper stays on top or is fully removed', () => {
  const f = fixture();
  const registry = createAcpRegistry(f.api);
  assert.equal(registry.shadowed(), false, 'no layers installed yet');
  const layer = f.layer('goal-continue', 20);
  f.api.registerConnection(f.connector);
  assert.equal(registry.shadowed(), false);
  layer.remove();
  assert.equal(registry.shadowed(), false, 'our wrapper was uninstalled cleanly');
  assert.equal(f.api.registerConnection, f.originalRegister);
});

test('a logger passed to a later createAcpRegistry call still receives the shadowed report once', () => {
  const f = fixture();
  // Production order: goal/auto create the registry first without a logger,
  // then the observer supplies one.
  createAcpRegistry(f.api);
  const events = [];
  const registry = createAcpRegistry(f.api, { log: event => events.push(event) });
  assert.equal(registry.addLogger('not a function'), undefined);
  const layer = f.layer('goal-continue', 20);
  f.api.registerConnection(f.connector);
  const ours = f.api.registerConnection;
  f.api.registerConnection = function (...args) { return ours.apply(this, args); };
  layer.remove();
  assert.deepEqual(events, ['acp-registry-shadowed']);
  // A second shadowing path must not re-report.
  const again = f.layer('acp-observer', 30);
  const stillOurs = f.api.registerConnection;
  f.api.registerConnection = function (...args) { return stillOurs.apply(this, args); };
  again.remove();
  assert.deepEqual(events, ['acp-registry-shadowed']);
});

test('inspect reports layer priority, activity and connector counts', () => {
  const f = fixture();
  f.layer('auto-continue', 10);
  f.layer('acp-observer', 30);
  assert.deepEqual(createAcpRegistry(f.api).inspect(), [
    { id: 'auto-continue', priority: 10, connectors: 0, attached: true },
    { id: 'acp-observer', priority: 30, connectors: 0, attached: true },
  ]);
});

test('missing attach after the grace window is reported once', () => {
  const f = fixture();
  const logs = [];
  let probe;
  const scheduler = { setTimeout(fn, ms) { probe = { fn, ms }; return { unref() {} }; } };
  const registry = createAcpRegistry(f.api, {
    log: (event, data) => logs.push({ event, data }), scheduler });
  registry.addLayer({ id: 'silent', priority: 5, attach() { return null; }, detach() {} });
  assert.equal(probe.ms, 30000);
  probe.fn();
  assert.equal(logs.length, 1);
  assert.equal(logs[0].event, 'acp-attach-missing');
  assert.equal(logs[0].data.graceMs, 30000);
});

test('a connector attached before the probe fires does not report, even after it detaches', () => {
  const f = fixture();
  const logs = [];
  let probe;
  const scheduler = { setTimeout(fn, ms) { probe = { fn, ms }; return { unref() {} }; } };
  createAcpRegistry(f.api, { log: (event, data) => logs.push({ event, data }), scheduler });
  f.layer('goal-continue', 20);
  f.api.registerConnection(f.connector).dispose();
  probe.fn();
  assert.equal(logs.filter(entry => entry.event === 'acp-attach-missing').length, 0);
});

test('an activation without its own attachment reports even when a previous activation attached', () => {
  const f = fixture();
  const logs = [];
  const probes = [];
  const scheduler = { setTimeout(fn, ms) { probes.push({ fn, ms }); return { unref() {} }; } };
  const registry = createAcpRegistry(f.api, { log: (event, data) => logs.push({ event, data }), scheduler });

  const first = registry.addLayer({ id: 'first-active', attach(target) { return target; }, detach() {} });
  assert.equal(probes.length, 1);
  f.api.registerConnection(f.connector);
  first.remove();
  assert.equal(f.api.registerConnection, f.originalRegister);

  const second = registry.addLayer({ id: 'second-silent', attach() { return null; }, detach() {} });
  assert.equal(probes.length, 2, 'the next activation arms a fresh probe');
  probes[1].fn();
  assert.equal(logs.filter(entry => entry.event === 'acp-attach-missing').length, 1);
  probes[0].fn();
  assert.equal(logs.filter(entry => entry.event === 'acp-attach-missing').length, 1,
    'the stale probe from the removed activation stays inert');
  second.remove();
});

test('an attachment after the current activation baseline suppresses its probe', () => {
  const f = fixture();
  const logs = [];
  const probes = [];
  const scheduler = { setTimeout(fn, ms) { probes.push({ fn, ms }); return { unref() {} }; } };
  const registry = createAcpRegistry(f.api, { log: (event, data) => logs.push({ event, data }), scheduler });
  const layer = registry.addLayer({ id: 'current-active', attach(target) { return target; }, detach() {} });
  f.api.registerConnection(f.connector);
  probes[0].fn();
  assert.equal(logs.filter(entry => entry.event === 'acp-attach-missing').length, 0);
  layer.remove();
});

test('a native registration throw after attach is rolled back and never counts as an attachment', () => {
  const events = [], logs = [], probes = [];
  const nativeError = new Error('native registration failure');
  const api = { registerConnection() { events.push('register'); throw nativeError; } };
  const scheduler = { setTimeout(fn, ms) { probes.push({ fn, ms }); return { unref() {} }; } };
  const registry = createAcpRegistry(api, { log: (event, data) => logs.push({ event, data }), scheduler });
  let registered = 0;
  registry.addLayer({ id: 'candidate', priority: 5,
    attach(target) { events.push('attach'); return target; },
    detach() { events.push('detach'); },
    registered() { registered++; } });
  const connector = { sendRequest() {} };
  assert.throws(() => api.registerConnection(connector), error => error === nativeError);
  assert.deepEqual(events, ['attach', 'register', 'detach']);
  assert.equal(registered, 0);
  assert.equal(registry.everAttached(), false);
  assert.equal(probes.length, 1);
  probes[0].fn();
  assert.deepEqual(logs.map(entry => entry.event), ['acp-attach-missing'],
    'the zero attachment count leaves the missing-attach guard armed');
});

test('updateConnection dispatches to layer update hooks and unwrap restores it', () => {
  const events = [];
  const api = {
    registerConnection() { return { dispose() {} }; },
    updateConnection(target, change) { events.push(['native-update', target, change.status]); return 'updated'; },
  };
  const originalUpdate = api.updateConnection;
  const registry = createAcpRegistry(api);
  const updates = [];
  const layer = registry.addLayer({ id: 'remote-aware', priority: 5,
    attach() { return null; }, detach() {},
    update(target, change) { updates.push([target, change.status]); } });
  assert.notEqual(api.updateConnection, originalUpdate, 'the registry wraps updateConnection alongside registerConnection');
  assert.equal(api.updateConnection('conn-a', { status: 'disconnected' }), 'updated',
    'the native result passes through untouched');
  assert.deepEqual(events, [['native-update', 'conn-a', 'disconnected']]);
  assert.deepEqual(updates, [['conn-a', 'disconnected']], 'the layer update sees target and change');
  layer.remove();
  assert.equal(api.updateConnection, originalUpdate, 'unwrapping the last layer restores updateConnection');
  api.updateConnection('conn-b', { status: 'disconnected' });
  assert.deepEqual(updates.length, 1, 'a removed layer stops receiving updates');
});

test('removing and re-adding the last layer restores then re-wraps updateConnection', () => {
  const api = {
    registerConnection() { return { dispose() {} }; },
    updateConnection() {},
  };
  const originalUpdate = api.updateConnection;
  const registry = createAcpRegistry(api);
  const makeLayer = id => registry.addLayer({ id, attach() { return null; }, detach() {} });
  const first = makeLayer('remote-aware');
  assert.notEqual(api.updateConnection, originalUpdate);
  first.remove();
  assert.equal(api.updateConnection, originalUpdate, 'remove restores the original updateConnection');
  const second = makeLayer('remote-aware');
  assert.notEqual(api.updateConnection, originalUpdate, 're-adding a layer re-wraps updateConnection');
  second.remove();
  assert.equal(api.updateConnection, originalUpdate);
});

test('an api without updateConnection installs and unwraps unchanged', () => {
  const f = fixture();
  const layer = createAcpRegistry(f.api).addLayer({ id: 'plain', priority: 5,
    attach() { return null; }, detach() {} });
  assert.equal(f.api.updateConnection, undefined);
  layer.remove();
  assert.equal(f.api.registerConnection, f.originalRegister);
});

test('a foreign updateConnection wrapper over ours is preserved and never recurses after re-wrap', () => {
  const events = [];
  const api = {
    registerConnection() { return { dispose() {} }; },
    updateConnection() { events.push('native'); return 'native-result'; },
  };
  const registry = createAcpRegistry(api);
  const updates = [];
  const first = registry.addLayer({ id: 'one', priority: 5,
    attach() { return null; }, detach() {},
    update() { updates.push('one'); } });
  const ours = api.updateConnection;
  api.updateConnection = function (...args) { events.push('foreign'); return ours.apply(this, args); };
  const foreign = api.updateConnection;
  first.remove();
  assert.equal(api.updateConnection, foreign, 'unwrap leaves the foreign wrapper (and our buried one) alone');
  const second = registry.addLayer({ id: 'two', priority: 5,
    attach() { return null; }, detach() {},
    update() { updates.push('two'); } });
  assert.equal(api.updateConnection, foreign, 're-wrapping never clobbers or re-wraps the foreign chain');
  assert.equal(api.updateConnection('conn', { status: 'disconnected' }), 'native-result');
  assert.deepEqual(events, ['foreign', 'native'], 'the chain reaches the native method exactly once');
  assert.deepEqual(updates, ['two'], 'only the live layer receives the update');
  second.remove();
});
