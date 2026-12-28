"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const fs = require("fs");
const os = require("os");
const path = require("path");

const { serveMediaFile } = require("../src/onebot-common/media-proxy");
const { OneBot12Adapter } = require("../src/onebot12/adapter");

function fakeRes() {
  return {
    status: 0,
    headers: null,
    body: null,
    writeHead(status, headers) {
      this.status = status;
      this.headers = headers || null;
    },
    end(payload) {
      this.body = payload;
    },
  };
}

describe("serveMediaFile", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "waylay-media-"));
  const filePath = path.join(dir, "a.webp");
  fs.writeFileSync(filePath, Buffer.from([1, 2, 3]));
  const byKey = (key) => (key === "a.webp" ? filePath : null);

  it("keeps v11 query-string semantics (query is part of the key)", async () => {
    const res = fakeRes();
    await serveMediaFile({ url: "/file/a.webp?x=1" }, res, {
      getFilePath: byKey,
      stripQuery: false,
      waitAttempts: 1,
      waitMs: 5,
    });
    assert.equal(res.status, 404);

    const malformed = fakeRes();
    await serveMediaFile({ url: "/file/a.webp?x=%" }, malformed, {
      getFilePath: byKey,
      stripQuery: false,
    });
    assert.equal(malformed.status, 400);
  });

  it("keeps v12 query-string semantics (query is stripped first)", async () => {
    for (const url of ["/file/a.webp?x=1", "/file/a.webp?x=%"]) {
      const res = fakeRes();
      await serveMediaFile({ url }, res, { getFilePath: byKey, stripQuery: true });
      assert.equal(res.status, 200, url);
    }
  });

  it("returns 404 when the file never shows up", async () => {
    const res = fakeRes();
    await serveMediaFile({ url: "/file/missing.jpg" }, res, {
      getFilePath: () => null,
      waitAttempts: 1,
      waitMs: 5,
    });
    assert.equal(res.status, 404);
  });
});

describe("v12 reverse subprotocol downgrade", () => {
  it("falls back to a plain handshake when the peer ignores 12.waylay", async () => {
    const bridge = {
      eventUin: "10001",
      selfInfo: { uin: "10001" },
      isOnline: () => true,
      session: null,
    };
    const adapter = new OneBot12Adapter(
      { wsPort: 0, wsReverseUrls: ["ws://127.0.0.1:1/x"], heartbeatIntervalMs: 60000 },
      bridge
    );

    const sockets = [];
    adapter.reverse.createSocket = (url, handshake) => {
      const ws = new EventEmitter();
      ws.readyState = 0;
      ws.close = () => {};
      ws.handshake = handshake;
      sockets.push(ws);
      return ws;
    };

    adapter._startReverseWS();
    assert.equal(sockets.length, 1);
    assert.deepEqual(sockets[0].handshake.protocols, ["12.waylay"]);

    sockets[0].emit("error", new Error("Server sent no subprotocol"));

    assert.equal(adapter._reverseNoProtocol.has("ws://127.0.0.1:1/x"), true);
    assert.equal(adapter.reverse._timers.size, 1);
    adapter.stop();
  });
});
