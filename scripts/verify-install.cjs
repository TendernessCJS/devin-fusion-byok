#!/usr/bin/env node
// Read-only post-upgrade install re-verification: static contract, runtime
// contract cache, installed extension identity, runtime log aggregation.
// Never writes, never reads config.json, never touches Devin.
'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const http = require('node:http');
const { PROBE_VERSION, ARTIFACT_KEYS, findAppRoot } = require('../src/activation/native-contract.cjs');
const { UPSTREAM_PROTOCOL } = require('../src/runtime/upstream-origin.cjs');

const DEFAULT_EXT = '/Applications/Devin.app/Contents/Resources/app/extensions/windsurf';
const DEFAULT_STORAGE = path.join(os.homedir(), 'Library/Application Support/Devin/User/globalStorage/local.devin-fusion-byok');
const REPO = path.join(__dirname, '..');
const EXT_HOME = path.join(os.homedir(), '.devin/extensions');
const TEST_FILES = ['test/installed-acp.test.cjs', 'test/goal-idle-regression.test.cjs',
  'test/catalog-emit.test.cjs', 'test/role-exclusions.test.cjs',
  'test/catalog-augment.test.cjs', 'test/native-models-sync.test.cjs', 'test/native-field-contract.test.cjs'];
const LOG_FIELDS = new Set(['event', 'time', 'model', 'status', 'rpc', 'models', 'matrix',
  'beforeOwn', 'afterOwn', 'mismatch', 'unparsable', 'oversize', 'reasons', 'name',
  'declaredCount', 'phase', 'instanceId', 'path', 'lead', 'sidekick', 'durationMs']);
const NATIVE_CHAT_KEYS = new Set(['event', 'time', 'instanceId', 'rpc', 'status', 'durationMs']);
const CATALOG_SKIP_CODES = new Set(['shape-unrecognized', 'transform-failed']);
function catalogRewriteFailed(event) {
  return event.event === 'catalog-error' || (event.event === 'catalog' && CATALOG_SKIP_CODES.has(event.skipped));
}
function contractReportSignature(report) {
  const hashes = ARTIFACT_KEYS.map(key => report?.artifacts?.[key]?.sha256);
  return hashes.every(hash => typeof hash === 'string' && /^[0-9a-f]{64}$/.test(hash)) ?
    ARTIFACT_KEYS.map((key, index) => `${key}=${hashes[index]}`).join(':') : null;
}

// ---------- pure functions (unit-testable) ----------

function parseLogLines(text, hours, now) {
  const cutoff = now - hours * 3600e3;
  const events = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let record;
    try { record = JSON.parse(line); } catch { continue; }
    if (!record || typeof record.time !== 'string') continue;
    const at = Date.parse(record.time);
    if (!Number.isFinite(at) || at < cutoff || at > now) continue;
    // Validate the raw census shape before projection can erase extra keys.
    if (record.event === 'native-chat' && !validNativeChat(record)) continue;
    const projected = {};
    for (const key of LOG_FIELDS) if (key in record) projected[key] = record[key];
    if (record.event === 'catalog' && CATALOG_SKIP_CODES.has(record.skipped)) projected.skipped = record.skipped;
    events.push(projected);
  }
  return events;
}

function validNativeChat(event) {
  const keys = Object.keys(event);
  return event.event === 'native-chat' && keys.length === NATIVE_CHAT_KEYS.size &&
    keys.every(key => NATIVE_CHAT_KEYS.has(key)) &&
    typeof event.time === 'string' &&
    typeof event.instanceId === 'string' && event.instanceId.length > 0 &&
    event.rpc === 'GetChatMessage' &&
    Number.isInteger(event.status) && event.status >= 100 && event.status <= 599 &&
    Number.isInteger(event.durationMs) && event.durationMs >= 0 && event.durationMs <= 3600000;
}

