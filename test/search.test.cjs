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
    this.classList = {
      toggle: (name, force) => {
        const names = new Set(this.className.split(' ').filter(Boolean));
        const next = force === undefined ? !names.has(name) : force;
        if (next) names.add(name); else names.delete(name);
        this.className = [...names].join(' ');
      },
      add: name => this.classList.toggle(name, true),
      remove: name => this.classList.toggle(name, false),
    };
    this.style = { setProperty: (key, value) => { this.style[key] = value; } };
  }
  createEl(tag, opts) { const el = new FakeElement(tag, opts); this.children.push(el); return el; }
  createDiv(opts) { return this.createEl('div', opts); }
  createSpan(opts) { return this.createEl('span', opts); }
  setAttribute(key, val) { this.attrs[key] = val; }
  addEventListener(type, fn) { this.events[type] = fn; }
  focus() { this.focused = true; }
  click() { this.clicked = true; this.events.click?.({ stopPropagation() {} }); }
  querySelectorAll(selector) {
    const all = this.children.flatMap(child => [child, ...child.querySelectorAll(selector)]);
    return [...new Set(all.filter(el => selector.startsWith('.') ?
      el.className.split(' ').includes(selector.slice(1)) : el.tag === selector))];
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null; }
  contains(element) { return element === this || this.children.some(el => el.contains(element)); }
  empty() { this.children.length = 0; }
}
const source = readFileSync(path.join(__dirname, '../main.js'), 'utf8');
const { CanvasTocController, searchTokens, matchesSearch, visibleOutline, foldedOutline, buildOutline, applyOutlineOrder, outlineRecords } =
  vm.runInNewContext(source + '\n;({ CanvasTocController, searchTokens, matchesSearch, visibleOutline, foldedOutline, buildOutline, applyOutlineOrder, outlineRecords });', {
    module: {},
    require: () => ({ Plugin: class {}, PluginSettingTab: class {}, Platform: { isMobile: false }, setIcon: (el, name) => el.icon = name }),
    createDiv: (opts) => new FakeElement('div', opts),
    clearTimeout() {},
  });

