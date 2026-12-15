// Read-only drift probe: after a Devin upgrade the private ACP contract
// (RPC names, protobuf fields, cache generations, stopReason enums) may
// change while our tests stay green. Scanning the shipped binaries for
// marker strings lets an upgrade self-report drift instead of needing a
// manual reverse-engineering pass. Never throws to the caller; quiet on ok.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { credentialPath } = require('../fast-context/auth.cjs');

const REQUIRED = {
  cli: ['GetCliModelConfigs', 'GetUserStatus', 'GetCliTeamSettings'],
  // userStatusProtoBinaryBase64 is the auth-status field written by the
  // injection; its validation lives in the desktop bundle, and a rename would
  // silently disable that write without touching any server-visible behavior.
  desktop: ['cascade_model_config_data', 'userStatusProtoBinaryBase64'],
  // The ACP client bundle we wrap: session/update kinds, the method names our
  // hooks key on, the _meta keys we emit, and the local connector's
  // transport-down status. `reconnectingMaxDelay` is REQUIRED, not
  // informational: isTerminalStatus drives crash cleanup, so a rename would
  // silently blind us to local agent death. GetUserJwt / GetWebSearchResults
  // back the external Fast Context MCP: the hardcoded field numbers in
  // src/fast-context/web.cjs fail loudly when the names go, but we want to know
  // before that failure reaches users. Both markers ship in this bundle.
  acp: ['state_update', 'plan_update', 'available_commands_update', 'config_option_update',
    'session/set_config_option', 'cognition.ai/subagent_context', 'cognition.ai/clientMessageId',
    'cognition.ai/isOptimistic', 'reconnectingMaxDelay', 'GetUserJwt', 'GetWebSearchResults'],
  // The extension host owns the hidden API surface this extension depends on.
  // setChildLanguageServerInfo was removed in 3.16.11 and the extension no
  // longer keeps a guarded branch for it, so it is deliberately absent from
  // every marker table. Devin 3.17.16 likewise removed the legacy
  // windsurfLanguageServer/setPort surface; it is no longer probed at all.
  exthost: ['windsurfAuth', 'setAuthStatus',
    'windsurfAcp', 'registerConnection', 'updateConnection', 'getRemoteExecServer']
};
const INFORMATIONAL = {
  cli: ['model_configs_v7', 'max_turn_requests', 'end_turn', 'refusal', 'assignment_jwt'],
  // 3.16.11 removed the standalone chat bundle; every cognition.ai/* _meta key
  // now hits exactly once in the ACP client bundle. The desktop zod schema and
  // the webapp host's content-hashed chunks are unstable paths, so anchor here.
  // cognition.ai/auth had no consumer of ours even before the publication chain
  // was deleted; keeping it REQUIRED would report drift over a string we never read.
  acp: ['cognition.ai/auth', 'cognition.ai/finishedOutcome', 'cognition.ai/abort',
    'plan_removed', '_session/elicitation', 'session/archive', '_cognition.ai/session/archive', 'ext/method'],
  exthost: ['setCsrfToken', 'registerAvailableConnector', 'registerRemoteHostProvider', 'handleClientRequest']
};

const CHUNK = 4 * 1024 * 1024;
const OVERLAP = 64;
const SIZE_CAP = 400 * 1024 * 1024;
// Bump when markers or cache semantics change.
const PROBE_VERSION = 17;
const MIN_DESKTOP_VERSION = '3.17.16';

const ARTIFACT_KEYS = ['cli', 'desktop', 'acp', 'exthost'];
const DESKTOP_BUNDLE = path.join('out', 'vs', 'workbench', 'workbench.desktop.main.js');

