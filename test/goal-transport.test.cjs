'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../src/goal/continue-hook.cjs'), 'utf8');
const NATIVE_MAIN = '/Applications/Devin.app/Contents/Resources/app/extensions/windsurf/dist/extension.js';

function fixture() {
  const logs = [];
  const registrations = [], registration = { dispose() {} };
  const api = { registerConnection(...args) { registrations.push({ thisArg: this, args }); return registration; } };
  const original = api.registerConnection;
  const createRequire = () => modName => {
    assert.equal(modName, 'vscode');
    return { windsurfAcp: api, CancellationToken: { None: Symbol('None') } };
  };
  const module = { exports: {} };
  vm.runInNewContext(source, {
    module, exports: module.exports, setTimeout, clearTimeout,
    require(name) {
      if (name === 'node:crypto') return require('node:crypto');
      if (name === 'node:module') return { createRequire };
      if (name === '../runtime/host/acp-hook.cjs') {
        const hook = { exports: {} };
        vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../src/runtime/host/acp-hook.cjs'), 'utf8'),
          { module: hook, exports: hook.exports, require: () => ({ createRequire }) }, { filename: 'acp-hook.cjs' });
        return hook.exports;
      }
      // goal/continue-hook.cjs reads its UI copy (command description, labels) from the string table.
      if (name === '../i18n/index.cjs') return require('../src/i18n/index.cjs');
      assert.fail('unexpected require ' + name);
    }
  }, { filename: 'goal/continue-hook.cjs' });
  return { api, original, logs, registrations, registration, install: options => module.exports.installGoalContinue({ nativeMainPath: NATIVE_MAIN, log: (e, d) => logs.push({ e, d }), ...options }) };
}
function connector(overrides = {}) {
  return {
    agentId: 'devin-cli', bundled: true, location: { kind: 'local' }, protocolVersion: 2,
    sent: [], forwards: [], statuses: [],
    sendRequest(request) { this.sent.push(request); return Promise.resolve({}); },
    forwardClientRequest(request) { this.forwards.push(request); return 'fwd'; },
    setStatus(status) { this.statuses.push(status); },
    ...overrides
  };
}
const ids = entries => Array.from(entries, entry => entry.sessionId).sort();
const tick = () => new Promise(resolve => setImmediate(resolve));
const idle = (sessionId, extra = {}) => ({
  method: 'session/update',
  params: { sessionId, update: { sessionUpdate: 'state_update', state: 'idle', ...extra } }
});
const running = sessionId => ({ method: 'session/update', params: { sessionId, update: { sessionUpdate: 'state_update', state: 'running' } } });

test('sessions are discovered from new/load/resume and from outgoing prompts', async t => {
  const f = fixture();
  const handle = f.install({ isEnabled: () => true });
  t.after(() => handle.dispose());
  const a = connector(), b = connector(), c = connector({ sendRequest(request) { this.sent.push(request); return Promise.resolve({ sessionId: 'resumed' }); } });
  f.api.registerConnection(a); f.api.registerConnection(b); f.api.registerConnection(c);

  await a.sendRequest({ method: 'session/new', params: { sessionId: 'created' } });
  await b.sendRequest({ method: 'session/load', params: { sessionId: 'loaded' } });
  await c.sendRequest({ method: 'session/resume', params: {} });

  assert.deepEqual(ids(handle.sessions()), ['created', 'loaded', 'resumed']);
  await a.sendRequest({ method: 'session/prompt', params: { sessionId: 'prompted' } });
  assert.ok(handle.sessions().some(s => s.sessionId === 'prompted'));
});

