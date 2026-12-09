'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { compareVersions, releaseInfo, allowedUrl, createUpdater, requestBytes, verifyPackage, PAGE } = require('../src/update.cjs');
const release = version => ({ tag_name: 'v' + version, assets: [{ name: `devin-fusion-byok-${version}.vsix`, size: 10, digest: 'sha256:' + 'a'.repeat(64), browser_download_url: `${PAGE}/download/v${version}/devin-fusion-byok-${version}.vsix` }] });
function setup(extra = {}) {
  const data = new Map(); let calls = 0;
  const updater = createUpdater({ currentVersion: '0.3.33', globalState: { get: (k, d) => data.has(k) ? data.get(k) : d, update: async (k, v) => data.set(k, v) }, request: async () => { calls++; return Buffer.from(JSON.stringify(release('0.3.34'))); }, ...extra });
  return { updater, data, calls: () => calls };
}
test('stable versions compare numerically and reject invalid versions', () => {
  assert.equal(compareVersions('0.3.9', '0.3.33'), -1);
  assert.equal(compareVersions('0.3.33', '0.3.33'), 0);
  assert.equal(compareVersions('1.0.0', '0.99.99'), 1);
  for (const v of ['1.0.0-beta', '01.0.0', 'x', '99999999999999999999.0.0']) assert.throws(() => compareVersions(v, '1.0.0'));
});
test('release accepts exact trusted artifact only', () => {
  assert.equal(releaseInfo(release('0.3.34')).installable, true);
  for (const flags of [{ draft: true }, { prerelease: true }, { tag_name: 'v1.0.0-beta' }]) assert.throws(() => releaseInfo({ ...release('0.3.34'), ...flags }));
  const noDigest = release('0.3.34'); delete noDigest.assets[0].digest;
  assert.equal(releaseInfo(noDigest).installable, false);
  const wrong = release('0.3.34'); wrong.assets[0].browser_download_url = 'https://evil.example/a.vsix';
  assert.equal(releaseInfo(wrong).installable, false);
  assert.equal(releaseInfo({ ...release('0.3.34'), assets: [] }).installable, false);
});
test('redirect policy rejects untrusted schemes credentials hosts and ports', () => {
  for (const url of ['http://github.com/a', 'https://github.com.evil.test/a', 'https://user:pass@github.com/a', 'https://github.com:8443/a']) assert.throws(() => allowedUrl(url));
  assert.equal(allowedUrl('https://release-assets.githubusercontent.com/a').hostname, 'release-assets.githubusercontent.com');
});
test('checks coalesce throttle persist and manual checks bypass', async () => {
  const { updater, calls } = setup();
  await Promise.all([updater.check(), updater.check()]); assert.equal(calls(), 1);
  assert.equal(updater.snapshot().phase, 'available');
  await updater.check(); assert.equal(calls(), 1);
  await updater.check({ force: true }); assert.equal(calls(), 2);
  await updater.ignore(); assert.equal(updater.snapshot().ignored, true);
  await updater.setAutoCheck(false); assert.equal(updater.snapshot().autoCheck, false);
  updater.dispose(); await updater.check({ force: true }); assert.equal(calls(), 2);
});
test('lower and equal versions never offer installation', async () => {
  for (const [version, phase] of [['0.3.23', 'ahead'], ['0.3.33', 'current']]) {
    const { updater } = setup({ request: async () => Buffer.from(JSON.stringify(release(version))) });
    await updater.check(); assert.equal(updater.snapshot().phase, phase); assert.equal(updater.snapshot().canInstall, false); updater.dispose();
  }
});
test('network failure is not latest and does not leak error details', async () => {
  const { updater } = setup({ request: async () => { throw Error('secret signed url'); } });
  await updater.check(); assert.equal(updater.snapshot().phase, 'error'); assert.doesNotMatch(JSON.stringify(updater.snapshot()), /secret/); updater.dispose();
});
test('cancelled confirmation never downloads or installs', async () => {
  let installs = 0; const { updater, calls } = setup({ confirm: async () => false, install: async () => installs++ });
  await updater.check(); await updater.installUpdate(); assert.equal(calls(), 1); assert.equal(installs, 0); updater.dispose();
});
test('transport enforces HTTP status byte limits redirect restrictions and timeout', async () => {
  const url = 'https://api.github.com/a';
  for (const response of [new Response('bad', { status: 429 }), new Response('12345'), new Response('', { status: 302, headers: { location: 'https://evil.test/x' } })]) {
    await assert.rejects(requestBytes(url, { limit: 4, fetchImpl: async () => response }));
  }
  await assert.rejects(requestBytes(url, { limit: 10, timeout: 10, fetchImpl: (_, { signal }) => new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(Error('timeout')))) }));
  assert.equal((await requestBytes(url, { limit: 10, fetchImpl: async () => new Response('ok') })).toString(), 'ok');
});
test('transferBytes resolves a null 200 body as an empty buffer', async () => {
  const { transferBytes } = require('../src/update/transfer.cjs');
  const body = await transferBytes('https://api.github.com/a', { limit: 1,
    open: async () => ({ status: 200, length: 0, body: null, cancel: async () => {} }) });
  assert.equal(Buffer.isBuffer(body), true);
  assert.equal(body.length, 0);
});