// The extension path we are handed is the *windsurf extension dir*, not the
// `devin` subdir and not a fixed number of levels below the app root. Anchor
// on the macOS bundle structure itself — `<app>` inside `Resources` inside
// `Contents` with its own Info.plist — instead of a file that a re-bundled
// build may move or rename.
function findAppRoot(extensionPath) {
  let dir = path.resolve(extensionPath);
  for (let i = 0; i <= 6; i++) {
    const contents = path.dirname(path.dirname(dir));
    if (path.basename(dir) === 'app' && path.basename(path.dirname(dir)) === 'Resources' &&
        path.basename(contents) === 'Contents' && fs.existsSync(path.join(contents, 'Info.plist'))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

function artifacts(extensionPath) {
  const appRoot = findAppRoot(extensionPath);
  const empty = { appRoot: null, cli: null, desktop: null, acp: null, exthost: null, plist: null };
  if (!appRoot) return empty;
  return {
    appRoot,
    cli: path.join(appRoot, 'extensions', 'windsurf', 'devin', 'bin', 'devin'),
    desktop: path.join(appRoot, DESKTOP_BUNDLE),
    acp: path.join(appRoot, 'extensions', 'windsurf', 'dist', 'extension.js'),
    exthost: path.join(appRoot, 'out', 'vs', 'workbench', 'api', 'node', 'extensionHostProcess.js'),
    plist: path.join(appRoot, '..', '..', 'Info.plist')
  };
}

// Shared artifact classification for the probe and the release report:
// `stat` carries the usable artifacts (size, timestamps and file identity), `missing` the
// structural drift entries for the non-critical bundles, and `code` the first
// critical cli problem. Scanning continues past a critical error so the
// report can still describe the remaining layout.
function inspectArtifacts(extensionPath) {
  const files = artifacts(extensionPath);
  const stat = {}, missing = {};
  if (!files.appRoot) return { files, stat, missing, code: 'layout-unknown' };
  let code;
  for (const key of ARTIFACT_KEYS) {
    let st = null;
    try { st = fs.statSync(files[key]); } catch {}
    const absent = !st || !st.isFile();
    const oversized = st && st.isFile() && st.size > SIZE_CAP;
    if (!absent && !oversized) { stat[key] = [st.size, st.mtimeMs, st.ctimeMs, st.dev, st.ino]; continue; }
    const artifactCode = absent ? 'artifact-missing' : 'too-large';
    if (key === 'cli') { code ||= artifactCode; continue; }
    missing[key] = [artifactCode];
  }
  return { files, stat, missing, code };
}

function sha256(file) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    fs.createReadStream(file)
      .on('data', chunk => hash.update(chunk))
      .on('error', reject)
      .on('end', () => resolve(hash.digest('hex')));
  });
}

function scanMarkers(file, markers) {
  return new Promise(resolve => {
    const found = new Set();
    const pending = new Set(markers);
    let carry = Buffer.alloc(0);
    const stream = fs.createReadStream(file, { highWaterMark: CHUNK });
    const done = () => { stream.destroy(); resolve(found); };
    stream.on('data', chunk => {
      const buf = carry.length ? Buffer.concat([carry, chunk]) : chunk;
      for (const marker of pending) if (buf.indexOf(marker) !== -1) { pending.delete(marker); found.add(marker); }
      carry = buf.subarray(Math.max(0, buf.length - OVERLAP));
      if (!pending.size) return done();
    });
    stream.on('end', () => resolve(found));
    stream.on('error', () => resolve(found));
  });
}

// `windsurfAuthStatus` is a data-plane contract: absent from every binary
// (probes cannot see it), yet auth.cjs reads it from the credential store.
// Report-only — never drift, never logged, value never leaves the DB.
function authStoreStatus({ platform = process.platform, home, env } = {}) {
  try {
    const dbPath = credentialPath({ platform, home, env });
    if (!fs.existsSync(dbPath)) return 'missing';
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const row = db.prepare("SELECT 1 AS x FROM ItemTable WHERE key = 'windsurfAuthStatus'").get();
      return row ? 'present' : 'missing';
    } finally { db.close(); }
  } catch { return 'unknown'; }
}

function appVersionOf(plist) {
  try {
    const text = fs.readFileSync(plist, 'utf8');
    const m = text.match(/<key>CFBundleShortVersionString<\/key>\s*<string>([^<]+)<\/string>/);
    return m ? m[1] : null;
  } catch { return null; }
}

function desktopSupport(appRoot, platform = process.platform) {
  if (platform !== 'darwin') return { status: 'unsupported-platform' };
  const root = typeof appRoot === 'string' && path.isAbsolute(appRoot) ? findAppRoot(appRoot) : null;
  const version = root ? appVersionOf(path.join(root, '..', '..', 'Info.plist')) : null;
  if (!version || !/^\d+\.\d+\.\d+$/.test(version)) return { status: 'unverifiable' };
  const current = version.split('.').map(Number);
  if (!current.every(Number.isSafeInteger)) return { status: 'unverifiable' };
  const minimum = MIN_DESKTOP_VERSION.split('.').map(Number);
  const difference = current.findIndex((part, index) => part !== minimum[index]);
  return { status: difference >= 0 && current[difference] < minimum[difference] ? 'unsupported-version' : 'supported', version };
}

