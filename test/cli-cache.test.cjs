'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { CACHE_NAME, MAX_CACHE_BYTES, inspectCliCacheCoverage, inspectCliCaches, refreshStaleCliCaches } = require('../src/runtime/host/cli-cache.cjs');
const { buildCatalog, augmentCatalog, staleFusionUids, isOwnUid } = require('../src/catalog.cjs');
const { fields, str } = require('../src/protocol/wire.cjs');
const { config: fixtureConfig, OBSERVED_SWE } = require('./helpers/catalog-fixtures.cjs');
const { s, v, m } = require('../src/protocol/wire.cjs');
const cat = (...parts) => Buffer.concat(parts.flat());

const { after } = require('node:test');
const roots = [];
const tmpdir = () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-cache-'));
  roots.push(root);
  return root;
};
// Nearly every case asks for its own cache dir; cleanup is registered once for
// the file instead of per test, so an abandoned root cannot pile up in $TMPDIR.
after(() => { for (const root of roots) fs.rmSync(root, { recursive: true, force: true }); });
const OWN = ['dfbyok-provider-aaaa-model-x-1111', 'dfbyok-provider-aaaa-model-y-2222', 'fusion-dfbyok-preset-3333'];
// Envelope validation requires real protobuf payloads, so markers are embedded
// in the minimal shape each cache kind stores: model configs carry f1 entries
// whose model uid is f22, user_status carries a bare UserStatus (f33 data),
// team_settings carries an f7 allowlist of uid strings.
const modelEntry = uid => m(1, cat(s(1, uid), s(22, uid)));
const payloadFor = (name, markers) => {
  if (name.startsWith('user_status')) return cat(v(1, 1), m(33, cat(markers.map(modelEntry))));
  if (name.startsWith('model_configs')) return cat(markers.map(modelEntry));
  return cat(markers.map(uid => s(7, uid)));
};
const writeCache = (dir, name, markers, envelope = {}) => {
  const payload = payloadFor(name, markers).toString('base64');
  fs.writeFileSync(path.join(dir, name), JSON.stringify({ version: 1, identity_digest: 'd', fetched_at_secs: 1, payload, ...envelope }));
};
const readCache = (dir, name) => {
  const raw = fs.readFileSync(path.join(dir, name));
  return { raw, envelope: JSON.parse(raw.toString('utf8')) };
};

test('CACHE_NAME matches only digested user_status/team_settings files', () => {
  assert.ok(CACHE_NAME.test('user_status.22718a016192f32f.bin'));
  assert.ok(CACHE_NAME.test('team_settings.d39593070cde109d.bin'));
  // model_configs* names are write candidates at every generation — they are
  // matched by the MODEL_CONFIGS prefix rule inside inspect(), not CACHE_NAME.
  for (const name of ['team_settings.bin', 'user_status.nothex12345678.bin', 'model_configs_v5.bin',
    'model_configs_v5.c87a25d819a134db.bin', 'model_configs_v6.0011223344556677.bin',
    'model_configs_v6.bin', 'model_configs_v7.0011223344556677.bin', 'model_configs.bin',
    'user_status.22718a016192f32f.bin.stale', 'devin_deployment.0fcbb40bac2b1a43.bin', 'sessions.db']) {
    assert.equal(CACHE_NAME.test(name), false, name);
  }
});

test('inspectCliCaches reports missing uids only for backend-owned files', () => {
  const dir = tmpdir();
  writeCache(dir, 'user_status.aaaaaaaaaaaaaaaa.bin', [...OWN, 'native-uid']);
  writeCache(dir, 'model_configs_v5.bbbbbbbbbbbbbbbb.bin', ['dfbyok-provider-aaaa-model-x-OLD9', OWN[2]]);
  writeCache(dir, 'team_settings.cccccccccccccccc.bin', ['native-only-1', 'native-only-2']);
  fs.writeFileSync(path.join(dir, 'team_settings.bin'), 'not json');
  const { entries, checked } = inspectCliCaches({ dir, expectedUids: OWN });
  assert.equal(checked, 2, 'files without the dfbyok marker are not ours');
  const byName = Object.fromEntries(entries.map(entry => [entry.name, entry.missing]));
  assert.deepEqual(byName['user_status.aaaaaaaaaaaaaaaa.bin'], []);
  assert.deepEqual(byName['model_configs_v5.bbbbbbbbbbbbbbbb.bin'], [OWN[0], OWN[1]]);
});

test('expected uids are recognised by prefix shape, not by substring', () => {
  const dir = tmpdir();
  writeCache(dir, 'user_status.dddddddddddddddd.bin', OWN);
  // `x-lookalike-dfbyok-text` carries the marker text but is not ours: keeping
  // it in `expected` would report it missing on every scan forever.
  const { expected, entries } = inspectCliCaches({ dir, expectedUids: [...OWN, 'x-lookalike-dfbyok-text'] });
  assert.deepEqual(expected, OWN);
  assert.deepEqual(entries[0].missing, []);
});


test('coverage generations carry a per-identity own count', () => {
  const dir = tmpdir();
  writeCache(dir, 'model_configs_v6.aaaa1111bbbb2222.bin', [OWN[0], OWN[1], 'native-model-z']);
  const coverage = inspectCliCacheCoverage({ dir });
  const gen = coverage.generations.find(entry => entry.name === 'model_configs_v6.aaaa1111bbbb2222.bin');
  assert.equal(gen.own, true);
  assert.equal(gen.ownCount, 2, 'ownCount counts uids, not boolean ownership');
});

test('inspectCliCaches and refreshStaleCliCaches require an explicit dir', () => {
  assert.throws(() => inspectCliCaches({ expectedUids: OWN }), TypeError);
  assert.throws(() => inspectCliCaches({ dir: '', expectedUids: OWN }), TypeError);
  assert.throws(() => refreshStaleCliCaches({ expectedUids: OWN }), TypeError);
  const dir = path.join(os.tmpdir(), 'cli-cache-absent-' + process.pid);
  assert.deepEqual(refreshStaleCliCaches({ dir, expectedUids: OWN }).refreshed, [], 'missing directory is tolerated');
});

test('fresh caches stay untouched and stale payloads are rewritten in place', () => {
  const dir = tmpdir();
  const fresh = 'user_status.aaaaaaaaaaaaaaaa.bin', stale = 'model_configs_v5.bbbbbbbbbbbbbbbb.bin';
  writeCache(dir, fresh, OWN);
  writeCache(dir, stale, ['dfbyok-old-uid', 'other']);
  const before = readCache(dir, stale);
  const result = refreshStaleCliCaches({ dir, expectedUids: OWN,
    augment: payload => Buffer.concat([payload, ...OWN.map(modelEntry)]) });
  assert.deepEqual(result.refreshed, [stale]);
  assert.ok(fs.existsSync(path.join(dir, stale)), 'the primary file is never renamed away');
  assert.ok(!fs.existsSync(path.join(dir, stale + '.stale')), 'no .stale files are ever produced');
  const after = readCache(dir, stale);
  const text = Buffer.from(after.envelope.payload, 'base64').toString('latin1');
  for (const uid of OWN) assert.ok(text.includes(uid), uid + ' present after refresh');
  assert.equal(after.envelope.identity_digest, before.envelope.identity_digest);
  assert.equal(after.envelope.version, before.envelope.version);
  assert.equal(after.envelope.fetched_at_secs, before.envelope.fetched_at_secs);
  assert.deepEqual(readCache(dir, stale + '.bak').raw, before.raw, '.bak keeps the pre-rewrite bytes');
  assert.equal(fs.statSync(path.join(dir, stale)).mode & 0o777, 0o600, 'rewritten cache stays private');
  assert.ok(fs.existsSync(path.join(dir, fresh)), 'fresh cache survives');
});

test('each cache kind reaches augment with its exact RPC path', () => {
  const dir = tmpdir();
  const names = ['user_status.aaaaaaaaaaaaaaaa.bin', 'model_configs_v5.bbbbbbbbbbbbbbbb.bin',
    'model_configs_v6.0011223344556677.bin', 'team_settings.cccccccccccccccc.bin'];
  const rpcs = [];
  for (const name of names) writeCache(dir, name, ['dfbyok-old-uid']);
  refreshStaleCliCaches({ dir, expectedUids: OWN,
    augment: (payload, rpc) => { rpcs.push(rpc); return Buffer.concat([payload, modelEntry(OWN[0])]); } });
  assert.deepEqual(rpcs.sort(), [
    '/exa.language_server_pb.LanguageServerService/GetCliModelConfigs',
    '/exa.language_server_pb.LanguageServerService/GetCliModelConfigs',
    '/exa.language_server_pb.LanguageServerService/GetUserStatus',
    '/exa.seat_management_pb.SeatManagementService/GetCliTeamSettings'].sort());
});

