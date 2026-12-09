const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { checkNativeContract, scanMarkers, sha256, artifacts, PROBE_VERSION, REQUIRED, INFORMATIONAL } = require('../src/activation/native-contract.cjs');

const { after } = require('node:test');
const roots = [];
const tmpdir = () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'native-contract-'));
  roots.push(root);
  return root;
};
// fakeApp() builds an install root per call, so cleanup is registered once for
// the file: an abandoned root would survive the run and pile up in $TMPDIR.
after(() => { for (const root of roots) fs.rmSync(root, { recursive: true, force: true }); });

const ALL_CLI = [...REQUIRED.cli, ...INFORMATIONAL.cli];
const ALL_LS = [...REQUIRED.ls, ...INFORMATIONAL.ls];
const ALL_DESKTOP = [...REQUIRED.desktop, ...(INFORMATIONAL.desktop || [])];
const ALL_ACP = [...REQUIRED.acp, ...INFORMATIONAL.acp];
const ALL_EXTHOST = [...REQUIRED.exthost, ...INFORMATIONAL.exthost];

// Production layout: extensionPath is the windsurf extension dir itself
// (what vscode.extensions.getExtension reports), not the devin subdir.
function fakeApp({ cliMarkers = ALL_CLI, lsMarkers = ALL_LS,
    desktopMarkers = ALL_DESKTOP, acpMarkers = ALL_ACP, exthostMarkers = ALL_EXTHOST,
    version = '3.11.216' } = {}) {
  const root = tmpdir();
  const app = path.join(root, 'Devin.app', 'Contents', 'Resources', 'app');
  const ext = path.join(app, 'extensions', 'windsurf');
  const write = (file, markers) => {
    if (markers === null) return;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, Buffer.concat(markers.map(m => Buffer.from(m))));
  };
  write(path.join(ext, 'devin', 'bin', 'devin'), cliMarkers);
  write(path.join(ext, 'bin', 'language_server_macos_arm'), lsMarkers);
  write(path.join(app, 'out', 'vs', 'workbench', 'workbench.desktop.main.js'), desktopMarkers);
  write(path.join(ext, 'dist', 'extension.js'), acpMarkers);
  write(path.join(app, 'out', 'vs', 'workbench', 'api', 'node', 'extensionHostProcess.js'), exthostMarkers);
  fs.writeFileSync(path.join(app, '..', '..', 'Info.plist'),
    `<?xml version="1.0"?><plist><dict><key>CFBundleShortVersionString</key>\n<string>${version}</string></dict></plist>`);
  return { root, extensionPath: ext, cacheFile: path.join(root, 'native-contract.json'),
    files: artifacts(ext) };
}

test('first run scans, reports ok and writes a signature-keyed cache', async () => {
  const { extensionPath, cacheFile, files } = fakeApp();
  const logs = [];
  const result = await checkNativeContract({ extensionPath, cacheFile, log: (k, v) => logs.push([k, v]) });
  assert.equal(result.status, 'ok');
  assert.equal(result.appVersion, '3.11.216');
  assert.deepEqual(logs.map(([k]) => k), ['native-contract-ok']);
  const cache = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
  const sig = [files.cli, files.ls, files.desktop, files.acp, files.exthost]
    .map(f => sha256(f));
  const sigJoined = (await Promise.all(sig)).join(':');
  assert.equal(cache.signature, sigJoined);
  assert.equal(Object.keys(cache.stat).length, 5, 'stat covers every artifact');
  assert.deepEqual(result.missing, {});
  assert.equal(cache.status, 'ok');
});

