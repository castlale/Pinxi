const test = require("node:test");
const assert = require("node:assert/strict");

globalThis.PinxiCore = require("../src/core.js");
require("../src/render.js");
const { STAGE, drawStage, drawChecker } = globalThis.PinxiRender;

function paint({ width = 48, height = 36, dpr = 1, x, y, w = 80, h = 80, zoom = 1 }) {
  const result = { count: 0, cells: [], clips: [] };
  const ctx = {
    canvas: { width: Math.round(width * dpr), height: Math.round(height * dpr) },
    save() {}, restore() {}, setTransform() {}, clearRect() {}, beginPath() {}, clip() {}, strokeRect() {},
    rect(...args) { result.clips.push(args); },
    fillRect(left, top, size) {
      if (this.fillStyle !== STAGE.checkerLight) return;
      result.count++;
      // Keep the trace bounded even when a regression paints millions of cells.
      if (result.count <= 10) result.cells.push([left, top, size]);
    },
  };
  drawStage(ctx, {
    width, height, dpr, view: { x, y, zoom },
    nodes: [{ x: 0, y: 0, w, h }], sourcesById: new Map(),
  });
  return result;
}

test("800% zoom draws only the 3000 light checks inside the 1200 × 720 viewport", () => {
  const result = paint({
    width: 1200, height: 720, x: -12200.5, y: -10300.5, w: 4000, h: 3000, zoom: 8,
  });
  assert.equal(result.count, 3000);
  assert.deepEqual(result.clips, [[-12200.5, -10300.5, 32000, 24000]]);
});

test("partial cells keep their screen-space phase and the original board clip", () => {
  const negative = paint({ x: -6.5, y: -11.5, w: 29, h: 36 });
  assert.deepEqual(negative.cells, [[12, 0, 12], [0, 12, 12], [12, 24, 12]]);
  assert.deepEqual(negative.clips, [[-6.5, -11.5, 29, 36]]);
  const corner = paint({ x: 30.5, y: 7.5, dpr: 2 });
  assert.deepEqual(corner.cells, [[36, 0, 12], [24, 12, 12], [36, 24, 12]]);
});

test("a board touching the viewport from outside paints no checks", () => {
  for (const [x, y] of [[-80, 0], [0, -80], [48, 0], [0, 36]]) {
    assert.equal(paint({ x, y }).count, 0);
  }
});

test("fractional DPR includes the last sliver of the rounded backing store", () => {
  // At 1.3×, 36 × 12 CSS pixels allocate 47 × 16 device pixels.
  const result = paint({ width: 36, height: 12, dpr: 1.3, x: -27.25, y: -30.125 });
  assert.deepEqual(result.cells, [[12, 0, 12], [36, 0, 12], [0, 12, 12], [24, 12, 12]]);
});

test("the rounded export preview retains its own 10 px checker and corner clip", () => {
  const radii = [];
  const cells = [];
  const ctx = {
    save() {}, restore() {}, beginPath() {}, moveTo() {}, closePath() {}, clip() {},
    arcTo(...args) { radii.push(args[4]); },
    fillRect(...args) { if (this.fillStyle === STAGE.checkerLight) cells.push(args); },
  };
  drawChecker(ctx, 4, 5, 20, 20, 10, STAGE.checkerDark, STAGE.checkerLight, 8);
  assert.deepEqual(radii, [8, 8, 8, 8]);
  assert.deepEqual(cells, [[10, 0, 10, 10], [0, 10, 10, 10], [20, 10, 10, 10], [10, 20, 10, 10]]);
});