function readRuntimeLog(logPath) {
  const missingOk = read => {
    try { return read(); }
    catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  };
  const read = file => missingOk(() => {
    const fd = fs.openSync(file, 'r');
    try { return { stat: fs.fstatSync(fd), text: fs.readFileSync(fd, 'utf8') }; }
    finally { fs.closeSync(fd); }
  });
  const sameFile = (a, b) => a === b || Boolean(a && b && a.dev === b.dev && a.ino === b.ino);
  // A concurrent rename can put the current inode in both reads; retry against the new pair.
  for (let attempt = 0; attempt < 3; attempt++) {
    const current = read(logPath);
    const previous = read(logPath + '.previous');
    const currentStat = missingOk(() => fs.statSync(logPath));
    if (!sameFile(current?.stat ?? null, currentStat)) continue;
    if (!current && !previous) return null;
    return [sameFile(previous?.stat, current?.stat) ? '' : previous?.text, current?.text].join('\n');
  }
  throw new Error('运行日志正在轮转，请重新验收');
}

function aggregateLog(events) {
  const chatStatus = {}, chatModel = {}, nativeChatStatus = {};
  let requestErrors = 0, chatErrors = 0, replayFailed = 0, forwardTimeouts = 0, forwardFailed = 0, unparsable = 0;
  let catalogRewriteFailures = 0;
  // Keep the JSON field name: this counts complete responses, not HTTP successes.
  let nativeChatOk = 0;
  const replayReasons = {}, toolNames = [], forwardFailedPhases = [];
  let lastCatalog = null;
  for (const e of events) {
    switch (e.event) {
      case 'chat-complete':
        chatStatus[String(e.status ?? 'unknown')] = (chatStatus[String(e.status ?? 'unknown')] || 0) + 1;
        if (e.model) chatModel[e.model] = (chatModel[e.model] || 0) + 1;
        break;
      case 'request-error': requestErrors++; break;
      case 'chat-error': chatErrors++; break;
      case 'catalog': lastCatalog = e; break;
      case 'state-envelope-replay-failed':
        replayFailed++;
        if (Array.isArray(e.reasons)) {
          for (const r of e.reasons) replayReasons[r] = (replayReasons[r] || 0) + 1;
        } else if (e.reasons && typeof e.reasons === 'object') {
          for (const [r, n] of Object.entries(e.reasons)) {
            if (Number.isInteger(n) && n > 0) replayReasons[r] = (replayReasons[r] || 0) + n;
          }
        }
        break;
      case 'tool-name-unknown': if (e.name) toolNames.push(e.name); break;
      case 'forward-timeout': forwardTimeouts++; break;
      case 'forward-failed':
        forwardFailed++;
        if (typeof e.phase === 'string' && !forwardFailedPhases.includes(e.phase)) forwardFailedPhases.push(e.phase);
        break;
      case 'native-chat':
        if (!validNativeChat(e)) break;
        nativeChatOk++;
        nativeChatStatus[String(e.status)] = (nativeChatStatus[String(e.status)] || 0) + 1;
        break;
    }
    if (catalogRewriteFailed(e)) catalogRewriteFailures++;
    if (e.unparsable) unparsable++;
  }
  const chatTotal = Object.values(chatStatus).reduce((a, b) => a + b, 0);
  return { total: events.length, chatTotal, chatStatus, chatModel, requestErrors, chatErrors,
    replayFailed, replayReasons, toolNames, forwardTimeouts, forwardFailed, forwardFailedPhases, lastCatalog, unparsable,
    catalogRewriteFailures, nativeChatOk, nativeChatStatus };
}