function writeCache(file, value) {
  const tmp = file + '.tmp-' + process.pid;
  fs.writeFileSync(tmp, JSON.stringify(value), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

async function checkNativeContract({ extensionPath, cacheFile, log = () => {}, platform = process.platform, probeAuthStore = authStoreStatus } = {}) {
  if (platform !== 'darwin') return { status: 'unsupported' };
  try {
    const inspected = inspectArtifacts(extensionPath);
    const { files, stat, missing, code } = inspected;
    // Missing desktop/acp/exthost bundles are drift, not unavailable: a renamed
    // or split bundle means an integration surface we can no longer verify, and
    // that must stay visible. cli absence keeps the old unavailable path,
    // as does an unrecognised layout — an environment problem, never cached.
    if (code) {
      log('native-contract-unavailable', { code });
      return { status: 'unavailable', code };
    }
    const informational = {};
    const appVersion = appVersionOf(files.plist);
    let cache = null;
    try { cache = JSON.parse(fs.readFileSync(cacheFile, 'utf8')); } catch {}
    const cacheOk = cache && cache.probe === PROBE_VERSION && (cache.status === 'ok' || cache.status === 'drift') &&
      appVersion !== null && cache.appVersion === appVersion &&
      typeof cache.signature === 'string' && cache.signature.length > 0;
    if (cacheOk && cache.stat && JSON.stringify(cache.stat) === JSON.stringify(stat)) {
      return { status: cache.status, reused: true, appVersion: cache.appVersion,
        missing: cache.missing || {}, informational: cache.informational || {} };
    }
    const hashes = [];
    for (const key of ARTIFACT_KEYS) if (stat[key]) hashes.push(`${key}=${await sha256(files[key])}`);
    const signature = hashes.join(':');
    if (cacheOk && cache.signature === signature) {
      // Bytes identical under a new mtime: reused, and the stat is restamped
      // so the next activation short-circuits before hashing.
      try { writeCache(cacheFile, { ...cache, stat }); } catch {}
      return { status: cache.status, reused: true, appVersion: cache.appVersion,
        missing: cache.missing || {}, informational: cache.informational || {} };
    }
    for (const key of ARTIFACT_KEYS) {
      if (!stat[key]) continue;
      const infoMarkers = INFORMATIONAL[key] || [];
      const found = await scanMarkers(files[key], [...REQUIRED[key], ...infoMarkers]);
      const reqMiss = REQUIRED[key].filter(m => !found.has(m));
      if (reqMiss.length) missing[key] = (missing[key] || []).concat(reqMiss);
      const infoMiss = infoMarkers.filter(m => !found.has(m));
      if (infoMiss.length) informational[key] = infoMiss;
    }
    const status = Object.keys(missing).length ? 'drift' : 'ok';
    // Runs only on a real scan — the stat/signature fast paths never open the DB.
    let authStore;
    try { authStore = probeAuthStore({ platform }); } catch { authStore = 'unknown'; }
    if (!['present', 'missing', 'unknown'].includes(authStore)) authStore = 'unknown';
    try {
      writeCache(cacheFile, { signature, stat, probe: PROBE_VERSION, appVersion, checkedAt: Date.now(), status, missing, informational, authStore });
    } catch {}
    if (status === 'drift') log('native-contract-drift', { appVersion, missing, informational });
    else log('native-contract-ok', { appVersion });
    return { status, reused: false, appVersion, missing, informational, authStore };
  } catch {
    log('native-contract-unavailable', { code: 'probe-failed' });
    return { status: 'unavailable', code: 'probe-failed' };
  }
}

module.exports = { PROBE_VERSION, MIN_DESKTOP_VERSION, desktopSupport, appVersionOf, REQUIRED, INFORMATIONAL, ARTIFACT_KEYS, findAppRoot, artifacts, inspectArtifacts, authStoreStatus, sha256, scanMarkers, checkNativeContract };
