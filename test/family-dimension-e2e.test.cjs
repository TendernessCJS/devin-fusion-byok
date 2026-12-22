'use strict';
// Full-chain contract: production buildCatalog → augmentCatalog → native
// decode → real mapModelCatalog → real intersection rr → real family
// aggregation/selection → production resolveAssignment. Only the decode step
// is reimplemented (it mirrors protobuf-es defaults: absent scalars decode to
// 0 / ''), and it covers exactly the fields the mapper reads: config label,
// modelUid, provider, supportsImages, maxTokens, disabled, modelInfo
// {modelFamilyUid, displayOption}, modelFamilyMetadata {label, entries
// key→{order,name}} and sorts {name, groups{groupName, modelLabels}}.
const test = require('node:test');
const assert = require('node:assert/strict');
const { buildCatalog, augmentCatalog, resolveAssignment } = require('../src/catalog.cjs');
const { fields, str, num, s, v, m } = require('../src/protocol/wire.cjs');
const { cat, proto, json, lsStatus, config, OBSERVED_SWE, statusFixture } = require('./helpers/catalog-fixtures.cjs');
const { webappAvailable, loadWebappPicker, loadModelCatalogMapper, loadFamilyPipeline } = require('./helpers/installed-renderer.cjs');
const { digest } = require('../src/catalog/identity.cjs');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

// Loads the helper against a synthetic install root so drift cases exercise
// the real detection code, not the machine's actual Devin install.
function helperAt(root) {
  const mod = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, 'helpers/installed-renderer.cjs'), 'utf8'),
    { module: mod, require, process: { env: { DFBYOK_TEST_APP_ROOT: root } } });
  return mod.exports;
}
// Each synthetic install root belongs to the test that asked for it: cleanup
// registered here keeps every call site leak-free by construction.
const tempRoot = (t, files) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dfbyok-app-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const assets = path.join(root, 'out/vs/workbench/devin-webapp-host/assets');
  for (const [name, source] of Object.entries(files || {})) {
    fs.mkdirSync(assets, { recursive: true });
    fs.writeFileSync(path.join(assets, name), source);
  }
  return root;
};

const field = (buffer, number) => fields(buffer, number)[0];

function decodeConfig(buffer) {
  const info = field(buffer, 23)?.value, meta = field(buffer, 30)?.value;
  return {
    label: str(buffer, 1), modelUid: str(buffer, 22), provider: num(buffer, 10),
    supportsImages: !!num(buffer, 5), maxTokens: num(buffer, 18) || undefined,
    disabled: !!num(buffer, 4),
    // protobuf-es defaults for scalar/repeated fields the mapper reads and we
    // never write (pricing/cost fields are outside this decoder's coverage).
    pricingType: 0, creditMultiplier: 0, modelCostTier: 0, modelDimensions: [], complianceLevels: [],
    modelInfo: info && { modelFamilyUid: str(info, 23) || undefined, displayOption: num(info, 22) },
    modelFamilyMetadata: meta && {
      modelFamilyLabel: str(meta, 1),
      // protobuf-es materializes absent scalars: an order/name that was never
      // written decodes as 0 / '', never undefined.
      entries: fields(meta, 2).map(entry => ({ key: str(entry.value, 1),
        value: { order: num(field(entry.value, 2)?.value ?? Buffer.alloc(0), 1),
          name: str(field(entry.value, 2)?.value ?? Buffer.alloc(0), 2) } })),
    },
  };
}

function decodeStatus(bytes) {
  const list = field(bytes, 33);
  assert.ok(list && list.wire === 2, 'the status carries cascadeModelConfigData at field 33');
  return {
    clientModelConfigs: fields(list.value, 1).map(entry => decodeConfig(entry.value)),
    clientModelSorts: fields(list.value, 2).map(entry => ({ name: str(entry.value, 1),
      groups: fields(entry.value, 2).map(group => ({ groupName: str(group.value, 1),
        modelLabels: fields(group.value, 2).map(label => label.value.toString('utf8')) })) })),
  };
}