function evaluateLog(agg) {
  // INFO-only signals (replay-failed / tool-name-unknown / forward-timeout)
  // must never produce WARN or FAIL — this mapping is a hard contract.
  const infos = [];
  if (agg.replayFailed) {
    const reasons = Object.keys(agg.replayReasons).length ? `(reasons ${JSON.stringify(agg.replayReasons)})` : '';
    infos.push(`state-envelope-replay-failed × ${agg.replayFailed}${reasons}`);
  }
  if (agg.toolNames.length) infos.push(`tool-name-unknown: ${[...new Set(agg.toolNames)].join(', ')}`);
  if (agg.forwardTimeouts) infos.push(`forward-timeout × ${agg.forwardTimeouts}`);
  // forward-failed is an upstream-hop failure (egress/proxy), not a verdict on
  // this extension — INFO only, never a warn. Phases are fixed enums.
  if (agg.forwardFailed) {
    const phases = agg.forwardFailedPhases.length ? `（${agg.forwardFailedPhases.slice(0, 3).join('/')}）` : '';
    infos.push(`forward-failed × ${agg.forwardFailed}${phases}`);
  }
  if (agg.nativeChatOk) infos.push(`native-chat × ${agg.nativeChatOk}(状态 ${JSON.stringify(agg.nativeChatStatus)})`);
  const warns = [];
  const nonOk = Object.fromEntries(Object.entries(agg.chatStatus).filter(([k]) => k !== '200'));
  if (Object.keys(nonOk).length) warns.push(`chat-complete 非 200: ${JSON.stringify(nonOk)}`);
  if (agg.requestErrors > 0) warns.push(`request-error × ${agg.requestErrors}`);
  if (agg.catalogRewriteFailures) warns.push(`目录改写失败或跳过 × ${agg.catalogRewriteFailures}`);
  if (!agg.lastCatalog) warns.push('窗口内未见目录注入');
  else if (agg.lastCatalog.afterOwn === 0) warns.push('未见 BYOK 条目注入');
  return { infos, warns };
}

function evaluateLiveTraffic(events, runtimeVerdict, { requireLive, since } = {}) {
  const { instanceId, startedAt } = runtimeVerdict?.data || {};
  const start = Date.parse(startedAt);
  const verified = runtimeVerdict?.level === 'PASS' && instanceId && Number.isFinite(start);
  const active = verified ? events.filter(event =>
    event.instanceId === instanceId && Date.parse(event.time) >= Math.max(start, since ?? start)) : [];
  const fusionEvents = active.filter(event => event.event === 'assignment-fusion' &&
    ['emitted', 'locked-redirect', 'uid-split'].includes(event.path) &&
    ['byok', 'native'].includes(event.lead) && ['byok', 'native'].includes(event.sidekick));
  const lastFusion = fusionEvents.at(-1);
  const result = { observed: active.length, completed: 0, failed: 0,
    fusionAssignments: fusionEvents.length,
    lastFusionComposition: lastFusion ? { path: lastFusion.path, lead: lastFusion.lead, sidekick: lastFusion.sidekick } : null,
    nativeChatCompletions: 0, nativeChatFailures: { http: 0, transport: 0 } };
  for (const event of active) {
    if (event.event === 'chat-complete' && event.status === 200) result.completed++;
    else if (event.event === 'chat-complete' || event.event === 'chat-error' || event.event === 'request-error') result.failed++;
    if (validNativeChat(event)) {
      result.nativeChatCompletions++;
      if (event.status < 200 || event.status >= 300) result.nativeChatFailures.http++;
    } else if (event.rpc === 'GetChatMessage' && (event.event === 'forward-failed' || event.event === 'forward-timeout')) {
      result.nativeChatFailures.transport++;
    }
  }
  const catalogRewriteFailures = active.filter(catalogRewriteFailed).length;
  if (catalogRewriteFailures) result.catalogRewriteFailures = catalogRewriteFailures;
  if (result.failed) return { level: requireLive ? 'FAIL' : 'WARN', message: '当前 backend 观察窗存在推理或请求失败', data: result };
  if (catalogRewriteFailures) return { level: requireLive ? 'FAIL' : 'WARN', message: '当前 backend 观察窗存在目录改写失败或跳过', data: result };
  if (requireLive === 'fusion') {
    if (!result.fusionAssignments) {
      const suffix = result.nativeChatCompletions ? `，原生 Chat 完整响应 ${result.nativeChatCompletions} 次` : '';
      return { level: 'FAIL', message: `当前实例未观察到 Fusion 组合解析${suffix}`, data: result };
    }
    const composition = result.lastFusionComposition;
    return { level: 'FAIL', message: `已观察到组合解析(lead=${composition.lead} sidekick=${composition.sidekick})，缺少角色执行证据，原生 Chat 完整响应 ${result.nativeChatCompletions} 次`, data: result };
  }
  if (!result.completed) return { level: requireLive ? 'FAIL' : 'INFO',
    message: verified ? '当前 backend 观察窗未证实 BYOK 完成' : '无法核验当前 backend 观察窗', data: result };
  return { level: requireLive ? 'PASS' : 'INFO', message: '当前 backend 观察窗已证实 BYOK 完成（不证明 Fusion 角色或模型切换）', data: result };
}