test('session titles follow metadata without changing readiness or accepting subagent titles', t => {
  const f = fixture(), handle = f.install({ isEnabled: () => true });
  t.after(() => handle.dispose());
  const c = connector();
  f.api.registerConnection(c);
  const update = (title, extra = {}) => c.forwardClientRequest({ method: 'session/update', params: {
    sessionId: 's1', update: { sessionUpdate: 'session_info_update', title, ...extra }
  } });
  update(' 标题一 ');
  assert.equal(handle.sessions()[0].title, '标题一');
  assert.equal(handle.sessionStatus('s1'), 'unknown');
  c.forwardClientRequest(running('s1'));
  update('标题二');
  assert.equal(handle.sessions()[0].title, '标题二');
  assert.equal(handle.sessionStatus('s1'), 'busy');
  for (const title of [undefined, null, 42]) update(title);
  update('子会话', { _meta: { 'cognition.ai/subagent_context': { id: 'child' } } });
  assert.equal(handle.sessions()[0].title, '标题二');
  update('a\nb');
  assert.equal(handle.sessions()[0].title, 'a b');
  update('x'.repeat(600));
  assert.equal(handle.sessions()[0].title.length, 512);
  update(' ');
  assert.equal(handle.sessions()[0].title, undefined);
  update('主会话');
  const other = connector();
  f.api.registerConnection(other);
  other.forwardClientRequest(idle('s1'));
  update('有歧义');
  assert.equal(handle.sessions()[0].title, undefined);
});

test('foreign connectors, cloud locations and non-bundled agents are ignored', t => {
  const f = fixture();
  const handle = f.install({ isEnabled: () => true });
  t.after(() => handle.dispose());
  const cloud = connector({ location: { kind: 'cloud' } });
  const foreign = connector({ agentId: 'other' });
  const notBundled = connector({ bundled: false });
  for (const item of [cloud, foreign, notBundled]) f.api.registerConnection(item);
  assert.equal(handle.status().connections, 0);
  assert.equal(handle.sessions().length, 0);
});

test('idle after a dispatched run consumes the run exactly once', async t => {
  const f = fixture();
  const handle = f.install({ isEnabled: () => true });
  t.after(() => handle.dispose());
  const events = [];
  handle.setListener(event => events.push(event));
  const c = connector();
  f.api.registerConnection(c);
  await c.sendRequest({ method: 'session/new', params: { sessionId: 's1' } });
  c.forwardClientRequest(idle('s1'));
  assert.equal(handle.sessionStatus('s1'), 'idle');

  handle.setGoalOwned('s1', true);
  assert.equal(handle.dispatch({ sessionId: 's1', runId: 'run-1', revision: 2, prompt: 'work', runsStarted: 1 }).ok, true);
  assert.equal(handle.sessionStatus('s1'), 'busy');
  const prompt = c.sent.at(-1);
  assert.equal(prompt.method, 'session/prompt');
  assert.equal(typeof prompt.params._meta['cognition.ai/clientMessageId'], 'string');
  assert.equal(prompt.params.prompt[0].text.includes('run-1'), false);
  assert.equal(handle.dispatch({ sessionId: 's1', runId: 'run-2', revision: 3, prompt: 'again' }).error, 'run-in-flight');

  c.forwardClientRequest(running('s1'));
  c.forwardClientRequest(idle('s1', { stopReason: 'end_turn' }));
  c.forwardClientRequest(idle('s1', { stopReason: 'end_turn' }));
  assert.deepEqual(JSON.parse(JSON.stringify(events.filter(e => e.type === 'idle'))), [{ sessionId: 's1', type: 'idle', runId: 'run-1', stopReason: 'end_turn' }]);
});

test('permission popups are diagnostic-only and the original Goal turn can end normally', async t => {
  const f = fixture();
  const handle = f.install({ isEnabled: () => true });
  t.after(() => handle.dispose());
  const events = [];
  handle.setListener(event => events.push(event));
  const c = connector();
  f.api.registerConnection(c);
  await c.sendRequest({ method: 'session/new', params: { sessionId: 's1' } });
  c.forwardClientRequest(idle('s1'));
  handle.setGoalOwned('s1', true);
  handle.dispatch({ sessionId: 's1', runId: 'run-1', revision: 2, prompt: 'work', runsStarted: 1 });
  c.forwardClientRequest(running('s1'));
  const permission = { method: 'session/request_permission', params: { sessionId: 's1' } };
  c.forwardClientRequest(permission);
  c.forwardClientRequest(permission);
  assert.equal(handle.sessionStatus('s1'), 'busy', 'a mid-turn permission request does not invalidate the run');
  assert.deepEqual(JSON.parse(JSON.stringify(f.logs.filter(entry => entry.e === 'goal-permission-observed'))),
    [{ e: 'goal-permission-observed', d: { method: 'session/request_permission' } }]);
  c.forwardClientRequest(idle('s1', { stopReason: 'end_turn' }));
  assert.deepEqual(JSON.parse(JSON.stringify(events.filter(e => e.type === 'idle'))),
    [{ sessionId: 's1', type: 'idle', runId: 'run-1', stopReason: 'end_turn' }]);
  assert.equal(events.some(e => e.type === 'interrupted' && e.reason === 'permission'), false);
});