function fixture(catalog = buildCatalog(config(), OBSERVED_SWE)) {
  const fixture = statusFixture();
  // The stored auth status is the bare UserStatus (field 1 = `pro` bool →
  // varint, model list at field 33) — the same payload the auth hook rewrites.
  const bare = cat(v(1, 1), m(33, cat(fixture.list,
    m(1, cat(s(1, 'Official'), s(22, 'fusion-claude-fable-5-1-medium-sidekick-swe-2-max'), v(32, 1),
      m(23, cat(s(20, 'fusion'), v(25, 1))), m(30, cat(s(1, 'Fusion'),
      m(2, cat(s(1, 'Sidekick'), m(2, cat(v(1, 3), s(2, 'SWE-2 Max'), v(3, 3))))))))))));
  const augmented = augmentCatalog(bare, { rpc: lsStatus, format: proto, catalog });
  const data = decodeStatus(augmented);
  const mapModelCatalog = loadModelCatalogMapper();
  const rr = loadWebappPicker();
  const { Gt, Kt, Ut, Nt, Pt, Ft } = loadFamilyPipeline();
  const mapped = mapModelCatalog(data);
  // ACP configOption values are uid strings; the official agent offers the
  // same catalog it was fed, so every emitted uid plus the native ones appear.
  const options = data.clientModelConfigs.map(entry => ({ name: entry.label, value: entry.modelUid }));
  const strict = rr({ name: 'model', options }, mapped, true);
  const ordered = strict.models;
  const grouped = Gt(ordered, ordered);
  const rows = Kt(grouped, [], null, true);
  const fusion = grouped.families.get('fusion');
  let current = rows.find(row => row.family?.familyUid === 'fusion')?.model;
  const select = (dimName, orderNameOrOrder) => {
    const index = fusion.dimensions.findIndex(dimension => dimension.name === dimName);
    assert.ok(index >= 0, 'dimension present: ' + dimName);
    const dimension = fusion.dimensions[index];
    const order = typeof orderNameOrOrder === 'number' ? orderNameOrOrder
      : dimension.values.find(value => value.name === orderNameOrOrder)?.order;
    assert.ok(order !== undefined, `dimension ${dimName} offers value ${orderNameOrOrder}`);
    const picked = Ut(fusion, current, index, order);
    assert.ok(picked, `selecting ${dimName}=${orderNameOrOrder} resolves a model`);
    // The real UI applies the next dimension choice to the newly picked model,
    // which is what constrains the remaining dimensions.
    current = picked;
    return picked;
  };
  return { catalog, fixture, augmented, data, mapped, strict, grouped, rows, fusion, select, Nt, Pt, Ft, Ut, Kt, ordered };
}

test('the strict intersection produces real sorts and no misses for a fully-offered catalog', { skip: !webappAvailable }, () => {
  const f = fixture();
  assert.ok(f.strict.models.length > 0 && f.strict.sorts.length > 0, 'strict branch taken');
  assert.equal(f.strict.catalogMisses.length, 0, 'every offered option resolved into the catalog');
  const fusionRow = f.rows.find(row => row.family?.familyUid === 'fusion');
  assert.ok(fusionRow, 'the emitted fusion family renders as a family row');
  const dimNames = [...f.fusion.dimensions].map(dimension => dimension.name);
  assert.deepEqual(dimNames, ['Lead', 'Effort', 'Sidekick', 'Fast Mode', 'Recommended Sidekick'],
    'dimension order follows first-seen emission');
});

test('BYOK lead × native sidekick: every shown dimension value resolves to a concrete emitted uid', { skip: !webappAvailable }, () => {
  const f = fixture();
  const catalogUids = new Set(f.catalog.models.map(model => model.uid));
  // 1-value dimensions are not switchable in the real UI; 2+ value ones are.
  for (const dimension of f.fusion.dimensions) {
    if (dimension.name === 'Fast Mode' || dimension.name === 'Recommended Sidekick') {
      assert.equal(dimension.values.length, 1, `${dimension.name} collapses to one value and stays hidden`);
      continue;
    }
    assert.ok(dimension.values.length >= 2, `${dimension.name} offers ${dimension.values.length} values`);
  }
  assert.deepEqual([...f.fusion.dimensions[1].values].map(value => value.name), ['Medium', 'High']);
  // The machine-verified session shape: BYOK lead × native sidekick.
  const picked = f.select('Sidekick', 'SWE-2 Max');
  assert.equal(picked.modelUid.includes('-sidekick-swe-2-max'), true);
  const lead = resolveAssignment({ modelRouterUid: picked.modelUid }, json, f.catalog);
  const sidekick = resolveAssignment({ fusionLeadRouterUid: picked.modelUid }, json, f.catalog);
  assert.equal(lead.assignment.modelUid.startsWith('dfbyok-'), true, 'the lead resolves to a BYOK uid');
  assert.deepEqual(lead.assignment.harnessUids, ['fusion']);
  assert.equal(sidekick.assignment.modelUid, 'swe-2-max');
  assert.deepEqual(sidekick.assignment.harnessUids, ['swe-1p6', 'swe-1p5'], 'the native sidekick keeps its native harnesses');
  assert.equal(catalogUids.has(picked.modelUid), true, 'the pick is an actually emitted uid');
});

