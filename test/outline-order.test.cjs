const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const source = readFileSync(path.join(__dirname, '../main.js'), 'utf8');
const { CanvasTocPlugin, buildOutline, outlineRecords, applyOutlineOrder, moveOutlineEntry, visibleOutline } =
  vm.runInNewContext(source + '\n;({ CanvasTocPlugin, buildOutline, outlineRecords, applyOutlineOrder, moveOutlineEntry, visibleOutline });', {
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

test('hiding a card hides all its headings but promotes separately nested cards', () => {
  const items = [
    {key:'group',nodeId:'group',kind:'group',depth:0},
    {key:'card',nodeId:'card',kind:'card',depth:1},
    {key:'h1',nodeId:'card',kind:'heading',depth:2},
    {key:'h2',nodeId:'card',kind:'heading',depth:3},
    {key:'other',nodeId:'other',kind:'card',depth:2},
  ];
  const original = portable(items);
  const hidden = new Set(['card']);
  assert.deepEqual(show(visibleOutline(items,hidden)),[['group',0],['other',1]]);
  assert.deepEqual(show(visibleOutline(items,new Set(['h1']))),[['group',0],['card',1],['h2',2],['other',2]]);
  const edit = visibleOutline(items,hidden,true);
  assert.equal(edit.length,5);
  assert.equal(edit[1].suppressed,true);
  assert.equal(edit[1].inherited,false);
  assert.equal(edit[2].inherited,true);
  assert.equal(edit[4].suppressed,undefined);
  assert.deepEqual(items,original);
  assert.equal(visibleOutline(items,new Set(['group','card','other'])).length,0);
});

test('visibility and custom ordering persist atomically per Canvas', async () => {
  let disk;
  const plugin = new CanvasTocPlugin();
  plugin.loadData = async () => disk;
  plugin.saveData = async (next) => { disk = portable(next); };
  await plugin.loadSettings();
  await Promise.all([
    plugin.setOutline('A.canvas',[{key:'x',parent:null}],new Set(['x'])),
    plugin.setOutline('B.canvas',null,new Set(['y'])),
  ]);
  await plugin.loadSettings();
  assert.deepEqual(portable(plugin.getHiddenEntries('A.canvas')),['x']);
  assert.deepEqual(portable(plugin.getHiddenEntries('B.canvas')),['y']);
  await plugin.setOutline('A.canvas',null,new Set(plugin.getHiddenEntries('A.canvas')));
  assert.equal(plugin.getOutline('A.canvas'),null);
  assert.deepEqual(portable(plugin.getHiddenEntries('A.canvas')),['x']);
  await plugin.setOutline('A.canvas',null,new Set());
  assert.deepEqual(portable(plugin.getHiddenEntries('A.canvas')),[]);
  plugin.saveData = async () => { throw Error('disk unavailable'); };
  await assert.rejects(plugin.setOutline('B.canvas',null,new Set()),/disk unavailable/);
  assert.deepEqual(portable(plugin.getHiddenEntries('B.canvas')),['y']);
});