test('a second run reuses the cache without rescanning or logging', async () => {
  const { extensionPath, cacheFile, files } = fakeApp();
  const first = await checkNativeContract({ extensionPath, cacheFile });
  assert.equal(first.status, 'ok');
  // Seed a drift verdict under the same binary signature: all markers are
  // actually present, so a real scan would report ok. 'reused' echoing the
  // seeded missing list proves the cache answered and nothing was rescanned.
  const cache = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
  fs.writeFileSync(cacheFile, JSON.stringify({ ...cache, status: 'drift',
    missing: { cli: ['GetCliModelConfigs'] } }));
  const logs = [];
  const result = await checkNativeContract({ extensionPath, cacheFile, log: (k, v) => logs.push([k, v]) });
  assert.equal(result.reused, true);
  assert.equal(result.status, 'drift', 'the cached verdict is reported, not flattened to reused');
  assert.equal(result.appVersion, '3.11.216');
  assert.deepEqual(result.missing, { cli: ['GetCliModelConfigs'] });
  assert.equal(logs.length, 0);
  // Signature covers the bytes: a changed binary is rescanned, not reused.
  fs.writeFileSync(files.cli, 'changed');
  const drift = await checkNativeContract({ extensionPath, cacheFile });
  assert.notEqual(drift.status, 'reused');
});

test('a missing required marker reports drift with the artifact grouped', async () => {
  const { extensionPath, cacheFile, files } = fakeApp({ lsMarkers: ALL_LS.filter(m => m !== 'cascade_model_config_data') });
  const logs = [];
  const result = await checkNativeContract({ extensionPath, cacheFile, log: (k, v) => logs.push([k, v]) });
  assert.equal(result.status, 'drift');
  assert.deepEqual(result.missing.ls, ['cascade_model_config_data']);
  assert.equal(logs.length, 1);
  assert.equal(logs[0][0], 'native-contract-drift');
  assert.ok(logs[0][1].missing.ls.includes('cascade_model_config_data'));
});

test('missing informational markers still pass but are recorded', async () => {
  const { extensionPath, cacheFile, files } = fakeApp({ cliMarkers: ALL_CLI.filter(m => m !== 'max_turn_requests') });
  const logs = [];
  const result = await checkNativeContract({ extensionPath, cacheFile, log: (k, v) => logs.push([k, v]) });
  assert.equal(result.status, 'ok');
  assert.deepEqual(result.informational.cli, ['max_turn_requests']);
  assert.equal(logs[0][0], 'native-contract-ok');
});

test('a missing binary reports unavailable, logs once, and writes no cache', async () => {
  const { extensionPath, cacheFile, files } = fakeApp({ cliMarkers: null });
  const logs = [];
  const result = await checkNativeContract({ extensionPath, cacheFile, log: (k, v) => logs.push([k, v]) });
  assert.equal(result.status, 'unavailable');
  assert.equal(result.code, 'artifact-missing');
  assert.deepEqual(logs.map(([k]) => k), ['native-contract-unavailable']);
  assert.equal(fs.existsSync(cacheFile), false);
});

test('a corrupt cache file is treated as no cache and rescanned', async () => {
  const { extensionPath, cacheFile, files } = fakeApp();
  fs.writeFileSync(cacheFile, '{ not json');
  const result = await checkNativeContract({ extensionPath, cacheFile });
  assert.equal(result.status, 'ok');
  const cache = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
  assert.equal(cache.status, 'ok');
});

test('markers spanning the 4 MB chunk boundary are still found', async () => {
  const { extensionPath, cacheFile, files } = fakeApp({ cliMarkers: [], lsMarkers: [], desktopMarkers: [] });
  const marker = Buffer.from('cascade_model_config_data');
  const file = files.ls;
  // First half of the marker ends exactly at the 4 MB read boundary, second
  // half starts the next chunk: only the overlapping carry finds it whole.
  const filler = Buffer.alloc(4 * 1024 * 1024 - 10, 0x41);
  fs.writeFileSync(file, Buffer.concat([filler, marker, Buffer.alloc(100, 0x42)]));
  const found = await scanMarkers(file, ['cascade_model_config_data']);
  assert.ok(found.has('cascade_model_config_data'), 'a split marker must not be missed');
});