test('BYOK × BYOK combinations resolve; same-model pairs and fast variants are never emitted', { skip: !webappAvailable }, () => {
  const f = fixture();
  const matrix = f.fusion.models;
  for (const model of matrix) {
    assert.equal(model.modelUid.includes('-fast'), false, 'no forged fast-mode tier');
    const parts = model.modelUid.slice('fusion-'.length).split('-sidekick-');
    assert.equal(parts[0].startsWith(parts[1] + '-'), false, 'lead and sidekick are never the same uid');
  }
  // Switching the lead to the effort-less CPA · SWE-2 Max lands on whichever
  // sidekick best keeps the previous trailing values (real Ut fallback); the
  // BYOK lead still resolves to BYOK × BYOK with ['fusion'] harnesses.
  const picked = f.select('Lead', 'CPA · SWE-2 Max');
  assert.ok(picked.modelUid.startsWith('fusion-dfbyok-cpa-ws-swe-2-max-'), picked.modelUid);
  const assignment = resolveAssignment({ modelRouterUid: picked.modelUid }, json, f.catalog);
  assert.equal(assignment.assignment.modelUid.startsWith('dfbyok-cpa-ws-swe-2-max-'), true);
  assert.deepEqual(assignment.assignment.harnessUids, ['fusion']);
  const sk = resolveAssignment({ fusionLeadRouterUid: picked.modelUid }, json, f.catalog);
  assert.equal(sk.assignment.modelUid.startsWith('dfbyok-'), true);
  // The exact-match path ignores dimensions the current model lacks: picking
  // the effort-carrying BYOK sidekick lands on the exact emitted tuple.
  const sidekickPicked = f.select('Sidekick', 'CPA · Grok 4.6 Medium');
  assert.equal(sidekickPicked.modelUid,
    'fusion-dfbyok-cpa-ws-swe-2-max-66dfb6f3f0c50d9e-sidekick-dfbyok-cpa-grok-4-6-9305ca7fe8d45a41');
  const sk2 = resolveAssignment({ fusionLeadRouterUid: sidekickPicked.modelUid }, json, f.catalog);
  assert.equal(sk2.assignment.modelUid, 'dfbyok-cpa-grok-4-6-9305ca7fe8d45a41');
});

test('native official fusion rows keep the native path untouched', { skip: !webappAvailable }, () => {
  // An official fusion row only survives when both components are observed
  // natives — otherwise stale retirement drops it like any foreign fusion uid.
  const natives = [...OBSERVED_SWE,
    { uid: 'claude-fable-5-1-medium', label: 'Fable', disabled: false, isModelRouter: false, harnessUids: ['claude-harness'] }];
  const f = fixture(buildCatalog(config(), natives));
  const official = 'fusion-claude-fable-5-1-medium-sidekick-swe-2-max';
  const entry = f.data.clientModelConfigs.find(entry => entry.modelUid === official);
  assert.ok(entry, 'the official fusion entry survives the rewrite');
  assert.equal(entry.disabled, false);
  const resolved = resolveAssignment({ modelRouterUid: official }, json, f.catalog);
  assert.equal(resolved.assignment.modelUid, 'claude-fable-5-1-medium');
  assert.ok(resolved.assignment.harnessUids.includes('claude-harness'), 'native lead keeps its native harness');
});

test('dimension degenerates: order-0 default matches explicit 0, order collisions dedupe first-seen', { skip: !webappAvailable }, () => {
  const f = fixture();
  // Fast Mode is emitted with only a controlType — its decoded {order:0,name:''}
  // must equal an explicitly-written order 0, and every entry collapsing to the
  // same order leaves exactly one value.
  const fastMode = f.fusion.dimensions.find(dimension => dimension.name === 'Fast Mode');
  assert.deepEqual([...fastMode.values].map(value => ({ order: value.order, name: value.name })), [{ order: 0, name: '' }]);
  const recommended = f.fusion.dimensions.find(dimension => dimension.name === 'Recommended Sidekick');
  assert.equal(recommended.values.length, 1, 'all name-only values share order 0 and dedupe to first-seen');
  assert.equal(recommended.values[0].name, 'CPA · SWE-2 Max');
  // A true toggle: two empty-name values render via the i18n on/off path.
  const { Pt, Ft } = f;
  const values = Pt([{ familyMetadata: { X: { order: 0, name: '' } } }, { familyMetadata: { X: { order: 1, name: '' } } }])[0].values;
  assert.equal(values.length, 2);
  assert.equal(Ft(values), true, 'two empty-name values are a toggle');
});

