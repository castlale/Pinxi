#!/usr/bin/env node
/*
 * Minimal localhost-only static server for 拼汐 PINXI. No dependencies.
 * Usage: node scripts/serve.cjs [port]    (or set PINXI_PORT)
 */
"use strict";

const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.resolve(__dirname, "..");
const PORT = Number(process.argv[2] || process.env.PINXI_PORT || 4173);
const HOST = "127.0.0.1";
const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".cjs": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".md": "text/markdown; charset=utf-8",
};

if (!Number.isInteger(PORT) || PORT < 1 || PORT > 65535) {
  console.error("端口必须是 1–65535 的整数，例如：node scripts/serve.cjs 4173");
  process.exit(1);
}

function send(res, status, message, extra) {
  res.writeHead(status, {
    "Content-Type": "text/plain; charset=utf-8",
    "X-Content-Type-Options": "nosniff",
    "Cache-Control": "no-store",
    ...(extra || {}),
  });
  res.end(message);
}

const server = http.createServer((req, res) => {
  if (req.method !== "GET" && req.method !== "HEAD") {
    send(res, 405, "只支持 GET / HEAD", { Allow: "GET, HEAD" });
    return;
  }
  let pathname;
  try {
    pathname = decodeURIComponent(new URL(req.url, "http://localhost").pathname);
  } catch (error) {
    send(res, 400, "请求路径无效");
    return;
  }
  if (pathname === "/") pathname = "/index.html";
  const target = path.resolve(ROOT, `.${pathname}`);
  if (target !== ROOT && !target.startsWith(ROOT + path.sep)) {
    send(res, 403, "只允许读取拼汐项目内的文件");
    return;
  }
  // The project now includes a local Git repository and a temporary Chrome profile.
  if (path.relative(ROOT, target).split(path.sep).some(part => part.startsWith("."))) {
    send(res, 404, "没有找到这个文件");
    return;
  }
  fs.stat(target, (statError, stat) => {
    if (statError || !stat.isFile()) {
      send(res, 404, "没有找到这个文件");
      return;
    }
    const ext = path.extname(target).toLowerCase();
    const headers = {
      "Content-Type": TYPES[ext] || "application/octet-stream",
      "Content-Length": stat.size,
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
    };
    res.writeHead(200, headers);
    if (req.method === "HEAD") {
      res.end();
      return;
    }
    fs.createReadStream(target)
      .on("error", () => res.destroy())
      .pipe(res);
  });
});

server.on("error", (error) => {
  if (error.code === "EADDRINUSE") {
    console.error(`端口 ${PORT} 已被占用。可换一个端口：node scripts/serve.cjs ${PORT + 1}`);
  } else {
    console.error("本地服务启动失败：", error.message);
  }
  process.exitCode = 1;
});

server.listen(PORT, HOST, () => {
  console.log(`拼汐 PINXI 已启动：http://${HOST}:${PORT}`);
  console.log("仅监听本机。图片不会上传；按 Ctrl + C 停止服务。");
});

function shutdown() {
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1500).unref();
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