test('non-darwin platforms report unsupported without scanning or logging', async () => {
  const { extensionPath, cacheFile, files } = fakeApp();
  const logs = [];
  const result = await checkNativeContract({ extensionPath, cacheFile, platform: 'linux', log: (k, v) => logs.push([k, v]) });
  assert.equal(result.status, 'unsupported');
  assert.equal(logs.length, 0);
  assert.equal(fs.existsSync(cacheFile), false);
});

test('a matching stat short-circuits before any file read stream opens', async () => {
  const { extensionPath, cacheFile, files } = fakeApp();
  assert.equal((await checkNativeContract({ extensionPath, cacheFile })).status, 'ok');
  const cache = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
  fs.writeFileSync(cacheFile, JSON.stringify({ ...cache, status: 'drift', missing: { cli: ['GetUserStatus'] } }));
  let streams = 0;
  const orig = fs.createReadStream;
  fs.createReadStream = (...a) => { streams++; return orig(...a); };
  try {
    const result = await checkNativeContract({ extensionPath, cacheFile });
    assert.equal(result.reused, true);
    assert.equal(result.status, 'drift');
    assert.deepEqual(result.missing, { cli: ['GetUserStatus'] }, 'the seeded verdict echoes back untouched');
    assert.equal(streams, 0, 'a stat hit must not even hash the binaries');
  } finally { fs.createReadStream = orig; }
});

test('an mtime-only change is reused by signature and the stat is restamped', async () => {
  const { extensionPath, cacheFile, files } = fakeApp();
  await checkNativeContract({ extensionPath, cacheFile });
  const cli = files.cli;
  const future = new Date(Date.now() + 60_000);
  fs.utimesSync(cli, future, future);
  const result = await checkNativeContract({ extensionPath, cacheFile });
  assert.equal(result.reused, true);
  assert.equal(result.status, 'ok');
  const cache = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
  assert.equal(cache.stat.cli[1], fs.statSync(cli).mtimeMs, 'the restamped stat records the new mtime');
});

test('changed binary bytes force a rescan against the real markers', async () => {
  const { extensionPath, cacheFile, files } = fakeApp();
  await checkNativeContract({ extensionPath, cacheFile });
  fs.writeFileSync(files.ls, Buffer.concat(ALL_LS.filter(m => m !== 'cascade_model_config_data').map(m => Buffer.from(m))));
  const result = await checkNativeContract({ extensionPath, cacheFile });
  assert.equal(result.status, 'drift');
  assert.deepEqual(result.missing.ls, ['cascade_model_config_data']);
});

test('a legacy cache without a stat field still reuses on the signature', async () => {
  const { extensionPath, cacheFile, files } = fakeApp();
  await checkNativeContract({ extensionPath, cacheFile });
  const cache = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
  delete cache.stat;
  fs.writeFileSync(cacheFile, JSON.stringify(cache));
  const result = await checkNativeContract({ extensionPath, cacheFile });
  assert.equal(result.reused, true);
  assert.equal(result.status, 'ok');
});

test('each artifact is scanned exactly once for both marker tiers', async () => {
  const { extensionPath, cacheFile, files } = fakeApp();
  const scanned = [];
  const orig = fs.createReadStream;
  fs.createReadStream = (file, ...rest) => { scanned.push(String(file)); return orig(file, ...rest); };
  try {
    const result = await checkNativeContract({ extensionPath, cacheFile });
    assert.equal(result.status, 'ok');
    const paths = [files.cli, files.ls, files.desktop, files.acp, files.exthost];
    // Two read streams per artifact (one hash pass + one marker scan) = 10
    // total; an eleventh stream would mean a tier was split into a second scan.
    for (const file of paths) assert.equal(scanned.filter(f => f === file).length, 2, file);
  } finally { fs.createReadStream = orig; }
});

