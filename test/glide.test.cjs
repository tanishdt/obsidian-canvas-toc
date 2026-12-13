const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const src = readFileSync(path.join(__dirname, '../main.js'), 'utf8');
const { CanvasTocController } = vm.runInNewContext(src + '\n;({ CanvasTocController });', {
  module: {},
  require: () => ({ Plugin: class {}, PluginSettingTab: class {} }),
});

function setup({ reduced = false } = {}) {
  let time = 0;
  let sequence = 0;
  const frames = new Map();
  const win = {
    matchMedia: () => ({ matches: reduced }),
    performance: { now: () => time },
    requestAnimationFrame(fn) { frames.set(++sequence, fn); return sequence; },
    cancelAnimationFrame(id) { frames.delete(id); },
  };
  const listeners = new Map();
  const canvas = {
    x: 0, y: 0, zoom: 0, tx: 0, ty: 0, tZoom: 0,
    wrapperEl: {
      addEventListener(event, callback) { listeners.set(event, callback); },
      removeEventListener(event) { listeners.delete(event); },
    },
    setViewport(x, y, zoom) { Object.assign(this, { x, y, zoom, tx: x, ty: y, tZoom: zoom }); },
  };
  const controller = Object.assign(Object.create(CanvasTocController.prototype), {
    doc: { defaultView: win }, view: { canvas, file: {} },
  });
  const move = (x, y, zoom) => {
    controller.stopGlide();
    const start = { x: canvas.x, y: canvas.y, zoom: canvas.zoom };
    Object.assign(canvas, { tx: x, ty: y, tZoom: zoom });
    controller.glideAtSameZoom(canvas, start, { x, y, zoom });
  };
  const tick = (ms) => {
    time += ms;
    const batch = [...frames.values()];
    frames.clear();
    for (const f of batch) f(time);
  };
  return { canvas, controller, frames, listeners, move, tick };
}

test('glides left and right with no change to the zoom', () => {
  const f = setup();
  for (const [to, from] of [[2000, 0], [0, 2000]]) {
    f.move(to, 0, 0);
    assert.equal(f.canvas.tx, from);
    f.tick(240);
    assert(f.canvas.x > 0 && f.canvas.x < 2000);
    assert.equal(f.canvas.zoom, 0);
    f.tick(600);
    assert.equal(f.canvas.x, to);
    assert.equal(f.frames.size, 0);
    assert.equal(f.listeners.size, 0);
  }
});

test('replaces an in-flight glide from the current position', () => {
  const f = setup();
  f.move(2000, 0, 0);
  f.tick(240);
  const x = f.canvas.x;
  f.move(-1000, 1000, 0);
  assert.equal(f.canvas.tx, x);
  assert.equal(f.frames.size, 1);
  f.tick(600);
  assert.equal(f.canvas.x, -1000);
  assert.equal(f.canvas.y, 1000);
});

test('a manual pan or an external target cancels the glide', () => {
  const f = setup();
  f.move(2000, 0, 0);
  f.tick(100);
  f.listeners.get('wheel')();
  assert.equal(f.frames.size, 0);
  f.move(2000, 0, 0);
  f.canvas.tx = 77;
  f.tick(600);
  assert.equal(f.frames.size, 0);
  assert.equal(f.canvas.tx, 77);
});

test('hands zoom changes, reduced motion and no movement to Canvas', () => {
  for (const [reduced, x, zoom] of [[false, 1500, -0.8], [true, 1500, 0], [false, 0, 0]]) {
    const f = setup({ reduced });
    f.move(x, 0, zoom);
    assert.equal(f.canvas.tx, x);
    assert.equal(f.canvas.tZoom, zoom);
    assert.equal(f.frames.size, 0);
  }
});
