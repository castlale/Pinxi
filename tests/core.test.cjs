const test = require("node:test");
const assert = require("node:assert/strict");
const core = require("../src/core.js");

const wide = { id: "wide", x: 0, y: 0, w: 1600, h: 900 };

test("proof joins merge T junctions, count repeated placements and preserve negative offsets", () => {
  const nodes = [
    { sourceId: "a", x: -800, y: -900, w: 1600, h: 900 },
    { sourceId: "b", x: -800, y: 0, w: 800, h: 800 },
    { sourceId: "b", x: 0, y: 0, w: 800, h: 800 },
  ];
  const bounds = core.getBounds(nodes);
  assert.deepEqual(core.getProofSeams(nodes, bounds, core.getExportDimensions(bounds, 50)), [
    { vertical: false, at: 450, start: 0, end: 800, maxGap: 800 },
    { vertical: true, at: 400, start: 450, end: 850, maxGap: 800 },
  ]);
});

test("proof never closes existing space or treats a corner as a shared edge", () => {
  for (const [x, y] of [[161, 0], [160, 90], [285, 35]]) {
    const nodes = [{ x: 0, y: 0, w: 160, h: 90 }, { x, y, w: 160, h: 90 }];
    const bounds = core.getBounds(nodes);
    assert.deepEqual(core.getProofSeams(nodes, bounds, core.getExportDimensions(bounds, 10)), []);
  }
  assert.deepEqual(core.getProofSeams([], null, {}), []);
});

test("partial vertical joins stay within the shared run and the narrower photo", () => {
  const nodes = [{ x: 0, y: 0, w: 80, h: 160 }, { x: 80, y: 32, w: 17, h: 56 }];
  const bounds = core.getBounds(nodes);
  assert.deepEqual(core.getProofSeams(nodes, bounds, core.getExportDimensions(bounds, 100)), [
    { vertical: true, at: 80, start: 32, end: 88, maxGap: 34 },
  ]);
});

test("bounds wrap every photo, including negative positions", () => {
  const nodes = [
    { id: "a", x: 0, y: 0, w: 1600, h: 900 },
    { id: "b", x: 0, y: 900, w: 800, h: 800 },
    { id: "c", x: 800, y: 900, w: 800, h: 800 },
    { id: "d", x: -80, y: -40, w: 100, h: 100 },
  ];
  assert.deepEqual(core.getBounds(nodes), {
    minX: -80,
    minY: -40,
    maxX: 1600,
    maxY: 1700,
    width: 1680,
    height: 1740,
  });
  assert.equal(core.getBounds([]), null);
});

test("the requested 16:9 + two 1:1 layout exports at 1600 × 1700", () => {
  const nodes = [
    { id: "wide", x: 0, y: 0, w: 1600, h: 900 },
    { id: "left", x: 0, y: 900, w: 800, h: 800 },
    { id: "right", x: 800, y: 900, w: 800, h: 800 },
  ];
  const bounds = core.getBounds(nodes);
  assert.deepEqual(core.getExportDimensions(bounds, 100), {
    width: 1600,
    height: 1700,
    ratio: 100,
  });
  assert.deepEqual(core.getExportDimensions(bounds, 90), {
    width: 1440,
    height: 1530,
    ratio: 90,
  });
  assert.deepEqual(core.getExportDimensions({ width: 15, height: 15 }, 33), {
    width: 5,
    height: 5,
    ratio: 33,
  });
  assert.throws(() => core.getExportDimensions(bounds, 0), RangeError);
  assert.throws(() => core.getExportDimensions(bounds, NaN), RangeError);
});

test("auto placement starts at the origin and then sits to the right", () => {
  const square = { width: 800, height: 800 };
  assert.deepEqual(core.findAutoPlacement(square, []), {
    x: 0,
    y: 0,
    w: 800,
    h: 800,
  });
  assert.deepEqual(core.findAutoPlacement(square, [wide]), {
    x: 1648,
    y: 0,
    w: 800,
    h: 800,
  });
});

