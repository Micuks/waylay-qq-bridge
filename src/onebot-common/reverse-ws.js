"use strict";

const { WebSocket } = require("ws");

/**
 * 反向 WebSocket 连接生命周期（v11 / v12 共用）。
 * 握手头与 socket 构造由调用方注入，重连、去重、换账号与停止语义只保留一份。
 */
class ReverseWsManager {
  constructor(options = {}) {
    this.getIdentity = options.getIdentity || (() => ({ online: false, selfId: "" }));
    this.getUrls = options.getUrls || (() => []);
    this.buildHandshake = options.buildHandshake || (() => ({}));
    this.createSocket = options.createSocket;
    this.onOpen = options.onOpen || (() => {});
    this.onMessage = options.onMessage || (() => {});
    this.onError = options.onError || (() => {});
    this.reconnectDelayMs = Number(options.reconnectDelayMs) > 0 ? Number(options.reconnectDelayMs) : 5000;
    this.logPrefix = options.logPrefix || "[onebot]";

    this.clients = new Map(); // url -> ws
    this.clientSelfIds = new Map(); // url -> selfId
    this.connecting = new Set(); // url
    this._timers = new Map(); // url -> timeout
    this._stopped = false;
  }

  _identity() {
    const identity = this.getIdentity() || {};
    return { online: Boolean(identity.online), selfId: String(identity.selfId || "").trim() };
  }

  _clearTimer(url) {
    const timer = this._timers.get(url);
    if (timer) {
      clearTimeout(timer);
      this._timers.delete(url);
    }
  }

  /** 按当前账号建立/刷新所有反向连接（未登录时不做任何事）。 */
  start() {
    if (this._stopped) return;
    const urls = this.getUrls() || [];
    const { online, selfId } = this._identity();
    if (!urls.length || !online || !selfId) return;

    for (const url of new Set(urls)) {
      const current = this.clients.get(url);
      const currentSelfId = this.clientSelfIds.get(url);
      if (current && currentSelfId && currentSelfId !== selfId) {
        this.clients.delete(url);
        this.clientSelfIds.delete(url);
        try { current.close(); } catch {}
      }
      this.connect(url);
    }
  }

  connect(url) {
    if (this._stopped) return;
    this._clearTimer(url);

    const { online, selfId } = this._identity();
    if (!online || !selfId) return;

    const current = this.clients.get(url);
    if ((current && current.readyState !== WebSocket.CLOSED) || this.connecting.has(url)) return;

    let ws, origin;
    try {
      origin = new URL(url).origin;
      this.connecting.add(url);
      ws = this.createSocket(url, this.buildHandshake(selfId, url) || {});
    } catch {
      this.connecting.delete(url);
      console.warn(`${this.logPrefix} Invalid reverse WebSocket URL`);
      return;
    }
    console.log(`${this.logPrefix} Connecting reverse WS to ${origin}...`);

    ws.on("open", () => {
      this.connecting.delete(url);
      const now = this._identity();
      if (this._stopped || !now.online || now.selfId !== selfId) {
        try { ws.close(); } catch {}
        return;
      }
      console.log(`${this.logPrefix} Reverse WS connected to ${origin}`);
      this.clients.set(url, ws);
      this.clientSelfIds.set(url, selfId);
      this.onOpen(ws, url, selfId);
    });

    ws.on("message", (raw) => this.onMessage(ws, raw));

    ws.on("close", () => {
      this.connecting.delete(url);
      console.log(`${this.logPrefix} Reverse WS disconnected from ${origin}`);
      if (this.clients.get(url) === ws) {
        this.clients.delete(url);
        this.clientSelfIds.delete(url);
      }
      this.scheduleReconnect(url);
    });

    ws.on("error", (e) => {
      this.connecting.delete(url);
      console.error(`${this.logPrefix} Reverse WS error (${origin}):`, e.code || e.name);
      if (this.clients.get(url) === ws) {
        this.clients.delete(url);
        this.clientSelfIds.delete(url);
      }
      this.onError(ws, url, e);
    });
  }

  /** 断线后仅在仍在线时安排重连；重复调用会被已有定时器吸收。 */
  scheduleReconnect(url) {
    if (this._stopped || this._timers.has(url)) return;
    const { online, selfId } = this._identity();
    if (!online || !selfId) return;

    const timer = setTimeout(() => {
      this._timers.delete(url);
      this.connect(url);
    }, this.reconnectDelayMs);
    timer.unref?.();
    this._timers.set(url, timer);
  }

  /** 会话重置：只清重连定时器，不动已建立的连接。 */
  reset() {
    for (const timer of this._timers.values()) clearTimeout(timer);
    this._timers.clear();
  }

  stop() {
    this._stopped = true;
    this.reset();
    for (const ws of this.clients.values()) {
      try { ws.close(); } catch {}
    }
    this.clients.clear();
    this.clientSelfIds.clear();
    this.connecting.clear();
  }
}

module.exports = { ReverseWsManager };