test('session info flags are diagnostic-only while finishedOutcome remains terminal', async t => {
  const f = fixture();
  const handle = f.install({ isEnabled: () => true });
  t.after(() => handle.dispose());
  const events = [];
  handle.setListener(event => events.push(event));
  const c = connector();
  f.api.registerConnection(c);
  await c.sendRequest({ method: 'session/new', params: { sessionId: 's1' } });
  c.forwardClientRequest(idle('s1'));
  handle.setGoalOwned('s1', true);
  handle.dispatch({ sessionId: 's1', runId: 'run-1', revision: 2, prompt: 'work', runsStarted: 1 });
  c.forwardClientRequest(running('s1'));
  const info = meta => ({ method: 'session/update', params: { sessionId: 's1',
    update: { sessionUpdate: 'session_info_update', _meta: meta } } });
  c.forwardClientRequest(info({ 'cognition.ai/userActionRequired': 'confirm' }));
  c.forwardClientRequest(info({ 'cognition.ai/inputDisabledReason': 'permission' }));
  assert.equal(handle.sessionStatus('s1'), 'busy');
  assert.deepEqual(JSON.parse(JSON.stringify(f.logs.filter(entry => entry.e === 'goal-session-info-observed'))), [
    { e: 'goal-session-info-observed', d: { trigger: 'action-required' } },
    { e: 'goal-session-info-observed', d: { trigger: 'input-disabled' } }]);
  c.forwardClientRequest(idle('s1', { stopReason: 'end_turn' }));
  assert.equal(handle.sessionStatus('s1'), 'idle');

  handle.dispatch({ sessionId: 's1', runId: 'run-2', revision: 3, prompt: 'again', runsStarted: 2 });
  c.forwardClientRequest(running('s1'));
  c.forwardClientRequest(info({ 'cognition.ai/finishedOutcome': 'completed' }));
  assert.equal(handle.sessionStatus('s1'), 'unknown');
  assert.ok(events.some(e => e.type === 'interrupted' && e.reason === 'session-inactive'));
});

test('a dispatch mirrors a synthetic user message without leaking the capability token', async t => {
  const f = fixture();
  const handle = f.install({ isEnabled: () => true });
  t.after(() => handle.dispose());
  const c = connector();
  f.api.registerConnection(c);
  await c.sendRequest({ method: 'session/new', params: { sessionId: 's1' } });
  c.forwardClientRequest(idle('s1'));
  handle.setGoalOwned('s1', true);
  handle.dispatch({ sessionId: 's1', runId: 'run-1', revision: 2, prompt: 'secret-token-inside', runsStarted: 4 });
  const synthetic = c.forwards.find(entry => entry.params?.update?.sessionUpdate === 'user_message');
  assert.ok(synthetic);
  assert.match(synthetic.params.update.content[0].text, /Goal 自动推进（第 4 次运行）/);
  assert.equal(synthetic.params.update.content[0].text.includes('secret-token-inside'), false);
  assert.equal(typeof synthetic.params.update._meta['cognition.ai/clientMessageId'], 'string');
  assert.equal(synthetic.params.update._meta['cognition.ai/messageSubIndex'], 0, 'part must be mergeable with the agent echo');
});

test('a v1 dispatch mirrors user_message_chunk with messageSubIndex', async t => {
  const f = fixture();
  const handle = f.install({ isEnabled: () => true });
  t.after(() => handle.dispose());
  const c = connector({ protocolVersion: 1 });
  f.api.registerConnection(c);
  await c.sendRequest({ method: 'session/new', params: { sessionId: 's1' } });
  c.forwardClientRequest(idle('s1'));
  handle.setGoalOwned('s1', true);
  handle.dispatch({ sessionId: 's1', runId: 'run-1', revision: 2, prompt: 'p', runsStarted: 2 });
  const synthetic = c.forwards.find(entry => entry.params?.update?.sessionUpdate === 'user_message_chunk');
  assert.ok(synthetic);
  assert.equal(synthetic.params.update._meta['cognition.ai/messageSubIndex'], 0, 'v1 chunk must be mergeable with the agent echo');
});