test("hit testing prefers the topmost photo", () => {
  const top = { id: "top", x: 100, y: 100, w: 200, h: 200 };
  const bottom = { id: "bottom", x: 50, y: 50, w: 400, h: 400 };
  assert.equal(core.hitTestNodes([bottom, top], 120, 120).id, "top");
  assert.equal(core.hitTestNodes([bottom, top], 60, 60).id, "bottom");
  assert.equal(core.hitTestNodes([bottom, top], 600, 600), null);
});

test("locked corner resize is proportional and keeps the opposite corner", () => {
  const square = { x: 0, y: 0, w: 800, h: 800 };
  assert.deepEqual(core.resizeNode(square, "se", { x: 1000, y: 1000 }, true), {
    x: 0,
    y: 0,
    w: 1000,
    h: 1000,
  });
  assert.deepEqual(core.resizeNode(square, "nw", { x: -200, y: -200 }, true), {
    x: -200,
    y: -200,
    w: 1000,
    h: 1000,
  });
  const rect = { x: 100, y: 80, w: 800, h: 450 };
  const shrunk = core.resizeNode(rect, "nw", { x: 500, y: 305 }, true);
  assert.deepEqual(shrunk, { x: 500, y: 305, w: 400, h: 225 });
  assert.equal(shrunk.x + shrunk.w, rect.x + rect.w);
  assert.equal(shrunk.y + shrunk.h, rect.y + rect.h);
});

test("locked resize can never collapse below the minimum", () => {
  const rect = { x: 100, y: 80, w: 800, h: 450 };
  const tiny = core.resizeNode(rect, "se", { x: 100, y: 80 }, true, 16);
  assert.ok(tiny.w >= 16 && tiny.h >= 16);
  assert.equal(tiny.x, 100);
  assert.equal(tiny.y, 80);
  // Integer output pixels can only approximate a very small aspect ratio;
  // the value must still match the proportional result to within rounding.
  assert.ok(Math.abs(tiny.w - 800 * (16 / 450)) <= 0.5);
});

test("unlocked resize moves only the dragged corner and can change aspect", () => {
  const rect = { x: 100, y: 80, w: 800, h: 450 };
  assert.deepEqual(
    core.resizeNode(rect, "nw", { x: 400, y: 200 }, false),
    { x: 400, y: 200, w: 500, h: 330 }
  );
  const clamped = core.resizeNode(rect, "se", { x: -500, y: -500 }, false, 16);
  assert.equal(clamped.w, 16);
  assert.equal(clamped.h, 16);
  assert.equal(clamped.x, 100);
  assert.equal(clamped.y, 80);
});

test("snapping places a square under the wide photo at its left-bottom corner", () => {
  const result = core.snapPosition(
    { x: 5, y: 895, w: 800, h: 800 },
    [wide],
    8
  );
  assert.equal(result.x, 0);
  assert.equal(result.y, 900);
  const vertical = result.guides.filter((guide) => guide.axis === "x");
  const horizontal = result.guides.filter((guide) => guide.axis === "y");
  assert.ok(vertical.some((guide) => guide.position === 0));
  assert.ok(horizontal.some((guide) => guide.position === 900));
  assert.ok(vertical.some((guide) => guide.position === 800));
});

test("a square can snap to the horizontal middle of the wide photo", () => {
  const result = core.snapPosition(
    { x: 403, y: 400, w: 800, h: 800 },
    [wide],
    8
  );
  assert.equal(result.x + result.w / 2, 800);
  assert.equal(result.y, 400, "too far from any Y target: Y must stay untouched");
  assert.ok(
    result.guides.some(
      (guide) =>
        guide.axis === "x" &&
        guide.position === 800 &&
        guide.start === 0 &&
        guide.end === 1200
    )
  );
});