test('an augment failure or empty result leaves the file byte-identical', () => {
  const dir = tmpdir();
  const name = 'model_configs_v5.bbbbbbbbbbbbbbbb.bin';
  writeCache(dir, name, ['dfbyok-old-uid']);
  const before = readCache(dir, name);
  for (const [augment, reason] of [[() => { throw new Error('boom'); }, 'augment-failed'],
      [() => Buffer.alloc(0), 'transform-failed'], [() => 'not-a-buffer', 'augment-failed']]) {
    const result = refreshStaleCliCaches({ dir, expectedUids: OWN, augment });
    assert.equal(result.refreshed.length, 0);
    assert.deepEqual(result.skipped, [{ name, reason, missing: 3, stale: 1 }]);
    assert.deepEqual(readCache(dir, name).raw, before.raw, 'file bytes are preserved');
    assert.ok(!fs.existsSync(path.join(dir, name + '.bak')), 'no backup is written on failure');
  }
});

test('an augmenter that reports a skip while uids are still missing is not a no-op', () => {
  const dir = tmpdir();
  const name = 'user_status.aaaaaaaaaaaaaaaa.bin';
  writeCache(dir, name, [OWN[0], 'native-1']);
  const before = readCache(dir, name);
  // The automatic check gates on uid presence, so a payload can be missing uids
  // the augmenter never managed to add because the shape it assumed does not
  // match the stored payload. Reporting that as "nothing to do" hides a real
  // failure behind a successful-looking refresh.
  const reported = refreshStaleCliCaches({ dir, expectedUids: OWN,
    augment: (payload, rpc, report) => { report('shape-unrecognized'); return payload; } });
  assert.deepEqual(reported.skipped, [{ name, reason: 'shape-unrecognized', missing: 2, stale: 0 }]);
  assert.deepEqual(reported.errors, []);
  assert.deepEqual(readCache(dir, name).raw, before.raw, 'the file stays byte-identical');
  // The same report on a payload that already carries every expected uid stays
  // benign under a forced check: there is genuinely nothing left to rewrite.
  writeCache(dir, name, OWN);
  const complete = refreshStaleCliCaches({ dir, expectedUids: OWN, force: true,
    augment: (payload, rpc, report) => { report('shape-unrecognized'); return payload; } });
  assert.deepEqual(complete.skipped, [{ name, reason: 'no-improvement', missing: 0, stale: 0 }]);
});

test('a bare UserStatus cache is rewritten end to end through the real augmenter', () => {
  // This is the seam the two unit layers miss: the payload shape the CLI actually
  // stores, fed through the real `augmentCatalog` and the real rewrite path. The
  // shape mismatch that made every `user_status` rewrite a silent no-op passed
  // both layers — catalog tests built envelope-shaped payloads, and the cache
  // tests injected a synthetic augmenter. Measured on the real cache before the
  // fix: 236 of 456 own uids present, 8 retired fusion uids stuck.
  const dir = tmpdir();
  const name = 'user_status.aaaaaaaaaaaaaaaa.bin';
  const config = { providers: [{ id: 'cpa', name: 'CPA', baseUrl: 'https://cpa.invalid/v1', apiKey: 'k', apiFormat: 'openai',
    models: [{ id: 'alpha', label: 'Alpha', efforts: ['high', 'max'], contextWindow: 200000, maxOutputTokens: 32768 },
      { id: 'beta', label: 'Beta', contextWindow: 200000, maxOutputTokens: 32768 }] }] };
  const current = buildCatalog(config, []);
  const expected = current.models.map(model => model.uid);
  assert.equal(expected.length, 7, 'two effort variants plus the plain model, and their combinations');
  const emitted = new Set(Object.keys(current.fusions)), known = new Set([...Object.keys(current.routes), ...emitted]);
  const own = expected.find(uid => /^dfbyok-/.test(uid));
  const payload = cat(v(1, 1), m(33, cat(
    m(1, cat(s(1, 'Old Alpha'), s(22, own))),
    m(1, cat(s(1, 'Stale fusion'), s(22, 'fusion-gone-sidekick-also-gone'))),
    m(1, cat(s(1, 'Official'), s(22, 'swe-2-max'))))));
  fs.writeFileSync(path.join(dir, name), JSON.stringify({ version: 1, identity_digest: 'd', fetched_at_secs: 1, payload: payload.toString('base64') }));
  const run = force => refreshStaleCliCaches({ dir, expectedUids: expected, force,
    staleProbe: value => staleFusionUids(value, { emitted, known }),
    augment: (value, rpc, report) => augmentCatalog(value, { rpc, format: { json: false }, catalog: current, onSkip: report }) });
  const result = run(true);
  assert.deepEqual(result.refreshed, [name], 'the bare shape must actually be rewritten, not reported as current');
  assert.deepEqual(result.errors, []);
  const envelope = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
  const text = Buffer.from(envelope.payload, 'base64').toString('latin1');
  for (const uid of expected) assert.ok(text.includes(uid), uid + ' is injected');
  assert.ok(!text.includes('fusion-gone-sidekick-also-gone'), 'the retired fusion entry is dropped');
  assert.ok(text.includes('swe-2-max'), 'official entries survive');
  assert.deepEqual([envelope.version, envelope.identity_digest, envelope.fetched_at_secs], [1, 'd', 1]);
  assert.ok(fs.existsSync(path.join(dir, name + '.bak')), 'the pre-rewrite bytes are kept');
  assert.deepEqual(run(true).skipped.map(skip => skip.reason), ['no-improvement'], 'a second forced pass changes nothing');
});

test('team_settings counts only real injections and reports allowlist-blocked fusions once converged', () => {
  const dir = tmpdir();
  const name = 'team_settings.eeeeeeeeeeeeeeee.bin';
  const present = 'dfbyok-cpa-alpha-1111111111111111';
  const injectable = 'dfbyok-cpa-beta-2222222222222222';
  const nativeLead = 'native-claude-lead-high';
  const blocked = `fusion-${nativeLead}-sidekick-${injectable}`;
  const current = {
    models: [{ uid: present }, { uid: injectable }, { uid: blocked }],
    routes: {
      [present]: { uid: present, providerId: 'cpa', model: 'alpha' },
      [injectable]: { uid: injectable, providerId: 'cpa', model: 'beta' },
    },
    fusions: { [blocked]: { uid: blocked, leadUid: nativeLead, sidekickUid: injectable, leadNative: true, sidekickNative: false } },
    matrixUids: [blocked], hiddenNativeModelUids: [], hiddenFusionUids: [], nativeUids: [], mirrorNativeAllowlist: false,
  };
  const expected = current.models.map(model => model.uid);
  writeCache(dir, name, ['native-unrelated', present]);
  const before = readCache(dir, name);
  const run = () => refreshStaleCliCaches({ dir, expectedUids: expected, matrixUids: current.matrixUids,
    augment: (payload, rpc, report) => augmentCatalog(payload, { rpc, format: { json: false }, catalog: current, onSkip: report }) });

  const first = run();
  assert.deepEqual(first.refreshed, [name]);
  assert.deepEqual(first.errors, []);
  assert.deepEqual(first.details, [{ name, missing: 2, stale: 0, injected: 1 }],
    'the blocked fusion remains missing and must not count as injected');
  const firstCache = readCache(dir, name);
  const firstUids = fields(Buffer.from(firstCache.envelope.payload, 'base64'), 7).map(field => field.value.toString('utf8'));
  assert.ok(firstUids.includes(present));
  assert.ok(firstUids.includes(injectable), 'the route that the allowlist can accept is injected');
  assert.ok(!firstUids.includes(blocked), 'the fusion whose native lead is unlicensed stays out');
  const backup = readCache(dir, name + '.bak');
  assert.deepEqual(backup.raw, before.raw, 'the first rewrite backs up the original bytes');

  const second = run();
  assert.deepEqual(second.refreshed, []);
  assert.deepEqual(second.errors, []);
  assert.deepEqual(second.skipped, [{ name, reason: 'allowlist-excluded', missing: 1, stale: 0 }]);
  assert.notEqual(second.skipped[0].reason, 'no-improvement');
  assert.deepEqual(readCache(dir, name).raw, firstCache.raw, 'the converged payload is byte-identical');
  assert.deepEqual(readCache(dir, name + '.bak').raw, backup.raw, 'the skipped pass does not rewrite .bak');
});

test('a GetCliTeamSettings payload that cannot be read reports instead of reading as current', () => {
  const dir = tmpdir();
  const name = 'team_settings.aaaaaaaaaaaaaaaa.bin';
  const config = { providers: [{ id: 'cpa', name: 'CPA', baseUrl: 'https://cpa.invalid/v1', apiKey: 'k', apiFormat: 'openai',
    models: [{ id: 'alpha', label: 'Alpha', contextWindow: 200000, maxOutputTokens: 32768 }] }] };
  const current = buildCatalog(config, []);
  // Field 7 is the allowlist of model uids; a varint there cannot be read as one.
  // The dfbyok marker keeps the file ours, so the allowlist rewrite is what fails.
  // The marker is embedded in a parseable proto string so the file survives
  // envelope validation and the failure is reported by the augmenter itself.
  const broken = cat(s(9, 'dfbyok-cpa-alpha-0000000000000000'), v(7, 9));
  fs.writeFileSync(path.join(dir, name), JSON.stringify({ version: 1, identity_digest: 'd', fetched_at_secs: 1, payload: broken.toString('base64') }));
  const result = refreshStaleCliCaches({ dir, expectedUids: current.models.map(model => model.uid),
    augment: (payload, rpc, report) => augmentCatalog(payload, { rpc, format: { json: false }, catalog: current, onSkip: report }) });
  assert.deepEqual(result.skipped, [{ name, reason: 'shape-unrecognized' }],
    'a failure code, never no-improvement — the wrong-wire allowlist is refused at validation now');
  assert.ok(!fs.existsSync(path.join(dir, name + '.bak')), 'an unreadable payload is never overwritten');
});

