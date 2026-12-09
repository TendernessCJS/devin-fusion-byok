'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { readAuthStatus, authStorePath } = require('../src/runtime/host/auth-store.cjs');

function tempDb(t, rows = []) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'auth-store-test-'));
  const dbPath = path.join(dir, 'state.vscdb');
  const db = new DatabaseSync(dbPath);
  db.exec('CREATE TABLE ItemTable (key TEXT PRIMARY KEY, value TEXT)');
  for (const [key, value] of rows) db.prepare('INSERT INTO ItemTable (key, value) VALUES (?, ?)').run(key, value);
  db.close();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dbPath;
}

test('readAuthStatus returns the parsed windsurfAuthStatus row', t => {
  const value = { apiKey: 'test-key', apiServerUrl: 'https://example.invalid', nested: { flag: true } };
  const dbPath = tempDb(t, [['windsurfAuthStatus', JSON.stringify(value)]]);
  assert.deepEqual(readAuthStatus({ dbPath }), value);
});

test('readAuthStatus returns null when the key is absent', t => {
  const dbPath = tempDb(t, [['other-key', '{}']]);
  assert.equal(readAuthStatus({ dbPath }), null);
});

test('readAuthStatus returns null for malformed JSON', t => {
  const dbPath = tempDb(t, [['windsurfAuthStatus', '{broken']]);
  assert.equal(readAuthStatus({ dbPath }), null);
});

test('readAuthStatus returns null instead of throwing for a missing database', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'auth-store-missing-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  assert.equal(readAuthStatus({ dbPath: path.join(dir, 'missing.vscdb') }), null);
});

test('readAuthStatus without a dbPath performs zero database IO', t => {
  let opened = 0, exists = 0;
  const database = class { constructor() { opened++; } };
  const fsImpl = { existsSync: () => { exists++; return true; } };
  assert.equal(readAuthStatus({ database, fs: fsImpl }), null);
  assert.equal(readAuthStatus({ dbPath: '', database, fs: fsImpl }), null);
  assert.equal(opened, 0, 'no database is ever opened without an explicit path');
  assert.equal(exists, 0, 'the filesystem is not even probed without a path');
});

test('authStorePath resolves the sibling store of a custom user-data globalStorage', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'auth-store-path-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const storage = path.join(dir, 'custom-user-data', 'User', 'globalStorage', 'local.devin-fusion-byok');
  fs.mkdirSync(storage, { recursive: true });
  assert.equal(authStorePath({ scheme: 'file', fsPath: storage }),
    path.join(dir, 'custom-user-data', 'User', 'globalStorage', 'state.vscdb'));
  // Trailing separators and dot segments normalise to the same sibling.
  assert.equal(authStorePath({ scheme: 'file', fsPath: storage + path.sep + '.' + path.sep }),
    path.join(dir, 'custom-user-data', 'User', 'globalStorage', 'state.vscdb'));
});

test('authStorePath accepts the storage directory path the session already holds', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'auth-store-string-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const storage = path.join(dir, 'User', 'globalStorage', 'local.devin-fusion-byok');
  fs.mkdirSync(storage, { recursive: true });
  const expected = path.join(dir, 'User', 'globalStorage', 'state.vscdb');
  // The session passes its own root (a plain path). A host whose Uri shape the
  // extension cannot validate must not lose the disk replay: the 0.7.11
  // diagnostic reported `store:"no-path"` in a live host while this same
  // directory resolved fine, so both input forms are first-class.
  assert.equal(authStorePath(storage), expected);
  assert.equal(authStorePath(storage + path.sep), expected);
  assert.equal(authStorePath({ scheme: 'file', fsPath: storage }), expected);
});

