"use strict";

const fs = require("fs");
const path = require("path");

const MIME = {
  jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png",
  gif: "image/gif", webp: "image/webp", bmp: "image/bmp",
};

/**
 * `/file/<key>` 媒体代理（v11 / v12 共用）。
 * stripQuery 保留两个版本各自原有的查询串处理：v11 不剥离，v12 先剥离。
 */
async function serveMediaFile(req, res, options = {}) {
  const { getFilePath, prefixLen = 6, stripQuery = true, waitAttempts = 20, waitMs = 500 } = options;

  let key;
  try {
    const raw = req.url.slice(prefixLen);
    key = decodeURIComponent(stripQuery ? raw.split("?")[0] : raw);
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
      "Content-Type": MIME[ext] || "application/octet-stream",
      "Content-Length": buf.length,
    });
    res.end(buf);
  } catch {
    res.writeHead(500);
    res.end("Read error");
  }
}

module.exports = { serveMediaFile };
