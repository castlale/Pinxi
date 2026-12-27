/*
 * 拼汐 PINXI — canvas painting. The stage and the export both draw from the
 * same node coordinates; only the viewport zoom differs.
 */
(function (root) {
  "use strict";

  const Core = root.PinxiCore;

  const STAGE = {
    checkerDark: "#112E41",
    checkerLight: "#183B50",
    guide: "#67F1DF",
    guideGlow: "rgba(103, 241, 223, 0.68)",
    select: "#FFD166",
    handleFill: "#FFD166",
    handleStroke: "#0B2233",
  };

  function traceRounded(ctx, x, y, w, h, r) {
    const radius = Math.max(0, Math.min(r, w / 2, h / 2));
    ctx.beginPath();
    ctx.moveTo(x + radius, y);
    ctx.arcTo(x + w, y, x + w, y + h, radius);
    ctx.arcTo(x + w, y + h, x, y + h, radius);
    ctx.arcTo(x, y + h, x, y, radius);
    ctx.arcTo(x, y, x + w, y, radius);
    ctx.closePath();
  }

  function drawChecker(ctx, x, y, w, h, cell, dark, light, radius, viewport) {
    // Limit iteration, not the clip path or the grid's screen-space origin.
    const left = viewport ? Math.max(x, 0) : x;
    const top = viewport ? Math.max(y, 0) : y;
    const right = viewport ? Math.min(x + w, viewport.width) : x + w;
    const bottom = viewport ? Math.min(y + h, viewport.height) : y + h;
    if (left >= right || top >= bottom) return;

    ctx.save();
    if (radius) {
      traceRounded(ctx, x, y, w, h, radius);
      ctx.clip();
    } else {
      ctx.beginPath();
      ctx.rect(x, y, w, h);
      ctx.clip();
    }
    ctx.fillStyle = dark;
    ctx.fillRect(x, y, w, h);
    ctx.fillStyle = light;
    const startCol = Math.floor(left / cell);
    const startRow = Math.floor(top / cell);
    const endCol = Math.ceil(right / cell);
    const endRow = Math.ceil(bottom / cell);
    for (let row = startRow; row < endRow; row += 1) {
      for (let col = startCol; col < endCol; col += 1) {
        if ((row + col) % 2 === 0) continue;
        ctx.fillRect(col * cell, row * cell, cell, cell);
      }
    }
    ctx.restore();
  }

  function drawShadowedPhoto(ctx, source, sx, sy, sw, sh) {
    const preview = source.preview;
    ctx.save();
    ctx.shadowColor = "rgba(0, 9, 18, 0.52)";
    ctx.shadowBlur = Math.max(9, Math.min(36, 20 * Math.sqrt(Math.max(0.15, sh / Math.max(1, preview.height)))));
    ctx.shadowOffsetY = Math.max(4, Math.min(14, 8 * Math.sqrt(Math.max(0.15, sh / Math.max(1, preview.height)))));
    ctx.fillStyle = "#061520";
    ctx.fillRect(sx, sy, sw, sh);
    ctx.restore();
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(preview.img, 0, 0, preview.width, preview.height, sx, sy, sw, sh);
  }

  function drawDimensionPill(ctx, node, sx, sy, sw, sh, canvasW, canvasH) {
    const label = `${node.w} × ${node.h} px`;
    const font = '600 12px Bahnschrift, "Microsoft YaHei UI", sans-serif';
    ctx.save();
    ctx.font = font;
    const textW = ctx.measureText(label).width;
    const padX = 10;
    const pillW = Math.ceil(textW + padX * 2 + 14);
    const pillH = 28;
    let px = sx;
    let py = sy - pillH - 10;
    if (py < 8) py = sy + 10;
    px = Math.max(8, Math.min(px, canvasW - pillW - 8));
    py = Math.max(8, Math.min(py, canvasH - pillH - 8));

    ctx.shadowColor = "rgba(0, 8, 16, 0.35)";
    ctx.shadowBlur = 14;
    ctx.shadowOffsetY = 4;
    ctx.fillStyle = "rgba(5, 25, 38, 0.94)";
    traceRounded(ctx, px, py, pillW, pillH, 8);
    ctx.fill();
    ctx.shadowColor = "transparent";
    ctx.shadowBlur = 0;
    ctx.shadowOffsetY = 0;
    ctx.strokeStyle = "rgba(218, 243, 246, 0.18)";
    ctx.lineWidth = 1;
    ctx.stroke();
    ctx.fillStyle = STAGE.guide;
    ctx.beginPath();
    ctx.arc(px + 12, py + pillH / 2, 2.4, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = "#F2FAFA";
    ctx.textBaseline = "middle";
    ctx.textAlign = "left";
    ctx.fillText(label, px + padX + 10, py + pillH / 2 + 0.5);
    ctx.restore();
  }

  /**
   * Paint the interactive board. All state is passed in; this function never
   * mutates the document model. Coordinates are CSS pixels at ctx scale dpr.
   */
  function drawStage(ctx, options) {
    const {
      width,
      height,
      dpr,
      view,
      nodes,
      sourcesById,
      selectedId,
      guides,
    } = options;

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, height);
    const bounds = Core.getBounds(nodes);
    if (!bounds) return;

    const zoom = view.zoom;
    const boardX = view.x + bounds.minX * zoom;
    const boardY = view.y + bounds.minY * zoom;
    const boardW = bounds.width * zoom;
    const boardH = bounds.height * zoom;

    drawChecker(
      ctx,
      boardX,
      boardY,
      boardW,
      boardH,
      12,
      STAGE.checkerDark,
      STAGE.checkerLight,
      0,
      {
        // The backing store rounds to whole device pixels at fractional DPR.
        width: ctx.canvas.width / dpr,
        height: ctx.canvas.height / dpr,
      }
    );
    ctx.save();
    ctx.strokeStyle = "rgba(143, 220, 233, 0.22)";
    ctx.lineWidth = 1;
    ctx.strokeRect(boardX + 0.5, boardY + 0.5, boardW - 1, boardH - 1);
    ctx.restore();

    for (const node of nodes) {
      const source = sourcesById.get(node.sourceId);
      if (!source) continue;
      const sx = view.x + node.x * zoom;
      const sy = view.y + node.y * zoom;
      drawShadowedPhoto(ctx, source, sx, sy, node.w * zoom, node.h * zoom);
    }

    if (guides && guides.length > 0) {
      ctx.save();
      ctx.strokeStyle = STAGE.guide;
      ctx.lineWidth = 1.5;
      ctx.setLineDash([6, 5]);
      ctx.lineCap = "round";
      ctx.shadowColor = STAGE.guideGlow;
      ctx.shadowBlur = 9;
      for (const guide of guides) {
        ctx.beginPath();
        if (guide.axis === "x") {
          const gx = Math.round((view.x + guide.position * zoom) * dpr) / dpr + 0.5 / dpr;
          const y1 = view.y + guide.start * zoom - 22;
          const y2 = view.y + guide.end * zoom + 22;
          ctx.moveTo(gx, y1);
          ctx.lineTo(gx, y2);
        } else {
          const gy = Math.round((view.y + guide.position * zoom) * dpr) / dpr + 0.5 / dpr;
          const x1 = view.x + guide.start * zoom - 22;
          const x2 = view.x + guide.end * zoom + 22;
          ctx.moveTo(x1, gy);
          ctx.lineTo(x2, gy);
        }
        ctx.stroke();
      }
      ctx.restore();
    }

    const selected = selectedId ? nodes.find((node) => node.id === selectedId) : null;
    if (selected) {
      const sx = view.x + selected.x * zoom;
      const sy = view.y + selected.y * zoom;
      const sw = selected.w * zoom;
      const sh = selected.h * zoom;

      ctx.save();
      ctx.strokeStyle = "rgba(6, 22, 34, 0.68)";
      ctx.lineWidth = 4;
      ctx.strokeRect(sx, sy, sw, sh);
      ctx.strokeStyle = STAGE.select;
      ctx.lineWidth = 2;
      ctx.strokeRect(sx, sy, sw, sh);

      const half = 5;
      const corners = [
        [sx, sy],
        [sx + sw, sy],
        [sx + sw, sy + sh],
        [sx, sy + sh],
      ];
      for (const [cx, cy] of corners) {
        traceRounded(ctx, cx - half, cy - half, half * 2, half * 2, 3);
        ctx.fillStyle = STAGE.handleFill;
        ctx.fill();
        ctx.strokeStyle = STAGE.handleStroke;
        ctx.lineWidth = 2;
        ctx.stroke();
      }
      ctx.restore();
      drawDimensionPill(ctx, selected, sx, sy, sw, sh, width, height);
    }
  }

  /**
   * Draw a fit-to-frame, transparent preview of the current composition in the
   * export dialog. Returns the preview transform for tests and hit checks.
   */
  function drawBoardPreview(canvas, options) {
    const { nodes, bounds, sourcesById } = options;
    const cssW = Math.max(1, Math.round(canvas.clientWidth || 320));
    const cssH = Math.max(1, Math.round(canvas.clientHeight || 260));
    const dpr = Math.max(1, Math.min(3, root.devicePixelRatio || 1));
    if (canvas.width !== Math.round(cssW * dpr) || canvas.height !== Math.round(cssH * dpr)) {
      canvas.width = Math.round(cssW * dpr);
      canvas.height = Math.round(cssH * dpr);
    }
    const ctx = canvas.getContext("2d");
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, cssW, cssH);
    if (!bounds || !nodes.length) return null;

    const padding = 24;
    const scale = Math.min(
      (cssW - padding * 2) / bounds.width,
      (cssH - padding * 2) / bounds.height
    );
    const drawW = bounds.width * scale;
    const drawH = bounds.height * scale;
    const x0 = (cssW - drawW) / 2;
    const y0 = (cssH - drawH) / 2;

    ctx.save();
    ctx.shadowColor = "rgba(0, 8, 16, 0.55)";
    ctx.shadowBlur = 26;
    ctx.shadowOffsetY = 12;
    ctx.fillStyle = STAGE.checkerDark;
    traceRounded(ctx, x0, y0, drawW, drawH, 8);
    ctx.fill();
    ctx.restore();

    drawChecker(ctx, x0, y0, drawW, drawH, 10, STAGE.checkerDark, STAGE.checkerLight, 8);

    ctx.save();
    traceRounded(ctx, x0, y0, drawW, drawH, 8);
    ctx.clip();
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    for (const node of nodes) {
      const source = sourcesById.get(node.sourceId);
      if (!source) continue;
      const preview = source.preview;
      ctx.drawImage(
        preview.img,
        0,
        0,
        preview.width,
        preview.height,
        x0 + (node.x - bounds.minX) * scale,
        y0 + (node.y - bounds.minY) * scale,
        node.w * scale,
        node.h * scale
      );
    }
    ctx.restore();
    ctx.save();
    ctx.strokeStyle = "rgba(215, 245, 248, 0.18)";
    ctx.lineWidth = 1;
    traceRounded(ctx, x0 + 0.5, y0 + 0.5, drawW - 1, drawH - 1, 8);
    ctx.stroke();
    ctx.restore();
    return { x: x0, y: y0, width: drawW, height: drawH, scale };
  }

  function decodeOriginalForExport(blob) {
    return new Promise((resolve, reject) => {
      const objectUrl = URL.createObjectURL(blob);
      const img = new Image();
      img.decoding = "async";
      img.onload = () => {
        URL.revokeObjectURL(objectUrl);
        if (!img.naturalWidth || !img.naturalHeight) {
          img.removeAttribute("src");
          reject(new Error("原始文件没有有效的像素尺寸"));
        } else {
          resolve(img);
        }
      };
      img.onerror = () => {
        URL.revokeObjectURL(objectUrl);
        img.removeAttribute("src");
        reject(new Error("浏览器无法解码原始文件"));
      };
      img.src = objectUrl;
    });
  }

  /**
   * Export and proofing share this full-resolution compositor. Originals are
   * decoded on demand, one at a time, drawn from the original file, then
   * released. The stage never keeps these full-size decoded bitmaps around.
   */
  async function createExportCanvas(options) {
    const { width, height, bounds, nodes, sourcesById, mimeType } = options;
    if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width < 1 || height < 1) {
      throw new RangeError("导出尺寸无效");
    }
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    if (canvas.width !== width || canvas.height !== height) {
      throw new RangeError("浏览器无法分配这么大的画布");
    }
    const ctx = canvas.getContext("2d");
    if (!ctx) {
      canvas.width = 0;
      canvas.height = 0;
      throw new Error("浏览器无法创建 2D 画布");
    }
    if (mimeType === "image/jpeg") {
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(0, 0, width, height);
    }
    const scaleX = width / bounds.width;
    const scaleY = height / bounds.height;
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    let loadedId = null;
    let original = null;
    const release = () => {
      if (original) original.removeAttribute("src");
      original = null;
      loadedId = null;
    };
    try {
      for (const node of nodes) {
        const source = sourcesById.get(node.sourceId);
        if (!source) continue;
        if (!source.file) throw new Error(`找不到「${source.name}」的原始文件`);
        // Preserve layer order; reuse the decoded original only across
        // consecutive placements of the same source.
        if (loadedId !== node.sourceId) {
          release();
          try {
            original = await decodeOriginalForExport(source.file);
          } catch (error) {
            throw new Error(`无法读取「${source.name}」的原图：${error.message}`);
          }
          loadedId = node.sourceId;
        }
        const dx = (node.x - bounds.minX) * scaleX;
        const dy = (node.y - bounds.minY) * scaleY;
        const dw = node.w * scaleX;
        const dh = node.h * scaleY;
        // At 100% with untouched nodes dx/dy/dw/dh are exact integers. This
        // reads the original pixels, never the smaller on-screen preview.
        ctx.drawImage(
          original,
          0,
          0,
          original.naturalWidth,
          original.naturalHeight,
          dx,
          dy,
          dw,
          dh
        );
      }
      return canvas;
    } catch (error) {
      canvas.width = 0;
      canvas.height = 0;
      throw error;
    } finally {
      release();
    }
  }

  function canvasToBlob(canvas, mimeType, qualityPercent) {
    return new Promise((resolve, reject) => {
      const isLossy = mimeType === "image/jpeg" || mimeType === "image/webp";
      const quality = isLossy ? Core.clamp(qualityPercent / 100, 0.01, 1) : undefined;
      try {
        if (isLossy) {
          canvas.toBlob(
            (blob) => {
              if (blob) resolve(blob);
              else reject(new Error("浏览器没有返回图像数据，可能是画布太大或内存不足"));
            },
            mimeType,
            quality
          );
        } else {
          canvas.toBlob((blob) => {
            if (blob) resolve(blob);
            else reject(new Error("浏览器没有返回图像数据，可能是画布太大或内存不足"));
          }, mimeType);
        }
      } catch (error) {
        reject(error);
      }
    });
  }

  root.PinxiRender = {
    STAGE,
    traceRounded,
    drawChecker,
    drawStage,
    drawBoardPreview,
    createExportCanvas,
    canvasToBlob,
  };
})(typeof globalThis !== "undefined" ? globalThis : this);
