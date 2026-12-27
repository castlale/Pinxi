/* Full-resolution export proof. Only the output canvas owns original pixels.
 * Pan, split, grayscale and the two comparison handles stay in the viewport.
 */
(function (root) {
  "use strict";

  const byId = (name) => document.getElementById(name);
  const { clamp } = root.PinxiCore;
  const dialog = byId("proofDialog");
  const stage = byId("proofStage");
  const image = byId("proofCanvas");
  const split = byId("proofSplit");
  const zoom = byId("proofZoom");
  const hold = byId("proofHold");
  const picker = byId("proofJoint");
  const status = byId("proofStatus");
  const feedback = byId("proofFeedback");
  const back = byId("proofBack");
  const save = byId("proofSave");
  const modes = Array.from(dialog.querySelectorAll("[data-mode]"));
  const gaps = Array.from(dialog.querySelectorAll("[data-gap]"));
  const context = image.getContext("2d");
  const cream = "#fdf7e3";
  let proof = null;
  let mode, actual, x, y, scale;
  let held = null, drag = null, busy = false, frame = 0;

  function strips() {
    return proof.seams.filter(seam => seam.gap).map(({ vertical, at, start, end, gap }) =>
      vertical ? [at - gap / 2, start, gap, end - start] : [start, at - gap / 2, end - start, gap]
    );
  }

  function paintStrips(ctx, rectangles) {
    ctx.fillStyle = cream;
    for (const rect of rectangles) ctx.fillRect(...rect);
  }

  function focusJoint() {
    const seam = proof.seams[picker.selectedIndex];
    const middle = seam && (seam.start + seam.end) / 2;
    x = seam ? (seam.vertical ? seam.at : middle) : proof.canvas.width / 2;
    y = seam ? (seam.vertical ? middle : seam.at) : proof.canvas.height / 2;
  }

  function draw() {
    if (!proof) return;
    const { canvas } = proof;
    const w = image.width, h = image.height;
    // At 1:1 every output pixel occupies exactly one backing-store pixel.
    const sx = actual ? 1 : w / canvas.width, sy = actual ? 1 : h / canvas.height;
    const left = (actual && canvas.width > w) ? clamp(Math.round(x - w / 2), 0, canvas.width - w) : 0;
    const top = (actual && canvas.height > h) ? clamp(Math.round(y - h / 2), 0, canvas.height - h) : 0;
    x = left + w / (2 * sx);
    y = top + h / (2 * sy);
    context.setTransform(1, 0, 0, 1, 0, 0);
    context.clearRect(0, 0, w, h);
    context.imageSmoothingEnabled = !actual;
    context.imageSmoothingQuality = "high";
    context.setTransform(sx, 0, 0, sy, -left * sx, -top * sy);
    context.drawImage(canvas, 0, 0);
    if (held !== null) return;
    context.save();
    if (mode === "joint") {
      const cut = left + (w / sx) * Number(split.value) / 100;
      context.beginPath();
      context.rect(cut, top, w / sx, h / sy);
      context.clip();
    }
    paintStrips(context, strips());
    context.restore();
  }

  function schedule() {
    if (!frame) frame = requestAnimationFrame(() => { frame = 0; draw(); });
  }

  function resize() {
    if (!proof || !dialog.open) return;
    const { canvas } = proof;
    const panel = stage.parentElement;
    const dpr = window.devicePixelRatio || 1;
    scale = actual ? 1 / dpr : Math.min(panel.clientWidth / canvas.width, panel.clientHeight / canvas.height);
    const w = Math.max(1, Math.round(Math.min(panel.clientWidth, canvas.width * scale) * dpr));
    const h = Math.max(1, Math.round(Math.min(panel.clientHeight, canvas.height * scale) * dpr));
    if (image.width !== w) image.width = w;
    if (image.height !== h) image.height = h;
    stage.style.width = w / dpr + "px";
    stage.style.height = h / dpr + "px";
    byId("proofDimensions").textContent =
      canvas.width + " × " + canvas.height + " px　·　" + (actual ? "1:1" : (100 * scale * dpr).toFixed(1) + "%");
    stage.classList.toggle("is-actual", actual);
    zoom.setAttribute("aria-pressed", String(actual));
    zoom.textContent = actual ? "适应整幅" : "原尺寸 1:1";
    if (actual) focusJoint();
    draw();
  }

  function refresh() {
    if (!proof) return;
    const seam = proof.seams[picker.selectedIndex];
    const original = held !== null;
    stage.classList.toggle("is-split", !original && mode !== "whole");
    stage.classList.toggle("is-tone", !original && mode === "tone");
    stage.style.setProperty("--cut", split.value + "%");
    split.hidden = mode === "whole";
    hold.setAttribute("aria-pressed", String(original));
    for (const button of modes) {
      button.disabled = (button.dataset.mode === "joint" && !seam) ||
        (button.dataset.mode === "tone" && !CSS.supports("backdrop-filter", "grayscale(1)"));
      button.setAttribute("aria-pressed", String(button.dataset.mode === mode));
    }
    for (const button of gaps) {
      button.disabled = !seam || Number(button.dataset.gap) > seam.maxGap;
      button.setAttribute("aria-pressed", String(Boolean(seam && Number(button.dataset.gap) === seam.gap)));
    }
    const label = !seam ? "成片" : (seam.vertical ? "竖缝 " : "横缝 ") + seam.gap + " px";
    status.textContent = original ? "原图 · 未加缝" : mode === "tone" ? "左黑白 · 右彩色" :
      mode === "joint" ? "左原图 · 右" + label : label;
    image.setAttribute("aria-label", status.textContent);
    if (!busy) {
      const count = strips().length;
      feedback.textContent = proof.overlaps ? "照片有叠放，仅校色。不自动加缝。" :
        !seam ? "没有相接的照片边缘，仍可校色。" :
        count ? "导出保留 " + count + " 道浅色缝，返回设置将撤销加缝。" :
          "在相邻照片上覆盖浅色缝，画幅不变。";
    }
    schedule();
  }

  function finishHold() {
    if (held === null) return;
    const id = held;
    held = null;
    if (typeof id === "number" && hold.hasPointerCapture(id)) hold.releasePointerCapture(id);
    refresh();
  }

  function endDrag(cancel = false) {
    if (!drag) return;
    const prior = drag;
    drag = null;
    if (stage.hasPointerCapture(prior.id)) stage.releasePointerCapture(prior.id);
    if (cancel) {
      x = prior.x;
      y = prior.y;
      split.value = prior.cut;
      refresh();
    }
  }

  function endInteraction() {
    finishHold();
    endDrag(true);
  }

  for (const button of modes) button.addEventListener("click", () => {
    mode = button.dataset.mode;
    refresh();
  });

  for (const button of gaps) button.addEventListener("click", () => {
    const seam = proof.seams[picker.selectedIndex];
    seam.gap = Number(button.dataset.gap);
    picker.selectedOptions[0].textContent = seam.label + (seam.gap ? " · " + seam.gap : "");
    refresh();
  });

  picker.addEventListener("change", () => {
    if (actual) focusJoint();
    refresh();
  });

  zoom.addEventListener("click", () => {
    actual = !actual;
    resize();
  });

  function moveDivider(clientX) {
    const rect = stage.getBoundingClientRect();
    split.value = String(Math.round((clientX - rect.left) / rect.width * 100));
    refresh();
  }

  split.addEventListener("input", refresh);
  stage.addEventListener("pointerdown", event => {
    if (!event.isPrimary || event.button !== 0 || held !== null || busy) return;
    const rect = stage.getBoundingClientRect();
    const compare = mode !== "whole" &&
      (!actual || Math.abs(event.clientX - rect.left - rect.width * Number(split.value) / 100) <= 23);
    if (!compare && !actual) return;
    event.preventDefault();
    (compare ? split : stage).focus({ preventScroll: true });
    drag = { id: event.pointerId, compare, px: event.clientX, py: event.clientY, x, y, cut: split.value };
    stage.setPointerCapture(event.pointerId);
    if (compare) moveDivider(event.clientX);
  });
  stage.addEventListener("pointermove", event => {
    if (!drag || drag.id !== event.pointerId) return;
    if (drag.compare) moveDivider(event.clientX);
    else {
      x = drag.x + (drag.px - event.clientX) / scale;
      y = drag.y + (drag.py - event.clientY) / scale;
      schedule();
    }
  });
  for (const eventName of ["pointerup", "pointercancel", "lostpointercapture"]) {
    stage.addEventListener(eventName, event => {
      if (drag && drag.id === event.pointerId) endDrag(eventName !== "pointerup");
    });
  }
  stage.addEventListener("keydown", event => {
    if (!actual || event.target !== stage) return;
    const move = { ArrowLeft: [-1,0], ArrowRight: [1,0], ArrowUp: [0,-1], ArrowDown: [0,1] }[event.key];
    if (!move) return;
    event.preventDefault();
    x += move[0] * (event.shiftKey ? 1 : 64);
    y += move[1] * (event.shiftKey ? 1 : 64);
    schedule();
  });
  hold.addEventListener("pointerdown", event => {
    if (event.button !== 0 || !event.isPrimary || held !== null || busy) return;
    held = event.pointerId;
    hold.setPointerCapture(held);
    hold.focus({ preventScroll: true });
    refresh();
  });
  for (const eventName of ["pointerup", "pointercancel", "lostpointercapture"]) {
    hold.addEventListener(eventName, event => { if (event.pointerId === held) finishHold(); });
  }
  hold.addEventListener("contextmenu", event => event.preventDefault());
  hold.addEventListener("keydown", event => {
    if (event.code !== "Space" && event.code !== "Enter") return;
    event.preventDefault();
    if (event.repeat || held !== null || busy) return;
    held = event.code;
    refresh();
  });
  hold.addEventListener("keyup", event => { if (event.code === held) finishHold(); });
  hold.addEventListener("blur", finishHold);
  window.addEventListener("blur", endInteraction);
  document.addEventListener("visibilitychange", () => { if (document.hidden) endInteraction(); });
  dialog.addEventListener("cancel", event => {
    if (held !== null || drag || busy) event.preventDefault();
    endInteraction();
  });
  dialog.addEventListener("close", () => {
    if (!proof || dialog.open) return;
    endInteraction();
    proof.canvas.width = proof.canvas.height = 0;
    image.width = image.height = 0;
    proof = null;
  });
  back.addEventListener("click", () => { if (!busy) dialog.close(); });

  function setBusy(value) {
    busy = value;
    dialog.setAttribute("aria-busy", String(value));
    dialog.querySelector(".proof-controls").inert = value;
    back.disabled = zoom.disabled = save.disabled = value;
    save.textContent = value ? "正在编码…" : "导出 " + proof.info.label + " ↗";
  }

  save.addEventListener("click", async () => {
    if (!proof || busy) return;
    endInteraction();
    setBusy(true);
    const { canvas, info, quality } = proof;
    const ctx = canvas.getContext("2d");
    feedback.textContent = "正在生成彩色成片…";
    try {
      const rects = strips();
      // Keep only the narrow strips. toBlob snapshots synchronously, so the
      // original canvas is ready for comparison or retry during encoding.
      const originals = rects.map(rect => ctx.getImageData(...rect));
      let encoding;
      try {
        paintStrips(ctx, rects);
        encoding = root.PinxiRender.canvasToBlob(canvas, info.mime, quality);
      } finally {
        rects.forEach((rect, i) => ctx.putImageData(originals[i], rect[0], rect[1]));
      }
      const blob = await encoding;
      if (!blob || blob.type !== info.mime) throw new Error("此浏览器不支持所选格式");
      proof.save(blob);
      dialog.close();
    } catch (error) {
      feedback.textContent = "生成失败，可重试或返回降低比例。" + error.message;
    } finally {
      setBusy(false);
    }
  });

  new ResizeObserver(resize).observe(stage.parentElement);
  window.addEventListener("resize", () => { if (dialog.open) resize(); });

  function open(settings) {
    if (dialog.open) return;
    proof = settings;
    mode = "whole";
    actual = false;
    split.value = "50";
    picker.replaceChildren();
    for (const seam of proof.seams) {
      seam.gap = 0;
      seam.label = seam.vertical ? "竖缝" : "横缝";
      if (proof.seams.some(item => item !== seam && item.vertical === seam.vertical)) {
        seam.label += " " + (seam.vertical ? "X" : "Y") + seam.at;
      }
      const option = new Option(seam.label);
      option.title = (seam.vertical ? "距左 " : "距顶 ") + seam.at + " px · 长 " + (seam.end - seam.start) + " px";
      picker.add(option);
    }
    if (!proof.seams.length) picker.add(new Option("无接缝"));
    picker.disabled = proof.seams.length < 2;
    byId("proofName").textContent = proof.title;
    setBusy(false);
    dialog.showModal();
    resize();
    refresh();
  }

  root.PinxiProof = { open };
})(globalThis);
