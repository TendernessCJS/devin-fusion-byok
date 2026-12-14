#!/usr/bin/env node
// Read-only contract-drift snapshot for release evidence. Reuses the probe's
// artifact classification and marker tables — never writes, never touches caches.
const fs = require('node:fs');
const { REQUIRED, INFORMATIONAL, inspectArtifacts, sha256, scanMarkers, authStoreStatus, desktopSupport } =
  require('../src/activation/native-contract.cjs');

const DEFAULT_EXT = '/Applications/Devin.app/Contents/Resources/app/extensions/windsurf';
const KEYS = ['cli', 'desktop', 'acp', 'exthost'];
const NAMES = { cli: 'CLI 二进制', desktop: '桌面主 bundle',
  acp: 'ACP 客户端 bundle', exthost: '扩展宿主 bundle' };

function usage() {
  console.error('usage: node scripts/native-contract-report.cjs [--extension-path=<abs>] [--json]');
  process.exit(2);
}
function missingAdd(report, key, marker) {
  (report.missing[key] = report.missing[key] || []).push(marker);
}
const args = process.argv.slice(2);
let extensionPath = DEFAULT_EXT, json = false;
for (const arg of args) {
  if (arg === '--json') json = true;
  else if (arg.startsWith('--extension-path=')) extensionPath = arg.slice('--extension-path='.length);
  else usage();
}
if (!fs.existsSync(extensionPath)) usage();

(async () => {
  const { files, stat, missing, code } = inspectArtifacts(extensionPath);
  const support = desktopSupport(extensionPath);
  const report = { version: support.version ?? null, artifacts: {}, missing: {}, informational: {},
    authStore: authStoreStatus(), status: 'ok' };
  for (const key of KEYS) {
    const entry = { role: NAMES[key], path: files[key], exists: false, bytes: null, sha256: null, required: {}, informational: {} };
    // exists/bytes come from a local stat so an oversized file is still
    // described; hashing and scanning only happen for artifacts the shared
    // classification marked usable.
    try {
      const st = fs.statSync(files[key]);
      entry.exists = st.isFile(); entry.bytes = st.size;
    } catch {}
    if (stat[key]) {
      entry.sha256 = await sha256(files[key]);
      const infoMarkers = INFORMATIONAL[key] || [];
      const found = await scanMarkers(files[key], [...REQUIRED[key], ...infoMarkers]);
      for (const m of REQUIRED[key]) entry.required[m] = found.has(m) ? 'hit' : 'missing';
      for (const m of infoMarkers) entry.informational[m] = found.has(m) ? 'hit' : 'missing';
    }
    report.artifacts[key] = entry;
  }
  if (code) { report.status = 'unavailable'; report.code = code; }
  else if (support.status !== 'supported') { report.status = 'unavailable'; report.code = support.status; }
  for (const key of KEYS) {
    const entry = report.artifacts[key];
    const reqMiss = REQUIRED[key].filter(m => entry.required[m] === 'missing');
    if (reqMiss.length) missing[key] = (missing[key] || []).concat(reqMiss);
  }
  for (const key of KEYS) {
    const entry = report.artifacts[key];
    for (const marker of missing[key] || []) missingAdd(report, key, marker);
    const infoMiss = (INFORMATIONAL[key] || []).filter(m => entry.informational[m] === 'missing');
    if (infoMiss.length) report.informational[key] = infoMiss;
  }
  if (report.status === 'ok' && Object.keys(report.missing).length) report.status = 'drift';
  if (json) { console.log(JSON.stringify(report, null, 2)); process.exit(0); }
  console.log(`Devin ${report.version || '?'} — contract report (${new Date().toISOString()})`);
  for (const key of KEYS) {
    const e = report.artifacts[key];
    console.log(`\n${e.role}: ${e.path}`);
    if (!e.exists) { console.log('  missing'); continue; }
    console.log(`  ${e.bytes} B${e.sha256 ? '  sha256 ' + e.sha256.slice(0, 16) + '…' : '  (unscanned)'}`);
    for (const [m, r] of Object.entries(e.required)) console.log(`  required      ${r === 'hit' ? '✓' : '✗ MISSING'}  ${m}`);
    for (const [m, r] of Object.entries(e.informational)) console.log(`  informational ${r === 'hit' ? '✓' : '✗ absent'}  ${m}`);
  }
  console.log(`\n凭据存储: ${report.authStore}`);
  console.log(`verdict: ${report.status}${report.code ? ' (' + report.code + ')' : ''}`);
  process.exit(0);
})().catch(e => { console.error('probe failed:', e.message); process.exit(1); });
