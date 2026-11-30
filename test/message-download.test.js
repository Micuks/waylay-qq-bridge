"use strict";
const test = require("node:test");
const assert = require("node:assert");
const http = require("node:http");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { downloadFile, resolveMediaFile } = require("../src/onebot/message");

const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVQI12NgAAIABQAB" +
  "Nl7BcQAAAABJRU5ErkJggg==",
  "base64"
);

function startServer(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, "127.0.0.1", () => {
      resolve({ server, baseUrl: `http://127.0.0.1:${server.address().port}` });
    });
  });
}

test("downloadFile: 直链、重定向、中文路径及 UA 头正常", async () => {
  let seenUA = "";
  const { server, baseUrl } = await startServer((req, res) => {
    seenUA = req.headers["user-agent"] || "";
    if (req.url === "/direct.png") {
      res.writeHead(200, { "Content-Type": "image/png" });
      res.end(PNG_1X1);
    } else if (req.url === "/r1") {
      res.writeHead(302, { Location: "/r2" });
      res.end();
    } else if (req.url === "/r2") {
      res.writeHead(301, { Location: "/direct.png" });
      res.end();
    } else if (req.url === "/%E4%B8%AD%E6%96%87.png") {
      res.writeHead(200, { "Content-Type": "image/png" });
      res.end(PNG_1X1);
    } else {
      res.writeHead(404);
      res.end("not found");
    }
  });

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "waylay-dl-test-"));
  try {
    const dest1 = path.join(tmpDir, "direct.tmp");
    await downloadFile(`${baseUrl}/direct.png`, dest1);
    assert.deepStrictEqual(fs.readFileSync(dest1), PNG_1X1);
    assert.match(seenUA, /^Waylay\//);

    const dest2 = path.join(tmpDir, "redirect.tmp");
    await downloadFile(`${baseUrl}/r1`, dest2);
    assert.deepStrictEqual(fs.readFileSync(dest2), PNG_1X1);

    const dest3 = path.join(tmpDir, "zh.tmp");
    await downloadFile(`${baseUrl}/中文.png`, dest3);
    assert.deepStrictEqual(fs.readFileSync(dest3), PNG_1X1);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    server.close();
  }
});

test("downloadFile: 超过 5 次重定向、非 HTTP 协议重定向、非 2xx 均拒绝", async () => {
  const { server, baseUrl } = await startServer((req, res) => {
    if (req.url === "/loop") {
      res.writeHead(302, { Location: "/loop" });
      res.end();
    } else if (req.url === "/bad-proto") {
      res.writeHead(302, { Location: "file:///etc/passwd" });
      res.end();
    } else {
      res.writeHead(404);
      res.end("missing");
    }
  });

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "waylay-dl-err-"));
  try {
    await assert.rejects(
      downloadFile(`${baseUrl}/loop`, path.join(tmpDir, "a.tmp")),
      /Too many redirects/
    );
    await assert.rejects(
      downloadFile(`${baseUrl}/bad-proto`, path.join(tmpDir, "b.tmp")),
      /Unsupported redirect protocol/
    );
    await assert.rejects(
      downloadFile(`${baseUrl}/404`, path.join(tmpDir, "c.tmp")),
      /HTTP 404/
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    server.close();
  }
});

test("downloadFile: 传输阶段超时时先关闭写入流再 reject，清理无残留", async () => {
  const sockets = new Set();
  const { server, baseUrl } = await startServer((req, res) => {
    if (req.url === "/stall-body") {
      res.writeHead(200, { "Content-Length": "10000" });
      res.write("partial");
    }
    // /stall-headers: never responds
  });
  server.on("connection", (s) => {
    sockets.add(s);
    s.on("close", () => sockets.delete(s));
  });

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "waylay-dl-to-"));
  try {
    const destBody = path.join(tmpDir, "body.tmp");
    await assert.rejects(
      downloadFile(`${baseUrl}/stall-body`, destBody, 0, Date.now() + 80),
      /Download timed out/
    );
    try { fs.unlinkSync(destBody); } catch {}
    await new Promise((r) => setTimeout(r, 30));
    assert.strictEqual(fs.existsSync(destBody), false);

    const destHdr = path.join(tmpDir, "hdr.tmp");
    await assert.rejects(
      downloadFile(`${baseUrl}/stall-headers`, destHdr, 0, Date.now() + 80),
      /Download timed out/
    );
    assert.strictEqual(fs.existsSync(destHdr), false);
  } finally {
    for (const s of sockets) s.destroy();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    server.close();
  }
});

test("resolveMediaFile: 并发下载同一 URL 互不干扰", async () => {
  const { server, baseUrl } = await startServer((req, res) => {
    setTimeout(() => {
      res.writeHead(200, { "Content-Type": "image/png" });
      res.end(PNG_1X1);
    }, 20);
  });

  try {
    const url = `${baseUrl}/same.png`;
    const results = await Promise.all([
      resolveMediaFile(url),
      resolveMediaFile(url),
      resolveMediaFile(url),
      resolveMediaFile(url),
    ]);
    for (const r of results) {
      assert.ok(r, "every concurrent download should succeed");
      assert.strictEqual(r.size, PNG_1X1.length);
      assert.deepStrictEqual(fs.readFileSync(r.path), PNG_1X1);
    }
  } finally {
    server.close();
  }
});