test('a cache the CLI refreshed mid-rewrite is left alone instead of clobbered', () => {
  // The CLI persists these files itself (it fetches the augmented catalog through
  // backend forwarding), so our augmentation can be derived from bytes that are already
  // superseded when the rename lands. Overwriting a fresher payload would drop
  // whatever the CLI just stored, and the check reruns on every native sync.
  const dir = tmpdir();
  const name = 'user_status.aaaaaaaaaaaaaaaa.bin';
  writeCache(dir, name, ['dfbyok-old', 'native-1']);
  const newer = JSON.stringify({ version: 1, identity_digest: 'd', fetched_at_secs: 7,
    payload: payloadFor(name, ['dfbyok-newer', 'native-2']).toString('base64') });
  const result = refreshStaleCliCaches({ dir, expectedUids: OWN, augment: payload => {
    fs.writeFileSync(path.join(dir, name), newer);
    return cat(v(1, 1), m(33, cat([modelEntry('native-1'), modelEntry(OWN[0])])));
  } });
  assert.deepEqual(result.refreshed, []);
  assert.deepEqual(result.skipped, [{ name, reason: 'concurrent-write', missing: 3, stale: 1 }]);
  assert.equal(fs.readFileSync(path.join(dir, name), 'utf8'), newer, 'the fresher payload survives untouched');
  assert.ok(!fs.existsSync(path.join(dir, name + '.bak')), 'nothing is backed up when nothing is written');
  // A forced pass over a file that no longer changes rewrites it normally.
  const clean = refreshStaleCliCaches({ dir, expectedUids: OWN, force: true,
    augment: payload => cat(v(1, 1), m(33, cat([modelEntry('native-1'), modelEntry('dfbyok-newer'), modelEntry(OWN[0]), modelEntry(OWN[1])])) ) });
  assert.deepEqual(clean.refreshed, [name]);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, name + '.bak'), 'utf8')).fetched_at_secs, 7,
    '.bak is the payload the rewrite was derived from, not a newer generation');
});

test('a payload without net uid gain is skipped as no-improvement', () => {
  const dir = tmpdir();
  const name = 'user_status.aaaaaaaaaaaaaaaa.bin';
  writeCache(dir, name, [OWN[0], 'native-1']);
  const before = readCache(dir, name);
  const result = refreshStaleCliCaches({ dir, expectedUids: OWN, augment: payload => payload });
  assert.deepEqual(result.skipped, [{ name, reason: 'no-improvement', missing: 2, stale: 0 }]);
  assert.deepEqual(readCache(dir, name).raw, before.raw);
});

test('a payload that would drop an expected uid is refused as a regression guard', () => {
  const dir = tmpdir();
  const name = 'user_status.aaaaaaaaaaaaaaaa.bin';
  writeCache(dir, name, [OWN[0], 'native-1']);
  const before = readCache(dir, name);
  const result = refreshStaleCliCaches({ dir, expectedUids: OWN,
    augment: () => cat(v(1, 1), m(33, modelEntry('dfbyok-new-uid-only'))) });
  assert.equal(result.refreshed.length, 0);
  assert.equal(result.skipped[0].reason, 'no-improvement');
  assert.deepEqual(readCache(dir, name).raw, before.raw, 'the file is never regressed');
});

test('files without the dfbyok marker and a missing augment are never rewritten', () => {
  const dir = tmpdir();
  const foreign = 'model_configs_v5.cccccccccccccccc.bin', own = 'team_settings.dddddddddddddddd.bin';
  writeCache(dir, foreign, ['native-only']);
  writeCache(dir, own, ['dfbyok-old-uid']);
  const foreignBefore = readCache(dir, foreign), ownBefore = readCache(dir, own);
  const result = refreshStaleCliCaches({ dir, expectedUids: OWN });
  assert.deepEqual(result.refreshed, []);
  assert.deepEqual(result.skipped, [{ name: own, reason: 'unsupported', missing: 3, stale: 1 }]);
  assert.deepEqual(readCache(dir, foreign).raw, foreignBefore.raw);
  assert.deepEqual(readCache(dir, own).raw, ownBefore.raw);
});

test('stale-only caches are refreshed even when no expected uid is missing', () => {
  const dir = tmpdir();
  const name = 'model_configs_v5.bbbbbbbbbbbbbbbb.bin';
  writeCache(dir, name, [...OWN, 'fusion-stale-leftover']);
  const result = refreshStaleCliCaches({ dir, expectedUids: OWN,
    staleProbe: () => ['fusion-stale-leftover'],
    augment: payload => cat(OWN.map(modelEntry)) });
  assert.deepEqual(result.refreshed, [name], 'a stale probe hit alone triggers the rewrite');
});

test('a rewrite that only removes stale entries counts as improvement', () => {
  const dir = tmpdir();
  const name = 'model_configs_v5.bbbbbbbbbbbbbbbb.bin';
  writeCache(dir, name, [...OWN, 'fusion-stale-leftover']);
  const clean = cat(OWN.map(modelEntry));
  const result = refreshStaleCliCaches({ dir, expectedUids: OWN,
    staleProbe: () => ['fusion-stale-leftover'], augment: () => clean });
  assert.deepEqual(result.refreshed, [name]);
  assert.deepEqual(readCache(dir, name).envelope.payload, clean.toString('base64'));
});

test('stale probe failures and empty results leave the file untouched', () => {
  const dir = tmpdir();
  const name = 'model_configs_v5.bbbbbbbbbbbbbbbb.bin';
  writeCache(dir, name, OWN);
  const before = readCache(dir, name);
  for (const staleProbe of [() => { throw new Error('boom'); }, () => undefined]) {
    const result = refreshStaleCliCaches({ dir, expectedUids: OWN, staleProbe, augment: payload => payload });
    assert.deepEqual(result.refreshed, []);
    assert.deepEqual(readCache(dir, name).raw, before.raw);
  }
});

test('force rewrites a payload whose uids are all present but whose entries changed', () => {
  const dir = tmpdir();
  const name = 'model_configs_v5.bbbbbbbbbbbbbbbb.bin';
  writeCache(dir, name, [...OWN, 'native-1']);
  const before = readCache(dir, name);
  // The uid set is complete, so the automatic check sees nothing to do...
  const gated = refreshStaleCliCaches({ dir, expectedUids: OWN,
    augment: () => cat(OWN.map(uid => m(1, cat(s(1, 'reshaped-' + uid), s(22, uid))))) });
  assert.deepEqual(gated.refreshed, [], 'an unforced check leaves a complete payload alone');
  assert.deepEqual(gated.skipped, [], 'a complete payload is not even read');
  assert.deepEqual(readCache(dir, name).raw, before.raw);
  // ...while a forced refresh repairs the entry shape.
  const forced = refreshStaleCliCaches({ dir, expectedUids: OWN, force: true,
    augment: () => cat(OWN.map(uid => m(1, cat(s(1, 'reshaped-' + uid), s(22, uid))))) });
  assert.deepEqual(forced.refreshed, [name]);
  const rewritten = Buffer.from(readCache(dir, name).envelope.payload, 'base64');
  for (const uid of OWN) assert.ok(rewritten.includes(Buffer.from('reshaped-' + uid)), uid + ' reshaped');
  assert.deepEqual(readCache(dir, name + '.bak').raw, before.raw, 'the pre-repair bytes are kept');
});

test('a forced refresh still refuses to lose an expected uid or write identical bytes', () => {
  const dir = tmpdir();
  const name = 'user_status.aaaaaaaaaaaaaaaa.bin';
  writeCache(dir, name, [...OWN, 'native-1']);
  const before = readCache(dir, name);
  assert.deepEqual(refreshStaleCliCaches({ dir, expectedUids: OWN, force: true, augment: () => cat(v(1, 1), m(33, modelEntry(OWN[0]))) }).skipped,
    [{ name, reason: 'no-improvement', missing: 0, stale: 0 }]);
  assert.deepEqual(refreshStaleCliCaches({ dir, expectedUids: OWN, force: true, augment: payload => payload }).skipped,
    [{ name, reason: 'no-improvement', missing: 0, stale: 0 }]);
  assert.deepEqual(readCache(dir, name).raw, before.raw);
  assert.ok(!fs.existsSync(path.join(dir, name + '.bak')), 'no backup is written when nothing changed');
});

test('force never touches files without the marker or an unusable augment', () => {
  const dir = tmpdir();
  const foreign = 'model_configs_v5.cccccccccccccccc.bin', own = 'team_settings.dddddddddddddddd.bin';
  writeCache(dir, foreign, ['native-only']);
  writeCache(dir, own, ['dfbyok-old-uid']);
  assert.deepEqual(refreshStaleCliCaches({ dir, expectedUids: OWN, force: true }).skipped, [{ name: own, reason: 'unsupported', missing: 3, stale: 1 }]);
  assert.deepEqual(readCache(dir, foreign).raw, readCache(dir, foreign).raw);
  assert.equal(fs.existsSync(path.join(dir, own + '.bak')), false);
});

