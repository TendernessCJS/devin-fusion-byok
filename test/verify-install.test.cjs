'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { parseLogLines, readRuntimeLog, aggregateLog, evaluateLog, evaluateLiveTraffic, evaluateContractCache, compareTrees, verdictOf, contractReportSignature } =
  require('../scripts/verify-install.cjs');
const { PROBE_VERSION } = require('../src/activation/native-contract.cjs');

const NOW = Date.parse('2026-11-09T12:00:00Z');
const line = (time, event, extra = {}) => JSON.stringify({ time, event, ...extra, secret: 'x' });
const nativeChatLine = (time, extra = {}) => JSON.stringify({
  time, event: 'native-chat', instanceId: 'current', rpc: 'GetChatMessage', status: 200, durationMs: 10, ...extra,
});

const SAMPLE = [
  line('2026-11-09T11:00:00Z', 'chat-complete', { status: 200, model: 'm1' }),
  line('2026-11-09T11:05:00Z', 'chat-complete', { status: 200, model: 'm1' }),
  line('2026-11-09T11:10:00Z', 'chat-complete', { status: 500, model: 'm2' }),
  line('2026-11-09T11:15:00Z', 'request-error'),
  line('2026-11-09T11:20:00Z', 'catalog', { rpc: 'GetUserStatus', models: 10, matrix: 8, beforeOwn: 0, afterOwn: 3 }),
  line('2026-11-09T11:30:00Z', 'catalog', { rpc: 'GetCliModelConfigs', models: 20, matrix: 18, beforeOwn: 0, afterOwn: 5 }),
  line('2026-11-09T11:40:00Z', 'state-envelope-replay-failed', { reasons: ['id'] }),
  line('2026-11-09T11:41:00Z', 'state-envelope-replay-failed', { reasons: ['id', 'shape'] }),
  line('2026-11-09T11:50:00Z', 'tool-name-unknown', { name: 'view_image' }),
].join('\n');

test('log aggregation counts statuses, models, errors, reasons and the latest catalog', () => {
  const agg = aggregateLog(parseLogLines(SAMPLE, 24, NOW));
  assert.equal(agg.chatTotal, 3);
  assert.deepEqual(agg.chatStatus, { '200': 2, '500': 1 });
  assert.deepEqual(agg.chatModel, { m1: 2, m2: 1 });
  assert.equal(agg.requestErrors, 1);
  assert.equal(agg.replayFailed, 2);
  assert.deepEqual(agg.replayReasons, { id: 2, shape: 1 });
  assert.deepEqual(agg.toolNames, ['view_image']);
  assert.equal(agg.lastCatalog.rpc, 'GetCliModelConfigs');
  assert.equal(agg.lastCatalog.afterOwn, 5);
});

test('the window filter drops out-of-range events and unparsable lines quietly', () => {
  const text = [
    line('2026-11-08T00:00:00Z', 'chat-complete', { status: 200 }),
    'not json at all',
    line('not-a-time', 'chat-complete', { status: 200 }),
    line('2026-11-09T11:00:00Z', 'chat-complete', { status: 200 }),
  ].join('\n');
  const agg = aggregateLog(parseLogLines(text, 24, NOW));
  assert.equal(agg.total, 1);
  assert.equal(agg.chatTotal, 1);
});

test('replay-failed, tool-name-unknown and forward-timeout never produce warn or fail', () => {
  const agg = aggregateLog(parseLogLines([
    line('2026-11-09T11:00:00Z', 'chat-complete', { status: 200 }),
    line('2026-11-09T11:20:00Z', 'catalog', { rpc: 'GetUserStatus', models: 1, matrix: 1, beforeOwn: 0, afterOwn: 1 }),
    line('2026-11-09T11:40:00Z', 'state-envelope-replay-failed', { reasons: ['id'] }),
    line('2026-11-09T11:50:00Z', 'tool-name-unknown', { name: 'view_image' }),
    line('2026-11-09T11:55:00Z', 'forward-timeout', { phase: 'body' }),
  ].join('\n'), 24, NOW));
  const { infos, warns } = evaluateLog(agg);
  assert.deepEqual(warns, []);
  assert.equal(infos.length, 3);
  assert.equal(verdictOf([{ level: 'INFO' }, { level: 'PASS' }]), 'ok');
});

