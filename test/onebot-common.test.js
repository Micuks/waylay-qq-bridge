"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const fs = require("fs");
const os = require("os");
const path = require("path");

const { ReverseWsManager } = require("../src/onebot-common/reverse-ws");
const { ClientHub } = require("../src/onebot-common/client-hub");
const { serveMediaFile } = require("../src/onebot-common/media-proxy");

// ---------------------------------------------------------------- fixtures

class FakeSocket extends EventEmitter {
  constructor(url, handshake) {
    super();
    this.url = url;
    this.handshake = handshake;
    this.readyState = 0; // CONNECTING
    this.closed = false;
    this.sent = [];
  }

  open() {
    this.readyState = 1;
    this.emit("open");
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.readyState = 3;
    this.emit("close");
  }

  send(payload) {
    this.sent.push(payload);
  }
}

function createManager(overrides = {}) {
  const sockets = [];
  let online = true;
  let selfId = "10001";
  const opened = [];

  const manager = new ReverseWsManager({
    getIdentity: () => ({ online, selfId }),
    getUrls: () => ["ws://127.0.0.1:2536/OneBotv11"],
    buildHandshake: (id) => ({ headers: { "X-Self-ID": id } }),
    createSocket: (url, handshake) => {
      const ws = new FakeSocket(url, handshake);
      sockets.push(ws);
      return ws;
    },
    onOpen: (ws, url, id) => opened.push({ url, id }),
    reconnectDelayMs: 20,
    logPrefix: "[test]",
    ...overrides,
  });

  return {
    manager,
    sockets,
    opened,
    setOnline(next, nextId = selfId) {
      online = next;
      selfId = nextId;
    },
  };
}

// ---------------------------------------------------------------- reverse ws

describe("ReverseWsManager", () => {
  it("does not connect before login and connects once per unique url after", () => {
    const ctx = createManager({ getUrls: () => ["ws://a/one", "ws://a/one"] });
    ctx.setOnline(false, "");

    ctx.manager.start();
    assert.equal(ctx.sockets.length, 0);

    ctx.setOnline(true, "10001");
    ctx.manager.start();
    assert.equal(ctx.sockets.length, 1);
    assert.equal(ctx.sockets[0].url, "ws://a/one");
    assert.equal(ctx.sockets[0].handshake.headers["X-Self-ID"], "10001");

    ctx.sockets[0].open();
    assert.deepEqual(ctx.opened, [{ url: "ws://a/one", id: "10001" }]);

    // already connected -> no duplicate
    ctx.manager.start();
    assert.equal(ctx.sockets.length, 1);
  });

  it("closes a socket that opens after going offline or switching account", () => {
    const ctx = createManager();
    ctx.manager.start();
    assert.equal(ctx.sockets.length, 1);

    ctx.setOnline(false, "");
    ctx.sockets[0].open();

    assert.equal(ctx.sockets[0].closed, true);
    assert.equal(ctx.manager.clients.size, 0);
    assert.equal(ctx.opened.length, 0);
  });

  it("reconnects after disconnect only while online", async () => {
    const ctx = createManager();
    ctx.manager.start();
    ctx.sockets[0].open();

    ctx.sockets[0].close();
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(ctx.sockets.length, 2);
    ctx.sockets[1].open();

    ctx.setOnline(false, "");
    ctx.sockets[1].close();
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(ctx.sockets.length, 2);
  });

  it("replaces the connection when the account changes", () => {
    const ctx = createManager();
    ctx.manager.start();
    ctx.sockets[0].open();

    ctx.setOnline(true, "20002");
    ctx.manager.start();

    assert.equal(ctx.sockets[0].closed, true);
    assert.equal(ctx.sockets.length, 2);
    assert.equal(ctx.sockets[1].handshake.headers["X-Self-ID"], "20002");
  });

  it("keeps malformed urls local and stops cleanly", () => {
    const ctx = createManager({ getUrls: () => ["not a url"] });
    assert.doesNotThrow(() => ctx.manager.connect("not a url"));
    assert.equal(ctx.sockets.length, 0);

    ctx.manager.start();
    ctx.manager.stop();
    assert.equal(ctx.manager.clients.size, 0);
    assert.equal(ctx.manager._timers.size, 0);

    // stopped manager does not reconnect
    ctx.manager.scheduleReconnect("ws://127.0.0.1:2536/OneBotv11");
    assert.equal(ctx.manager._timers.size, 0);
  });
});

// ---------------------------------------------------------------- client hub

describe("ClientHub", () => {
  it("tracks clients and broadcasts only to open sockets", () => {
    const hub = new ClientHub();
    const open = { readyState: 1, sent: [], send(p) { this.sent.push(p); }, close() { this.closed = true; } };
    const closed = { readyState: 3, sent: [], send(p) { this.sent.push(p); }, close() {} };

    hub.add(open).add(closed);
    assert.equal(hub.size, 2);

    hub.broadcast("payload");
    assert.deepEqual(open.sent, ["payload"]);
    assert.deepEqual(closed.sent, []);

    hub.delete(closed);
    assert.equal(hub.size, 1);
    assert.deepEqual([...hub], [open]);
  });

  it("closes every client and clears the set", () => {
    const hub = new ClientHub();
    const first = { readyState: 1, close() { this.closed = true; } };
    const second = { readyState: 1, close() { this.closed = true; } };
    hub.add(first).add(second);

    hub.closeAll();
    assert.equal(first.closed, true);
    assert.equal(second.closed, true);
    assert.equal(hub.size, 0);
  });
});

// ---------------------------------------------------------------- media proxy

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

  it("serves a cached file with its mime type", async () => {
    const filePath = path.join(dir, "a.png");
    fs.writeFileSync(filePath, Buffer.from([1, 2, 3]));

    const res = fakeRes();
    await serveMediaFile({ url: "/file/a.png" }, res, { getFilePath: () => filePath });

    assert.equal(res.status, 200);
    assert.equal(res.headers["Content-Type"], "image/png");
    assert.equal(res.headers["Content-Length"], 3);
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

  it("waits for a late download before answering", async () => {
    const filePath = path.join(dir, "late.webp");
    let ready = false;
    setTimeout(() => {
      fs.writeFileSync(filePath, Buffer.from([9]));
      ready = true;
    }, 10);

    const res = fakeRes();
    await serveMediaFile({ url: "/file/late.webp" }, res, {
      getFilePath: () => (ready ? filePath : null),
      waitAttempts: 20,
      waitMs: 10,
    });

    assert.equal(res.status, 200);
    assert.equal(res.headers["Content-Type"], "image/webp");
  });

  it("rejects malformed keys", async () => {
    const res = fakeRes();
    await serveMediaFile({ url: "/file/%" }, res, { getFilePath: () => null });
    assert.equal(res.status, 400);
  });
});
