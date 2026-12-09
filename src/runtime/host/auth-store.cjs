'use strict';

const fs = require('node:fs');
const path = require('node:path');

// The persisted store location is derived from the extension's own storage
// directory — accepted either as a plain path string or as the host's
// globalStorageUri object: `<user-data>/User/globalStorage/<extension>` sits
// next to `<user-data>/User/globalStorage/state.vscdb`. There is no platform
// fallback — a host whose layout cannot be resolved keeps the in-memory
// replay path.
function authStorePath(storage) {
  const fsPath = typeof storage === 'string' ? storage
    : storage?.scheme === 'file' && typeof storage.fsPath === 'string' ? storage.fsPath : null;
  if (!fsPath || !path.isAbsolute(fsPath)) return null;
  const dir = path.dirname(path.normalize(fsPath));
  if (path.basename(dir) !== 'globalStorage' || path.basename(path.dirname(dir)) !== 'User') return null;
  return path.join(dir, 'state.vscdb');
}

// The activation-time replay reads inside the host's startup write burst, and
// this store uses journal_mode=delete: a read-only open colliding with the
// writer's EXCLUSIVE transaction throws `database is locked` (measured 3/3
// with a synthetic DB, 2026-12-04). The retry budget is tiny, bounded and
// synchronous — it runs once per activation, never on a user-input path.
function syncSleep(ms) {
  try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } catch {}
}

const LOCKED = /locked|busy/i;
const isLocked = error => LOCKED.test(error?.message || '') || LOCKED.test(error?.code || '');

// Read-only access to the persisted native auth status. The value can carry
// credentials, so callers may use it for a native write-back but must never
// log or return it to any diagnostic surface. The detailed form reports why
// no value came back: 'no-path' | 'missing' | 'locked' | 'open-failed' |
// 'invalid-json' | 'invalid-shape'; only the reason string may be logged.
function readAuthStatusDetailed({ dbPath, database, fs: fsImpl = fs, sleep = syncSleep, delays = [50, 150] } = {}) {
  if (!dbPath) return { value: null, reason: 'no-path' };
  try {
    if (!fsImpl.existsSync(dbPath)) return { value: null, reason: 'missing' };
  } catch {
    return { value: null, reason: 'missing' };
  }
  const DatabaseSync = database || require('node:sqlite').DatabaseSync;
  const attempt = () => {
    let db;
    try {
      db = new DatabaseSync(dbPath, { readOnly: true });
      const row = db.prepare("SELECT value FROM ItemTable WHERE key = 'windsurfAuthStatus'").get();
      return { row };
    } finally {
      try { db?.close(); } catch {}
    }
  };
  let locked = false;
  for (let round = 0; round <= delays.length; round++) {
    let outcome;
    try {
      outcome = attempt();
    } catch (error) {
      if (isLocked(error) && round < delays.length) {
        locked = true;
        try { sleep(delays[round]); } catch {}
        continue;
      }
      return { value: null, reason: isLocked(error) ? 'locked' : 'open-failed' };
    }
    let value;
    try {
      value = JSON.parse(outcome.row?.value || 'null');
    } catch {
      return { value: null, reason: 'invalid-json' };
    }
    if (!value || typeof value !== 'object' || Array.isArray(value)) return { value: null, reason: 'invalid-shape' };
    return { value, reason: 'ok' };
  }
  return { value: null, reason: locked ? 'locked' : 'open-failed' };
}

function readAuthStatus(options = {}) {
  return readAuthStatusDetailed(options).value;
}

module.exports = { readAuthStatus, readAuthStatusDetailed, authStorePath };
