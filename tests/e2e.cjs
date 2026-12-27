#!/usr/bin/env node
/*
 * Real-browser smoke and regression suite for 拼汐 PINXI.
 * Uses the Chrome DevTools Protocol directly (Node 22+ built-ins only).
 *
 * Run with the preview server already running:
 *   node scripts/serve.cjs 4173
 *   node tests/e2e.cjs
 * Optional env: PINXI_URL, CHROME_PATH.
 */
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const zlib = require("node:zlib");
const crypto = require("node:crypto");
const { spawn, spawnSync } = require("node:child_process");
const { pathToFileURL } = require("node:url");

const ROOT = path.resolve(__dirname, "..");
const ARTIFACTS = path.join(ROOT, "tests", "artifacts");
const SHOTS = path.join(ARTIFACTS, "screens");
const DOWNLOADS = path.join(ARTIFACTS, "downloads");
const FIXTURES = path.join(ARTIFACTS, "fixtures");
const PROFILE = path.join(ARTIFACTS, ".chrome-profile");
const BASE_URL = process.env.PINXI_URL || "http://127.0.0.1:4173/";
const CHROME =
  process.env.CHROME_PATH || "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
const DEBUG_PORT = 9337;

const results = [];
let cdp;
let chrome;
let ownedServer = null;
let chromeLog = "";
let beforeDownloadNames = new Set();

function check(condition, name, detail) {
  if (!condition) throw new Error(`断言失败：${name}${detail ? `\n${detail}` : ""}`);
  results.push(name);
  console.log(`  ✓ ${name}`);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(fn, timeout, label) {
  const deadline = Date.now() + (timeout || 10000);
  let last;
  while (Date.now() < deadline) {
    try {
      last = await fn();
      if (last) return last;
    } catch (error) {
      last = error.message;
    }
    await sleep(60);
  }
  throw new Error(`等待超时：${label || fn.toString()}；最后状态：${JSON.stringify(last)}`);
}

class CDP {
  constructor(url) {
    this.url = url;
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Map();
    this.errors = [];
  }

  open() {
    return new Promise((resolve, reject) => {
      this.ws = new WebSocket(this.url);
      this.ws.addEventListener("open", () => resolve(), { once: true });
      this.ws.addEventListener("error", (event) => reject(new Error(`WebSocket error: ${event.message || "unknown"}`)), {
        once: true,
      });
      this.ws.addEventListener("message", (event) => {
        const message = JSON.parse(event.data);
        if (message.id) {
          const waiter = this.pending.get(message.id);
          if (!waiter) return;
          this.pending.delete(message.id);
          if (message.error) waiter.reject(new Error(`${message.error.message} (${JSON.stringify(message.error.data || {})})`));
          else waiter.resolve(message.result);
          return;
        }
        if (message.method === "Runtime.exceptionThrown") {
          const d = message.params.exceptionDetails;
          this.errors.push(`exception: ${d.text} ${d.exception && d.exception.description ? d.exception.description : ""}`);
        }
        if (message.method === "Runtime.consoleAPICalled" && message.params.type === "error") {
          this.errors.push(`console.error: ${message.params.args.map((a) => a.value || a.description).join(" ")}`);
        }
        if (message.method === "Runtime.consoleAPICalled" && message.params.type === "assert") {
          this.errors.push(`console.assert: ${message.params.args.map((a) => a.value || a.description).join(" ")}`);
        }
        for (const fn of this.listeners.get(message.method) || []) fn(message.params);
      });
    });
  }

  send(method, params) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params: params || {} }));
    });
  }

  on(method, fn) {
    if (!this.listeners.has(method)) this.listeners.set(method, []);
    this.listeners.get(method).push(fn);
  }

  once(method, timeout) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`事件超时：${method}`)), timeout || 15000);
      const fn = (params) => {
        clearTimeout(timer);
        const list = this.listeners.get(method) || [];
        const i = list.indexOf(fn);
        if (i >= 0) list.splice(i, 1);
        resolve(params);
      };
      this.on(method, fn);
    });
  }
}

async function evaluate(expression) {
  const response = await cdp.send("Runtime.evaluate", {
    expression,
    awaitPromise: true,
    returnByValue: true,
    userGesture: true,
  });
  if (response.exceptionDetails) {
    const d = response.exceptionDetails;
    throw new Error(`页面求值失败：${d.text} ${d.exception && d.exception.description ? d.exception.description : ""}`);
  }
  return response.result.value;
}

async function call(fn, ...args) {
  return evaluate(`(${fn.toString()})(...${JSON.stringify(args)})`);
}

async function pageReady() {
  await waitFor(
    () => evaluate("document.readyState === 'complete' && Boolean(document.getElementById('stageCount') && document.getElementById('toastRegion'))"),
    15000,
    "应用初始化"
  );
  await sleep(250);
}

async function reload() {
  cdp.errors.length = 0;
  const loaded = cdp.once("Page.loadEventFired");
  await cdp.send("Page.reload", { ignoreCache: true });
  await loaded;
  await pageReady();
}

async function screenshot(name) {
  const shot = await cdp.send("Page.captureScreenshot", { format: "png", fromSurface: true });
  const file = path.join(SHOTS, `${name}.png`);
  fs.writeFileSync(file, Buffer.from(shot.data, "base64"));
  return file;
}

async function mouseMove(x, y, buttons) {
  await cdp.send("Input.dispatchMouseEvent", {
    type: "mouseMoved",
    x,
    y,
    button: buttons ? "left" : "none",
    buttons: buttons || 0,
    pointerType: "mouse",
  });
}

async function mousePress(x, y, clickCount = 1) {
  await mouseMove(x, y, 0);
  await cdp.send("Input.dispatchMouseEvent", {
    type: "mousePressed",
    x,
    y,
    button: "left",
    buttons: 1,
    clickCount,
    pointerType: "mouse",
  });
}

async function mouseRelease(x, y, clickCount = 1) {
  await cdp.send("Input.dispatchMouseEvent", {
    type: "mouseReleased",
    x,
    y,
    button: "left",
    buttons: 0,
    clickCount,
    pointerType: "mouse",
  });
}

async function mouseClick(x, y) {
  await mousePress(x, y);
  await mouseRelease(x, y);
  await sleep(80);
}

async function keyPress(key, code, keyCode) {
  await cdp.send("Input.dispatchKeyEvent", {
    type: "keyDown",
    key,
    code: code || key,
    windowsVirtualKeyCode: keyCode || 0,
    nativeVirtualKeyCode: keyCode || 0,
  });
  await cdp.send("Input.dispatchKeyEvent", {
    type: "keyUp",
    key,
    code: code || key,
    windowsVirtualKeyCode: keyCode || 0,
    nativeVirtualKeyCode: keyCode || 0,
  });
}

async function viewGeometry() {
  return call(() => {
    const stage = document.getElementById("stage");
    const rect = stage.getBoundingClientRect();
    const cw = Math.round(rect.width);
    const ch = Math.round(rect.height);
    const bounds = { minX: 0, minY: 0, width: 1600, height: 1700 };
    const narrow = cw < 620;
    const padX = narrow ? 24 : Math.max(44, Math.min(92, cw * 0.075));
    const padTop = narrow ? 72 : 84;
    const padBottom = narrow ? 100 : 82;
    const availW = Math.max(40, cw - padX * 2);
    const availH = Math.max(40, ch - padTop - padBottom);
    const zoom = Math.max(0.04, Math.min(1, availW / bounds.width, availH / bounds.height));
    const panX = (cw - bounds.width * zoom) / 2;
    const panY = padTop + (availH - bounds.height * zoom) / 2;
    return { left: rect.left, top: rect.top, cw, ch, zoom, panX, panY };
  });
}

function worldToScreen(view, x, y) {
  return { x: view.left + view.panX + x * view.zoom, y: view.top + view.panY + y * view.zoom };
}

async function fittedViewForBounds(bounds) {
  return call((bounds) => {
    const rect = document.getElementById("stage").getBoundingClientRect();
    const cw = Math.round(rect.width);
    const ch = Math.round(rect.height);
    const narrow = cw < 620;
    const padX = narrow ? 24 : Math.max(44, Math.min(92, cw * 0.075));
    const padTop = narrow ? 72 : 84;
    const padBottom = narrow ? 100 : 82;
    const availW = Math.max(40, cw - padX * 2);
    const availH = Math.max(40, ch - padTop - padBottom);
    const zoom = Math.max(0.04, Math.min(1, availW / bounds.width, availH / bounds.height));
    return {
      left: rect.left,
      top: rect.top,
      cw,
      ch,
      zoom,
      panX: (cw - bounds.width * zoom) / 2 - bounds.minX * zoom,
      panY: padTop + (availH - bounds.height * zoom) / 2 - bounds.minY * zoom,
    };
  }, bounds);
}

async function commitInspectorField(id, value) {
  return call((id, value) => {
    const input = document.getElementById(id);
    if (!input) throw new Error("missing inspector input " + id);
    input.focus();
    input.value = String(value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
    input.blur();
  }, id, value);
}

async function countCyanGuidePixels() {
  return call(() => {
    const canvas = document.getElementById("stageCanvas");
    const pixels = canvas.getContext("2d").getImageData(0, 0, canvas.width, canvas.height).data;
    let count = 0;
    for (let i = 0; i < pixels.length; i += 4) {
      const r = pixels[i];
      const g = pixels[i + 1];
      const b = pixels[i + 2];
      const a = pixels[i + 3];
      if (a > 140 && g > 215 && b > 200 && g - r > 70) count++;
    }
    return count;
  });
}

async function dragScreen(from, to, options) {
  const opts = options || {};
  await mousePress(from.x, from.y);
  await sleep(40);
  const steps = opts.steps || 8;
  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    const e = opts.ease === false ? t : t * t * (3 - 2 * t);
    await mouseMove(from.x + (to.x - from.x) * e, from.y + (to.y - from.y) * e, 1);
    await sleep(18);
  }
  if (opts.beforeRelease) await opts.beforeRelease();
  await mouseRelease(to.x, to.y);
  await sleep(140);
}

async function clickSelector(selector) {
  await call((query) => {
    const el = document.querySelector(query);
    if (!el) throw new Error("missing " + query);
    el.click();
  }, selector);
}

async function loadSample() {
  await clickSelector(".js-sample");
  await waitFor(
    () => evaluate("document.getElementById('stageCount').textContent.includes('1600 × 1700')"),
    20000,
    "示例照片生成并上板"
  );
  await sleep(300);
}

function ensureCleanDir(dir) {
  const resolved = path.resolve(dir);
  const artifactsRoot = path.resolve(ROOT, "tests", "artifacts");
  if (resolved !== artifactsRoot && !resolved.startsWith(artifactsRoot + path.sep)) {
    throw new Error("拒绝清理 artifacts 之外的目录");
  }
  fs.rmSync(resolved, { recursive: true, force: true });
  fs.mkdirSync(resolved, { recursive: true });
}

/* ───────────── small RGBA PNG writer for genuine file-picker fixtures ───────────── */

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buffer) {
  let c = 0xffffffff;
  for (const byte of buffer) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const name = Buffer.from(type, "ascii");
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([name, data])));
  return Buffer.concat([length, name, data, crc]);
}

function makeFixturePng(width, height, paint, file) {
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) {
    const row = y * (width * 4 + 1);
    raw[row] = 0;
    for (let x = 0; x < width; x++) {
      const [r, g, b, a] = paint(x, y, width, height);
      const i = row + 1 + x * 4;
      raw[i] = r;
      raw[i + 1] = g;
      raw[i + 2] = b;
      raw[i + 3] = a == null ? 255 : a;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const fileBytes = Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", zlib.deflateSync(raw)),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
  fs.writeFileSync(file, fileBytes);
}

function setupFixtures() {
  ensureCleanDir(FIXTURES);
  makeFixturePng(
    320,
    180,
    (x, y, w, h) => {
      if (x < 130 && y < 70) return [255, 92, 107, 255];
      if (x > 220 && y > 105) return [55, 196, 178, 255];
      return [Math.round((x / (w - 1)) * 255), Math.round((y / (h - 1)) * 255), 64, 255];
    },
    path.join(FIXTURES, "wide-320x180.png")
  );
  makeFixturePng(
    160,
    160,
    (x, y) => ((x >> 4) + (y >> 4)) % 2 === 0 ? [255, 196, 80, 255] : [50, 85, 131, 255],
    path.join(FIXTURES, "square-a-160.png")
  );
  makeFixturePng(
    160,
    160,
    (x, y) => [40 + ((x * 3) % 190), 210 - y, 150 + ((x + y) % 80), 255],
    path.join(FIXTURES, "square-b-160.png")
  );
  makeFixturePng(
    37,
    53,
    (x, y) => [x * 6, y * 4, 230, 255],
    path.join(FIXTURES, "odd-37x53.png")
  );
}

async function setFilePicker(files) {
  const { root } = await cdp.send("DOM.getDocument", { depth: -1, pierce: true });
  const { nodeId } = await cdp.send("DOM.querySelector", { nodeId: root.nodeId, selector: "#fileInput" });
  await cdp.send("DOM.setFileInputFiles", { files, nodeId });
}

async function downloadInfo(name) {
  const handle = await evaluate(`window.__pinxiTestLastBlob || null`);
  return handle;
}

async function waitForDownload(fragment, timeout) {
  return waitFor(
    () => {
      const current = fs.readdirSync(DOWNLOADS);
      const hit = current.find((name) => name.includes(fragment) && !name.endsWith(".crdownload"));
      if (!hit) return null;
      const size = fs.statSync(path.join(DOWNLOADS, hit)).size;
      if (size < 1) return null;
      return { name: hit, size, bytes: fs.readFileSync(path.join(DOWNLOADS, hit)) };
    },
    timeout || 30000,
    `下载 ${fragment}`
  );
}

function pngDimensions(bytes) {
  if (bytes.readUInt32BE(0) !== 0x89504e47) return null;
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20), mime: "image/png" };
}