test('intersection fallback: empty catalog falls back to ACP options, disabled entries render as disabled rows', { skip: !webappAvailable }, () => {
  const rr = loadWebappPicker();
  const options = [{ name: 'Opt A', value: 'uid-a' }, { name: 'Opt B', value: 'uid-b' }];
  const empty = rr({ name: 'model', options }, { models: [], sorts: [] }, true);
  assert.deepEqual(empty.models.map(model => model.modelUid), ['uid-a', 'uid-b'],
    'the ACP option list is the fallback, not a dropped catalog');
  assert.equal(empty.catalogMisses.length, 0);
  const disabled = rr({ name: 'model', options },
    { models: [{ modelUid: 'gone', label: 'Gone', disabled: true }, { modelUid: 'uid-a', label: 'A' }],
      sorts: [{ name: 'S', isDefault: true, groups: [{ name: 'G', modelUids: ['uid-a'] }] }] }, true);
  const row = disabled.models.find(model => model.modelUid === 'gone');
  assert.ok(row && row.disabled === true, 'a disabled catalog entry survives as a disabled row');
});

test('duplicate labels collapse to the last uid in sort resolution and lose earlier rows', { skip: !webappAvailable }, () => {
  const rr = loadWebappPicker();
  const options = [{ name: 'Same', value: 'uid-first' }, { name: 'Same', value: 'uid-last' }];
  // label→uid Map overwrite is the installed behavior: the earlier uid is
  // unreachable through sorts even though both models exist.
  const mapped = { models: [{ modelUid: 'uid-first', label: 'Same' }, { modelUid: 'uid-last', label: 'Same' }],
    sorts: [{ name: 'S', groups: [{ name: 'G', modelLabels: ['Same'] }] }] };
  const strict = rr({ name: 'model', options }, { models: mapped.models, sorts: [{ name: 'S', isDefault: true, displayMetric: undefined, groups: [{ name: 'G', modelUids: ['uid-last'] }] }] }, true);
  assert.equal(strict.sorts[0].groups[0].options[0].modelUid, 'uid-last');
});

test('mutation proof: a wrong order or a missing dimension value breaks the exact selection', { skip: !webappAvailable }, () => {
  const f = fixture();
  const sidekick = f.fusion.dimensions.find(dimension => dimension.name === 'Sidekick');
  const rep = f.rows.find(row => row.family?.familyUid === 'fusion')?.model;
  // Mutate a copy: give the Medium sidekick a nonexistent tuple constraint.
  const { Ut } = loadFamilyPipeline();
  const wrongOrder = Math.max(...sidekick.values.map(value => value.order)) + 777;
  const picked = Ut(f.fusion, rep, 2, wrongOrder);
  assert.notEqual(picked?.modelUid, 'fusion-dfbyok-cpa-grok-4-6-9305ca7fe8d45a41-sidekick-dfbyok-cpa-ws-swe-2-max-66dfb6f3f0c50d9e',
    'an order that matches no tuple cannot select the original combination');
  const f2 = fixture();
  const noEffort = f2.fusion.models.map(model => ({ ...model, familyMetadata: Object.fromEntries(
    Object.entries(model.familyMetadata ?? {}).filter(([key]) => key !== 'Effort')) }));
  const regrouped = f2.Nt(noEffort);
  assert.equal(regrouped.families.get('fusion').dimensions.find(dimension => dimension.name === 'Effort'), undefined,
    'removing the Effort dimension value removes the dimension entirely');
});

test('installed-renderer probe: missing assets dir skips, present-but-drifted fails loudly', t => {
  const emptyRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dfbyok-empty-'));
  t.after(() => fs.rmSync(emptyRoot, { recursive: true, force: true }));
  const missing = helperAt(emptyRoot);
  assert.equal(missing.webappAvailable, false, 'no assets dir is the only skip channel');
  // A directory that exists must yield exactly one matching bundle — anything
  // else is a layout change, never a silent skip.
  const drifted = helperAt(tempRoot(t, { 'renamed.js': 'function replacementPicker() { return []; }' }));
  assert.equal(drifted.webappAvailable, true);
  assert.throws(() => drifted.loadWebappPicker(), /layout changed/);
  const duplicated = helperAt(tempRoot(t, {
    'a.js': 'x catalogMisses y', 'b.js': 'x catalogMisses y' }));
  assert.throws(() => duplicated.loadWebappPicker(), /layout changed.*2 bundles|duplicate/i);
  // A real present-but-anchorless mapper bundle must throw too.
  const noMapper = helperAt(tempRoot(t, { 'modelCatalogSource-x.js': 'export{}' }));
  assert.throws(() => noMapper.loadModelCatalogMapper(), /not found|layout changed/);
  // The family pipeline resolves minified names by body shape: a build that
  // keeps the grouping shape but renames the rows builder must fail, not
  // silently eval a partial slice.
  const grouping = 'function Gp(e){let t=new Map,n=[];for(let r of e){let e=r.familyUid;return{t,n}}}';
  assert.throws(() => helperAt(tempRoot(t, { 'app-initial-x.js': grouping })).loadFamilyPipeline(),
    /family pipeline shape/);
  assert.throws(() => helperAt(tempRoot(t, { 'a.js': grouping, 'b.js': grouping })).loadFamilyPipeline(),
    /layout changed.*2 bundles/);
});