test('a stale v2 idle with no running state cannot consume a later run', async t => {
  const f = fixture();
  const handle = f.install({ isEnabled: () => true });
  t.after(() => handle.dispose());
  const events = [];
  handle.setListener(event => events.push(event));
  const c = connector();
  f.api.registerConnection(c);
  await c.sendRequest({ method: 'session/new', params: { sessionId: 's1' } });
  c.forwardClientRequest(idle('s1'));
  handle.setGoalOwned('s1', true);
  handle.dispatch({ sessionId: 's1', runId: 'run-1', revision: 2, prompt: 'p', runsStarted: 1 });
  c.forwardClientRequest(idle('s1', { stopReason: 'end_turn' }));
  assert.equal(events.filter(e => e.type === 'idle').length, 0);
});

test('a caller cannot mark its own request as goal-dispatched through message metadata', async t => {
  const f = fixture();
  const handle = f.install({ isEnabled: () => true });
  t.after(() => handle.dispose());
  const events = [];
  handle.setListener(event => events.push(event));
  const c = connector();
  f.api.registerConnection(c);
  await c.sendRequest({ method: 'session/new', params: { sessionId: 's1' } });
  c.forwardClientRequest(idle('s1'));
  await c.sendRequest({ method: 'session/prompt', params: { sessionId: 's1', _meta: { 'cognition.ai/goalRun': 'forged' } } });
  c.forwardClientRequest(idle('s1', { stopReason: 'end_turn' }));
  assert.equal(events.filter(e => e.type === 'idle').length, 0);
  assert.equal(events.filter(e => e.type === 'user-prompt').length, 1);
});

test('dispatch refuses disabled, not-owner, unknown, busy and ambiguous sessions', async t => {
  const f = fixture();
  let enabled = true;
  const handle = f.install({ isEnabled: () => enabled });
  t.after(() => handle.dispose());
  const c = connector();
  f.api.registerConnection(c);
  await c.sendRequest({ method: 'session/new', params: { sessionId: 's1' } });
  c.forwardClientRequest(idle('s1'));

  assert.equal(handle.dispatch({ sessionId: 's1', runId: 'r1', revision: 2, prompt: 'p' }).error, 'not-owner');
  handle.setGoalOwned('s1', true);
  handle.setGoalOwned('nope', true);
  assert.equal(handle.dispatch({ sessionId: 'nope', runId: 'r1', revision: 2, prompt: 'p' }).error, 'unknown-session');
  c.forwardClientRequest(running('s1'));
  assert.equal(handle.dispatch({ sessionId: 's1', runId: 'r1', revision: 2, prompt: 'p' }).error, 'busy-session');
  c.forwardClientRequest(idle('s1'));
  enabled = false;
  assert.equal(handle.dispatch({ sessionId: 's1', runId: 'r1', revision: 2, prompt: 'p' }).error, 'disabled');
  enabled = true;
  const second = connector();
  f.api.registerConnection(second);
  second.forwardClientRequest(idle('s1'));
  assert.equal(handle.sessionStatus('s1'), 'unknown');
  assert.equal(handle.dispatch({ sessionId: 's1', runId: 'r1', revision: 2, prompt: 'p' }).error, 'ambiguous-session');
});

test('v1 prompt resolves to idle with the returned stop reason', async t => {
  const f = fixture();
  const handle = f.install({ isEnabled: () => true });
  t.after(() => handle.dispose());
  const events = [];
  handle.setListener(event => events.push(event));
  const c = connector({ protocolVersion: 1, sendRequest(request) { this.sent.push(request); return Promise.resolve({ stopReason: 'end_turn' }); } });
  f.api.registerConnection(c);
  await c.sendRequest({ method: 'session/new', params: { sessionId: 's1' } });
  handle.setGoalOwned('s1', true);
  handle.dispatch({ sessionId: 's1', runId: 'run-v1', revision: 2, prompt: 'p' });
  await tick();
  assert.equal(handle.sessionStatus('s1'), 'idle');
  assert.deepEqual(JSON.parse(JSON.stringify(events.filter(e => e.type === 'idle'))), [{ sessionId: 's1', type: 'idle', runId: 'run-v1', stopReason: 'end_turn' }]);
  c.forwardClientRequest(idle('s1'));
  assert.equal(events.filter(e => e.type === 'idle').length, 1);
});

