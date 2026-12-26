const test = require("node:test");
const assert = require("node:assert/strict");
const { layoutByAspect, getBounds, keepsOriginalAspect, auditLayout } = require("../src/core.js");

const size = (width, height) => ({ width, height });

function checkedLayout(sizes) {
  const original = structuredClone(sizes);
  const nodes = layoutByAspect(sizes);
  assert.deepEqual(sizes, original);
  assert.deepEqual(layoutByAspect(sizes), nodes);
  assert.equal(nodes.length, sizes.length);
  for (const [i, { x, y, w, h }] of nodes.entries()) {
    const { width, height } = sizes[i];
    assert.ok([x, y, w, h].every(Number.isSafeInteger));
    assert.ok(x >= 0 && y >= 0 && w > 0 && h > 0);
    assert.ok(w <= width && h <= height);
    assert.ok(keepsOriginalAspect(w, h, width, height));
  }
  const audit = auditLayout(
    nodes.map((rect, sourceId) => ({ ...rect, sourceId })),
    sizes.map((source, id) => ({ ...source, id }))
  );
  assert.equal(audit.overlaps, 0);
  return nodes;
}

test("empty, single and invalid sources", () => {
  assert.deepEqual(layoutByAspect([]), []);
  assert.deepEqual(layoutByAspect([size(37, 53)]), [{ x: 0, y: 0, w: 37, h: 53 }]);
  for (const bad of [null, {}, 0, -1, 1.5, NaN, Infinity, "80"]) {
    assert.throws(() => layoutByAspect([size(100, 100), size(bad, 100)]), RangeError);
    assert.throws(() => layoutByAspect([size(100, bad)]), RangeError);
  }
  assert.throws(() => layoutByAspect([null]), RangeError);
  assert.throws(() => layoutByAspect(null), TypeError);
});

test("place two portraits side by side and two landscapes vertically", () => {
  const portrait = size(900, 1600);
  const landscape = size(1600, 900);
  assert.deepEqual(checkedLayout([portrait, portrait])[1], { x: 900, y: 0, w: 900, h: 1600 });
  assert.deepEqual(checkedLayout([landscape, landscape])[1], { x: 0, y: 900, w: 1600, h: 900 });
});

test("a wide photo followed by two squares fits exactly, at either resolution", () => {
  for (const scale of [1, 5]) {
    const side = 160 * scale;
    const height = 180 * scale;
    const square = size(side, side);
    assert.deepEqual(checkedLayout([size(2 * side, height), square, square]), [
      { x: 0, y: 0, w: 2 * side, h: height },
      { x: 0, y: height, w: side, h: side },
      { x: side, y: height, w: side, h: side },
    ]);
  }
});

test("regular sets form compact grids with no lost pixels", () => {
  for (const [count, width, height] of [[4, 100, 100], [30, 37, 53]]) {
    const nodes = checkedLayout(Array(count).fill(size(width, height)));
    const bounds = getBounds(nodes);
    assert.equal(bounds.width * bounds.height, count * width * height);
    assert.ok(Math.max(bounds.width / bounds.height, bounds.height / bounds.width) <= 1.25);
  }
});

test("a landscape between two squares still fits without resampling or swapping sources", () => {
  const square = size(800, 800);
  const nodes = checkedLayout([square, size(1600, 900), square]);
  assert.deepEqual(nodes.map(({ w, h }) => [w, h]), [[800, 800], [1600, 900], [800, 800]]);
  assert.equal(getBounds(nodes).width, 1600);
  assert.equal(getBounds(nodes).height, 1700);
  assert.equal(nodes[0].y, nodes[2].y);
  assert.ok(nodes[0].x < nodes[2].x);
});

test("match mixed photos without distortion, upscaling or excessive gaps", () => {
  const nodes = checkedLayout([size(1200, 1800), size(1920, 1080), size(1123, 1165), size(950, 1080)]);
  const bounds = getBounds(nodes);
  const painted = nodes.reduce((total, node) => total + node.w * node.h, 0);
  assert.ok(painted / (bounds.width * bounds.height) > 0.9);
  const unbalanced = checkedLayout([size(4000, 3000), size(37, 53)]);
  assert.equal(unbalanced[0].w, 4000);
  assert.equal(unbalanced[0].h, 3000);
});

test("handle many different ratios, including one-pixel sources", () => {
  const sizes = Array.from({ length: 120 }, (_, i) => size((i * 47) % 1200 + 1, (i * 197) % 2400 + 1));
  checkedLayout(sizes);
});