test('both package manifests must match trusted identity', async () => {
  const pkg = { name: 'devin-fusion-byok', publisher: 'local', version: '1.0.0' };
  const run = xml => async (_, args) => ({ stdout: args[2].endsWith('.json') ? JSON.stringify(pkg) : xml });
  await verifyPackage('file', '1.0.0', run('<Identity Id="devin-fusion-byok" Publisher="local" Version="1.0.0"/>'));
  for (const xml of ['<Identity Id="other" Publisher="local" Version="1.0.0"/>', '<!DOCTYPE x><Identity/>', '<Identity/><Identity/>']) await assert.rejects(verifyPackage('file', '1.0.0', run(xml)));
  await assert.rejects(verifyPackage('file', '1.0.1', run('<Identity/>')));
});
test('install validates hash size and package, supports retry, preserves file until installer exits', async () => {
  const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), crypto = require('node:crypto');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'update-test-'));
  try {
    const bytes = Buffer.from('test artifact'); const info = release('0.3.34');
    info.assets[0].size = bytes.length; info.assets[0].digest = 'sha256:' + crypto.createHash('sha256').update(bytes).digest('hex');
    let wrong = true, fail = true, installs = 0, verified = 0;
    const { updater } = setup({ storagePath: root, confirm: async () => true,
      request: async url => url.includes('/latest') ? Buffer.from(JSON.stringify(info)) : wrong ? Buffer.from('bad') : bytes,
      verify: async () => { verified++; }, install: async ({ path: file }) => { installs++; assert.equal(fs.existsSync(file), true); if (fail) throw Error('private'); }
    });
    await updater.check(); await updater.installUpdate(); assert.equal(installs, 0); assert.equal(verified, 0);
    wrong = false; await updater.installUpdate(); assert.equal(installs, 1); assert.equal(updater.snapshot().phase, 'available');
    fail = false; await Promise.all([updater.installUpdate(), updater.installUpdate()]); assert.equal(installs, 2); assert.equal(updater.snapshot().phase, 'installed');
    assert.deepEqual(fs.readdirSync(root), []); updater.dispose();
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
test('disposed pending checks cannot publish or notify, preferences suppress automatic work', async () => {
  let resolve, notified = 0;
  const { updater } = setup({ request: () => new Promise(r => { resolve = r; }), notify: () => notified++ });
  const pending = updater.check(); updater.dispose(); resolve(Buffer.from(JSON.stringify(release('0.3.34')))); await pending;
  assert.equal(notified, 0); assert.equal(updater.snapshot().latestVersion, null);
  const other = setup(); await other.updater.setAutoCheck(false); await other.updater.check(); assert.equal(other.calls(), 0);
  await other.updater.check({ force: true }); assert.equal(other.calls(), 1); other.updater.dispose();
});
test('controller routes updates separately from model settings and only opens trusted snapshot URL', async () => {
  const { createPanelController } = require('../src/panel/controller.cjs');
  const posts = [], actions = []; let receive, close;
  const disposable = { dispose() {} };
  const panel = { webview: { postMessage: async m => posts.push(m), onDidReceiveMessage: fn => { receive = fn; return disposable; } }, onDidDispose: fn => { close = fn; return disposable; }, dispose: () => close() };
  const state = { releaseUrl: PAGE };
  const updater = { snapshot: () => state, check: async o => actions.push(['check', o.force]), installUpdate: async () => actions.push(['install']), ignore: async () => actions.push(['ignore']), setAutoCheck: async enabled => actions.push(['auto', enabled]) };
  const dispatched = [];
  const controller = createPanelController({ vscode: { ViewColumn: { Active: 1 }, window: { createWebviewPanel: () => panel }, Uri: { parse: x => x }, env: { openExternal: async url => actions.push(['url', url]) } }, context: { subscriptions: [] },
    manager: { state: () => ({}), dispatch: async (type, payload) => { dispatched.push([type, payload]); throw Error('must not touch model settings'); } }, safeError: () => ({ message: 'error' }), updater });
  controller.open();
  for (const type of ['state','check','install','ignore','auto','release']) await receive({ id: type, type: 'update.' + type, payload: { enabled: false, url: 'https://evil.test' } });
  await receive({ id: 'proxy', type: 'update.proxy', payload: { value: 'http://127.0.0.1:7897' } });
  assert.deepEqual(actions, [['check', true], ['install'], ['ignore'], ['auto', false], ['url', state.releaseUrl]],
    'a retired update.proxy message triggers no check, install or navigation');
  assert.deepEqual(dispatched, [],
    'a retired update.proxy message writes no configuration');
  assert.equal(posts.filter(p => p.type === 'update-state').length, 7); panel.dispose();
});
test('requestBytes accepts content-length exactly at the limit and enforces streamed size', async () => {
  const url = 'https://api.github.com/a';
  assert.equal((await requestBytes(url, { limit: 5, fetchImpl: async () => new Response('12345') })).toString(), '12345');
  const stream = new ReadableStream({ start(controller) { controller.enqueue(new Uint8Array([120, 120])); controller.enqueue(new Uint8Array([120, 120])); controller.close(); } });
  await assert.rejects(requestBytes(url, { limit: 3, fetchImpl: async () => new Response(stream) }), error => error.message === 'size');
});

test('requestBytes follows five redirects and rejects the sixth without a seventh request', async () => {
  const calls = [];
  const fetchImpl = async url => {
    calls.push(url);
    if (calls.length <= 5) return new Response(null, { status: 302, headers: { location: 'https://api.github.com/r' + calls.length } });
    return new Response('done');
  };
  assert.equal((await requestBytes('https://api.github.com/r0', { limit: 10, fetchImpl })).toString(), 'done');
  assert.equal(calls.length, 6, 'five hops plus the final request');
  calls.length = 0;
  const looping = async url => { calls.push(url); return new Response(null, { status: 302, headers: { location: 'https://api.github.com/x' } }); };
  await assert.rejects(requestBytes('https://api.github.com/x', { limit: 10, fetchImpl: looping }), error => error.message === 'redirect');
  assert.equal(calls.length, 6, 'the seventh request is never issued');
});

test('requestBytes rejects a redirect without Location and honours pre-call and mid-read aborts', async () => {
  await assert.rejects(requestBytes('https://api.github.com/x', { limit: 10, fetchImpl: async () => new Response(null, { status: 302 }) }),
    error => error.message === 'redirect');
  const pre = new AbortController(); pre.abort();
  let preCalls = 0;
  await assert.rejects(requestBytes('https://api.github.com/x', { limit: 10, signal: pre.signal,
    fetchImpl: () => { preCalls++; throw Error('must not be called'); } }),
    error => error.message === 'aborted');
  assert.equal(preCalls, 0);
  const mid = new AbortController();
  let cancelled = false;
  const stream = new ReadableStream({
    async pull(controller) { mid.abort(); controller.enqueue(new Uint8Array(1)); },
    cancel() { cancelled = true; },
  });
  await assert.rejects(requestBytes('https://api.github.com/x', { limit: 10, signal: mid.signal,
    fetchImpl: async () => new Response(stream) }));
  assert.ok(cancelled, 'aborting mid-read cancels the body reader');
});

test('requests without a proxy keep using the injected fetch implementation', async () => {
  let calls = 0;
  const body = await requestBytes('https://api.github.com/x', { limit: 10, fetchImpl: async () => { calls++; return new Response('ok'); } });
  assert.equal(body.toString(), 'ok');
  assert.equal(calls, 1);
});
test('a configured proxy compiles to a policy snapshot handed to the request layer', async () => {
  const seen = [];
  const { updater } = setup({ proxySettings: () => ({ httpProxy: 'http://user:pass@127.0.0.1:7897',
      httpsProxy: 'http://user:pass@127.0.0.1:7897', noProxy: [] }),
    request: async (url, options) => { seen.push(options.proxyPolicy); return Buffer.from(JSON.stringify(release('0.3.34'))); } });
  await updater.check();
  assert.equal(updater.snapshot().phase, 'available');
  assert.equal(seen.length, 1);
  assert.equal(seen[0].httpsProxy.url.hostname, '127.0.0.1');
  assert.equal(seen[0].httpsProxy.url.port, '7897');
  assert.equal(seen[0].httpsProxy.authorization, 'Basic ' + Buffer.from('user:pass').toString('base64'));
  assert.ok(Object.isFrozen(seen[0]), 'the request sees the immutable snapshot, not live settings');
  updater.dispose();
});
test('proxy settings are re-read per operation, never cached across check and install', async () => {
  const seen = [];
  let current = { httpProxy: 'http://127.0.0.1:1111', httpsProxy: 'http://127.0.0.1:1111', noProxy: [] };
  const bytes = Buffer.from('artifact');
  const crypto = require('node:crypto');
  const info = release('0.3.34');
  info.assets[0].size = bytes.length;
  info.assets[0].digest = 'sha256:' + crypto.createHash('sha256').update(bytes).digest('hex');
  const os = require('node:os'), fs = require('node:fs'), path = require('node:path');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'update-proxy-swap-'));
  const { updater } = setup({ storagePath: root, confirm: async () => true,
    proxySettings: () => current,
    request: async (url, options) => { seen.push(options.proxyPolicy.httpsProxy?.url.port ?? null);
      return url.includes('/latest') ? Buffer.from(JSON.stringify(info)) : bytes; },
    verify: async () => {}, install: async () => {} });
  try {
    await updater.check({ force: true });
    current = { httpProxy: 'http://127.0.0.1:2222', httpsProxy: 'http://127.0.0.1:2222', noProxy: [] };
    await updater.installUpdate();
    assert.deepEqual(seen, ['1111', '2222'], 'each operation compiles a fresh snapshot');
    updater.dispose();
  } finally { fs.rmSync(root, { recursive: true, force: true }); updater.dispose(); }
});
test('an invalid proxy configuration fails the check without any network request or secret echo', async () => {
  let calls = 0;
  const { updater } = setup({ proxySettings: () => ({ httpProxy: 'socks5://127.0.0.1:9', httpsProxy: '', noProxy: [] }),
    request: async () => { calls++; return Buffer.from('{}'); } });
  await updater.check();
  assert.equal(updater.snapshot().phase, 'error');
  assert.equal(updater.snapshot().error,
    '检查更新失败：Devin 代理配置无效，请检查 http.proxy / http.noProxy 或代理环境变量。不代表已是最新版。');
  assert.equal(calls, 0);
  assert.doesNotMatch(JSON.stringify(updater.snapshot()), /socks5/);
  updater.dispose();
});
test('update view is plain text and does not expose release payload as HTML', () => {
  const { updateMarkup, updateScript } = require('../src/panel/update-view.cjs');
  assert.match(updateMarkup(), /update-install/); assert.doesNotMatch(updateMarkup(), /http\.proxy|http\.noProxy|update\.proxyFollow/);
  for (const id of ['update-check', 'update-auto', 'update-release', 'update-status'])
    assert.match(updateMarkup(), new RegExp('id="' + id + '"'));
  assert.equal((updateMarkup().match(/class="setting"/g) || []).length, 2, 'no leftover empty proxy card');
  assert.doesNotMatch(updateMarkup(), /update-proxy|update\.proxy'|update\.proxy"/);
  assert.match(updateScript(), /textContent/); assert.doesNotMatch(updateScript(), /innerHTML/);
  assert.doesNotThrow(() => new Function('vscode', updateScript()));
});

test('the update view carries no proxy editing controls or update.proxy messages', () => {
  const { updateMarkup, updateScript } = require('../src/panel/update-view.cjs');
  assert.doesNotMatch(updateMarkup(), /update-proxy|type="text"/, 'no editable proxy input remains');
  const posts = [], elements = new Map();
  const stub = () => ({ listeners: {}, value: '', checked: false, hidden: false,
    disabled: false, textContent: '', addEventListener(name, listener) { this.listeners[name] = listener; },
    click() { this.listeners.click?.(); } });
  const document = { getElementById: id => { if (!elements.has(id)) elements.set(id, stub()); return elements.get(id); },
    activeElement: null };
  new Function('vscode', 'document', 'window', updateScript())(
    { postMessage: message => posts.push(message) }, document, { addEventListener() {} });
  assert.equal(posts.some(message => message.type === 'update.proxy'), false);
  assert.deepEqual(posts.map(m => m.type), ['update.state'],
    'script only asks for state on load — every listener is for existing actions');
});

test('requestBytes defaults to directFetch without touching the ambient fetch', async t => {
  const path = require('node:path');
  const { createSandboxLoader } = require('./helpers/sandbox.cjs');
  const calls = [];
  const loader = createSandboxLoader({ filename: path.resolve(__dirname, '../src/update/updater.cjs'),
    overrides: { [path.resolve(__dirname, '../src/network/direct-fetch.cjs')]: {
      directFetch: async (url, options) => { calls.push({ url, redirect: options?.redirect }); return new Response('ok'); } } } });
  t.after(() => loader.assertStubsUsed('update default transport'));
  t.mock.method(globalThis, 'fetch', () => { throw Error('ambient fetch must not be used'); });
  const body = await loader.module.exports.requestBytes('https://api.github.com/x', { limit: 10 });
  assert.equal(body.toString(), 'ok');
  assert.deepEqual(calls, [{ url: 'https://api.github.com/x', redirect: 'manual' }],
    'the direct transport is the default; the sandbox has no ambient fetch at all');
});

test('the snapshot never echoes proxy state, addresses or credentials', async () => {
  const secret = 'http://user:s3cret-token@127.0.0.1:7897';
  const { updater } = setup({ proxySettings: () => ({ httpProxy: secret, httpsProxy: secret, noProxy: [] }),
    request: async () => { throw new Error('boom'); } });
  const snap = updater.snapshot();
  assert.equal('proxy' in snap, false);
  assert.equal('updateProxy' in snap, false);
  await updater.check();
  assert.doesNotMatch(JSON.stringify(updater.snapshot()), /s3cret-token|user:|127\.0\.0\.1:7897/);
  updater.dispose();
});

test('a throwing proxySettings getter surfaces as the fixed invalid-proxy error', async () => {
  const { updater } = setup({ proxySettings: () => { throw new Error('config read failed'); } });
  await updater.check();
  assert.equal(updater.snapshot().phase, 'error');
  assert.equal(updater.snapshot().error,
    '检查更新失败：Devin 代理配置无效，请检查 http.proxy / http.noProxy 或代理环境变量。不代表已是最新版。');
  assert.doesNotMatch(JSON.stringify(updater.snapshot()), /config read failed/);
  updater.dispose();
});

test('src/update.cjs stays a pure compatibility facade over update/updater.cjs', () => {
  const facade = require('../src/update.cjs');
  const impl = require('../src/update/updater.cjs');
  assert.deepEqual(Object.keys(facade), Object.keys(impl));
  assert.equal(facade.REPOSITORY, impl.REPOSITORY);
  assert.equal(facade.PAGE, impl.PAGE);
  for (const key of ['compareVersions', 'parseVersion', 'releaseInfo', 'allowedUrl', 'requestBytes', 'verifyPackage', 'createUpdater', 'createUpdateHost'])
    assert.equal(facade[key], impl[key]);
});

test('createUpdateHost installs through execFile argv and never a shell string', async () => {
  const fs = require('node:fs'), os = require('node:os'), path = require('node:path'),
    crypto = require('node:crypto'), { execFileSync } = require('node:child_process');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'update-host-'));
  const appRoot = path.join(dir, 'app');
  fs.mkdirSync(path.join(appRoot, 'bin'), { recursive: true });
  fs.writeFileSync(path.join(appRoot, 'bin', 'devin-desktop'), '#!/bin/sh\n');
  const storage = path.join(dir, 'storage');
  // A real zip is required: verifyPackage runs the genuine /usr/bin/unzip.
  const stage = path.join(dir, 'stage');
  fs.mkdirSync(path.join(stage, 'extension'), { recursive: true });
  fs.writeFileSync(path.join(stage, 'extension', 'package.json'),
    JSON.stringify({ name: 'devin-fusion-byok', publisher: 'local', version: '9.9.9' }));
  fs.writeFileSync(path.join(stage, 'extension.vsixmanifest'),
    '<?xml version="1.0"?><PackageManifest><Identity Id="devin-fusion-byok" Publisher="local" Version="9.9.9"/></PackageManifest>');
  const vsix = path.join(dir, 'devin-fusion-byok-9.9.9.vsix');
  execFileSync('/usr/bin/zip', ['-q', '-r', vsix, '.'], { cwd: stage });
  const bytes = fs.readFileSync(vsix);
  const pkg = require('../package.json');
  const releaseBody = JSON.stringify({ tag_name: 'v9.9.9', assets: [{ name: 'devin-fusion-byok-9.9.9.vsix',
    size: bytes.length, digest: 'sha256:' + crypto.createHash('sha256').update(bytes).digest('hex'),
    browser_download_url: `${PAGE}/download/v9.9.9/devin-fusion-byok-9.9.9.vsix` }] });
  const calls = [];
  const run = async (file, argv, options) => { calls.push([file, argv, options]); return { stdout: '', stderr: '' }; };
  const { createUpdateHost } = require('../src/update/updater.cjs');
  const updater = createUpdateHost({
    vscode: { env: { appRoot },
      commands: { registerCommand: () => ({ dispose() {} }), executeCommand: async () => undefined },
      window: { showWarningMessage: async () => '安装更新', showInformationMessage: async () => undefined } },
    context: { globalState: { get: (k, d) => d, update: async () => {} },
      globalStorageUri: { fsPath: storage }, subscriptions: [] },
    onChange() {}, proxySettings: () => ({ httpProxy: '', httpsProxy: '', noProxy: [] }), run,
    request: async url => url.includes('/download/') ? bytes : Buffer.from(releaseBody)
  });
  try {
    await updater.check();
    assert.equal(updater.snapshot().canInstall, true, 'a newer digest-verified release is installable');
    await updater.installUpdate();
    assert.equal(updater.snapshot().phase, 'installed');
    assert.equal(calls.length, 1, 'install ran exactly once');
    const [file, argv, options] = calls[0];
    assert.ok(path.isAbsolute(file) && file.endsWith('/bin/devin-desktop'), 'argv0 is the packaged CLI path');
    assert.ok(Array.isArray(argv), 'arguments must stay an array, never a shell string');
    assert.equal(argv[0], '--install-extension');
    assert.ok(path.isAbsolute(argv[1]) && argv[1].endsWith('.vsix'), 'argv1 is the downloaded package path');
    assert.equal('shell' in options, false, 'no shell option may ever appear');
  } finally { updater.dispose(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('requestBytes re-evaluates noProxy per redirect hop on one snapshot', async t => {
  const path = require('node:path');
  const { createSandboxLoader } = require('./helpers/sandbox.cjs');
  const { IncomingMessage } = require('node:http');
  const direct = [], proxied = [];
  const fakeResponse = (status, location) => {
    const socket = new (require('node:stream').Readable)({ read() { this.push(null); } });
    const res = new IncomingMessage(socket);
    res.statusCode = status; res.headers = location ? { location } : {};
    return res;
  };
  const loader = createSandboxLoader({ filename: path.resolve(__dirname, '../src/update/download.cjs'),
    overrides: {
      [path.resolve(__dirname, '../src/network/direct-fetch.cjs')]: {
        directFetch: async url => { direct.push(url);
          return url.endsWith('/final') ? new Response('done')
            : new Response(null, { status: 302, headers: { location: 'https://release-assets.githubusercontent.com/final' } }); } },
      [path.resolve(__dirname, '../src/update/proxy-transport.cjs')]: {
        request: async (target, options) => { proxied.push({ target: target.href, proxy: options.proxy.url.host });
          return target.href.endsWith('/via-proxy') ? fakeResponse(200)
            : fakeResponse(302, 'https://api.github.com/final'); },
      },
    } });
  t.after(() => loader.assertStubsUsed('per-hop routing'));
  const { requestBytes } = loader.module.exports;
  const policy = { httpProxy: 'http://127.0.0.1:7897', httpsProxy: 'http://127.0.0.1:7897',
    noProxy: ['release-assets.githubusercontent.com'] };
  // noProxy covers api.github.com: the start hops direct, the redirect into
  // release-assets takes the proxy, and its second redirect back onto
  // api.github.com leaves the proxy again on the same snapshot.
  const { compileProxyPolicy } = require('../src/network/proxy-policy.cjs');
  const compiled = compileProxyPolicy({ ...policy, noProxy: ['api.github.com'] });
  const body = await requestBytes('https://api.github.com/start', { limit: 16, proxyPolicy: compiled });
  assert.equal(body.toString(), 'done');
  assert.deepEqual(direct, ['https://api.github.com/start', 'https://api.github.com/final'],
    'noProxy-listed hosts dial directly on every hop');
  assert.deepEqual(proxied, [{ target: 'https://release-assets.githubusercontent.com/final', proxy: '127.0.0.1:7897' }],
    'the redirect target re-evaluates noProxy and takes the proxy');

  // Mirror direction: proxied first hop redirecting to a noProxy bypass.
  const direct2 = [], proxied2 = [];
  const loader2 = createSandboxLoader({ filename: path.resolve(__dirname, '../src/update/download.cjs'),
    overrides: {
      [path.resolve(__dirname, '../src/network/direct-fetch.cjs')]: {
        directFetch: async url => { direct2.push(url); return new Response('done'); } },
      [path.resolve(__dirname, '../src/update/proxy-transport.cjs')]: {
        request: async (target, options) => { proxied2.push(target.href);
          return fakeResponse(302, 'https://release-assets.githubusercontent.com/final'); } },
    } });
  t.after(() => loader2.assertStubsUsed('per-hop routing mirror'));
  const compiled2 = compileProxyPolicy({ ...policy, noProxy: ['release-assets.githubusercontent.com'] });
  const body2 = await loader2.module.exports.requestBytes('https://api.github.com/start', { limit: 16, proxyPolicy: compiled2 });
  assert.equal(body2.toString(), 'done');
  assert.deepEqual(proxied2, ['https://api.github.com/start']);
  assert.deepEqual(direct2, ['https://release-assets.githubusercontent.com/final'],
    'a redirect into a noProxy host leaves the proxy on the same snapshot');
});

test('check failures classify transport errors into fixed diagnostics without echo', async () => {
  const MARKER = 'fixture-marker';
  const CHECK_FAILED_TEXT = '检查更新失败：无法连接 GitHub。若需经代理访问，请检查 Devin 的 http.proxy / http.noProxy 设置。不代表已是最新版。';
  const RELEASE_INVALID_TEXT = '检查更新失败：GitHub 返回的正式版数据无效。不代表已是最新版。';
  const RATE_LIMITED = '检查更新失败：GitHub 请求受限，请稍后手动重试。';
  const cases = [
    ['403 with an exhausted quota header is rate limiting', async () => new Response(MARKER, { status: 403, headers: { 'x-ratelimit-remaining': '0' } }), RATE_LIMITED],
    ['403 without the header stays a plain refusal', async () => new Response(MARKER, { status: 403 }), '检查更新失败：GitHub 拒绝访问（HTTP 403）。'],
    ['a duplicated header is not an exact quota signal', async () => new Response(MARKER, { status: 403, headers: { 'x-ratelimit-remaining': '0, 0' } }), '检查更新失败：GitHub 拒绝访问（HTTP 403）。'],
    ['a malformed header is not an exact quota signal', async () => new Response(MARKER, { status: 403, headers: { 'x-ratelimit-remaining': '00' } }), '检查更新失败：GitHub 拒绝访问（HTTP 403）。'],
    ['429 needs no header to be rate limiting', async () => new Response(MARKER, { status: 429 }), RATE_LIMITED],
    ['404 reports the missing release', async () => new Response(MARKER, { status: 404 }), '检查更新失败：未找到正式版（HTTP 404）。'],
    ['other statuses echo only the numeric code', async () => new Response(MARKER, { status: 503 }), '检查更新失败：GitHub 返回 HTTP 503。'],
    ['malformed JSON is an invalid release, not a transport failure', async () => new Response(MARKER), RELEASE_INVALID_TEXT],
    ['an unparseable tag is an invalid release', async () => new Response(JSON.stringify({ tag_name: MARKER })), RELEASE_INVALID_TEXT],
    ['an oversized content-length is a size failure', async () => new Response('x', { headers: { 'content-length': String(2 * 1024 * 1024) } }), '检查更新失败：GitHub 响应超过大小限制。'],
    ['a transport error carries only the fixed connectivity copy', async () => { throw new Error(MARKER); }, CHECK_FAILED_TEXT],
  ];
  for (const [name, respond, expected] of cases) {
    let calls = 0;
    const fetchImpl = async (...args) => { calls++; return respond(...args); };
    const { updater } = setup({ request: (url, options) => requestBytes(url, { ...options, fetchImpl }) });
    await updater.check({ force: true });
    const snap = updater.snapshot();
    assert.equal(snap.phase, 'error', name);
    assert.equal(snap.error, expected, name);
    assert.equal(snap.latestVersion, null, name + ': a failed check is not a latest release');
    assert.equal(snap.canInstall, false, name + ': a failed check is not installable');
    assert.doesNotMatch(JSON.stringify(snap), new RegExp(MARKER), name + ': no payload text reaches the snapshot');
    assert.equal(calls, 1, name + ': the transport ran exactly once');
    updater.dispose();
  }
});

test('a synchronously throwing request cannot poison the pending cache', async () => {
  let calls = 0;
  const { updater } = setup({
    request: (url, options) => {
      calls++;
      if (calls === 1) throw new Error('sync transport failure');
      return requestBytes(url, { ...options, fetchImpl: async () => new Response(JSON.stringify(release('0.3.34'))) });
    }
  });
  await updater.check({ force: true });
  assert.equal(calls, 1);
  assert.equal(updater.snapshot().phase, 'error');
  assert.equal(updater.snapshot().latestVersion, null);
  await updater.check({ force: true });
  assert.equal(calls, 2, 'a second forced check runs the transport again instead of returning a stale pending promise');
  assert.equal(updater.snapshot().phase, 'available');
  updater.dispose();
});

test('a proxy failure never falls back to a direct retry', async t => {
  const path = require('node:path');
  const { createSandboxLoader } = require('./helpers/sandbox.cjs');
  let directCalls = 0;
  const loader = createSandboxLoader({ filename: path.resolve(__dirname, '../src/update/download.cjs'),
    overrides: {
      [path.resolve(__dirname, '../src/network/direct-fetch.cjs')]: {
        directFetch: async () => { directCalls++; return new Response('must not dial'); } },
      [path.resolve(__dirname, '../src/update/proxy-transport.cjs')]: {
        request: async () => { throw new Error('proxy down'); } },
    } });
  t.after(() => loader.assertStubsUsed('no proxy fallback'));
  const { compileProxyPolicy } = require('../src/network/proxy-policy.cjs');
  const policy = compileProxyPolicy({ httpProxy: 'http://127.0.0.1:9', httpsProxy: 'http://127.0.0.1:9', noProxy: [] });
  await assert.rejects(loader.module.exports.requestBytes('https://api.github.com/x', { limit: 10, proxyPolicy: policy }), /proxy down/);
  assert.equal(directCalls, 0);
});