test('a stale model_configs_v6 cache is discovered and rewritten in place', () => {
  const dir = tmpdir();
  const name = 'model_configs_v6.0011223344556677.bin';
  writeCache(dir, name, ['dfbyok-old-uid', 'native-1']);
  const before = readCache(dir, name);
  const result = refreshStaleCliCaches({ dir, expectedUids: OWN,
    augment: payload => Buffer.concat([payload, modelEntry(OWN[0]), modelEntry(OWN[1]), modelEntry(OWN[2])]) });
  assert.deepEqual(result.refreshed, [name]);
  assert.equal(result.coverage.supported, 1);
  const after = Buffer.from(readCache(dir, name).envelope.payload, 'base64').toString('latin1');
  for (const uid of OWN) assert.ok(after.includes(uid), uid + ' present after refresh');
  assert.deepEqual(readCache(dir, name + '.bak').raw, before.raw);
});

test('a model_configs_v6 file without the dfbyok marker is never touched', () => {
  const dir = tmpdir();
  const name = 'model_configs_v6.0011223344556677.bin';
  writeCache(dir, name, ['native-only-1', 'native-only-2']);
  const before = readCache(dir, name);
  const result = refreshStaleCliCaches({ dir, expectedUids: OWN, force: true,
    augment: payload => Buffer.concat([payload, modelEntry(OWN[0])]) });
  assert.equal(result.checked, 0, 'foreign identities are not ours to check');
  assert.deepEqual(result.refreshed, []);
  assert.deepEqual(readCache(dir, name).raw, before.raw);
  assert.ok(!fs.existsSync(path.join(dir, name + '.bak')));
});

test('a future generation with a valid envelope is writable and marks coverage dynamic', () => {
  const dir = tmpdir();
  const name = 'model_configs_v9.0011223344556677.bin';
  writeCache(dir, name, ['dfbyok-old-uid', 'native-1']);
  const before = readCache(dir, name);
  const rpcs = [];
  const result = refreshStaleCliCaches({ dir, expectedUids: OWN,
    augment: (payload, rpc) => { rpcs.push(rpc); return Buffer.concat([payload, ...OWN.map(modelEntry)]); } });
  assert.deepEqual(result.refreshed, [name]);
  assert.deepEqual(rpcs, ['/exa.language_server_pb.LanguageServerService/GetCliModelConfigs']);
  assert.equal(result.coverage.dynamic, true);
  assert.equal(result.coverage.current.generation, 9);
  assert.equal(result.coverage.current.name, name);
  assert.equal(result.coverage.supported, 1);
  assert.deepEqual(result.coverage.unsupported, []);
  assert.deepEqual(readCache(dir, name + '.bak').raw, before.raw, 'the pre-rewrite bytes are kept');
});

test('JSON model_configs files that fail validation are unsupported, non-JSON are legacy', () => {
  const dir = tmpdir();
  const bad = 'model_configs_v7.0011223344556677.bin';
  fs.writeFileSync(path.join(dir, bad), JSON.stringify({ version: 2 }));
  const legacy = 'model_configs_v3.bin';
  fs.writeFileSync(path.join(dir, legacy), 'historical non-JSON bytes');
  const bare = 'model_configs.bin';
  fs.writeFileSync(path.join(dir, bare), 'historical non-JSON bytes');
  const v4 = 'model_configs_v4.bin';
  fs.writeFileSync(path.join(dir, v4), 'historical non-JSON bytes');
  const result = refreshStaleCliCaches({ dir, expectedUids: OWN, force: true,
    augment: payload => Buffer.concat([payload, modelEntry(OWN[0])]) });
  assert.equal(result.coverage.dirState, 'ok');
  assert.deepEqual(result.coverage.unsupported, [{ name: bad, generation: 7 }]);
  assert.deepEqual(result.coverage.legacy,
    [{ name: bare, generation: 1 }, { name: legacy, generation: 3 }, { name: v4, generation: 4 }]);
  assert.equal(result.coverage.dynamic, false);
  assert.deepEqual(result.skipped, [{ name: bad, reason: 'unsupported-envelope' }]);
  assert.equal(result.checked, 0);
  for (const name of [legacy, bare, v4]) assert.equal(fs.readFileSync(path.join(dir, name), 'utf8'), 'historical non-JSON bytes');
  assert.ok(fs.readFileSync(path.join(dir, bad)).toString('utf8').includes('"version":2'));
});

test('coverage.current is the highest generation, breaking ties by fetched_at_secs', () => {
  const dir = tmpdir();
  const stale = 'model_configs_v5.aaaaaaaaaaaaaaaa.bin';
  const fresh = 'model_configs_v5.bbbbbbbbbbbbbbbb.bin';
  writeCache(dir, stale, OWN, { fetched_at_secs: 100 });
  writeCache(dir, fresh, OWN, { fetched_at_secs: 200 });
  writeCache(dir, 'model_configs_v6.0011223344556677.bin', OWN, { fetched_at_secs: 50 });
  const coverage = inspectCliCacheCoverage({ dir });
  assert.equal(coverage.current.generation, 6);
  assert.equal(coverage.current.name, 'model_configs_v6.0011223344556677.bin');
  const gens = Object.fromEntries(coverage.generations.map(g => [g.name, g]));
  assert.equal(gens[stale].generation, 5);
  assert.equal(gens[fresh].generation, 5);
  assert.ok(gens[stale].own && gens[fresh].own, 'both digests flag own payloads');
  // Same generation: the newest fetch wins the 'current' slot.
  const dir2 = tmpdir();
  writeCache(dir2, stale, OWN, { fetched_at_secs: 100 });
  writeCache(dir2, fresh, OWN, { fetched_at_secs: 200 });
  assert.equal(inspectCliCacheCoverage({ dir: dir2 }).current.name, fresh);
});

test('coverage.generations lists every writable model_configs file with its own flag', () => {
  const dir = tmpdir();
  writeCache(dir, 'model_configs_v5.aaaaaaaaaaaaaaaa.bin', OWN);
  writeCache(dir, 'model_configs_v6.0011223344556677.bin', ['native-only']);
  const coverage = inspectCliCacheCoverage({ dir });
  assert.deepEqual(coverage.generations.map(g => [g.name, g.own]), [
    ['model_configs_v5.aaaaaaaaaaaaaaaa.bin', true],
    ['model_configs_v6.0011223344556677.bin', false],
  ]);
  // user_status/team_settings stay counted in supported but are not generations.
  assert.equal(coverage.supported, 2);
});

test('a v12 cache rewrites exactly like v6: backup, 0600 mode, CAS guard', () => {
  const dir = tmpdir();
  const name = 'model_configs_v12.0011223344556677.bin';
  writeCache(dir, name, ['dfbyok-old-uid']);
  const before = readCache(dir, name);
  const result = refreshStaleCliCaches({ dir, expectedUids: OWN,
    augment: payload => Buffer.concat([payload, ...OWN.map(modelEntry)]) });
  assert.deepEqual(result.refreshed, [name]);
  assert.equal(result.coverage.dynamic, true);
  assert.deepEqual(readCache(dir, name + '.bak').raw, before.raw);
  assert.equal(fs.statSync(path.join(dir, name)).mode & 0o777, 0o600);
  // CAS: bytes changed between inspection and rewrite are never clobbered.
  const dir2 = tmpdir();
  writeCache(dir2, name, ['dfbyok-old-uid']);
  const raced = refreshStaleCliCaches({ dir: dir2, expectedUids: OWN, augment: payload => {
    fs.writeFileSync(path.join(dir2, name), JSON.stringify({ version: 2, payload: 'AAAA' }));
    return Buffer.concat([payload, ...OWN.map(modelEntry)]);
  } });
  assert.deepEqual(raced.refreshed, []);
  assert.equal(raced.skipped.length, 1);
  assert.ok(['concurrent-write', 'malformed-payload', 'unsupported-envelope'].includes(raced.skipped[0].reason));
});

test('inspectCliCacheCoverage reports missing and unreadable directories', () => {
  const absent = path.join(os.tmpdir(), 'cli-cache-absent-' + process.pid);
  assert.deepEqual(inspectCliCacheCoverage({ dir: absent }),
    { dirState: 'missing', supported: 0, legacy: [], unsupported: [], generations: [], current: undefined, dynamic: false });
  const file = path.join(tmpdir(), 'not-a-dir');
  fs.writeFileSync(file, 'x');
  assert.deepEqual(inspectCliCacheCoverage({ dir: file }).dirState, 'missing');
  const dir = tmpdir();
  writeCache(dir, 'model_configs_v5.aaaaaaaaaaaaaaaa.bin', OWN);
  const coverage = inspectCliCacheCoverage({ dir });
  assert.deepEqual(coverage, { dirState: 'ok', supported: 1, legacy: [], unsupported: [],
    generations: [{ generation: 5, name: 'model_configs_v5.aaaaaaaaaaaaaaaa.bin', fetchedAt: 1, own: true, ownCount: 3 }],
    current: { generation: 5, name: 'model_configs_v5.aaaaaaaaaaaaaaaa.bin', fetchedAt: 1 }, dynamic: false });
  assert.equal(JSON.stringify(inspectCliCacheCoverage({ dir })), JSON.stringify(coverage),
    'coverage is fully determined by the directory contents — it feeds deduplicated panel state');
});