test('forward-failed aggregates as INFO only, with up to three distinct phases, and never warns', () => {
  const agg = aggregateLog(parseLogLines([
    line('2026-11-09T11:00:00Z', 'chat-complete', { status: 200 }),
    line('2026-11-09T11:20:00Z', 'catalog', { rpc: 'GetUserStatus', models: 1, matrix: 1, beforeOwn: 0, afterOwn: 1 }),
    line('2026-11-09T11:30:00Z', 'forward-failed', { phase: 'connect', code: 'ECONNREFUSED' }),
    line('2026-11-09T11:31:00Z', 'forward-failed', { phase: 'stream', code: 'unknown' }),
    line('2026-11-09T11:32:00Z', 'forward-failed', { phase: 'stream', code: 'unknown' }),
    line('2026-11-09T11:33:00Z', 'forward-failed', { phase: 'headers', code: 'unknown' }),
    line('2026-11-09T11:34:00Z', 'forward-failed', { phase: 'body', code: 'unknown' }),
  ].join('\n'), 24, NOW));
  assert.equal(agg.forwardFailed, 5);
  const { infos, warns } = evaluateLog(agg);
  assert.deepEqual(warns, [], 'an upstream-hop failure is not a verdict on this extension');
  const entry = infos.find(message => message.startsWith('forward-failed'));
  assert.ok(entry, 'the count is reported');
  assert.match(entry, /forward-failed × 5/);
  assert.match(entry, /（connect\/stream\/headers）/, 'at most three distinct phases, first-seen order');
  assert.ok(!entry.includes('body'), 'the fourth distinct phase is truncated away');
  assert.equal(verdictOf([{ level: 'INFO' }, { level: 'PASS' }]), 'ok');
});

test('replay reasons aggregate by count from the real object shape, and never become object keys', () => {
  const agg = aggregateLog(parseLogLines([
    line('2026-11-09T11:40:00Z', 'state-envelope-replay-failed', { reasons: { id: 1 } }),
    line('2026-11-09T11:41:00Z', 'state-envelope-replay-failed', { reasons: { id: 1 } }),
    line('2026-11-09T11:42:00Z', 'state-envelope-replay-failed', { reasons: { shape: 2, id: 1 } }),
  ].join('\n'), 24, NOW));
  assert.deepEqual(agg.replayReasons, { id: 3, shape: 2 });
  assert.equal(Object.hasOwn(agg.replayReasons, '[object Object]'), false,
    'reason counts must never collapse into an "[object Object]" key');
});

const LIVE_RUNTIME = { level: 'PASS', data: { instanceId: 'current', startedAt: '2026-11-09T11:00:00Z' } };
const since = value => Date.parse(value);

test('live traffic: only old-tagged and untagged completions do not qualify as current BYOK traffic', () => {
  const events = parseLogLines([
    line('2026-11-09T11:10:00Z', 'chat-complete', { status: 200, instanceId: 'old' }),
    line('2026-11-09T11:20:00Z', 'chat-complete', { status: 200 }),
  ].join('\n'), 24, NOW);
  const verdict = evaluateLiveTraffic(events, LIVE_RUNTIME, { requireLive: 'byok' });
  assert.equal(verdict.level, 'FAIL');
  assert.deepEqual(verdict.data, { observed: 0, completed: 0, failed: 0, fusionAssignments: 0, lastFusionComposition: null, nativeChatCompletions: 0, nativeChatFailures: { http: 0, transport: 0 } });
});

test('live traffic: a current tagged success after the cutoff passes strict BYOK but not strict Fusion', () => {
  const events = parseLogLines([
    line('2026-11-09T11:30:00Z', 'chat-complete', { status: 200, instanceId: 'current' }),
  ].join('\n'), 24, NOW);
  const options = { requireLive: 'byok', since: since('2026-11-09T11:20:00Z') };
  const byok = evaluateLiveTraffic(events, LIVE_RUNTIME, options);
  assert.equal(byok.level, 'PASS');
  assert.equal(byok.data.completed, 1);
  const fusion = evaluateLiveTraffic(events, LIVE_RUNTIME, { ...options, requireLive: 'fusion' });
  assert.equal(fusion.level, 'FAIL');
  assert.equal(fusion.message, '当前实例未观察到 Fusion 组合解析');
  assert.equal(fusion.data.completed, 1);
});

test('live traffic: only valid current Fusion composition in the observation window counts and cannot pass strict Fusion', () => {
  const composition = { path: 'emitted', lead: 'byok', sidekick: 'native' };
  const events = parseLogLines([
    line('2026-11-09T11:10:00Z', 'assignment-fusion', { ...composition, instanceId: 'current' }),
    line('2026-11-09T11:23:00Z', 'assignment-fusion', { ...composition, instanceId: 'old' }),
    line('2026-11-09T11:24:00Z', 'assignment-fusion', composition),
    line('2026-11-09T11:26:00Z', 'assignment-fusion', { ...composition, instanceId: 'current' }),
    line('2026-11-09T11:27:00Z', 'assignment-fusion', { ...composition, instanceId: 'current', sidekick: 'not-an-enum' }),
    line('2026-11-09T11:30:00Z', 'chat-complete', { status: 200, instanceId: 'current' }),
  ].join('\n'), 24, NOW);
  const options = { since: since('2026-11-09T11:20:00Z') };
  const fusion = evaluateLiveTraffic(events, LIVE_RUNTIME, { ...options, requireLive: 'fusion' });
  assert.equal(fusion.level, 'FAIL');
  assert.equal(fusion.message, '已观察到组合解析(lead=byok sidekick=native)，缺少角色执行证据，原生 Chat 完整响应 0 次');
  assert.equal(fusion.data.fusionAssignments, 1);
  assert.deepEqual(fusion.data.lastFusionComposition, composition);
  assert.equal(evaluateLiveTraffic(events, LIVE_RUNTIME, { ...options, requireLive: 'byok' }).level, 'PASS');
});

