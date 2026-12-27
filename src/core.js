/*
 * 拼汐 PINXI — pure layout logic.
 * No DOM here: the same rules drive the canvas, the inspector and the tests.
 * Works as a classic browser script (window.PinxiCore) and as CommonJS.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.PinxiCore = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  const SOURCE_MIME = "application/x-pinxi-source";
  const MIN_NODE_SIZE = 16;
  const SNAP_THRESHOLD_SCREEN_PX = 8;
  const AXIS_STOPS = [0, 0.5, 1];
  // Screens draw this small local copy. Final export always reloads the original.
  const PREVIEW_MAX_SIDE = 1280;

  function clamp(value, low, high) {
    return Math.min(high, Math.max(low, value));
  }

  function getBounds(nodes) {
    if (!nodes || nodes.length === 0) return null;
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const node of nodes) {
      minX = Math.min(minX, node.x);
      minY = Math.min(minY, node.y);
      maxX = Math.max(maxX, node.x + node.w);
      maxY = Math.max(maxY, node.y + node.h);
    }
    return { minX, minY, maxX, maxY, width: maxX - minX, height: maxY - minY };
  }

  function getExportDimensions(bounds, ratioPercent) {
    if (!bounds) return { width: 0, height: 0, ratio: ratioPercent };
    const ratio = Number(ratioPercent);
    if (!Number.isFinite(ratio) || ratio <= 0) throw new RangeError("输出比例必须大于 0");
    return {
      width: Math.max(1, Math.round((bounds.width * ratio) / 100)),
      height: Math.max(1, Math.round((bounds.height * ratio) / 100)),
      ratio,
    };
  }

  // Identify shared edges before scaling. A gap must never turn into a
  // printable seam just because two edges round to the same output pixel.
  function getProofSeams(nodes, bounds, dims) {
    if (!bounds || nodes.length < 2) return [];
    const seams = [];
    for (const vertical of [true, false]) {
      const axis = vertical ? "x" : "y", span = vertical ? "y" : "x";
      const size = vertical ? "w" : "h", length = vertical ? "h" : "w";
      const along = vertical ? dims.height / bounds.height : dims.width / bounds.width;
      const across = vertical ? dims.width / bounds.width : dims.height / bounds.height;
      const origin = vertical ? bounds.minX : bounds.minY;
      const top = vertical ? bounds.minY : bounds.minX;
      const edges = new Map();
      for (const node of nodes) {
        if (!edges.has(node[axis])) edges.set(node[axis], []);
        edges.get(node[axis]).push(node);
      }
      const parts = [];
      for (const a of nodes) {
        const joint = a[axis] + a[size];
        for (const b of edges.get(joint) || []) {
          const start = Math.round((Math.max(a[span], b[span]) - top) * along);
          const end = Math.round((Math.min(a[span] + a[length], b[span] + b[length]) - top) * along);
          const at = Math.round((joint - origin) * across);
          const depth = Math.min(at - Math.round((a[axis] - origin) * across),
            Math.round((b[axis] + b[size] - origin) * across) - at);
          if (end > start && depth > 0) parts.push({ vertical, at, start, end, maxGap: depth * 2 });
        }
      }
      parts.sort((a, b) => a.at - b.at || a.start - b.start);
      for (const part of parts) {
        const prior = seams[seams.length - 1];
        if (prior && prior.vertical === vertical && prior.at === part.at && prior.end === part.start) {
          prior.end = part.end;
          prior.maxGap = Math.min(prior.maxGap, part.maxGap);
        } else seams.push(part);
      }
    }
    return seams.sort((a, b) => (b.end - b.start) - (a.end - a.start));
  }

  function getPreviewDimensions(width, height, maxSide) {
    const limit = maxSide == null ? PREVIEW_MAX_SIDE : maxSide;
    if (!(width > 0 && height > 0 && limit > 0)) {
      throw new RangeError("预览尺寸必须大于 0");
    }
    const scale = Math.min(1, limit / Math.max(width, height));
    return {
      width: Math.max(1, Math.round(width * scale)),
      height: Math.max(1, Math.round(height * scale)),
      scaled: scale < 1,
    };
  }

  function formatBytes(bytes) {
    if (!Number.isFinite(bytes) || bytes < 0) return "—";
    if (bytes < 1024) return `${Math.round(bytes)} B`;
    const units = ["KB", "MB", "GB", "TB"];
    let value = bytes / 1024;
    let unit = 0;
    while (value >= 1024 && unit < units.length - 1) {
      value /= 1024;
      unit += 1;
    }
    const rounded = value >= 100 ? value.toFixed(0) : value.toFixed(1);
    return `${rounded} ${units[unit]}`;
  }

  function formatScalePercent(part, whole) {
    if (!whole) return "0";
    const pct = (part / whole) * 100;
    return pct >= 10 ? pct.toFixed(0) : pct.toFixed(1);
  }

  function findAutoPlacement(source, nodes, gap) {
    const spacing = gap == null ? 48 : gap;
    const bounds = getBounds(nodes);
    if (!bounds) return { x: 0, y: 0, w: source.width, h: source.height };
    return {
      x: bounds.maxX + spacing,
      y: bounds.minY,
      w: source.width,
      h: source.height,
    };
  }

  /** Return each rectangle at its source index, even when matching similar shapes. */
  function layoutByAspect(sizes) {
    if (!Array.isArray(sizes)) throw new TypeError("需要原图尺寸数组");
    if (!sizes.length) return [];
    let sourceArea = 0;
    for (const photo of sizes) {
      if (!photo || !Number.isSafeInteger(photo.width) || !Number.isSafeInteger(photo.height) ||
          photo.width <= 0 || photo.height <= 0) {
        throw new RangeError("原图宽高必须是正整数");
      }
      sourceArea += photo.width * photo.height;
    }
    const original = packStrips(sizes, sourceArea);
    if (sizes.length < 3 || original.score >= 0.95) return original.rects;

    // Keep the user's order for close scores. Grouping similar ratios can let
    // two squares share a row even when a landscape was added between them.
    const order = sizes.map((_, i) => i).sort((a, b) =>
      sizes[b].width / sizes[b].height - sizes[a].width / sizes[a].height
    );
    if (order.every((i, index) => i === index)) return original.rects;
    const grouped = packStrips(order.map(i => sizes[i]), sourceArea);
    if (grouped.score <= original.score * 1.05) return original.rects;
    const result = new Array(sizes.length);
    order.forEach((i, index) => { result[i] = grouped.rects[index]; });
    return result;
  }

  // Transposing the same row solver also tries columns.
  function packStrips(sizes, sourceArea) {
    let bestScore = -1;
    let best;
    // Try O(sqrt(n)) strip counts per orientation instead of every partition.
    const limit = Math.min(sizes.length, Math.ceil(2 * Math.sqrt(sizes.length)));
    for (const transpose of [false, true]) {
      const photos = sizes.map(({ width, height }) =>
        transpose ? { w: height, h: width } : { w: width, h: height }
      );
      const total = photos.reduce((sum, p) => sum + p.w / p.h, 0);
      for (let count = 1; count <= limit; count++) {
        const rows = [];
        let remaining = total;
        let index = 0;
        let commonWidth = Infinity;
        for (let left = count; left > 0; left--) {
          const target = remaining / left;
          const start = index;
          let ratio = 0;
          let height = Infinity;
          while (index <= photos.length - left) {
            const photo = photos[index];
            const next = photo.w / photo.h;
            // Break at the nearest sum of aspects, reserving one photo per later row.
            if (left > 1 && index > start && ratio + next / 2 > target) break;
            ratio += next;
            height = Math.min(height, photo.h);
            index++;
          }
          rows.push({ start, end: index, ratio, height });
          remaining -= ratio;
          commonWidth = Math.min(commonWidth, height * ratio);
        }

        // If a thumbnail would shrink every other photo, allow uneven outer edges.
        for (const mode of ["native", "row", "justified"]) {
          const rects = [];
          let width = 0;
          let y = 0;
          let area = 0;
          for (const row of rows) {
            const height = mode === "justified"
              ? clamp(Math.round(commonWidth / row.ratio), 1, row.height)
              : row.height;
            let x = 0;
            let tallest = 0;
            for (let i = row.start; i < row.end; i++) {
              const p = photos[i];
              const h = mode === "native" ? p.h : height;
              const w = Math.max(1, Math.round((p.w * h) / p.h));
              rects.push(transpose ? { x: y, y: x, w: h, h: w } : { x, y, w, h });
              x += w;
              tallest = Math.max(tallest, h);
              area += w * h;
            }
            width = Math.max(width, x);
            y += tallest;
          }
          // Prefer full coverage, then compact proportions and retained resolution.
          const coverage = area / (width * y);
          const balance = Math.min(width, y) / Math.max(width, y);
          const score = coverage * Math.pow(balance, 0.3) * Math.pow(area / sourceArea, 0.15);
          if (score > bestScore) {
            bestScore = score;
            best = rects;
          }
        }
      }
    }
    return { score: bestScore, rects: best };
  }

  function hitTestNodes(nodes, boardX, boardY) {
    for (let i = nodes.length - 1; i >= 0; i -= 1) {
      const node = nodes[i];
      if (
        boardX >= node.x &&
        boardX <= node.x + node.w &&
        boardY >= node.y &&
        boardY <= node.y + node.h
      ) {
        return node;
      }
    }
    return null;
  }

  /**
   * Resize from a corner handle. The opposite corner stays put.
   * handle: one of nw, ne, sw, se.
   * pointer: board-space {x, y}.
   */
  function resizeNode(node, handle, pointer, lockAspect, minSize, aspect) {
    const minimum = minSize == null ? MIN_NODE_SIZE : minSize;
    const sx = handle.includes("e") ? 1 : -1;
    const sy = handle.includes("s") ? 1 : -1;
    const anchorX = sx > 0 ? node.x : node.x + node.w;
    const anchorY = sy > 0 ? node.y : node.y + node.h;
    const rawW = (pointer.x - anchorX) * sx;
    const rawH = (pointer.y - anchorY) * sy;
    let w;
    let h;

    if (lockAspect) {
      // The lock means the photo's own aspect ratio, not whatever shape the
      // node happened to have after an earlier unlocked edit.
      const ratioW = aspect && aspect.width > 0 ? aspect.width : node.w;
      const ratioH = aspect && aspect.height > 0 ? aspect.height : node.h;
      // Project the pointer onto the original diagonal, then require both sides
      // to clear the minimum. This gives a stable, proportional corner drag.
      const byDiagonal = (rawW * ratioW + rawH * ratioH) / (ratioW * ratioW + ratioH * ratioH);
      const minScale = Math.max(minimum / ratioW, minimum / ratioH);
      const scale = Math.max(byDiagonal, minScale);
      w = Math.round(ratioW * scale);
      h = Math.round(ratioH * scale);
      // Rounding both sides independently can produce a 1px overshoot.
      w = Math.max(minimum, w);
      h = Math.max(minimum, h);
    } else {
      w = Math.max(minimum, Math.round(rawW));
      h = Math.max(minimum, Math.round(rawH));
    }

    return {
      x: sx > 0 ? anchorX : anchorX - w,
      y: sy > 0 ? anchorY : anchorY - h,
      w,
      h,
    };
  }

  function nearSnapCandidate(candidates, reference, threshold) {
    let best = null;
    for (const value of candidates) {
      const gap = Math.abs(value - reference);
      if (gap <= threshold + 1e-6 && (!best || gap < best.gap)) {
        best = { value, gap };
      }
    }
    return best;
  }

  /**
   * Sizes that put the dragged edge or the moving midline on another photo's
   * edge/midline. East/south handles grow away from their top/left anchor.
   */
  function resizedDimensionCandidates(anchor, positive, others, axis, minimum) {
    const result = [];
    const movingStops = positive ? [1, 0.5] : [0, 0.5];
    for (const movingStop of movingStops) {
      for (const other of others) {
        const origin = axis === "x" ? other.x : other.y;
        const length = axis === "x" ? other.w : other.h;
        for (const otherStop of AXIS_STOPS) {
          const target = origin + length * otherStop;
          const size = positive
            ? (target - anchor) / movingStop
            : (anchor - target) / (1 - movingStop);
          const rounded = Math.round(size);
          if (Math.abs(size - rounded) < 1e-6 && rounded >= minimum) {
            result.push(rounded);
          }
        }
      }
    }
    return result;
  }

  /**
   * Corner resize with optional magnetic guides. In proportional mode one
   * scale drives both sides, so the nearest valid edge alignment wins.
   */
  function resizeNodeWithSnap(node, handle, pointer, options) {
    const opts = options || {};
    const minimum = opts.minSize == null ? MIN_NODE_SIZE : opts.minSize;
    const others = Array.isArray(opts.others) ? opts.others : [];
    const threshold = Math.max(0, Number(opts.threshold) || 0);
    const raw = resizeNode(
      node,
      handle,
      pointer,
      Boolean(opts.lockAspect),
      minimum,
      opts.aspect
    );
    if (!others.length || threshold <= 0) return { ...raw, guides: [] };

    const sx = handle.includes("e") ? 1 : -1;
    const sy = handle.includes("s") ? 1 : -1;
    const anchorX = sx > 0 ? raw.x : raw.x + raw.w;
    const anchorY = sy > 0 ? raw.y : raw.y + raw.h;
    const widthCandidates = resizedDimensionCandidates(anchorX, sx > 0, others, "x", minimum);
    const heightCandidates = resizedDimensionCandidates(anchorY, sy > 0, others, "y", minimum);
    let w = raw.w;
    let h = raw.h;
    let snapped = false;

    if (opts.lockAspect) {
      const ratio = opts.aspect && opts.aspect.width > 0 ? opts.aspect : node;
      let best = null;
      for (const candidateW of widthCandidates) {
        const candidateH = Math.round((candidateW * ratio.height) / ratio.width);
        if (candidateH < minimum) continue;
        const gap = Math.abs(candidateW - raw.w);
        if (gap <= threshold + 1e-6 && (!best || gap < best.gap)) {
          best = { w: candidateW, h: candidateH, gap };
        }
      }
      for (const candidateH of heightCandidates) {
        const candidateW = Math.round((candidateH * ratio.width) / ratio.height);
        if (candidateW < minimum) continue;
        const gap = Math.abs(candidateH - raw.h);
        if (gap <= threshold + 1e-6 && (!best || gap < best.gap)) {
          best = { w: candidateW, h: candidateH, gap };
        }
      }
      if (best) {
        w = best.w;
        h = best.h;
        snapped = true;
      }
    } else {
      const bestW = nearSnapCandidate(widthCandidates, raw.w, threshold);
      const bestH = nearSnapCandidate(heightCandidates, raw.h, threshold);
      if (bestW) w = bestW.value;
      if (bestH) h = bestH.value;
      snapped = Boolean(bestW || bestH);
    }

    const rect = {
      x: sx > 0 ? anchorX : anchorX - w,
      y: sy > 0 ? anchorY : anchorY - h,
      w,
      h,
    };
    return {
      ...rect,
      guides: snapped ? collectAlignmentGuides(rect, others) : [],
    };
  }

  /**
   * Integer canvas pixels can only approximate most ratios. Count a rounded
   * original ratio as proportional; an arbitrary stretch still fails.
   */
  function keepsOriginalAspect(w, h, sourceWidth, sourceHeight) {
    if (!(w > 0 && h > 0 && sourceWidth > 0 && sourceHeight > 0)) return false;
    if (w * sourceHeight === h * sourceWidth) return true;
    return (
      h === Math.max(1, Math.round((w * sourceHeight) / sourceWidth)) ||
      w === Math.max(1, Math.round((h * sourceWidth) / sourceHeight))
    );
  }

  function collectAlignmentGuides(rect, others) {
    const x = rect.x;
    const y = rect.y;
    const guides = new Map();

    for (const movingStop of AXIS_STOPS) {
      const movingMid = x + rect.w * movingStop;
      for (const other of others) {
        for (const otherStop of AXIS_STOPS) {
          const targetMid = other.x + other.w * otherStop;
          if (Math.abs(movingMid - targetMid) < 1e-6) {
            const key = `x:${movingMid}`;
            const current = guides.get(key) || {
              axis: "x",
              position: movingMid,
              start: Math.min(y, other.y),
              end: Math.max(y + rect.h, other.y + other.h),
            };
            current.start = Math.min(current.start, y, other.y);
            current.end = Math.max(current.end, y + rect.h, other.y + other.h);
            guides.set(key, current);
          }
        }
      }

      const movingMidY = y + rect.h * movingStop;
      for (const other of others) {
        for (const otherStop of AXIS_STOPS) {
          const targetMidY = other.y + other.h * otherStop;
          if (Math.abs(movingMidY - targetMidY) < 1e-6) {
            const key = `y:${movingMidY}`;
            const current = guides.get(key) || {
              axis: "y",
              position: movingMidY,
              start: Math.min(x, other.x),
              end: Math.max(x + rect.w, other.x + other.w),
            };
            current.start = Math.min(current.start, x, other.x);
            current.end = Math.max(current.end, x + rect.w, other.x + other.w);
            guides.set(key, current);
          }
        }
      }
    }
    return Array.from(guides.values());
  }

  /**
   * Snap a moving rectangle to the edges and midlines of the other photos.
   * threshold is in board pixels (screen threshold / zoom).
   * Returns integer board coordinates and the guides to draw.
   */
  function snapPosition(rect, others, threshold) {
    const limit = Math.max(0, Number(threshold) || 0);
    let bestX = null;
    let bestY = null;

    for (const movingStop of AXIS_STOPS) {
      for (const other of others) {
        for (const otherStop of AXIS_STOPS) {
          const deltaX =
            other.x + other.w * otherStop - (rect.x + rect.w * movingStop);
          const roundedX = Math.round(deltaX);
          if (
            Math.abs(deltaX) <= limit &&
            Math.abs(deltaX - roundedX) < 1e-6 &&
            (!bestX || Math.abs(deltaX) < Math.abs(bestX))
          ) {
            bestX = roundedX;
          }
          const deltaY =
            other.y + other.h * otherStop - (rect.y + rect.h * movingStop);
          const roundedY = Math.round(deltaY);
          if (
            Math.abs(deltaY) <= limit &&
            Math.abs(deltaY - roundedY) < 1e-6 &&
            (!bestY || Math.abs(deltaY) < Math.abs(bestY))
          ) {
            bestY = roundedY;
          }
        }
      }
    }

    const x = rect.x + (bestX || 0);
    const y = rect.y + (bestY || 0);
    return { x, y, w: rect.w, h: rect.h, guides: collectAlignmentGuides({ x, y, w: rect.w, h: rect.h }, others) };
  }

  /**
   * Report what 100% export will really contain. A node still at its source
   * pixel size is exact; resized nodes are resampled. Overlaps can hide pixels.
   */
  function auditLayout(nodes, sources) {
    const byId = new Map(sources.map((source) => [source.id, source]));
    const result = {
      total: nodes.length,
      exact: 0,
      shrunk: 0,
      enlarged: 0,
      reshaped: 0,
      overlaps: 0,
    };
    for (let i = 0; i < nodes.length; i += 1) {
      const node = nodes[i];
      const source = byId.get(node.sourceId);
      if (!source) continue;
      if (node.w === source.width && node.h === source.height) result.exact += 1;
      else if (keepsOriginalAspect(node.w, node.h, source.width, source.height)) {
        if (node.w < source.width) result.shrunk += 1;
        else if (node.w > source.width) result.enlarged += 1;
        else result.reshaped += 1;
      } else {
        result.reshaped += 1;
      }

      for (let j = 0; j < i; j += 1) {
        const other = nodes[j];
        if (
          node.x < other.x + other.w &&
          node.x + node.w > other.x &&
          node.y < other.y + other.h &&
          node.y + node.h > other.y
        ) {
          result.overlaps += 1;
        }
      }
    }
    return result;
  }

  return {
    SOURCE_MIME,
    MIN_NODE_SIZE,
    SNAP_THRESHOLD_SCREEN_PX,
    PREVIEW_MAX_SIDE,
    clamp,
    getBounds,
    getExportDimensions,
    getProofSeams,
    getPreviewDimensions,
    formatBytes,
    formatScalePercent,
    findAutoPlacement,
    layoutByAspect,
    hitTestNodes,
    resizeNode,
    resizeNodeWithSnap,
    keepsOriginalAspect,
    snapPosition,
    auditLayout,
  };
});