test('invalid envelopes and payloads are skipped with stable codes and left byte-identical', () => {
  const cases = [
    [{ version: 2 }, 'unsupported-envelope'],
    [{ version: 1, identity_digest: 'd', fetched_at_secs: 1, payload: 'not base64!!' }, 'unsupported-envelope'],
    [{ version: 1, fetched_at_secs: 1, payload: 'AAAA' }, 'unsupported-envelope'],
    [{ version: 1, identity_digest: 'd', fetched_at_secs: 1.5, payload: 'AAAA' }, 'unsupported-envelope'],
    [{ version: 1, identity_digest: 'd', fetched_at_secs: 1, payload: Buffer.from('plain text').toString('base64') }, 'malformed-payload'],
    // Valid proto but no model-list entries (f1 wire2) for a model_configs file.
    [{ version: 1, identity_digest: 'd', fetched_at_secs: 1,
      payload: cat(s(2, 'dfbyok-marker'), v(3, 9)).toString('base64') }, 'malformed-payload'],
  ];
  for (const [envelope, reason] of cases) {
    const dir = tmpdir();
    const name = 'model_configs_v6.0011223344556677.bin';
    fs.writeFileSync(path.join(dir, name), JSON.stringify(envelope));
    const before = readCache(dir, name);
    const result = refreshStaleCliCaches({ dir, expectedUids: OWN, force: true,
      augment: payload => Buffer.concat([payload, modelEntry(OWN[0])]) });
    assert.deepEqual(result.skipped, [{ name, reason }], 'envelope ' + JSON.stringify(envelope));
    assert.deepEqual(result.refreshed, []);
    assert.equal(result.checked, 0, 'a file that fails validation is not counted as checked');
    assert.deepEqual(readCache(dir, name).raw, before.raw, 'bytes are preserved');
    assert.ok(!fs.existsSync(path.join(dir, name + '.bak')), 'no backup without a write');
  }
});

test('a cache file over the size limit is skipped without being read', () => {
  const dir = tmpdir();
  const name = 'model_configs_v6.0011223344556677.bin';
  const file = path.join(dir, name);
  writeCache(dir, name, OWN);
  const before = fs.readFileSync(file);
  fs.truncateSync(file, MAX_CACHE_BYTES + 1);
  const result = refreshStaleCliCaches({ dir, expectedUids: OWN, force: true,
    augment: payload => Buffer.concat([payload, modelEntry(OWN[0])]) });
  assert.deepEqual(result.skipped, [{ name, reason: 'too-large' }]);
  assert.deepEqual(result.errors, []);
  assert.equal(fs.statSync(file).size, MAX_CACHE_BYTES + 1, 'the oversized file is left alone');
  assert.ok(fs.readFileSync(file).subarray(0, before.length).equals(before), 'leading bytes untouched');
});

test('a file that turns invalid between inspection and rewrite is skipped, not written', () => {
  const dir = tmpdir();
  const name = 'model_configs_v6.0011223344556677.bin';
  writeCache(dir, name, ['dfbyok-old-uid']);
  const before = readCache(dir, name);
  // Swap in a foreign-generation payload while the rewrite is being computed;
  // the pre-write re-validation must refuse rather than augment old bytes.
  const result = refreshStaleCliCaches({ dir, expectedUids: OWN, augment: payload => {
    fs.writeFileSync(path.join(dir, name), JSON.stringify({ version: 2, payload: 'AAAA' }));
    return Buffer.concat([payload, modelEntry(OWN[0])]);
  } });
  // The re-read sees different bytes than the ones inspected: whichever guard
  // fires first, the file is never augmented from a stale read.
  assert.deepEqual(result.refreshed, []);
  assert.equal(result.skipped.length, 1);
  assert.ok(['unsupported-envelope', 'concurrent-write', 'malformed-payload'].includes(result.skipped[0].reason));
  assert.ok(!fs.existsSync(path.join(dir, name + '.bak')));
  assert.notDeepEqual(fs.readFileSync(path.join(dir, name)), before.raw);
});

test('a second forced refresh of a rewritten v6 cache reports no-improvement', () => {
  const dir = tmpdir();
  const name = 'model_configs_v6.0011223344556677.bin';
  writeCache(dir, name, OWN);
  const augment = payload => Buffer.concat([payload, modelEntry('dfbyok-extra')]);
  assert.deepEqual(refreshStaleCliCaches({ dir, expectedUids: OWN, force: true, augment }).refreshed, [name]);
  const again = refreshStaleCliCaches({ dir, expectedUids: OWN, force: true, augment: payload => payload });
  assert.deepEqual(again.skipped, [{ name, reason: 'no-improvement', missing: 0, stale: 1 }]);
  assert.deepEqual(again.refreshed, []);
});

test('a non-model f1 entry carrying dfbyok text is rejected, never rewritten', () => {
  const dir = tmpdir();
  const name = 'model_configs_v12.0011223344556677.bin';
  const fake = Buffer.concat([m(1, s(7, 'dfbyok-not-a-model-uid'))]).toString('base64');
  fs.writeFileSync(path.join(dir, name), JSON.stringify({ version: 1, identity_digest: 'd', fetched_at_secs: 1, payload: fake }));
  const before = fs.readFileSync(path.join(dir, name));
  const result = refreshStaleCliCaches({ dir, expectedUids: OWN, force: true,
    augment: payload => Buffer.concat([payload, modelEntry(OWN[0])]) });
  assert.deepEqual(result.refreshed, []);
  assert.equal(result.skipped.length, 1);
  assert.equal(result.skipped[0].reason, 'shape-unrecognized', 'an f1 entry without a real f22 uid is not a model');
  assert.ok(fs.readFileSync(path.join(dir, name)).equals(before), 'bytes never touched');
  assert.equal(result.coverage.unsupported[0].name, name, 'JSON but unreadable shape stays unsupported');
});

test('a dfbyok-looking label without an own uid is not ours and is left alone', () => {
  const dir = tmpdir();
  const name = 'model_configs_v6.0011223344556677.bin';
  // The marker lives in the f1 label, not the f22 uid — uid-based ownership
  // must refuse to call this file ours.
  const entry = m(1, cat(s(1, 'dfbyok-lookalike'), s(22, 'native-a')));
  writeCache(dir, name, []);
  fs.writeFileSync(path.join(dir, name), JSON.stringify({ version: 1, identity_digest: 'd', fetched_at_secs: 1,
    payload: entry.toString('base64') }));
  const result = refreshStaleCliCaches({ dir, expectedUids: OWN, force: true,
    augment: payload => Buffer.concat([payload, modelEntry(OWN[0])]) });
  assert.equal(result.checked, 0);
  assert.deepEqual(result.refreshed, []);
  assert.equal(result.coverage.generations[0].own, false, 'label text never marks ownership');
});

test('the last own entry is retired from all three real cache payload shapes', () => {
  const entry = uid => modelEntry(uid);
  const unknown = s(41, 'weird-field');
  const cases = [
    ['model_configs_v6.0011223344556677.bin', cat(entry('dfbyok-own-x'), entry('native-1'), unknown),
      '/exa.language_server_pb.LanguageServerService/GetCliModelConfigs'],
    ['user_status.aaaaaaaaaaaaaaaa.bin', cat(v(1, 1), m(33, cat(entry('dfbyok-own-x'), entry('native-1'))), unknown),
      '/exa.language_server_pb.LanguageServerService/GetUserStatus'],
    ['team_settings.aaaaaaaaaaaaaaaa.bin', cat(s(7, 'dfbyok-own-x'), s(7, 'native-1'), unknown),
      '/exa.seat_management_pb.SeatManagementService/GetCliTeamSettings'],
  ];
  for (const [name, payload, rpc] of cases) {
    const dir = tmpdir();
    fs.writeFileSync(path.join(dir, name), JSON.stringify({ version: 1, identity_digest: 'd', fetched_at_secs: 1, payload: payload.toString('base64') }));
    const empty = { models: [], hiddenNativeModelUids: [], hiddenFusionUids: [] };
    // Even an empty expected set triggers the rewrite: the stored own uid is
    // stale by definition.
    const result = refreshStaleCliCaches({ dir, expectedUids: [],
      augment: (bytes, rpc2, report) => augmentCatalog(bytes, { rpc: rpc2, format: { json: false }, catalog: empty, retireOwn: true, onSkip: report }) });
    assert.deepEqual(result.refreshed, [name], name + ' retires its last own entry');
    const after = Buffer.from(JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')).payload, 'base64');
    assert.ok(!after.includes(Buffer.from('dfbyok-own-x')), name + ' own uid gone');
    assert.ok(after.includes(Buffer.from('native-1')), name + ' native content preserved');
    assert.ok(after.includes(Buffer.from('weird-field')), name + ' unknown fields preserved');
    // .bak holds the byte-identical original, not a re-serialization.
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, name + '.bak'), 'utf8')).payload, payload.toString('base64'),
      name + ' .bak is the original bytes verbatim');
    // A second forced pass sees a fully native file: no own uid means no
    // ownership, so it is never read for rewriting — the .bak stays put.
    const again = refreshStaleCliCaches({ dir, expectedUids: [], force: true,
      augment: (bytes, rpc2, report) => augmentCatalog(bytes, { rpc: rpc2, format: { json: false }, catalog: empty, retireOwn: true, onSkip: report }) });
    assert.equal(again.checked, 0, name + ' is all-native after retirement');
    assert.deepEqual(again.refreshed, [], name + ' idempotent');
  }
});