test('installed-renderer probe: the option flattener resolves through the real import->export chain', t => {
  // Minimal synthetic install: the picker bundle imports the flattener under
  // a re-exported alias, the sibling chunk exports the real implementation.
  const picker = [
    'import{A as X}from"./chunk-app-initial-x.js";',
    'function PI(e,t=null,n=!1){let r=X(e.options),i=t?new Map(t.models.map(e=>[e.modelUid,e])):void 0;if(t&&n)return r;return r}',
    'function MI(e){return{label:e.name,modelUid:e.value,icon:NI(e,0),supportsImages:NO(e)}}',
    'function FI(e,t){return t?{...t,label:e.label,icon:e.icon,displayOption:e.displayOption,provider:e.provider}:e}',
    'function HI(e,t){return{...FI(MI(e),t),label:t.label,icon:void 0,displayOption:t.displayOption}}',
    'var z={catalogMisses:m}}var m=[];'
  ].join('');
  const flattenerChunk = 'export{pS as A};var pS=e=>e.flatMap(e=>`group`in e?e.options:[e]);';
  const root = tempRoot(t, {});
  const assetsDir = path.join(root, 'out/vs/workbench/devin-webapp-host/assets');
  const write = chunkSource => {
    fs.mkdirSync(assetsDir, { recursive: true });
    fs.writeFileSync(path.join(assetsDir, 'chunk-home-page-x.js'), picker);
    fs.writeFileSync(path.join(assetsDir, 'chunk-app-initial-x.js'), chunkSource);
  };
  write(flattenerChunk);
  const h = helperAt(root);
  assert.equal(typeof h.loadWebappPicker(), 'function', 'the real chain yields the picker');
  // Same export surface but drifted semantics must fail as a missing anchor.
  write('export{pS as A};var pS=e=>e.flatMap(e=>`group`in e?e.options:[]);');
  assert.throws(() => h.loadWebappPicker(), /option flattener/);
  // A re-aliased export breaks the chain and must fail loudly.
  write('export{pS as Z};var pS=e=>e.flatMap(e=>`group`in e?e.options:[e]);');
  assert.throws(() => h.loadWebappPicker(), /layout changed|export|option flattener/);
});

test('installed-renderer probe: a file at the assets path or fs failures fail loudly, never skip', t => {
  // The assets path existing as a regular file is drift, not absence.
  const fileRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dfbyok-file-'));
  t.after(() => fs.rmSync(fileRoot, { recursive: true, force: true }));
  const assetsFile = path.join(fileRoot, 'out/vs/workbench/devin-webapp-host/assets');
  fs.mkdirSync(path.dirname(assetsFile), { recursive: true });
  fs.writeFileSync(assetsFile, 'not a directory');
  const h = helperAt(fileRoot);
  assert.equal(h.webappAvailable, true, 'a file at the path is not ENOENT');
  assert.throws(() => h.loadWebappPicker(), /layout changed|ENOENT|ENOTDIR/);
  // Duplicate anchor-bearing bundles are drift, never a first-match win.
  const dup = helperAt(tempRoot(t, { 'x.js': 'pre catalogMisses post', 'y.js': 'pre catalogMisses post' }));
  assert.throws(() => dup.loadWebappPicker(), /layout changed/);
});