test('catalog rewrite errors and known skip codes aggregate as warnings without surfacing unknown strings', () => {
  const hostile = 'shape-unrecognized-adversarial';
  const events = parseLogLines([
    line('2026-11-09T11:00:00Z', 'catalog', { rpc: 'GetUserStatus', models: 1, matrix: 1, beforeOwn: 0, afterOwn: 1 }),
    line('2026-11-09T11:01:00Z', 'catalog', { rpc: 'GetUserStatus', skipped: 'shape-unrecognized' }),
    line('2026-11-09T11:02:00Z', 'catalog', { rpc: 'GetUserStatus', skipped: 'transform-failed' }),
    line('2026-11-09T11:03:00Z', 'catalog', { rpc: 'GetUserStatus', skipped: hostile }),
    line('2026-11-09T11:04:00Z', 'catalog-error', { rpc: 'GetUserStatus' }),
  ].join('\n'), 24, NOW);
  const agg = aggregateLog(events);
  assert.equal(agg.catalogRewriteFailures, 3);
  assert.ok(evaluateLog(agg).warns.includes('目录改写失败或跳过 × 3'));
  const rendered = JSON.stringify({ events, agg, warns: evaluateLog(agg).warns });
  assert.ok(!rendered.includes(hostile), 'unknown or adversarial skip strings never reach projected output');
});

test('live traffic: current-instance catalog rewrite failures warn relaxed and fail strict with inference counts intact', () => {
  const events = parseLogLines([
    line('2026-11-09T11:30:00Z', 'chat-complete', { status: 200, instanceId: 'current' }),
    line('2026-11-09T11:31:00Z', 'catalog', { rpc: 'GetUserStatus', skipped: 'shape-unrecognized', instanceId: 'current' }),
  ].join('\n'), 24, NOW);
  const relaxed = evaluateLiveTraffic(events, LIVE_RUNTIME, { since: since('2026-11-09T11:20:00Z') });
  assert.equal(relaxed.level, 'WARN');
  assert.equal(relaxed.data.completed, 1);
  assert.equal(relaxed.data.failed, 0);
  assert.equal(relaxed.data.catalogRewriteFailures, 1);
  const strict = evaluateLiveTraffic(events, LIVE_RUNTIME, { requireLive: 'byok', since: since('2026-11-09T11:20:00Z') });
  assert.equal(strict.level, 'FAIL');
  assert.equal(strict.data.completed, 1);
  assert.equal(strict.data.failed, 0);
  assert.equal(strict.data.catalogRewriteFailures, 1);
  const both = evaluateLiveTraffic([...events, { event: 'chat-error', time: '2026-11-09T11:32:00Z', instanceId: 'current' }],
    LIVE_RUNTIME, { requireLive: 'byok', since: since('2026-11-09T11:20:00Z') });
  assert.equal(both.level, 'FAIL');
  assert.equal(both.data.failed, 1);
  assert.equal(both.data.catalogRewriteFailures, 1);
});

test('live traffic: unknown skip strings and out-of-scope catalog failures never fail strict verification', () => {
  const events = parseLogLines([
    line('2026-11-09T11:25:00Z', 'catalog', { rpc: 'GetUserStatus', skipped: 'shape-unrecognized', instanceId: 'old' }),
    line('2026-11-09T11:26:00Z', 'catalog', { rpc: 'GetUserStatus', skipped: 'shape-unrecognized' }),
    line('2026-11-09T11:23:00Z', 'catalog-error', { instanceId: 'current' }),
    line('2026-11-09T11:29:00Z', 'catalog', { rpc: 'GetUserStatus', skipped: 'not-a-known-skip', instanceId: 'current' }),
    line('2026-11-09T11:30:00Z', 'chat-complete', { status: 200, instanceId: 'current' }),
  ].join('\n'), 24, NOW);
  const verdict = evaluateLiveTraffic(events, LIVE_RUNTIME,
    { requireLive: 'byok', since: since('2026-11-09T11:24:00Z') });
  assert.equal(verdict.level, 'PASS');
  assert.equal(verdict.data.completed, 1);
  assert.equal(Object.hasOwn(verdict.data, 'catalogRewriteFailures'), false);
  assert.ok(!JSON.stringify(verdict).includes('not-a-known-skip'));
});

test('a complete native-chat HTTP 503 counts as a response but never passes strict Fusion', () => {
  const events = parseLogLines([
    nativeChatLine('2026-11-09T11:30:00Z', { status: 503, durationMs: 123 }),
  ].join('\n'), 24, NOW);
  const verdict = evaluateLiveTraffic(events, LIVE_RUNTIME,
    { requireLive: 'fusion', since: since('2026-11-09T11:20:00Z') });
  assert.equal(verdict.level, 'FAIL');
  assert.equal(verdict.message, '当前实例未观察到 Fusion 组合解析，原生 Chat 完整响应 1 次');
  assert.equal(verdict.data.nativeChatCompletions, 1);
  assert.equal(verdict.data.fusionAssignments, 0);
  assert.deepEqual(aggregateLog(events).nativeChatStatus, { '503': 1 });
});