test("left edge of the second square snaps to the right edge of the first", () => {
  const left = { id: "left", x: 0, y: 900, w: 800, h: 800 };
  const result = core.snapPosition(
    { x: 794, y: 904, w: 800, h: 800 },
    [wide, left],
    8
  );
  assert.equal(result.x, 800);
  assert.equal(result.y, 900);
  assert.ok(
    result.guides.some(
      (guide) => guide.axis === "y" && guide.position === 900
    )
  );
});

test("far photos and zero thresholds do not magnetise", () => {
  const far = core.snapPosition(
    { x: 5000, y: 5000, w: 800, h: 800 },
    [wide],
    8
  );
  assert.equal(far.x, 5000);
  assert.equal(far.y, 5000);
  assert.equal(far.guides.length, 0);

  const zero = core.snapPosition(
    { x: 5, y: 895, w: 800, h: 800 },
    [wide],
    0
  );
  assert.equal(zero.x, 5);
  assert.equal(zero.y, 895);
});

test("overlap detection reports covered photos", () => {
  const sources = [
    { id: "a", width: 1600, height: 900 },
    { id: "b", width: 800, height: 800 },
  ];
  const clean = core.auditLayout(
    [
      { sourceId: "a", x: 0, y: 0, w: 1600, h: 900 },
      { sourceId: "b", x: 0, y: 900, w: 800, h: 800 },
    ],
    sources
  );
  assert.deepEqual(clean, {
    total: 2,
    exact: 2,
    shrunk: 0,
    enlarged: 0,
    reshaped: 0,
    overlaps: 0,
  });

  const messy = core.auditLayout(
    [
      { sourceId: "a", x: 0, y: 0, w: 800, h: 450 },
      { sourceId: "b", x: 400, y: 200, w: 900, h: 900 },
      { sourceId: "b", x: 400, y: 200, w: 800, h: 800 },
      { sourceId: "b", x: 400, y: 200, w: 900, h: 600 },
    ],
    sources
  );
  assert.equal(messy.total, 4);
  assert.equal(messy.shrunk, 1);
  assert.equal(messy.enlarged, 1);
  assert.equal(messy.exact, 1);
  assert.equal(messy.reshaped, 1);
  // All four occupy the same central area: C(4, 2) = 6 overlapping pairs.
  assert.equal(messy.overlaps, 6);
});

test("byte and percentage labels stay readable", () => {
  assert.equal(core.formatBytes(0), "0 B");
  assert.equal(core.formatBytes(1536), "1.5 KB");
  assert.equal(core.formatBytes(1048576), "1.0 MB");
  assert.equal(core.formatBytes(12582912), "12.0 MB");
  assert.equal(core.formatBytes(undefined), "—");
  assert.equal(core.formatScalePercent(800, 800), "100");
  assert.equal(core.formatScalePercent(500, 1000), "50");
  assert.equal(core.formatScalePercent(1, 1000), "0.1");
});

test("screen preview dimensions are bounded without upscaling originals", () => {
  assert.equal(core.PREVIEW_MAX_SIDE, 1280);
  assert.deepEqual(core.getPreviewDimensions(4000, 3000, core.PREVIEW_MAX_SIDE), {
    width: 1280,
    height: 960,
    scaled: true,
  });
  assert.deepEqual(core.getPreviewDimensions(800, 600, core.PREVIEW_MAX_SIDE), {
    width: 800,
    height: 600,
    scaled: false,
  });
  assert.deepEqual(core.getPreviewDimensions(37, 53, core.PREVIEW_MAX_SIDE), {
    width: 37,
    height: 53,
    scaled: false,
  });
  assert.deepEqual(core.getPreviewDimensions(3000, 1001, core.PREVIEW_MAX_SIDE), {
    width: 1280,
    height: 427,
    scaled: true,
  });
  assert.deepEqual(core.getPreviewDimensions(1920, 1080, 160), {
    width: 160,
    height: 90,
    scaled: true,
  });
  assert.deepEqual(core.getPreviewDimensions(1, 4000, 1280), {
    width: 1,
    height: 1280,
    scaled: true,
  });
  assert.throws(() => core.getPreviewDimensions(0, 100, 1280), RangeError);
});