test('manual prompts mark the session busy, then v1 idle, so it stays selectable', async t => {
  const f = fixture();
  const handle = f.install({ isEnabled: () => true });
  t.after(() => handle.dispose());
  const c = connector({ protocolVersion: 1 });
  f.api.registerConnection(c);
  await c.sendRequest({ method: 'session/new', params: { sessionId: 's1' } });
  c.forwardClientRequest(idle('s1'));
  assert.equal(handle.sessionStatus('s1'), 'idle');
  await c.sendRequest({ method: 'session/prompt', params: { sessionId: 's1', prompt: [{ type: 'text', text: 'hi' }] } });
  assert.equal(handle.sessionStatus('s1'), 'idle');
});

test('permission, requires_action, reset methods and disconnect stop usability', async t => {
  const f = fixture();
  const handle = f.install({ isEnabled: () => true });
  t.after(() => handle.dispose());
  const events = [];
  handle.setListener(event => events.push(event));
  const c = connector();
  f.api.registerConnection(c);
  await c.sendRequest({ method: 'session/new', params: { sessionId: 's1' } });
  c.forwardClientRequest(idle('s1'));
  c.forwardClientRequest({ method: 'session/update', params: { sessionId: 's1', update: { sessionUpdate: 'state_update', state: 'requires_action' } } });
  assert.equal(handle.sessionStatus('s1'), 'unknown');
  c.forwardClientRequest(idle('s1'));
  assert.equal(handle.sessionStatus('s1'), 'idle');
  c.forwardClientRequest({ method: 'session/request_permission', params: { sessionId: 's1' } });
  assert.equal(handle.sessionStatus('s1'), 'idle');
  c.forwardClientRequest(idle('s1'));
  await c.sendRequest({ method: 'session/cancel', params: { sessionId: 's1' } });
  assert.equal(handle.sessionStatus('s1'), 'unknown');
  c.forwardClientRequest(idle('s1'));
  assert.equal(handle.sessionStatus('s1'), 'idle');
  c.setStatus('disconnected');
  assert.equal(handle.sessionStatus('s1'), 'unknown');
  assert.ok(events.some(e => e.type === 'disconnect' && e.sessionId === 's1'));
});

test('subagent updates are ignored and detach notifies only matching sessions', async t => {
  const f = fixture();
  const handle = f.install({ isEnabled: () => true });
  t.after(() => handle.dispose());
  const events = [];
  handle.setListener(event => events.push(event));
  const c = connector();
  const registration = f.api.registerConnection(c);
  c.forwardClientRequest({ method: 'session/update', params: { sessionId: 's1', update: { sessionUpdate: 'state_update', state: 'idle', _meta: { 'cognition.ai/subagent_context': { parentAgentId: 'p', runId: 'r' } } } } });
  assert.equal(handle.sessionStatus('s1'), 'unknown');
  await c.sendRequest({ method: 'session/new', params: { sessionId: 's1' } });
  c.forwardClientRequest(idle('s1'));
  registration.dispose();
  assert.equal(handle.sessionStatus('s1'), 'unknown');
  assert.ok(events.some(e => e.type === 'interrupted' && e.sessionId === 's1' && e.reason === 'detached'));
  assert.equal(handle.status().connections, 0);
});

test('cancel marks unknown without hiding the session from the registry', async t => {
  const f = fixture();
  const handle = f.install({ isEnabled: () => true });
  t.after(() => handle.dispose());
  const c = connector();
  f.api.registerConnection(c);
  await c.sendRequest({ method: 'session/new', params: { sessionId: 's1' } });
  c.forwardClientRequest(idle('s1'));
  handle.setGoalOwned('s1', true);
  assert.equal(handle.dispatch({ sessionId: 's1', runId: 'run-cancel', revision: 2, prompt: 'p' }).ok, true);
  assert.equal(handle.cancel('s1', 'wrong-run').error, 'run-mismatch');
  assert.equal(handle.cancel('s1').ok, true);
  assert.equal(handle.sessionStatus('s1'), 'unknown');
  assert.deepEqual(ids(handle.sessions()), ['s1']);
  c.forwardClientRequest(idle('s1'));
  assert.equal(handle.sessionStatus('s1'), 'idle');
});