test('live traffic: native chat failures classify separately without falsifying strict BYOK', () => {
  const events = parseLogLines([
    line('2026-11-09T11:30:00Z', 'chat-complete', { status: 200, instanceId: 'current' }),
    nativeChatLine('2026-11-09T11:31:00Z', { status: 503, durationMs: 50 }),
    line('2026-11-09T11:32:00Z', 'forward-failed', { rpc: 'GetChatMessage', phase: 'connect', instanceId: 'current' }),
    line('2026-11-09T11:33:00Z', 'forward-timeout', { rpc: 'GetChatMessage', phase: 'body', instanceId: 'current' }),
    line('2026-11-09T11:34:00Z', 'forward-failed', { rpc: 'GetUserStatus', phase: 'connect', instanceId: 'current' }),
    line('2026-11-09T11:35:00Z', 'forward-failed', { rpc: 'GetChatMessage', phase: 'connect', instanceId: 'old' }),
    nativeChatLine('2026-11-09T11:36:00Z', { status: 503, instanceId: 'old' }),
    line('2026-11-09T11:15:00Z', 'forward-failed', { rpc: 'GetChatMessage', phase: 'connect', instanceId: 'current' }),
  ].join('\n'), 24, NOW);
  const verdict = evaluateLiveTraffic(events, LIVE_RUNTIME,
    { requireLive: 'byok', since: since('2026-11-09T11:20:00Z') });
  assert.equal(verdict.level, 'PASS', 'native failures never falsify the strict BYOK flow result');
  assert.equal(verdict.data.failed, 0);
  assert.equal(verdict.data.completed, 1);
  assert.deepEqual(verdict.data.nativeChatFailures, { http: 1, transport: 2 });
  assert.equal(verdict.data.nativeChatCompletions, 1, 'the old-instance 503 is excluded');
});

test('invalid native-chat payloads are ignored and never echoed', () => {
  const events = parseLogLines([
    nativeChatLine('2026-11-09T11:21:00Z', { model: 'hostile-extra' }),
    nativeChatLine('2026-11-09T11:22:00Z', { status: '200' }),
    nativeChatLine('2026-11-09T11:23:00Z', { durationMs: -1 }),
    nativeChatLine('2026-11-09T11:24:00Z', { durationMs: 3600001 }),
    nativeChatLine('2026-11-09T11:25:00Z', { rpc: 'GetChatMessageForSite' }),
    nativeChatLine('2026-11-09T11:26:00Z', { peerPort: 12345 }),
    nativeChatLine('2026-11-09T11:27:00Z', { instanceId: undefined }),
    nativeChatLine('2026-11-09T11:28:00Z', { instanceId: '' }),
  ].join('\n'), 24, NOW);
  assert.deepEqual(events, []);
  const agg = aggregateLog(events);
  assert.equal(agg.nativeChatOk, 0);
  assert.deepEqual(agg.nativeChatStatus, {});
  assert.ok(!evaluateLog(agg).infos.some(message => message.startsWith('native-chat')));
  const verdict = evaluateLiveTraffic(events, LIVE_RUNTIME,
    { requireLive: 'fusion', since: since('2026-11-09T11:20:00Z') });
  assert.equal(verdict.level, 'FAIL');
  assert.equal(verdict.message, '当前实例未观察到 Fusion 组合解析');
  assert.equal(verdict.data.nativeChatCompletions, 0);
  const rendered = JSON.stringify({ agg, verdict });
  assert.ok(!rendered.includes('hostile-extra'));
  assert.ok(!rendered.includes('GetChatMessageForSite'));
});

test('the native-chat log line is INFO-only and never changes the verdict', () => {
  const agg = aggregateLog(parseLogLines([
    line('2026-11-09T11:00:00Z', 'chat-complete', { status: 200 }),
    line('2026-11-09T11:20:00Z', 'catalog', { rpc: 'GetUserStatus', models: 1, matrix: 1, beforeOwn: 0, afterOwn: 1 }),
    nativeChatLine('2026-11-09T11:30:00Z', { durationMs: 0 }),
  ].join('\n'), 24, NOW));
  const { infos, warns } = evaluateLog(agg);
  assert.deepEqual(infos, ['native-chat × 1(状态 {"200":1})']);
  assert.deepEqual(warns, []);
  assert.equal(verdictOf([{ level: 'INFO' }, { level: 'PASS' }]), 'ok');
});