function decodeRgbaPng(bytes) {
  if (bytes.length < 33 || bytes.readUInt32BE(0) !== 0x89504e47 || bytes.toString("ascii", 12, 16) !== "IHDR") {
    throw new Error("不是有效的 PNG 文件");
  }
  let offset = 8;
  let width = 0;
  let height = 0;
  let colorType = -1;
  let bitDepth = -1;
  let interlace = -1;
  const data = [];
  while (offset + 12 <= bytes.length) {
    const length = bytes.readUInt32BE(offset);
    const type = bytes.toString("ascii", offset + 4, offset + 8);
    const chunk = bytes.subarray(offset + 8, offset + 8 + length);
    if (type === "IHDR") {
      width = chunk.readUInt32BE(0);
      height = chunk.readUInt32BE(4);
      bitDepth = chunk[8];
      colorType = chunk[9];
      interlace = chunk[12];
    } else if (type === "IDAT") {
      data.push(chunk);
    } else if (type === "IEND") {
      break;
    }
    offset += length + 12;
  }
  if (bitDepth !== 8 || colorType !== 6 || interlace !== 0) {
    throw new Error(`仅支持浏览器导出的 8-bit RGBA 非隔行 PNG，收到 depth=${bitDepth}, color=${colorType}, interlace=${interlace}`);
  }
  const stride = width * 4;
  const filtered = zlib.inflateSync(Buffer.concat(data));
  if (filtered.length !== (stride + 1) * height) throw new Error("PNG 解压后长度不符");
  const rgba = Buffer.alloc(stride * height);
  let previous = Buffer.alloc(stride);
  for (let y = 0; y < height; y++) {
    const inputOffset = y * (stride + 1);
    const filter = filtered[inputOffset];
    const row = rgba.subarray(y * stride, (y + 1) * stride);
    for (let x = 0; x < stride; x++) {
      const left = x >= 4 ? row[x - 4] : 0;
      const above = previous[x];
      const upperLeft = x >= 4 ? previous[x - 4] : 0;
      let predictor = 0;
      if (filter === 1) predictor = left;
      else if (filter === 2) predictor = above;
      else if (filter === 3) predictor = Math.floor((left + above) / 2);
      else if (filter === 4) {
        const p = left + above - upperLeft;
        const pa = Math.abs(p - left);
        const pb = Math.abs(p - above);
        const pc = Math.abs(p - upperLeft);
        predictor = pa <= pb && pa <= pc ? left : pb <= pc ? above : upperLeft;
      } else if (filter !== 0) {
        throw new Error(`未知 PNG 行滤波器 ${filter}`);
      }
      row[x] = (filtered[inputOffset + 1 + x] + predictor) & 255;
    }
    previous = row;
  }
  return { width, height, rgba, sha256: crypto.createHash("sha256").update(rgba).digest("hex") };
}

function jpegDimensions(bytes) {
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
  let i = 2;
  while (i < bytes.length) {
    if (bytes[i] !== 0xff) {
      i++;
      continue;
    }
    const marker = bytes[i + 1];
    if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7)) {
      i += 2;
      continue;
    }
    const length = bytes.readUInt16BE(i + 2);
    if ([0xc0, 0xc1, 0xc2, 0xc3].includes(marker)) {
      return { width: bytes.readUInt16BE(i + 7), height: bytes.readUInt16BE(i + 5), mime: "image/jpeg" };
    }
    i += 2 + length;
  }
  return null;
}

function webpHeader(bytes) {
  if (bytes.toString("ascii", 0, 4) !== "RIFF" || bytes.toString("ascii", 8, 12) !== "WEBP") return null;
  const kind = bytes.toString("ascii", 12, 16);
  if (kind === "VP8X") {
    return { width: bytes.readUIntLE(24, 3) + 1, height: bytes.readUIntLE(27, 3) + 1, mime: "image/webp", kind };
  }
  return { width: null, height: null, mime: "image/webp", kind };
}

async function setExportOptions(options) {
  await call((opts) => {
    const dialog = document.getElementById("exportDialog");
    if (!dialog.open) throw new Error("export dialog not open");
    if (opts.scale != null) {
      const scale = document.getElementById("pixelScale");
      scale.value = String(opts.scale);
      scale.dispatchEvent(new Event("input", { bubbles: true }));
    }
    if (opts.mime) {
      const radio = document.querySelector(`input[name="exportFormat"][value="${opts.mime}"]`);
      radio.checked = true;
      radio.dispatchEvent(new Event("change", { bubbles: true }));
    }
    if (opts.quality != null) {
      const quality = document.getElementById("encodeQuality");
      quality.value = String(opts.quality);
      quality.dispatchEvent(new Event("input", { bubbles: true }));
    }
  }, options);
  await sleep(80);
}

async function exportFile(opts) {
  // Pick a unique project name so each downloaded file has a predictable name.
  await call((name) => {
    const input = document.getElementById("projectName");
    input.value = name;
    input.dispatchEvent(new Event("input", { bubbles: true }));
  }, opts.name);
  await setExportOptions({ scale: opts.scale, mime: opts.mime, quality: opts.quality });
  const ui = await call(() => ({
    dims: document.getElementById("exportDims").textContent,
    confirm: document.getElementById("confirmExportLabel").textContent,
    disabled: document.getElementById("confirmExport").disabled,
    fileSize: document.getElementById("exportFileSize").textContent,
    scaleLabel: document.getElementById("pixelScaleOutput").textContent,
    qualityLabel: document.getElementById("encodeQualityOutput").textContent,
  }));
  if (!ui.disabled) await clickSelector("#confirmExport");
  const ext = opts.mime === "image/jpeg" ? "jpg" : opts.mime === "image/png" ? "png" : "webp";
  let download = null;
  if (!ui.disabled) {
    download = await waitForDownload(`${opts.name}.${ext}`, 45000);
    await waitFor(() => evaluate("!document.getElementById('exportDialog').open"), 15000, "导出完成后关闭对话框");
    await sleep(250);
  }
  return { ui, download };
}