function evaluateContractCache(cache, appVersion, expectedSignature) {
  const checks = [];
  if (cache === null) {
    checks.push({ level: 'FAIL', message: '扩展从未在该版本上激活（无 native-contract.json）' });
    return checks;
  }
  if (appVersion == null || appVersion === '') {
    checks.push({ level: 'FAIL', message: '无法取得本体版本,无法判定契约缓存是否 stale' });
    return checks;
  }
  if (cache.appVersion !== appVersion) {
    checks.push({ level: 'FAIL', message: `stale:契约缓存在 ${cache.appVersion},本体已 ${appVersion};重载 Devin 后复验` });
    return checks;
  }
  if (cache.probe !== PROBE_VERSION) {
    checks.push({ level: 'FAIL', message: `stale:契约缓存探针版本与当前 probe ${PROBE_VERSION} 不一致;重载 Devin 后复验` });
    return checks;
  }
  if (cache.status !== 'ok') {
    checks.push({ level: 'FAIL', message: `契约缓存 status=${cache.status}`, data: { missing: cache.missing } });
  }
  if (cache.missing && typeof cache.missing === 'object' && Object.keys(cache.missing).length) {
    checks.push({ level: 'FAIL', message: '契约缓存 missing 非空', data: { missing: cache.missing } });
  }
  if (checks.length === 0 && (!expectedSignature || cache.signature !== expectedSignature))
    checks.push({ level: 'FAIL', message: '运行期契约缓存与当前产物签名不一致或不可验证;重载 Devin 后复验' });
  if (!checks.length) checks.push({ level: 'PASS', message: `运行期契约缓存 ok(版本 ${cache.appVersion})` });
  return checks;
}

// compareTrees(installedRoot, repoRoot): installed 侧独有标 (repo 缺),repo 侧独有标 (installed 缺);
// 只在一侧存在且递归不含任何文件的目录进 emptyDirs,不进 diffs。
function compareTrees(installedRoot, repoRoot) {
  const diffs = [], emptyDirs = [];
  const hasFile = (dir) => fs.readdirSync(dir, { withFileTypes: true })
    .some(e => e.isDirectory() ? hasFile(path.join(dir, e.name)) : true);
  const walk = (dirA, dirB, rel) => {
    const namesA = new Set(fs.readdirSync(dirA)), namesB = new Set(fs.readdirSync(dirB));
    for (const name of namesA) {
      const relPath = rel ? rel + '/' + name : name;
      const pa = path.join(dirA, name), pb = path.join(dirB, name);
      if (!namesB.has(name)) {
        (fs.statSync(pa).isDirectory() && !hasFile(pa) ? emptyDirs : diffs).push(relPath + ' (repo 缺)');
        continue;
      }
      const sa = fs.statSync(pa), sb = fs.statSync(pb);
      if (sa.isDirectory() !== sb.isDirectory()) { diffs.push(relPath + ' (类型)'); continue; }
      if (sa.isDirectory()) walk(pa, pb, relPath);
      else if (crypto.createHash('sha256').update(fs.readFileSync(pa)).digest('hex') !==
               crypto.createHash('sha256').update(fs.readFileSync(pb)).digest('hex')) diffs.push(relPath);
    }
    for (const name of namesB) {
      if (namesA.has(name)) continue;
      const relPath = rel ? rel + '/' + name : name;
      const pb = path.join(dirB, name);
      (fs.statSync(pb).isDirectory() && !hasFile(pb) ? emptyDirs : diffs).push(relPath + ' (installed 缺)');
    }
  };
  walk(installedRoot, repoRoot, '');
  return { diffs, emptyDirs };
}