test("locked resize restores the original photo aspect, not a previous distortion", () => {
  const distortedNode = { x: 0, y: 0, w: 1000, h: 1000 };
  const originalAspect = { width: 1920, height: 1080 };
  const restored = core.resizeNode(distortedNode, "se", { x: 1920, y: 1080 }, true, 16, originalAspect);
  assert.deepEqual(restored, { x: 0, y: 0, w: 1920, h: 1080 });
  const portrait = core.resizeNode(
    { x: 0, y: 0, w: 800, h: 1200 },
    "nw",
    { x: 300, y: 450 },
    true,
    16,
    { width: 800, height: 1200 }
  );
  assert.deepEqual(portrait, { x: 300, y: 450, w: 500, h: 750 });
  assert.equal(portrait.x + portrait.w, 800);
  assert.equal(portrait.y + portrait.h, 1200);
});

test("manual dimensions at the original ratio are not reported as reshaped", () => {
  const sources = [{ id: "hd", width: 1920, height: 1080 }];
  assert.equal(core.keepsOriginalAspect(1000, 563, 1920, 1080), true);
  assert.equal(core.keepsOriginalAspect(562, 1000, 1920, 1080), false);
  assert.equal(core.keepsOriginalAspect(1000, 562, 1920, 1080), false);
  assert.equal(core.keepsOriginalAspect(1200, 1200, 1920, 1080), false);
  const audit = core.auditLayout(
    [{ sourceId: "hd", x: 0, y: 0, w: 1000, h: 563 }],
    sources
  );
  assert.equal(audit.shrunk, 1);
  assert.equal(audit.reshaped, 0);
  const stretched = core.auditLayout(
    [{ sourceId: "hd", x: 0, y: 0, w: 1000, h: 1000 }],
    sources
  );
  assert.equal(stretched.reshaped, 1);
});

test("locked corner resize snaps to a neighbor’s midline while its top stays pinned", () => {
  const node = { id: "sq", x: 0, y: 900, w: 500, h: 500 };
  const neighbor = { id: "wide", x: 0, y: 0, w: 1600, h: 900 };
  const result = core.resizeNodeWithSnap(
    node,
    "se",
    { x: 793, y: 1693 },
    {
      lockAspect: true,
      minSize: 16,
      aspect: { width: 800, height: 800 },
      others: [neighbor],
      threshold: 8,
    }
  );
  assert.deepEqual({ x: result.x, y: result.y, w: result.w, h: result.h }, {
    x: 0,
    y: 900,
    w: 800,
    h: 800,
  });
  assert.ok(result.guides.some((guide) => guide.axis === "x" && guide.position === 800));
  assert.ok(result.guides.some((guide) => guide.axis === "y" && guide.position === 900));
});

test("locked corner resize can snap its dragged edge to a neighbor’s midline", () => {
  const neighbor = { id: "right", x: 800, y: 0, w: 800, h: 800 };
  const node = { id: "sq", x: 0, y: 900, w: 400, h: 400 };
  const near = core.resizeNodeWithSnap(
    node,
    "se",
    { x: 1193, y: 2093 },
    {
      lockAspect: true,
      minSize: 16,
      aspect: { width: 800, height: 800 },
      others: [neighbor],
      threshold: 8,
    }
  );
  assert.equal(near.x, 0);
  assert.equal(near.y, 900);
  assert.equal(near.w, 1200);
  assert.equal(near.h, 1200);
  assert.equal(near.x + near.w, 1200);
  assert.ok(near.guides.some((guide) => guide.axis === "x" && guide.position === 1200));

  const far = core.resizeNodeWithSnap(
    node,
    "se",
    { x: 1180, y: 2080 },
    {
      lockAspect: true,
      minSize: 16,
      aspect: { width: 800, height: 800 },
      others: [neighbor],
      threshold: 8,
    }
  );
  assert.equal(far.w, 1180);
  assert.equal(far.h, 1180);
  assert.equal(far.guides.length, 0);
});