test('authStorePath rejects profile, virtual and malformed storage URIs', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'auth-store-reject-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const good = path.join(dir, 'User', 'globalStorage', 'local.devin-fusion-byok');
  for (const uri of [
    undefined,
    null,
    {},
    { scheme: 'file' },
    { scheme: 'file', fsPath: 'relative/path' },
    { scheme: 'vscode-vfs', fsPath: good },                       // virtual profile layout
    { scheme: 'file', fsPath: path.join(dir, 'profiles', 'x', 'globalStorage', 'ext') }, // no User component
    { scheme: 'file', fsPath: path.join(dir, 'User', 'not-storage', 'ext') },
    { scheme: 'file', fsPath: path.join(dir, 'User', 'globalStorage') },  // the extension dir itself is required
  ]) {
    assert.equal(authStorePath(uri), null, JSON.stringify(uri));
  }
  for (const value of [
    '',
    'relative/path',
    path.join(dir, 'profiles', 'x', 'globalStorage', 'ext'),          // no User component
    path.join(dir, 'User', 'not-storage', 'ext'),
    path.join(dir, 'User', 'globalStorage'),                          // the extension dir itself is required
    path.join(dir, 'User', 'globalStorage', 'local.devin-fusion-byok', 'deep'),
  ]) {
    assert.equal(authStorePath(value), null, value);
  }
});

test('readAuthStatusDetailed retries a locked database on the bounded schedule and succeeds', t => {
  const value = { apiKey: 'test-key', userStatusProtoBinaryBase64: 'AAAA' };
  const dbPath = tempDb(t, [['windsurfAuthStatus', JSON.stringify(value)]]);
  let opens = 0;
  const real = new DatabaseSync(dbPath, { readOnly: true });
  const sleeps = [];
  class FlakyDatabase {
    constructor() {
      opens++;
      if (opens <= 2) throw new Error('database is locked');
      return real;
    }
  }
  const { readAuthStatusDetailed } = require('../src/runtime/host/auth-store.cjs');
  const result = readAuthStatusDetailed({ dbPath, database: FlakyDatabase, sleep: ms => sleeps.push(ms) });
  assert.equal(result.reason, 'ok');
  assert.deepEqual(result.value, value);
  assert.deepEqual(sleeps, [50, 150], 'the two lock collisions sleep exactly the bounded delays');
});

test('readAuthStatusDetailed reports locked after exhausting the bounded retries', t => {
  const dbPath = tempDb(t, [['windsurfAuthStatus', '{}']]);
  const sleeps = [];
  class LockedDatabase {
    constructor() { throw new Error('database is locked'); }
  }
  const { readAuthStatusDetailed } = require('../src/runtime/host/auth-store.cjs');
  const result = readAuthStatusDetailed({ dbPath, database: LockedDatabase, sleep: ms => sleeps.push(ms) });
  assert.equal(result.value, null);
  assert.equal(result.reason, 'locked');
  assert.deepEqual(sleeps, [50, 150], 'two sleeps, then the verdict is locked');
});

test('readAuthStatusDetailed reports open-failed for a non-lock error without retrying', t => {
  const dbPath = tempDb(t, [['windsurfAuthStatus', '{}']]);
  const sleeps = [];
  class BrokenDatabase {
    constructor() { throw new Error('disk image is malformed'); }
  }
  const { readAuthStatusDetailed } = require('../src/runtime/host/auth-store.cjs');
  const result = readAuthStatusDetailed({ dbPath, database: BrokenDatabase, sleep: ms => sleeps.push(ms) });
  assert.equal(result.reason, 'open-failed');
  assert.deepEqual(sleeps, [], 'a non-lock failure never retries');
});

test('readAuthStatusDetailed reports no-path, missing, invalid-json and invalid-shape', t => {
  const { readAuthStatusDetailed } = require('../src/runtime/host/auth-store.cjs');
  assert.equal(readAuthStatusDetailed({}).reason, 'no-path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'auth-store-detail-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  assert.equal(readAuthStatusDetailed({ dbPath: path.join(dir, 'missing.vscdb') }).reason, 'missing');
  const badJson = tempDb(t, [['windsurfAuthStatus', '{broken']]);
  assert.equal(readAuthStatusDetailed({ dbPath: badJson }).reason, 'invalid-json');
  const arrayValue = tempDb(t, [['windsurfAuthStatus', '[1,2]']]);
  const shaped = readAuthStatusDetailed({ dbPath: arrayValue });
  assert.equal(shaped.reason, 'invalid-shape');
  assert.equal(shaped.value, null);
});
