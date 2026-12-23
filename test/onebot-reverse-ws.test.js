"use strict";

const { describe, it, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const Module = require("node:module");

const createdSockets = [];

class MockWebSocket extends EventEmitter {
  constructor(url, options = {}) {
    super();
    this.url = url;
    this.options = options;
    this.headers = options.headers || {};
    this.readyState = MockWebSocket.CONNECTING;
    this.sent = [];
    this.closed = false;
    createdSockets.push(this);
  }

  simulateOpen() {
    this.readyState = MockWebSocket.OPEN;
    this.emit("open");
  }

  simulateClose() {
    if (this.closed) return;
    this.closed = true;
    this.readyState = MockWebSocket.CLOSED;
    this.emit("close");
  }

  send(payload) {
    this.sent.push(payload);
  }

  close() {
    this.simulateClose();
  }
}

MockWebSocket.CONNECTING = 0;
MockWebSocket.OPEN = 1;
MockWebSocket.CLOSING = 2;
MockWebSocket.CLOSED = 3;

const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === "ws") {
    return { WebSocketServer: class extends EventEmitter {}, WebSocket: MockWebSocket };
  }
  return origLoad.call(this, request, parent, isMain);
};

const { OneBotAdapter } = require("../src/onebot/adapter");

function createMockBridge({ online = false, uin = "" } = {}) {
  return {
    eventUin: uin,
    selfInfo: { uin },
    session: online ? {} : null,
    isOnline() {
      return online;
    },
    setOnline(nextOnline, nextUin = uin) {
      online = nextOnline;
      uin = nextUin;
      this.eventUin = nextUin;
      this.selfInfo = { uin: nextUin };
      this.session = nextOnline ? {} : null;
    },
  };
}

describe("OneBotAdapter reverse WebSocket", () => {
  const cleanups = [];

  afterEach(async () => {
    while (cleanups.length) {
      const fn = cleanups.pop();
      await fn();
    }
    createdSockets.length = 0;
  });

  it("defers reverse WS until login and sends standard OneBot v11 headers", async () => {
    const url = "ws://127.0.0.1:2536/OneBotv11";
    const bridge = createMockBridge({ online: false, uin: "" });
    const adapter = new OneBotAdapter(
      { wsPort: 0, wsReverseUrls: [url], token: "secret-tok", wsReverseReconnectMs: 40 },
      bridge
    );
    cleanups.push(() => adapter.stop());

    await adapter.start();
    assert.equal(createdSockets.length, 0, "must not connect before QQ login");

    // Simulate QQ login completing
    bridge.setOnline(true, "1732167820");
    adapter.notifyLogin();

    assert.equal(createdSockets.length, 1);
    const ws = createdSockets[0];
    assert.equal(ws.url, url);
    assert.equal(ws.headers["X-Self-ID"], "1732167820");
    assert.equal(ws.headers["X-Client-Role"], "Universal");
    assert.equal(ws.headers.Authorization, "Bearer secret-tok");

    // Repeated notifyLogin while connecting must not open a duplicate socket
    adapter.notifyLogin();
    assert.equal(createdSockets.length, 1);

    ws.simulateOpen();
    assert.equal(ws.sent.length, 1);
    const lifecycle = JSON.parse(ws.sent[0]);
    assert.equal(lifecycle.post_type, "meta_event");
    assert.equal(lifecycle.meta_event_type, "lifecycle");
    assert.equal(lifecycle.sub_type, "connect");
    assert.equal(lifecycle.self_id, 1732167820);

    // Calling notifyLogin again while already open with same selfId must not open a duplicate socket
    adapter.notifyLogin();
    assert.equal(createdSockets.length, 1);
  });

  it("closes socket opened after going offline or switching account mid-handshake", async () => {
    const url = "ws://127.0.0.1:2536/OneBotv11";
    const bridge = createMockBridge({ online: true, uin: "10001" });
    const adapter = new OneBotAdapter(
      { wsPort: 0, wsReverseUrls: [url], wsReverseReconnectMs: 40 },
      bridge
    );
    cleanups.push(() => adapter.stop());

    await adapter.start();
    assert.equal(createdSockets.length, 1);
    const ws = createdSockets[0];

    // Bridge goes offline before handshake finishes
    bridge.setOnline(false, "");
    ws.simulateOpen();
    assert.equal(ws.closed, true);
    assert.equal(adapter.reverseClients.size, 0);
  });

  it("reconnects after disconnect while online and skips reconnect while offline", async () => {
    const url = "ws://127.0.0.1:2536/OneBotv11";
    const bridge = createMockBridge({ online: true, uin: "10001" });
    const adapter = new OneBotAdapter(
      { wsPort: 0, wsReverseUrls: [url], token: "", wsReverseReconnectMs: 30 },
      bridge
    );
    cleanups.push(() => adapter.stop());

    await adapter.start();
    assert.equal(createdSockets.length, 1);
    assert.equal(createdSockets[0].headers["X-Self-ID"], "10001");
    assert.equal(createdSockets[0].headers["X-Client-Role"], "Universal");
    assert.equal(createdSockets[0].headers.Authorization, undefined);
    createdSockets[0].simulateOpen();

    // Disconnect while still online -> auto-reconnects
    createdSockets[0].simulateClose();
    await new Promise((r) => setTimeout(r, 70));
    assert.equal(createdSockets.length, 2);
    assert.equal(createdSockets[1].headers["X-Self-ID"], "10001");
    assert.equal(createdSockets[1].headers["X-Client-Role"], "Universal");
    createdSockets[1].simulateOpen();

    // Go offline, disconnect -> does NOT reconnect until notifyLogin()
    bridge.setOnline(false, "");
    createdSockets[1].simulateClose();
    await new Promise((r) => setTimeout(r, 70));
    assert.equal(createdSockets.length, 2);

    // Re-login with a different UIN -> connects with new X-Self-ID
    bridge.setOnline(true, "20002");
    adapter.notifyLogin();
    assert.equal(createdSockets.length, 3);
    assert.equal(createdSockets[2].headers["X-Self-ID"], "20002");
    assert.equal(createdSockets[2].headers["X-Client-Role"], "Universal");
  });

  it("re-establishes reverse WS with new X-Self-ID when account changes while connected", async () => {
    const url = "ws://127.0.0.1:2536/OneBotv11";
    const bridge = createMockBridge({ online: true, uin: "11111" });
    const adapter = new OneBotAdapter(
      { wsPort: 0, wsReverseUrls: [url], wsReverseReconnectMs: 30 },
      bridge
    );
    cleanups.push(() => adapter.stop());

    await adapter.start();
    assert.equal(createdSockets.length, 1);
    createdSockets[0].simulateOpen();
    assert.equal(createdSockets[0].headers["X-Self-ID"], "11111");

    // Account changes while previous socket is open
    bridge.setOnline(true, "22222");
    adapter.notifyLogin();

    assert.equal(createdSockets[0].closed, true);
    assert.equal(createdSockets.length, 2);
    assert.equal(createdSockets[1].headers["X-Self-ID"], "22222");
    assert.equal(createdSockets[1].headers["X-Client-Role"], "Universal");
  });
});
