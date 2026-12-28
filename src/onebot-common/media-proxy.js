"use strict";

const fs = require("fs");
const path = require("path");

const MIME_BY_EXT = {
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  gif: "image/gif",
  webp: "image/webp",
  bmp: "image/bmp",
};

/**
 * `/file/<key>` 媒体代理（OneBot v11 / v12 共用）。
 *
 * 两个适配器原来各有一份同样的实现：按 key 找本地缓存文件，短暂等待 NTQQ 下载完成，
 * 然后按扩展名回 MIME。这里合并成一份，行为保持不变。
 *
 * options:
 *   getFilePath(key) -> string | null
 *   prefixLen        -> req.url 里 "/file/" 的长度（默认 6）
 *   waitAttempts / waitMs -> 等待下载的轮询次数与间隔
 */
async function serveMediaFile(req, res, options = {}) {
  const {
    getFilePath,
    prefixLen = 6,
    waitAttempts = 20,
    waitMs = 500,
  } = options;

  let key;
  try {
    key = decodeURIComponent(req.url.slice(prefixLen).split("?")[0]);
  } catch {
    res.writeHead(400);
    return res.end("Bad file path");
  }

  let filePath = typeof getFilePath === "function" ? getFilePath(key) : null;
  if (!filePath || !fs.existsSync(filePath)) {
    for (let i = 0; i < waitAttempts; i++) {
      await new Promise((resolve) => setTimeout(resolve, waitMs));
      filePath = getFilePath(key);
      if (filePath && fs.existsSync(filePath)) break;
    }
  }

  if (!filePath || !fs.existsSync(filePath)) {
    res.writeHead(404);
    return res.end("Not found");
  }

  try {
    const buf = fs.readFileSync(filePath);
    const ext = path.extname(filePath).slice(1).toLowerCase();
    res.writeHead(200, {
      "Content-Type": MIME_BY_EXT[ext] || "application/octet-stream",
      "Content-Length": buf.length,
    });
    res.end(buf);
  } catch {
    res.writeHead(500);
    res.end("Read error");
  }
}

module.exports = { serveMediaFile, MIME_BY_EXT };