function setup() {
  const c = Object.assign(Object.create(CanvasTocController.prototype), {
    plugin: { settings: { minItems: 1 }, getOutline: () => null, getHiddenEntries: () => [] },
    view: { file: { path: 'Example.canvas' }, contentEl: { clientHeight: 600 } },
    doc: { activeElement: null },
    collapsed: new Set(), folded: foldedOutline([]), activeIdx: -1, hiddenCount: 0,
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
  assert.strictEqual(buttons[0], c.collapseButton);
  assert.strictEqual(buttons[1], c.searchButton);
  assert.strictEqual(buttons[2], c.pencil);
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


function nested() {
  const c = setup();
  // Render the real outline from synthetic Canvas geometry and internal headings.
  const settings = { order: 'rows', includePlainCards: true, includeHeadings: true, maxLevel: 6 };
  const nodes = [
    { type:'group', id:'z', label:'Z-value', x:0,y:0,width:500,height:800 },
    { type:'text', id:'steps', text:'# Steps\n## Calculate\n### Standard error\n## Decision', x:10,y:10,width:400,height:300 },
    { type:'text', id:'example', text:'# Examples', x:10,y:330,width:400,height:300 },
    { type:'group', id:'t', label:'T-value', x:600,y:0,width:500,height:800 },
    { type:'text', id:'tt', text:'# T exam question', x:610,y:10,width:400,height:300 },
  ];
  c.items = buildOutline({ nodes }, settings);
  c.nodes = nodes;
  c.render();
  const row = key => c.list.children.find(r => c.items[Number(r.dataset.idx)].key === key);
  const byText = text => c.items.find(entry => entry.text === text).key;
  const visible = () => c.list.children.filter(r => !r.hidden).map(r => c.items[Number(r.dataset.idx)].text);
  const click = key => row(key).querySelector('.ctoc-branch-toggle').click();
  return { c, row, byText, visible, click };
}
test('default open, independent nested disclosures, and siblings stay visible', () => {
  const { c, row, byText, visible, click } = nested();
  assert.equal(visible().length, 8);
  const key = byText('Calculate');
  assert.equal(row(key).querySelector('.ctoc-branch-toggle').attrs['aria-expanded'], 'true');
  click(key);
  assert.deepEqual(visible(), ['Z-value','Steps','Calculate','Decision','Examples','T-value','T exam question']);
  assert.equal(row(key).querySelector('.ctoc-branch-toggle').attrs['aria-expanded'], 'false');
  assert.equal(row(byText('Standard error')).querySelector('.ctoc-branch-toggle'), null);
  click('z');
  assert.deepEqual(visible(), ['Z-value','T-value','T exam question']);
  click('z');
  assert(!visible().includes('Standard error'), 'nested collapsed state survives parent fold/unfold');
  click(key);
  assert.equal(visible().length, 8);
});
test('global disclosure folds every branch then reopens even nested ones', () => {
  const { c, visible, click } = nested();
  click('z');
  c.collapseButton.click();
  assert.deepEqual(visible(), ['Z-value','T-value']);
  assert.equal(c.collapseButton.attrs['aria-label'], 'Expand all headings');
  assert.equal(c.collapseButton.icon, 'chevrons-up-down');
  assert.equal(c.rail.children.filter(tick => !tick.hidden).length, 2);
  c.collapseButton.click();
  assert.equal(visible().length, 8);
  assert.equal(c.collapsed.size, 0);
  assert.equal(c.collapseButton.attrs['aria-label'], 'Collapse all headings');
});
test('search finds folded descendants and then restores folds without changing custom ordering', () => {
  const { c, visible, click } = nested();
  const original = JSON.stringify(c.items);
  click('z');
  c.setSearchOpen(true);
  c.searchInput.value = 'Standard error';
  c.applySearchFilter();
  assert.deepEqual(visible(), ['Standard error']);
  assert.equal(c.searchStatus.textContent, '1 match');
  c.setSearchOpen(false);
  assert.deepEqual(visible(), ['Z-value','T-value','T exam question']);
  assert.equal(JSON.stringify(c.items), original);
  assert.equal(c.collapsed.has('z'), true);
});
test('rail highlight and next/previous navigation skip folded descendants', () => {
  const { c, byText, click } = nested();
  c.activeIdx = c.items.findIndex(item => item.key === byText('Standard error'));
  click('z');
  assert(c.rail.children[0].className.includes('is-active'));
  assert(c.list.children[0].className.includes('is-active'));
  const jumps = [];
  c.jump = idx => { jumps.push(c.items[idx].text); c.activeIdx = idx; };
  c.step(1);
  c.step(-1);
  assert.deepEqual(jumps, ['T-value','Z-value']);
});
test('edit mode shows folded descendants and restores folds afterward', () => {
  const { c, visible, click } = nested();
  click('z');
  c.startEditing();
  c.render();
  assert.equal(visible().length, 8);
  assert(c.collapseButton.hidden);
  assert.equal(c.collapsed.has('z'), true);
  c.editPath = null;
  c.render();
  assert.deepEqual(visible(), ['Z-value','T-value','T exam question']);
});
test('folding honors custom nesting and cannot unhide permanently hidden items', () => {
  const entries = [
    {key:'a',nodeId:'a',text:'A',kind:'card',depth:0},
    {key:'b',nodeId:'b',text:'B',kind:'card',depth:0},
    {key:'c',nodeId:'c',text:'C',kind:'card',depth:0},
  ];
  const ordered = applyOutlineOrder(entries, [{key:'a',parent:null},{key:'b',parent:'a'},{key:'c',parent:'b'}]);
  const hidden = visibleOutline(ordered, new Set(['b']));
  const view = foldedOutline(hidden, new Set(['a']));
  assert.deepEqual(Array.from(view.branches), ['a']);
  assert.deepEqual(Array.from(view.hidden), [1]);
  assert.equal(hidden[1].key, 'c');
  assert.equal(view.representative.get(1), 0);
});
test('changing Canvas paths resets folds but polling same path does not', () => {
  const { c } = nested();
  c.view.canvas = { getData: () => ({ nodes: c.nodes }) };
  Object.assign(c.plugin.settings, { order: 'rows', includePlainCards: true, includeHeadings: true, maxLevel: 6 });
  c.update = CanvasTocController.prototype.update;
  c.update();
  c.toggleBranch('z');
  assert(c.collapsed.has('z'));
  c.update();
  assert(c.collapsed.has('z'));
  c.view.file.path = 'Other.canvas';
  c.update();
  assert.equal(c.collapsed.size, 0);
  assert.equal(c.list.children.filter(r => !r.hidden).length, 8);
});