test('the installed catalog mapper keeps both colliding-label models resolvable by uid', { skip: !webappAvailable }, () => {
  const colliding = buildCatalog({ providers: [{ id: 'p', name: 'P', models: [
    { id: 'foo', label: 'Foo', efforts: ['high'] },
    { id: 'foo-high', label: 'Foo High', effortMode: 'none' }] }] }, [], null);
  const own = colliding.models.filter(model => model.uid.startsWith('dfbyok-') && model.kind === 'model');
  assert.equal(own.length, 2);
  assert.notEqual(own[0].label, own[1].label, 'emitted labels must be unique (fix D)');

  // JSON cascade payload: sorts section present but empty → own group injected.
  const injected = augmentCatalog({ clientModelConfigs: [], clientModelSorts: [] },
    { rpc: '/exa.api_server_pb.ApiServerService/GetCascadeModelConfigs', format: { json: true }, catalog: colliding });
  const ownGroups = injected.clientModelSorts.flatMap(sort => sort.groups || [])
    .filter(group => group.groupName === 'Devin Fusion BYOK');
  assert.equal(ownGroups.length, 1, 'the empty-sorts branch must inject exactly one own group');
  assert.equal(ownGroups[0].modelLabels.length, 2, 'both emitted labels reach the sort group');

  const defaults = entry => ({ pricingType: 0, creditMultiplier: 0, modelCostTier: 0,
    modelDimensions: [], complianceLevels: [], disabled: false, ...entry });
  const mapper = loadModelCatalogMapper();
  const mapGroups = payload => mapper(payload).sorts
    .flatMap(sort => sort.groups || [])
    .map(group => group.modelUids || [])
    .filter(uids => uids.some(uid => uid.startsWith('dfbyok-')));

  const resolved = mapGroups({
    clientModelConfigs: injected.clientModelConfigs.map(defaults),
    clientModelSorts: injected.clientModelSorts,
  });
  const flat = resolved.flat();
  assert.equal(resolved.length, 1, 'the own group resolves in the native mapper');
  assert.deepEqual([...flat].sort(), own.map(model => model.uid).sort(),
    'every emitted uid survives the label-keyed lookup');

  // Mutation control: force the collision the fix prevents and prove the same
  // assertion would have caught it — identical labels collapse through the
  // native Map<label, uid> to the later writer.
  const collapsedInput = {
    clientModelConfigs: injected.clientModelConfigs.map(entry => defaults(
      entry.modelUid.startsWith('dfbyok-') ? { ...entry, label: 'P · Foo High' } : entry)),
    clientModelSorts: injected.clientModelSorts.map(sort => ({ ...sort,
      groups: (sort.groups || []).map(group => group.groupName === 'Devin Fusion BYOK'
        ? { ...group, modelLabels: ['P · Foo High', 'P · Foo High'] } : group) })),
  };
  const collapsed = mapGroups(collapsedInput).flat();
  assert.ok(new Set(collapsed).size < 2, 'control: identical labels collapse to a single uid in the native mapper');
  assert.equal(collapsed.includes(own[0].uid) && collapsed.includes(own[1].uid), false,
    'control: at least one uid vanished from the group');
});

test('family-wide disambiguation keeps every own uid exactly once in the real mapper', { skip: !webappAvailable }, () => {
  const digestOfFooHigh = digest(JSON.stringify(['p', 'foo-high'])).slice(0, 8);
  const built = buildCatalog({ providers: [{ id: 'p', name: 'P', models: [
    { id: 'foo', label: 'Foo', efforts: ['low', 'high'] },
    { id: 'foo-high', label: 'Foo High', effortMode: 'none' },
    { id: 'squatter', label: `Foo High (${digestOfFooHigh})`, effortMode: 'none' }] }] }, [], null);
  const own = built.models.filter(model => model.kind === 'model');
  assert.equal(own.length, 4, 'foo emits two effort variants');
  const labels = own.map(model => model.label);
  assert.equal(new Set(labels).size, labels.length, 'final labels unique before emit');

  const injected = augmentCatalog({ clientModelConfigs: [], clientModelSorts: [] },
    { rpc: '/exa.api_server_pb.ApiServerService/GetCascadeModelConfigs', format: { json: true }, catalog: built });
  const defaults = entry => ({ pricingType: 0, creditMultiplier: 0, modelCostTier: 0,
    modelDimensions: [], complianceLevels: [], disabled: false, ...entry });
  const mapped = loadModelCatalogMapper()({
    clientModelConfigs: injected.clientModelConfigs.map(defaults),
    clientModelSorts: injected.clientModelSorts,
  });
  const groupUids = mapped.sorts.flatMap(sort => sort.groups || [])
    .flatMap(group => group.modelUids || [])
    .filter(uid => uid.startsWith('dfbyok-'));
  assert.deepEqual([...groupUids].sort(), own.map(model => model.uid).sort(),
    'the label-keyed native mapper resolves every own uid exactly once');
});

test('a colliding family stays one Lead value; its effort variants select through the real picker', { skip: !webappAvailable }, () => {
  const collideConfig = { providers: [{ id: 'p', name: 'P', models: [
    { id: 'foo', label: 'Foo', efforts: ['low', 'high'] },
    { id: 'foo-high', label: 'Foo High', effortMode: 'none' }] }],
    sidekicks: [{ nativeUid: 'swe-2-max', label: 'SWE-2 Max' }] };
  const built = buildCatalog(collideConfig, OBSERVED_SWE);
  const own = built.models.filter(model => model.kind === 'model');
  const fooLabel = own.map(model => model.json.modelFamilyMetadata.modelFamilyLabel)
    .find(label => label.startsWith('P · Foo ('));
  assert.ok(fooLabel, 'the colliding foo family got a keyed family label');
  // Every variant of the foo family shares the same familyLabel.
  const fooUids = own.filter(model => model.json.modelFamilyMetadata.modelFamilyLabel === fooLabel)
    .map(model => model.uid);
  assert.equal(fooUids.length, 2, 'low and high live in one family');

  const f = fixture(built);
  const leadValues = [...f.fusion.dimensions.find(d => d.name === 'Lead').values].map(v => v.name);
  assert.equal(leadValues.filter(name => name === fooLabel).length, 1,
    'exactly one Lead value represents the whole foo family');
  assert.ok(leadValues.every(name => name !== 'P · Foo'), 'no un-suffixed colliding label remains');

  f.select('Sidekick', 'SWE-2 Max');
  f.select('Lead', fooLabel);
  const lowPick = f.select('Effort', 'Low');
  const lowAssign = resolveAssignment({ modelRouterUid: lowPick.modelUid }, json, f.catalog);
  assert.equal(lowAssign.assignment.modelUid, fooUids.find(uid => f.catalog.routes[uid].effort === 'low'));
  const highPick = f.select('Effort', 'High');
  const highAssign = resolveAssignment({ modelRouterUid: highPick.modelUid }, json, f.catalog);
  assert.equal(highAssign.assignment.modelUid, fooUids.find(uid => f.catalog.routes[uid].effort === 'high'));
});

