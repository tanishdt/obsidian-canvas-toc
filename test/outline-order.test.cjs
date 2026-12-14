const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const source = readFileSync(path.join(__dirname, '../main.js'), 'utf8');
const { CanvasTocPlugin, buildOutline, outlineRecords, applyOutlineOrder, moveOutlineEntry } =
  vm.runInNewContext(source + '\n;({ CanvasTocPlugin, buildOutline, outlineRecords, applyOutlineOrder, moveOutlineEntry });', {
    module: {},
    require: () => ({ Plugin: class {}, PluginSettingTab: class {} }),
  });
const portable = (value) => JSON.parse(JSON.stringify(value));
const a = [
  { key: 'a', depth: 0 }, { key: 'aa', depth: 1 }, { key: 'aaa', depth: 2 },
  { key: 'b', depth: 0 }, { key: 'c', depth: 0 },
];
const show = (items) => portable(items.map(({ key, depth }) => [key, depth]));
const move = (items, key, target, mode) => applyOutlineOrder(items,
  moveOutlineEntry(outlineRecords(items), key, target, mode));

test('drag before or after moves the subtree without altering the default outline', () => {
  assert.deepEqual(show(move(a, 'a', 'b', 'after')), [['b', 0], ['a', 0], ['aa', 1], ['aaa', 2], ['c', 0]]);
  assert.deepEqual(show(move(a, 'c', 'a', 'before')), [['c', 0], ['a', 0], ['aa', 1], ['aaa', 2], ['b', 0]]);
  assert.equal(a[0].key, 'a');
});

test('arbitrary nested levels and moving out do not require Markdown headings', () => {
  const nested = move(a, 'b', 'aaa', 'inside');
  assert.deepEqual(show(nested), [['a', 0], ['aa', 1], ['aaa', 2], ['b', 3], ['c', 0]]);
  assert.deepEqual(show(move(nested, 'b', 'aaa', 'after')), [['a', 0], ['aa', 1], ['aaa', 2], ['b', 2], ['c', 0]]);
  assert.equal(moveOutlineEntry(outlineRecords(a), 'a', 'aaa', 'inside'), null);
  assert.equal(moveOutlineEntry(outlineRecords(a), 'a', 'a', 'before'), null);
});

test('reverses old parent relationships, handles new and missing items, rejects saved cycles', () => {
  const saved = [{ key: 'aa', parent: null }, { key: 'a', parent: 'aa' }, { key: 'b', parent: 'a' }];
  const changed = [...a.filter((x) => x.key !== 'b'), { key: 'new', depth: 0 }];
  assert.deepEqual(show(applyOutlineOrder(changed, saved)), [['aa', 0], ['a', 1], ['aaa', 1], ['c', 0], ['new', 0]]);
  const cyclic = [{ key: 'a', parent: 'b' }, { key: 'b', parent: 'a' }];
  const normalized = applyOutlineOrder(a, cyclic);
  assert.equal(normalized.length, a.length);
  assert.equal(new Set(normalized.map((r) => r.key)).size, a.length);
  assert.equal(applyOutlineOrder(a, null), a);
});

test('heading IDs survive paragraph inserts and repeated headings have distinct IDs', () => {
  const settings = { order: 'rows', includePlainCards: true, includeHeadings: true, maxLevel: 6 };
  const make = (text) => buildOutline({ nodes: [{ type: 'text', id: 'a', text, x: 0, y: 0 }] }, settings);
  const inputs = ['Card\n## Detail\n## Detail', 'Card\nmore text\n## Detail\n## Detail'];
  assert.deepEqual(portable(make(inputs[0]).map((entry) => entry.key)), portable(make(inputs[1]).map((entry) => entry.key)));
  assert.equal(new Set(make(inputs[0]).map((entry) => entry.key)).size, 3);
});

test('persisted layouts are per Canvas, reset independently, and reject failed saves', async () => {
  let data;
  const plugin = new CanvasTocPlugin();
  plugin.loadData = async () => data;
  plugin.saveData = async (next) => { data = portable(next); };
  await plugin.loadSettings();
  await Promise.all([plugin.setOutline('A.canvas', [{ key: 'a', parent: null }]),
    plugin.setOutline('B.canvas', [{ key: 'b', parent: null }])]);
  await plugin.loadSettings();
  assert.equal(plugin.getOutline('A.canvas')[0].key, 'a');
  assert.equal(plugin.getOutline('B.canvas')[0].key, 'b');
  await plugin.setOutline('A.canvas', null);
  assert.equal(plugin.getOutline('A.canvas'), null);
  plugin.saveData = async () => { throw new Error('disk unavailable'); };
  await assert.rejects(plugin.setOutline('B.canvas', null), /disk unavailable/);
  assert.equal(plugin.getOutline('B.canvas')[0].key, 'b');
});
