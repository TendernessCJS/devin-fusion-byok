'use strict';
// Locates the installed Devin picker logic by code shape instead of minified
// identifiers, which change on every Devin build.
//
// One capability probe: the webapp bundle under devin-webapp-host/assets. A
// missing directory is the only skip condition — when a bundle exists but an
// anchor is absent, duplicated or relocated, the loader throws instead of
// skipping.
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const DEFAULT_APP_ROOT = '/Applications/Devin.app/Contents/Resources/app';
const appRoot = root => root || process.env.DFBYOK_TEST_APP_ROOT || DEFAULT_APP_ROOT;
const webappDirOf = root => path.join(appRoot(root), 'out/vs/workbench/devin-webapp-host/assets');

// Directory listings and file contents are cached per install root so each
// test does not re-scan the whole assets directory.
const webappBundles = new Map();
// The assets directory being absent is the only skip channel: a present
// directory means this install is supposed to have the picker, so an anchor
// that is missing, duplicated or unreadable is a layout change — it must fail
// loudly, never degrade into a silent skip.
function webappBundle(root, anchor = 'catalogMisses') {
  const dir = webappDirOf(root);
  const key = dir + '|' + anchor;
  if (!webappBundles.has(key)) {
    let names;
    try { names = fs.readdirSync(dir); }
    catch (error) {
      // ENOENT is the only skip channel; any other failure is drift, loudly.
      if (error?.code === 'ENOENT') return null;
      throw new Error(`installed Devin layout changed: ${dir} unreadable (${error.code || error.message})`);
    }
    const found = [];
    for (const name of names) {
      if (!name.endsWith('.js')) continue;
      const file = path.join(dir, name);
      let source;
      try { source = fs.readFileSync(file, 'utf8'); }
      catch (error) { throw new Error(`installed Devin layout changed: ${file} unreadable (${error.code || error.message})`); }
      if (source.includes(anchor)) found.push({ file, source });
    }
    if (!found.length) throw new Error(`installed Devin layout changed: no bundle in ${dir} carries '${anchor}'`);
    if (found.length > 1) throw new Error(`installed Devin layout changed: '${anchor}' matches ${found.length} bundles (${found.map(hit => path.basename(hit.file)).join(', ')})`);
    webappBundles.set(key, found[0]);
  }
  return webappBundles.get(key);
}

// Only a truly absent path may skip; a file at the assets path or an
// unreadable directory still counts as "supposed to have the picker" and must
// fail through the loaders, not hide as absent.
let webappAvailable;
try { fs.statSync(webappDirOf()); webappAvailable = true; }
catch (error) { webappAvailable = error?.code === 'ENOENT' ? false : true; }

function functionSource(source, name) {
  const start = source.indexOf(`function ${name}(`);
  if (start < 0) throw new Error(`function ${name} not found`);
  let depth = 0;
  for (let i = source.indexOf('{', start); i < source.length; i++) {
    if (source[i] === '{') depth++;
    else if (source[i] === '}' && --depth === 0) return source.slice(start, i + 1);
  }
  throw new Error(`function ${name} is unterminated`);
}

function required(match, what) {
  if (!match) throw new Error(`installed Devin anchor not found: ${what}`);
  return match;
}

// Minified names may contain `$` (e.g. `$n`), which is a regex assertion.
const esc = name => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// The 3.11 agent-window picker lives in the webapp bundle, not the old chat
// client. It intersects each model configOption with the userStatus catalog:
// option values absent from catalog.models become catalogMisses (dropped from
// the UI), catalog models present in the options render under catalog.sorts.
// Extracts the real intersection function; icon/image lookups are stubbed.
// 3.18.2 split the flattener into the app-initial chunk and dropped the
// display and disabled merge surfaces; the flattener is resolved through the
// real import->export chain and its implementation shape verified, never
// inlined by hand.
// Resolves a re-exported helper through the real ESM import->export chain:
// the picker bundle imports the flattener from a sibling chunk, which exports
// it under yet another minified name. Every step fails loudly — a missing or
// duplicated binding, an unreadable chunk or a drifted implementation shape
// is a layout change, never a silent skip.
function resolveImportedFlattener(bundle, localName) {
  const source = bundle.source;
  const imported = [];
  for (const statement of source.matchAll(/import\{([^}]*)\}from"([^"]+)"/g)) {
    for (const spec of statement[1].split(',')) {
      const parts = spec.trim().match(/^([\w$]+)(?:\s+as\s+([\w$]+))?$/);
      if (!parts) continue;
      const local = parts[2] || parts[1];
      if (local === localName) imported.push({ exported: parts[1], specifier: statement[2] });
    }
  }
  if (imported.length !== 1) throw new Error(`installed Devin layout changed: flattener import binding for '${localName}' matches ${imported.length} specs`);
  const target = path.resolve(path.dirname(bundle.file), imported[0].specifier);
  let chunk;
  try { chunk = fs.readFileSync(target, 'utf8'); }
  catch (error) { throw new Error(`installed Devin layout changed: ${target} unreadable (${error.code || error.message})`); }
  const exported = [];
  for (const block of chunk.matchAll(/export\{([^}]*)\}/g)) {
    for (const spec of block[1].split(',')) {
      const parts = spec.trim().match(/^([\w$]+)(?:\s+as\s+([\w$]+))?$/);
      if (!parts) continue;
      if ((parts[2] || parts[1]) === imported[0].exported) exported.push(parts[1]);
    }
  }
  if (exported.length !== 1) throw new Error(`installed Devin layout changed: flattener export '${imported[0].exported}' matches ${exported.length} internal names`);
  const shape = new RegExp('(?:^|[,;])\\s*(?:var\\s+)?' + esc(exported[0]) + '=(e=>e\\.flatMap\\(e=>`group`in e\\?e\\.options:\\[e\\]\\))', 'g');
  const hits = [...chunk.matchAll(shape)];
  if (hits.length !== 1) throw new Error('installed Devin anchor not found: option flattener');
  return hits[0][1];
}