test('a cached drift keeps reporting drift on every later activation', async () => {
  const { extensionPath, cacheFile, files } = fakeApp();
  await checkNativeContract({ extensionPath, cacheFile });
  const cache = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
  fs.writeFileSync(cacheFile, JSON.stringify({ ...cache, status: 'drift',
    missing: { cli: ['GetCliModelConfigs'] } }));
  const first = await checkNativeContract({ extensionPath, cacheFile });
  const second = await checkNativeContract({ extensionPath, cacheFile });
  for (const result of [first, second]) {
    assert.equal(result.status, 'drift', 'the panel warning must survive cache hits');
    assert.equal(result.reused, true);
    assert.deepEqual(result.missing, { cli: ['GetCliModelConfigs'] });
  }
});

test('a missing required marker on the desktop bundle reports drift', async () => {
  const { extensionPath, cacheFile, files } = fakeApp({
    desktopMarkers: ALL_DESKTOP.filter(m => m !== 'cascade_model_config_data') });
  const result = await checkNativeContract({ extensionPath, cacheFile });
  assert.equal(result.status, 'drift');
  assert.deepEqual(result.missing.desktop, ['cascade_model_config_data']);
});

test('a missing desktop bundle is drift, not unavailable', async () => {
  const { extensionPath, cacheFile } = fakeApp({ desktopMarkers: null });
  const result = await checkNativeContract({ extensionPath, cacheFile });
  assert.equal(result.status, 'drift');
  assert.deepEqual(result.missing.desktop, ['artifact-missing']);
});

const reportScript = path.join(__dirname, '..', 'scripts', 'native-contract-report.cjs');
function runReport(extensionPath) {
  const { execFileSync } = require('node:child_process');
  const out = execFileSync(process.execPath, [reportScript, `--extension-path=${extensionPath}`, '--json'], { encoding: 'utf8' });
  return JSON.parse(out);
}

test('the report script marks a missing desktop bundle as drift', () => {
  const { extensionPath } = fakeApp({ desktopMarkers: null });
  const report = runReport(extensionPath);
  assert.equal(report.status, 'drift');
  assert.deepEqual(report.missing.desktop, ['artifact-missing']);
  assert.equal(report.artifacts.desktop.exists, false);
});

test('the report script reports an unrecognised layout as unavailable', () => {
  const dir = tmpdir();
  const report = runReport(dir);
  assert.equal(report.status, 'unavailable');
  assert.equal(report.code, 'layout-unknown');
});

test('a missing informational marker is reported without drift', async () => {
  const infoRun = fakeApp({ cliMarkers: ALL_CLI.filter(m => m !== 'max_turn_requests') });
  const infoResult = await checkNativeContract({ extensionPath: infoRun.extensionPath, cacheFile: infoRun.cacheFile });
  assert.equal(infoResult.status, 'ok', 'an informational miss must not become drift');
  assert.deepEqual(infoResult.informational.cli, ['max_turn_requests']);
  assert.deepEqual(infoResult.missing, {});

  const requiredRun = fakeApp({ cliMarkers: ALL_CLI.filter(m => m !== 'GetCliModelConfigs') });
  const requiredResult = await checkNativeContract({ extensionPath: requiredRun.extensionPath, cacheFile: requiredRun.cacheFile });
  assert.equal(requiredResult.status, 'drift', 'the REQUIRED-miss contrast must remain drift');
  assert.deepEqual(requiredResult.missing.cli, ['GetCliModelConfigs']);
});

test('a missing CLI binary still reports unavailable and writes no cache', async () => {
  const { extensionPath, cacheFile, files } = fakeApp({ cliMarkers: null });
  const logs = [];
  const result = await checkNativeContract({ extensionPath, cacheFile, log: (k, v) => logs.push([k, v]) });
  assert.equal(result.status, 'unavailable');
  assert.equal(result.code, 'artifact-missing');
  assert.equal(fs.existsSync(cacheFile), false);
});