test('live traffic: a cutoff after the success excludes it', () => {
  const events = parseLogLines([
    line('2026-11-09T11:30:00Z', 'chat-complete', { status: 200, instanceId: 'current' }),
  ].join('\n'), 24, NOW);
  const verdict = evaluateLiveTraffic(events, LIVE_RUNTIME,
    { requireLive: 'byok', since: since('2026-11-09T11:40:00Z') });
  assert.equal(verdict.level, 'FAIL');
  assert.deepEqual(verdict.data, { observed: 0, completed: 0, failed: 0, fusionAssignments: 0, lastFusionComposition: null, nativeChatCompletions: 0, nativeChatFailures: { http: 0, transport: 0 } });
});

test('live traffic: a current tagged chat-error after a tagged 200 warns by default and fails strict mode', () => {
  const events = parseLogLines([
    line('2026-11-09T11:10:00Z', 'chat-complete', { status: 200, instanceId: 'current' }),
    line('2026-11-09T11:20:00Z', 'chat-error', { instanceId: 'current' }),
  ].join('\n'), 24, NOW);
  const relaxed = evaluateLiveTraffic(events, LIVE_RUNTIME);
  assert.equal(relaxed.level, 'WARN');
  assert.equal(relaxed.data.completed, 1);
  assert.equal(relaxed.data.failed, 1);
  const strict = evaluateLiveTraffic(events, LIVE_RUNTIME, { requireLive: 'byok' });
  assert.equal(strict.level, 'FAIL');
  assert.equal(strict.data.failed, 1);
});

test('live traffic: a WARN runtime verdict never qualifies traffic', () => {
  const events = parseLogLines([
    line('2026-11-09T11:30:00Z', 'chat-complete', { status: 200, instanceId: 'current' }),
  ].join('\n'), 24, NOW);
  const runtime = { ...LIVE_RUNTIME, level: 'WARN' };
  const relaxed = evaluateLiveTraffic(events, runtime);
  assert.equal(relaxed.level, 'INFO');
  assert.deepEqual(relaxed.data, { observed: 0, completed: 0, failed: 0, fusionAssignments: 0, lastFusionComposition: null, nativeChatCompletions: 0, nativeChatFailures: { http: 0, transport: 0 } });
  const strict = evaluateLiveTraffic(events, runtime, { requireLive: 'byok' });
  assert.equal(strict.level, 'FAIL');
  assert.equal(strict.data.completed, 0);
});

test('readRuntimeLog combines rotated previous and current logs for live traffic', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dfbyok-verify-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const logPath = path.join(root, 'runtime.log');
  fs.writeFileSync(logPath + '.previous', [
    line('2026-11-09T11:05:00Z', 'chat-complete', { status: 200, instanceId: 'current' }),
    line('2026-11-09T11:06:00Z', 'chat-complete', { status: 200, instanceId: 'old' }),
  ].join('\n'));
  fs.writeFileSync(logPath, nativeChatLine('2026-11-09T11:10:00Z'));

  const events = parseLogLines(readRuntimeLog(logPath), 24, NOW);
  const byok = evaluateLiveTraffic(events, LIVE_RUNTIME, { requireLive: 'byok' });
  assert.equal(byok.level, 'PASS');
  assert.equal(byok.data.completed, 1);
  assert.equal(byok.data.nativeChatCompletions, 1);
  const fusion = evaluateLiveTraffic(events, LIVE_RUNTIME, { requireLive: 'fusion' });
  assert.equal(fusion.level, 'FAIL');
  assert.equal(fusion.data.completed, 1);
  assert.equal(fusion.data.nativeChatCompletions, 1);

  fs.rmSync(logPath);
  const previousOnly = parseLogLines(readRuntimeLog(logPath), 24, NOW);
  const recovered = evaluateLiveTraffic(previousOnly, LIVE_RUNTIME, { requireLive: 'byok' });
  assert.equal(recovered.level, 'PASS');
  assert.equal(recovered.data.completed, 1);
  assert.equal(recovered.data.nativeChatCompletions, 0);

  fs.rmSync(logPath + '.previous');
  assert.equal(readRuntimeLog(logPath), null);
});

const CONTRACT_HASHES = {
  cli: 'a'.repeat(64), desktop: 'b'.repeat(64), acp: 'c'.repeat(64), exthost: 'd'.repeat(64),
};
const CONTRACT_REPORT = { artifacts: Object.fromEntries(Object.entries(CONTRACT_HASHES).map(([key, sha256]) => [key, { sha256 }])) };
const CONTRACT_SIGNATURE = contractReportSignature(CONTRACT_REPORT);
const freshContractCache = signature => ({ appVersion: '3.12.32', status: 'ok', missing: {}, probe: PROBE_VERSION, signature });

test('contract report signatures use the four keyed artifact hashes in order', () => {
  assert.equal(CONTRACT_SIGNATURE,
    `cli=${CONTRACT_HASHES.cli}:desktop=${CONTRACT_HASHES.desktop}:acp=${CONTRACT_HASHES.acp}:exthost=${CONTRACT_HASHES.exthost}`);
  const missingHash = { artifacts: { ...CONTRACT_REPORT.artifacts, exthost: { sha256: null } } };
  assert.equal(contractReportSignature(missingHash), null);
  assert.equal(contractReportSignature(null), null);
});

