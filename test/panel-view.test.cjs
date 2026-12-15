'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { renderPanel } = require('../src/panel/view.cjs');

class Element {
  constructor(tag) { this.tag = tag; this.children = []; this.attributes = {}; this.listeners = {}; this.listenerCounts = {}; this.dataset = {};
    this.classList = { add() {} }; this.style = {}; this.value = ''; this.textContent = ''; this.className = '';
    this.checked = false; this.disabled = false; this.open = false; this.scrollTop = 0;
    this.selectionStart = 0; this.selectionEnd = 0; this.ownerDocument = null; }
  append(...children) { for (const child of children) if (child != null) this.children.push(typeof child === 'string' ? { textContent: child } : child); }
  replaceChildren(...children) { this.children = children; }
  setAttribute(key, value) { this.attributes[key] = value; }
  getAttribute(key) { return this.attributes[key]; }
  addEventListener(name, listener) {
    this.listenerCounts[name] = (this.listenerCounts[name] || 0) + 1;
    if (!this.listenerMap) this.listenerMap = {};
    this.listenerMap[name] = [...(this.listenerMap[name] || []), listener];
    this.listeners[name] = event => { for (const fn of this.listenerMap[name] || []) fn(event); };
  }
  removeEventListener(name) { if (this.listenerMap) delete this.listenerMap[name]; delete this.listeners[name]; }
  querySelectorAll() { return []; }
  querySelector() { return null; }
  close() { this.open = false; }
  showModal() { this.open = true; }
  focus() { if (this.ownerDocument) this.ownerDocument.activeElement = this; }
  setSelectionRange(start, end) { this.selectionStart = start; this.selectionEnd = end; }
  reportValidity() { return true; }
}

// The panel writes most copy through createTextNode, so reading an aggregated
// element means walking its children (textContent itself stays empty in the stub).
function textOf(node) {
  if (!node) return '';
  return String(node.textContent || '') + (node.children || []).map(textOf).join('');
}

function collect(node, tag, predicate = () => true) {
  const found = [];
  if (node.tag === tag && predicate(node)) found.push(node);
  for (const child of node.children || []) found.push(...collect(child, tag, predicate));
  return found;
}

function panel(controlTags = {}, script = renderPanel({ nonce: 'safe' }).match(/<script[^>]*>([\s\S]*?)<\/script>/)[1]) {
  const elements = new Map(), posts = [], listeners = [];
  let focused = true;
  const roots = new Set();
  const byId = id => {
    if (!elements.has(id)) { const node = new Element(controlTags[id] || 'div'); node.ownerDocument = document; elements.set(id, node); roots.add(node); }
    return elements.get(id);
  };
  const document = { getElementById: byId, createTextNode: text => ({ textContent: text }),
    activeElement: null, scrollingElement: { scrollTop: 0 }, hasFocus: () => focused,
    querySelectorAll: selector => {
      if (!selector.includes('main')) return [];
      const found = new Set();
      const visit = node => {
        if (['button', 'input', 'select'].includes(node.tag) && !String(node.className || '').split(' ').includes('tab')) found.add(node);
        for (const child of node.children || []) visit(child);
      };
      for (const root of roots) visit(root);
      return [...found];
    } };
  document.createElement = tag => {
    const node = new Element(tag);
    node.ownerDocument = document;
    node.setAttribute = (key, value) => { node.attributes[key] = value; if (key === 'id') elements.set(value, node); };
    return node;
  };
  vm.runInNewContext(script,
    { acquireVsCodeApi: () => ({ getState: () => ({}), setState() {}, postMessage: message => posts.push(message) }), document,
      window: { addEventListener: (name, listener) => { if (name === 'message') listeners.push(listener); } }, setTimeout: () => 0, clearTimeout() {}, URL, URLSearchParams });
  return { byId, posts, listeners, document, receive: data => { for (const listener of listeners) listener(data); },
    activeElement: () => document.activeElement, scrollingElement: () => document.scrollingElement,
    setHasFocus: value => { focused = value; } };
}

const state = () => ({ enabled: true, providers: [{ id: 'cpa', name: 'CPA', baseUrl: 'https://cpa.invalid/v1', apiFormat: 'openai',
  enabled: true, keyConfigured: true, models: [{ id: 'saved', label: 'Saved', enabled: true, efforts: [],
    contextWindow: 200000, maxOutputTokens: 32768 }] }], nativeModels: [], roleLists: { lead: [], sidekick: [] },
  autoContinueStatus: 'unavailable' });