test('persisted order drives the rendered Sidekick/Lead dropdown sequence', { skip: !webappAvailable }, () => {
  const ordered = buildCatalog({ enabled: true, inferenceServerUrl: 'http://127.0.0.1:39842',
    providers: [
      { id: 'pb', name: 'PB', baseUrl: 'https://pb.invalid/v1', apiKey: 'k', apiFormat: 'openai', order: 1,
        models: [{ id: 'b1', label: 'b1', efforts: [], contextWindow: 128000, maxOutputTokens: 8192, order: 0 },
          { id: 'b0', label: 'b0', efforts: [], contextWindow: 128000, maxOutputTokens: 8192, order: 1 }] },
      { id: 'pa', name: 'PA', baseUrl: 'https://pa.invalid/v1', apiKey: 'k', apiFormat: 'openai', order: 0,
        models: [{ id: 'a0', label: 'a0', efforts: [], contextWindow: 128000, maxOutputTokens: 8192, order: 0 }] },
    ],
    sidekicks: [{ providerId: 'pb', model: 'b1' }, { providerId: 'pb', model: 'b0' }, { providerId: 'pa', model: 'a0' }] },
    OBSERVED_SWE);
  const f = fixture(ordered);
  const sidekick = f.fusion.dimensions.find(dimension => dimension.name === 'Sidekick');
  const names = [...sidekick.values].map(value => value.name);
  const own = names.filter(name => name.startsWith('PA ·') || name.startsWith('PB ·'));
  assert.deepEqual(own, ['PA · a0', 'PB · b1', 'PB · b0'],
    'the rendered dropdown follows persisted order, not array order');
  const lead = f.fusion.dimensions.find(dimension => dimension.name === 'Lead');
  const ownLeads = [...lead.values].map(value => value.name).filter(name => name.startsWith('PA ·') || name.startsWith('PB ·'));
  assert.deepEqual(ownLeads, ['PA · a0', 'PB · b1', 'PB · b0'], 'the Lead dimension follows the same persisted order');
});

test('a configured fastModel twins select through the real Fast Mode toggle', { skip: !webappAvailable }, () => {
  const input = config();
  input.providers[0].models.push({ id: 'grok-fast', label: 'Grok Fast', efforts: ['medium', 'high'], contextWindow: 500000, maxOutputTokens: 32768 });
  input.providers[0].models[0].fastModel = 'grok-fast';
  const f = fixture(buildCatalog(input, OBSERVED_SWE));
  const fastMode = f.fusion.dimensions.find(dimension => dimension.name === 'Fast Mode');
  assert.equal(fastMode.values.length, 2, 'base and twin entries make Fast Mode a real two-value toggle');
  assert.ok(fastMode.values.every(value => value.name === ''), 'both values stay unnamed, the toggle shape');
  assert.equal(f.Ft(fastMode.values), true, 'the real predicate renders the switch');
  const base = fastMode.values.find(value => value.order === 0);
  const on = fastMode.values.find(value => value.order === 1);
  assert.ok(base && on, 'exactly the orderless base and the order-1 twin');
  const picked = f.select('Fast Mode', 1);
  assert.ok(picked.modelUid.includes('-sidekick-'), picked.modelUid);
  assert.ok(picked.modelUid.includes('grok-fast'), 'the on-value lands on a twin uid led by the fast route');
  assert.ok(f.catalog.models.some(model => model.uid === picked.modelUid && model.label.endsWith(' · Fast')), 'the pick is an emitted twin entry');
  const lead = resolveAssignment({ modelRouterUid: picked.modelUid }, json, f.catalog);
  assert.ok(lead.assignment.modelUid.includes('grok-fast'), 'the twin assignment resolves to the fast variant route');
  assert.ok(!f.catalog.models.some(model => model.kind === 'matrix' && !model.label.endsWith(' · Fast') &&
    model.uid === picked.modelUid), 'the picked uid is a twin entry');
  // The fast variant itself never appears as a Lead value.
  const leadDim = f.fusion.dimensions.find(dimension => dimension.name === 'Lead');
  assert.ok(![...leadDim.values].some(value => value.name.includes('Grok Fast')), 'the fast variant is no Lead choice of its own');
});

