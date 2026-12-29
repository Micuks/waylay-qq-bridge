"use strict";

const { WebSocket } = require("ws");
const { mapReplacer, sendWebSocket } = require("../transport");
const { ReverseWsManager } = require("./reverse-ws");
const { serveMediaFile } = require("./media-proxy");

function reverseHeaders(selfId, token) {
  const headers = { "X-Self-ID": selfId, "X-Client-Role": "Universal" };
  if (token) headers.Authorization = `Bearer ${token}`;
  return headers;
}

// Both directions use the same protocol callbacks. Each adapter still decides
// when to authenticate a forward connection and which frames to send on open.
class OneBotTransport {
  constructor(config, bridge, { logPrefix, onOpen, onMessage, ...reverseOptions }) {
    this.config = config;
    this.bridge = bridge;
    this.logPrefix = logPrefix;
    this.onOpen = onOpen;
    this.onMessage = onMessage;
    this.forwardClients = new Set();
    this.wss = null;
    this.httpServer = null;
    this._heartbeatTimer = null;
    this.reverse = new ReverseWsManager({
      logPrefix, onOpen, onMessage,
      getIdentity: () => this._getReverseIdentity(),
      getUrls: () => this.config.wsReverseUrls || [],
      reconnectDelayMs: config?.wsReverseReconnectMs,
      buildHandshake: (selfId) => ({ headers: reverseHeaders(selfId, this.config.token) }),
      createSocket: (url, options) => new WebSocket(url, options),
      ...reverseOptions,
    });
  }

  get selfId() {
    const raw = this.bridge?.eventUin ?? this.bridge?.selfInfo?.uin ?? "";
    return String(raw || "").trim();
  }

  isOnline() {
    return typeof this.bridge?.isOnline === "function" ? Boolean(this.bridge.isOnline()) : Boolean(this.selfId);
  }

  get reverseClients() { return this.reverse.clients; }
  get reverseConnecting() { return this.reverse.connecting; }

  _getReverseIdentity() {
    return { online: this.isOnline(), selfId: this.selfId };
  }

  _startReverseWS() {
    return this.reverse.start();
  }

  _listen(server, port, host, label = "Forward WS") {
    return new Promise((resolve, reject) => {
      server.on("error", reject);
      server.listen(port, host, () => {
        console.log(`${this.logPrefix} ${label} listening on ${host}:${port}`);
        resolve();
      });
    });
  }

  _acceptForward(ws) {
    console.log(`${this.logPrefix} Forward WS client connected`);
    this.forwardClients.add(ws);
    ws.on("message", (raw) => this.onMessage(ws, raw));
    ws.on("close", () => {
      console.log(`${this.logPrefix} Forward WS client disconnected`);
      this.forwardClients.delete(ws);
    });
    ws.on("error", (e) => {
      console.error(`${this.logPrefix} Forward WS error:`, e.message);
      this.forwardClients.delete(ws);
    });
    this.onOpen(ws);
  }

  _broadcast(event) {
    const payload = JSON.stringify(event, mapReplacer);
    for (const ws of this.forwardClients) sendWebSocket(ws, payload);
    for (const ws of this.reverseClients.values()) sendWebSocket(ws, payload);
  }

  async _closeForward() {
    for (const ws of this.forwardClients) {
      try { ws.close(); } catch {}
    }
    this.forwardClients.clear();
    for (const key of ["wss", "wsHttpServer", "httpServer"]) {
      const server = this[key];
      if (!server) continue;
      await new Promise((resolve) => server.close(resolve));
      this[key] = null;
    }
  }
}

module.exports = { OneBotTransport, reverseHeaders, ReverseWsManager, serveMediaFile };