test('the dialog grids collapse on the dialog width, not the viewport', () => {
  const html = renderPanel({ nonce: 'safe' });
  const style = html.slice(html.indexOf('<style'), html.indexOf('</style>'));
  assert.match(style, /dialog \{[^}]*container-type: inline-size/, 'the dialog must be the query container for its own grids');
  assert.match(style, /\.field-grid \{ display: grid; grid-template-columns: 1fr 1fr;/, '.field-grid stays two columns');
  assert.match(style, /@container \(max-width: 470px\) \{ \.field-grid \{ grid-template-columns: 1fr/, 'the collapse key is the dialog width');
  assert.match(style, /dialog\.wide \{ width: min\(600px/, 'the wide shell is the one that fits two columns');
  assert.match(style, /\.fast-mode \{[^}]*border-top: 1px solid var\(--border\)/, 'the fast block separates from the identity grid');
  assert.match(style, /\.fast-mode-head \{ display: flex/, 'the head is a flex row');
  const fastSelectRule = style.match(/\.fast-mode-head select \{[^}]*\}/)[0];
  assert.ok(!fastSelectRule.includes('margin-left: auto') && !fastSelectRule.includes('max-width: 60%'), 'the select fills the remaining width right after the label');
  assert.match(style, /\.fast-mode-head \{[^}]*gap: 8px/, 'the head row keeps an 8px gap');
  assert.match(style, /\.fast-mode > \.hint \{ display: block; margin-top: 8px/, 'the explainer spacing inside the fast block');
  const media = style.slice(style.indexOf('@media (max-width: 700px)'));
  assert.doesNotMatch(media, /field-grid/, 'a viewport media query must not flatten the dialog grids');
  assert.doesNotMatch(media, /fast-mode/, 'the single-column fast block needs no viewport media query');
});

test('all controls share the --control-h height token so rows align', () => {
  const html = renderPanel({ nonce: 'safe' });
  assert.match(html, /--control-h: 28px/);
  assert.match(html, /button \{ min-height: var\(--control-h\)/);
  assert.match(html, /input:not\(\[type="checkbox"\]\), select \{ min-height: var\(--control-h\)/);
  assert.doesNotMatch(html, /min-height: 30px/, 'no control may hard-code a height off the shared token');
  assert.match(html, /\.actions\.nowrap \{ flex-wrap: nowrap; \}/);
  assert.match(html, /#update-proxy \{ width: 200px/);
  assert.match(html, /ul, ol \{ padding-left: 20px; \}/, 'the ua list indentation is reset');
  assert.doesNotMatch(html, /h1, h2, h3, p \{ margin: 0 \}/, 'the heading reset must include lists too');
});

test('the tab strip puts models first and Fusion second', () => {
  const html = renderPanel({ nonce: 'safe' });
  assert.deepEqual([...html.matchAll(/data-tab="([a-z]+)"/g)].map(match => match[1]),
    ['models', 'fusion', 'usage', 'goal', 'fastcontext', 'settings']);
  const first = html.indexOf('id="view-models"'), second = html.indexOf('id="view-fusion"');
  assert.ok(first > 0 && second > first, 'the Fusion section follows the model section');
  assert.doesNotMatch(html, /id="view-presets"/, 'the preset tab is gone');
  assert.doesNotMatch(html, /id="fusion"/, 'the preset list container is gone');
  assert.doesNotMatch(html, /新建预设|我的预设/, 'no preset authoring copy survives');
  const sectionTag = id => html.match(new RegExp('<section[^>]*id="' + id + '"[^>]*>'))[0];
  assert.ok(!sectionTag('view-models').includes('hidden'), 'the first tab renders visible');
  assert.ok(sectionTag('view-fusion').includes('hidden'), 'the Fusion tab starts hidden');
});

test('internal family rows split picker visibility by evidence', async () => {
  const { byId, receive } = panel();
  const row = (id, extra) => ({ id, label: id, vendor: 'OpenAI', variants: 1, efforts: [], toggles: [],
    hidden: false, members: [{ uid: id + '-1', label: id, disabled: false, eligible: false, hidden: false }], ...extra });
  receive({ data: { type: 'state', state: { ...state(), nativeFamilies: [
    row('fam-visible', { internal: true, pickerVisible: true }),
    row('fam-hidden', { internal: true, pickerVisible: false }),
    row('fam-legacy', { internal: true }),
    row('fam-normal', { internal: false }),
  ] } } });
  collect(byId('native-models'), 'button', node => node.className.split(' ').includes('pill') && textOf(node).startsWith('全部'))[0].listeners.click();
  const rows = collect(byId('native-list'), 'div', node => node.className === 'row');
  const byTitle = title => rows.find(row => textOf(row).includes(title));
  const visible = textOf(byTitle('fam-visible'));
  assert.ok(visible.includes('picker 可见'), 'a kind-3/8 family row says picker visible');
  assert.ok(!visible.includes('picker 不显示'), 'and never the hidden copy');
  for (const title of ['fam-hidden', 'fam-legacy']) {
    const copy = textOf(byTitle(title));
    assert.ok(copy.includes('picker 不显示'), title + ' falls back to the hidden copy');
    assert.ok(!copy.includes('picker 可见'), title + ' never claims visibility');
  }
  const normal = textOf(byTitle('fam-normal'));
  assert.ok(!normal.includes('picker 可见') && !normal.includes('picker 不显示'), 'non-internal rows carry neither copy');
});

test('the Fusion tab hosts the role grids that drive the official Fusion card', () => {
  const { byId, receive } = panel();
  receive({ data: { type: 'state', state: { ...state(), roleLists: {
    lead: [{ ref: { providerId: 'cpa', model: 'saved' }, label: 'CPA · Saved', native: false, available: true, selected: true, variantCount: 2 },
      { ref: { nativeUid: 'claude-haiku-5-5-high' }, label: 'Claude Haiku 5.5', native: true, available: true,
        selected: false, defaultSelected: false, explicitIncluded: false, memberUids: ['claude-haiku-5-5-high'] }],
    sidekick: [] } } } });
  assert.equal(byId('role-count').textContent, 'Lead 1 · Sidekick 0');
  const list = byId('lead-role-list');
  const titles = child => collect(child, 'span', node => node.className === 'row-title').map(node => node.textContent);
  const rows = list.children.filter(node => node.className === 'row');
  assert.deepEqual(titles(rows[0]), ['CPA · Saved'], 'the selected row stays in the main list');
  assert.match(textOf(rows[0]), /BYOK · 2 档/, 'a BYOK row shows its source and effort tier count');
  const fold = list.children.find(node => node.tag === 'details');
  assert.ok(fold, 'deselected official models move under the fold');
  assert.deepEqual(titles(fold), ['Claude Haiku 5.5'], 'the fold carries the rest of the official models');
  assert.match(fold.children[0].textContent, /更多官方模型（1）/);
  assert.doesNotMatch(renderPanel({ nonce: 'safe' }), /id="role-group"/,
    'the role picker no longer lives in settings');
});

test('a BYOK lead row shows the Fast Mode mark only when the pairing is real', () => {
  const { byId, receive } = panel();
  receive({ data: { type: 'state', state: { ...state(), roleLists: {
    lead: [
      { ref: { providerId: 'cpa', model: 'grok' }, label: 'CPA · Grok', native: false, available: true, selected: true, variantCount: 3, fastVariants: true },
      { ref: { providerId: 'cpa', model: 'plain' }, label: 'CPA · Plain', native: false, available: true, selected: true, variantCount: 2 }],
    sidekick: [] } } } });
  const rows = byId('lead-role-list').children.filter(node => node.className === 'row');
  const subtitles = row => collect(row, 'span', node => node.className === 'row-sub').map(node => node.textContent);
  assert.deepEqual(subtitles(rows[0]), ['BYOK · 3 档 · Fast Mode'], 'a tier-exact pairing appends the Fast Mode mark');
  assert.deepEqual(subtitles(rows[1]), ['BYOK · 2 档'], 'an unpaired row carries no Fast Mode mark');
});

test('the Fusion sidekick column lists a fast variant as a switchable row', () => {
  const { byId, receive } = panel();
  receive({ data: { type: 'state', state: { ...state(), roleLists: {
    lead: [],
    sidekick: [
      { ref: { providerId: 'cpa', model: 'grok' }, label: 'CPA · Grok', native: false, available: true, selected: true, variantCount: 2 },
      { ref: { providerId: 'cpa', model: 'grok-fast' }, label: 'CPA · Grok Fast', native: false, available: true, selected: false, variantCount: 2 }] } } } });
  const rows = byId('sidekick-role-list').children.filter(node => node.className === 'row');
  const titles = rows.map(row => collect(row, 'span', node => node.className === 'row-title')[0]?.textContent);
  assert.deepEqual(titles, ['CPA · Grok', 'CPA · Grok Fast'], 'the variant rows the sidekick column under its own label');
  const variantRow = rows[1];
  const toggle = collect(variantRow, 'input', node => node.attributes.type === 'checkbox')[0];
  assert.ok(toggle, 'the variant row offers the same enable switch as any sidekick');
  assert.equal(toggle.checked, false, 'an unselected variant starts off');
});

test('a dead role row offers removal only once the native catalog is ready', () => {
  const { byId, receive } = panel();
  const deadNative = { ref: { nativeUid: 'gone-uid' }, label: 'Gone', native: true,
    available: false, selected: false, defaultSelected: false, disabled: true, reason: '当前未在可用列表中' };
  receive({ data: { type: 'state', state: { ...state(), roleLists: { lead: [deadNative], sidekick: [] } } } });
  let rows = collect(byId('lead-role-list'), 'div', node => node.className === 'row');
  assert.equal(collect(rows[0], 'button', node => node.textContent === '移除').length, 0,
    'an unconfirmed dead row cannot be dropped while the catalog is unsynced');
  assert.match(textOf(rows[0]), /官方目录未同步，暂无法确认/);
  receive({ data: { type: 'state', state: { ...state(), nativeCatalogStatus: 'ready',
    roleLists: { lead: [deadNative], sidekick: [] } } } });
  rows = collect(byId('lead-role-list'), 'div', node => node.className === 'row');
  const remove = collect(rows[0], 'button', node => node.textContent === '移除')[0];
  assert.ok(remove, 'a confirmed dead row offers removal');
  assert.match(textOf(rows[0]), /当前未在可用列表中/);
  remove.listeners.click();
});

test('the add-model dialog renders the 131072-token output default and keeps saved values', () => {
  const { byId, posts, receive } = panel();
  receive({ data: { type: 'state', state: state() } });
  const add = collect(byId('models'), 'button', node => node.textContent === '手动添加')[0];
  assert.ok(add, 'the manual add button is rendered');
  add.listeners.click();
  const dialog = byId('editor-dialog');
  const numbers = collect(dialog, 'input', node => node.attributes.type === 'number');
  assert.deepEqual(numbers.map(node => node.value), ['272000', '131072']);
  assert.equal(posts.filter(message => message.type === 'addModel').length, 0);
});

test('the edit-model dialog renders the saved output limit unchanged', () => {
  const { byId, receive } = panel();
  receive({ data: { type: 'state', state: state() } });
  const edit = collect(byId('models'), 'button', node => String(node.attributes['aria-label'] || '').startsWith('编辑模型'))[0];
  assert.ok(edit, 'the edit button is rendered');
  edit.listeners.click();
  const numbers = collect(byId('editor-dialog'), 'input', node => node.attributes.type === 'number');
  assert.deepEqual(numbers.map(node => node.value), ['200000', '32768']);
});

test('the effort hint lists the Max preset and notes provider-dependent support', () => {
  const { byId, receive } = panel();
  receive({ data: { type: 'state', state: state() } });
  const edit = collect(byId('models'), 'button', node => String(node.attributes['aria-label'] || '').startsWith('编辑模型'))[0];
  assert.ok(edit, 'the edit button is rendered');
  edit.listeners.click();
  const hints = collect(byId('editor-dialog'), 'span', node => node.className === 'hint').map(node => node.textContent);
  const effortHint = hints.find(text => text.includes('XHigh'));
  assert.ok(effortHint, 'the effort hint is rendered');
  assert.ok(effortHint.includes('Max'), 'the automatic preset hint mentions Max');
  assert.ok(/供应商/.test(effortHint), 'the hint notes that the supported tiers depend on the provider');
});

test('only the effort controls the selected mode reads are shown', () => {
  const { byId, receive } = panel();
  receive({ data: { type: 'state', state: state() } });
  const edit = collect(byId('models'), 'button', node => String(node.attributes['aria-label'] || '').startsWith('编辑模型'))[0];
  assert.ok(edit, 'the edit button is rendered');
  edit.listeners.click();
  const dialog = byId('editor-dialog');
  const field = title => collect(dialog, 'label', node => node.className === 'field' && textOf(node).startsWith(title))[0];
  const mode = collect(dialog, 'select', node => node.attributes['aria-label'] === '思考档位')[0];
  const effortField = field('思考档位');
  const listField = field('档位列表');
  const supportField = field('推理档位支持');
  assert.ok(mode && effortField && listField && supportField, 'all three controls exist');
  const shownHint = () => collect(effortField, 'span', node => node.className === 'hint')
    .filter(node => node.hidden !== true).map(textOf).join('');

  assert.equal(mode.value, 'auto');
  assert.equal(listField.hidden, true, 'auto hides the manual list it would ignore');
  assert.equal(supportField.hidden, false, 'auto exposes the /models override it reads');
  assert.match(shownHint(), /XHigh/, 'auto shows the inference note');

  mode.value = 'manual';
  mode.listeners.change({});
  assert.equal(listField.hidden, false, 'manual exposes the list');
  assert.equal(supportField.hidden, true, 'a manual list wins over the capability override');
  assert.match(shownHint(), /原样发送/, 'manual explains that the list is sent verbatim');

  mode.value = 'none';
  mode.listeners.change({});
  assert.equal(listField.hidden, true, 'none drops both refinements');
  assert.equal(supportField.hidden, true, 'none drops both refinements');
  assert.match(shownHint(), /默认档/, 'none explains that only the provider default remains');
});

test('a model switch saves right away without a separate apply step', () => {
  const { byId, posts, receive } = panel();
  receive({ data: { type: 'state', state: state() } });
  const toggle = collect(byId('models'), 'input', node => node.attributes['aria-label'] === '启用模型 Saved')[0];
  assert.ok(toggle, 'the model switch is rendered');
  toggle.listeners.change({ target: { checked: false } });
  const update = posts.find(message => message.type === 'updateModels');
  assert.deepEqual(JSON.parse(JSON.stringify(update.payload)), { providerId: 'cpa', changes: [{ id: 'saved', enabled: false }] });
});

test('a catalog notice names the entries that still need a new conversation', async () => {
  const { byId, posts, receive } = panel();
  receive({ data: { type: 'state', state: { ...state(), catalogDrift: { emitted: 12, observed: 9, missing: 3, needsNewSession: true } } } });
  const toggle = collect(byId('models'), 'input', node => node.attributes['aria-label'] === '启用模型 Saved')[0];
  toggle.listeners.change({ target: { checked: false } });
  const post = posts.find(message => message.type === 'updateModels');
  receive({ data: { type: 'result', id: post.id, ok: true } });
  await Promise.resolve();
  assert.equal(textOf(byId('status')), '已保存，另有 3 个模型/组合需新对话才能看到。',
    'the notice must not promise an instant update for entries the session never saw');
});

test('deleting a model lives in its edit dialog', () => {
  const { byId, receive } = panel();
  receive({ data: { type: 'state', state: state() } });
  assert.equal(collect(byId('models'), 'button', node => node.textContent === '删除').length, 0, 'rows carry no delete button');
  collect(byId('models'), 'button', node => String(node.attributes['aria-label'] || '').startsWith('编辑模型'))[0].listeners.click();
  assert.equal(collect(byId('editor-dialog'), 'button', node => node.textContent === '删除').length, 1);
});

test('the model dialog pairs identity and token limits on two columns', () => {
  const { byId, receive } = panel();
  receive({ data: { type: 'state', state: state() } });
  collect(byId('models'), 'button', node => String(node.attributes['aria-label'] || '').startsWith('编辑模型'))[0].listeners.click();
  const dialog = byId('editor-dialog');
  assert.equal(dialog.className, 'wide', 'the model dialog shares the wide shell that keeps the grids on two columns');
  const grids = collect(dialog, 'div', node => node.className === 'field-grid');
  assert.equal(grids.length, 2, 'identity and token limits are the only gridded rows');
  const titles = row => collect(row, 'label', node => node.className === 'field')
    .map(node => textOf(collect(node, 'span', child => child.className === 'field-title')[0]));
  assert.deepEqual(titles(grids[0]), ['模型 ID', '显示名称'], 'id and label share the first row');
  assert.deepEqual(titles(grids[1]), ['上下文（tokens）', '最大输出（tokens）'], 'both token limits share a row inside the fold');
});

test('the settings tab exposes the CLI cache refresh and reports the last run', () => {
  const { byId, posts, receive } = panel();
  receive({ data: { type: 'state', state: { ...state(), cliCache: { at: '2026-10-14T12:00:00.000Z', checked: 2,
    refreshed: ['model_configs_v5.abcd1234.bin'], skipped: [{ name: 'team_settings.abcd1234.bin', reason: 'no-improvement' }], errors: [] } } } });
  assert.match(textOf(byId('cache-report')), /已重写 model_configs_v5/);
  assert.match(textOf(byId('cache-report')), /team_settings 无需重写/);
  assert.match(textOf(byId('cache-hint')), /最近检查 \d{2}:\d{2}/);
  byId('refresh-cache').listeners.click();
  assert.ok(posts.some(message => message.type === 'refreshCliCaches'), 'the button asks the host to refresh');
});

test('the cache report surfaces injected counts per rewritten file and tolerates reports without details', () => {
  const { byId, receive } = panel();
  receive({ data: { type: 'state', state: { ...state(), cliCache: { at: '2026-10-14T12:00:00.000Z', checked: 2,
    refreshed: ['team_settings.abcd1234.bin'], skipped: [], errors: [],
    details: [{ name: 'team_settings.abcd1234.bin', missing: 3, stale: 0, injected: 3 }] } } } });
  assert.match(textOf(byId('cache-report')), /team_settings 注入 3 条/);
  receive({ data: { type: 'state', state: { ...state(), cliCache: { at: '2026-10-14T12:00:00.000Z', checked: 1,
    refreshed: ['model_configs_v5.abcd1234.bin'], skipped: [], errors: [] } } } });
  assert.match(textOf(byId('cache-report')), /已重写 model_configs_v5/, 'a pre-details report still renders the rewritten line');
  assert.doesNotMatch(textOf(byId('cache-report')), /注入/, 'no injected line without details');
});

test('the cache report explains combinations excluded by the team allowlist', () => {
  const { byId, receive } = panel();
  receive({ data: { type: 'state', state: { ...state(), cliCache: { at: '2026-10-14T12:00:00.000Z', checked: 1,
    refreshed: [], skipped: [{ name: 'team_settings.abcd1234.bin', reason: 'allowlist-excluded' }], errors: [] } } } });
  assert.match(textOf(byId('cache-report')), /team_settings 无需重写（部分组合不在当前团队许可内）/);
});


test('the cache report splits own counts by identity only when two coexist', () => {
  const { byId, receive } = panel();
  const gens = (items) => ({ dirState: 'ok', supported: items.length, legacy: [], unsupported: [],
    generations: items, current: { generation: 6, name: items[items.length - 1].name, fetchedAt: items[items.length - 1].fetchedAt },
    dynamic: false });
  const base = { at: '2026-10-16T12:00:00.000Z', checked: 2, refreshed: [], skipped: [], errors: [] };
  receive({ data: { type: 'state', state: { ...state(), cliCache: { ...base, coverage: gens([
    { generation: 6, name: 'model_configs_v6.22718a016192f32f.bin', fetchedAt: 1, own: true, ownCount: 153 },
    { generation: 6, name: 'model_configs_v6.c87a25aaaaaaaaaa.bin', fetchedAt: 2, own: false, ownCount: 0 }]) } } } });
  assert.match(textOf(byId('cache-report')), /身份 22718a 自有 153 \/ 身份 c87a25 自有 0/);
  receive({ data: { type: 'state', state: { ...state(), cliCache: { ...base, coverage: gens([
    { generation: 6, name: 'model_configs_v6.22718a016192f32f.bin', fetchedAt: 1, own: true, ownCount: 153 }]) } } } });
  assert.doesNotMatch(textOf(byId('cache-report')), /身份/, 'a single identity stays quiet');
});

test('a contract drift result renders a warning while ok stays silent', () => {
  const { byId, receive } = panel();
  const cliCache = { at: '2026-10-16T12:00:00.000Z', checked: 1, refreshed: [], skipped: [], errors: [] };
  receive({ data: { type: 'state', state: { ...state(), cliCache,
    nativeContract: { status: 'drift', appVersion: '3.11.216', missing: { cli: ['GetCliModelConfigs'] } } } } });
  assert.match(textOf(byId('cache-report')), /原生契约可能已变化：CLI 缺少 GetCliModelConfigs（Devin 3\.11\.216）/);
  receive({ data: { type: 'state', state: { ...state(), cliCache,
    nativeContract: { status: 'ok', appVersion: '3.11.216' } } } });
  assert.doesNotMatch(textOf(byId('cache-report')), /原生契约/);
});

test('an injection failure in the cache report reads as untouched, not as up to date', () => {
  const { byId, receive } = panel();
  receive({ data: { type: 'state', state: { ...state(), cliCache: { at: '2026-10-16T12:00:00.000Z', checked: 2, refreshed: [],
    skipped: [{ name: 'user_status.abcd1234.bin', reason: 'shape-unrecognized' },
      { name: 'team_settings.abcd1234.bin', reason: 'no-improvement' }], errors: [] } } } });
  const report = textOf(byId('cache-report'));
  assert.match(report, /user_status 未改动（载荷形状未识别）/);
  assert.doesNotMatch(report, /user_status 无需重写/, 'a failed injection must not claim the file is current');
  assert.match(report, /team_settings 无需重写/);
});

test('the settings tab summarizes backend and catalog status', () => {
  const { byId, receive } = panel();
  receive({ data: { type: 'state', state: { ...state(), backendStatus: 'running', nativeCatalogStatus: 'ready' } } });
  assert.match(textOf(byId('settings-status')), /后台服务 运行中 · 官方目录 已同步/);
  receive({ data: { type: 'state', state: { ...state(), backendStatus: 'port_in_use', nativeCatalogStatus: 'empty' } } });
  assert.match(textOf(byId('settings-status')), /后台服务 异常（port_in_use） · 官方目录 未同步/);
});

test('the settings tab only offers reload when the acp item carries the reload action', () => {
  const { byId, receive } = panel();
  const health = (stateValue, hint, action) => ({ ok: stateValue !== 'bad', items: [
    { id: 'acp', label: '会话模型', state: stateValue, hint, ...(action ? { action } : {}) }] });
  const reloads = () => collect(byId('settings-status'), 'button', node => textOf(node) === '重载窗口');
  receive({ data: { type: 'state', state: { ...state(), health: health('unknown', 'unattached-acp-copy') } } });
  assert.match(textOf(byId('settings-status')), /unattached-acp-copy/);
  assert.equal(reloads().length, 0, 'an unattached observer explains itself without asking for a reload');
  receive({ data: { type: 'state', state: { ...state(), health: health('unknown', 'pending-acp-copy', 'reload') } } });
  assert.match(textOf(byId('settings-status')), /pending-acp-copy/);
  assert.equal(reloads().length, 1, 'a live but unverified session surface offers the contextual reload');
  assert.notEqual(textOf(reloads()[0]), 'panel.reload', 'the button uses localized copy rather than the raw key');
  receive({ data: { type: 'state', state: { ...state(), health: health('ok', 'pending-acp-copy', 'reload') } } });
  assert.doesNotMatch(textOf(byId('settings-status')), /pending-acp-copy/);
  assert.equal(reloads().length, 0, 'a verified acp session renders neither hint nor reload button');
});

test('the models tab surfaces a non-ok acp health hint', () => {
  const { byId, receive } = panel();
  receive({ data: { type: 'state', state: { ...state(), health: { ok: true, items: [
    { id: 'acp', label: '会话模型', state: 'unknown', hint: 'pending-acp-copy' }] } } } });
  assert.match(textOf(byId('models')), /pending-acp-copy/);
});

test('a state render mid-request keeps the busy lock but must not stick it', async () => {
  const { byId, posts, receive } = panel({ 'refresh-cache': 'button', 'reload-window': 'button', 'restart-devin': 'button',
    'plugin-enabled': 'input', 'add-provider': 'button' });
  receive({ data: { type: 'state', state: state() } });
  byId('refresh-cache').listeners.click();
  const request = posts.at(-1);
  assert.equal(request.type, 'refreshCliCaches');
  assert.equal(byId('refresh-cache').disabled, true, 'busy locks the clicked control');
  assert.equal(byId('reload-window').disabled, true, 'busy locks static controls');
  receive({ data: { type: 'state', state: { ...state(), cliCache: { at: 'x', checked: 1, refreshed: [], skipped: [], errors: [] } } } },
    'the host posts state before the result, so render lands while busy');
  receive({ data: { type: 'result', id: request.id, ok: true } });
  await Promise.resolve();
  assert.equal(byId('refresh-cache').disabled, false, 'unlock restores the original false, not a recorded true');
  assert.equal(byId('reload-window').disabled, false);
});

test('a state push keeps the focused search box, its caret and the scroll positions', () => {
  const ui = panel();
  ui.receive({ data: { type: 'state', state: state() } });
  const current = (container, tag, match) => collect(ui.byId(container), tag, match)[0];
  const search = current('models', 'input', node => node.getAttribute('aria-label') === '搜索导入的模型');
  const listNow = () => current('models', 'div', node => node.getAttribute('id') === 'model-list');
  search.focus(); search.value = 'dee'; search.setSelectionRange(2, 2);
  listNow().scrollTop = 120;
  ui.scrollingElement().scrollTop = 300;
  ui.receive({ data: { type: 'state', state: state() } });
  const next = current('models', 'input', node => node.getAttribute('aria-label') === '搜索导入的模型');
  assert.notStrictEqual(next, search, 'the state push really did rebuild the search box');
  assert.strictEqual(ui.activeElement(), next, 'focus follows the rebuilt node');
  assert.equal(next.selectionStart, 2, 'the caret survives the rebuild');
  assert.equal(listNow().scrollTop, 120, 'the list keeps its scroll offset');
  assert.equal(ui.scrollingElement().scrollTop, 300, 'the page keeps its scroll offset');
});

test('a state push never pulls focus back into a hidden panel', () => {
  const ui = panel();
  ui.receive({ data: { type: 'state', state: state() } });
  const search = collect(ui.byId('models'), 'input', node => node.getAttribute('aria-label') === '搜索导入的模型')[0];
  search.focus();
  ui.setHasFocus(false);
  ui.receive({ data: { type: 'state', state: state() } });
  const next = collect(ui.byId('models'), 'input', node => node.getAttribute('aria-label') === '搜索导入的模型')[0];
  assert.notStrictEqual(ui.activeElement(), next, 'a hidden webview must not steal focus back from the editor');
});

test('the Fusion tab reports the mirrored count and the last combination used', () => {
  const { byId, receive } = panel();
  receive({ data: { type: 'state', state: { ...state(), fusionCount: 236,
    lastFusion: { uid: 'fusion-a-sidekick-b', label: 'Fusion (CPA · Saved + SWE-2 Max)', source: 'mirrored' } } } });
  assert.equal(byId('fusion-summary').textContent,
    '已镜像 236 条组合；最近一次使用：Fusion (CPA · Saved + SWE-2 Max)（插件镜像）');

  receive({ data: { type: 'state', state: { ...state(), fusionCount: 12, lastFusion: null } } });
  assert.equal(byId('fusion-summary').textContent, '已镜像 12 条组合；还没有在 Fusion 卡片里选过组合');
});

test('a cache report without rewrites says so instead of staying blank', () => {
  const { byId, receive } = panel();
  receive({ data: { type: 'state', state: state() } });
  assert.match(textOf(byId('cache-report')), /还没有记录/);
  receive({ data: { type: 'state', state: { ...state(), cliCache: { at: '2026-10-14T12:00:00.000Z', checked: 3, refreshed: [], skipped: [], errors: [] } } } });
  assert.match(textOf(byId('cache-report')), /已是最新/);
  receive({ data: { type: 'state', state: { ...state(), cliCache: { at: '2026-10-14T12:00:00.000Z', checked: 0, refreshed: [], skipped: [], errors: [] } } } });
  assert.match(textOf(byId('cache-report')), /没有找到本插件写入的缓存文件/);
});

test('unknown cache generations are reported as unhandled, never as up to date', () => {
  const { byId, receive } = panel();
  receive({ data: { type: 'state', state: { ...state(), cliCache: { at: '2026-10-14T12:00:00.000Z', checked: 1,
    refreshed: [], skipped: [], errors: [], coverage: { dirState: 'ok', supported: 1,
      legacy: [{ name: 'model_configs.bin', generation: 1 }],
      unsupported: [{ name: 'model_configs_v9.0011223344556677.bin', generation: 9 }] } } } } });
  const report = textOf(byId('cache-report'));
  assert.match(report, /未知代际缓存 model_configs_v9/);
  assert.match(report, /未处理/);
  assert.match(report, /历史缓存文件 model_configs\.bin/);
  assert.doesNotMatch(report, /已是最新/, 'an unknown generation must not read as nothing to do');
  assert.doesNotMatch(textOf(byId('cache-report')), /兼容缓存 v/, 'unsupported JSON is not a supported generation');
  assert.doesNotMatch(textOf(byId('cache-report')), /当前使用/, 'disk presence never claims the active reader version');
  // A supported v6 file shows the active generation; multiple supported
  // generations on disk list them all; a future valid envelope is dynamic.
  receive({ data: { type: 'state', state: { ...state(), cliCache: { at: '2026-10-14T12:00:00.000Z', checked: 2,
    refreshed: [], skipped: [], errors: [], coverage: { dirState: 'ok', supported: 2, legacy: [], unsupported: [],
      generations: [
        { generation: 5, name: 'model_configs_v5.aaaaaaaaaaaaaaaa.bin', fetchedAt: 1, own: true },
        { generation: 6, name: 'model_configs_v6.0011223344556677.bin', fetchedAt: 2, own: true }],
      current: { generation: 6, name: 'model_configs_v6.0011223344556677.bin', fetchedAt: 2 }, dynamic: false } } } } });
  assert.match(textOf(byId('cache-report')), /检测到兼容缓存 v6（同时在盘 v5、v6）/);
  receive({ data: { type: 'state', state: { ...state(), cliCache: { at: '2026-10-14T12:00:00.000Z', checked: 1,
    refreshed: [], skipped: [], errors: [], coverage: { dirState: 'ok', supported: 1, legacy: [], unsupported: [],
      generations: [{ generation: 9, name: 'model_configs_v9.0011223344556677.bin', fetchedAt: 1, own: true }],
      current: { generation: 9, name: 'model_configs_v9.0011223344556677.bin', fetchedAt: 1 }, dynamic: true } } } } });
  const v9report = textOf(byId('cache-report'));
  assert.match(v9report, /检测到兼容缓存 v9/);
  assert.match(v9report, /检测到新代际 v9，格式兼容，可动态处理/);
  // The check result and generation segments share one line joined by the
  // same separator the header status row uses.
  receive({ data: { type: 'state', state: { ...state(), cliCache: { at: '2026-10-14T12:00:00.000Z', checked: 1,
    refreshed: [], skipped: [], errors: [], coverage: { dirState: 'ok', supported: 1, legacy: [], unsupported: [],
      generations: [{ generation: 6, name: 'model_configs_v6.0011223344556677.bin', fetchedAt: 1, own: true }],
      current: { generation: 6, name: 'model_configs_v6.0011223344556677.bin', fetchedAt: 1 }, dynamic: false } } } } });
  const merged = textOf(byId('cache-report'));
  const segments = merged.split(' · ');
  assert.equal(segments.length, 2, merged);
  assert.equal(segments[0], '检查了 1 个文件，内容已是最新');
  assert.equal(segments[1], '检测到兼容缓存 v6');
  receive({ data: { type: 'state', state: { ...state(), cliCache: { at: '2026-10-14T12:00:00.000Z', checked: 0,
    refreshed: [], skipped: [], errors: [], coverage: { dirState: 'unreadable', supported: 0, legacy: [], unsupported: [] } } } } });
  assert.match(textOf(byId('cache-report')), /不可读/);
});

test('the auto-continue heading lives inside the same card as its two switches', () => {
  const { byId, receive } = panel();
  receive({ data: { type: 'state', state: state() } });
  const general = byId('settings-general');
  const card = collect(general, 'div', node => node.className.split(' ').includes('list'))
    .find(node => collect(node, 'div', item => item.className === 'list-head' && textOf(item) === '自动继续').length);
  assert.ok(card, 'one .list card carries a 自动继续 .list-head');
  assert.equal(collect(card, 'div', node => node.className === 'setting').length, 2, 'both switches share the card');
});

test('the cache group exposes one toolbar with the refresh button', () => {
  const html = renderPanel({ nonce: 'safe' });
  const toolbar = html.match(/<div class="cache-toolbar">([\s\S]*?)<\/div>/);
  assert.ok(toolbar, 'the cache group carries a single .cache-toolbar');
  assert.match(toolbar[1], /<button id="refresh-cache" type="button">刷新缓存<\/button>/);
  assert.doesNotMatch(toolbar[1], /refresh-desktop-catalog/, 'the desktop catalog refresh left with the publication chain');
  assert.equal(html.match(/id="cache-report"/g).length, 1, 'the aggregated report is a single node');
  assert.doesNotMatch(html, /id="cache-generation"|id="desktop-catalog-report"/,
    'the generation and catalog lines are merged into #cache-report');
});

const FAMILY_FIXTURE = [
  { id: 'glm-5.2', label: 'GLM-5.2', variants: 3, efforts: ['No Thinking', 'High', 'Max'], toggles: ['1M Context'],
    hidden: true,
    members: [
      { uid: 'glm-5-2', label: 'GLM-5.2 High', disabled: false, eligible: true, hidden: false },
      { uid: 'glm-5-2-max', label: 'GLM-5.2 Max', disabled: false, eligible: true, hidden: true },
      { uid: 'glm-5-2-1m', label: 'GLM-5.2 High 1M', disabled: false, eligible: false, hidden: false }] },
  { id: 'swe-1.6', label: 'SWE-1.6', variants: 1, efforts: [], toggles: [], hidden: true,
    members: [{ uid: 'swe-1-6', label: 'SWE-1.6', disabled: false, eligible: false, hidden: true }] },
];

test('official models render as one row per family with a single family switch', async () => {
  const { byId, posts, receive } = panel();
  receive({ data: { type: 'state', state: { ...state(), nativeFamilies: FAMILY_FIXTURE } } });
  const list = byId('native-list');
  assert.equal(byId('native-count').textContent, '0 / 2 个系列');
  // The list opens on the 可用 filter, so the hidden families are reached
  // through the 全部 pill — the header count stays global either way.
  collect(byId('native-models'), 'button', node => node.className.split(' ').includes('pill') && textOf(node).startsWith('全部'))[0].listeners.click();
  receive({ data: { type: 'state', state: { ...state(), nativeFamilies: [...FAMILY_FIXTURE,
    { id: 'fam-int', label: 'Fam Internal', vendor: 'OpenAI', variants: 1, efforts: [], toggles: [],
      hidden: false, internal: true,
      members: [{ uid: 'fam-int-1', label: 'Fam Internal', disabled: false, eligible: false, hidden: false }] }] } } });
  assert.equal(byId('native-count').textContent, '1 / 3 个系列',
    'the internal family joins the total; only hidden families leave the numerator');
  const fold = collect(byId('native-list'), 'details', node => node.className === 'fold')[0];
  assert.match(textOf(fold), /内部条目 · 1（退役与路由用途，Devin 不显示）/);
  assert.match(textOf(fold), /picker 不显示/);
  receive({ data: { type: 'state', state: { ...state(), nativeFamilies: FAMILY_FIXTURE } } });

  const rows = collect(list, 'div', node => node.className === 'row');
  assert.equal(collect(list, 'details', node => node.className === 'fold').length, 0,
    'family rows carry no member fold');
  assert.equal(rows.length, 2, 'one row per family, no member rows');
  assert.match(textOf(rows[0]), /GLM-5\.2/);
  assert.match(textOf(rows[0]), /3 个变体 · Effort No Thinking \/ High \/ Max · 1M Context/);
  assert.doesNotMatch(textOf(rows[0]), /部分隐藏/, 'hiding is all-or-nothing at family level');
  assert.doesNotMatch(textOf(rows[0]), /不能作为 Fusion/, 'eligible members mean no capability note');
  assert.match(textOf(rows[1]), /不可用作 Fusion Lead\/Sidekick/, 'no eligible member adds the note');

  const flush = () => Promise.resolve().then(() => {});
  const familySwitch = collect(rows[0], 'input', node => node.className === 'switch')[0];
  assert.equal(familySwitch.attributes['aria-label'], '在列表中显示 GLM-5.2 的 3 个变体');
  assert.equal(familySwitch.checked, false, 'one hidden member renders the family switch off');
  familySwitch.listeners.change({ target: { checked: true } });
  const showAll = posts.find(message => message.type === 'setNativeModelHidden');
  assert.deepEqual(JSON.parse(JSON.stringify(showAll.payload)),
    { uids: ['glm-5-2', 'glm-5-2-max', 'glm-5-2-1m'], hidden: false }, 'the family switch clears every member');
  receive({ data: { type: 'result', id: showAll.id, ok: true } });
  await flush();

  // A rebuild must keep the switch truthful: hidden families stay off, and
  // still no member fold reappears.
  receive({ data: { type: 'state', state: { ...state(), nativeFamilies: FAMILY_FIXTURE } } });
  const rowsAfter = collect(byId('native-list'), 'div', node => node.className === 'row');
  assert.equal(collect(byId('native-list'), 'details', node => node.className === 'fold').length, 0);
  assert.equal(rowsAfter.length, 2);
  assert.equal(collect(rowsAfter[0], 'input', node => node.className === 'switch')[0].checked, false);
  assert.equal(collect(rowsAfter[1], 'input', node => node.className === 'switch')[0].checked, false,
    'the hidden family renders off after a full rebuild');
});

test('the official-model search matches family labels and member uids', () => {
  const { byId, receive } = panel();
  receive({ data: { type: 'state', state: { ...state(), nativeFamilies: FAMILY_FIXTURE } } });
  collect(byId('native-models'), 'button', node => node.className.split(' ').includes('pill') && textOf(node).startsWith('全部'))[0].listeners.click();
  const search = collect(byId('native-models'), 'input', node => node.attributes.type === 'search')[0];
  search.value = 'glm-5-2-max';
  search.listeners.input({ target: search });
  const rows = collect(byId('native-list'), 'div', node => node.className === 'row');
  assert.equal(rows.length, 1, 'only the matching family row remains');
  assert.match(textOf(rows[0]), /GLM-5\.2/);
});

const FILTER_FIXTURE = [
  { id: 'fam-ok', label: 'Fam OK', vendor: 'OpenAI', variants: 1, efforts: [], toggles: [], hidden: false, disabled: false,
    members: [{ uid: 'fam-ok-1', label: 'Fam OK', disabled: false, eligible: true, hidden: false }] },
  { id: 'fam-dead', label: 'Fam Dead', vendor: 'OpenAI', variants: 2, efforts: [], toggles: [], hidden: false, disabled: true,
    members: [{ uid: 'fam-dead-1', label: 'Fam Dead A', disabled: true, eligible: false, hidden: false },
      { uid: 'fam-dead-2', label: 'Fam Dead B', disabled: true, eligible: false, hidden: false }] },
  { id: 'fam-hid', label: 'Fam Hid', vendor: 'Google', variants: 1, efforts: [], toggles: [], hidden: true, disabled: false,
    members: [{ uid: 'fam-hid-1', label: 'Fam Hid', disabled: false, eligible: false, hidden: true }] },
];

test('the official models list opens on the available filter', () => {
  const { byId, posts, receive } = panel();
  receive({ data: { type: 'state', state: { ...state(), nativeFamilies: FILTER_FIXTURE } } });
  const active = collect(byId('native-models'), 'button', node => node.className === 'pill active');
  assert.equal(active.length, 1, 'exactly one pill is active on first render');
  assert.equal(textOf(active[0]), '可用 1', 'the default filter is 可用');
  const rows = collect(byId('native-list'), 'div', node => node.className === 'row');
  assert.equal(rows.length, 1, 'only the usable family renders by default');
  assert.match(textOf(rows[0]), /Fam OK/);
  assert.ok(!posts.some(message => message.type === 'setNativeModelHidden'), 'the default filter posts nothing');
});

test('the native filter pills narrow the list and never post a request', () => {
  const { byId, posts, receive } = panel();
  receive({ data: { type: 'state', state: { ...state(), nativeFamilies: FILTER_FIXTURE } } });
  const pills = collect(byId('native-models'), 'button', node => node.className.split(' ').includes('pill'));
  assert.deepEqual(pills.map(node => textOf(node)), ['全部 3', '可用 1', '已隐藏 1', '不可用 1', '内部 0']);
  assert.deepEqual(pills.map(node => node.attributes.title), ['所有观测到的官方家族，含内部条目', '账号可用且未被本机隐藏',
    '本机隐藏，可随时恢复', '账号或团队未授权，无法使用', '退役与路由用途，Devin 的模型列表不显示'],
    'each pill explains its own state on hover');
  pills.find(node => textOf(node).startsWith('不可用')).listeners.click();
  const rows = collect(byId('native-list'), 'div', node => node.className === 'row');
  assert.equal(rows.length, 1, 'only the disabled family survives the filter');
  assert.match(textOf(rows[0]), /Fam Dead/);
  assert.match(textOf(rows[0]), /账号不可用/);
  assert.doesNotMatch(textOf(rows[0]), /不可用作 Fusion Lead\/Sidekick/,
    'an unavailable family skips the ineligible note');
  assert.equal(collect(byId('native-models'), 'button', node => node.className === 'pill active').length, 1,
    'exactly one pill stays active');
  assert.ok(!posts.some(message => message.type === 'setNativeModelHidden'), 'filtering never posts');
});

test('the disabled-family bulk button hides every member uid of those families', () => {
  const { byId, posts, receive } = panel();
  receive({ data: { type: 'state', state: { ...state(), nativeFamilies: FILTER_FIXTURE } } });
  const bulkButton = collect(byId('native-models'), 'button', node => textOf(node) === '隐藏不可用系列（1）')[0];
  assert.ok(bulkButton, 'the bulk button counts the disabled families');
  assert.equal(bulkButton.disabled, false);
  bulkButton.listeners.click();
  const post = posts.find(message => message.type === 'setNativeModelHidden');
  assert.deepEqual(JSON.parse(JSON.stringify(post.payload)),
    { uids: ['fam-dead-1', 'fam-dead-2'], hidden: true }, 'every member uid of the disabled family is hidden');
});

test('the enable-all button unhides every member of hidden families', () => {
  const { byId, posts, receive } = panel();
  receive({ data: { type: 'state', state: { ...state(), nativeFamilies: FILTER_FIXTURE } } });
  collect(byId('native-models'), 'button', node => textOf(node) === '全部显示')[0].listeners.click();
  const post = posts.find(message => message.type === 'setNativeModelHidden');
  assert.deepEqual(JSON.parse(JSON.stringify(post.payload)), { uids: ['fam-hid-1'], hidden: false });
  receive({ data: { type: 'state', state: { ...state(), nativeFamilies: FILTER_FIXTURE.slice(0, 2) } } });
  assert.equal(collect(byId('native-models'), 'button', node => textOf(node) === '全部显示')[0].disabled, true,
    'no hidden family means a disabled button');
});

test('bulk hide splits uid lists over 250 into sequential requests', async () => {
  const { byId, posts, receive } = panel();
  const members = Array.from({ length: 300 }, (_, index) =>
    ({ uid: 'big-' + index, label: 'Big ' + index, disabled: true, eligible: false, hidden: false }));
  receive({ data: { type: 'state', state: { ...state(), nativeFamilies: [
    { id: 'big', label: 'Big', vendor: 'OpenAI', variants: 300, efforts: [], toggles: [], hidden: false, disabled: true, members }] } } });
  collect(byId('native-models'), 'button', node => textOf(node) === '隐藏不可用系列（1）')[0].listeners.click();
  const first = posts.find(message => message.type === 'setNativeModelHidden');
  assert.ok(first, 'the first batch posts immediately');
  assert.equal(first.payload.uids.length, 250, 'batches stay under the 256-uid manager limit');
  assert.equal(posts.filter(message => message.type === 'setNativeModelHidden').length, 1,
    'the second batch waits for the first result');
  receive({ data: { type: 'result', id: first.id, ok: true } });
  await Promise.resolve(); await Promise.resolve();
  const sent = posts.filter(message => message.type === 'setNativeModelHidden');
  assert.equal(sent.length, 2, 'the remainder follows as its own request');
  assert.deepEqual(JSON.parse(JSON.stringify(sent[1].payload.uids)), members.slice(250).map(member => member.uid));
});

test('model rows carry tier and context info, and a missing key warns on import', () => {
  const { byId, receive } = panel();
  const next = state();
  next.providers[0].models = [
    { id: 'multi', label: 'Multi', enabled: true, efforts: ['high', 'max'], contextWindow: 1048576, maxOutputTokens: 32768 },
    { id: 'plain', label: 'Plain', enabled: true, efforts: [], contextWindow: 32000, maxOutputTokens: 8192 }];
  receive({ data: { type: 'state', state: next } });
  const rows = collect(byId('model-list'), 'div', node => node.className === 'row');
  const texts = rows.map(textOf);
  assert.ok(texts.some(text => /Multi/.test(text) && /multi · 2 档 · 1M Context/.test(text)),
    'a multi-variant row shows the id, tier count and context window');
  assert.ok(texts.some(text => /plain · 32K Context/.test(text) && !/档/.test(text)),
    'a single-variant row omits the tier count');

  const second = panel();
  const keyless = state();
  keyless.providers[0].keyConfigured = false;
  second.receive({ data: { type: 'state', state: keyless } });
  const importButton = collect(second.byId('models'), 'button', node => node.textContent === '导入模型')[0];
  assert.match(importButton.title || '', /未配置 API 密钥/, 'import warns when no key is configured');
  importButton.listeners.click();
  assert.ok(!second.posts.some(message => message.type === 'refreshModels'),
    'import never reaches the backend without a key');
  assert.match(textOf(second.byId('status')), /未配置 API 密钥/, 'the click explains why import is unavailable');
});

test('bulk toggles act on the search-filtered set and say so', () => {
  const { byId, posts, receive } = panel();
  const next = state();
  next.providers[0].models = [
    { id: 'flash-a', label: 'Flash A', enabled: true, efforts: [], contextWindow: 272000 },
    { id: 'flash-b', label: 'Flash B', enabled: true, efforts: [], contextWindow: 272000 },
    { id: 'pro-c', label: 'Pro C', enabled: true, efforts: [], contextWindow: 272000 }];
  receive({ data: { type: 'state', state: next } });

  const search = collect(byId('models'), 'input', node => node.attributes.type === 'search')[0];
  search.value = 'flash';
  search.listeners.input({ target: search });

  const bulkRow = collect(byId('model-list'), 'div', node => node.className === 'row compact')[0];
  assert.match(textOf(bulkRow), /筛选出 2 个 · 2 \/ 2 已启用/, 'the count is scoped to the filtered set');
  const stopButton = collect(bulkRow, 'button', node => node.textContent === '停用这些')[0];
  assert.ok(stopButton, 'filtered bulk buttons drop the 「全部」 wording');
  stopButton.listeners.click();
  const update = posts.find(message => message.type === 'updateModels');
  assert.deepEqual(JSON.parse(JSON.stringify(update.payload.changes)),
    [{ id: 'flash-a', enabled: false }, { id: 'flash-b', enabled: false }],
    'only filtered models are touched');
});

test('a second state push does not stack listeners: one click still posts one request', async () => {
  const { byId, posts, receive, listeners } = panel();
  const messageRegistrations = listeners.length;
  receive({ data: { type: 'state', state: state() } });
  receive({ data: { type: 'state', state: state() } });
  const toggle = collect(byId('models'), 'input', node => node.attributes['aria-label'] === '启用模型 Saved')[0];
  assert.ok(toggle, 'the rebuilt model switch is in the live subtree');
  toggle.listeners.change({ target: { checked: false } });
  assert.equal(posts.filter(message => message.type === 'updateModels').length, 1,
    'each rebuilt row must carry exactly one handler');
  receive({ data: { type: 'result', id: posts.at(-1).id, ok: true } });
  await Promise.resolve();
  assert.equal(byId('add-provider').listenerCounts.click, 1, 'the add-provider bind ran exactly once');
  assert.equal(byId('refresh-cache').listenerCounts.click, 1, 'the refresh-cache bind ran exactly once');
  byId('refresh-cache').listeners.click();
  assert.equal(posts.filter(message => message.type === 'refreshCliCaches').length, 1,
    'static buttons are bound once, not once per render');
  assert.equal(listeners.length, messageRegistrations, 'state pushes must not register further message listeners');
});

test('the harness detects a duplicated static bind through registration counts', () => {
  const source = renderPanel({ nonce: 'safe' }).match(/<script[^>]*>([\s\S]*?)<\/script>/)[1];
  const duplicated = source.replace('modelsView.bind();', 'modelsView.bind(); modelsView.bind();');
  assert.notEqual(duplicated, source, 'the in-memory patch must hit the real bind site');
  const { byId, listeners } = panel({}, duplicated);
  assert.equal(byId('add-provider').listenerCounts.click, 2,
    'the registration counter must expose a bind that ran twice');
  assert.equal(listeners.length, panel().listeners.length, 'message registrations match the unpatched panel');
});

test('unlock restores an originally-disabled control as still disabled', async () => {
  const { byId, posts, receive } = panel({ 'refresh-cache': 'button' });
  const locked = () => ({ ...state(), enabled: false,
    providers: [{ ...state().providers[0] }] });
  receive({ data: { type: 'state', state: locked() } });
  const deadSwitch = collect(byId('settings-general'), 'input', node => node.className === 'switch')[0];
  assert.equal(deadSwitch.disabled, true, 'an off plugin disables the auto-continue switches');
  byId('refresh-cache').listeners.click();
  const request = posts.at(-1);
  assert.equal(request.type, 'refreshCliCaches');
  receive({ data: { type: 'state', state: locked() } });
  receive({ data: { type: 'result', id: request.id, ok: true } });
  await Promise.resolve();
  const restored = collect(byId('settings-general'), 'input', node => node.className === 'switch')[0];
  assert.equal(restored.disabled, true, 'a node locked while disabled stays disabled, never resurrected');
  assert.equal(byId('refresh-cache').disabled, false);
});

test('provider selection, role/native search and fold state survive a state push', () => {
  const { byId, receive } = panel();
  const two = () => ({ ...state(), providers: [
    { ...state().providers[0] },
    { id: 'cpb', name: 'CPB', baseUrl: 'https://cpb.invalid/v1', apiFormat: 'openai', enabled: true, keyConfigured: true, models: [] }],
    roleLists: { lead: [{ ref: { nativeUid: 'n1' }, label: 'Native One', native: true, available: true, selected: true, memberUids: ['n1'] },
      { ref: { nativeUid: 'n2' }, label: 'Native Two', native: true, available: true, selected: false, defaultSelected: false, explicitIncluded: false, memberUids: ['n2'] }],
      sidekick: [] } });
  receive({ data: { type: 'state', state: two() } });
  collect(byId('providers'), 'button', node => textOf(node).includes('CPB'))[0].listeners.click();
  const fold = collect(byId('lead-role-list'), 'details', node => node.className === 'fold')[0];
  assert.ok(fold, 'an unselected official model lands under the fold');
  fold.open = true;
  fold.listeners.toggle();
  const roleSearchBox = collect(byId('role-lead'), 'input', node => node.attributes.type === 'search')[0];
  roleSearchBox.value = 'two';
  roleSearchBox.listeners.input({ target: roleSearchBox });
  const nativeSearchBox = collect(byId('native-models'), 'input', node => node.attributes.type === 'search')[0];
  nativeSearchBox.value = 'glm';
  nativeSearchBox.listeners.input({ target: nativeSearchBox });
  receive({ data: { type: 'state', state: two() } });
  const selected = collect(byId('providers'), 'div', node => node.className.includes('provider-item') && node.className.includes('selected'))[0];
  assert.match(textOf(selected), /CPB/, 'the clicked provider stays selected');
  assert.equal(collect(byId('role-lead'), 'input', node => node.attributes.type === 'search')[0].value, 'two',
    'the role search text survives');
  assert.equal(collect(byId('native-models'), 'input', node => node.attributes.type === 'search')[0].value, 'glm',
    'the native search text survives');
  assert.equal(collect(byId('lead-role-list'), 'details', node => node.className === 'fold').length, 0,
    'a non-empty query hides the fold entirely, but the open flag is restored when it returns');
  const roleSearch2 = collect(byId('role-lead'), 'input', node => node.attributes.type === 'search')[0];
  roleSearch2.value = '';
  roleSearch2.listeners.input({ target: roleSearch2 });
  assert.equal(collect(byId('lead-role-list'), 'details', node => node.className === 'fold')[0].open, true,
    'the fold restores its open state');
});

test('a retire-withheld skip renders the deferred-cleanup wording', () => {
  const { byId, receive } = panel();
  receive({ data: { type: 'state', state: { ...state(), cliCache: { at: '2026-10-24T12:00:00.000Z', checked: 1,
    refreshed: [], errors: [], skipped: [{ name: 'model_configs_v6.aaaaaaaaaaaaaaaa.bin', reason: 'retire-withheld' }],
    coverage: { dirState: 'ok', supported: 1, legacy: [], unsupported: [], generations: [], current: null, dynamic: false } } } } });
  assert.match(textOf(byId('cache-report')), /官方目录未就绪，暂不清理/);
});

test('a reused drift verdict still renders the contract warning', () => {
  const { byId, receive } = panel();
  const cliCache = { at: '2026-10-16T12:00:00.000Z', checked: 1, refreshed: [], skipped: [], errors: [] };
  receive({ data: { type: 'state', state: { ...state(), cliCache,
    nativeContract: { status: 'drift', reused: true, appVersion: '9.9.9', missing: { cli: ['GetCliModelConfigs'] } } } } });
  assert.match(textOf(byId('cache-report')), /原生契约可能已变化：CLI 缺少 GetCliModelConfigs（Devin 9\.9\.9）/,
    'drift must not disappear just because the result came from cache');
  receive({ data: { type: 'state', state: { ...state(), cliCache,
    nativeContract: { status: 'ok', reused: true, appVersion: '9.9.9' } } } });
  assert.doesNotMatch(textOf(byId('cache-report')), /原生契约/);
});

test('bundle-level drift markers render readable artifact and marker names', () => {
  const { byId, receive } = panel();
  const cliCache = { at: '2026-10-16T12:00:00.000Z', checked: 1, refreshed: [], skipped: [], errors: [] };
  receive({ data: { type: 'state', state: { ...state(), cliCache,
    nativeContract: { status: 'drift', appVersion: '3.11.216',
      missing: { desktop: ['userStatusProtoBinaryBase64'], acp: ['artifact-missing'], exthost: ['artifact-missing'] } } } } });
  const report = textOf(byId('cache-report'));
  assert.match(report, /桌面主 bundle 缺少 userStatusProtoBinaryBase64/);
  assert.match(report, /ACP 客户端 bundle 缺少 文件不存在/);
  assert.match(report, /扩展宿主 bundle 缺少 文件不存在/);
});

test('element() refuses attribute keys that could navigate or load resources', () => {
  const { domHelpersSource } = require('../src/panel/dom.cjs');
  const node = () => ({ attributes: {}, children: [], setAttribute(k, v) { this.attributes[k] = v; },
    addEventListener(n, f) { (this.listeners = this.listeners || []).push([n, f]); },
    append(child) { this.children.push(child); } });
  const document = { createElement: node, createTextNode: t => t };
  const element = new Function('document', `${domHelpersSource()}
return element;`)(document);
  for (const key of ['href', 'src', 'srcset', 'action', 'formaction', 'srcdoc', 'data', 'poster', 'background'])
    assert.throws(() => element('a', { [key]: 'x' }), new RegExp('forbidden attribute ' + key.replace(':', '\\:')), key);
  const ok = element('div', { class: 'a', text: 'b', title: 'allowed' });
  assert.equal(ok.className, 'a');
  assert.equal(ok.textContent, 'b');
  assert.equal(ok.attributes.title, 'allowed', 'ordinary attributes still pass through');
});

test('the main panel CSP denies everything except nonced styles and scripts', () => {
  const html = renderPanel({ nonce: 'safe' });
  const csp = html.match(/Content-Security-Policy" content="([^"]+)"/)[1];
  for (const directive of ["default-src 'none'", "style-src 'nonce-safe'", "script-src 'nonce-safe'",
    "img-src 'none'", "connect-src 'none'", "base-uri 'none'", "form-action 'none'"])
    assert.ok(csp.includes(directive), directive + ' missing from ' + csp);
  assert.ok(html.includes('<script nonce="safe">'), 'the script carries the nonce');
  assert.ok(html.includes('nonce="safe"'), 'styles share the same nonce');
});

test('the internal pill counts internal families and lists them flat without posting', () => {
  const { byId, posts, receive } = panel();
  receive({ data: { type: 'state', state: { ...state(), nativeFamilies: [...FILTER_FIXTURE,
    { id: 'fam-int', label: 'Fam Internal', vendor: 'OpenAI', variants: 1, efforts: [], toggles: [],
      hidden: false, internal: true,
      members: [{ uid: 'fam-int-1', label: 'Fam Internal', disabled: false, eligible: false, hidden: false }] }] } } });
  const pills = collect(byId('native-models'), 'button', node => node.className.split(' ').includes('pill'));
  assert.deepEqual(pills.map(node => textOf(node)), ['全部 4', '可用 1', '已隐藏 1', '不可用 1', '内部 1']);
  pills.find(node => textOf(node).startsWith('内部')).listeners.click();
  const rows = collect(byId('native-list'), 'div', node => node.className === 'row');
  assert.equal(rows.length, 1, 'the internal pill renders exactly the internal family');
  assert.match(textOf(rows[0]), /Fam Internal/);
  assert.match(textOf(rows[0]), /picker 不显示/);
  assert.equal(collect(byId('native-list'), 'div', node => node.className === 'vendor-head').length, 0,
    'internal rows render flat, without vendor heads');
  assert.equal(collect(byId('native-list'), 'details', node => node.className === 'fold').length, 0,
    'and without the internal fold');
  assert.ok(!posts.some(message => message.type === 'setNativeModelHidden'), 'filtering never posts');
});

test('provider and model rows carry move arrows that dispatch moveProvider/moveModel', async () => {
  const { byId, posts, receive } = panel();
  const two = () => ({ ...state(), providers: [
    { id: 'cpa', name: 'CPA', baseUrl: 'https://cpa.invalid/v1', apiFormat: 'openai', enabled: true, keyConfigured: true,
      models: [{ id: 'm1', label: 'M1', enabled: true, efforts: [], contextWindow: 1, maxOutputTokens: 1 },
        { id: 'm2', label: 'M2', enabled: true, efforts: [], contextWindow: 1, maxOutputTokens: 1 }] },
    { id: 'cpb', name: 'CPB', baseUrl: 'https://cpb.invalid/v1', apiFormat: 'openai', enabled: true, keyConfigured: true, models: [] }] });
  receive({ data: { type: 'state', state: two() } });
  const rows = collect(byId('providers'), 'div', node => node.className.includes('provider-item'));
  assert.equal(rows.length, 2);
  for (const row of rows) assert.equal(collect(row, 'button', b => b.className === 'move').length, 2, 'each provider row has two arrows');
  const moves = row => collect(row, 'button', b => b.className === 'move');
  assert.equal(moves(rows[0])[0].disabled, true, 'first provider cannot move up');
  assert.equal(moves(rows[0])[1].disabled, false);
  assert.equal(moves(rows[1])[0].disabled, false);
  assert.equal(moves(rows[1])[1].disabled, true, 'last provider cannot move down');
  moves(rows[0])[1].listeners.click();
  { const post = posts.at(-1); assert.equal(post.type, 'moveProvider'); assert.equal(post.payload.id, 'cpa'); assert.equal(post.payload.delta, 1);
    receive({ data: { type: 'result', id: post.id, ok: true } }); }
  await Promise.resolve();
  assert.equal(textOf(byId('status')), '已保存，目录即刻更新。', 'moves land instantly, no new-session wait');
  receive({ data: { type: 'state', state: two() } });
  collect(byId('providers'), 'button', b => b.className === 'provider-select' && textOf(b).includes('CPA'))[0].listeners.click();
  const modelRows = collect(byId('model-list'), 'div', node => node.className === 'row');
  const firstMoves = collect(modelRows[0], 'button', b => b.className === 'move');
  const secondMoves = collect(modelRows[1], 'button', b => b.className === 'move');
  assert.equal(firstMoves[0].disabled, true, 'first model cannot move up');
  assert.equal(secondMoves[1].disabled, true, 'last model cannot move down');
  secondMoves[0].listeners.click();
  { const post = posts.at(-1); assert.equal(post.type, 'moveModel'); assert.equal(post.payload.providerId, 'cpa'); assert.equal(post.payload.id, 'm2'); assert.equal(post.payload.delta, -1); }
  receive({ data: { type: 'state', state: two() } });
  collect(byId('providers'), 'button', b => b.className === 'provider-select' && textOf(b).includes('CPA'))[0].listeners.click();
  const search = collect(byId('models'), 'input', node => node.attributes.type === 'search')[0];
  search.value = 'm2';
  search.listeners.input({ target: search });
  assert.equal(collect(byId('model-list'), 'button', b => b.className === 'move').length, 0,
    'a filtered list renders no move arrows');
});

for (const kind of ['provider', 'model']) {
  test(`busy locks every ${kind} arrow including dynamic no-id controls, then restores them after the result`, async () => {
    const { byId, posts, receive } = panel();
    const model = id => ({ id, label: id.toUpperCase(), enabled: true, efforts: [], contextWindow: 1, maxOutputTokens: 1 });
    const ordered = () => ({ ...state(), providers: [
      { id: 'cpa', name: 'CPA', baseUrl: 'https://cpa.invalid/v1', apiFormat: 'openai', enabled: true, keyConfigured: true,
        models: [model('m1'), model('m2')] },
      { id: 'cpb', name: 'CPB', baseUrl: 'https://cpb.invalid/v1', apiFormat: 'openai', enabled: true, keyConfigured: true, models: [] }] });
    const reordered = () => ({ ...state(), providers: [
      { id: 'cpb', name: 'CPB', baseUrl: 'https://cpb.invalid/v1', apiFormat: 'openai', enabled: true, keyConfigured: true, models: [] },
      { id: 'cpa', name: 'CPA', baseUrl: 'https://cpa.invalid/v1', apiFormat: 'openai', enabled: true, keyConfigured: true,
        models: [model('m2'), model('m1')] }] });
    const isProvider = kind === 'provider';
    const allMoves = () => collect(byId(isProvider ? 'providers' : 'model-list'), 'button', b => b.className === 'move');
    receive({ data: { type: 'state', state: ordered() } });
    if (!isProvider) {
      collect(byId('providers'), 'button', b => b.className === 'provider-select' && textOf(b).includes('CPA'))[0].listeners.click();
    }
    allMoves()[1].listeners.click();
    const post = posts.at(-1);
    assert.equal(post.type, isProvider ? 'moveProvider' : 'moveModel');
    assert.ok(allMoves().every(node => node.disabled === true), 'busy must lock the dynamically created arrows too');
    receive({ data: { type: 'state', state: reordered() } });
    assert.ok(allMoves().every(node => node.disabled === true),
      'the reordered state push the host sends before the result must not resurrect controls');
    receive({ data: { type: 'result', id: post.id, ok: true } });
    await Promise.resolve();
    const restored = allMoves();
    assert.equal(restored.length, 4);
    assert.deepEqual(restored.map(node => node.disabled), [true, false, false, true],
      'after the result, mid-list arrows unlock while the boundary arrows stay disabled');
    restored[1].listeners.click();
    const second = posts.at(-1);
    assert.equal(second.type, isProvider ? 'moveProvider' : 'moveModel', 'a second sort works after the lock lifted');
    receive({ data: { type: 'state', state: ordered() } });
    receive({ data: { type: 'result', id: second.id, ok: true } });
    await Promise.resolve();
  });
}

test('querySelectorAll sees only live controls: detached dynamic nodes are not roots', () => {
  const { byId, receive, document: doc } = panel();
  const two = () => ({ ...state(), providers: [
    { id: 'cpa', name: 'CPA', baseUrl: 'https://cpa.invalid/v1', apiFormat: 'openai', enabled: true, keyConfigured: true,
      models: [{ id: 'm1', label: 'M1', enabled: true, efforts: [], contextWindow: 1, maxOutputTokens: 1 }] }] });
  receive({ data: { type: 'state', state: two() } });
  const oldMoves = collect(byId('providers'), 'button', b => b.className === 'move');
  assert.ok(oldMoves.length >= 2, 'the first render produced dynamic arrows');
  const live = () => doc.querySelectorAll('main button:not(.tab), main input, main select');
  assert.ok(oldMoves.every(node => live().includes(node)));
  receive({ data: { type: 'state', state: { ...two(), providers: [] } } });
  const now = live();
  for (const node of oldMoves) assert.ok(!now.includes(node), 'detached arrows must drop out of lockControls');
  receive({ data: { type: 'state', state: two() } });
  const fresh = collect(byId('providers'), 'button', b => b.className === 'move');
  assert.ok(fresh.length >= 2 && fresh.every(node => live().includes(node)), 'new dynamic arrows are reachable again');
});

test('the move success notice follows catalogDrift from the state push, not a static string', async () => {
  const { byId, posts, receive } = panel();
  const two = drift => ({ ...state(), catalogDrift: drift || null, providers: [
    { id: 'cpa', name: 'CPA', baseUrl: 'https://cpa.invalid/v1', apiFormat: 'openai', enabled: true, keyConfigured: true, models: [] },
    { id: 'cpb', name: 'CPB', baseUrl: 'https://cpb.invalid/v1', apiFormat: 'openai', enabled: true, keyConfigured: true, models: [] }] });
  receive({ data: { type: 'state', state: two() } });
  collect(byId('providers'), 'button', b => b.className === 'move')[1].listeners.click();
  const post = posts.at(-1);
  receive({ data: { type: 'state', state: two({ missing: 2 }) } });
  receive({ data: { type: 'result', id: post.id, ok: true } });
  await Promise.resolve();
  assert.equal(textOf(byId('status')), '已保存，另有 2 个模型/组合需新对话才能看到。',
    'a drift delivered before the result turns the notice into the pending-uids wording');
  receive({ data: { type: 'state', state: two({ missing: 2 }) } });
  collect(byId('providers'), 'button', b => b.className === 'move')[0].listeners.click();
  const cleared = posts.at(-1);
  receive({ data: { type: 'state', state: two() } });
  receive({ data: { type: 'result', id: cleared.id, ok: true } });
  await Promise.resolve();
  assert.equal(textOf(byId('status')), '已保存，目录即刻更新。', 'a drift cleared mid-action restores the instant wording');
});

test('the plugin-off switch gate locks role and native toggles; internal families stay read-only while on', () => {
  const { byId, receive } = panel();
  const withFamilies = enabled => ({ ...state(), enabled, nativeFamilies: [
    { id: 'f-normal', label: 'GPT-6', vendor: 'OpenAI', variants: 1, disabled: false, hidden: false, eligible: true, internal: false,
      efforts: [], toggles: [], members: [{ uid: 'gpt-6', label: 'GPT-6' }] },
    { id: 'f-internal', label: 'SWE-check', vendor: 'Devin', variants: 1, disabled: false, hidden: false, eligible: false, internal: true,
      efforts: [], toggles: [], members: [{ uid: 'swe-check', label: 'SWE-check' }] }],
    roleLists: { lead: [{ ref: { nativeUid: 'n1' }, label: 'Native One', native: true, available: true, selected: true, memberUids: ['n1'] }],
      sidekick: [] } });
  receive({ data: { type: 'state', state: withFamilies(false) } });
  const roleSwitch = () => collect(byId('lead-role-list'), 'input', node => node.className === 'switch')[0];
  const nativeSwitches = () => collect(byId('native-models'), 'input', node => node.className === 'switch');
  assert.equal(roleSwitch().disabled, true, 'plugin off disables the role switch');
  assert.ok(nativeSwitches().length >= 1 && nativeSwitches().every(node => node.disabled === true),
    'plugin off disables every native family switch');
  receive({ data: { type: 'state', state: withFamilies(true) } });
  const pill = collect(byId('native-models'), 'button', node => node.className.includes('pill') && textOf(node).startsWith('内部'))[0];
  assert.ok(pill, 'the internal pill exists');
  pill.listeners.click();
  const switches = nativeSwitches();
  assert.ok(switches.length >= 1 && switches.every(node => node.disabled === true),
    'internal families keep their switches rendered but read-only while the plugin is on');
  receive({ data: { type: 'state', state: withFamilies(true) } });
  collect(byId('native-models'), 'button', node => node.className.includes('pill') && textOf(node).startsWith('全部'))[0].listeners.click();
  assert.ok(nativeSwitches().some(node => node.disabled === false),
    'normal families stay operable while only internals are locked');
});

const openProviderDialog = (panelApi, providerOverrides = {}) => {
  const withProvider = state();
  Object.assign(withProvider.providers[0], providerOverrides);
  panelApi.receive({ data: { type: 'state', state: withProvider } });
  const edit = collect(panelApi.byId('models'), 'button', node => node.textContent === '编辑')[0];
  assert.ok(edit, 'the provider edit button is rendered');
  edit.listeners.click();
  return panelApi.byId('editor-dialog');
};
const previewText = dialog => textOf(collect(dialog, 'span', node => String(node.className || '').includes('url-preview'))[0]);
const sourceSelect = dialog => collect(dialog, 'select', node => node.attributes['aria-label'] === '模型获取方式')[0];

test('the provider dialog follows the models source tri-state', () => {
  const api = panel();
  const dialog = openProviderDialog(api, { modelsMode: 'url', modelsUrl: 'https://api.moonshot.cn/v1/models' });
  const source = sourceSelect(dialog);
  assert.ok(source, 'the source selector is rendered');
  assert.equal(source.value, 'url', 'the stored mode echoes into the selector');
  const urls = collect(dialog, 'input', node => node.attributes.type === 'url');
  assert.equal(urls.length, 2, 'base URL and models URL inputs both render');
  assert.equal(urls[1].value, 'https://api.moonshot.cn/v1/models', 'the stored override echoes into the field');
  const listField = collect(dialog, 'label', node => node.className === 'field' && textOf(node).startsWith('模型列表地址'))[0];
  assert.ok(listField, 'the models URL field exists');
  assert.equal(listField.hidden !== true, true, 'url mode shows the address input');
  assert.ok(previewText(dialog).includes('https://api.moonshot.cn/v1/models'), 'the preview shows the override verbatim');

  source.value = 'auto';
  source.listeners.change({});
  assert.equal(listField.hidden, true, 'auto hides the address input it would ignore');
  const auto = previewText(dialog);
  assert.ok(auto.includes('https://cpa.invalid/v1/models'), 'auto derives the endpoint from the base URL');
  assert.ok(!auto.includes('api.moonshot.cn'), 'the override leaves the preview');

  source.value = 'manual';
  source.listeners.change({});
  assert.equal(listField.hidden, true, 'manual hides the address input');
  const manual = previewText(dialog);
  assert.ok(!manual.includes('/models'), 'manual never mentions a list endpoint');
  const manualHints = collect(dialog, 'span', node => node.className === 'hint' && String(textOf(node)).includes('静态列表') && node.hidden !== true);
  assert.ok(manualHints.length, 'manual explains the static list flow');
});

test('the delete confirmation opens on the close event, not in the same tick', () => {
  const api = panel();
  const dialog = openProviderDialog(api);
  collect(dialog, 'button', node => node.textContent === '删除')[0].listeners.click();
  assert.equal(dialog.open, false, 'the editor closes first');
  assert.equal(api.byId('dialog-title').textContent, '编辑供应商', 'the same tick must not replace the closing dialog');
  dialog.listeners.close({});
  assert.equal(dialog.open, true, 'the confirmation opens once the queued close lands');
  assert.equal(api.byId('dialog-title').textContent, '删除供应商？', 'and it is the delete confirmation');
});

test('the provider dialog folds the model source section away from the credentials', () => {
  const api = panel();
  const dialog = openProviderDialog(api, { modelsMode: 'url', modelsUrl: 'https://api.moonshot.cn/v1/models' });
  assert.equal(dialog.className, 'wide', 'the provider dialog opts into the wide layout');
  const grids = collect(dialog, 'div', node => node.className === 'field-grid');
  assert.equal(grids.length, 1, 'only the identity row stays gridded');
  const titles = row => collect(row, 'label', node => node.className === 'field')
    .map(node => textOf(collect(node, 'span', child => child.className === 'field-title')[0]));
  assert.deepEqual(titles(grids[0]), ['名称', 'API 类型'], 'name and API type share the first row');

  const form = collect(dialog, 'form')[0];
  const fieldOf = title => collect(form, 'label', node => node.className === 'field' && textOf(node).startsWith(title))
    .find(node => form.children.includes(node));
  const fold = collect(form, 'details', node => String(node.className || '').includes('section'))[0];
  assert.ok(fold, 'the model source section is rendered');
  assert.notEqual(fold.open, true, 'the fold stays closed even in url mode');
  const address = fieldOf('API 地址'), key = fieldOf('API 密钥');
  assert.ok(address && key, 'address and key fields are top-level rows');
  const order = [form.children.indexOf(address), form.children.indexOf(key), form.children.indexOf(fold)];
  assert.ok(order[0] !== -1 && order[1] !== -1 && order[2] !== -1, 'all three are direct form children');
  assert.ok(order[0] < order[1] && order[1] < order[2], 'address, key and the fold are adjacent in order');
  const innerTitles = collect(fold, 'label', node => node.className === 'field')
    .map(node => textOf(collect(node, 'span', child => child.className === 'field-title')[0]));
  assert.deepEqual(innerTitles, ['模型获取方式', '模型列表地址', '静态模型 ID 列表'], 'the fold hosts the three source fields in order');

  // The model dialog opts into the same wide shell; a dialog that never asks for
  // it must still come back to the default width.
  const edit = collect(api.byId('models'), 'button', node => String(node.attributes['aria-label'] || '').startsWith('编辑模型'))[0];
  edit.listeners.click();
  assert.equal(api.byId('editor-dialog').className, 'wide', 'the model dialog opts into the wide layout too');
  collect(api.byId('models'), 'button', node => node.textContent === '批量添加')[0].listeners.click();
  assert.equal(api.byId('editor-dialog').className, '', 'the shared width class is reset for a dialog that does not want it');
});

test('the fold summary follows the selected source mode', () => {
  const api = panel();
  const dialog = openProviderDialog(api, {});
  const summary = collect(dialog, 'summary')[0];
  assert.ok(summary, 'the fold renders a summary');
  const source = sourceSelect(dialog);
  const expect = { auto: '模型获取 · 自动', url: '模型获取 · 指定地址', manual: '模型获取 · 静态列表' };
  for (const [mode, label] of Object.entries(expect)) {
    source.value = mode;
    source.listeners.change({});
    assert.equal(summary.textContent, label, 'summary for ' + mode);
  }
});

test('a failed url-mode save unfolds the section without blocking the request', () => {
  const api = panel();
  const dialog = openProviderDialog(api, { modelsMode: 'url', modelsUrl: 'https://api.moonshot.cn/v1/models' });
  const fold = collect(dialog, 'details', node => String(node.className || '').includes('section'))[0];
  const source = sourceSelect(dialog);
  const urls = collect(dialog, 'input', node => node.attributes.type === 'url');
  const form = collect(dialog, 'form')[0];

  source.value = 'url';
  source.listeners.change({});
  urls[1].value = '';
  form.listeners.submit({ preventDefault() {} });
  assert.equal(fold.open, true, 'an empty address unfolds the section so the error is visible');
  assert.ok(api.posts.some(message => message.type === 'saveProvider'), 'the view never blocks the request itself');

  const api2 = panel();
  const dialog2 = openProviderDialog(api2, { modelsMode: 'url', modelsUrl: 'https://api.moonshot.cn/v1/models' });
  const fold2 = collect(dialog2, 'details', node => String(node.className || '').includes('section'))[0];
  collect(dialog2, 'form')[0].listeners.submit({ preventDefault() {} });
  assert.notEqual(fold2.open, true, 'a valid address keeps the fold closed');
});

test('a keyless manual provider still imports from its static list', async () => {
  const api = panel();
  const keylessManual = state();
  keylessManual.providers[0].modelsMode = 'manual';
  keylessManual.providers[0].keyConfigured = false;
  keylessManual.providers[0].staticModels = ['kimi-k3'];
  api.receive({ data: { type: 'state', state: keylessManual } });
  const importButton = collect(api.byId('models'), 'button', node => node.textContent === '导入模型')[0];
  assert.ok(!/未配置 API 密钥/.test(importButton.title || ''), 'the static flow needs no key warning');
  const before = api.posts.length;
  importButton.listeners.click();
  await Promise.resolve();
  assert.deepEqual(api.posts.slice(before).map(message => message.type), ['refreshModels'],
    'manual candidates come from the static list, so import runs without a key');
  assert.ok(!/未配置 API 密钥/.test(textOf(api.byId('status'))), 'no key warning is shown');
});

test('a manual provider keeps the exact same toolbar as every other provider', async () => {
  // Spec change: the static list now feeds the standard import flow, so the
  // toolbar no longer branches on the source mode at all.
  const api = panel();
  const manualState = state();
  manualState.providers[0].modelsMode = 'manual';
  manualState.providers[0].staticModels = ['kimi-k3'];
  api.receive({ data: { type: 'state', state: manualState } });
  const buttons = collect(api.byId('models'), 'button').map(node => node.textContent);
  for (const label of ['导入模型', '手动添加', '批量添加']) assert.ok(buttons.includes(label), label + ' is rendered');
  assert.ok(!buttons.includes('从静态列表添加'), 'the separate static entry is gone');
  const importButton = collect(api.byId('models'), 'button', node => node.textContent === '导入模型')[0];
  assert.notEqual(importButton.hidden, true, 'the import button stays visible in manual mode');
  const before = api.posts.length;
  importButton.listeners.click();
  await Promise.resolve();
  const after = api.posts.slice(before);
  assert.deepEqual(after.map(message => message.type), ['refreshModels'], 'clicking import only asks for candidates');
});

test('the provider dialog round-trips the static ID list only in manual mode', () => {
  const api = panel();
  const dialog = openProviderDialog(api, { modelsMode: 'manual', staticModels: ['kimi-k3', 'kimi-k2.6'] });
  const area = collect(dialog, 'textarea')[0];
  assert.equal(area.value, 'kimi-k3\nkimi-k2.6', 'the stored list prefills line by line');
  const staticFieldNode = collect(dialog, 'label', node => node.className === 'field' && textOf(node).startsWith('静态模型 ID 列表'))[0];
  assert.ok(staticFieldNode, 'the static list field exists');
  assert.equal(staticFieldNode.hidden !== true, true, 'manual mode shows the textarea');

  area.value = 'kimi-k3\n\nkimi-k2.5\nkimi-k3\n';
  collect(dialog, 'form')[0].listeners.submit({ preventDefault() {} });
  const save = api.posts.find(message => message.type === 'saveProvider');
  assert.deepEqual(JSON.parse(JSON.stringify(save.payload)).staticModels, ['kimi-k3', 'kimi-k2.5'],
    'the posted list is trimmed, blank-dropped and deduplicated');

  const autoApi = panel();
  const autoDialog = openProviderDialog(autoApi, {});
  const autoArea = collect(autoDialog, 'textarea')[0];
  const autoField = collect(autoDialog, 'label', node => node.className === 'field' && textOf(node).startsWith('静态模型 ID 列表'))[0];
  assert.equal(autoField.hidden, true, 'auto mode hides the textarea');
  collect(autoDialog, 'form')[0].listeners.submit({ preventDefault() {} });
  const autoSave = autoApi.posts.find(message => message.type === 'saveProvider');
  assert.equal(JSON.parse(JSON.stringify(autoSave.payload)).staticModels, undefined, 'auto never posts the key');
});

test('the import picker keeps the imported rows checked and disabled', async () => {
  const api = panel();
  const withCandidates = state();
  withCandidates.providers[0].modelsMode = 'manual';
  withCandidates.providers[0].keyConfigured = true;
  withCandidates.importCandidates = { providerId: 'cpa', token: 'fixture-token',
    models: [{ id: 'saved', label: 'saved', imported: true }, { id: 'kimi-k3', label: 'kimi-k3', imported: false },
      { id: 'kimi-k2.6', label: 'kimi-k2.6', imported: false }] };
  api.receive({ data: { type: 'state', state: withCandidates } });
  collect(api.byId('models'), 'button', node => node.textContent === '导入模型')[0].listeners.click();
  const refresh = api.posts.find(message => message.type === 'refreshModels');
  assert.ok(refresh, 'the import flow starts by asking for candidates');
  api.receive({ data: { type: 'result', id: refresh.id, ok: true } });
  for (let tick = 0; tick < 10; tick++) await Promise.resolve();
  const dialog = api.byId('editor-dialog');
  assert.equal(dialog.open, true, 'the picker opens once candidates arrive');
  const boxes = collect(dialog, 'input', node => node.attributes.type === 'checkbox');
  assert.equal(boxes.length, 3, 'every candidate renders a row');
  assert.equal(boxes[0].disabled, true, 'an imported row is disabled');
  assert.equal(boxes[0].checked, true, 'an imported row stays checked');
  const rows = collect(dialog, 'label', node => node.className === 'row');
  assert.ok(textOf(rows[0]).includes('已导入'), 'the imported row is labeled');

  collect(dialog, 'button', node => node.textContent === '全选')[0].listeners.click();
  // selectAll re-renders the rows, so the live checkboxes are new nodes.
  const live = collect(dialog, 'input', node => node.attributes.type === 'checkbox');
  assert.equal(live[1].checked, true, 'selectAll checks the first unimported row');
  assert.equal(live[2].checked, true, 'selectAll checks the second unimported row');
  assert.equal(live[0].disabled, true, 'the imported row is still disabled');
  // Unselect one, then submit: only the remaining new id is posted.
  live[2].checked = false;
  live[2].listeners.change({ target: live[2] });
  collect(dialog, 'form')[0].listeners.submit({ preventDefault() {} });
  const post = api.posts.find(message => message.type === 'importModels');
  assert.deepEqual(JSON.parse(JSON.stringify(post.payload)), { providerId: 'cpa', token: 'fixture-token', ids: ['kimi-k3'] },
    'only the newly checked ids go with the candidate token');
});

test('the bulk add dialog parses pasted lines into a deduped addModels request', () => {
  const { byId, posts, receive } = panel();
  receive({ data: { type: 'state', state: state() } });
  const bulk = collect(byId('models'), 'button', node => node.textContent === '批量添加')[0];
  assert.ok(bulk, 'the bulk add button is rendered');
  bulk.listeners.click();
  const dialog = byId('editor-dialog');
  const area = collect(dialog, 'textarea')[0];
  assert.ok(area, 'the paste textarea is rendered');
  area.value = 'alpha\n\nbeta\nalpha\n  gamma  \n';
  const form = collect(dialog, 'form')[0];
  assert.ok(form && form.listeners.submit, 'the dialog form carries the submit handler');
  form.listeners.submit({ preventDefault() {} });
  const post = posts.find(message => message.type === 'addModels');
  assert.ok(post, 'the bulk request is posted');
  assert.deepEqual(JSON.parse(JSON.stringify(post.payload)), { providerId: 'cpa', ids: ['alpha', 'beta', 'gamma'] },
    'lines are trimmed, blanks dropped and duplicates collapsed');
});

test('the edit dialog echoes the reasoning tri-state and saving keeps it', () => {
  const api = panel();
  const triState = state();
  triState.providers[0].models[0].reasoningEffort = false;
  api.receive({ data: { type: 'state', state: triState } });
  const edit = collect(api.byId('models'), 'button', node => String(node.attributes['aria-label'] || '').startsWith('编辑模型'))[0];
  edit.listeners.click();
  const dialog = api.byId('editor-dialog');
  const reasoning = collect(dialog, 'select', node => node.attributes['aria-label'] === '推理档位支持')[0];
  assert.ok(reasoning, 'the tri-state selector is rendered');
  assert.equal(reasoning.value, 'no', 'a stored false reopens as unsupported, never as auto');
  const form = collect(dialog, 'form')[0];
  form.listeners.submit({ preventDefault() {} });
  const post = api.posts.find(message => message.type === 'saveModel');
  assert.ok(post, 'saving posts the update');
  assert.equal(post.payload.existingId, 'saved', 'the edit names the existing model');
  assert.equal(post.payload.model.reasoningEffort, false, 'an untouched form never erases the stored tri-state');
});

const openModelDialogWith = (api, st, matcher = '编辑模型') => {
  api.receive({ data: { type: 'state', state: st } });
  collect(api.byId('models'), 'button', node => String(node.attributes['aria-label'] || '').startsWith(matcher))[0].listeners.click();
  return api.byId('editor-dialog');
};
const fastWidgets = dialog => ({
  check: collect(dialog, 'input', node => node.attributes['aria-label'] === '启用 Fast Mode')[0],
  select: collect(dialog, 'select', node => node.attributes['aria-label'] === 'Fast Mode 模型')[0],
});
const withVariantState = () => {
  const st = state();
  st.providers[0].models.push({ id: 'fast-a', label: 'Fast A', enabled: true, efforts: [], contextWindow: 1, maxOutputTokens: 1 });
  return st;
};
const settle = async (ticks = 8) => { for (let tick = 0; tick < ticks; tick++) await Promise.resolve(); };

test('the fast mode switch gates the variant field and the payload', async () => {
  const api = panel();
  // On but unselected first: the submit errors locally and posts nothing.
  let dialog = openModelDialogWith(api, withVariantState());
  let widgets = fastWidgets(dialog);
  assert.ok(widgets.check && widgets.select, 'the switch and the select render');
  widgets.check.checked = true;
  widgets.check.listeners.change({});
  assert.equal(widgets.select.hidden, false, 'switch on shows the variant select');
  collect(dialog, 'form')[0].listeners.submit({ preventDefault() {} });
  await settle();
  assert.ok(!api.posts.some(message => message.type === 'saveModel'), 'unselected fast mode never posts');
  assert.ok(textOf(dialog).includes('已开启 Fast Mode，请选择一个 Fast 模型。'), 'the exact fast-required error surfaces in the dialog');
  // Off: the variant field hides and the payload carries null.
  dialog = openModelDialogWith(api, withVariantState());
  widgets = fastWidgets(dialog);
  assert.equal(widgets.select.hidden, true, 'switch off hides the variant select');
  collect(dialog, 'form')[0].listeners.submit({ preventDefault() {} });
  let post = api.posts.find(message => message.type === 'saveModel');
  assert.equal(JSON.parse(JSON.stringify(post.payload)).model.fastModel, null, 'switch off posts null');
  api.receive({ data: { type: 'result', id: post.id, ok: true } });
  await settle();
  // On with an imported sibling selected: the payload carries the id with no import.
  api.posts.length = 0;
  dialog = openModelDialogWith(api, withVariantState());
  widgets = fastWidgets(dialog);
  widgets.check.checked = true;
  widgets.check.listeners.change({});
  widgets.select.value = 'fast-a';
  collect(dialog, 'form')[0].listeners.submit({ preventDefault() {} });
  post = api.posts.find(message => message.type === 'saveModel');
  assert.equal(JSON.parse(JSON.stringify(post.payload)).model.fastModel, 'fast-a', 'the selection lands in the payload');
  assert.equal(JSON.parse(JSON.stringify(post.payload)).importCandidateToken, undefined, 'an already-imported sibling sends no token');
});

test('clearing the variant then flipping the switch keeps it cleared', async () => {
  const api = panel();
  const st = withVariantState();
  st.providers[0].models[0].fastModel = 'fast-a';
  const dialog = openModelDialogWith(api, st);
  const widgets = fastWidgets(dialog);
  assert.equal(widgets.select.value, 'fast-a', 'the saved link is echoed');
  widgets.select.value = '';
  widgets.check.checked = false;
  widgets.check.listeners.change({});
  widgets.check.checked = true;
  widgets.check.listeners.change({});
  assert.equal(widgets.select.value, '', 'a rebuild never re-seeds a cleared choice from the saved link');
  collect(dialog, 'form')[0].listeners.submit({ preventDefault() {} });
  await settle();
  assert.ok(textOf(dialog).includes('已开启 Fast Mode，请选择一个 Fast 模型。'), 'submitting still demands a pick');
});

test('the fast mode section structure is a single-hint fast-mode block', () => {
  const api = panel();
  const dialog = openModelDialogWith(api, withVariantState());
  const section = collect(dialog, 'div', node => node.className === 'fast-mode')[0];
  assert.ok(section, 'the fast block is div.fast-mode');
  const head = collect(section, 'div', node => node.className === 'fast-mode-head')[0];
  assert.ok(head, 'the head row leads the block');
  const toggle = collect(head, 'label', node => node.className === 'fast-toggle')[0];
  assert.ok(toggle && collect(toggle, 'input', node => node.attributes.type === 'checkbox').length === 1, 'label.fast-toggle wraps the checkbox');
  assert.ok(collect(head, 'select').length === 1, 'the select shares the head row');
  const visibleCopy = textOf(section);
  assert.ok(!visibleCopy.includes('Fast Mode 模型'), 'no visible field title: the copy lives only in the aria-label');
  const explainers = collect(section, 'span', node => node.className === 'hint' && String(node.textContent).startsWith('在 Fusion 卡片上为该模型的组合提供 Fast 开关'));
  assert.equal(explainers.length, 1, 'the merged explainer appears exactly once');
  const widgets = fastWidgets(dialog);
  assert.equal(widgets.select.hidden, true, 'the select hides while the switch is off');
  const status = collect(section, 'span', node => node.attributes.role === 'status')[0];
  assert.equal(status.hidden, true, 'the status line hides while the switch is off');
  widgets.check.checked = true;
  widgets.check.listeners.change({});
  assert.equal(widgets.select.hidden, false, 'the select shows once the switch is on');
});

test('flipping the switch fetches candidates once and carries unimported picks as a token on save', async () => {
  const api = panel();
  const dialog = openModelDialogWith(api, withVariantState());
  const widgets = fastWidgets(dialog);
  widgets.check.checked = true;
  widgets.check.listeners.change({});
  await settle(3);
  const refresh = api.posts.filter(message => message.type === 'refreshModels');
  assert.equal(refresh.length, 1, 'exactly one refresh goes out');
  assert.equal(JSON.parse(JSON.stringify(refresh[0].payload)).providerId, 'cpa');
  // Respond with candidates: self (imported) and fast-x (not imported).
  const st = withVariantState();
  st.importCandidates = { providerId: 'cpa', token: 'fixture-token',
    models: [{ id: 'saved', label: 'Saved', imported: true }, { id: 'fast-x', label: 'Fast X', imported: false }] };
  api.receive({ data: { type: 'result', id: refresh[0].id, ok: true } });
  api.receive({ data: { type: 'state', state: st } });
  await settle();
  const values = collect(widgets.select, 'option').map(option => option.attributes.value);
  assert.deepEqual(values, ['', 'fast-a', 'fast-x'], 'imported siblings plus unimported candidates, self excluded');
  const fastX = collect(widgets.select, 'option').find(option => option.attributes.value === 'fast-x');
  assert.ok(fastX.textContent.includes('未导入'), 'the unimported candidate is marked');
  // Pick it and submit: exactly one atomic saveModel post — the candidate
  // rides as a token, never as a separate import that could outlive a
  // failing edit.
  api.posts.length = 0;
  widgets.select.value = 'fast-x';
  collect(dialog, 'form')[0].listeners.submit({ preventDefault() {} });
  await settle();
  assert.ok(!api.posts.some(message => message.type === 'importModels'), 'no separate import goes out');
  const saves = api.posts.filter(message => message.type === 'saveModel');
  assert.equal(saves.length, 1, 'exactly one save post');
  const payload = JSON.parse(JSON.stringify(saves[0].payload));
  assert.equal(payload.model.fastModel, 'fast-x');
  assert.equal(payload.importCandidateToken, 'fixture-token', 'the candidate token rides along');
  assert.equal(payload.providerId, 'cpa');
});

test('the fast variant candidates exclude self, disabled, chained, claimed and foreign models', async () => {
  const api = panel();
  const st = state();
  st.providers[0].models.push(
    { id: 'fast-a', label: 'Fast A', enabled: true, efforts: [], contextWindow: 1, maxOutputTokens: 1 },
    { id: 'fast-b', label: 'Fast B', enabled: false, efforts: [], contextWindow: 1, maxOutputTokens: 1 },
    { id: 'chained', label: 'Chained', enabled: true, fastModel: 'fast-a', efforts: [], contextWindow: 1, maxOutputTokens: 1 },
    { id: 'claimer', label: 'Claimer', enabled: true, fastModel: 'fast-a', efforts: [], contextWindow: 1, maxOutputTokens: 1 });
  st.providers.push({ id: 'other', name: 'Other', baseUrl: 'https://other.invalid/v1', apiFormat: 'openai', enabled: true, keyConfigured: true,
    models: [{ id: 'alien', label: 'Alien', enabled: true, efforts: [], contextWindow: 1, maxOutputTokens: 1 }] });
  const dialog = openModelDialogWith(api, st);
  const widgets = fastWidgets(dialog);
  const values = collect(widgets.select, 'option').map(option => option.attributes.value);
  assert.deepEqual(values, [''], 'self, disabled, chained, claimed and foreign rows are all excluded');
});

test('the fast variant options strip the provider prefix but keep custom labels', () => {
  const api = panel();
  const st = state();
  st.providers[0].models.push(
    { id: 'fast-b', label: 'CPA · fast-b', enabled: true, efforts: [], contextWindow: 1, maxOutputTokens: 1 },
    { id: 'glm-x', label: 'My GLM', enabled: true, efforts: [], contextWindow: 1, maxOutputTokens: 1 });
  const dialog = openModelDialogWith(api, st);
  const widgets = fastWidgets(dialog);
  const options = collect(widgets.select, 'option');
  const stripped = options.find(option => option.attributes.value === 'fast-b');
  assert.equal(stripped.textContent, 'fast-b', 'the import-time provider prefix is stripped');
  const custom = options.find(option => option.attributes.value === 'glm-x');
  assert.equal(custom.textContent, 'My GLM', 'a custom label survives untouched instead of falling back to the id');
});

test('a failed fetch falls back to the imported models with the error copy', async () => {
  const api = panel();
  const dialog = openModelDialogWith(api, withVariantState());
  const widgets = fastWidgets(dialog);
  widgets.check.checked = true;
  widgets.check.listeners.change({});
  await settle(3);
  assert.equal(widgets.select.disabled, true, 'the select is disabled while loading');
  assert.ok(textOf(dialog).includes('正在获取本供应商的模型列表'), 'the loading copy shows');
  const refresh = api.posts.find(message => message.type === 'refreshModels');
  api.receive({ data: { type: 'result', id: refresh.id, ok: false, error: 'boom' } });
  await settle();
  assert.equal(widgets.select.disabled, false, 'the select recovers');
  const values = collect(widgets.select, 'option').map(option => option.attributes.value);
  assert.deepEqual(values, ['', 'fast-a'], 'the options fall back to the imported models');
  assert.ok(textOf(dialog).includes('获取模型列表失败（boom），下面只列出已导入的模型。'), 'the failure copy carries the message');
});

test('a keyless non-manual provider never fetches and explains the empty select', async () => {
  const api = panel();
  const lone = state();
  lone.providers[0].keyConfigured = false;
  lone.providers[0].modelsMode = 'auto';
  const dialog = openModelDialogWith(api, lone);
  const widgets = fastWidgets(dialog);
  widgets.check.checked = true;
  widgets.check.listeners.change({});
  await settle();
  assert.ok(!api.posts.some(message => message.type === 'refreshModels'), 'no key means no fetch');
  assert.ok(textOf(dialog).includes('本供应商没有可选的 Fast 变体：先「导入模型」，或检查 API 密钥与模型获取设置。'), 'the empty copy explains');
});

test('fast variant rows hide from the model list and the base row names the pair', async () => {
  const api = panel();
  const st = withVariantState();
  st.providers[0].models[0].fastModel = 'fast-a';
  st.providers[0].models.find(model => model.id === 'fast-a').hiddenFastVariant = true;
  api.receive({ data: { type: 'state', state: st } });
  const rows = collect(api.byId('model-list'), 'button', node => node.className === 'link-title').map(node => node.textContent);
  assert.deepEqual(rows, ['Saved'], 'only the base row renders; the variant row is hidden');
  assert.ok(textOf(api.byId('model-list')).includes('Fast Mode: fast-a'), 'the base row subtitle names the pair');
});

test('a tier-mismatched variant row stays visible and the subtitle still names the link', async () => {
  const api = panel();
  const st = withVariantState();
  st.providers[0].models[0].fastModel = 'fast-a';
  // No hiddenFastVariant flag: the server projects it only for tier-exact
  // pairings, so a mismatched variant keeps its own editable row.
  api.receive({ data: { type: 'state', state: st } });
  const rows = collect(api.byId('model-list'), 'button', node => node.className === 'link-title').map(node => node.textContent);
  assert.deepEqual(rows, ['Saved', 'Fast A'], 'the mismatched variant row renders and stays editable');
  assert.ok(textOf(api.byId('model-list')).includes('Fast Mode: fast-a'), 'the base row subtitle still names the unrealised link');
});

test('searching the variant id surfaces its base row', async () => {
  const api = panel();
  const st = withVariantState();
  st.providers[0].models[0].fastModel = 'fast-a';
  st.providers[0].models.find(model => model.id === 'fast-a').hiddenFastVariant = true;
  api.receive({ data: { type: 'state', state: st } });
  const search = collect(api.byId('models'), 'input', node => node.attributes.type === 'search')[0];
  search.value = 'fast-a';
  search.listeners.input({ target: search });
  await settle(3);
  const rows = collect(api.byId('model-list'), 'button', node => node.className === 'link-title').map(node => node.textContent);
  assert.deepEqual(rows, ['Saved'], 'the hidden variant match surfaces the base row');
});

test('the move arrows skip hidden fast variants with a wider delta', async () => {
  const api = panel();
  const st = state();
  st.providers[0].models = [
    { id: 'aaa', label: 'Aaa', enabled: true, fastModel: 'vvv', efforts: [], contextWindow: 1, maxOutputTokens: 1 },
    { id: 'vvv', label: 'Vvv', enabled: true, hiddenFastVariant: true, efforts: [], contextWindow: 1, maxOutputTokens: 1 },
    { id: 'bbb', label: 'Bbb', enabled: true, efforts: [], contextWindow: 1, maxOutputTokens: 1 }];
  api.receive({ data: { type: 'state', state: st } });
  const up = collect(api.byId('model-list'), 'button', node => String(node.attributes['aria-label'] || '') === '上移 Bbb'
    || String(node.attributes['aria-label'] || '').includes('Bbb') && String(node.attributes['aria-label'] || '').includes('上移'))[0];
  assert.ok(up, 'the up button for B renders');
  up.listeners.click();
  await settle();
  const move = api.posts.find(message => message.type === 'moveModel');
  assert.equal(JSON.parse(JSON.stringify(move.payload)).delta, -2, 'the delta jumps over the hidden variant');
});