test('cancel refuses when no goal run is active so unrelated user work is never cancelled', async t => {
  const f = fixture();
  const handle = f.install({ isEnabled: () => true });
  t.after(() => handle.dispose());
  const c = connector();
  f.api.registerConnection(c);
  await c.sendRequest({ method: 'session/new', params: { sessionId: 's1' } });
  c.forwardClientRequest(idle('s1'));
  assert.equal(handle.cancel('s1').error, 'no-active-run');
  assert.equal(c.sent.some(request => request.method === 'session/cancel'), false);
});

test('goal ownership mirrors the controller and clearing it re-enables legacy suppression', async t => {
  const f = fixture();
  const handle = f.install({ isEnabled: () => true });
  t.after(() => handle.dispose());
  assert.equal(handle.hasActiveGoal('s1'), false);
  handle.setGoalOwned('s1', true);
  assert.equal(handle.hasActiveGoal('s1'), true);
  handle.setGoalOwned('s1', false);
  assert.equal(handle.hasActiveGoal('s1'), false);
});

test('native call contract: register passthrough, result/throw/rejection identity, dispose restores connectors', async t => {
  const f = fixture();
  const handle = f.install({ isEnabled: () => true });
  const boom = new Error('native failure');
  const reply = {}, rejected = Promise.reject(boom);
  const c = connector({
    sendRequest(request) { this.sent.push(request); if (request.throw) throw request.throw; return request.reply; },
    forwardClientRequest(request) { this.forwards.push(request); if (request.throw) throw request.throw; return request.reply; },
  });
  const originalSend = c.sendRequest, originalForward = c.forwardClientRequest;

  const customThis = { marker: true };
  const returned = f.api.registerConnection.call(customThis, c, 'extra-arg');
  assert.equal(returned, f.registration, 'the native registration object is returned untouched');
  const call = f.registrations.at(-1);
  assert.equal(call.thisArg, customThis, 'registerConnection keeps the caller thisArg');
  assert.deepEqual(call.args, [c, 'extra-arg'], 'registerConnection forwards every argument');

  assert.equal(await c.sendRequest({ method: 'session/cancel', params: { sessionId: 's1' }, reply: Promise.resolve(reply) }), reply,
    'the resolved value keeps its identity through the wrapped call');
  assert.throws(() => c.sendRequest({ method: 'session/cancel', params: { sessionId: 's1' }, throw: boom }),
    error => error === boom, 'a synchronous native throw propagates unwrapped');
  await assert.rejects(c.sendRequest({ method: 'session/cancel', params: { sessionId: 's1' }, reply: rejected }),
    error => error === boom, 'a rejection is observed, never converted to success');
  assert.equal(c.forwardClientRequest({ method: 'session/update', reply }), reply,
    'a synchronous forward result keeps its identity');
  assert.throws(() => c.forwardClientRequest({ throw: boom }), error => error === boom);

  handle.dispose();
  assert.equal(c.sendRequest, originalSend);
  assert.equal(c.forwardClientRequest, originalForward);
  assert.equal(f.api.registerConnection, f.original);
  assert.doesNotThrow(() => handle.dispose(), 'dispose is idempotent');
  t.after(() => handle.dispose());
});

test('install is idempotent per api and dispose restores the original register', t => {
  const f = fixture();
  const original = f.api.registerConnection;
  const handle = f.install({ isEnabled: () => true });
  const wrapper = f.api.registerConnection;
  assert.equal(f.install({ isEnabled: () => true }), handle);
  assert.equal(f.api.registerConnection, wrapper);
  handle.dispose();
  assert.equal(handle.status().installed, false);
  assert.notEqual(f.api.registerConnection, wrapper);
  assert.equal(f.api.registerConnection, original);
});