function verdictOf(checks) {
  if (checks.some(c => c.level === 'FAIL')) return 'fail';
  if (checks.some(c => c.level === 'WARN')) return 'warn';
  return 'ok';
}

// ---------- live backend health (read-only) ----------
// One bounded GET against the running backend: it must identify as this
// extension's service, on this storage root, running the *installed* source.
// Only the whitelisted fields below may ever leave this function — never the
// whole /health payload.
const LIVE_TIMEOUT_MS = 1000;

// Wall-clock bound, not socket idle: a slow-drip response must lose to the
// timer just like a dead connection. Body capped at 64KiB, 2xx only, redirects
// never followed — any other outcome resolves to the same WARN shape.
const LIVE_BODY_LIMIT = 64 * 1024;
function fetchLiveHealth(port, timeoutMs = LIVE_TIMEOUT_MS) {
  return new Promise(resolve => {
    let settled = false;
    let request, response;
    const done = value => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { request?.destroy(); } catch {}
      try { response?.destroy(); } catch {}
      resolve(value);
    };
    const timer = setTimeout(() => done(null), timeoutMs);
    timer.unref?.();
    try {
      request = http.get({ host: '127.0.0.1', port, path: '/health', agent: false }, incoming => {
        response = incoming;
        if (incoming.statusCode < 200 || incoming.statusCode >= 300) { incoming.resume(); return done(null); }
        const chunks = [];
        let length = 0;
        incoming.on('data', chunk => {
          length += chunk.length;
          if (length > LIVE_BODY_LIMIT) return done(null);
          chunks.push(chunk);
        });
        incoming.on('end', () => { try { done(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch { done(null); } });
        incoming.on('error', () => done(null));
        incoming.on('aborted', () => done(null));
        incoming.on('close', () => done(null));
      });
    } catch { return done(null); }
    request.on('error', () => done(null));
    request.on('close', () => done(null));
  });
}

// Pure verdict: health may be null (unreachable). expected.sourceId may be
// null when the installed copy's identity module cannot be loaded — that is
// unverifiable, never a silent pass.
const NODE_VERSION = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]*)?$/;
const ISO_STAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})$/;
function evaluateRuntimeHealth(health, expected) {
  if (!health || typeof health !== 'object') return { level: 'WARN', message: 'live backend 不可达' };
  if (health.service !== expected.service) return { level: 'FAIL', message: 'live backend 不是本插件服务' };
  if (health.rootId !== expected.rootId) return { level: 'FAIL', message: 'live backend 属于另一套 storage' };
  if (!expected.sourceId) return { level: 'WARN', message: '无法从已安装副本计算 sourceId,身份未验证' };
  if (health.sourceId !== expected.sourceId)
    return { level: 'FAIL', message: 'live backend 运行代码与已安装副本不一致' };
  // Whitelisted projection only — health arrives from a socket and every field
  // is untrusted until its shape proves otherwise.
  const data = {};
  const safeVersion = value =>
    typeof value === 'string' && value.length <= 128 && NODE_VERSION.test(value) ? value : undefined;
  const startedAt = health.runtime?.startedAt;
  data.node = safeVersion(health.runtime?.node);
  data.electron = safeVersion(health.runtime?.electron);
  if (typeof startedAt === 'string' && startedAt.length <= 64 &&
      ISO_STAMP.test(startedAt) && !Number.isNaN(Date.parse(startedAt))) data.startedAt = startedAt;
  if (Number.isSafeInteger(health.pid) && health.pid > 0) data.pid = health.pid;
  if (/^[0-9a-f-]{36}$/i.test(health.instanceId || '')) data.instanceId = health.instanceId;
  Object.keys(data).forEach(key => data[key] === undefined && delete data[key]);
  if (health.proxyProtocol !== 1)
    return { level: 'WARN', message: 'live backend 版本过旧,无 proxy 状态(unsupported)', data };
  if (typeof health.proxyReady !== 'boolean')
    return { level: 'WARN', message: 'live backend proxy 状态字段未知(unknown)', data };
  if (health.proxyReady !== true)
    return { level: 'FAIL', message: 'live backend 代理策略尚未同步(proxyReady=false)', data };
  if (health.upstreamProtocol !== UPSTREAM_PROTOCOL)
    return { level: 'WARN', message: 'live backend 版本过旧,无 upstream 状态(unsupported)', data };
  if (typeof health.upstreamReady !== 'boolean')
    return { level: 'WARN', message: 'live backend upstream 状态字段未知(unknown)', data };
  if (health.upstreamReady !== true)
    return { level: 'FAIL', message: 'live backend 原生 upstream 尚未确认(upstreamReady=false)', data };
  if (data.pid === undefined || data.instanceId === undefined)
    return { level: 'WARN', message: 'live backend 进程身份信息不足(unknown)', data };
  return { level: 'PASS',
    message: `live backend ok(node=${data.node || '?'} startedAt=${data.startedAt || '?'} proxyReady=true upstreamReady=true)`, data };
}

