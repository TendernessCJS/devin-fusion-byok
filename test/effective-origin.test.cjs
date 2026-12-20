'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { resolveEffectiveOrigin, resolveEffectiveOriginWhenAvailable } = require('../src/activation/effective-origin.cjs');

function fixture(t, value) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'effective-origin-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const storage = path.join(base, 'User', 'globalStorage');
  const root = path.join(storage, 'local.devin-fusion-byok');
  fs.mkdirSync(root, { recursive: true });
  if (value !== undefined) {
    const db = new DatabaseSync(path.join(storage, 'state.vscdb'));
    db.exec('CREATE TABLE ItemTable (key TEXT UNIQUE, value BLOB)');
    db.prepare('INSERT INTO ItemTable (key, value) VALUES (?, ?)').run('windsurfAuthStatus', JSON.stringify(value));
    db.close();
  }
  return root;
}

test('the persisted default SaaS auth-status URL resolves to explicit null', t => {
  const root = fixture(t, { apiServerUrl: 'https://server.codeium.com' });
  assert.deepEqual(resolveEffectiveOrigin({ root }), { origin: null, source: 'auth-status' });
});

test('a persisted custom auth-status URL resolves with its path prefix', t => {
  const root = fixture(t, { apiServerUrl: 'https://tenant.example.com/_route/api_server/' });
  assert.deepEqual(resolveEffectiveOrigin({ root }), { origin: 'https://tenant.example.com/_route/api_server', source: 'auth-status' });
});

test('missing or malformed auth-status values stay unconfirmed', t => {
  for (const value of [
    undefined,
    {},
    { apiServerUrl: null },
    { apiServerUrl: '' },
    { apiServerUrl: 'deployment_default' },
    { apiServerUrl: 'http://example.com' },
    { apiServerUrl: 'https://user:pw@example.com' },
  ]) {
    const root = fixture(t, value);
    assert.deepEqual(resolveEffectiveOrigin({ root }), { source: 'unconfirmed' }, JSON.stringify(value));
  }
});

test('a portal or service deployment-shaped string is never invented as a fallback', () => {
  for (const value of ['deployment_default', 'portal', 'service']) {
    const result = resolveEffectiveOrigin({ root: '/definitely/missing/User/globalStorage/local.devin-fusion-byok', readOrigin: () => value });
    assert.deepEqual(result, { source: 'unconfirmed' });
  }
});

test('the convergence window retries until auth-status appears', async () => {
  const values = [undefined, undefined, 'https://late.example.com'];
  const waited = [];
  const result = await resolveEffectiveOriginWhenAvailable({
    root: '/unused', readOrigin: () => values.shift(), delays: [10, 20, 30], sleep: async ms => waited.push(ms),
  });
  assert.deepEqual(result, { origin: 'https://late.example.com', source: 'auth-status' });
  assert.deepEqual(waited, [10, 20]);
});

test('all-unconfirmed resolutions run exactly one plus delays.length passes', async () => {
  let calls = 0;
  const waited = [];
  const result = await resolveEffectiveOriginWhenAvailable({
    root: '/unused', readOrigin: () => { calls++; }, delays: [10, 20, 30], sleep: async ms => waited.push(ms),
  });
  assert.deepEqual(result, { source: 'unconfirmed' });
  assert.equal(calls, 4);
  assert.deepEqual(waited, [10, 20, 30]);
});

test('shouldContinue false stops before the first read and never sleeps', async () => {
  let calls = 0, sleeps = 0;
  const result = await resolveEffectiveOriginWhenAvailable({
    root: '/unused', readOrigin: () => { calls++; }, delays: [10], sleep: async () => { sleeps++; }, shouldContinue: () => false,
  });
  assert.deepEqual(result, { source: 'unconfirmed' });
  assert.equal(calls, 0);
  assert.equal(sleeps, 0);
});

test('a pre-aborted signal never reads the auth store', async () => {
  let calls = 0;
  const controller = new AbortController();
  controller.abort();
  const result = await resolveEffectiveOriginWhenAvailable({
    root: '/unused', readOrigin: () => { calls++; }, signal: controller.signal, delays: [10], sleep: async () => {},
  });
  assert.deepEqual(result, { source: 'unconfirmed' });
  assert.equal(calls, 0);
});

test('an abort during a retry sleep resolves promptly without another read', async () => {
  const controller = new AbortController();
  let calls = 0;
  const keepalive = setInterval(() => {}, 250);
  try {
    const started = Date.now();
    setTimeout(() => controller.abort(), 20).unref();
    const result = await resolveEffectiveOriginWhenAvailable({
      root: '/unused', readOrigin: () => { calls++; }, signal: controller.signal, delays: [10000],
    });
    assert.equal(result.source, 'unconfirmed');
    assert.equal(calls, 1);
    assert.ok(Date.now() - started < 1000, 'abort interrupts the convergence sleep');
  } finally { clearInterval(keepalive); }
});
