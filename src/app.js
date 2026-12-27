/*
 * 拼汐 PINXI — application controller.
 * Everything is local: files are decoded with object URLs, drawn on a canvas
 * and encoded back to a Blob. There is no network code in this project.
 */
(function () {
  "use strict";

  const Core = globalThis.PinxiCore;
  const Render = globalThis.PinxiRender;
  const Samples = globalThis.PinxiSamples;
  if (!Core || !Render) {
    throw new Error("拼汐的核心脚本没有正确加载，请刷新页面重试。");
  }

  const {
    MIN_NODE_SIZE,
    SNAP_THRESHOLD_SCREEN_PX,
    PREVIEW_MAX_SIDE,
    clamp,
    getBounds,
    getExportDimensions,
    getPreviewDimensions,
    formatBytes,
    formatScalePercent,
    findAutoPlacement,
    layoutByAspect,
    hitTestNodes,
    resizeNodeWithSnap,
    keepsOriginalAspect,
    snapPosition,
    auditLayout,
  } = Core;

  const byId = (id) => document.getElementById(id);
  const $ = (selector, root) => (root || document).querySelector(selector);
  const $$ = (selector, root) => Array.from((root || document).querySelectorAll(selector));

  const MAX_HISTORY = 80;
  const MAX_ZOOM = 8;
  const MIN_ZOOM = 0.04;
  // A deliberately conservative guard. Browsers differ in real canvas limits;
  // actual allocation and encoding are still allowed to fail gracefully.
  const EXPORT_MAX_SIDE = 32767;
  const EXPORT_MAX_AREA = 268000000;
  const DEFAULT_PROJECT = "我的拼图";
  const DEFAULT_FOOTER = "拖动或缩放时按住 Alt 可暂避吸附；方向键微调 1 px，Shift + 方向键调 10 px。";
  const OVERVIEW_FOOTER = "原图只在本机保留、不上传。排图用轻量预览，校片和导出从原图绘制。";
  const HANDLE_HIT_RADIUS = 12;
  const PREVIEW_WEBP_QUALITY = 82;
  const THUMBNAIL_MAX_SIDE = 160;
  const THUMBNAIL_WEBP_QUALITY = 72;
  const FORMATS = {
    "image/png": { ext: "png", label: "PNG", mime: "image/png" },
    "image/jpeg": { ext: "jpg", label: "JPEG", mime: "image/jpeg" },
    "image/webp": { ext: "webp", label: "WebP", mime: "image/webp" },
  };

  const state = {
    nodes: [],
    sources: new Map(),
    selectedId: null,
    nextSourceId: 1,
    nextNodeId: 1,
    zoom: 1,
    panX: 0,
    panY: 0,
    viewManual: false,
    autoLayout: true,
    snapEnabled: true,
    guides: [],
    exportScale: 100,
    exporting: false,
    drawer: null,
    dragSourceId: null,
  };

  let historyStack = [];
  let historyIndex = -1;
  let gesture = null;
  let importChain = Promise.resolve();
  let samplePromise = null;
  let fileDragDepth = 0;
  let stageCtx = null;
  let stageWidth = 1;
  let stageHeight = 1;
  let stageDpr = 1;
  let resizeObserver = null;
  let previewFrame = 0;
  let lastProjectName = DEFAULT_PROJECT;

  /* ───────────────────────────── small helpers ───────────────────────────── */

  function cloneNode(node) {
    return {
      id: node.id,
      sourceId: node.sourceId,
      x: node.x,
      y: node.y,
      w: node.w,
      h: node.h,
    };
  }

  function snapshotBoard() {
    return { nodes: state.nodes.map(cloneNode), autoLayout: state.autoLayout };
  }

  function selectedNode() {
    return state.selectedId
      ? state.nodes.find((node) => node.id === state.selectedId) || null
      : null;
  }

  function isNarrow() {
    return window.matchMedia("(max-width: 1080px)").matches;
  }

  function isInteractiveTarget(target) {
    return Boolean(
      target &&
        target.closest &&
        target.closest("input, textarea, select, button, a, [contenteditable='true']")
    );
  }

  function extensionFor(name, mime) {
    const match = /\.([a-z0-9]+)$/i.exec(name || "");
    if (match) return match[1].toUpperCase();
    const tail = (mime || "").split("/")[1];
    return tail ? tail.replace(/\+.*$/, "").toUpperCase() : "图片";
  }

  function greatestCommonDivisor(a, b) {
    let x = Math.abs(Math.round(a));
    let y = Math.abs(Math.round(b));
    while (y) {
      const t = y;
      y = x % y;
      x = t;
    }
    return x || 1;
  }

  function aspectLabel(width, height) {
    const divisor = greatestCommonDivisor(width, height);
    return `${Math.round(width / divisor)}:${Math.round(height / divisor)}`;
  }

  function baseName() {
    const raw = (byId("projectName").value || "").trim();
    const safe = raw
      .replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_")
      .replace(/[. ]+$/g, "")
      .slice(0, 80);
    return safe || "拼图";
  }

  function checkedFormat() {
    const checked = $('input[name="exportFormat"]:checked');
    return FORMATS[checked ? checked.value : "image/png"] || FORMATS["image/png"];
  }

  function updateRangeFill(input) {
    if (!input) return;
    const min = Number(input.min) || 0;
    const max = Number(input.max) || 100;
    const value = Number(input.value);
    const fraction = max === min ? 0 : (value - min) / (max - min);
    input.style.setProperty("--fill", `${clamp(fraction, 0, 1) * 100}%`);
  }

  /* ───────────────────────────── toasts ───────────────────────────── */

  function showToast(message, type, duration) {
    const region = byId("toastRegion");
    if (!region) return;
    const toast = document.createElement("div");
    toast.className = `toast${type ? ` is-${type}` : ""}`;
    toast.innerHTML =
      '<svg class="icon" aria-hidden="true"><use href="#' +
      (type === "success" ? "i-check" : "i-info") +
      '"></use></svg><span></span>';
    $("span", toast).textContent = message;
    region.appendChild(toast);

    while (region.children.length > 3) {
      region.firstElementChild.remove();
    }

    const life = duration || (type === "error" ? 5600 : 3600);
    window.setTimeout(() => {
      toast.classList.add("is-leaving");
      window.setTimeout(() => toast.remove(), 260);
    }, life);
  }

  /* ───────────────────────────── history ───────────────────────────── */

  function syncHistoryUI() {
    const undo = byId("undoBtn");
    const redo = byId("redoBtn");
    if (!undo || !redo) return;
    undo.disabled = historyIndex <= 0;
    redo.disabled = historyIndex >= historyStack.length - 1;
    undo.title = undo.disabled ? "没有可撤销的操作（Ctrl + Z）" : "撤销（Ctrl + Z）";
    redo.title = redo.disabled ? "没有可重做的操作（Ctrl + Shift + Z）" : "重做（Ctrl + Shift + Z）";
  }

  function resetHistory() {
    historyStack = [snapshotBoard()];
    historyIndex = 0;
    syncHistoryUI();
  }

  function commitHistory(manualEdit = false) {
    const current = historyStack[historyIndex];
    const unchanged = current && JSON.stringify(current.nodes) === JSON.stringify(state.nodes);
    if (unchanged && current.autoLayout === state.autoLayout) {
      syncHistoryUI();
      return false;
    }
    // A click, focus change or cancelled property edit must not stop auto layout.
    if (manualEdit) state.autoLayout = false;
    historyStack = historyStack.slice(0, historyIndex + 1);
    historyStack.push(snapshotBoard());
    if (historyStack.length > MAX_HISTORY) historyStack.shift();
    historyIndex = historyStack.length - 1;
    syncHistoryUI();
    return true;
  }

  function restoreHistory(index) {
    if (index < 0 || index >= historyStack.length) return;
    const wasEmpty = state.nodes.length === 0;
    const switchingLayout = state.autoLayout !== historyStack[index].autoLayout;
    const countChanged = state.nodes.length !== historyStack[index].nodes.length;
    historyIndex = index;
    gesture = null;
    state.guides = [];
    state.nodes = historyStack[index].nodes.map(cloneNode);
    state.autoLayout = historyStack[index].autoLayout;
    if (!state.nodes.some((node) => node.id === state.selectedId)) {
      state.selectedId = null;
    }
    state.dragSourceId = null;
    renderAll();
    if (!state.nodes.length) resetEmptyView();
    else if (wasEmpty || (countChanged && (state.autoLayout || switchingLayout))) fitView();
  }

  function undo() {
    if (historyIndex <= 0) return;
    restoreHistory(historyIndex - 1);
  }

  function redo() {
    if (historyIndex >= historyStack.length - 1) return;
    restoreHistory(historyIndex + 1);
  }

  /* ───────────────────────────── stage sizing & view ───────────────────────────── */

  function resizeStageCanvas() {
    const stage = byId("stage");
    const canvas = byId("stageCanvas");
    if (!stage || !canvas) return false;
    const rect = stage.getBoundingClientRect();
    const cssW = Math.max(1, Math.round(rect.width));
    const cssH = Math.max(1, Math.round(rect.height));
    const dpr = clamp(window.devicePixelRatio || 1, 1, 3);
    if (cssW === stageWidth && cssH === stageHeight && dpr === stageDpr && stageCtx) {
      return false;
    }
    const previousW = stageWidth;
    const previousH = stageHeight;
    stageWidth = cssW;
    stageHeight = cssH;
    stageDpr = dpr;
    canvas.width = Math.max(1, Math.round(cssW * dpr));
    canvas.height = Math.max(1, Math.round(cssH * dpr));
    stageCtx = canvas.getContext("2d");

    // If the viewport changed while the board is centered manually, keep the
    // same world point at the centre of the stage.
    if (state.viewManual && (previousW !== cssW || previousH !== cssH)) {
      state.panX += (cssW - previousW) / 2;
      state.panY += (cssH - previousH) / 2;
    }
    return true;
  }

  function updateZoomUI() {
    const readout = byId("zoomReadout");
    if (!readout) return;
    const percent = Math.round(state.zoom * 100);
    readout.textContent = `${percent}%`;
    readout.title = `当前缩放 ${percent}%，点击适配全部照片`;
    readout.setAttribute("aria-label", `当前缩放 ${percent}%，点击适配全部照片`);
  }

  function resetEmptyView() {
    state.zoom = 1;
    state.panX = stageWidth / 2;
    state.panY = stageHeight / 2;
    state.viewManual = false;
    state.guides = [];
    updateZoomUI();
    renderCanvas();
  }

  function fitView() {
    resizeStageCanvas();
    const bounds = getBounds(state.nodes);
    if (!bounds) {
      resetEmptyView();
      return;
    }
    const narrow = stageWidth < 620;
    const padX = narrow ? 24 : clamp(stageWidth * 0.075, 44, 92);
    const padTop = narrow ? 72 : 84;
    const padBottom = narrow ? 100 : 82;
    const availableW = Math.max(40, stageWidth - padX * 2);
    const availableH = Math.max(40, stageHeight - padTop - padBottom);
    const zoom = clamp(
      Math.min(availableW / bounds.width, availableH / bounds.height, 1),
      MIN_ZOOM,
      1
    );
    state.zoom = zoom;
    state.panX = (stageWidth - bounds.width * zoom) / 2 - bounds.minX * zoom;
    state.panY = padTop + (availableH - bounds.height * zoom) / 2 - bounds.minY * zoom;
    state.viewManual = false;
    state.guides = [];
    updateZoomUI();
    renderCanvas();
  }

  function zoomAt(screenX, screenY, nextZoom) {
    const zoom = clamp(nextZoom, MIN_ZOOM, MAX_ZOOM);
    if (!Number.isFinite(zoom) || zoom === state.zoom) return;
    const worldX = (screenX - state.panX) / state.zoom;
    const worldY = (screenY - state.panY) / state.zoom;
    state.zoom = zoom;
    state.panX = screenX - worldX * zoom;
    state.panY = screenY - worldY * zoom;
    state.viewManual = true;
    updateZoomUI();
    renderCanvas();
  }

  function zoomBy(factor, centerX, centerY) {
    zoomAt(
      centerX == null ? stageWidth / 2 : centerX,
      centerY == null ? stageHeight / 2 : centerY,
      state.zoom * factor
    );
  }

  function screenToWorld(clientX, clientY) {
    const rect = byId("stageCanvas").getBoundingClientRect();
    return {
      x: (clientX - rect.left - state.panX) / state.zoom,
      y: (clientY - rect.top - state.panY) / state.zoom,
    };
  }

  /* ───────────────────────────── rendering ───────────────────────────── */

  function renderCanvas() {
    if (!stageCtx) return;
    Render.drawStage(stageCtx, {
      width: stageWidth,
      height: stageHeight,
      dpr: stageDpr,
      view: { zoom: state.zoom, x: state.panX, y: state.panY },
      nodes: state.nodes,
      sourcesById: state.sources,
      selectedId: state.selectedId,
      guides: state.guides,
    });
  }

  function renderOverview() {
    const bounds = getBounds(state.nodes);
    byId("overviewW").textContent = bounds ? String(bounds.width) : "—";
    byId("overviewH").textContent = bounds ? String(bounds.height) : "—";
    byId("overviewPlaced").textContent = String(state.nodes.length);
    byId("overviewSources").textContent = String(state.sources.size);
    const caption = byId("overviewCaption");
    const headLabel = $(".board-card-head span");
    const headScale = $(".board-card-head em");
    if (headScale) headScale.textContent = `${state.exportScale}%`;
    if (!bounds) {
      caption.textContent = "等照片上板后，这里会实时量出成品尺寸。";
    } else {
      caption.textContent = "包围全部照片的最小矩形 · 导出时按画布像素重绘";
    }
    if (headLabel) {
      headLabel.firstChild.textContent = bounds ? "画布边界 " : "导出边界 ";
    }
    const stageCount = byId("stageCount");
    if (stageCount) {
      stageCount.textContent = bounds
        ? `${bounds.width} × ${bounds.height} px · ${state.nodes.length} 张照片`
        : "等待第一张照片";
    }
  }

  function updateSelectedMeta(node) {
    const source = state.sources.get(node.sourceId);
    if (!source) return;
    const note = byId("scaleNote");
    const sameSize = node.w === source.width && node.h === source.height;
    const sameAspect = keepsOriginalAspect(node.w, node.h, source.width, source.height);
    note.className = "scale-note";
    if (sameSize) {
      note.textContent = "按原图像素 1:1 放置。屏幕显示轻量预览；100% 导出会读取原图，使用全部原始像素。";
    } else if (sameAspect) {
      const pct = formatScalePercent(node.w, source.width);
      if (node.w < source.width) {
        note.classList.add("is-scaled");
        note.textContent = `已按原图比例缩到 ${pct}%（${node.w} × ${node.h} px）。整数像素已取整；导出会从原图重采样，原图不改动。`;
      } else if (node.w > source.width) {
        note.classList.add("is-scaled");
        note.textContent = `已按原图比例放大到 ${pct}%（${node.w} × ${node.h} px）。放大靠重采样，不会凭空增加细节。`;
      } else {
        note.textContent = "已在该比例下重新取整到最接近的原图像素尺寸。";
      }
    } else {
      note.classList.add("is-warning");
      note.textContent = `已改为 ${aspectLabel(node.w, node.h)} 非等比形变；原图是 ${aspectLabel(source.width, source.height)}。需要保真请恢复原比例。`;
    }
  }

  function syncInspectorGeometry() {
    const node = selectedNode();
    if (!node) return;
    const fields = {
      propX: node.x,
      propY: node.y,
      propW: node.w,
      propH: node.h,
    };
    Object.keys(fields).forEach((id) => {
      const input = byId(id);
      if (document.activeElement !== input) input.value = String(fields[id]);
    });
  }

  function renderInspector() {
    const node = selectedNode();
    const overview = byId("overviewPanel");
    const selected = byId("selectedPanel");
    if (!overview || !selected) return;
    renderOverview();
    overview.hidden = Boolean(node);
    selected.hidden = !node;
    if (!node) {
      byId("inspectorTitle").textContent = "画布总览";
      byId("inspectorSubtitle").textContent = "所有照片的边界，就是导出边界";
      byId("inspectorFooterText").textContent = OVERVIEW_FOOTER;
      return;
    }
    const source = state.sources.get(node.sourceId);
    if (!source) return;
    byId("inspectorTitle").textContent = "照片属性";
    byId("inspectorSubtitle").textContent = "四角拖动缩放，数值可精确抠到 1 px";
    byId("inspectorFooterText").textContent = DEFAULT_FOOTER;
    const thumb = byId("selectedThumb");
    thumb.src = source.preview.thumbnailUrl;
    thumb.alt = source.name;
    byId("selectedName").textContent = source.name;
    byId("selectedName").title = source.name;
    byId("selectedSourceMeta").textContent = `原图 ${source.width} × ${source.height} px · ${extensionFor(source.name, source.file.type)} · ${formatBytes(source.size)} · 屏幕预览 ${source.preview.width} × ${source.preview.height} px`;
    updateSelectedMeta(node);
    syncInspectorGeometry();
    const index = state.nodes.indexOf(node);
    byId("layerUp").disabled = index === state.nodes.length - 1;
    byId("layerDown").disabled = index === 0;
    byId("removeSelected").disabled = false;
  }

  function renderStageChrome() {
    const bounds = getBounds(state.nodes);
    const empty = !state.nodes.length;
    byId("emptyState").hidden = !empty;
    $(".project-note").textContent = state.autoLayout ? "按原比例自动拼图" : "自由摆放 · A 重新拼图";
    byId("stageCount").textContent = bounds
      ? `${bounds.width} × ${bounds.height} px · ${state.nodes.length} 张照片`
      : "等待第一张照片";
    const exportButton = byId("openExport");
    exportButton.disabled = empty;
    exportButton.title = empty ? "先添加照片再导出" : "设置像素比例、编码品质并导出";
    const snap = byId("snapToggle");
    snap.setAttribute("aria-pressed", String(state.snapEnabled));
    snap.title = state.snapEnabled
      ? "吸附已开启：移动和四角缩放时，边缘、中线 8 px 内自动对齐；操作时按住 Alt 可暂避"
      : "吸附已关闭：照片可自由移动与缩放；点击重新开启";
    byId("snapLabel").textContent = state.snapEnabled ? "吸附" : "自由";
  }

  function renderTray() {
    const sources = Array.from(state.sources.values());
    byId("sourceCount").textContent = String(sources.length);
    byId("trayDetails").hidden = sources.length === 0;
    byId("trayEmpty").hidden = sources.length > 0;
    const list = byId("trayList");
    list.hidden = sources.length === 0;
    list.innerHTML = "";

    for (const source of sources) {
      const placements = state.nodes.filter((node) => node.sourceId === source.id).length;
      const item = document.createElement("div");
      item.className = "tray-item";
      item.draggable = true;
      item.dataset.sourceId = source.id;
      item.title = "拖到画布、双击或点加号放入。按住 Alt 可自由摆放";

      const thumbWrap = document.createElement("div");
      thumbWrap.className = "tray-thumb";
      const img = document.createElement("img");
      img.src = source.preview.thumbnailUrl;
      img.alt = "";
      img.draggable = false;
      thumbWrap.appendChild(img);

      const info = document.createElement("div");
      info.className = "tray-info";
      const name = document.createElement("span");
      name.className = "tray-name";
      name.textContent = source.name;
      name.title = source.name;
      const dims = document.createElement("span");
      dims.className = "tray-dims";
      dims.textContent = `${source.width} × ${source.height} px`;
      const meta = document.createElement("span");
      meta.className = "tray-meta";
      meta.textContent = `${extensionFor(source.name, source.file.type)} · ${formatBytes(source.size)}`;
      info.append(name, dims, meta);

      const flags = document.createElement("div");
      flags.className = "tray-flags";
      const badge = document.createElement("span");
      if (placements > 0) {
        badge.className = "tray-onboard";
        badge.textContent = placements > 1 ? `已上板 ×${placements}` : "已上板";
      } else {
        badge.className = "tray-onboard is-waiting";
        badge.textContent = "待放置";
      }
      const previewFlag = document.createElement("span");
      previewFlag.className = "tray-preview";
      previewFlag.textContent = `预览 ${source.preview.width}×${source.preview.height}`;
      previewFlag.title = `画布使用轻量预览（显示 ${source.preview.width} × ${source.preview.height} px）。校片和导出时读取原图。`;
      flags.append(badge, previewFlag);
      info.appendChild(flags);

      const place = document.createElement("button");
      place.type = "button";
      place.className = "tray-place";
      place.draggable = false;
      place.title = "把这张照片放到画布";
      place.setAttribute("aria-label", `把 ${source.name} 放到画布`);
      place.innerHTML = '<svg class="icon" aria-hidden="true"><use href="#i-plus"></use></svg>';

      item.append(thumbWrap, info, place);
      list.appendChild(item);
    }
  }

  function renderSnapToggle() {
    const snap = byId("snapToggle");
    snap.setAttribute("aria-pressed", String(state.snapEnabled));
    snap.title = state.snapEnabled
      ? "吸附已开启：移动和四角缩放时，边缘、中线 8 px 内自动对齐；操作时按住 Alt 可暂避"
      : "吸附已关闭：照片可自由移动与缩放；点击重新开启";
    byId("snapLabel").textContent = state.snapEnabled ? "吸附" : "自由";
  }

  function renderAll() {
    if (!state.nodes.some((node) => node.id === state.selectedId)) {
      state.selectedId = null;
    }
    renderTray();
    renderStageChrome();
    renderInspector();
    renderCanvas();
    syncHistoryUI();
  }

  /* ───────────────────────────── sources & files ───────────────────────────── */

  function looksLikeImage(file) {
    if (!file) return false;
    if ((file.type || "").startsWith("image/")) return true;
    return /\.(png|jpe?g|webp|gif|bmp|avif|svg|ico)$/i.test(file.name || "");
  }

  function decodeImageFile(file) {
    return new Promise((resolve, reject) => {
      const objectUrl = URL.createObjectURL(file);
      const img = new Image();
      img.decoding = "async";
      img.onload = () => {
        const width = img.naturalWidth;
        const height = img.naturalHeight;
        if (!width || !height) {
          URL.revokeObjectURL(objectUrl);
          reject(new Error("图片没有有效的像素尺寸"));
          return;
        }
        resolve({ img, objectUrl, width, height });
      };
      img.onerror = () => {
        URL.revokeObjectURL(objectUrl);
        reject(new Error("浏览器无法解码这张图片"));
      };
      img.src = objectUrl;
    });
  }

  function releaseDecodedOriginal(decoded) {
    if (!decoded) return;
    if (decoded.img) decoded.img.removeAttribute("src");
    if (decoded.objectUrl) URL.revokeObjectURL(decoded.objectUrl);
  }

  function disposePreview(preview) {
    if (!preview) return;
    if (preview.img && typeof preview.img.close === "function") preview.img.close();
    if (preview.objectUrl) URL.revokeObjectURL(preview.objectUrl);
    if (preview.thumbnailUrl) URL.revokeObjectURL(preview.thumbnailUrl);
  }

  function disposeSource(source) {
    if (source) disposePreview(source.preview);
  }

  async function encodePreviewCanvas(canvas, qualityPercent) {
    try {
      return await Render.canvasToBlob(canvas, "image/webp", qualityPercent);
    } catch (error) {
      // A browser without a WebP encoder still gets a small PNG preview.
      return Render.canvasToBlob(canvas, "image/png");
    }
  }

  function paintScaledCanvas(image, sourceWidth, sourceHeight, width, height) {
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    if (canvas.width !== width || canvas.height !== height) {
      throw new RangeError("浏览器无法分配预览画布");
    }
    const ctx = canvas.getContext("2d");
    if (!ctx) {
      canvas.width = 0;
      canvas.height = 0;
      throw new Error("浏览器无法创建预览画布");
    }
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(image, 0, 0, sourceWidth, sourceHeight, 0, 0, width, height);
    return canvas;
  }

  /**
   * Build two compressed local copies: at most 1280px for the stage bitmap and
   * at most 160px for tray <img> elements. Neither is ever used for export.
   */
  async function buildPreview(decoded) {
    const dims = getPreviewDimensions(decoded.width, decoded.height, PREVIEW_MAX_SIDE);
    const thumbDims = getPreviewDimensions(decoded.width, decoded.height, THUMBNAIL_MAX_SIDE);
    let canvas = null;
    let thumbCanvas = null;
    let previewBlob = null;
    let thumbnailBlob = null;
    try {
      canvas = paintScaledCanvas(decoded.img, decoded.width, decoded.height, dims.width, dims.height);
      thumbCanvas = paintScaledCanvas(
        decoded.img,
        decoded.width,
        decoded.height,
        thumbDims.width,
        thumbDims.height
      );
      previewBlob = await encodePreviewCanvas(canvas, PREVIEW_WEBP_QUALITY);
      thumbnailBlob = await encodePreviewCanvas(thumbCanvas, THUMBNAIL_WEBP_QUALITY);
    } finally {
      if (canvas) {
        canvas.width = 0;
        canvas.height = 0;
      }
      if (thumbCanvas) {
        thumbCanvas.width = 0;
        thumbCanvas.height = 0;
      }
    }

    let img = null;
    let objectUrl = null;
    if (typeof createImageBitmap === "function") {
      try {
        img = await createImageBitmap(previewBlob);
      } catch (error) {
        img = null;
      }
    }
    if (!img) {
      objectUrl = URL.createObjectURL(previewBlob);
      img = new Image();
      img.decoding = "async";
      img.src = objectUrl;
      try {
        await img.decode();
      } catch (error) {
        URL.revokeObjectURL(objectUrl);
        throw error;
      }
    }
    return {
      img,
      width: dims.width,
      height: dims.height,
      mime: previewBlob.type || "image/webp",
      size: previewBlob.size,
      objectUrl,
      thumbnailUrl: URL.createObjectURL(thumbnailBlob),
    };
  }

  async function prepareSource(file) {
    const decoded = await decodeImageFile(file);
    try {
      const preview = await buildPreview(decoded);
      return { width: decoded.width, height: decoded.height, preview };
    } finally {
      // Drop the full-resolution HTMLImageElement. Only the small previews and
      // the original File/Blob survive in state.
      releaseDecodedOriginal(decoded);
    }
  }

  function storePreparedSource(file, prepared) {
    const source = {
      id: `s${state.nextSourceId++}`,
      file,
      name: file.name || `照片 ${state.sources.size + 1}`,
      width: prepared.width,
      height: prepared.height,
      size: file.size || 0,
      preview: prepared.preview,
    };
    state.sources.set(source.id, source);
    return source;
  }

  function newNodeForSource(source, x, y, width, height) {
    return {
      id: `n${state.nextNodeId++}`,
      sourceId: source.id,
      x: Math.round(x == null ? 0 : x),
      y: Math.round(y == null ? 0 : y),
      w: Math.max(1, Math.round(width == null ? source.width : width)),
      h: Math.max(1, Math.round(height == null ? source.height : height)),
    };
  }

  function setSampleBusy(busy) {
    $$(".js-sample").forEach((button) => {
      button.disabled = busy;
    });
  }

  function setProjectName(name) {
    const input = byId("projectName");
    input.value = name;
    lastProjectName = name;
    document.title = `${name} · 拼汐 PINXI`;
    updateExportFilename();
  }

  function loadSamples() {
    if (samplePromise) return samplePromise;
    if (state.nodes.length > 0) {
      showToast("画布上已经有照片了。想重新看示例，可以先全部移除或刷新页面。");
      return Promise.resolve();
    }
    if (!Samples || typeof Samples.createSamples !== "function") {
      showToast("示例绘制脚本没有加载，仍可直接导入自己的照片。", "error");
      return Promise.resolve();
    }

    setSampleBusy(true);
    samplePromise = (async () => {
      const created = [];
      try {
        const items = await Samples.createSamples();
        for (const item of items) {
          const prepared = await prepareSource(item.file);
          created.push({ file: item.file, prepared, placement: item.placement });
        }
        if (state.nodes.length > 0) {
          created.forEach(({ prepared }) => disposePreview(prepared.preview));
          return;
        }
        const newNodes = created.map(({ file, prepared, placement }) => {
          const source = storePreparedSource(file, prepared);
          return newNodeForSource(source, placement.x, placement.y, source.width, source.height);
        });
        state.nodes = newNodes;
        state.selectedId = null;
        state.guides = [];
        const input = byId("projectName");
        if (input.value.trim() === input.defaultValue) setProjectName("潮汐组画");
        state.autoLayout = true;
        if (historyStack.length === 1 && historyStack[0].nodes.length === 0) resetHistory();
        else commitHistory();
        renderAll();
        fitView();
        if (isNarrow()) setDrawer(null);
        showToast("已铺好三联示例：上 16:9，下两张 1:1，共 1600 × 1700 px。", "success", 4600);
      } catch (error) {
        created.forEach(({ prepared }) => disposePreview(prepared.preview));
        console.error(error);
        showToast(`示例生成失败：${error.message || "未知错误"}。你仍然可以直接导入照片。`, "error", 5800);
      } finally {
        setSampleBusy(false);
        samplePromise = null;
      }
    })();
    return samplePromise;
  }

  function ingestFiles(fileList) {
    const files = Array.from(fileList || []);
    importChain = importChain
      .then(async () => {
        if (!files.length) {
          showToast("没有收到文件。可以再次选择，或把照片直接拖进窗口。", "error");
          return;
        }
        if (samplePromise) await samplePromise;
        const added = [];
        const failed = [];

        for (const file of files) {
          if (!looksLikeImage(file)) {
            failed.push({ name: file.name || "未命名文件", reason: "不是支持的图片格式" });
            continue;
          }
          try {
            const prepared = await prepareSource(file);
            added.push(storePreparedSource(file, prepared));
          } catch (error) {
            failed.push({ name: file.name || "未命名图片", reason: error.message || "读取失败" });
          }
        }

        if (added.length) {
          // Import only fills the tray. A photo touches the board and enters
          // undo history only when the user drags it or presses its + button.
          renderAll();
          if (isNarrow()) setDrawer("tray");
          const first = added[0];
          const summary =
            added.length === 1
              ? `已把「${first.name}」加入素材盒，并生成 ${first.preview.width} × ${first.preview.height} px 轻量预览；原图完整保留。`
              : `已把 ${added.length} 张照片加入素材盒，并分别生成轻量预览；原图完整保留。`;
          const next = "拖到画布或点右侧 + 开始拼。";
          if (failed.length) {
            showToast(
              `${summary}${next} 另有 ${failed.length} 个文件未能读取：${failed.map((item) => item.name).join("、")}。`,
              "error",
              7600
            );
          } else {
            showToast(`${summary}${next}`, "success", added.length === 1 ? 6000 : 5600);
          }
        } else {
          const detail = failed
            .slice(0, 3)
            .map((item) => `${item.name}（${item.reason}）`)
            .join("；");
          showToast(
            `没有照片被加入。${detail || "请选择 PNG、JPEG、WebP 等常见图片。"}${failed.length > 3 ? ` 等 ${failed.length} 个文件` : ""}`,
            "error",
            6000
          );
        }
      })
      .catch((error) => {
        console.error(error);
        showToast("读取照片时出了点问题。请再试一次，或换一张常见格式的图片。", "error", 6000);
      });
    return importChain;
  }

  /* ───────────────────────────── placement & editing ───────────────────────────── */

  function arrangeBoard() {
    // Always use original dimensions. Repeated reflow must not compound rounding.
    const layout = layoutByAspect(state.nodes.map((node) => state.sources.get(node.sourceId)));
    state.nodes.forEach((node, index) => Object.assign(node, layout[index]));
    state.autoLayout = true;
    state.guides = [];
  }

  function placeSourceById(sourceId, options) {
    const source = state.sources.get(sourceId);
    if (!source) return;
    const opts = options || {};
    const wasEmpty = state.nodes.length === 0;
    const auto = state.autoLayout && !opts.free;
    let x;
    let y;
    if (auto && !wasEmpty) {
      x = y = 0;
    } else if (opts.center) {
      x = opts.center.x - source.width / 2;
      y = opts.center.y - source.height / 2;
    } else {
      const placement = findAutoPlacement(source, state.nodes, 48);
      x = placement.x;
      y = placement.y;
    }
    const node = newNodeForSource(source, x, y);
    if (!auto && opts.center && state.snapEnabled && !opts.free) {
      const others = state.nodes.map(cloneNode);
      const snapped = snapPosition(
        { x: node.x, y: node.y, w: node.w, h: node.h },
        others,
        SNAP_THRESHOLD_SCREEN_PX / state.zoom
      );
      node.x = snapped.x;
      node.y = snapped.y;
    }
    state.nodes.push(node);
    state.autoLayout = auto;
    if (auto && !wasEmpty) arrangeBoard();
    state.selectedId = node.id;
    state.guides = [];
    commitHistory();
    renderAll();
    if ((wasEmpty && !opts.center) || (!wasEmpty && auto)) fitView();
    if (isNarrow()) setDrawer(null);
  }

  function removeSelected() {
    const node = selectedNode();
    if (!node) return;
    const index = state.nodes.indexOf(node);
    state.nodes.splice(index, 1);
    if (!state.nodes.length) state.autoLayout = true;
    else if (state.autoLayout) arrangeBoard();
    state.selectedId = null;
    state.guides = [];
    gesture = null;
    commitHistory();
    renderAll();
    if (!state.nodes.length) resetEmptyView();
    else if (state.autoLayout) fitView();
    showToast("已从画布移除。原图还在素材盒里，按 Ctrl + Z 也能撤回。");
  }

  function moveLayer(direction) {
    const node = selectedNode();
    if (!node) return;
    const from = state.nodes.indexOf(node);
    const to = from + direction;
    if (to < 0 || to >= state.nodes.length) return;
    const [moved] = state.nodes.splice(from, 1);
    state.nodes.splice(to, 0, moved);
    commitHistory(true);
    renderAll();
  }

  function editGeometryFromInput(which) {
    const node = selectedNode();
    if (!node) return;
    const field = {
      x: byId("propX"),
      y: byId("propY"),
      w: byId("propW"),
      h: byId("propH"),
    }[which];
    const raw = field.value.trim();
    if (raw === "" || raw === "-") return;
    const value = Number(raw);
    if (!Number.isFinite(value)) return;

    if (which === "x") {
      node.x = Math.round(value);
    } else if (which === "y") {
      node.y = Math.round(value);
    } else if (which === "w") {
      const width = Math.round(value);
      if (width < MIN_NODE_SIZE) return;
      const source = state.sources.get(node.sourceId);
      if (byId("lockAspect").checked && source) {
        const height = Math.max(1, Math.round((width * source.height) / source.width));
        node.w = width;
        node.h = height;
        byId("propH").value = String(height);
      } else {
        node.w = width;
      }
    } else if (which === "h") {
      const height = Math.round(value);
      if (height < MIN_NODE_SIZE) return;
      const source = state.sources.get(node.sourceId);
      if (byId("lockAspect").checked && source) {
        const width = Math.max(1, Math.round((height * source.width) / source.height));
        node.h = height;
        node.w = width;
        byId("propW").value = String(width);
      } else {
        node.h = height;
      }
    }
    state.guides = [];
    updateSelectedMeta(node);
    renderOverview();
    renderCanvas();
  }

  function finishGeometryEdit() {
    const node = selectedNode();
    if (!node) return;
    commitHistory(true);
    renderAll();
  }

  function nudgeSelected(dx, dy) {
    const node = selectedNode();
    if (!node) return;
    node.x += dx;
    node.y += dy;
    state.guides = [];
    commitHistory(true);
    renderAll();
  }

  /* ───────────────────────────── pointer interaction ───────────────────────────── */

  function cornerHandles(node) {
    const x0 = state.panX + node.x * state.zoom;
    const y0 = state.panY + node.y * state.zoom;
    const x1 = state.panX + (node.x + node.w) * state.zoom;
    const y1 = state.panY + (node.y + node.h) * state.zoom;
    return [
      { handle: "nw", x: x0, y: y0 },
      { handle: "ne", x: x1, y: y0 },
      { handle: "se", x: x1, y: y1 },
      { handle: "sw", x: x0, y: y1 },
    ];
  }

  function findHandleAt(clientX, clientY) {
    const node = selectedNode();
    if (!node) return null;
    const rect = byId("stageCanvas").getBoundingClientRect();
    const px = clientX - rect.left;
    const py = clientY - rect.top;
    let best = null;
    let bestDistance = HANDLE_HIT_RADIUS;
    for (const corner of cornerHandles(node)) {
      const distance = Math.hypot(corner.x - px, corner.y - py);
      if (distance <= bestDistance) {
        best = corner.handle;
        bestDistance = distance;
      }
    }
    return best;
  }

  function handleCursor(handle) {
    if (!handle) return "";
    return handle === "nw" || handle === "se" ? "nwse-resize" : "nesw-resize";
  }

  function releasePointerCapture(pointerId) {
    const canvas = byId("stageCanvas");
    try {
      if (canvas.hasPointerCapture(pointerId)) canvas.releasePointerCapture(pointerId);
    } catch (error) {
      /* pointer capture may already be gone after a cancelled gesture */
    }
  }

  function finishGesture(event) {
    if (!gesture) return;
    const active = gesture;
    gesture = null;
    if (event) releasePointerCapture(event.pointerId);
    const canvas = byId("stageCanvas");
    canvas.style.cursor = "";
    const snap = byId("snapToggle");
    snap.classList.remove("is-temp-off");
    state.guides = [];

    if ((active.type === "move" && active.moved) || (active.type === "resize" && active.changed)) {
      commitHistory(true);
      renderAll();
    } else {
      renderCanvas();
    }
  }

  function onPointerDown(event) {
    if (event.button !== 0 || event.isPrimary === false) return;
    const canvas = byId("stageCanvas");
    canvas.focus({ preventScroll: true });
    const world = screenToWorld(event.clientX, event.clientY);
    const wasSelected = selectedNode();
    const handle = findHandleAt(event.clientX, event.clientY);
    state.guides = [];

    if (wasSelected && handle) {
      gesture = {
        type: "resize",
        pointerId: event.pointerId,
        nodeId: wasSelected.id,
        handle,
        original: cloneNode(wasSelected),
        changed: false,
      };
      canvas.style.cursor = handleCursor(handle);
    } else {
      const hit = hitTestNodes(state.nodes, world.x, world.y);
      if (hit) {
        state.selectedId = hit.id;
        gesture = {
          type: "move",
          pointerId: event.pointerId,
          nodeId: hit.id,
          startWorld: world,
          original: cloneNode(hit),
          moved: false,
        };
        canvas.style.cursor = "grabbing";
        renderInspector();
      } else {
        state.selectedId = null;
        gesture = {
          type: "pan",
          pointerId: event.pointerId,
          startClientX: event.clientX,
          startClientY: event.clientY,
          startPanX: state.panX,
          startPanY: state.panY,
          moved: false,
        };
        canvas.style.cursor = "grabbing";
        renderInspector();
      }
    }

    try {
      canvas.setPointerCapture(event.pointerId);
    } catch (error) {
      /* pointer capture is an optimisation; window-level finish still works */
    }
    if (event.pointerType === "mouse") event.preventDefault();
    renderCanvas();
  }

  function onPointerMove(event) {
    if (!gesture) {
      if (event.pointerType === "mouse") {
        const handle = findHandleAt(event.clientX, event.clientY);
        if (handle) {
          byId("stageCanvas").style.cursor = handleCursor(handle);
        } else {
          const world = screenToWorld(event.clientX, event.clientY);
          byId("stageCanvas").style.cursor = hitTestNodes(state.nodes, world.x, world.y)
            ? "grab"
            : "default";
        }
      }
      return;
    }
    if (event.pointerId !== gesture.pointerId) return;
    event.preventDefault();

    if (gesture.type === "pan") {
      const dx = event.clientX - gesture.startClientX;
      const dy = event.clientY - gesture.startClientY;
      if (!gesture.moved && Math.hypot(dx, dy) < 3) return;
      gesture.moved = true;
      state.panX = gesture.startPanX + dx;
      state.panY = gesture.startPanY + dy;
      state.viewManual = true;
      renderCanvas();
      return;
    }

    const node = state.nodes.find((item) => item.id === gesture.nodeId);
    if (!node) {
      finishGesture(event);
      return;
    }
    const world = screenToWorld(event.clientX, event.clientY);

    if (gesture.type === "move") {
      const dx = world.x - gesture.startWorld.x;
      const dy = world.y - gesture.startWorld.y;
      if (!gesture.moved && Math.hypot(dx * state.zoom, dy * state.zoom) < 3) return;
      gesture.moved = true;
      let x = Math.round(gesture.original.x + dx);
      let y = Math.round(gesture.original.y + dy);
      const snapping = state.snapEnabled && !event.altKey;
      byId("snapToggle").classList.toggle("is-temp-off", state.snapEnabled && event.altKey);
      if (snapping) {
        const others = state.nodes
          .filter((item) => item.id !== node.id)
          .map(cloneNode);
        const snapped = snapPosition(
          { x, y, w: gesture.original.w, h: gesture.original.h },
          others,
          SNAP_THRESHOLD_SCREEN_PX / state.zoom
        );
        x = snapped.x;
        y = snapped.y;
        state.guides = snapped.guides;
      } else {
        state.guides = [];
      }
      node.x = x;
      node.y = y;
      syncInspectorGeometry();
      renderOverview();
      renderCanvas();
      return;
    }

    if (gesture.type === "resize") {
      const source = state.sources.get(node.sourceId);
      const snapping = state.snapEnabled && !event.altKey;
      byId("snapToggle").classList.toggle("is-temp-off", state.snapEnabled && event.altKey);
      const resized = resizeNodeWithSnap(
        gesture.original,
        gesture.handle,
        world,
        {
          lockAspect: byId("lockAspect").checked,
          minSize: MIN_NODE_SIZE,
          aspect: source ? { width: source.width, height: source.height } : undefined,
          others: state.nodes.filter((item) => item.id !== node.id).map(cloneNode),
          threshold: snapping ? SNAP_THRESHOLD_SCREEN_PX / state.zoom : 0,
        }
      );
      const next = {
        x: Math.round(resized.x),
        y: Math.round(resized.y),
        w: Math.round(resized.w),
        h: Math.round(resized.h),
      };
      if (
        next.x !== node.x ||
        next.y !== node.y ||
        next.w !== node.w ||
        next.h !== node.h
      ) {
        node.x = next.x;
        node.y = next.y;
        node.w = next.w;
        node.h = next.h;
        gesture.changed = true;
      }
      state.guides = resized.guides;
      syncInspectorGeometry();
      updateSelectedMeta(node);
      renderOverview();
      renderCanvas();
    }
  }

  function onPointerUp(event) {
    if (!gesture || event.pointerId !== gesture.pointerId) return;
    finishGesture(event);
  }

  function onPointerCancel(event) {
    if (!gesture || event.pointerId !== gesture.pointerId) return;
    finishGesture(event);
  }

  function onWheel(event) {
    if (!state.nodes.length) return;
    event.preventDefault();
    const rect = byId("stageCanvas").getBoundingClientRect();
    const px = event.clientX - rect.left;
    const py = event.clientY - rect.top;
    if (event.ctrlKey || event.metaKey) {
      const factor = Math.exp(-clamp(event.deltaY, -240, 240) * 0.0022);
      zoomAt(px, py, state.zoom * factor);
    } else {
      const dx = event.shiftKey && Math.abs(event.deltaX) < 0.01 ? event.deltaY : event.deltaX;
      const dy = event.shiftKey && Math.abs(event.deltaX) < 0.01 ? 0 : event.deltaY;
      state.panX -= dx;
      state.panY -= dy;
      state.viewManual = true;
      renderCanvas();
    }
  }

  /* ───────────────────────────── tray drag & external drop ───────────────────────────── */

  function clearSourceDrag() {
    state.dragSourceId = null;
    $$(".tray-item.is-dragging").forEach((item) => item.classList.remove("is-dragging"));
  }

  function onTrayDragStart(event) {
    const item = event.target.closest(".tray-item");
    if (!item) return;
    const sourceId = item.dataset.sourceId;
    if (!state.sources.has(sourceId)) {
      event.preventDefault();
      return;
    }
    state.dragSourceId = sourceId;
    if (event.dataTransfer) {
      event.dataTransfer.effectAllowed = "copy";
      event.dataTransfer.setData("text/plain", sourceId);
      event.dataTransfer.setData("application/x-pinxi-source", sourceId);
    }
    item.classList.add("is-dragging");
  }

  function onStageDragOver(event) {
    if (!state.dragSourceId) return;
    if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
    event.preventDefault();
  }

  function onStageDrop(event) {
    if (!state.dragSourceId) return;
    event.preventDefault();
    const sourceId =
      state.dragSourceId ||
      (event.dataTransfer && event.dataTransfer.getData("application/x-pinxi-source"));
    const world = screenToWorld(event.clientX, event.clientY);
    clearSourceDrag();
    if (!sourceId || !state.sources.has(sourceId)) return;
    placeSourceById(sourceId, { center: world, free: event.altKey });
    const source = state.sources.get(sourceId);
    if (state.autoLayout && state.nodes.length > 1) {
      showToast(`已按原比例拼好 ${state.nodes.length} 张照片。拖动任意照片可改为自由摆放。`);
    } else {
      showToast(`已在落点放入「${source.name}」，原图尺寸 ${source.width} × ${source.height} px。`);
    }
  }

  function hasFilePayload(event) {
    const dt = event.dataTransfer;
    if (!dt) return false;
    return Array.from(dt.types || []).includes("Files");
  }

  function onWindowDragEnter(event) {
    if (!hasFilePayload(event)) return;
    event.preventDefault();
    if (byId("proofDialog").open) return;
    fileDragDepth += 1;
    document.body.classList.add("file-dragging");
  }

  function onWindowDragOver(event) {
    if (!hasFilePayload(event)) return;
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
  }

  function onWindowDragLeave(event) {
    if (!hasFilePayload(event)) return;
    fileDragDepth = Math.max(0, fileDragDepth - 1);
    if (fileDragDepth === 0) document.body.classList.remove("file-dragging");
  }

  function onWindowDrop(event) {
    if (!hasFilePayload(event)) return;
    event.preventDefault();
    fileDragDepth = 0;
    document.body.classList.remove("file-dragging");
    if (state.exporting || byId("proofDialog").open) return;
    const files = event.dataTransfer && event.dataTransfer.files;
    if (files && files.length) ingestFiles(files);
  }

  /* ───────────────────────────── drawers ───────────────────────────── */

  function setDrawer(name) {
    state.drawer = name || null;
    document.body.classList.toggle("tray-open", state.drawer === "tray");
    document.body.classList.toggle("inspector-open", state.drawer === "inspector");
    byId("mobileScrim").hidden = !state.drawer;
    byId("mobileTrayToggle").setAttribute("aria-expanded", String(state.drawer === "tray"));
    byId("mobileInspectorToggle").setAttribute("aria-expanded", String(state.drawer === "inspector"));
  }

  function toggleDrawer(name) {
    setDrawer(state.drawer === name ? null : name);
  }

  /* ───────────────────────────── export dialog ───────────────────────────── */

  function updateExportFilename() {
    const display = byId("exportFilename");
    if (!display) return;
    display.textContent = `${baseName()}.${checkedFormat().ext}`;
  }

  function exportLimitProblem(dims) {
    if (dims.width > EXPORT_MAX_SIDE || dims.height > EXPORT_MAX_SIDE) {
      return `目标尺寸 ${dims.width} × ${dims.height} px 超过浏览器画布的保守安全上限（单边 ${EXPORT_MAX_SIDE.toLocaleString("en-US")} px）。请降低输出像素比例，或先在画板里缩小照片。`;
    }
    if (dims.width * dims.height > EXPORT_MAX_AREA) {
      return `目标画布约 ${Math.round((dims.width * dims.height) / 10000).toLocaleString("en-US")} 万像素，超过保守安全上限（2.68 亿像素）。请降低输出像素比例，避免浏览器分配画布失败或内存不足。`;
    }
    return "";
  }

  function schedulePreviewDraw() {
    if (!byId("exportDialog").open) return;
    if (previewFrame) cancelAnimationFrame(previewFrame);
    previewFrame = requestAnimationFrame(() => {
      previewFrame = 0;
      drawExportPreview();
    });
  }

  function drawExportPreview() {
    if (!byId("exportDialog").open) return;
    const bounds = getBounds(state.nodes);
    if (!bounds) return;
    Render.drawBoardPreview(byId("exportPreview"), {
      nodes: state.nodes,
      bounds,
      sourcesById: state.sources,
    });
  }

  function updateExportUI() {
    const dialog = byId("exportDialog");
    const bounds = getBounds(state.nodes);
    if (!bounds) return;
    const info = checkedFormat();
    const scaleInput = byId("pixelScale");
    const qualityInput = byId("encodeQuality");
    const scale = clamp(Number(scaleInput.value) || 100, 10, 100);
    const quality = clamp(Number(qualityInput.value) || 90, 10, 100);
    state.exportScale = scale;
    const dims = getExportDimensions(bounds, scale);
    const audit = auditLayout(state.nodes, Array.from(state.sources.values()));
    const lossy = info.mime !== "image/png";

    byId("pixelScaleOutput").textContent = `${scale}%`;
    byId("encodeQualityOutput").textContent = `${quality}%`;
    updateRangeFill(scaleInput);
    updateRangeFill(qualityInput);
    byId("previewBadge").textContent = `${scale}% 像素`;
    byId("exportDims").textContent = `${dims.width.toLocaleString("en-US")} × ${dims.height.toLocaleString("en-US")} px`;
    byId("pixelHint").textContent =
      scale === 100
        ? "按画板坐标 1:1 绘制，不缩小照片。"
        : `画板尺寸乘以 ${scale}%，各边四舍五入到整数像素；会重采样，也会改变画布面积。`;
    byId("exportFilename").textContent = `${baseName()}.${info.ext}`;

    const qualityField = byId("qualityField");
    qualityField.classList.toggle("is-disabled", !lossy);
    const qualityDisabled = !lossy || state.exporting;
    if (qualityInput.disabled !== qualityDisabled) qualityInput.disabled = qualityDisabled;
    byId("qualityHint").textContent = lossy
      ? "100% 是该编码器允许的最高品质，体积通常更大；90% 常用于画质与体积的折中。品质不等于无损。"
      : "PNG 使用无损压缩，不需要设置编码品质。";

    $$(".preset-chip").forEach((chip) => {
      const active = Number(chip.dataset.scale) === scale;
      chip.classList.toggle("is-active", active);
      chip.setAttribute("aria-pressed", String(active));
      if (chip.disabled !== state.exporting) chip.disabled = state.exporting;
    });
    $$('input[name="exportFormat"]').forEach((input) => {
      if (input.disabled !== state.exporting) input.disabled = state.exporting;
    });
    if (scaleInput.disabled !== state.exporting) scaleInput.disabled = state.exporting;

    const parts = [];
    if (audit.exact) parts.push(`${audit.exact} 张保持原图 1:1`);
    if (audit.shrunk) parts.push(`${audit.shrunk} 张等比缩小`);
    if (audit.enlarged) parts.push(`${audit.enlarged} 张等比放大`);
    if (audit.reshaped) parts.push(`${audit.reshaped} 张非等比形变`);
    if (audit.overlaps) parts.push(`${audit.overlaps} 组相互覆盖`);
    let detail = `画板 ${bounds.width} × ${bounds.height} px：${parts.join("，")}。`;
    if (scale === 100) {
      detail += `按当前画板像素直接输出为 ${dims.width} × ${dims.height} px。`;
    } else {
      detail += `再按 ${scale}% 输出为 ${dims.width} × ${dims.height} px。`;
    }
    byId("exportAuditDetail").textContent = detail;

    const warnings = [];
    if (audit.reshaped > 0) {
      warnings.push(`${audit.reshaped} 张照片的宽高比已改变；100% 像素输出不等于原始照片的保真还原。`);
    }
    if (audit.overlaps > 0) {
      warnings.push(`有 ${audit.overlaps} 组照片层叠，被盖在下面的像素不会出现在成品里。`);
    }
    if (audit.enlarged > 0) {
      warnings.push(`${audit.enlarged} 张照片被放大，重采样不会增加原图没有的细节。`);
    }
    if (scale < 100) {
      warnings.push(`输出已缩至 ${scale}%，会重采样；这不是原始像素的逐张保留。`);
    }
    if (audit.shrunk > 0 && scale === 100) {
      warnings.push(`${audit.shrunk} 张照片在画板上已缩小；导出不会恢复它们在原图中的像素。`);
    }
    const warningList = byId("exportWarnings");
    warningList.innerHTML = "";
    for (const text of warnings) {
      const item = document.createElement("li");
      item.textContent = text;
      warningList.appendChild(item);
    }

    const problem = exportLimitProblem(dims);
    const errorBox = byId("exportError");
    if (problem) {
      errorBox.textContent = problem;
      errorBox.hidden = false;
    } else {
      errorBox.textContent = "";
      errorBox.hidden = true;
    }
    const confirm = byId("confirmExport");
    byId("openProof").disabled = Boolean(problem) || state.exporting;
    if (!state.exporting) {
      confirm.disabled = Boolean(problem);
      byId("confirmExportLabel").textContent = `导出 ${info.label}`;
      byId("exportFileSize").textContent = "编码完成后显示";
      byId("closeExport").disabled = false;
      byId("cancelExport").disabled = false;
      confirm.classList.remove("is-busy");
    }
    renderOverview();
    if (dialog.open) schedulePreviewDraw();
  }

  function openExportDialog() {
    if (!state.nodes.length) {
      showToast("画布上还没有照片，先添加一张再导出。");
      return;
    }
    setDrawer(null);
    const dialog = byId("exportDialog");
    if (!dialog.open) dialog.showModal();
    updateExportUI();
    schedulePreviewDraw();
  }

  function closeExportDialog() {
    if (state.exporting) return;
    const dialog = byId("exportDialog");
    if (dialog.open) dialog.close();
  }

  function setExportBusy(busy) {
    state.exporting = busy;
    byId("openProof").disabled = busy;
    $(".export-controls").inert = busy;
    const confirm = byId("confirmExport");
    confirm.classList.toggle("is-busy", busy);
    byId("closeExport").disabled = busy;
    byId("cancelExport").disabled = busy;
    if (busy) {
      confirm.disabled = true;
      byId("confirmExportLabel").textContent = "正在拼合与编码…";
      byId("exportFileSize").textContent = "正在编码，请稍候…";
    } else {
      confirm.classList.remove("is-busy");
    }
  }

  function nextPaint() {
    return new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  }

  function downloadBlob(blob, filename) {
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = filename;
    anchor.style.display = "none";
    document.body.appendChild(anchor);
    try {
      anchor.click();
    } finally {
      anchor.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 120000);
    }
  }

  async function openProof() {
    const bounds = getBounds(state.nodes);
    if (!bounds || state.exporting || !byId("exportDialog").open) return;
    const dims = getExportDimensions(bounds, state.exportScale);
    if (exportLimitProblem(dims)) return;
    const info = checkedFormat();
    const title = baseName();
    const nodes = state.nodes.map(cloneNode);
    const { overlaps } = auditLayout(nodes, Array.from(state.sources.values()));
    const quality = Number(byId("encodeQuality").value);
    const errorBox = byId("exportError");
    errorBox.hidden = true;
    setExportBusy(true);
    byId("confirmExportLabel").textContent = "正在读取原图…";
    try {
      await nextPaint();
      const canvas = await Render.createExportCanvas({
        width: dims.width, height: dims.height, bounds, nodes, sourcesById: state.sources, mimeType: info.mime,
      });
      try {
        globalThis.PinxiProof.open({
          canvas, title, info, quality, overlaps,
          seams: overlaps ? [] : Core.getProofSeams(nodes, bounds, dims),
          save(blob) {
            const filename = `${title}.${info.ext}`;
            downloadBlob(blob, filename);
            byId("exportDialog").close();
            showToast(`已生成 ${filename} · ${dims.width} × ${dims.height} px · ${formatBytes(blob.size)}`, "success", 5200);
          },
        });
      } catch (error) {
        canvas.width = canvas.height = 0;
        throw error;
      }
    } catch (error) {
      errorBox.textContent = `无法校片：${error.message}。请尝试降低输出像素比例。`;
      errorBox.hidden = false;
    } finally {
      setExportBusy(false);
      byId("confirmExport").disabled = false;
      byId("confirmExportLabel").textContent = `导出 ${info.label}`;
      byId("exportFileSize").textContent = "编码完成后显示";
      if (!byId("proofDialog").open) byId("openProof").focus();
    }
  }

  async function confirmExport() {
    if (state.exporting) return;
    const bounds = getBounds(state.nodes);
    if (!bounds) return;
    const info = checkedFormat();
    const dims = getExportDimensions(bounds, state.exportScale);
    const errorBox = byId("exportError");
    const problem = exportLimitProblem(dims);
    if (problem) {
      errorBox.textContent = problem;
      errorBox.hidden = false;
      return;
    }
    errorBox.hidden = true;
    state.exporting = true;
    setExportBusy(true);
    try {
      await nextPaint();
      const quality = Number(byId("encodeQuality").value) || 90;
      const canvas = await Render.createExportCanvas({
        width: dims.width,
        height: dims.height,
        bounds,
        nodes: state.nodes.map(cloneNode),
        sourcesById: state.sources,
        mimeType: info.mime,
      });
      let blob;
      try {
        blob = await Render.canvasToBlob(
          canvas,
          info.mime,
          info.mime === "image/png" ? undefined : quality
        );
      } finally {
        // Release the backing store as soon as encoding is done. The Blob owns
        // its own encoded bytes, so the canvas is no longer needed afterwards.
        canvas.width = 0;
        canvas.height = 0;
      }
      if (!blob) throw new Error("浏览器没有返回图像数据");
      const filename = `${baseName()}.${info.ext}`;
      downloadBlob(blob, filename);
      state.exporting = false;
      setExportBusy(false);
      byId("exportFileSize").textContent = formatBytes(blob.size);
      byId("exportDialog").close();
      showToast(
        `已生成 ${filename}：${dims.width} × ${dims.height} px，${formatBytes(blob.size)}。请到浏览器下载目录查收。`,
        "success",
        5200
      );
    } catch (error) {
      console.error(error);
      state.exporting = false;
      setExportBusy(false);
      updateExportUI();
      byId("exportFileSize").textContent = "未能生成";
      let message = error && error.message ? error.message : "未知错误";
      if (/memory|allocat|too large|尺寸|画布|图像数据/i.test(message)) {
        message = `浏览器未能分配或编码 ${dims.width} × ${dims.height} px 的画布。请降低输出像素比例，或换更小的拼图后重试。原始错误：${message}`;
      }
      errorBox.textContent = `导出失败：${message}`;
      errorBox.hidden = false;
    }
  }

  /* ───────────────────────────── event wiring ───────────────────────────── */

  function wireEvents() {
    const trayDetails = byId("trayDetails");
    trayDetails.addEventListener("click", () => {
      const compact = byId("trayList").classList.toggle("is-compact");
      trayDetails.setAttribute("aria-expanded", String(!compact));
      trayDetails.setAttribute("aria-label", compact ? "展开素材详情" : "收起素材详情");
      $("span", trayDetails).textContent = compact ? "详情" : "收起";
    });

    window.addEventListener("resize", () => {
      const changed = resizeStageCanvas();
      if (changed) {
        if (!state.nodes.length) resetEmptyView();
        else if (!state.viewManual) fitView();
        else {
          updateZoomUI();
          renderCanvas();
        }
      }
      if (byId("exportDialog").open) schedulePreviewDraw();
    });

    if (typeof ResizeObserver === "function") {
      resizeObserver = new ResizeObserver(() => {
        const changed = resizeStageCanvas();
        if (!changed) return;
        if (!state.nodes.length) resetEmptyView();
        else if (!state.viewManual) fitView();
        else {
          updateZoomUI();
          renderCanvas();
        }
      });
      resizeObserver.observe(byId("stage"));
    }
    if (window.matchMedia) {
      const mq = window.matchMedia("(max-width: 1080px)");
      const onChange = (event) => {
        if (!event.matches) setDrawer(null);
      };
      if (mq.addEventListener) mq.addEventListener("change", onChange);
    }

    // File pickers
    $$(".js-add-photo").forEach((button) => {
      button.addEventListener("click", () => {
        byId("fileInput").click();
      });
    });
    byId("fileInput").addEventListener("change", (event) => {
      const files = Array.from(event.target.files || []);
      event.target.value = "";
      if (files.length) ingestFiles(files);
    });
    $$(".js-sample").forEach((button) => {
      button.addEventListener("click", () => loadSamples());
    });

    // Top bar
    const nameInput = byId("projectName");
    nameInput.addEventListener("input", () => {
      const value = nameInput.value.trim();
      if (value) lastProjectName = value;
      document.title = `${value || DEFAULT_PROJECT} · 拼汐 PINXI`;
      updateExportFilename();
    });
    nameInput.addEventListener("blur", () => {
      if (!nameInput.value.trim()) nameInput.value = lastProjectName || DEFAULT_PROJECT;
      document.title = `${nameInput.value.trim()} · 拼汐 PINXI`;
      updateExportFilename();
    });
    nameInput.addEventListener("keydown", (event) => {
      if (event.key === "Enter") nameInput.blur();
    });
    byId("undoBtn").addEventListener("click", undo);
    byId("redoBtn").addEventListener("click", redo);
    byId("openExport").addEventListener("click", openExportDialog);
    byId("openProof").addEventListener("click", openProof);
    byId("proofDialog").addEventListener("close", () => {
      if (byId("exportDialog").open) byId("openProof").focus();
      else byId("openExport").focus();
    });

    // Tray
    const trayList = byId("trayList");
    trayList.addEventListener("dragstart", onTrayDragStart);
    trayList.addEventListener("dragend", clearSourceDrag);
    trayList.addEventListener("click", (event) => {
      const button = event.target.closest(".tray-place");
      if (!button) return;
      const item = button.closest(".tray-item");
      if (item) placeSourceById(item.dataset.sourceId, { free: event.altKey });
    });
    trayList.addEventListener("dblclick", (event) => {
      if (event.target.closest(".tray-place")) return;
      const item = event.target.closest(".tray-item");
      if (item) placeSourceById(item.dataset.sourceId, { free: event.altKey });
    });
    byId("stage").addEventListener("dragover", onStageDragOver);
    byId("stage").addEventListener("drop", onStageDrop);

    // Canvas pointers, wheel
    const canvas = byId("stageCanvas");
    canvas.addEventListener("pointerdown", onPointerDown);
    canvas.addEventListener("pointermove", onPointerMove);
    canvas.addEventListener("pointerup", onPointerUp);
    canvas.addEventListener("pointercancel", onPointerCancel);
    canvas.addEventListener("lostpointercapture", (event) => {
      if (gesture && event.pointerId === gesture.pointerId) finishGesture(null);
    });
    canvas.addEventListener("pointerleave", () => {
      if (!gesture) canvas.style.cursor = "";
    });
    canvas.addEventListener("wheel", onWheel, { passive: false });
    canvas.addEventListener("contextmenu", (event) => event.preventDefault());

    // Stage dock
    byId("snapToggle").addEventListener("click", () => {
      state.snapEnabled = !state.snapEnabled;
      renderSnapToggle();
      showToast(
        state.snapEnabled
          ? "吸附已开启：移动和四角缩放时，靠近边缘或中线都会自动对齐。"
          : "吸附已关闭：现在可以不受牵引地自由移动和缩放。"
      );
    });
    byId("zoomIn").addEventListener("click", () => zoomBy(1.2));
    byId("zoomOut").addEventListener("click", () => zoomBy(1 / 1.2));
    byId("zoomFit").addEventListener("click", fitView);
    byId("zoomReadout").addEventListener("click", fitView);

    // Inspector
    byId("propX").addEventListener("input", () => editGeometryFromInput("x"));
    byId("propY").addEventListener("input", () => editGeometryFromInput("y"));
    byId("propW").addEventListener("input", () => editGeometryFromInput("w"));
    byId("propH").addEventListener("input", () => editGeometryFromInput("h"));
    ["propX", "propY", "propW", "propH"].forEach((id) => {
      byId(id).addEventListener("change", finishGeometryEdit);
      byId(id).addEventListener("keydown", (event) => {
        if (event.key === "Enter") {
          event.preventDefault();
          byId(id).blur();
        } else if (event.key === "Escape") {
          event.preventDefault();
          const node = selectedNode();
          const saved = historyStack[historyIndex];
          const original = saved && saved.nodes.find((item) => node && item.id === node.id);
          if (node && original) {
            Object.assign(node, cloneNode(original));
            byId(id).value = String(node[{ propX: "x", propY: "y", propW: "w", propH: "h" }[id]]);
          }
          renderAll();
          byId(id).blur();
        }
      });
    });
    byId("layerUp").addEventListener("click", () => moveLayer(1));
    byId("layerDown").addEventListener("click", () => moveLayer(-1));
    byId("removeSelected").addEventListener("click", removeSelected);

    // Mobile drawers
    byId("mobileTrayToggle").addEventListener("click", () => toggleDrawer("tray"));
    byId("mobileInspectorToggle").addEventListener("click", () => toggleDrawer("inspector"));
    byId("mobileScrim").addEventListener("click", () => setDrawer(null));
    $$('[data-close-drawer]').forEach((button) => {
      button.addEventListener("click", () => setDrawer(null));
    });

    // Export dialog
    byId("closeExport").addEventListener("click", closeExportDialog);
    byId("cancelExport").addEventListener("click", closeExportDialog);
    byId("confirmExport").addEventListener("click", confirmExport);
    byId("exportDialog").addEventListener("cancel", (event) => {
      if (state.exporting) event.preventDefault();
    });
    byId("exportDialog").addEventListener("close", () => {
      if (state.exporting) {
        state.exporting = false;
        setExportBusy(false);
      }
      if (previewFrame) {
        cancelAnimationFrame(previewFrame);
        previewFrame = 0;
      }
      renderCanvas();
    });
    byId("exportDialog").addEventListener("pointerdown", (event) => {
      if (event.target === byId("exportDialog")) closeExportDialog();
    });
    byId("pixelScale").addEventListener("input", updateExportUI);
    byId("encodeQuality").addEventListener("input", updateExportUI);
    $$(".preset-chip").forEach((chip) => {
      chip.addEventListener("click", () => {
        if (state.exporting) return;
        byId("pixelScale").value = chip.dataset.scale;
        updateExportUI();
      });
    });
    $$('input[name="exportFormat"]').forEach((input) => {
      input.addEventListener("change", () => {
        if (state.exporting) return;
        updateExportUI();
      });
    });

    // Global drag/drop
    window.addEventListener("dragenter", onWindowDragEnter);
    window.addEventListener("dragover", onWindowDragOver);
    window.addEventListener("dragleave", onWindowDragLeave);
    window.addEventListener("drop", onWindowDrop);
    window.addEventListener("blur", () => {
      fileDragDepth = 0;
      document.body.classList.remove("file-dragging");
    });

    // Keyboard shortcuts
    window.addEventListener("keydown", (event) => {
      const dialogOpen = byId("exportDialog").open;
      if (event.key === "Escape") {
        if (dialogOpen) return;
        if (state.drawer) {
          setDrawer(null);
          return;
        }
        return;
      }
      if (dialogOpen) return;
      const typing = isInteractiveTarget(event.target) || isInteractiveTarget(document.activeElement);
      const modifier = event.ctrlKey || event.metaKey;
      const key = event.key.toLowerCase();

      if (modifier && !event.altKey && key === "z") {
        if (typing && event.target.matches("input, textarea")) return;
        event.preventDefault();
        if (event.shiftKey) redo();
        else undo();
        return;
      }
      if (modifier && !event.altKey && key === "y") {
        if (typing && event.target.matches("input, textarea")) return;
        event.preventDefault();
        redo();
        return;
      }
      if (typing) return;
      if (key === "a" && !modifier && !event.altKey && !event.shiftKey && !event.repeat &&
          !event.isComposing && !gesture && state.nodes.length) {
        event.preventDefault();
        arrangeBoard();
        commitHistory();
        renderAll();
        fitView();
        return;
      }
      if (event.key === "Delete" || event.key === "Backspace") {
        if (!selectedNode()) return;
        event.preventDefault();
        removeSelected();
        return;
      }
      if (!selectedNode()) return;
      const steps = {
        ArrowLeft: [-1, 0],
        ArrowRight: [1, 0],
        ArrowUp: [0, -1],
        ArrowDown: [0, 1],
      };
      if (steps[event.key]) {
        event.preventDefault();
        const step = event.shiftKey ? 10 : 1;
        nudgeSelected(steps[event.key][0] * step, steps[event.key][1] * step);
        return;
      }
      if (event.key === "+" || event.key === "=") {
        event.preventDefault();
        zoomBy(1.2);
      } else if (event.key === "-") {
        event.preventDefault();
        zoomBy(1 / 1.2);
      } else if (event.key === "0") {
        event.preventDefault();
        fitView();
      }
    });

    // Paste screenshots or copied images when not editing text.
    window.addEventListener("paste", (event) => {
      if (byId("exportDialog").open || state.exporting) return;
      if (isInteractiveTarget(event.target) || isInteractiveTarget(document.activeElement)) return;
      const data = event.clipboardData;
      if (!data || !data.files || !data.files.length) return;
      const files = Array.from(data.files).filter(looksLikeImage);
      if (files.length) {
        event.preventDefault();
        ingestFiles(files);
      }
    });

    window.addEventListener("beforeunload", () => {
      for (const source of state.sources.values()) {
        disposeSource(source);
      }
    });
  }

  function init() {
    resizeStageCanvas();
    byId("lockAspect").checked = true;
    lastProjectName = byId("projectName").value.trim() || DEFAULT_PROJECT;
    state.zoom = 1;
    state.panX = stageWidth / 2;
    state.panY = stageHeight / 2;
    resetHistory();
    wireEvents();
    renderAll();
    updateZoomUI();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init, { once: true });
  } else {
    init();
  }
})();