test('a stale contract cache fails; a fresh ok cache passes only with the current artifact signature', () => {
  const stale = evaluateContractCache({ appVersion: '3.12.17', status: 'ok', missing: {} }, '3.12.32', CONTRACT_SIGNATURE);
  assert.equal(stale[0].level, 'FAIL');
  assert.match(stale[0].message, /stale:契约缓存在 3\.12\.17,本体已 3\.12\.32;重载 Devin 后复验/);
  const fresh = evaluateContractCache(freshContractCache(CONTRACT_SIGNATURE), '3.12.32', CONTRACT_SIGNATURE);
  assert.equal(fresh[0].level, 'PASS');
  assert.equal(evaluateContractCache(null, '3.12.32', CONTRACT_SIGNATURE)[0].level, 'FAIL');
  const drift = evaluateContractCache({ ...freshContractCache(CONTRACT_SIGNATURE), missing: { ls: ['X'] } }, '3.12.32', CONTRACT_SIGNATURE);
  assert.equal(drift[0].level, 'FAIL');
  const oldProbe = evaluateContractCache({ ...freshContractCache(CONTRACT_SIGNATURE), probe: PROBE_VERSION - 1 }, '3.12.32', CONTRACT_SIGNATURE);
  assert.equal(oldProbe[0].level, 'FAIL');
  const noVersion = evaluateContractCache({ appVersion: '3.12.32', status: 'ok', missing: {} }, null, CONTRACT_SIGNATURE);
  assert.equal(noVersion[0].level, 'FAIL');
  assert.match(noVersion[0].message, /无法取得本体版本/);
  for (const [name, cache, signature] of [
    ['wrong cache signature', freshContractCache(`cli=${'e'.repeat(64)}`), CONTRACT_SIGNATURE],
    ['missing cache signature', freshContractCache(undefined), CONTRACT_SIGNATURE],
    ['missing report hash', freshContractCache(CONTRACT_SIGNATURE), null],
  ]) {
    const checks = evaluateContractCache(cache, '3.12.32', signature);
    assert.equal(checks[0].level, 'FAIL', name);
    assert.match(checks[0].message, /签名不一致或不可验证/);
  }
});

test('verdict and exit-code mapping: fail wins over warn, warn still ok', () => {
  assert.equal(verdictOf([{ level: 'FAIL' }, { level: 'WARN' }]), 'fail');
  assert.equal(verdictOf([{ level: 'WARN' }, { level: 'PASS' }]), 'warn');
  assert.equal(verdictOf([{ level: 'PASS' }, { level: 'INFO' }]), 'ok');
});

test('log evaluation maps the three warn categories without touching info-only signals', () => {
  const agg = aggregateLog(parseLogLines([
    line('2026-11-09T11:00:00Z', 'chat-complete', { status: 500 }),
    line('2026-11-09T11:15:00Z', 'request-error'),
  ].join('\n'), 24, NOW));
  const { warns } = evaluateLog(agg);
  assert.equal(warns.length, 3, 'non-200 + request-error + no catalog');
  assert.match(warns[2], /窗口内未见目录注入/);
});

test('compareTrees: identical trees produce no diffs and no emptyDirs', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dfbyok-verify-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const installed = path.join(root, 'installed'), repo = path.join(root, 'repo');
  for (const dir of [installed, repo]) {
    fs.mkdirSync(path.join(dir, 'sub'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'a.cjs'), 'same');
    fs.writeFileSync(path.join(dir, 'sub', 'b.cjs'), 'same too');
  }
  const { diffs, emptyDirs } = compareTrees(installed, repo);
  assert.deepEqual(diffs, []);
  assert.deepEqual(emptyDirs, []);
});

test('compareTrees: same-name file with different content is a diff', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dfbyok-verify-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const installed = path.join(root, 'installed'), repo = path.join(root, 'repo');
  fs.mkdirSync(installed, { recursive: true });
  fs.mkdirSync(repo, { recursive: true });
  fs.writeFileSync(path.join(installed, 'a.cjs'), 'installed body');
  fs.writeFileSync(path.join(repo, 'a.cjs'), 'repo body');
  const { diffs, emptyDirs } = compareTrees(installed, repo);
  assert.deepEqual(diffs, ['a.cjs']);
  assert.deepEqual(emptyDirs, []);
});

test('compareTrees: file only on installed side is (repo 缺)', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dfbyok-verify-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const installed = path.join(root, 'installed'), repo = path.join(root, 'repo');
  fs.mkdirSync(installed, { recursive: true });
  fs.mkdirSync(repo, { recursive: true });
  fs.writeFileSync(path.join(installed, 'extra.cjs'), 'x');
  const { diffs } = compareTrees(installed, repo);
  assert.deepEqual(diffs, ['extra.cjs (repo 缺)']);
});