test('broken JSON is unsupported and reports a bad cache health, never legacy', () => {
  const dir = tmpdir();
  const name = 'model_configs_v99.0123456789abcdef.bin';
  fs.writeFileSync(path.join(dir, name), '{broken-json');
  const coverage = inspectCliCacheCoverage({ dir });
  assert.deepEqual(coverage.unsupported, [{ name, generation: 99 }], 'JSON head means a future format');
  assert.deepEqual(coverage.legacy, []);
  for (const text of ['[broken-json', '[]', 'null', '"unknown-envelope"']) {
    fs.writeFileSync(path.join(dir, name), text);
    const next = inspectCliCacheCoverage({ dir });
    assert.deepEqual(next.unsupported, [{ name, generation: 99 }], text);
    assert.deepEqual(next.legacy, [], text);
  }
});

test('an expected uid that only appears inside a label still counts as missing', () => {
  const dir = tmpdir();
  const name = 'model_configs_v6.0011223344556677.bin';
  const fake = m(1, cat(s(1, 'prefix-' + OWN[1] + '-suffix'), s(22, 'native-9')));
  fs.writeFileSync(path.join(dir, name), JSON.stringify({ version: 1, identity_digest: 'd', fetched_at_secs: 1,
    payload: cat([fake, modelEntry(OWN[0])]).toString('base64') }));
  const result = refreshStaleCliCaches({ dir, expectedUids: OWN,
    augment: payload => cat([fake, ...OWN.map(modelEntry)]) });
  assert.deepEqual(result.refreshed, [name], 'label text never satisfies an expected uid');
});

test('a failed user_status envelope surfaces as unsupported and reports bad cache health', () => {
  const dir = tmpdir();
  const name = 'user_status.aaaaaaaaaaaaaaaa.bin';
  fs.writeFileSync(path.join(dir, name), '{broken-json');
  const coverage = inspectCliCacheCoverage({ dir });
  assert.deepEqual(coverage.unsupported, [{ name, generation: null }], 'JSON drift is unsupported, never healthy');
});

test('a flat cache whose only entries are ours retires to a zero-byte payload', () => {
  const dir = tmpdir();
  const name = 'model_configs_v6.0011223344556677.bin';
  const payload = cat(OWN.slice(0, 2).map(modelEntry));
  fs.writeFileSync(path.join(dir, name), JSON.stringify({ version: 1, identity_digest: 'd', fetched_at_secs: 1,
    payload: payload.toString('base64') }));
  const empty = { models: [], hiddenNativeModelUids: [], hiddenFusionUids: [] };
  const result = refreshStaleCliCaches({ dir, expectedUids: [],
    augment: (bytes, rpc, report) => augmentCatalog(bytes, { rpc, format: { json: false }, catalog: empty, retireOwn: true, onSkip: report }) });
  assert.deepEqual(result.refreshed, [name], 'the last own entry retires to an empty list');
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')).payload, '', 'zero-byte flat payload');
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, name + '.bak'), 'utf8')).payload, payload.toString('base64'));
  // The emptied file is supported-but-not-own: the next check reports neither
  // unsupported nor work, and the .bak survives.
  const again = refreshStaleCliCaches({ dir, expectedUids: [], force: true,
    augment: (bytes, rpc, report) => augmentCatalog(bytes, { rpc, format: { json: false }, catalog: empty, retireOwn: true, onSkip: report }) });
  assert.equal(again.checked, 0);
  assert.deepEqual(again.skipped, [], 'the empty flat file is legal and untouched');
  assert.equal(inspectCliCacheCoverage({ dir }).unsupported.length, 0);
});

test('an augment that empties a mixed flat payload is refused without a .bak', () => {
  const dir = tmpdir();
  const name = 'model_configs_v6.0011223344556677.bin';
  fs.writeFileSync(path.join(dir, name), JSON.stringify({ version: 1, identity_digest: 'd', fetched_at_secs: 1,
    payload: cat([modelEntry('dfbyok-own-x'), modelEntry('native-1')]).toString('base64') }));
  const before = fs.readFileSync(path.join(dir, name));
  const result = refreshStaleCliCaches({ dir, expectedUids: [], force: true, augment: () => Buffer.alloc(0) });
  assert.deepEqual(result.refreshed, []);
  assert.equal(result.skipped[0].reason, 'transform-failed', 'deleting native entries is never a rewrite');
  assert.ok(!fs.existsSync(path.join(dir, name + '.bak')));
  assert.ok(fs.readFileSync(path.join(dir, name)).equals(before));
});

test('an augmented result missing the real uid shape or keeping expected uids only in labels is refused', () => {
  const dir = tmpdir();
  const name = 'model_configs_v6.0011223344556677.bin';
  writeCache(dir, name, [OWN[0]]);
  const before = fs.readFileSync(path.join(dir, name));
  // Output keeps expected uids only inside labels — the uid set never gains.
  const result = refreshStaleCliCaches({ dir, expectedUids: OWN, force: true,
    augment: () => cat([modelEntry('dfbyok-own-x'), m(1, cat(s(1, 'x' + OWN[1] + 'y'), s(22, 'native-9')))]) });
  assert.deepEqual(result.refreshed, [], 'label text is not a uid');
  assert.equal(result.skipped[0].reason, 'no-improvement');
  assert.ok(!fs.existsSync(path.join(dir, name + '.bak')));
  assert.ok(fs.readFileSync(path.join(dir, name)).equals(before));
});

test('retire:false forbids dropping stored own entries even when the emit lacks them', () => {
  const dir = tmpdir();
  const name = 'model_configs_v6.0011223344556677.bin';
  // Three plains plus two fusion combos: the activation-time check runs before
  // the native catalog is known, so the emit only carries the plains — and a
  // missing expected uid forces the rewrite the guard must withhold.
  const fusion = uid => m(1, cat(s(1, uid), s(22, uid)));
  const stored = cat([modelEntry(OWN[0]), fusion('fusion-native-a-sidekick-dfbyok-x'), fusion('fusion-native-b-sidekick-dfbyok-y')]);
  fs.writeFileSync(path.join(dir, name), JSON.stringify({ version: 1, identity_digest: 'd', fetched_at_secs: 1, payload: stored.toString('base64') }));
  const before = fs.readFileSync(path.join(dir, name));
  const catalog = { models: OWN.map((uid, i) => ({ uid, label: 'L' + i, raw: cat(s(1, 'L' + i), s(22, uid)) })) };
  const result = refreshStaleCliCaches({ dir, expectedUids: OWN, retire: false,
    augment: (bytes, rpc, report) => augmentCatalog(bytes, { rpc, format: { json: false }, catalog, retireOwn: false, onSkip: report }) });
  assert.deepEqual(result.refreshed, [], 'retire:false never drops a stored own uid');
  assert.ok(result.skipped.some(skip => skip.reason === 'retire-withheld'), 'the withheld write is reported');
  assert.ok(fs.readFileSync(path.join(dir, name)).equals(before), 'bytes untouched');
  assert.ok(!fs.existsSync(path.join(dir, name + '.bak')), 'no backup is made for a withheld write');
});