test("locked non-square resize keeps the source ratio when it snaps", () => {
  const neighbor = { id: "upper", x: 0, y: 0, w: 1200, h: 900 };
  const result = core.resizeNodeWithSnap(
    { id: "hd", x: 0, y: 900, w: 800, h: 450 },
    "se",
    { x: 1195, y: 1572 },
    {
      lockAspect: true,
      minSize: 16,
      aspect: { width: 1600, height: 900 },
      others: [neighbor],
      threshold: 8,
    }
  );
  assert.equal(result.x, 0);
  assert.equal(result.y, 900);
  assert.equal(result.w, 1200);
  assert.equal(result.h, 675);
  assert.equal(core.keepsOriginalAspect(result.w, result.h, 1600, 900), true);
  assert.ok(result.guides.some((guide) => guide.axis === "x" && guide.position === 1200));
});

test("unlocked resize snaps width and height independently to neighbor edges", () => {
  const neighbor = { id: "rect", x: 0, y: 0, w: 1000, h: 700 };
  const options = {
    lockAspect: false,
    minSize: 16,
    others: [neighbor],
    threshold: 8,
  };
  const snapped = core.resizeNodeWithSnap(
    { id: "free", x: 0, y: 0, w: 800, h: 800 },
    "se",
    { x: 1005, y: 704 },
    options
  );
  assert.equal(snapped.w, 1000);
  assert.equal(snapped.h, 700);
  assert.ok(snapped.guides.some((guide) => guide.axis === "x" && guide.position === 1000));
  assert.ok(snapped.guides.some((guide) => guide.axis === "y" && guide.position === 700));

  const free = core.resizeNodeWithSnap(
    { id: "free", x: 0, y: 0, w: 800, h: 800 },
    "se",
    { x: 1010, y: 710 },
    options
  );
  assert.equal(free.w, 1010);
  assert.equal(free.h, 710);
  assert.equal(free.guides.length, 0);
});

test("north-west resize snaps while its opposite corner stays pinned", () => {
  const neighbor = { id: "fixed", x: 0, y: 0, w: 400, h: 400 };
  const result = core.resizeNodeWithSnap(
    { id: "sq", x: 400, y: 400, w: 400, h: 400 },
    "nw",
    { x: 396, y: 396 },
    {
      lockAspect: true,
      minSize: 16,
      aspect: { width: 800, height: 800 },
      others: [neighbor],
      threshold: 8,
    }
  );
  assert.equal(result.x, 400);
  assert.equal(result.y, 400);
  assert.equal(result.w, 400);
  assert.equal(result.h, 400);
  assert.equal(result.x + result.w, 800);
  assert.equal(result.y + result.h, 800);
  assert.ok(result.guides.some((guide) => guide.axis === "x" && guide.position === 400));
});

test("resize magnets can be disabled with a zero threshold or no neighbors", () => {
  const neighbor = { id: "wide", x: 0, y: 0, w: 1600, h: 900 };
  const node = { id: "sq", x: 0, y: 900, w: 500, h: 500 };
  const base = {
    lockAspect: true,
    minSize: 16,
    aspect: { width: 800, height: 800 },
    others: [neighbor],
    threshold: 0,
  };
  const free = core.resizeNodeWithSnap(node, "se", { x: 793, y: 1693 }, base);
  assert.equal(free.w, 793);
  assert.equal(free.h, 793);
  assert.deepEqual(free.guides, []);
  const alone = core.resizeNodeWithSnap(node, "se", { x: 793, y: 1693 }, { ...base, others: [], threshold: 8 });
  assert.equal(alone.w, 793);
  assert.deepEqual(alone.guides, []);
});