test('an empty informational tier still scans the artifact once', async () => {
  const { extensionPath, cacheFile, files } = fakeApp();
  const scanned = [];
  const orig = fs.createReadStream;
  fs.createReadStream = (file, ...rest) => { scanned.push(String(file)); return orig(file, ...rest); };
  try {
    const result = await checkNativeContract({ extensionPath, cacheFile });
    assert.equal(result.status, 'ok');
    const desktop = files.desktop;
    assert.equal(scanned.filter(f => f === desktop).length, 2,
      'hash plus one marker pass despite the empty informational tier');
    assert.equal('desktop' in (result.informational || {}), false,
      'no informational entry is produced from an empty marker set');
  } finally { fs.createReadStream = orig; }
});

test('the devin subdir path resolves to the same app root', async () => {
  const { extensionPath } = fakeApp();
  const viaExt = artifacts(extensionPath);
  const viaDevin = artifacts(path.join(extensionPath, 'devin'));
  for (const key of ['appRoot', 'cli', 'ls', 'desktop', 'acp', 'exthost', 'plist'])
    assert.equal(viaDevin[key], viaExt[key], `${key} must resolve identically`);
});

test('an unrecognised layout reports layout-unknown without writing a cache', async () => {
  const dir = tmpdir();
  const logs = [];
  const result = await checkNativeContract({ extensionPath: dir,
    cacheFile: path.join(dir, 'native-contract.json'), log: (k, v) => logs.push([k, v]) });
  assert.equal(result.status, 'unavailable');
  assert.equal(result.code, 'layout-unknown');
  assert.deepEqual(logs.map(([k]) => k), ['native-contract-unavailable']);
  assert.equal(fs.existsSync(path.join(dir, 'native-contract.json')), false);
});

test('a missing Fast Context RPC on the LS binary reports drift', async () => {
  const { extensionPath, cacheFile } = fakeApp({ lsMarkers: ALL_LS.filter(m => m !== 'GetUserJwt') });
  const result = await checkNativeContract({ extensionPath, cacheFile });
  assert.equal(result.status, 'drift');
  assert.deepEqual(result.missing.ls, ['GetUserJwt']);
});

test('a fresh scan reports authStore in the result and the cache', async () => {
  const { extensionPath, cacheFile } = fakeApp();
  let probeCalls = 0;
  const result = await checkNativeContract({ extensionPath, cacheFile,
    probeAuthStore: () => { probeCalls++; return 'present'; } });
  assert.equal(probeCalls, 1);
  assert.equal(result.authStore, 'present');
  const cache = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
  assert.equal(cache.authStore, 'present');
});

test('a reused verdict never opens the credential store', async () => {
  const { extensionPath, cacheFile } = fakeApp();
  await checkNativeContract({ extensionPath, cacheFile });
  let probeCalls = 0;
  const result = await checkNativeContract({ extensionPath, cacheFile,
    probeAuthStore: () => { probeCalls++; return 'present'; } });
  assert.equal(result.reused, true);
  assert.equal(probeCalls, 0, 'the stat fast path must not touch the database');
});

test('a failing authStore probe degrades to unknown without failing the run', async () => {
  const { extensionPath, cacheFile } = fakeApp();
  const result = await checkNativeContract({ extensionPath, cacheFile,
    probeAuthStore: () => { throw Error('sqlite gone'); } });
  assert.equal(result.status, 'ok');
  assert.equal(result.authStore, 'unknown');
});

test('a cache from an older probe version is always rescanned', async () => {
  const { extensionPath, cacheFile } = fakeApp();
  await checkNativeContract({ extensionPath, cacheFile });
  // Simulate a 0.5.1-era cache: same artifacts, same bytes, but no probe key.
  // Only the probe check can force a rescan — nothing else changed.
  const cache = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
  delete cache.probe;
  fs.writeFileSync(cacheFile, JSON.stringify(cache));
  const logs = [];
  const result = await checkNativeContract({ extensionPath, cacheFile, log: (k, v) => logs.push([k, v]) });
  assert.equal(result.reused, false, 'a versionless cache must never be trusted');
  assert.equal(result.status, 'ok');
  assert.deepEqual(logs.map(([k]) => k), ['native-contract-ok']);
  const rewritten = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
  assert.equal(rewritten.probe, PROBE_VERSION);
});