test('compareTrees: file only on repo side is (installed 缺)', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dfbyok-verify-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const installed = path.join(root, 'installed'), repo = path.join(root, 'repo');
  fs.mkdirSync(installed, { recursive: true });
  fs.mkdirSync(repo, { recursive: true });
  fs.writeFileSync(path.join(repo, 'missing.cjs'), 'x');
  const { diffs } = compareTrees(installed, repo);
  assert.deepEqual(diffs, ['missing.cjs (installed 缺)']);
});

test('compareTrees: empty dir only on installed side goes to emptyDirs, not diffs', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dfbyok-verify-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const installed = path.join(root, 'installed'), repo = path.join(root, 'repo');
  fs.mkdirSync(path.join(installed, 'stores'), { recursive: true });
  fs.mkdirSync(repo, { recursive: true });
  fs.writeFileSync(path.join(installed, 'a.cjs'), 'same');
  fs.writeFileSync(path.join(repo, 'a.cjs'), 'same');
  const { diffs, emptyDirs } = compareTrees(installed, repo);
  assert.deepEqual(diffs, []);
  assert.deepEqual(emptyDirs, ['stores (repo 缺)']);
});

test('compareTrees: dir on one side vs same-name file on the other is (类型)', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dfbyok-verify-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const installed = path.join(root, 'installed'), repo = path.join(root, 'repo');
  fs.mkdirSync(path.join(installed, 'thing'), { recursive: true });
  fs.mkdirSync(repo, { recursive: true });
  fs.writeFileSync(path.join(repo, 'thing'), 'file');
  const { diffs } = compareTrees(installed, repo);
  assert.deepEqual(diffs, ['thing (类型)']);
});

const { evaluateRuntimeHealth } = require('../scripts/verify-install.cjs');
const EXPECTED = { service: 'devin-fusion-byok', rootId: 'root-x', sourceId: 'src-y' };

test('evaluateRuntimeHealth: unreachable is WARN, never FAIL', () => {
  assert.equal(evaluateRuntimeHealth(null, EXPECTED).level, 'WARN');
});

test('evaluateRuntimeHealth: foreign service or root is FAIL', () => {
  const base = { service: 'devin-fusion-byok', rootId: 'root-x', sourceId: 'src-y', proxyProtocol: 1, proxyReady: true, upstreamProtocol: 2, upstreamReady: true };
  assert.equal(evaluateRuntimeHealth({ ...base, service: 'other' }, EXPECTED).level, 'FAIL');
  assert.equal(evaluateRuntimeHealth({ ...base, rootId: 'other' }, EXPECTED).level, 'FAIL');
});

test('evaluateRuntimeHealth: source drift is FAIL', () => {
  const health = { service: 'devin-fusion-byok', rootId: 'root-x', sourceId: 'old', proxyProtocol: 1, proxyReady: true, upstreamProtocol: 2, upstreamReady: true,
    pid: 1, instanceId: '11111111-2222-3333-4444-555555555555' };
  assert.equal(evaluateRuntimeHealth(health, EXPECTED).level, 'FAIL');
  assert.equal(evaluateRuntimeHealth({ ...health, sourceId: 'src-y' }, EXPECTED).level, 'PASS');
});

test('evaluateRuntimeHealth: a legacy backend without proxy fields is WARN', () => {
  const health = { service: 'devin-fusion-byok', rootId: 'root-x', sourceId: 'src-y' };
  const verdict = evaluateRuntimeHealth(health, EXPECTED);
  assert.equal(verdict.level, 'WARN');
  const ready = { ...health, proxyProtocol: 1 };
  assert.equal(evaluateRuntimeHealth(ready, EXPECTED).level, 'WARN');
});

test('evaluateRuntimeHealth: upstream capability and readiness are explicit after proxy', () => {
  const base = { service: 'devin-fusion-byok', rootId: 'root-x', sourceId: 'src-y',
    proxyProtocol: 1, proxyReady: true, pid: 1, instanceId: '11111111-2222-3333-4444-555555555555',
    runtime: { node: '24.0.0', startedAt: '2026-01-01T00:00:00Z' } };
  assert.equal(evaluateRuntimeHealth(base, EXPECTED).level, 'WARN', 'missing upstream capability is unsupported');
  assert.equal(evaluateRuntimeHealth({ ...base, upstreamProtocol: 1, upstreamReady: true }, EXPECTED).level, 'WARN');
  assert.equal(evaluateRuntimeHealth({ ...base, upstreamProtocol: 2 }, EXPECTED).level, 'WARN');
  assert.equal(evaluateRuntimeHealth({ ...base, upstreamProtocol: 2, upstreamReady: false }, EXPECTED).level, 'FAIL');
  const pass = evaluateRuntimeHealth({ ...base, upstreamProtocol: 2, upstreamReady: true }, EXPECTED);
  assert.equal(pass.level, 'PASS');
  assert.match(pass.message, /proxyReady=true upstreamReady=true/);
});