function loadWebappPicker(root) {
  const bundle = webappBundle(root);
  if (!bundle) throw new Error('installed Devin webapp picker bundle not found');
  const source = bundle.source;
  const pick = required(source.match(/function ([\w$]+)\(e,t=null,n=!1\)\{let r=(\w+)\(e\.options\),i=t\?new Map\(t\.models\.map\(e=>\[e\.modelUid,e\]\)\):void 0;if\(t&&n\)/), 'webapp picker intersection');
  const mapper = required(source.match(/function ([\w$]+)\(e\)\{return\{label:e\.name,modelUid:e\.value,icon:(\w+)\(e,[\s\S]{0,160}?supportsImages:(\w+)\(e\)/), 'option mapper');
  const merge = required(source.match(/function ([\w$]+)\(e,t\)\{return t\?\{\.\.\.t,label:e\.label,icon:e\.icon,displayOption:e\.displayOption/), 'catalog merge');
  const optionMerge = required(source.match(new RegExp(`function ([\\w$]+)\\(e,t\\)\\{return\\{\\.\\.\\.${esc(merge[1])}\\(${esc(mapper[1])}\\(e\\),t\\),label:t\\.label,icon:void 0,displayOption:t\\.displayOption\\}\\}`)), 'catalog option merge');
  const misses = required(source.match(/catalogMisses:([\w$]+)\}\}var \1/), 'miss bucket');
  const flattener = resolveImportedFlattener(bundle, pick[2]);
  const code = `var ${pick[2]}=${flattener};var ${misses[1]}=[];`
    + `${functionSource(source, mapper[1])};${functionSource(source, merge[1])};${functionSource(source, optionMerge[1])};${functionSource(source, pick[1])};${pick[1]}`;
  return vm.runInNewContext(code, { [mapper[2]]: () => null, [mapper[3]]: () => undefined });
}

// The catalog mapper in modelCatalogSource-*.js: a full ES module whose only
// external inputs are protobuf-es enum objects and rolldown helpers. The whole
// file is evaluated with the enum values it imports supplied by name — the
// init block at the bottom builds the real partner/provider maps itself.
function loadModelCatalogMapper(root) {
  const bundle = webappBundle(root, 'mapModelCatalog:()=>');
  if (!bundle) throw new Error('installed Devin model-catalog mapper bundle not found');
  const source = bundle.source;
  const dir = path.dirname(bundle.file);
  // The bundle is a single minified line: strip ESM syntax by pattern.
  const body = source.replace(/import\{[^}]*\}from"[^"]*";/g, '').replace(/export\{[^}]*\};?\s*$/, '');
  // Every minified letter was re-shuffled in 3.12.17, so import bindings are
  // resolved against each imported module's own export record instead of a
  // hard-coded context. rolldown-runtime keeps positional stubs; pb modules
  // get their real enum tables — anything else is a callable opaque stub.
  const context = { console };
  const bindingName = spec => (spec.match(/^(\S+)\s+as\s+(\S+)$/) || [, spec, spec]);
  const opaque = () => new Proxy(function () {}, { get: (_, key) => (typeof key === 'symbol' ? undefined : 0) });
  for (const imp of source.matchAll(/import\{([^}]*)\}from"([^"]+)";/g)) {
    const bindings = imp[1].split(',').map(spec => spec.trim()).filter(Boolean);
    if (/rolldown-runtime/.test(imp[2])) {
      bindings.forEach((spec, index) => { context[bindingName(spec)[2]] = index === 0 ? (fn => fn) : (value => value); });
      continue;
    }
    const pb = fs.readFileSync(path.join(dir, imp[2]), 'utf8');
    const exportBlocks = [...pb.matchAll(/export\{([^}]*)\};?/g)];
    const exported = {};
    if (exportBlocks.length) {
      for (const part of exportBlocks[exportBlocks.length - 1][1].split(',')) {
        const m = part.trim().match(/^(\S+)\s+as\s+(\S+)$/);
        if (m) exported[m[2]] = m[1];
      }
    }
    const tables = {};
    for (const m of pb.matchAll(/([\w$]+)=function\(e\)\{return\s*((?:e\[e\.[\w$]+=\d+\]=`[^`]*`,?)+)/g)) {
      const table = {};
      for (const p of m[2].matchAll(/e\[e\.([\w$]+)=(\d+)\]/g)) table[p[1]] = Number(p[2]);
      if (Object.keys(table).length) tables[m[1]] = table;
    }
    for (const spec of bindings) {
      const m = bindingName(spec);
      const internal = exported[m[1]];
      context[m[2]] = (internal && tables[internal]) || opaque();
    }
  }
  // The enum maps sit behind a lazy initializer (rolldown pattern); the export
  // record is lazy too: `mapModelCatalog: () => C` — one call unwraps each.
  // The assigned enum-table variable is a minified artifact and must be
  // captured by shape: 3.16.11 replaces `T` with `E` and reuses `T` for
  // `mapModelCatalogBilling`.
  const init = required(body.match(/function ([\w$]+)\(\)\{return\(\1=[\w$]+\(\(\(\)=>\{[\w$]+\(\),[\w$]+=\{/), 'mapper enum initializer');
  const record = required(body.match(/var (\w+)=\w+\(\{mapModelCatalog:\(\)=>/), 'mapper export record');
  return vm.runInNewContext(`${body};${init[1]}();${record[1]}`, context).mapModelCatalog();
}

// The family pipeline lives in one app-initial bundle. Minified names change
// with every Devin build, so each role is resolved by body shape and reported
// under the historical key the tests already use. 3.11.238 renamed the whole
// set (grouping Nt -> Rt, rows Kt -> Zt) and left `function Nt(e){let t=new
// Map` in an unrelated bundle — anchoring on a name picked the wrong file.
const FAMILY_SHAPES = {
  // grouping: models -> { families, ungrouped }
  Nt: /function (\w+)\(e\)\{let t=new Map,n=\[\];for\(let r of e\)\{let e=r\.familyUid;/,
  // dimension dedupe: models -> [{ name, values }] sorted by order
  Pt: /function (\w+)\(e\)\{let t=new Map;for\(let n of e\)if\(n\.familyMetadata\)for\(let\[e,r\]of Object\.entries\(n\.familyMetadata\)\)\{/,
  // toggle: exactly two values, both unnamed
  Ft: /function (\w+)\(e\)\{return e\.length===2&&e\.every\(e=>e\.name===``\)\}/,
  // rows builder: takes the grouped input and reads fullFamilies/families/ordered
  Kt: /function (\w+)\(e,t,n,r,i\)\{let\{fullFamilies:a,families:o,ordered:s\}=e/
};

const familyPipelines = new Map();
function loadFamilyPipeline(root) {
  const dir = webappDirOf(root);
  if (familyPipelines.has(dir)) return familyPipelines.get(dir);
  let names;
  try { names = fs.readdirSync(dir); }
  catch (error) {
    if (error?.code === 'ENOENT') throw new Error('installed Devin family pipeline bundle not found');
    throw new Error(`installed Devin layout changed: ${dir} unreadable (${error.code || error.message})`);
  }
  const hits = [];
  for (const name of names) {
    if (!name.endsWith('.js')) continue;
    const source = fs.readFileSync(path.join(dir, name), 'utf8');
    const grouping = source.match(FAMILY_SHAPES.Nt);
    if (grouping) hits.push({ name, source, grouping });
  }
  if (!hits.length) throw new Error(`installed Devin layout changed: no bundle in ${dir} carries the family grouping shape`);
  if (hits.length > 1) throw new Error(`installed Devin layout changed: the family grouping shape matches ${hits.length} bundles (${hits.map(hit => hit.name).join(', ')})`);
  const { source, grouping } = hits[0];
  const resolved = { Nt: grouping[1] };
  for (const key of ['Pt', 'Ft', 'Kt']) resolved[key] = required(source.match(FAMILY_SHAPES[key]), `family pipeline shape ${key}`)[1];
  // Two-argument wrapper: families of `t ?? e` as fullFamilies, `e` as ordered.
  resolved.Gt = required(source.match(new RegExp(`function (\\w+)\\(e,t\\)\\{let\\{families:\\w+\\}=${grouping[1]}\\(t\\?\\?e\\)`)), 'grouped picker input')[1];
  // Dimension selection with prefix fallback: reads the current model's orders
  // through the collector, then walks back over the earlier dimensions.
  resolved.Ut = required(source.match(/function ([\w$]+)\(e,t,n,r\)\{let [\w$]+=[\w$]+\(t,e\.dimensions\),[\w$]+=e\.dimensions\[n\]/), 'dimension selection')[1];
  const start = source.indexOf(grouping[0]);
  const rowsStart = source.indexOf(`function ${resolved.Kt}(`);
  if (!(start >= 0 && rowsStart > start)) throw new Error('installed Devin family pipeline range');
  const end = rowsStart + functionSource(source, resolved.Kt).length;
  const exported = Object.entries(resolved).map(([key, name]) => `${key}:${name}`).join(',');
  const api = vm.runInNewContext(`${source.slice(start, end)};({${exported}})`);
  familyPipelines.set(dir, api);
  return api;
}

module.exports = { webappAvailable,
  loadWebappPicker, loadModelCatalogMapper, loadFamilyPipeline };