// ---------- main ----------

function usage() {
  console.error('usage: node scripts/verify-install.cjs [--hours=24] [--json] [--with-tests] [--storage=<abs>] [--extension-path=<abs>] [--require-live=byok|fusion] [--since=<ISO timestamp>]');
  process.exit(2);
}

if (require.main === module) {
  main().then(() => {}, error => {
    console.log(`FAIL [internal] ${error && error.message ? error.message : String(error)}`);
    console.log('verdict: fail');
    process.exit(1);
  });
}

async function main() {
  const args = process.argv.slice(2);
  let hours = 24, json = false, withTests = false, storage = DEFAULT_STORAGE, extensionPath = DEFAULT_EXT;
  let requireLive, since;
  for (const arg of args) {
    if (arg === '--json') json = true;
    else if (arg === '--with-tests') withTests = true;
    else if (arg.startsWith('--hours=')) { hours = Number(arg.slice(8)); if (!(hours > 0)) usage(); }
    else if (arg.startsWith('--storage=')) storage = arg.slice(10);
    else if (arg.startsWith('--extension-path=')) extensionPath = arg.slice(17);
    else if (arg.startsWith('--require-live=')) { requireLive = arg.slice(15); if (!['byok', 'fusion'].includes(requireLive)) usage(); }
    else if (arg.startsWith('--since=')) { const value = arg.slice(8); since = Date.parse(value); if (!ISO_STAMP.test(value) || !Number.isFinite(since)) usage(); }
    else usage();
  }
  if (!fs.existsSync(extensionPath)) usage();

  const checks = [], push = (id, level, message, data) => checks.push({ id, level, message, data });

  // A. static contract
  let version = null;
  const probe = spawnSync(process.execPath,
    [path.join(__dirname, 'native-contract-report.cjs'), '--json', `--extension-path=${extensionPath}`],
    { encoding: 'utf8', maxBuffer: 64 << 20 });
  let report = null;
  if (probe.status === 0) { try { report = JSON.parse(probe.stdout); } catch { report = null; } }
  if (!report) push('contract', 'FAIL', '契约报告执行失败', { stderr: (probe.stderr || '').slice(0, 300) });
  else {
    version = report.version;
    if (report.status === 'ok') push('contract', 'PASS', `静态契约 ok(Devin ${version})`);
    else if (report.status === 'drift') push('contract', 'FAIL', '静态契约 drift', { missing: report.missing });
    else push('contract', 'FAIL', `静态契约 unavailable`, { code: report.code });
  }

  // B. runtime contract cache
  let cache = null;
  try { cache = JSON.parse(fs.readFileSync(path.join(storage, 'native-contract.json'), 'utf8')); } catch {}
  for (const c of evaluateContractCache(cache, version, contractReportSignature(report))) push('contract-cache', c.level, c.message, c.data);

  // C. installed extension identity
  const repoPkg = JSON.parse(fs.readFileSync(path.join(REPO, 'package.json'), 'utf8'));
  const installedDir = path.join(EXT_HOME, `local.devin-fusion-byok-${repoPkg.version}`);
  if (!fs.existsSync(installedDir)) push('installed', 'FAIL', `未安装该版本(${repoPkg.version})`);
  else if (!fs.existsSync(path.join(installedDir, 'src'))) push('installed', 'FAIL', '已安装目录缺少 src/');
  else {
    let instPkg = null;
    try { instPkg = JSON.parse(fs.readFileSync(path.join(installedDir, 'package.json'), 'utf8')); } catch {}
    if (!instPkg) push('installed', 'FAIL', '已安装 package.json 不可解析');
    else {
      const mismatches = ['name', 'publisher', 'version'].filter(k => instPkg[k] !== repoPkg[k]);
      if (mismatches.length) push('installed', 'FAIL', '已安装 package.json 与仓库不一致', { mismatches });
      else {
        const { diffs, emptyDirs } = compareTrees(path.join(installedDir, 'src'), path.join(REPO, 'src'));
        if (diffs.length) push('installed', 'FAIL', '已安装代码与仓库不一致,需重新打包安装', { diffs: diffs.slice(0, 10), total: diffs.length });
        else if (emptyDirs.length) push('installed', 'WARN', '已安装包含仓库已删除的空目录,建议重新打包安装', { emptyDirs: emptyDirs.slice(0, 10), total: emptyDirs.length });
        else push('installed', 'PASS', `装的正是这份代码(local.devin-fusion-byok-${repoPkg.version})`);
      }
    }
  }

  // C2. live backend health: read-only /health probe, source compared against
  // the installed copy's identity module (never the repo's — the tree diff in
  // section C already owns repo-vs-installed).
  let runtimeVerdict;
  {
    const { PORT } = require('../src/runtime/port.cjs');
    let expectedSourceId = null;
    try {
      const installedIdentity = require(path.join(installedDir, 'src/runtime/source-identity.cjs'));
      expectedSourceId = installedIdentity.runtimeIdentity(storage, true).sourceId;
    } catch {}
    const health = await fetchLiveHealth(PORT);
    const { rootIdentity } = require('../src/runtime/contract.cjs');
    runtimeVerdict = evaluateRuntimeHealth(health, { service: 'devin-fusion-byok', rootId: rootIdentity(storage).rootId, sourceId: expectedSourceId });
    push('live-backend', runtimeVerdict.level, runtimeVerdict.message, runtimeVerdict.data);
  }

  // D. runtime log aggregation
  let agg = null;
  let events = [];
  const logPath = path.join(storage, 'runtime.log');
  const logSnapshot = readRuntimeLog(logPath);
  if (logSnapshot === null) push('log', 'FAIL', '窗口内无运行记录(runtime.log 与 runtime.log.previous 均不存在)');
  else {
    events = parseLogLines(logSnapshot, hours, Date.now());
    agg = aggregateLog(events);
    if (!agg.total) push('log', 'FAIL', `窗口内(${hours}h)无运行记录`);
    else {
      push('log', 'PASS', `历史窗口内 ${agg.total} 条事件;chat-complete ${agg.chatTotal} 条(状态 ${JSON.stringify(agg.chatStatus)});chat-error ${agg.chatErrors};request-error ${agg.requestErrors}`);
      const { infos, warns } = evaluateLog(agg);
      for (const m of warns) push('log', 'WARN', m);
      for (const m of infos) push('log', 'INFO', m);
      if (agg.lastCatalog) push('log', 'INFO', `最近 catalog: ${agg.lastCatalog.rpc} models=${agg.lastCatalog.models} matrix=${agg.lastCatalog.matrix} own ${agg.lastCatalog.beforeOwn}→${agg.lastCatalog.afterOwn}`);
    }
  }
  const liveTraffic = evaluateLiveTraffic(events, runtimeVerdict, { requireLive, since });
  push('live-traffic', liveTraffic.level, liveTraffic.message, liveTraffic.data);
  const { http, transport } = liveTraffic.data.nativeChatFailures;
  if (http || transport) push('native-traffic', 'WARN', `当前 backend 观察窗原生推理失败: HTTP 非 2xx ${http} 次，转发失败/超时 ${transport} 次（与 BYOK 完成分别统计）`);

  // E. optional narrow tests
  let tests = null;
  const appRoot = findAppRoot(extensionPath);
  if (withTests && !appRoot) push('tests', 'FAIL', '无法定位产物根目录,不能运行契约窄测');
  else if (withTests) {
    const run = spawnSync(process.execPath, ['--test', ...TEST_FILES], { cwd: REPO,
      env: { ...process.env, DFBYOK_TEST_APP_ROOT: appRoot }, encoding: 'utf8', maxBuffer: 64 << 20 });
    const out = run.stdout + run.stderr;
    const num = key => { const m = out.match(new RegExp(`ℹ ${key} (\\d+)`)); return m ? Number(m[1]) : null; };
    tests = { pass: num('pass'), fail: num('fail'), skipped: num('skipped') };
    if (run.status !== 0 || tests.pass === null || tests.fail === null || tests.skipped === null) push('tests', 'FAIL', '窄测执行失败或输出无法解析');
    else if (tests.fail > 0) push('tests', 'FAIL', `窄测失败 ${tests.fail}`);
    else if (tests.skipped > 0) push('tests', 'FAIL', '测试被跳过,说明 bundle 抽取锚点漂移');
    else push('tests', 'PASS', `窄测 ${tests.pass} 通过 / 0 失败 / 0 跳过`);
  }

  const verdict = verdictOf(checks.map(c => ({ level: c.level })));
  const exitCode = verdict === 'fail' ? 1 : 0;
  if (json) {
    console.log(JSON.stringify({ verdict, exitCode, version, hours, checks, log: agg, tests }, null, 2));
  } else {
    for (const c of checks) {
      console.log(`${c.level.padEnd(4)} [${c.id}] ${c.message}${c.data ? ' ' + JSON.stringify(c.data).slice(0, 400) : ''}`);
    }
    console.log(`verdict: ${verdict}`);
    if (verdict === 'fail') console.log('建议:先重载 Devin 再复验;若「已安装代码不一致」请重新打包安装;漂移请核对 docs/native-compat-verification.md。');
    else if (verdict === 'warn') console.log('建议:窗口内有警告项,非阻断;详情见上方 WARN 行。');
  }
  process.exit(exitCode);
}

module.exports = { parseLogLines, readRuntimeLog, aggregateLog, evaluateLog, evaluateLiveTraffic, evaluateContractCache, compareTrees, verdictOf, evaluateRuntimeHealth, fetchLiveHealth, contractReportSignature };