test('evaluateRuntimeHealth: proxyReady false is FAIL, and a missing expected source is WARN', () => {
  const health = { service: 'devin-fusion-byok', rootId: 'root-x', sourceId: 'src-y',
    proxyProtocol: 1, proxyReady: false, runtime: { node: '24.0.0', startedAt: '2026-01-01T00:00:00Z' } };
  assert.equal(evaluateRuntimeHealth(health, EXPECTED).level, 'FAIL');
  const noSource = { ...EXPECTED, sourceId: null };
  assert.equal(evaluateRuntimeHealth({ ...health, proxyReady: true, upstreamProtocol: 2, upstreamReady: true }, noSource).level, 'WARN');
});

test('evaluateRuntimeHealth: the pass line carries only whitelisted fields', () => {
  const health = { service: 'devin-fusion-byok', rootId: 'root-x', sourceId: 'src-y',
    proxyProtocol: 1, proxyReady: true, upstreamProtocol: 2, upstreamReady: true, pid: 4321, instanceId: '11111111-2222-3333-4444-555555555555',
    runtime: { node: '24.0.0', electron: null, startedAt: '2026-01-01T00:00:00Z' },
    httpProxy: 'http://secret', token: 'secret' };
  const verdict = evaluateRuntimeHealth(health, EXPECTED);
  assert.equal(verdict.level, 'PASS');
  assert.ok(!JSON.stringify(verdict).includes('secret'), 'policy content never reaches the verdict');
  assert.equal(verdict.data.node, '24.0.0');
  assert.equal(verdict.data.startedAt, '2026-01-01T00:00:00Z');
  assert.equal(verdict.data.pid, 4321);
  assert.equal(verdict.data.instanceId, '11111111-2222-3333-4444-555555555555');
});

test('evaluateRuntimeHealth: hostile metadata shapes are never projected', () => {
  const health = { service: 'devin-fusion-byok', rootId: 'root-x', sourceId: 'src-y',
    proxyProtocol: 1, proxyReady: true, upstreamProtocol: 2, upstreamReady: true, pid: 'not-a-number', instanceId: '../../etc/passwd',
    runtime: { node: 'v24\nsecret', startedAt: 'yesterday', electron: { evil: 1 } } };
  const verdict = evaluateRuntimeHealth(health, EXPECTED);
  // No trustworthy pid/instanceId — identity insufficient, never a PASS.
  assert.equal(verdict.level, 'WARN');
  assert.deepEqual(verdict.data, {});
  assert.ok(!JSON.stringify(verdict).includes('secret'));
});

test('evaluateRuntimeHealth: a ready backend without process identity is WARN, not PASS', () => {
  const health = { service: 'devin-fusion-byok', rootId: 'root-x', sourceId: 'src-y',
    proxyProtocol: 1, proxyReady: true, upstreamProtocol: 2, upstreamReady: true,
    runtime: { node: '24.0.0', startedAt: '2026-01-01T00:00:00Z' } };
  const verdict = evaluateRuntimeHealth(health, EXPECTED);
  assert.equal(verdict.level, 'WARN');
  assert.match(verdict.message, /unknown|身份/);
});

// fetchLiveHealth against real temporary listeners — no Devin port is touched.
const { fetchLiveHealth } = require('../scripts/verify-install.cjs');
const http = require('node:http');

async function liveServer(t, handler) {
  const server = http.createServer(handler);
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  t.after(() => { server.closeAllConnections?.(); return new Promise(r => server.close(r)); });
  return server.address().port;
}

test('fetchLiveHealth: a real 2xx returns the parsed body', async t => {
  const port = await liveServer(t, (req, res) => res.end('{"service":"x"}'));
  assert.deepEqual(await fetchLiveHealth(port), { service: 'x' });
});

test('fetchLiveHealth: a server that never answers headers settles inside 1s', async t => {
  const port = await liveServer(t, () => {});
  const started = Date.now();
  assert.equal(await fetchLiveHealth(port), null);
  assert.ok(Date.now() - started < 3000, 'the wall timer, not idle time, bounds the call');
});

test('fetchLiveHealth: a slow drip loses to the wall timer', async t => {
  const port = await liveServer(t, (req, res) => {
    res.writeHead(200);
    const drip = setInterval(() => res.write('a'), 100);
    res.on('close', () => clearInterval(drip));
  });
  const started = Date.now();
  assert.equal(await fetchLiveHealth(port), null);
  assert.ok(Date.now() - started < 3000);
});

test('fetchLiveHealth: oversized and non-2xx responses resolve to null', async t => {
  const big = await liveServer(t, (req, res) => res.end('x'.repeat(70 * 1024)));
  assert.equal(await fetchLiveHealth(big), null);
  const redirect = await liveServer(t, (req, res) => { res.writeHead(302, { location: 'http://elsewhere' }); res.end(); });
  assert.equal(await fetchLiveHealth(redirect), null);
  const broken = await liveServer(t, (req, res) => res.end('not json'));
  assert.equal(await fetchLiveHealth(broken), null);
});