async function main() {
  ensureCleanDir(ARTIFACTS);
  fs.mkdirSync(SHOTS, { recursive: true });
  fs.mkdirSync(DOWNLOADS, { recursive: true });
  setupFixtures();

  // `npm run test:e2e` is self-contained. Reuse a preview server that is
  // already running, otherwise start the project's own local server for the
  // duration of this run and stop it in finally.
  let serverUp = false;
  try {
    const probe = await fetch(BASE_URL, { signal: AbortSignal.timeout(1500) });
    serverUp = probe.ok;
  } catch (error) {
    serverUp = false;
  }
  if (!serverUp) {
    const url = new URL(BASE_URL);
    if (!["127.0.0.1", "localhost"].includes(url.hostname)) {
      throw new Error(`PINXI_URL 无法访问：${BASE_URL}`);
    }
    const port = url.port || "4173";
    ownedServer = spawn(process.execPath, [path.join(ROOT, "scripts", "serve.cjs"), port], {
      cwd: ROOT,
      stdio: "ignore",
      windowsHide: true,
    });
    try {
      await waitFor(
        async () => (await fetch(BASE_URL, { signal: AbortSignal.timeout(800) })).ok,
        8000,
        "自动启动本地预览服务"
      );
    } catch (error) {
      spawnSync("taskkill", ["/pid", String(ownedServer.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
      ownedServer = null;
      throw error;
    }
  }

  if (!fs.existsSync(CHROME)) throw new Error(`找不到 Chrome：${CHROME}`);
  console.log("启动本机 Chrome（headless，仅连接 localhost）…");
  chrome = spawn(
    CHROME,
    [
      "--headless=new",
      `--remote-debugging-port=${DEBUG_PORT}`,
      `--user-data-dir=${PROFILE}`,
      "--window-size=1440,1000",
      "--force-device-scale-factor=1",
      "--hide-scrollbars",
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-extensions",
      "--disable-background-networking",
      "--disable-component-update",
      "--disable-sync",
      "--metrics-recording-only",
      "--mute-audio",
      "about:blank",
    ],
    { stdio: ["ignore", "ignore", "pipe"], windowsHide: true }
  );
  chrome.stderr.on("data", (data) => {
    chromeLog = (chromeLog + data.toString()).slice(-8000);
  });

  let version;
  for (let i = 0; i < 80; i++) {
    try {
      version = await (await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/version`)).json();
      break;
    } catch (error) {
      await sleep(125);
    }
  }
  if (!version) throw new Error(`Chrome 调试端口未就绪\n${chromeLog}`);
  const pages = await (await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/list`)).json();
  const page = pages.find((p) => p.type === "page");
  if (!page) throw new Error("Chrome 没有可用的 page target");
  cdp = new CDP(page.webSocketDebuggerUrl);
  await cdp.open();
  await cdp.send("Page.enable");
  await cdp.send("Runtime.enable");
  await cdp.send("DOM.enable");
  try {
    await cdp.send("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: DOWNLOADS, eventsEnabled: true });
  } catch (error) {
    await cdp.send("Page.setDownloadBehavior", { behavior: "allow", downloadPath: DOWNLOADS });
  }
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false });
  const loaded = cdp.once("Page.loadEventFired");
  await cdp.send("Page.navigate", { url: BASE_URL });
  await loaded;
  await pageReady();

  console.log("\n[1] 初始界面与三联示例");
  const initial = await call(() => {
    const hidden = (id) => getComputedStyle(document.getElementById(id)).display === "none" || document.getElementById(id).hidden;
    return {
      title: document.title,
      emptyHidden: document.getElementById("emptyState").hidden,
      trayEmptyHidden: document.getElementById("trayEmpty").hidden,
      exportDisabled: document.getElementById("openExport").disabled,
      stageCount: document.getElementById("stageCount").textContent,
      overviewW: document.getElementById("overviewW").textContent,
      overviewPanelHidden: document.getElementById("overviewPanel").hidden,
      selectedPanelHidden: document.getElementById("selectedPanel").hidden,
      sampleButtons: document.querySelectorAll(".js-sample").length,
      canvas: Boolean(document.getElementById("stageCanvas")),
      scripts: Array.from(document.scripts).map((s) => s.getAttribute("src")),
    };
  });
  check(initial.emptyHidden === false, "初始显示空画布引导");
  check(initial.exportDisabled === true, "空画布禁止导出");
  check(initial.trayEmptyHidden === false, "初始素材盒显示空状态");
  check(await evaluate("document.getElementById('trayDetails').hidden"), "空素材盒不提供详情开关");
  check(initial.canvas === true, "主画布 canvas 已加载");
  check(initial.scripts.every((src) => src && src.startsWith("src/")), "仅加载本地脚本，无外链依赖", JSON.stringify(initial.scripts));
  await screenshot("01-empty-desktop");

  await loadSample();
  const sample = await call(() => ({
    stageCount: document.getElementById("stageCount").textContent,
    emptyHidden: document.getElementById("emptyState").hidden,
    exportDisabled: document.getElementById("openExport").disabled,
    overviewW: document.getElementById("overviewW").textContent,
    overviewH: document.getElementById("overviewH").textContent,
    placed: document.getElementById("overviewPlaced").textContent,
    sources: document.getElementById("overviewSources").textContent,
    trayItems: Array.from(document.querySelectorAll(".tray-item")).map((item) => ({
      name: item.querySelector(".tray-name").textContent,
      dims: item.querySelector(".tray-dims").textContent,
      meta: item.querySelector(".tray-meta").textContent,
      status: item.querySelector(".tray-onboard").textContent,
      thumbLoaded: item.querySelector("img").naturalWidth > 0,
    })),
    projectName: document.getElementById("projectName").value,
    zoom: document.getElementById("zoomReadout").textContent,
    undoDisabled: document.getElementById("undoBtn").disabled,
    toast: document.querySelector("#toastRegion .toast span") ? document.querySelector("#toastRegion .toast span").textContent : "",
  }));
  check(sample.stageCount.includes("1600 × 1700 px") && sample.stageCount.includes("3 张照片"), "示例上宽 1600×900、下两张 800×800 自动合为 1600×1700", sample.stageCount);
  check(sample.overviewW === "1600" && sample.overviewH === "1700", "右侧总览实时显示导出边界 1600×1700");
  check(sample.placed === "3" && sample.sources === "3" && sample.trayItems.length === 3, "三张示例全部进入素材盒并上板");
  check(sample.trayItems.every((x) => x.thumbLoaded && x.status === "已上板"), "素材盒显示真实预览缩略图与上板状态");
  check(sample.trayItems[0].dims === "1600 × 900 px" && sample.trayItems[1].dims === "800 × 800 px", "素材尺寸保留原始像素元数据");
  const trayDisclosure = (open) => call((expanded) => {
    const toggle = document.getElementById("trayDetails");
    const rows = Array.from(document.querySelectorAll("#trayList .tray-item"));
    const shown = (element) => Boolean(element.getClientRects().length) && getComputedStyle(element).visibility === "visible";
    return shown(toggle) && toggle.getAttribute("aria-expanded") === String(expanded) &&
      rows.length === 3 && rows.every((row) =>
        [".tray-name", ".tray-dims", ".tray-onboard"].every((selector) => shown(row.querySelector(selector))) &&
        [".tray-meta", ".tray-preview"].every((selector) => shown(row.querySelector(selector)) === expanded));
  }, open);
  check(await trayDisclosure(false), "素材盒默认保留文件名、原尺寸和上板状态");
  await clickSelector("#trayDetails");
  check(await trayDisclosure(true), "一次展开所有素材的格式、文件大小和预览尺寸");
  await clickSelector("#trayDetails");
  check(await trayDisclosure(false), "收起素材详情仍能核对三张照片状态");
  check(sample.exportDisabled === false, "有照片后可导出");
  check(sample.projectName === "潮汐组画", "示例项目名自动填入");
  console.log(`    当前缩放 ${sample.zoom}；提示：${sample.toast}`);
  // Let the confirmation toast fade so the reference capture shows the dock
  // and photo edges without any transient overlay.
  await sleep(5000);
  await screenshot("02-sample-desktop");
  check(cdp.errors.length === 0, "加载和生成示例期间无 JS 运行时错误", cdp.errors.join("\n"));

  console.log("\n[2] 指针拖动、吸附虚线、历史撤销/重做");
  const view = await viewGeometry();
  console.log(`    stage ${view.cw}×${view.ch}，zoom=${view.zoom.toFixed(4)}，pan=(${view.panX.toFixed(1)}, ${view.panY.toFixed(1)})`);
  // Warm square originally at (0,900,800,800). Move its centre near world
  // (813,1450): candidate x=413 snaps to 400 so its right edge lands on the
  // cool square's centre x=1200; y stays at 1050 (no y guide).
  const from = worldToScreen(view, 400, 1300);
  const to = worldToScreen(view, 400 + 413, 1300 + 150);
  let guideWasVisible = false;
  await dragScreen(from, to, {
    steps: 12,
    beforeRelease: async () => {
      await sleep(120);
      await screenshot("03-snapping-guide-desktop");
      // Check for distinct cyan guide pixels on the canvas while dragging.
      guideWasVisible = await call(() => {
        const canvas = document.getElementById("stageCanvas");
        const ctx = canvas.getContext("2d");
        const data = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
        let cyan = 0;
        for (let i = 0; i < data.length; i += 4) {
          if (data[i] < 130 && data[i + 1] > 220 && data[i + 2] > 200 && data[i + 3] > 200) cyan++;
        }
        return cyan > 80;
      });
    },
  });
  let selected = await call(() => ({
    name: document.getElementById("selectedName").textContent,
    x: document.getElementById("propX").value,
    y: document.getElementById("propY").value,
    w: document.getElementById("propW").value,
    h: document.getElementById("propH").value,
    title: document.getElementById("inspectorTitle").textContent,
    overviewHidden: document.getElementById("overviewPanel").hidden,
    selectedHidden: document.getElementById("selectedPanel").hidden,
    undoDisabled: document.getElementById("undoBtn").disabled,
    redoDisabled: document.getElementById("redoBtn").disabled,
    note: document.getElementById("scaleNote").textContent,
  }));
  check(guideWasVisible, "拖动中画布真实绘制了青色虚线辅助线");
  check(selected.name === "潮汐·赤砂.png", "点击拖动后属性面板显示被拖照片");
  check(selected.x === "400" && selected.y === "1050", "落点在实际 413→自动吸附到 x=400，未误吸 y=1050", JSON.stringify(selected));
  check(selected.w === "800" && selected.h === "800", "平移不改变原始节点尺寸 800×800");
  check(selected.undoDisabled === false && selected.redoDisabled === true, "拖动成为可撤销历史节点");
  check(selected.overviewHidden === true && selected.selectedHidden === false, "选中后切换到照片属性视图");
  check(selected.note.includes("1:1"), "属性提示仍在 1:1 原始像素状态", selected.note);
  await screenshot("04-selected-after-snap-desktop");

  await clickSelector("#undoBtn");
  check((await call(() => document.getElementById("propX").value + "," + document.getElementById("propY").value)) === "0,900", "撤销把照片恢复到 0,900");
  await clickSelector("#redoBtn");
  check((await call(() => document.getElementById("propX").value + "," + document.getElementById("propY").value)) === "400,1050", "重做恢复吸附后的 400,1050");
  await clickSelector("#undoBtn");
  check((await call(() => document.getElementById("propX").value + "," + document.getElementById("propY").value)) === "0,900", "再次撤销恢复原始拼图布局");
  check((await call(() => document.getElementById("redoBtn").disabled)) === false, "撤销后仍可重做");

  console.log("\n[3] 对角线拖动缩放与属性精确编辑");
  // Warm square is at (0,900)-(800,1700); drag its SE corner outward by +200,+200.
  const handleBefore = worldToScreen(view, 800, 1700);
  const handleAfter = worldToScreen(view, 1000, 1900);
  await mouseMove(handleBefore.x, handleBefore.y, 0);
  await sleep(60);
  const cursor = await call(() => document.getElementById("stageCanvas").style.cursor);
  check(cursor === "nwse-resize", "悬停选中照片的右下角手柄显示对角线缩放光标", cursor);
  await dragScreen(handleBefore, handleAfter, { steps: 12 });
  selected = await call(() => ({
    x: document.getElementById("propX").value,
    y: document.getElementById("propY").value,
    w: document.getElementById("propW").value,
    h: document.getElementById("propH").value,
    note: document.getElementById("scaleNote").textContent,
  }));
  check(selected.x === "0" && selected.y === "900", "对角缩放固定左上角锚点 (0,900)", JSON.stringify(selected));
  check(selected.w === "1000" && selected.h === "1000", "锁比例拖角点从 800×800 等比放大到 1000×1000", JSON.stringify(selected));
  check(selected.note.includes("按原图比例放大"), "属性提示按原图比例如实说明重采样放大", selected.note);
  await screenshot("05-resized-selected-desktop");

  // Undo back inside the fitted viewport, unlock aspect and drag the SE
  // corner to a different width/height ratio while keeping the NW anchor.
  await clickSelector("#undoBtn");
  check((await call(() => document.getElementById("propW").value + "×" + document.getElementById("propH").value)) === "800×800", "撤销对角放大还原 800×800");
  await clickSelector("#lockAspect");
  check((await call(() => document.getElementById("lockAspect").checked)) === false, "关闭等比锁定开关");
  const handleUnlockedFrom = worldToScreen(view, 800, 1700);
  const handleUnlockedTo = worldToScreen(view, 1050, 1650);
  await dragScreen(handleUnlockedFrom, handleUnlockedTo, { steps: 10 });
  selected = await call(() => ({
    w: document.getElementById("propW").value,
    h: document.getElementById("propH").value,
    note: document.getElementById("scaleNote").textContent,
    warningClass: document.getElementById("scaleNote").className,
  }));
  check(selected.w === "1050" && selected.h === "750", "关闭锁比例后可把右下角拉到 1050×750 非等比尺寸", JSON.stringify(selected));
  check(selected.warningClass.includes("is-warning") && selected.note.includes("非等比形变"), "非等比调整会出现形变保真警告", selected.note);
  await screenshot("06-nonproportional-warning-desktop");
  await clickSelector("#undoBtn");
  check((await call(() => document.getElementById("propW").value + "×" + document.getElementById("propH").value)) === "800×800", "撤销异形拉伸回到原始 800×800");
  // Re-check the lock because undo does not revert tool preference.
  if (!(await call(() => document.getElementById("lockAspect").checked))) await clickSelector("#lockAspect");
  check((await call(() => document.getElementById("lockAspect").checked)) === true, "等比锁定开关可重新开启");

  // Precise numeric edit with the aspect lock: 800×800 → W=960 makes H=960.
  await call(() => {
    const input = document.getElementById("propW");
    input.focus();
    input.value = "960";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
  });
  selected = await call(() => ({
    w: document.getElementById("propW").value,
    h: document.getElementById("propH").value,
    undoDisabled: document.getElementById("undoBtn").disabled,
  }));
  check(selected.w === "960" && selected.h === "960", "属性面板可按像素精确改 W=960 并联动 H=960", JSON.stringify(selected));
  // Arrow-key nudge after focusing canvas.
  const canvasPoint = worldToScreen(view, 800, 300);
  await mouseClick(canvasPoint.x, canvasPoint.y);
  let topSelected = await call(() => document.getElementById("selectedName").textContent);
  check(topSelected === "潮汐·暮色.png", "点击上层宽图后属性面板正确切换选中对象", topSelected);
  await keyPress("ArrowRight", "ArrowRight", 39);
  await keyPress("ArrowRight", "ArrowRight", 39);
  await keyPress("ArrowDown", "ArrowDown", 40);
  const nudged = await call(() => ({
    x: document.getElementById("propX").value,
    y: document.getElementById("propY").value,
    w: document.getElementById("propW").value,
  }));
  check(nudged.x === "2" && nudged.y === "1" && nudged.w === "1600", "方向键可微调选中照片 X/Y 各 1 px，不误改宽高", JSON.stringify(nudged));
  // Undo the three nudges so the sample is clean again.
  await clickSelector("#undoBtn");
  await clickSelector("#undoBtn");
  await clickSelector("#undoBtn");
  check((await call(() => document.getElementById("propX").value + "," + document.getElementById("propY").value)) === "0,0", "连续撤销三次微调恢复宽图位置");
  // The exact edit is still on the history branch; undo it as well.
  await clickSelector("#undoBtn");
  // Now top-level undo may point to either the last nudge or the edit depending on focus branch.
  const cleanupState = await call(() => ({
    w: document.getElementById("propW").value,
    h: document.getElementById("propH").value,
    overview: document.getElementById("overviewW").textContent + "×" + document.getElementById("overviewH").textContent,
    disabled: document.getElementById("undoBtn").disabled,
  }));
  console.log("    精确编辑/微调撤销后的整理状态：", JSON.stringify(cleanupState));

  // Reset through reload to get the pristine deterministic sample for export and file tests.
  await reload();
  await loadSample();
  const afterReload = await call(() => ({
    stageCount: document.getElementById("stageCount").textContent,
    w: document.getElementById("overviewW").textContent,
    h: document.getElementById("overviewH").textContent,
    projectName: document.getElementById("projectName").value,
  }));
  check(afterReload.w === "1600" && afterReload.h === "1700" && afterReload.projectName === "潮汐组画", "刷新后可从示例干净恢复", JSON.stringify(afterReload));

  console.log("\n[4] 导出对话框与真实下载文件");
  await clickSelector("#openExport");
  await waitFor(() => evaluate("document.getElementById('exportDialog').open"), 5000, "导出对话框打开");
  await sleep(500);
  let exp = await call(() => ({
    dims: document.getElementById("exportDims").textContent,
    scale: document.getElementById("pixelScaleOutput").textContent,
    quality: document.getElementById("encodeQualityOutput").textContent,
    qualityDisabled: document.getElementById("encodeQuality").disabled,
    qualityHint: document.getElementById("qualityHint").textContent,
    audit: document.getElementById("exportAuditDetail").textContent,
    warnings: Array.from(document.querySelectorAll("#exportWarnings li")).map((li) => li.textContent),
    errorHidden: document.getElementById("exportError").hidden,
    confirm: document.getElementById("confirmExportLabel").textContent,
    filename: document.getElementById("exportFilename").textContent,
    badge: document.getElementById("previewBadge").textContent,
    preview: (() => {
      const c = document.getElementById("exportPreview");
      const d = c.getContext("2d").getImageData(0, 0, c.width, c.height).data;
      let nonEmpty = 0;
      for (let i = 3; i < d.length; i += 4) if (d[i] > 0) nonEmpty++;
      return { w: c.width, h: c.height, nonEmpty };
    })(),
  }));
  check(exp.dims === "1,600 × 1,700 px" && exp.scale === "100%", "默认输出 100% 真实像素 1600×1700", JSON.stringify(exp));
  check(exp.qualityDisabled === true && exp.quality === "90%" && exp.qualityHint.includes("无损"), "PNG 模式禁用有损品质滑块并解释无损压缩");
  check(exp.confirm === "导出 PNG" && exp.filename.endsWith(".png"), "PNG 导出按钮与文件名正确");
  check(exp.audit.includes("3 张保持原图 1:1") && exp.warnings.length === 0 && exp.errorHidden === true, "未改尺寸的示例审计为 3 张原始像素、无警告", `${exp.audit} | ${JSON.stringify(exp.warnings)}`);
  check(exp.preview.nonEmpty > 5000, "导出对话框有非空棋盘格缩略预览", JSON.stringify(exp.preview));
  await screenshot("07-export-png-dialog-desktop");

  // Actual PNG at 100%: must be 1600×1700 and pixel-for-pixel equal to the
  // original sample bytes placed in the 3-photo layout.
  const png = await exportFile({ name: "pinxi-demo-png", mime: "image/png", scale: 100 });
  const pngDims = png.download && pngDimensions(png.download.bytes);
  check(Boolean(pngDims) && pngDims.width === 1600 && pngDims.height === 1700 && pngDims.mime === "image/png", "PNG 100% 真实下载文件为 1600×1700", JSON.stringify(pngDims));
  const pngHash = await evaluate(`(async () => {
    async function hashCanvas(canvas) {
      const data = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data;
      let h = 2166136261;
      for (let i = 0; i < data.length; i++) { h ^= data[i]; h = Math.imul(h, 16777619); }
      return (h >>> 0).toString(16).padStart(8, '0');
    }
    const files = await PinxiSamples.createSamples();
    const expected = document.createElement('canvas');
    expected.width = 1600; expected.height = 1700;
    const ctx = expected.getContext('2d');
    const placements = [[0,0],[0,900],[800,900]];
    for (let i = 0; i < files.length; i++) {
      const bm = await createImageBitmap(files[i].file);
      ctx.drawImage(bm, placements[i][0], placements[i][1]);
    }
    const actual = await createImageBitmap(await (await fetch('tests/artifacts/downloads/${png.download.name}')).blob());
    const exported = document.createElement('canvas');
    exported.width = actual.width; exported.height = actual.height;
    exported.getContext('2d').drawImage(actual, 0, 0);
    return { expected: await hashCanvas(expected), actual: await hashCanvas(exported), w: actual.width, h: actual.height, size: ${png.download.size} };
  })()`);
  check(pngHash.actual === pngHash.expected, "PNG 100% 成品全画布 RGBA 哈希与三张原图像素拼接完全一致（无缩放、无重采样）", JSON.stringify(pngHash));
  console.log(`    PNG 全像素成品：${png.download.name}，${png.download.size.toLocaleString()} bytes，RGBA hash ${pngHash.actual}`);

  // JPEG quality control: 100% pixels, quality 90 vs 100, both real downloads.
  await clickSelector("#openExport");
  await waitFor(() => evaluate("document.getElementById('exportDialog').open"), 5000, "再次打开导出");
  await sleep(180);
  await setExportOptions({ mime: "image/jpeg", quality: 90 });
  exp = await call(() => ({
    label: document.getElementById("encodeQualityOutput").textContent,
    disabled: document.getElementById("encodeQuality").disabled,
    hint: document.getElementById("qualityHint").textContent,
    confirm: document.getElementById("confirmExportLabel").textContent,
    filename: document.getElementById("exportFilename").textContent,
    dims: document.getElementById("exportDims").textContent,
    audit: document.getElementById("exportAuditDetail").textContent,
    warnings: Array.from(document.querySelectorAll("#exportWarnings li")).map((li) => li.textContent),
  }));
  check(exp.disabled === false && exp.label === "90%" && exp.hint.includes("品质不等于无损"), "切换 JPEG 后品质滑块启用并提示 90% 不等于无损", JSON.stringify(exp));
  check(exp.confirm === "导出 JPEG" && exp.filename.endsWith(".jpg") && exp.dims === "1,600 × 1,700 px", "JPEG 导出按钮、扩展名与真实尺寸正确");
  await screenshot("08-export-jpeg-dialog-desktop");
  const jpeg90 = await exportFile({ name: "pinxi-demo-q90", mime: "image/jpeg", quality: 90 });
  const j90 = jpeg90.download && jpegDimensions(jpeg90.download.bytes);
  check(Boolean(j90) && j90.width === 1600 && j90.height === 1700 && j90.mime === "image/jpeg", "JPEG q90 真实下载文件为 1600×1700", JSON.stringify(j90));
  await clickSelector("#openExport");
  await waitFor(() => evaluate("document.getElementById('exportDialog').open"), 5000, "打开导出设置 q100");
  await sleep(160);
  const jpeg100 = await exportFile({ name: "pinxi-demo-q100", mime: "image/jpeg", quality: 100 });
  const j100 = jpeg100.download && jpegDimensions(jpeg100.download.bytes);
  check(Boolean(j100) && j100.width === 1600 && j100.height === 1700, "JPEG q100 真实下载文件为 1600×1700", JSON.stringify(j100));
  check(jpeg100.download.size > jpeg90.download.size, "JPEG 品质 100% 的成品体积大于 90%，编码品质确实传入", `${jpeg100.download.size} vs ${jpeg90.download.size}`);
  console.log(`    JPEG q90 ${jpeg90.download.size.toLocaleString()} bytes；q100 ${jpeg100.download.size.toLocaleString()} bytes`);

  // PNG at 50% should produce exactly half each side and should be visibly different from full-size export.
  await clickSelector("#openExport");
  await waitFor(() => evaluate("document.getElementById('exportDialog').open"), 5000, "打开导出设置 50%");
  await sleep(160);
  await setExportOptions({ scale: 50, mime: "image/png" });
  const halfUi = await call(() => ({
    dims: document.getElementById("exportDims").textContent,
    badge: document.getElementById("previewBadge").textContent,
    warnings: Array.from(document.querySelectorAll("#exportWarnings li")).map((li) => li.textContent),
  }));
  check(halfUi.dims === "800 × 850 px" && halfUi.badge === "50% 像素" && halfUi.warnings.some((w) => w.includes("重采样")), "50% 输出预览显示真实尺寸 800×850 并警告重采样", JSON.stringify(halfUi));
  await screenshot("09-export-50pct-dialog-desktop");
  const pngHalf = await exportFile({ name: "pinxi-demo-half", mime: "image/png", scale: 50 });
  const halfDims = pngHalf.download && pngDimensions(pngHalf.download.bytes);
  check(Boolean(halfDims) && halfDims.width === 800 && halfDims.height === 850, "PNG 50% 真实下载为 800×850", JSON.stringify(halfDims));
  check(pngHalf.download.size < png.download.size, "50% 导出体积小于 100% 全像素文件", `${pngHalf.download.size} vs ${png.download.size}`);
  console.log(`    PNG 50% ${pngHalf.download.size.toLocaleString()} bytes`);

  // WebP available + 100% quality path.
  await clickSelector("#openExport");
  await waitFor(() => evaluate("document.getElementById('exportDialog').open"), 5000, "打开导出设置 WebP");
  await sleep(160);
  const webp = await exportFile({ name: "pinxi-demo-webp", mime: "image/webp", scale: 100, quality: 100 });
  const wHeader = webp.download && webpHeader(webp.download.bytes);
  check(Boolean(wHeader) && wHeader.mime === "image/webp", "WebP 真实下载文件带 RIFF/WEBP 文件头", JSON.stringify(wHeader));
  await sleep(150);
  check((await call(() => !document.getElementById("exportDialog").open)) === true, "导出完成后对话框关闭并回到画板");
  await screenshot("10-after-export-toast-desktop");
  check(cdp.errors.length === 0, "完整桌面交互/多格式导出期间无 JS 运行时错误", cdp.errors.join("\n"));

  console.log("\n[5] 用户自己的本地文件：打开文件选择器导入（不走示例）/ 多张 / 奇偶尺寸");
  await reload();
  const fixtures = [
    path.join(FIXTURES, "wide-320x180.png"),
    path.join(FIXTURES, "square-a-160.png"),
    path.join(FIXTURES, "square-b-160.png"),
    path.join(FIXTURES, "odd-37x53.png"),
  ];
  await setFilePicker(fixtures);
  await waitFor(() => evaluate("document.getElementById('overviewSources').textContent === '4'"), 15000, "四张本地文件生成预览并进入素材盒");
  await sleep(400);
  const imported = await call(() => ({
    placed: document.getElementById("overviewPlaced").textContent,
    sources: document.getElementById("overviewSources").textContent,
    stageCount: document.getElementById("stageCount").textContent,
    overviewW: document.getElementById("overviewW").textContent,
    overviewH: document.getElementById("overviewH").textContent,
    overviewPanelHidden: document.getElementById("overviewPanel").hidden,
    selectedPanelHidden: document.getElementById("selectedPanel").hidden,
    emptyVisible: !document.getElementById("emptyState").hidden,
    exportDisabled: document.getElementById("openExport").disabled,
    toast: Array.from(document.querySelectorAll("#toastRegion .toast span")).map((x) => x.textContent).join(" | "),
    tray: Array.from(document.querySelectorAll(".tray-item")).map((item) => ({
      name: item.querySelector(".tray-name").textContent,
      dims: item.querySelector(".tray-dims").textContent,
      meta: item.querySelector(".tray-meta").textContent,
      badge: item.querySelector(".tray-onboard").textContent,
      preview: item.querySelector(".tray-preview").textContent,
      loaded: item.querySelector("img").naturalWidth > 0,
      previewW: item.querySelector("img").naturalWidth,
      previewH: item.querySelector("img").naturalHeight,
    })),
  }));
  check(imported.placed === "0" && imported.sources === "4" && imported.tray.length === 4, "文件选择器一次导入 4 张真实 PNG，只加入素材盒，不擅自塞进拼图画布", JSON.stringify(imported));
  check(imported.overviewW === "—" && imported.overviewH === "—" && imported.stageCount === "等待第一张照片", "导入后画布仍为空，导出边界尚未被占用", JSON.stringify(imported));
  check(imported.emptyVisible && imported.overviewPanelHidden === false && imported.selectedPanelHidden === true && imported.exportDisabled === true, "等待用户放置时显示空画布与总览，不显示选中照片，导出暂不可用", JSON.stringify(imported));
  check(imported.toast.includes("加入素材盒") && imported.toast.includes("轻量预览") && imported.toast.includes("原图完整保留"), "导入反馈说明只生成预览进入素材盒并保留原图", imported.toast);
  check(imported.tray.every((x) => x.loaded && x.badge === "待放置"), "导入的每张真实照片都生成可解码缩略预览，标记待放置而非已上板", JSON.stringify(imported.tray));
  check(imported.tray[0].dims === "320 × 180 px" && imported.tray[3].dims === "37 × 53 px" && imported.tray[3].meta.includes("PNG"), "素材元数据保留原图像素、格式、大小；奇数尺寸 37×53 不取整", JSON.stringify(imported.tray[3]));
  check(imported.tray[0].preview === "预览 320×180" && imported.tray[3].preview === "预览 37×53" && imported.tray[0].previewW === 160 && imported.tray[0].previewH === 90 && imported.tray[3].previewW === 37, "素材盒只解码≤160px缩略图，不放大原图；画布另有≤1280px轻量预览", JSON.stringify(imported.tray.map((x) => [x.preview, x.previewW, x.previewH])));
  await screenshot("11-tray-preview-before-place-desktop");

  await clickSelector(".tray-place");
  await waitFor(() => evaluate("document.getElementById('overviewPlaced').textContent === '1'"), 5000, "点击加号将第一张预览素材放上画布");
  await sleep(250);
  const firstPlaced = await call(() => ({
    placed: document.getElementById("overviewPlaced").textContent,
    selectedName: document.getElementById("selectedName").textContent,
    selectedMeta: document.getElementById("selectedSourceMeta").textContent,
    w: document.getElementById("propW").value,
    h: document.getElementById("propH").value,
    note: document.getElementById("scaleNote").textContent,
    overviewW: document.getElementById("overviewW").textContent,
    overviewH: document.getElementById("overviewH").textContent,
    badge: document.querySelector(".tray-onboard").textContent,
    exportDisabled: document.getElementById("openExport").disabled,
  }));
  check(firstPlaced.placed === "1" && firstPlaced.badge === "已上板" && firstPlaced.exportDisabled === false, "用户点击加号后素材才上板，计数与导出按钮随之启用", JSON.stringify(firstPlaced));
  check(firstPlaced.selectedName === "wide-320x180.png" && firstPlaced.w === "320" && firstPlaced.h === "180" && firstPlaced.overviewW === "320" && firstPlaced.overviewH === "180", "第一张放置保持原像素 320×180，画布边界即时量出 320×180", JSON.stringify(firstPlaced));
  check(firstPlaced.note.includes("原图像素 1:1") && firstPlaced.note.includes("轻量预览") && firstPlaced.selectedMeta.includes("原图 320 × 180 px") && firstPlaced.selectedMeta.includes("屏幕预览 320 × 180 px"), "放置后属性区分原始像素与屏幕轻量预览", `${firstPlaced.note} | ${firstPlaced.selectedMeta}`);
  await screenshot("11b-first-photo-placed-desktop");

  const placeIndex = (index) => call((i) => document.querySelectorAll(".tray-place")[i].click(), index);
  const boardSize = () => call(() => ["overviewW", "overviewH"].map(id => document.getElementById(id).textContent).join("×"));
  await placeIndex(1);
  await placeIndex(2);
  check((await boardSize()) === "320×340", "上宽下方三图原尺寸紧贴，待放入的第四张不参与排版");
  await clickSelector("#undoBtn");
  check((await boardSize()) === "160×250", "撤销一次恢复加图前两张照片的完整排版");
  await clickSelector("#redoBtn");
  check((await boardSize()) === "320×340", "重做按原始尺寸恢复三图拼接，未累计缩放误差");
  await placeIndex(3);
  await waitFor(() => evaluate("document.getElementById('overviewPlaced').textContent === '4'"), 5000, "用户逐一放置其余三张预览素材");
  await sleep(250);
  const placed = await call(() => ({
    placed: document.getElementById("overviewPlaced").textContent,
    sources: document.getElementById("overviewSources").textContent,
    stageCount: document.getElementById("stageCount").textContent,
    selectedName: document.getElementById("selectedName").textContent,
    selectedMeta: document.getElementById("selectedSourceMeta").textContent,
    w: document.getElementById("propW").value,
    h: document.getElementById("propH").value,
    note: document.getElementById("scaleNote").textContent,
    overviewW: document.getElementById("overviewW").textContent,
    overviewH: document.getElementById("overviewH").textContent,
    badges: Array.from(document.querySelectorAll(".tray-onboard")).map((x) => x.textContent),
  }));
  check(placed.placed === "4" && placed.sources === "4" && placed.badges.every((x) => x === "已上板"), "四张素材都已按用户操作上板，不增加素材盒条目", JSON.stringify(placed));
  check(placed.selectedName === "odd-37x53.png" && placed.w === "37" && placed.h === "53" && placed.note.includes("原图像素 1:1"), "选中奇数尺寸照片默认 1:1，保留原始 37×53 px", JSON.stringify(placed));
  check(placed.selectedMeta.includes("原图 37 × 53 px") && placed.selectedMeta.includes("屏幕预览 37 × 53 px") && placed.selectedMeta.includes("PNG"), "属性元数据读取原始像素、格式与大小，同时列出预览尺寸", placed.selectedMeta);
  check(placed.overviewW === "357" && placed.overviewH === "340" && placed.stageCount.includes("4 张照片"), "四张混合比例照片自动拼成 357×340，极小图不拖累其他图的分辨率", `${placed.overviewW}×${placed.overviewH} | ${placed.stageCount}`);
  await screenshot("11-imported-real-files-desktop");
  check(cdp.errors.length === 0, "导入真实本地图片期间无 JS 错误", cdp.errors.join("\n"));
  // Export these imported photos at 100% to verify real input→output roundtrip dimensions.
  await clickSelector("#openExport");
  await waitFor(() => evaluate("document.getElementById('exportDialog').open"), 5000, "导入文件后导出面板打开");
  await sleep(220);
  const ownInfo = await call(() => ({
    dims: document.getElementById("exportDims").textContent,
    warnings: Array.from(document.querySelectorAll("#exportWarnings li")).map((li) => li.textContent),
    audit: document.getElementById("exportAuditDetail").textContent,
  }));
  console.log("    自己导入的 PNG 自动拼图导出信息：", JSON.stringify(ownInfo));
  check(ownInfo.audit.includes("4 张保持原图 1:1"), "审计确认 4 张自选照片全部原像素 1:1", ownInfo.audit);
  await clickSelector("#cancelExport");
  await sleep(100);
  check((await call(() => !document.getElementById("exportDialog").open)) === true, "返回调整按钮关闭对话框不丢失编辑");

  console.log("\n[6] 删除/恢复、素材复用与无硬性数量上限（小图验证）");
  // Select last imported tiny via property, already selected after reload? selection reset on reload then import last selected.
  // Remove using real Delete key; canvas should be focused from previous export? focus may be on export button after dialog close.
  // Click the tiny photo on the canvas via world coords from property values.
  const coords = await call(() => ({
    x: Number(document.getElementById("propX").value),
    y: Number(document.getElementById("propY").value),
    w: Number(document.getElementById("propW").value),
    h: Number(document.getElementById("propH").value),
  }));
  // Compute actual current view from exported fit formula is hard for non-sample bounds; use canvas click selection via inspector props first.
  // Click its tray place button instead to verify reuse: creates another node from the same source.
  await call(() => {
    const buttons = document.querySelectorAll(".tray-place");
    buttons[buttons.length - 1].click();
  });
  await sleep(250);
  const reused = await call(() => ({
    placed: document.getElementById("overviewPlaced").textContent,
    sources: document.getElementById("overviewSources").textContent,
    status: document.querySelectorAll(".tray-item")[3].querySelector(".tray-onboard").textContent,
    w: document.getElementById("propW").value,
    h: document.getElementById("propH").value,
  }));
  check(reused.placed === "5" && reused.sources === "4", "同一素材可再次上板复用，不需重复导入", JSON.stringify(reused));
  check(reused.status === "已上板 ×2" && reused.w === "37" && reused.h === "53", "素材盒计数同源多节点并保留原图尺寸", JSON.stringify(reused));
  await clickSelector("#removeSelected");
  await sleep(200);
  const removed = await call(() => ({
    placed: document.getElementById("overviewPlaced").textContent,
    sources: document.getElementById("overviewSources").textContent,
    status: document.querySelectorAll(".tray-item")[3].querySelector(".tray-onboard").textContent,
    selectedHidden: document.getElementById("selectedPanel").hidden,
    overviewHidden: document.getElementById("overviewPanel").hidden,
    toast: Array.from(document.querySelectorAll("#toastRegion .toast span")).map((x) => x.textContent).join(" | "),
  }));
  check(removed.placed === "4" && removed.sources === "4", "移除节点不删除素材盒里的原图", JSON.stringify(removed));
  check(removed.status === "已上板" && removed.overviewHidden === false && removed.selectedHidden === true, "移除一份复用实例后原素材仍在盒中且首份实例仍在画板，属性面板回总览", JSON.stringify(removed));
  await clickSelector("#undoBtn");
  await sleep(160);
  check((await call(() => document.getElementById("overviewPlaced").textContent)) === "5", "撤销可恢复被移除的画布实例");

  // Many smaller photos: use actual toolbar undo back to empty and re-import.
  // Check that adding more photos has no numeric cap in state/logic: 30 cards.
  await reload();
  // Reuse one 37×53 PNG through real file picker 24 times as distinct files list entries is not allowed equal paths maybe it is.
  const many = Array.from({ length: 24 }, () => path.join(FIXTURES, "odd-37x53.png"));
  // Browser file input may de-duplicate identical paths; use DOM.setFileInputFiles on a DataTransfer not available.
  // Instead click place repeatedly from a single imported source to prove the board has no count limit.
  await setFilePicker([path.join(FIXTURES, "odd-37x53.png")]);
  await waitFor(() => evaluate("document.getElementById('overviewSources').textContent === '1'"), 15000, "单张素材导入预览");
  await sleep(180);
  check((await call(() => document.getElementById("overviewPlaced").textContent)) === "0", "大量上板测试前确认素材只在盒中，画布未自动增加节点");
  for (let i = 0; i < 30; i++) {
    await evaluate("document.querySelector('.tray-place').click()");
  }
  await sleep(400);
  const manyState = await call(() => ({
    placed: document.getElementById("overviewPlaced").textContent,
    sources: document.getElementById("overviewSources").textContent,
    stageCount: document.getElementById("stageCount").textContent,
    overviewW: document.getElementById("overviewW").textContent,
    overviewH: document.getElementById("overviewH").textContent,
  }));
  check(manyState.placed === "30" && manyState.sources === "1", "连续上板 30 张同源引用无数量上限拦截", JSON.stringify(manyState));
  check(manyState.overviewW === "222" && manyState.overviewH === "265" && manyState.stageCount.includes("30 张照片"), "30 张 37×53 竖图自动拼成 6 列 5 行，保留全部像素", JSON.stringify(manyState));
  await screenshot("12-thirty-photo-board-desktop");

  console.log("\n[7] 键盘/吸附开关/清空后空状态");
  await clickSelector("#snapToggle");
  check((await call(() => document.getElementById("snapBtnText")?.textContent || document.getElementById("snapLabel").textContent + "|" + document.getElementById("snapToggle").getAttribute("aria-pressed"))) === "自由|false", "点击吸附开关切换为自由移动并同步 aria-pressed");
  await clickSelector("#snapToggle");
  check((await call(() => document.getElementById("snapLabel").textContent)) === "吸附", "吸附可重新开启");

  // Reload once more for mobile viewport checks.
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
  await reload();
  await sleep(350);
  const mobileInitial = await call(() => {
    const stage = document.getElementById("stage").getBoundingClientRect();
    return {
      innerWidth: window.innerWidth,
      docWidth: document.documentElement.scrollWidth,
      stage: { w: Math.round(stage.width), h: Math.round(stage.height) },
      trayOpen: document.body.classList.contains("tray-open"),
      inspectorOpen: document.body.classList.contains("inspector-open"),
      emptyVisible: !document.getElementById("emptyState").hidden,
      addVisible: (() => { const b = document.querySelector("#emptyState .js-add-photo"); return b ? b.getBoundingClientRect().width > 0 : false; })(),
      mobileButtons: Array.from(document.querySelectorAll(".mobile-only")).map((b) => b.getBoundingClientRect().width).filter((w) => w > 0).length,
    };
  });
  check(mobileInitial.innerWidth === 390 && mobileInitial.docWidth <= 390, "390×844 手机视口无横向溢出", JSON.stringify(mobileInitial));
  check(mobileInitial.emptyVisible && mobileInitial.addVisible, "手机空画布可看到添加照片入口");
  check(mobileInitial.mobileButtons >= 1, "手机端底部工具栏/抽屉入口可见");
  await screenshot("13-empty-mobile");
  await loadSample();
  const mobileSample = await call(() => {
    const rect = document.getElementById("stage").getBoundingClientRect();
    const c = document.getElementById("stageCanvas");
    const data = c.getContext("2d").getImageData(0, 0, c.width, c.height).data;
    let nonTransparent = 0;
    for (let i = 3; i < data.length; i += 4) if (data[i] > 200) nonTransparent++;
    return { stage: { w: Math.round(rect.width), h: Math.round(rect.height) }, zoom: document.getElementById("zoomReadout").textContent, count: document.getElementById("stageCount").textContent, nonTransparent, overviewHidden: document.getElementById("overviewPanel").hidden };
  });
  check(mobileSample.count.includes("1600 × 1700") && mobileSample.nonTransparent > 100000, "手机视口自动适配后仍完整绘制 3 张示例", JSON.stringify(mobileSample));
  await sleep(300);
  await screenshot("14-sample-mobile");
  await clickSelector("#mobileTrayToggle");
  await sleep(350);
  const trayDrawer = await call(() => ({
    trayOpen: document.body.classList.contains("tray-open"),
    inspectorOpen: document.body.classList.contains("inspector-open"),
    scrimHidden: document.getElementById("mobileScrim").hidden,
    trayRect: (() => { const r = document.getElementById("trayPanel").getBoundingClientRect(); return { left: Math.round(r.left), right: Math.round(r.right), w: Math.round(r.width), h: Math.round(r.height) }; })(),
    expanded: document.getElementById("mobileTrayToggle").getAttribute("aria-expanded"),
    items: document.querySelectorAll(".tray-item").length,
  }));
  check(trayDrawer.trayOpen && !trayDrawer.inspectorOpen && !trayDrawer.scrimHidden && trayDrawer.expanded === "true" && trayDrawer.items === 3, "手机素材抽屉可打开，显示三张已有照片", JSON.stringify(trayDrawer));
  await screenshot("15-tray-drawer-mobile");
  await clickSelector("#mobileScrim");
  await sleep(300);
  check((await call(() => !document.body.classList.contains("tray-open") && document.getElementById("mobileScrim").hidden)) === true, "点击遮罩可关闭手机素材抽屉");
  await clickSelector("#mobileInspectorToggle");
  await sleep(350);
  const insDrawer = await call(() => ({
    open: document.body.classList.contains("inspector-open"),
    overviewVisible: !document.getElementById("overviewPanel").hidden && document.getElementById("overviewPanel").getBoundingClientRect().width > 0,
    title: document.getElementById("inspectorTitle").textContent,
    expanded: document.getElementById("mobileInspectorToggle").getAttribute("aria-expanded"),
  }));
  check(insDrawer.open && insDrawer.overviewVisible && insDrawer.title === "画布总览" && insDrawer.expanded === "true", "手机属性抽屉可打开并显示画布总览", JSON.stringify(insDrawer));
  await screenshot("16-inspector-drawer-mobile");
  check(cdp.errors.length === 0, "手机视口与抽屉交互期间无 JS 错误", cdp.errors.join("\n"));

  console.log("\n[8] 真实拖放：从系统拖入图片文件、从素材盒拖到画布");
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false });
  await reload();
  const dropRect = await call(() => {
    const r = document.getElementById("stage").getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  });
  const wideFile = path.join(FIXTURES, "wide-320x180.png");
  // CDP drag data with real files feeds Chromium's native drag/drop pipeline.
  const fileDragData = {
    items: [{ mimeType: "application/octet-stream", data: "" }],
    files: [wideFile],
    dragOperationsMask: 1,
  };
  await cdp.send("Input.dispatchDragEvent", { type: "dragEnter", x: dropRect.x, y: dropRect.y, data: fileDragData });
  await sleep(160);
  const dragOverlay = await call(() => ({
    active: document.body.classList.contains("file-dragging"),
    overlayVisible: (() => { const v = document.getElementById("dropVeil"); return v ? getComputedStyle(v).visibility !== "hidden" && Number(getComputedStyle(v).opacity) > 0.5 : document.body.classList.contains("file-dragging"); })(),
  }));
  check(dragOverlay.active === true, "真实文件拖入窗口时显示「松手上板」遮罩", JSON.stringify(dragOverlay));
  await screenshot("17-file-drag-overlay-desktop");
  await cdp.send("Input.dispatchDragEvent", { type: "dragOver", x: dropRect.x, y: dropRect.y, data: fileDragData });
  await cdp.send("Input.dispatchDragEvent", { type: "drop", x: dropRect.x, y: dropRect.y, data: fileDragData });
  await waitFor(() => evaluate("document.getElementById('overviewSources').textContent === '1'"), 12000, "系统拖入的 PNG 被接收、生成预览并进入素材盒");
  await sleep(250);
  const dropped = await call(() => ({
    placed: document.getElementById("overviewPlaced").textContent,
    sources: document.getElementById("overviewSources").textContent,
    name: document.querySelector(".tray-name").textContent,
    dims: document.querySelector(".tray-dims").textContent,
    stillOver: document.body.classList.contains("file-dragging"),
    badge: document.querySelector(".tray-onboard").textContent,
    preview: document.querySelector(".tray-preview").textContent,
    previewW: document.querySelector(".tray-thumb img").naturalWidth,
    emptyVisible: !document.getElementById("emptyState").hidden,
    selectedHidden: document.getElementById("selectedPanel").hidden,
    toast: Array.from(document.querySelectorAll("#toastRegion .toast span")).map((x) => x.textContent).join(" | "),
  }));
  check(dropped.placed === "0" && dropped.sources === "1" && dropped.name === "wide-320x180.png" && dropped.dims === "320 × 180 px", "从系统拖入本地 PNG 只解码进素材盒，保持原图 320×180，不直接占用画板", JSON.stringify(dropped));
  check(dropped.stillOver === false && dropped.badge === "待放置" && dropped.preview === "预览 320×180" && dropped.previewW === 160 && dropped.emptyVisible && dropped.selectedHidden, "落下后遮罩收起，素材盒只解码 160×90 缩略图并待放置，画布仍为空", JSON.stringify(dropped));
  check(dropped.toast.includes("加入素材盒") && dropped.toast.includes("原图完整保留"), "系统拖入后的反馈明确说明预览入盒且保留原图", dropped.toast);

  // Native HTML5 drag from the material tray; intercept, then deliver the drag
  // to a free point on the board to create another instance of the source.
  const trayPoint = await call(() => {
    const r = document.querySelector(".tray-thumb").getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  });
  await cdp.send("Input.setInterceptDrags", { enabled: true });
  const intercepted = cdp.once("Input.dragIntercepted", 6000);
  await mousePress(trayPoint.x, trayPoint.y);
  for (let i = 1; i <= 12; i++) {
    await mouseMove(trayPoint.x + i * 9, trayPoint.y + i * 2, 1);
    await sleep(22);
  }
  const dragEvent = await intercepted;
  const trayDragData = dragEvent.data;
  const target = { x: dropRect.x + 180, y: dropRect.y + 90 };
  await cdp.send("Input.dispatchDragEvent", { type: "dragEnter", x: target.x, y: target.y, data: trayDragData });
  await cdp.send("Input.dispatchDragEvent", { type: "dragOver", x: target.x, y: target.y, data: trayDragData });
  await sleep(120);
  await screenshot("18-tray-drag-over-desktop");
  await cdp.send("Input.dispatchDragEvent", { type: "drop", x: target.x, y: target.y, data: trayDragData });
  await mouseRelease(target.x, target.y);
  await cdp.send("Input.setInterceptDrags", { enabled: false });
  await waitFor(() => evaluate("document.getElementById('overviewPlaced').textContent === '1'"), 6000, "从素材盒拖到画布的第一份实例上板");
  await sleep(250);
  const trayDragged = await call(() => ({
    placed: document.getElementById("overviewPlaced").textContent,
    sources: document.getElementById("overviewSources").textContent,
    status: document.querySelector(".tray-onboard").textContent,
    draggingClass: document.querySelector(".tray-item").classList.contains("is-dragging"),
    selected: document.getElementById("selectedName").textContent,
    w: document.getElementById("propW").value,
    h: document.getElementById("propH").value,
    toast: Array.from(document.querySelectorAll("#toastRegion .toast span")).map((x) => x.textContent).join(" | "),
  }));
  check(trayDragged.placed === "1" && trayDragged.sources === "1" && trayDragged.status === "已上板", "用鼠标把素材预览拖到画布才生成画布实例并更新已上板状态", JSON.stringify(trayDragged));
  check(trayDragged.draggingClass === false && trayDragged.selected === "wide-320x180.png" && trayDragged.w === "320" && trayDragged.h === "180" && trayDragged.toast.includes("已在落点放入"), "素材拖放结束后清理拖拽态，实例仍为原图 320×180", JSON.stringify(trayDragged));
  await screenshot("19-dragged-to-stage-desktop");
  check(cdp.errors.length === 0, "原生文件拖入与素材拖放期间无 JS 错误", cdp.errors.join("\n"));

  console.log("\n[9] 缩放吸附的真实鼠标轨迹 / 手动尺寸按原图比例联动");
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false });
  await reload();
  const WIDE = path.join(FIXTURES, "wide-320x180.png");
  const SQUARE_A = path.join(FIXTURES, "square-a-160.png");
  await setFilePicker([WIDE, SQUARE_A]);
  await waitFor(
    () => evaluate("document.getElementById('overviewSources').textContent === '2' && Array.from(document.querySelectorAll('.tray-thumb img')).length === 2 && Array.from(document.querySelectorAll('.tray-thumb img')).every(img => img.complete && img.naturalWidth > 0)"),
    10000,
    "导入用于缩放吸附的真实宽图与方图"
  );
  await sleep(180);
  await call(() => document.querySelectorAll(".tray-place")[0].click());
  await waitFor(() => evaluate("document.getElementById('overviewPlaced').textContent === '1'"), 6000, "宽图上板");
  await sleep(200);
  await call(() => document.querySelectorAll(".tray-place")[1].dispatchEvent(
    new MouseEvent("click", { bubbles: true, altKey: true })
  ));
  await waitFor(() => evaluate("document.getElementById('overviewPlaced').textContent === '2'"), 6000, "方图上板");
  await sleep(220);
  check((await boardSize()) === "528×180", "按 Alt 加图保留原尺寸及自由摆放间距");
  // Put the 160×160 square's top-left at (0,180), flush under the 320×180 wide photo.
  await commitInspectorField("propX", 0);
  await commitInspectorField("propY", 180);
  const readGeometry = async () => call(() => ({
    name: document.getElementById("selectedName").textContent,
    x: document.getElementById("propX").value,
    y: document.getElementById("propY").value,
    w: document.getElementById("propW").value,
    h: document.getElementById("propH").value,
    lock: document.getElementById("lockAspect").checked,
    note: document.getElementById("scaleNote").textContent,
    noteClass: document.getElementById("scaleNote").className,
    overviewW: document.getElementById("overviewW").textContent,
    overviewH: document.getElementById("overviewH").textContent,
    undoDisabled: document.getElementById("undoBtn").disabled,
    snapPressed: document.getElementById("snapToggle").getAttribute("aria-pressed"),
    snapLabel: document.getElementById("snapLabel").textContent,
  }));
  const squareReady = await readGeometry();
  check(squareReady.name === "square-a-160.png" && squareReady.x === "0" && squareReady.y === "180" && squareReady.w === "160" && squareReady.h === "160", "先把 160×160 方图贴到 320×180 宽图下方左侧，左上对齐", JSON.stringify(squareReady));
  await placeIndex(1);
  check((await boardSize()) === "528×340", "自由摆放下加图不覆盖手动位置");
  await clickSelector("#undoBtn");
  await keyPress("a", "KeyA", 65);
  check((await boardSize()) === "160×250", "按 A 从手动布局重新自动拼图");
  await clickSelector("#undoBtn");
  check((await boardSize()) === "320×340", "撤销自动拼图恢复手动布局");
  // Reselect the square after restoring the layout to test resize in the original view.
  await reload();
  await setFilePicker(fixtures.slice(0, 2));
  await waitFor(() => evaluate("document.querySelectorAll('.tray-place').length === 2"), 10000, "重新打开自由缩放测试素材");
  await call(() => document.querySelector(".tray-place").dispatchEvent(
    new MouseEvent("click", { bubbles: true, altKey: true })
  ));
  await placeIndex(1);
  await commitInspectorField("propX", 0);
  await commitInspectorField("propY", 180);
  await screenshot("20-square-ready-for-diagonal-resize-desktop");
  // Renderer is fit to the first 320×180 photo at zoom 1. Drag the selected
  // square's SE corner toward the wide photo's centre (160,90) and the other
  // square's centre (240,260), using real CDP mouse events.
  const resizeView = await fittedViewForBounds({ minX: 0, minY: 0, width: 320, height: 180 });
  const corner = worldToScreen(resizeView, 160, 340);
  const stretchTo = worldToScreen(resizeView, 313, 493);
  await mouseMove(corner.x, corner.y, 0);
  await sleep(60);
  const cornerCursor = await call(() => document.getElementById("stageCanvas").style.cursor);
  check(cornerCursor === "nwse-resize", "悬停方图右下角手柄时进入对角线缩放态", cornerCursor);
  await mousePress(corner.x, corner.y);
  await sleep(55);
  let liveResize;
  for (let i = 1; i <= 12; i++) {
    const t = i / 12;
    const e = t * t * (3 - 2 * t);
    await mouseMove(corner.x + (stretchTo.x - corner.x) * e, corner.y + (stretchTo.y - corner.y) * e, 1);
    await sleep(24);
    if (i === 12) {
      await sleep(120);
      liveResize = await readGeometry();
      liveResize.cyanPixels = await countCyanGuidePixels();
      await screenshot("21-resize-snapped-cyan-guides-desktop");
    }
  }
  check(squareReady.snapPressed === "true" && liveResize.snapPressed === "true" && liveResize.lock === true, "缩放吸附默认开启，并沿用等比锁定", JSON.stringify(liveResize));
  check(liveResize.w === "320" && liveResize.h === "320" && liveResize.x === "0" && liveResize.y === "180", "尚未松手时对角缩放已被中线/边线吸附：方图左侧对齐宽图中线并放大到 320×320", JSON.stringify(liveResize));
  check(liveResize.cyanPixels > 80, "缩放过程中实际画出青色建议虚线（读取 stageCanvas 像素）", String(liveResize.cyanPixels));
  await mouseRelease(stretchTo.x, stretchTo.y);
  await sleep(180);
  const snappedResize = await readGeometry();
  snappedResize.cyanPixels = await countCyanGuidePixels();
  check(snappedResize.w === "320" && snappedResize.h === "320" && snappedResize.x === "0" && snappedResize.y === "180", "松开鼠标后保留吸附后的 320×320，无 1–2 px 缝", JSON.stringify(snappedResize));
  check(snappedResize.note.includes("按原图比例放大到 200%") && snappedResize.noteClass.includes("is-scaled") && !snappedResize.noteClass.includes("is-warning"), "缩放后的比例提示仍以方图原始比例和真实放大倍率为准", snappedResize.note);
  check(snappedResize.cyanPixels < liveResize.cyanPixels / 2, "结束缩放后建议虚线已收起", `${liveResize.cyanPixels} → ${snappedResize.cyanPixels}`);
  await screenshot("22-after-snapped-resize-desktop");
  await clickSelector("#undoBtn");
  await sleep(140);
  const undoneResize = await readGeometry();
  const idleCyanPixels = await countCyanGuidePixels();
  check(undoneResize.w === "160" && undoneResize.h === "160" && undoneResize.x === "0" && undoneResize.y === "180", "撤销一次即可还原吸附前的 160×160 尺寸与位置", JSON.stringify(undoneResize));
  // Same physical diagonal pull with snapping switched OFF must stay free.
  await clickSelector("#snapToggle");
  await sleep(80);
  const snapOff = await readGeometry();
  check(snapOff.snapPressed === "false" && snapOff.snapLabel === "自由", "吸附开关可临时关闭为自由缩放", JSON.stringify(snapOff));
  await mouseMove(corner.x, corner.y, 0);
  await sleep(70);
  await mousePress(corner.x, corner.y);
  await sleep(55);
  let freeLive;
  for (let i = 1; i <= 12; i++) {
    const t = i / 12;
    const e = t * t * (3 - 2 * t);
    await mouseMove(corner.x + (stretchTo.x - corner.x) * e, corner.y + (stretchTo.y - corner.y) * e, 1);
    await sleep(24);
  }
  await sleep(120);
  freeLive = await readGeometry();
  freeLive.cyanPixels = await countCyanGuidePixels();
  await screenshot("23-resize-snap-off-free-desktop");
  await mouseRelease(stretchTo.x, stretchTo.y);
  await sleep(170);
  const freeDone = await readGeometry();
  const freeSide = Number(freeLive.w);
  check(Number.isInteger(freeSide) && freeSide >= 310 && freeSide <= 316 && freeLive.w === freeLive.h && freeDone.w === freeLive.w && freeDone.h === freeLive.h, "关闭吸附后同样的像素轨迹保持自由等比尺寸，不跳到 320", JSON.stringify({ freeLive, freeDone }));
  check(freeLive.cyanPixels <= Math.max(30, idleCyanPixels + 5), "关闭吸附时拖动缩放不显示吸附建议线（对比空闲画布的青蓝取样基线）", `空闲 ${idleCyanPixels} → 拖动 ${freeLive.cyanPixels}`);
  check(freeDone.x === "0" && freeDone.y === "180", "关闭吸附缩放仍固定对角锚点 (0,180)", JSON.stringify(freeDone));
  await clickSelector("#undoBtn");
  await sleep(130);
  await clickSelector("#snapToggle");
  await sleep(80);
  const snapOnAgain = await readGeometry();
  check(snapOnAgain.w === "160" && snapOnAgain.snapPressed === "true" && snapOnAgain.snapLabel === "吸附", "撤销自由缩放并重新开启吸附", JSON.stringify(snapOnAgain));

  // A single wide source: edit W/H by hand. Original 320×180 is 16:9, and the
  // linked field must be computed even if the photo was first distorted.
  await reload();
  await setFilePicker([WIDE]);
  await waitFor(
    () => evaluate("document.getElementById('overviewSources').textContent === '1' && Array.from(document.querySelectorAll('.tray-thumb img')).every(img => img.complete && img.naturalWidth > 0)"),
    10000,
    "导入单张宽图验证手动像素"
  );
  await sleep(180);
  await call(() => document.querySelector(".tray-place").click());
  await waitFor(() => evaluate("document.getElementById('overviewPlaced').textContent === '1'"), 6000, "单张宽图上板");
  await sleep(220);
  const manualStart = await readGeometry();
  check(manualStart.name === "wide-320x180.png" && manualStart.w === "320" && manualStart.h === "180" && manualStart.lock === true, "手动尺寸测试从原图 320×180、默认等比锁定开始", JSON.stringify(manualStart));
  await clickSelector("#lockAspect");
  check((await call(() => document.getElementById("lockAspect").checked)) === false, "先关闭锁定做一次非等比调整");
  await commitInspectorField("propW", 150);
  const distorted = await readGeometry();
  check(distorted.w === "150" && distorted.h === "180" && distorted.noteClass.includes("is-warning") && distorted.note.includes("非等比形变") && distorted.note.includes("16:9"), "关闭锁定时仅改 W=150 才允许产生 5:6 形变，并明确警告", JSON.stringify(distorted));
  await clickSelector("#lockAspect");
  check((await call(() => document.getElementById("lockAspect").checked)) === true, "重新开启等比锁定，准备手动改像素");
  await commitInspectorField("propW", 800);
  const wider = await readGeometry();
  check(wider.w === "800" && wider.h === "450" && wider.noteClass.includes("is-scaled") && !wider.noteClass.includes("is-warning") && wider.note.includes("按原图比例放大到 250%"), "重新锁定后输入 W=800，自动按原图 16:9 算得 H=450（不是照抄成 800）", JSON.stringify(wider));
  await commitInspectorField("propH", 225);
  const narrower = await readGeometry();
  check(narrower.w === "400" && narrower.h === "225" && narrower.noteClass.includes("is-scaled") && narrower.note.includes("按原图比例") && narrower.note.includes("125%"), "再手动输入 H=225，反算 W=400 且保持 16:9", JSON.stringify(narrower));
  await commitInspectorField("propW", 100);
  const rounded = await readGeometry();
  check(rounded.w === "100" && rounded.h === "56" && rounded.overviewW === "100" && rounded.overviewH === "56", "不能整除的手动输入也自动取整：W=100 → H=56，画布边界同步 100×56", JSON.stringify(rounded));
  check(rounded.noteClass.includes("is-scaled") && !rounded.noteClass.includes("is-warning") && rounded.note.includes("按原图比例缩到 31%") && rounded.note.includes("整数像素已取整"), "整数取整后的比例说明不含糊，标明 31% 与原图重采样", rounded.note);
  await screenshot("24-manual-size-original-aspect-desktop");
  check(cdp.errors.length === 0, "真实缩放吸附、自由缩放与手动联动编辑期间无 JS 错误", cdp.errors.join("\n"));

  console.log("\n[10] 1200 万像素真图：只生成压缩预览入盒，100% 导出读取完整原像素");
  const BIG_W = 4000;
  const BIG_H = 3000;
  const BIG_PATH = path.join(FIXTURES, "large-photo-4000x3000.png");
  const bigPaint = (x, y) => [
    (x * 7 + y * 13 + ((x * y) >> 5)) & 255,
    (x * 11 ^ y * 5 ^ ((x + y) >> 2)) & 255,
    ((x * x + y * y * 3) ^ (x * 13)) & 255,
    255,
  ];
  const fixtureStarted = Date.now();
  makeFixturePng(BIG_W, BIG_H, bigPaint, BIG_PATH);
  const bigFileSize = fs.statSync(BIG_PATH).size;
  console.log(`    已生成高熵 4000×3000 真 PNG（${bigFileSize.toLocaleString("en-US")} bytes，fixture 生成 ${Date.now() - fixtureStarted} ms）`);
  await reload();
  // Instrument only the public canvas encoder to measure the actual encoded
  // preview blobs; the application and its rendering path are unchanged.
  await call(() => {
    window.__pinxiTestEncodedBlobs = [];
    const nativeToBlob = HTMLCanvasElement.prototype.toBlob;
    HTMLCanvasElement.prototype.toBlob = function (callback, ...args) {
      const canvas = this;
      return nativeToBlob.call(this, (blob) => {
        if (blob) {
          window.__pinxiTestEncodedBlobs.push({ type: blob.type, size: blob.size, width: canvas.width, height: canvas.height });
        }
        callback(blob);
      }, ...args);
    };
  });
  const importStarted = Date.now();
  await setFilePicker([BIG_PATH]);
  await waitFor(
    () => evaluate("document.getElementById('overviewSources').textContent === '1' && Array.from(document.querySelectorAll('.tray-thumb img')).length === 1 && document.querySelector('.tray-thumb img').complete && document.querySelector('.tray-thumb img').naturalWidth > 0"),
    30000,
    "大图仅解码并构建轻量预览"
  );
  const largeImportMs = Date.now() - importStarted;
  await sleep(250);
  const bigImported = await call(async () => {
    const img = document.querySelector(".tray-thumb img");
    const thumbBlob = await fetch(img.src).then((response) => response.blob());
    return {
      sources: document.getElementById("overviewSources").textContent,
      placed: document.getElementById("overviewPlaced").textContent,
      dims: document.querySelector(".tray-dims").textContent,
      badge: document.querySelector(".tray-onboard").textContent,
      previewBadge: document.querySelector(".tray-preview").textContent,
      imgWidth: img.naturalWidth,
      imgHeight: img.naturalHeight,
      srcScheme: img.src.split(":")[0],
      thumbBlobType: thumbBlob.type,
      thumbBlobSize: thumbBlob.size,
      encodedBlobs: window.__pinxiTestEncodedBlobs || [],
      stageCount: document.getElementById("stageCount").textContent,
      emptyVisible: !document.getElementById("emptyState").hidden,
      selectedHidden: document.getElementById("selectedPanel").hidden,
      overviewHidden: document.getElementById("overviewPanel").hidden,
      overviewW: document.getElementById("overviewW").textContent,
      overviewH: document.getElementById("overviewH").textContent,
      exportDisabled: document.getElementById("openExport").disabled,
    };
  });
  check(bigFileSize > 5000000 && bigImported.dims === "4000 × 3000 px" && bigImported.sources === "1", "生成并导入超过 5 MB 的 4000×3000 高熵真 PNG，素材盒保留原图尺寸元数据", JSON.stringify({ bigFileSize, bigImported }));
  check(bigImported.placed === "0" && bigImported.badge === "待放置" && bigImported.emptyVisible && bigImported.selectedHidden && bigImported.overviewHidden === false && bigImported.exportDisabled === true && bigImported.overviewW === "—" && bigImported.stageCount === "等待第一张照片", "大图导入后仍只进素材盒，不自动塞进拼图，不占用边界也不启用导出", JSON.stringify(bigImported));
  check(bigImported.srcScheme === "blob" && bigImported.thumbBlobType === "image/webp" && bigImported.imgWidth === 160 && bigImported.imgHeight === 120 && bigImported.thumbBlobSize < 100000, "4000×3000 大图的素材盒位图被压缩为 160×120 WebP，不把 12 MP 原图铺进 DOM", JSON.stringify(bigImported));
  check(bigImported.previewBadge === "预览 1280×960", "画布预览被限制在 1280×960（长边不超过 1280 px），不是 4000×3000 全量解码", JSON.stringify(bigImported));
  const encoded = bigImported.encodedBlobs;
  console.log(`    压缩审计：原图 ${bigFileSize.toLocaleString("en-US")} bytes；${encoded.map((item) => `${item.width}×${item.height} ${item.type} ${item.size.toLocaleString("en-US")} bytes`).join("；")}；解码、压缩、缩略图合计 ${largeImportMs} ms。`);
  check(encoded.some((item) => item.type === "image/webp" && item.width === 1280 && item.height === 960 && item.size > 0) && encoded.some((item) => item.type === "image/webp" && item.width === 160 && item.height === 120 && item.size > 0) && encoded.every((item) => item.type === "image/webp" && item.size < 1500000) && encoded.reduce((sum, item) => sum + item.size, 0) < bigFileSize * 0.2, "实测压缩出 1280×960 与 160×120 两个有损 WebP 内存预览，合计远小于原始 PNG 体积", JSON.stringify({ original: bigFileSize, previews: encoded, importMs: largeImportMs }));
  check(largeImportMs < 15000, "大图导入、缩放预览与缩略图编码在真实浏览器中及时完成（记录耗时而非固定性能承诺）", `${largeImportMs} ms`);
  await screenshot("25-large-photo-imported-to-tray-only-desktop");
  await call(() => document.querySelector(".tray-place").click());
  await waitFor(() => evaluate("document.getElementById('overviewPlaced').textContent === '1' && document.getElementById('selectedName').textContent === 'large-photo-4000x3000.png'"), 6000, "待放置的大图按用户点击才上板");
  await sleep(240);
  const bigPlaced = await call(() => ({
    name: document.getElementById("selectedName").textContent,
    meta: document.getElementById("selectedSourceMeta").textContent,
    x: document.getElementById("propX").value,
    y: document.getElementById("propY").value,
    w: document.getElementById("propW").value,
    h: document.getElementById("propH").value,
    note: document.getElementById("scaleNote").textContent,
    overviewW: document.getElementById("overviewW").textContent,
    overviewH: document.getElementById("overviewH").textContent,
    trayBadge: document.querySelector(".tray-onboard").textContent,
    trayPreview: document.querySelector(".tray-preview").textContent,
    selectedThumbW: document.getElementById("selectedThumb").naturalWidth,
    selectedThumbH: document.getElementById("selectedThumb").naturalHeight,
    exportDisabled: document.getElementById("openExport").disabled,
  }));
  check(bigPlaced.name === "large-photo-4000x3000.png" && bigPlaced.x === "0" && bigPlaced.y === "0" && bigPlaced.w === "4000" && bigPlaced.h === "3000" && bigPlaced.overviewW === "4000" && bigPlaced.overviewH === "3000" && bigPlaced.exportDisabled === false, "用户点击加号后大图以完整 4000×3000 的原始画布尺寸上板，导出边界自动为 4000×3000", JSON.stringify(bigPlaced));
  check(bigPlaced.meta.includes("原图 4000 × 3000 px") && bigPlaced.meta.includes("屏幕预览 1280 × 960 px") && bigPlaced.trayPreview === "预览 1280×960" && bigPlaced.selectedThumbW === 160 && bigPlaced.selectedThumbH === 120 && bigPlaced.trayBadge === "已上板", "属性面板明确区分 4000×3000 原图与 1280×960 工作预览，缩略图仍仅 160×120", JSON.stringify(bigPlaced));
  check(bigPlaced.note.includes("100% 导出会读取原图") && bigPlaced.note.includes("全部原始像素"), "大图默认保持原图 1:1，并说明 100% 导出来源是原始文件", bigPlaced.note);
  await screenshot("26-large-photo-placed-with-compressed-preview-desktop");
  await clickSelector("#openExport");
  await waitFor(() => evaluate("document.getElementById('exportDialog').open === true"), 4000, "打开大图导出对话框");
  const bigExport = await exportFile({ name: "pinxi-large-100", mime: "image/png", scale: 100 });
  const bigPng = pngDimensions(bigExport.download.bytes);
  check(bigExport.ui.dims.includes("4,000 × 3,000") && bigPng.width === 4000 && bigPng.height === 3000 && bigExport.download.size > 5000000, "100% 导出真实下载的 PNG 为 4000×3000，而非 1280×960 预览放大", JSON.stringify({ ui: bigExport.ui, bytes: bigExport.download.size }));
  const decodedBig = decodeRgbaPng(bigExport.download.bytes);
  const expectedRgba = Buffer.alloc(BIG_W * BIG_H * 4);
  for (let y = 0; y < BIG_H; y++) {
    for (let x = 0; x < BIG_W; x++) {
      const p = bigPaint(x, y);
      const i = (y * BIG_W + x) * 4;
      expectedRgba[i] = p[0];
      expectedRgba[i + 1] = p[1];
      expectedRgba[i + 2] = p[2];
      expectedRgba[i + 3] = p[3];
    }
  }
  const expectedDigest = crypto.createHash("sha256").update(expectedRgba).digest("hex");
  check(decodedBig.sha256 === expectedDigest, "将下载成品解码为 RGBA，对全部 12,000,000 个像素与原始 PNG 做 SHA-256 比对：100% 导出逐像素完全一致", `export ${bigExport.download.size} bytes；RGBA SHA-256 ${expectedDigest}`);
  const trayAfterExport = await call(() => ({
    stillOnePlaced: document.getElementById("overviewPlaced").textContent,
    stillOneSource: document.getElementById("overviewSources").textContent,
    trayPreview: document.querySelector(".tray-preview").textContent,
    thumbW: document.querySelector(".tray-thumb img").naturalWidth,
    w: document.getElementById("propW").value,
    h: document.getElementById("propH").value,
  }));
  check(trayAfterExport.stillOnePlaced === "1" && trayAfterExport.stillOneSource === "1" && trayAfterExport.trayPreview === "预览 1280×960" && trayAfterExport.thumbW === 160 && trayAfterExport.w === "4000" && trayAfterExport.h === "3000", "导出全像素成品后工作画布仍使用轻量预览，原图没有降采样或被替换", JSON.stringify(trayAfterExport));
  check(cdp.errors.length === 0, "大图导入、放置与 100% 导出期间无 JS 运行时错误", cdp.errors.join("\n"));

  console.log("\n[回归] 大图恢复、素材双击和示例历史");
  const readBoard = () => call(() => ({
    count: document.getElementById("overviewPlaced").textContent,
    zoom: document.getElementById("zoomReadout").textContent,
    width: document.getElementById("overviewW").textContent,
    name: document.getElementById("projectName").value,
  }));
  const previous = await readBoard();
  await clickSelector("#undoBtn");
  const empty = await readBoard();
  await clickSelector("#redoBtn");
  const restored = await readBoard();
  const point = await call(() => {
    const r = document.querySelector(".tray-thumb").getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  });
  await mouseClick(point.x, point.y);
  const single = await readBoard();
  await mousePress(point.x, point.y, 2);
  await mouseRelease(point.x, point.y, 2);
  const double = await readBoard();
  if (double.count === "2") await clickSelector("#undoBtn");
  const undone = await readBoard();

  await commitInspectorField("projectName", "海边旅行");
  const center = await call(() => {
    const r = document.getElementById("stageCanvas").getBoundingClientRect();
    return { x: r.left + r.width / 2 + 40, y: r.top + r.height / 2 + 40 };
  });
  await mouseClick(center.x, center.y);
  await keyPress("Delete", "Delete", 46);
  check((await readBoard()).count === "0", "移除最后一张大图后可从画布打开示例");
  await clickSelector("#emptyState .js-sample");
  await waitFor(() => evaluate("document.getElementById('overviewPlaced').textContent === '3'"), 10000, "空板再次打开示例");
  const example = await readBoard();
  await clickSelector("#undoBtn");
  const beforeExample = await readBoard();
  await clickSelector("#undoBtn");
  const priorLayout = await readBoard();
  console.log(JSON.stringify({ previous, empty, restored, single, double, undone, example, beforeExample, priorLayout }));
  check(empty.count === "0" && restored.count === "1" && restored.zoom === previous.zoom && restored.zoom !== "100%", "从空画布重做时重新适配 4000×3000 大图");
  check(single.count === "1" && double.count === "2" && undone.count === "1", "单击素材不放置，双击只添加一张，可一次撤销");
  check(example.name === "海边旅行" && beforeExample.count === "0", "打开示例保留自定义项目名，可撤销回空画布");
  check(priorLayout.count === "1" && priorLayout.width === "4000", "撤销示例再撤销删除可找回原布局");
  check(cdp.errors.length === 0, "恢复和双击期间无 JS 运行时错误", cdp.errors.join("\n"));

  // The wide photo is inserted second. Validate the exported pixels against
  // the original fixture rows, independently of the app's layout algorithm.
  await reload();
  await setFilePicker(fixtures);
  await waitFor(() => evaluate("document.querySelectorAll('.tray-place').length === 4"), 10000, "混合顺序测试素材就绪");
  for (const i of [1, 0, 2]) await placeIndex(i);
  check((await boardSize()) === "320×340", "横图第二个放入时自动合并两张方图，保留横图原尺寸");
  await clickSelector("#openExport");
  const collage = await exportFile({ name: "pinxi-mixed", mime: "image/png", scale: 100 });
  const decoded = decodeRgbaPng(collage.download.bytes);
  const expected = Buffer.alloc(320 * 340 * 4);
  for (const [index, x, y] of [[0, 0, 0], [1, 0, 180], [2, 160, 180]]) {
    const image = decodeRgbaPng(fs.readFileSync(fixtures[index]));
    const stride = image.width * 4;
    for (let row = 0; row < image.height; row++) {
      image.rgba.copy(expected, ((row + y) * 320 + x) * 4, row * stride, (row + 1) * stride);
    }
  }
  check(decoded.width === 320 && decoded.height === 340 && decoded.rgba.equals(expected),
    "自动拼图实际导出的 PNG 与三张原始图片逐像素相同，无缝隙、无错位");
  await commitInspectorField("projectName", "pinxi-proof");
  await clickSelector("#openExport");
  await clickSelector("#openProof");
  await waitFor(() => evaluate("document.getElementById('proofDialog').open"), 10000, "读取原图校片");
  check(await call(() => document.getElementById("proofJoint").length === 2 &&
    document.getElementById("proofSplit").hidden), "从真实横竖边界识别两道接缝，默认整幅不挡画面");
  await clickSelector("#proofZoom");
  await clickSelector("#proofDialog [data-gap='12']");
  await call(() => {
    const picker = document.getElementById("proofJoint");
    picker.selectedIndex = 1;
    picker.dispatchEvent(new Event("change"));
  });
  await clickSelector("#proofDialog [data-gap='6']");
  await clickSelector("#proofDialog [data-mode='joint']");
  await call(() => document.getElementById("proofSplit").focus());
  await keyPress("Home", "Home", 36);
  check(await call(() => document.getElementById("proofSplit").value === "0"), "拖线可用键盘移至画面边缘");
  await clickSelector("#proofDialog [data-mode='tone']");
  await clickSelector("#proofSave");
  const resultProof = decodeRgbaPng((await waitForDownload("pinxi-proof.png")).bytes);
  for (let y = 0; y < 340; y++) {
    for (let x = 0; x < 320; x++) {
      if ((y >= 174 && y < 186) || (y >= 180 && x >= 157 && x < 163)) {
        expected.writeUInt32BE(0xfdf7e3ff, (y * 320 + x) * 4);
      }
    }
  }
  check(resultProof.width === 320 && resultProof.height === 340 && resultProof.rgba.equals(expected),
    "比色时导出仍是彩色 PNG，横缝 12 px、竖缝 6 px 及其他像素全部符合预期");
  check((await boardSize()) === "320×340" && await call(() => !document.querySelector("dialog[open]")),
    "校片完成后回到原画板，尺寸保持不变");
  check(cdp.errors.length === 0, "自动拼图及导出期间无 JS 运行时错误", cdp.errors.join("\n"));

  console.log(`\n全部通过：${results.length} 项真实浏览器断言。`);
  console.log(`截图：${SHOTS}`);
  console.log(`下载成品：${DOWNLOADS}`);
}

main()
  .catch((error) => {
    console.error("\nE2E 失败：", error.stack || error.message || error);
    if (cdp && cdp.errors.length) console.error("页面错误：", cdp.errors.join("\n"));
    if (chromeLog) console.error("Chrome 日志尾部：\n", chromeLog.slice(-2500));
    process.exitCode = 1;
  })
  .finally(() => {
    try {
      if (cdp && cdp.ws) cdp.ws.close();
    } catch (error) {
      /* ignore */
    }
    if (chrome && chrome.pid) {
      spawnSync("taskkill", ["/pid", String(chrome.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
    }
    if (ownedServer && ownedServer.pid) {
      spawnSync("taskkill", ["/pid", String(ownedServer.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
    }
  });