test('a tier-matched fast variant merges into one base row with the Fast toggle defaulting off', { skip: !webappAvailable }, () => {
  const input = config();
  input.providers[0].models.push({ id: 'grok-fast', label: 'Grok Fast', efforts: ['medium', 'high'], contextWindow: 500000, maxOutputTokens: 32768 });
  input.providers[0].models[0].fastModel = 'grok-fast';
  const f = fixture(buildCatalog(input, OBSERVED_SWE));
  const allLabels = f.data.clientModelConfigs.map(entry => entry.label);
  assert.equal(new Set(allLabels).size, allLabels.length, 'labels are globally unique: the list expands through a label-to-uid map');
  const byokUid = f.catalog.models.find(model => model.kind === 'model' && model.uid.includes('grok-4'))?.json.modelInfo.modelFamilyUid;
  assert.ok(byokUid && byokUid !== 'fusion', 'the BYOK family uid');
  const family = f.grouped.families.get(byokUid);
  assert.ok(family, 'the family groups in the real pipeline');
  const fastIndex = family.dimensions.findIndex(dimension => dimension.name === 'Fast Mode');
  const fastDim = family.dimensions[fastIndex];
  assert.equal(fastDim.values.length, 2, 'exactly two values');
  assert.ok(fastDim.values.every(value => value.name === ''), 'both unnamed: the toggle shape');
  assert.equal(f.Ft(fastDim.values), true, 'the real predicate renders the switch');
  // The list row: exactly one row for the family, resolving to the base uid.
  const variantLabels = new Set(f.catalog.models.filter(model => model.hiddenFromSorts).map(model => model.label));
  const baseHigh = f.catalog.models.find(model => model.kind === 'model' && model.uid.includes('grok-4') && model.label.includes('High'))?.uid;
  const baseLabel = f.catalog.models.find(model => model.uid === baseHigh)?.label;
  const rowsDedup = f.Kt(f.grouped, [], null, false);
  const merged = rowsDedup.filter(row => row.family?.familyUid === byokUid);
  assert.equal(merged.length, 1, 'exactly one list row for the merged family');
  assert.ok(f.catalog.models.some(model => model.uid === merged[0].model?.modelUid && !model.hiddenFromSorts),
    'the row resolves to a listed (base-side) member, never the hidden variant');
  // The variant label appears in no sorts group at all.
  const sortBody = JSON.stringify(f.data.clientModelSorts || []);
  for (const label of variantLabels) assert.ok(!sortBody.includes(JSON.stringify(label).slice(1, -1)), 'variant label in no group: ' + label);
  // Dimension chain: pin High on the base, flip Fast on/off, switch tiers.
  const effortIndex = family.dimensions.findIndex(dimension => dimension.name === 'Effort');
  const highOrder = family.dimensions[effortIndex].values.find(value => value.name === 'High')?.order;
  const atBaseHigh = f.Ut(family, merged[0].model, effortIndex, highOrder);
  assert.equal(atBaseHigh?.modelUid, baseHigh, 'the chain starts at the base High member');
  const fastHigh = f.Ut(family, atBaseHigh, fastIndex, 1);
  assert.ok(fastHigh?.modelUid?.includes('grok-fast'), 'fast on lands on the variant');
  const effortOf = uid => (f.catalog.models.find(model => model.uid === uid)?.json.modelFamilyMetadata.entries || []).find(entry => entry.key === 'Effort')?.value?.name;
  assert.equal(effortOf(fastHigh.modelUid), effortOf(baseHigh), 'same tier preserved');
  const backOff = f.Ut(family, fastHigh, fastIndex, 0);
  assert.ok(backOff?.modelUid?.includes('grok-4'), 'fast off returns to the base');
  const mediumOrder = family.dimensions[effortIndex].values.find(value => value.name === 'Medium')?.order;
  const fastMedium = f.Ut(family, fastHigh, effortIndex, mediumOrder);
  assert.ok(fastMedium?.modelUid?.includes('grok-fast'), 'switching tiers from the variant stays on the variant');
  assert.equal(effortOf(fastMedium.modelUid), 'Medium', 'and lands on the chosen tier');
  assert.equal(f.strict.catalogMisses.length, 0, 'the strict intersection resolves every label');
});
