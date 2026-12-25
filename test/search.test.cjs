const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

class FakeElement {
  constructor(tag = 'div', opts = {}) {
    this.tag = tag;
    this.className = opts.cls || '';
    this.textContent = opts.text || '';
    this.children = [];
    this.dataset = {};
    this.attrs = {};
    this.events = {};
    this.value = '';
    this.hidden = false;
    this.classList = { toggle() {} };
  }
  createEl(tag, opts) { const el = new FakeElement(tag, opts); this.children.push(el); return el; }
  createDiv(opts) { return this.createEl('div', opts); }
  createSpan(opts) { return this.createEl('span', opts); }
  setAttribute(key, val) { this.attrs[key] = val; }
  addEventListener(type, fn) { this.events[type] = fn; }
  focus() { this.focused = true; }
  click() { this.clicked = true; this.events.click?.({ stopPropagation() {} }); }
  querySelector() { return null; }
}
const source = readFileSync(path.join(__dirname, '../main.js'), 'utf8');
const { CanvasTocController, searchTokens, matchesSearch, visibleOutline } =
  vm.runInNewContext(source + '\n;({ CanvasTocController, searchTokens, matchesSearch, visibleOutline });', {
    module: {},
    require: () => ({ Plugin: class {}, PluginSettingTab: class {}, Platform: { isMobile: false }, setIcon: (el, name) => el.icon = name }),
    createDiv: (opts) => new FakeElement('div', opts),
    clearTimeout() {},
  });

function setup() {
  const c = Object.assign(Object.create(CanvasTocController.prototype), {
    plugin: { getOutline: () => null, getHiddenEntries: () => [] },
    view: { file: { path: 'Example.canvas' } },
    searchOpen: false, editPath: null, searchPath: null,
    keepActiveVisible() {}, update() {},
  });
  c.build();
  c.items = [
    { key: 'a', nodeId: 'a', text: 'Hypothesis testing', kind: 'group', depth: 0 },
    { key: 'b', nodeId: 'b', text: 'Paired sample t-test', kind: 'card', depth: 1 },
    { key: 'c', nodeId: 'c', text: 'Variance café', kind: 'heading', depth: 1 },
  ];
  c.rows = c.items.map((_, i) => {
    const row = c.list.createDiv({});
    row.dataset.idx = String(i);
    return row;
  });
  return c;
}
test('search is immediately left of pencil and toggles a focused input', () => {
  const c = setup();
  const buttons = c.header.children[1].children;
  assert.strictEqual(buttons[0], c.searchButton);
  assert.strictEqual(buttons[1], c.pencil);
  assert.equal(c.searchButton.icon, 'search');
  assert.equal(c.searchBox.hidden, true);
  c.searchButton.click();
  assert.equal(c.searchBox.hidden, false);
  assert.equal(c.searchInput.focused, true);
  assert.equal(c.searchButton.attrs['aria-expanded'], 'true');
  assert.equal(c.open, true);
  c.searchButton.click();
  assert.equal(c.searchOpen, false);
  assert.equal(c.searchInput.value, '');
});
test('case insensitive multi-word search preserves index and order', () => {
  const c = setup();
  const original = JSON.stringify(c.items);
  c.setSearchOpen(true);
  c.searchInput.value = '  SAMPLE paired  ';
  c.searchInput.events.input();
  assert.deepEqual(c.rows.map(row => row.hidden), [true, false, true]);
  assert.deepEqual(c.rows.map(row => row.dataset.idx), ['0', '1', '2']);
  assert.equal(c.searchStatus.textContent, '1 match');
  assert.equal(JSON.stringify(c.items), original);
  c.searchInput.value = 'VARIANCE cafe';
  c.searchInput.events.input();
  assert.deepEqual(c.rows.map(row => row.hidden), [true, true, false]);
});
test('Enter jumps to the actual matching row; Escape restores all rows', () => {
  const c = setup();
  c.setSearchOpen(true);
  c.searchInput.value = 'paired';
  c.searchInput.events.input();
  const e = (key) => ({ key, preventDefault() {}, stopPropagation() {} });
  c.searchInput.events.keydown(e('Enter'));
  assert.equal(c.rows[0].clicked, undefined);
  assert.equal(c.rows[1].clicked, true);
  c.searchInput.events.keydown(e('Escape'));
  assert.equal(c.searchBox.hidden, true);
  assert.deepEqual(c.rows.map(row => row.hidden), [false, false, false]);
  assert.equal(c.searchStatus.hidden, true);
});
test('no matching entries is distinct from permanent hidden status', () => {
  const c = setup();
  c.setSearchOpen(true);
  c.searchInput.value = 'does not exist';
  c.searchInput.events.input();
  assert.deepEqual(c.rows.map(row => row.hidden), [true, true, true]);
  assert.equal(c.searchStatus.textContent, 'No matching contents');
  c.searchInput.events.keydown({ key: 'Enter', stopPropagation() {}, preventDefault() {} });
  assert(c.rows.every(row => !row.clicked));
});
test('closing TOC and entering edit mode clear transient search, never visibility', () => {
  const c = setup();
  c.setSearchOpen(true);
  c.searchInput.value = 'paired';
  c.applySearchFilter();
  c.setOpen(false);
  assert(c.rows.every(row => !row.hidden));
  c.setSearchOpen(true);
  c.searchInput.value = 'paired';
  c.applySearchFilter();
  c.startEditing();
  assert.equal(c.searchInput.value, '');
  assert.equal(c.searchOpen, false);
  assert(c.rows.every(row => !row.hidden));
  c.setSearchOpen(true);
  assert.equal(c.searchOpen, false);
  assert.equal(c.draftHidden.size, 0);
});
test('matching is performed only on rows that are already visible in normal mode', () => {
  const c = setup();
  const visible = visibleOutline(c.items, new Set(['a']));
  assert.deepEqual(Array.from(visible, item => item.key), ['b', 'c']);
  c.items = visible;
  c.list.children = c.rows = visible.map((_, i) => {
    const el = new FakeElement(); el.dataset.idx = String(i); return el;
  });
  c.setSearchOpen(true);
  c.searchInput.value = 'hypothesis';
  c.applySearchFilter();
  assert(c.rows.every(row => row.hidden));
  assert.equal(c.searchStatus.textContent, 'No matching contents');
  assert(matchesSearch('Café', searchTokens('CAFE')));
});
