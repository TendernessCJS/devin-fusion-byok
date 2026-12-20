'use strict';
const fs = require('node:fs');
const { authStorePath } = require('../runtime/host/auth-store.cjs');
const { DEFAULT_UPSTREAM, resolveUpstreamOrigin } = require('../runtime/upstream-origin.cjs');

const sleepDefault = (ms, signal) => new Promise(resolve => {
  if (signal?.aborted) { resolve(); return; }
  let timer;
  const done = () => { clearTimeout(timer); signal?.removeEventListener('abort', done); resolve(); };
  timer = setTimeout(done, ms);
  timer.unref?.();
  signal?.addEventListener('abort', done, { once: true });
});

function readStoredOrigin(dbPath) {
  let db;
  try {
    if (!dbPath || !fs.existsSync(dbPath)) return undefined;
    const { DatabaseSync } = require('node:sqlite');
    db = new DatabaseSync(dbPath, { readOnly: true });
    return db.prepare("SELECT CASE WHEN json_valid(value) THEN json_extract(value, '$.apiServerUrl') END AS origin FROM ItemTable WHERE key = 'windsurfAuthStatus'").get()?.origin;
  } catch {
    return undefined;
  } finally {
    try { db?.close(); } catch {}
  }
}

function resolveEffectiveOrigin({ root, signal, readOrigin = readStoredOrigin } = {}) {
  if (signal?.aborted) return { source: 'unconfirmed' };
  try {
    const value = readOrigin(authStorePath(root));
    if (typeof value === 'string' && value.trim()) {
      const url = resolveUpstreamOrigin(value);
      return { origin: url === DEFAULT_UPSTREAM ? null : url, source: 'auth-status' };
    }
  } catch {}
  return { source: 'unconfirmed' };
}

async function resolveEffectiveOriginWhenAvailable({ root, signal, readOrigin, sleep = sleepDefault, delays = [250, 750, 1500], shouldContinue = () => true } = {}) {
  const stop = () => signal?.aborted || !shouldContinue();
  for (let index = 0; ; index++) {
    if (stop()) return { source: 'unconfirmed' };
    const result = resolveEffectiveOrigin({ root, signal, readOrigin });
    if (result.source !== 'unconfirmed' || index === delays.length) return result;
    await sleep(delays[index], signal);
  }
}

module.exports = { resolveEffectiveOrigin, resolveEffectiveOriginWhenAvailable, readStoredOrigin };