test('the v7 cache marker replaces v6 without making older CLIs drift', async () => {
  const markers = ALL_CLI.filter(marker => !marker.startsWith('model_configs_v'));
  const older = fakeApp({ cliMarkers: [...markers, 'model_configs_v6'] });
  const olderResult = await checkNativeContract({ extensionPath: older.extensionPath, cacheFile: older.cacheFile });
  assert.equal(olderResult.status, 'ok');
  assert.deepEqual(olderResult.informational.cli, ['model_configs_v7']);

  const current = fakeApp({ cliMarkers: [...markers, 'model_configs_v7'] });
  const currentResult = await checkNativeContract({ extensionPath: current.extensionPath, cacheFile: current.cacheFile });
  assert.equal(currentResult.status, 'ok');
  assert.equal(currentResult.informational.cli, undefined);
});

test('a matching probe version still reuses the cache', async () => {
  const { extensionPath, cacheFile } = fakeApp();
  await checkNativeContract({ extensionPath, cacheFile });
  const logs = [];
  const result = await checkNativeContract({ extensionPath, cacheFile, log: (k, v) => logs.push([k, v]) });
  assert.equal(result.reused, true);
  assert.equal(logs.length, 0, 'a valid cache hit must not rescan or log');
});

test('a missing required marker on the acp bundle reports drift', async () => {
  const { extensionPath, cacheFile } = fakeApp({
    acpMarkers: ALL_ACP.filter(m => m !== 'reconnectingMaxDelay') });
  const result = await checkNativeContract({ extensionPath, cacheFile });
  assert.equal(result.status, 'drift');
  assert.deepEqual(result.missing.acp, ['reconnectingMaxDelay']);
});

test('a missing acp bundle is drift, not unavailable', async () => {
  const { extensionPath, cacheFile } = fakeApp({ acpMarkers: null });
  const logs = [];
  const result = await checkNativeContract({ extensionPath, cacheFile, log: (k, v) => logs.push([k, v]) });
  assert.equal(result.status, 'drift');
  assert.deepEqual(result.missing.acp, ['artifact-missing']);
  assert.equal(logs[0][0], 'native-contract-drift');
  const cache = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
  assert.equal(cache.status, 'drift', 'a renamed bundle must stay visible, cached as drift');
});

test('a missing exthost bundle is drift, not unavailable', async () => {
  const { extensionPath, cacheFile } = fakeApp({ exthostMarkers: null });
  const logs = [];
  const result = await checkNativeContract({ extensionPath, cacheFile, log: (k, v) => logs.push([k, v]) });
  assert.equal(result.status, 'drift');
  assert.deepEqual(result.missing.exthost, ['artifact-missing']);
  assert.equal(logs[0][0], 'native-contract-drift');
  const cache = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
  assert.equal(cache.status, 'drift', 'a renamed extension host bundle must stay visible, cached as drift');
});

test('a probe:1 cache is never reused even when stat and signature match', async () => {
  const { extensionPath, cacheFile } = fakeApp();
  await checkNativeContract({ extensionPath, cacheFile });
  const cache = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
  fs.writeFileSync(cacheFile, JSON.stringify({ ...cache, probe: 1 }));
  const result = await checkNativeContract({ extensionPath, cacheFile });
  assert.notEqual(result.reused, true, 'an older probe version must force a real scan');
  const rewritten = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
  assert.equal(rewritten.probe, PROBE_VERSION);
});

test('a missing service namespace marker reports drift on ls', async () => {
  const { extensionPath, cacheFile } = fakeApp({ lsMarkers: ALL_LS.filter(m => m !== 'exa.api_server_pb.ApiServerService') });
  const result = await checkNativeContract({ extensionPath, cacheFile });
  assert.equal(result.status, 'drift');
  assert.ok(result.missing.ls.includes('exa.api_server_pb.ApiServerService'));
});