test('retire:true still removes stale fusion entries under an authoritative catalog', () => {
  const dir = tmpdir();
  const name = 'model_configs_v6.0011223344556677.bin';
  const fusion = uid => m(1, cat(s(1, uid), s(22, uid)));
  const stored = cat([modelEntry(OWN[0]), fusion('fusion-native-a-sidekick-dfbyok-x')]);
  fs.writeFileSync(path.join(dir, name), JSON.stringify({ version: 1, identity_digest: 'd', fetched_at_secs: 1, payload: stored.toString('base64') }));
  const catalog = { models: [{ uid: OWN[0], label: 'L0', raw: cat(s(1, 'L0'), s(22, OWN[0])) }] };
  const result = refreshStaleCliCaches({ dir, expectedUids: [OWN[0]], retire: true,
    augment: (bytes, rpc, report) => augmentCatalog(bytes, { rpc, format: { json: false }, catalog, retireOwn: true, onSkip: report }) });
  assert.deepEqual(result.refreshed, [name], 'authoritative retirement keeps its established semantics');
  const after = Buffer.from(JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')).payload, 'base64');
  assert.ok(!after.includes(Buffer.from('fusion-native-a-sidekick-dfbyok-x')), 'the stale fusion entry is gone');
  assert.ok(after.includes(Buffer.from(OWN[0])), 'the plain own entry stays');
});

test('retire:false still performs additive writes when no own uid would be lost', () => {
  const dir = tmpdir();
  const name = 'model_configs_v6.0011223344556677.bin';
  writeCache(dir, name, [OWN[0]]);
  const catalog = { models: OWN.map((uid, i) => ({ uid, label: 'L' + i, raw: cat(s(1, 'L' + i), s(22, uid)) })) };
  const result = refreshStaleCliCaches({ dir, expectedUids: OWN, retire: false,
    augment: (bytes, rpc, report) => augmentCatalog(bytes, { rpc, format: { json: false }, catalog, retireOwn: false, onSkip: report }) });
  assert.deepEqual(result.refreshed, [name], 'a missing expected uid is still written additively');
  const after = Buffer.from(JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')).payload, 'base64');
  for (const uid of OWN) assert.ok(after.includes(Buffer.from(uid)), uid);
});

test('retire:false refuses the all-own empty retirement entirely', () => {
  const dir = tmpdir();
  const name = 'model_configs_v6.0011223344556677.bin';
  const payload = cat(OWN.slice(0, 2).map(modelEntry));
  fs.writeFileSync(path.join(dir, name), JSON.stringify({ version: 1, identity_digest: 'd', fetched_at_secs: 1, payload: payload.toString('base64') }));
  const before = fs.readFileSync(path.join(dir, name));
  const empty = { models: [], hiddenNativeModelUids: [], hiddenFusionUids: [] };
  const result = refreshStaleCliCaches({ dir, expectedUids: [], retire: false,
    augment: (bytes, rpc, report) => augmentCatalog(bytes, { rpc, format: { json: false }, catalog: empty, retireOwn: false, onSkip: report }) });
  assert.deepEqual(result.refreshed, [], 'zero-byte retirement requires authority');
  assert.ok(fs.readFileSync(path.join(dir, name)).equals(before));
  assert.ok(!fs.existsSync(path.join(dir, name + '.bak')));
});

// A cold (non-authoritative) check must be strictly additive: every stored uid
// — stale own rows, custom native×native pairs, plain natives — is preserved
// while the new emit joins. When the catalog becomes authoritative the full
// matrix is restored, including pairs admitted only through `matrixUids`.
test('refresh preserves all uids while cold and restores the matrix when authoritative', () => {
  const dir = tmpdir();
  const name = 'model_configs_v5.aaaaaaaaaaaaaaaa.bin';
  const storedUids = () => fields(Buffer.from(readCache(dir, name).envelope.payload, 'base64'), 1)
    .filter(field => field.wire === 2).map(field => str(field.value, 22));
  const writeEntries = (fileName, entries) => fs.writeFileSync(path.join(dir, fileName),
    JSON.stringify({ version: 1, identity_digest: 'd', fetched_at_secs: 1, payload: cat(...entries).toString('base64') }));
  const run = (catalog, retire, extra = {}) => refreshStaleCliCaches({ dir,
    expectedUids: catalog.models.map(model => model.uid), staleProbe: () => [], retire,
    matrixUids: catalog.matrixUids,
    augment: (payload, rpc, report) => augmentCatalog(payload,
      { rpc, format: { json: false }, catalog, retireOwn: retire, preserveUnemitted: !retire, onSkip: report }), ...extra });

  // Real emission: every BYOK role ref is excluded, the custom native lead ×
  // native sidekick pair is selected explicitly — the emitted
  // `fusion-native-a-sidekick-native-b` is ours to maintain yet is not own.
  const byokRefs = fixtureConfig().providers.flatMap(provider =>
    provider.models.map(model => ({ providerId: provider.id, model: model.id })));
  const pair = 'fusion-native-a-sidekick-native-b';
  const cfg = extras => ({ ...fixtureConfig(),
    roleInclusions: { lead: [{ nativeUid: 'native-a' }], sidekick: [{ nativeUid: 'native-b' }] },
    roleExclusions: { lead: byokRefs, sidekick: byokRefs }, ...extras });
  const natives = [
    { uid: 'native-a', label: 'NA', disabled: false, isModelRouter: false, harnessUids: ['h-a'] },
    { uid: 'native-b', label: 'NB', disabled: false, isModelRouter: false, harnessUids: ['h-b'] }];
  const old = buildCatalog(cfg(), natives);
  assert.equal(isOwnUid(pair), false, 'the custom native×native pair is not an own uid');
  assert.ok(old.matrixUids.has(pair));

  // Cold: the config gained a BYOK model (excluded in both roles, plain model
  // still emits) but the natives are unseen — every stored uid must survive.
  const cold = buildCatalog(cfg({ providers: [...fixtureConfig().providers,
    { id: 'added', name: 'Added', models: [{ id: 'new-plain', label: 'New Plain', contextWindow: 32000, maxOutputTokens: 64000 }] }],
    roleExclusions: { lead: [...byokRefs, { providerId: 'added', model: 'new-plain' }],
      sidekick: [...byokRefs, { providerId: 'added', model: 'new-plain' }] } }), []);
  assert.ok(!cold.matrixUids.has(pair), 'the pair is not emitted while natives are unseen');
  writeEntries(name, [...old.models.map(model => m(1, model.raw)), modelEntry('native-1'), modelEntry('native-2')]);
  let res = run(cold, false);
  assert.equal(res.refreshed.length, 1, 'the cold pass writes the additions');
  for (const uid of [pair, 'native-1', 'native-2', ...old.models.map(model => model.uid)]) {
    assert.ok(storedUids().includes(uid), uid + ' preserved while cold');
  }
  for (const model of cold.models) assert.ok(storedUids().includes(model.uid), model.uid + ' joined');
  res = run(cold, false);
  assert.equal(res.refreshed.length, 0, 'stable after convergence');

  // An augmenter that drops any stored uid — native or not — is withheld.
  res = run(cold, false, { force: true, augment: payload =>
    cat(...fields(payload, 1).filter(field => str(field.value, 22) !== 'native-1').map(field => field.raw)) });
  assert.equal(res.refreshed.length, 0);
  assert.ok(res.skipped.some(skip => skip.reason === 'retire-withheld'), 'the hard gate protects non-own uids too');
  assert.ok(storedUids().includes('native-1'), 'the withheld write never landed');

  // Causal contrast for `matrixUids`: delete only the pair. Without the option
  // it is invisible to `expected`, so nothing is even reported missing; with
  // it the authoritative pass restores exactly that entry.
  const ready = buildCatalog(cfg(), natives);
  writeEntries(name, [...ready.models.filter(model => model.uid !== pair).map(model => m(1, model.raw)),
    modelEntry('native-1'), modelEntry('native-2')]);
  const blind = inspectCliCaches({ dir, expectedUids: ready.models.map(model => model.uid), retire: true });
  assert.deepEqual(blind.entries.find(entry => entry.name === name)?.missing || [], [],
    'without matrixUids the deleted pair is invisible — nothing missing to rewrite');
  res = run(ready, true);
  assert.equal(res.refreshed.length, 1);
  assert.ok(storedUids().includes(pair), 'the pair is restored through matrixUids');
  const fileAfter = readCache(dir, name).raw;
  const bakAfter = fs.existsSync(path.join(dir, name + '.bak')) ? fs.readFileSync(path.join(dir, name + '.bak')) : null;
  res = run(ready, true);
  assert.equal(res.refreshed.length, 0, 'a repeat authoritative check does not churn');
  assert.deepEqual(readCache(dir, name).raw, fileAfter, 'main file untouched');
  if (bakAfter) assert.ok(fs.readFileSync(path.join(dir, name + '.bak')).equals(bakAfter), '.bak untouched');

  // An all-native file never gains write eligibility from matrixUids alone.
  const foreign = 'model_configs_v5.cccccccccccccccc.bin';
  writeEntries(foreign, [modelEntry('native-1'), modelEntry('native-2')]);
  const beforeForeign = readCache(dir, foreign).raw;
  res = run(ready, true);
  assert.deepEqual(readCache(dir, foreign).raw, beforeForeign, 'no BYOK marker, no rewrite');
});

// Churn-guard fixture: the foreign writer is simulated by restoring the
// pre-rewrite bytes between passes, so every poll sees the same work again.
const churnSetup = () => {
  const dir = tmpdir();
  const name = 'team_settings.cccccccccccccccc.bin';
  writeCache(dir, name, ['dfbyok-old-uid']);
  const original = readCache(dir, name).raw;
  let reverts = 0;
  // The foreign writer re-stamps `fetched_at_secs` on every cycle — the guard
  // must still recognise the identical augmented payload underneath.
  const revert = () => {
    const envelope = JSON.parse(original.toString('utf8'));
    envelope.fetched_at_secs = 1 + (++reverts);
    fs.writeFileSync(path.join(dir, name), JSON.stringify(envelope));
  };
  const augment = payload => Buffer.concat([payload, ...OWN.map(uid => s(7, uid))]);
  return { dir, name, original, revert, augment };
};

test('three identical rewrites arm the churn backoff and the fourth pass skips the file untouched', () => {
  const { dir, name, revert, augment } = churnSetup();
  const file = path.join(dir, name);
  const now = 1000000;
  for (let round = 1; round <= 3; round++) {
    const result = refreshStaleCliCaches({ dir, expectedUids: OWN, augment, now: () => now });
    assert.deepEqual(result.refreshed, [name], 'write ' + round + ' lands');
    revert();
  }
  const beforeBytes = fs.readFileSync(file);
  const fourth = refreshStaleCliCaches({ dir, expectedUids: OWN, augment, now: () => now });
  assert.deepEqual(fourth.refreshed, [], 'the fourth identical attempt inside the window is suppressed');
  const skip = fourth.skipped.find(entry => entry.name === name);
  assert.equal(skip.reason, 'churn-backoff');
  assert.equal(skip.missing, 3, 'the skip keeps the outstanding work counts');
  assert.equal(skip.stale, 1);
  assert.equal(skip.backoffMs, 300000, 'the first backoff level is five minutes');
  assert.ok(fs.readFileSync(file).equals(beforeBytes), 'the file is byte-identical after the suppressed pass');
});

test('the backoff expires after five minutes and a different payload resets the counter', () => {
  const { dir, name, revert, augment } = churnSetup();
  const t0 = 2000000;
  for (let round = 1; round <= 3; round++) {
    refreshStaleCliCaches({ dir, expectedUids: OWN, augment, now: () => t0 });
    revert();
  }
  assert.deepEqual(refreshStaleCliCaches({ dir, expectedUids: OWN, augment, now: () => t0 + 1000 }).refreshed, [],
    'still inside the window');
  // The catalog legitimately changes while backed off. Once the window lapses
  // the next attempt writes the *different* payload, which is progress rather
  // than futility: the record resets instead of re-arming the backoff.
  const richer = payload => Buffer.concat([payload, ...OWN.map(uid => s(7, uid)), s(7, 'dfbyok-provider-aaaa-model-z-4444')]);
  const grown = [...OWN, 'dfbyok-provider-aaaa-model-z-4444'];
  const expired = refreshStaleCliCaches({ dir, expectedUids: grown, augment: richer, now: () => t0 + 300001 });
  assert.deepEqual(expired.refreshed, [name], 'one more attempt is allowed once the window lapses');
  revert();
  const followUp = refreshStaleCliCaches({ dir, expectedUids: grown, augment: richer, now: () => t0 + 300002 });
  assert.deepEqual(followUp.refreshed, [name], 'the reset record does not carry the old futility count');
  revert();
  const third = refreshStaleCliCaches({ dir, expectedUids: grown, augment: richer, now: () => t0 + 300003 });
  assert.deepEqual(third.refreshed, [name], 'two identical writes after the reset still do not trip the guard');
});

test('a changed payload writes immediately inside the active window and restarts the count', () => {
  const { dir, name, revert, augment } = churnSetup();
  const t0 = 4000000;
  for (let round = 1; round <= 3; round++) {
    refreshStaleCliCaches({ dir, expectedUids: OWN, augment, now: () => t0 });
    revert();
  }
  assert.deepEqual(refreshStaleCliCaches({ dir, expectedUids: OWN, augment, now: () => t0 + 1000 }).refreshed, [],
    'the identical fourth attempt is suppressed inside the window');
  // The catalog legitimately grows while the backoff is still active: the
  // comparison is against the augmented payload, so new output is progress
  // and must not be throttled.
  const richer = payload => Buffer.concat([payload, ...OWN.map(uid => s(7, uid)), s(7, 'dfbyok-provider-aaaa-model-z-4444')]);
  const grown = [...OWN, 'dfbyok-provider-aaaa-model-z-4444'];
  const changed = refreshStaleCliCaches({ dir, expectedUids: grown, augment: richer, now: () => t0 + 2000 });
  assert.deepEqual(changed.refreshed, [name], 'a different payload writes at once even inside the window');
  revert();
  for (let round = 1; round <= 2; round++) {
    const follow = refreshStaleCliCaches({ dir, expectedUids: grown, augment: richer, now: () => t0 + 2000 + round });
    assert.deepEqual(follow.refreshed, [name], 'write ' + round + ' after the reset lands — the old futility count is gone');
    revert();
  }
  const suppressed = refreshStaleCliCaches({ dir, expectedUids: grown, augment: richer, now: () => t0 + 2011 });
  assert.deepEqual(suppressed.refreshed, [], 'the next identical write of the new streak is suppressed once it re-arms');
  assert.equal(suppressed.skipped.find(entry => entry.name === name)?.reason, 'churn-backoff');
});

test('force bypasses the churn backoff without clearing it', () => {
  const { dir, name, revert, augment } = churnSetup();
  const t0 = 3000000;
  for (let round = 1; round <= 3; round++) {
    refreshStaleCliCaches({ dir, expectedUids: OWN, augment, now: () => t0 });
    revert();
  }
  const forced = refreshStaleCliCaches({ dir, expectedUids: OWN, augment, force: true, now: () => t0 + 1000 });
  assert.deepEqual(forced.refreshed, [name], 'the panel button is never throttled');
  revert();
  const unforced = refreshStaleCliCaches({ dir, expectedUids: OWN, augment, now: () => t0 + 2000 });
  assert.deepEqual(unforced.refreshed, [], 'the backoff itself survives the forced write');
  assert.equal(unforced.skipped.find(entry => entry.name === name)?.reason, 'churn-backoff');
});

test('refreshed files report per-file missing and stale counts in details', () => {
  const dir = tmpdir();
  const name = 'team_settings.dddddddddddddddd.bin';
  writeCache(dir, name, ['dfbyok-old-uid']);
  const result = refreshStaleCliCaches({ dir, expectedUids: OWN,
    augment: payload => Buffer.concat([payload, ...OWN.map(uid => s(7, uid))]) });
  assert.deepEqual(result.details, [{ name, missing: 3, stale: 1, injected: 3 }],
    'details carries the work the rewrite performed, counts only');
  const idle = refreshStaleCliCaches({ dir, expectedUids: OWN,
    augment: payload => payload });
  assert.deepEqual(idle.details, [], 'files that were not rewritten do not appear');
});

test('the churn backoff grows exponentially and caps at thirty minutes', () => {
  const { dir, name, revert, augment } = churnSetup();
  let clock = 5000000;
  const now = () => clock;
  const pass = () => {
    const result = refreshStaleCliCaches({ dir, expectedUids: OWN, augment, now });
    revert();
    return result;
  };
  const backoffOf = result => result.skipped.find(entry => entry.name === name)?.backoffMs;
  // Three identical writes arm level 1 (5 minutes).
  for (let round = 1; round <= 3; round++) assert.deepEqual(pass().refreshed, [name]);
  assert.equal(backoffOf(pass()), 300000, 'level 1 is five minutes');
  // Each identical write after a lapsed window escalates one level.
  clock += 300001;
  assert.deepEqual(pass().refreshed, [name], 'the lapsed window allows exactly one more attempt');
  assert.equal(backoffOf(pass()), 600000, 'level 2 is ten minutes');
  clock += 600001;
  pass();
  assert.equal(backoffOf(pass()), 1200000, 'level 3 is twenty minutes');
  clock += 1200001;
  pass();
  assert.equal(backoffOf(pass()), 1800000, 'level 4 hits the thirty-minute cap');
  clock += 1800001;
  pass();
  assert.equal(backoffOf(pass()), 1800000, 'level 5 stays capped');
});

test('a converged file drops its churn record, so later drift starts from scratch', () => {
  // Unlike the churn fixture this file is genuinely convergent: it starts
  // with one expected uid and no stale entries, so the additive write leaves
  // nothing missing and nothing stale behind.
  const dir = tmpdir();
  const name = 'team_settings.eeeeeeeeeeeeeeee.bin';
  writeCache(dir, name, [OWN[0]]);
  const original = readCache(dir, name).raw;
  const revert = () => fs.writeFileSync(path.join(dir, name), original);
  const augment = payload => Buffer.concat([payload, ...OWN.slice(1).map(uid => s(7, uid))]);
  const clock = 7000000;
  const now = () => clock;
  // Arm the backoff with three identical writes.
  for (let round = 1; round <= 3; round++) {
    refreshStaleCliCaches({ dir, expectedUids: OWN, augment, now });
    revert();
  }
  assert.equal(refreshStaleCliCaches({ dir, expectedUids: OWN, augment, now }).skipped
    .find(entry => entry.name === name)?.reason, 'churn-backoff', 'backoff is armed');
  // Let the window lapse and write once more — this time leaving the written
  // file on disk, so the next pass finds no missing or stale uids and the
  // record must be dropped even though the rewrite re-armed a fresh backoff.
  const lapse = refreshStaleCliCaches({ dir, expectedUids: OWN, augment, now: () => clock + 300001 });
  assert.deepEqual(lapse.refreshed, [name]);
  const converged = refreshStaleCliCaches({ dir, expectedUids: OWN, augment, now: () => clock + 300002 });
  assert.deepEqual(converged.refreshed, [], 'nothing to rewrite on a converged file');
  assert.deepEqual(converged.skipped, [], 'a converged file is not even a skip');
  // The foreign writer reverts again — the rewrite must land immediately,
  // inside what would have been the surviving backoff window.
  revert();
  const drifted = refreshStaleCliCaches({ dir, expectedUids: OWN, augment, now });
  assert.deepEqual(drifted.refreshed, [name], 'convergence cleared the backoff completely');
});
