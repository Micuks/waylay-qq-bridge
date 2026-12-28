"use strict";

const { WebSocket } = require("ws");

/**
 * 反向 WebSocket 连接管理（OneBot v11 / v12 共用）。
 *
 * 两个版本在「何时连、何时重连、换账号怎么办」上的语义是一致的，差别只在握手头
 * 与 socket 构造参数，所以这里把连接生命周期抽出来，协议差异由调用方通过
 * buildHandshake / createSocket 注入。
 *
 * options:
 *   getIdentity()            -> { online, selfId }
 *   getUrls()                -> string[]
 *   buildHandshake(selfId, url) -> { headers?, protocols? }
 *   createSocket(url, handshake) -> WebSocket
 *   onOpen(ws, url, selfId)  -> 注册成功后回调（发 lifecycle / connect 事件）
 *   onMessage(ws, raw)
 *   onError(ws, url, error)  -> 可选，用于子协议回退等实现特有处理
 *   reconnectDelayMs, logPrefix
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
    // 允许调用方用适配器方法承接「发起连接」这一步（既有测试会替换 adapter._connectReverseWS）
    this.connectUrl = options.connectUrl || ((url) => this.connect(url));
    this.reconnectDelayMs =
      Number(options.reconnectDelayMs) > 0 ? Number(options.reconnectDelayMs) : 5000;
    this.logPrefix = options.logPrefix || "[onebot]";

    this.clients = new Map(); // url -> ws
    this.clientSelfIds = new Map(); // url -> selfId
    this.connecting = new Set(); // url
    this._timers = new Map(); // url -> timeout
    this._stopped = false;
  }

  _identity() {
    const identity = this.getIdentity() || {};
    return {
      online: Boolean(identity.online),
      selfId: String(identity.selfId || "").trim(),
    };
  }

  _clearTimer(url) {
    const timer = this._timers.get(url);
    if (timer) {
      clearTimeout(timer);
      this._timers.delete(url);
    }
  }

  _clearAllTimers() {
    for (const timer of this._timers.values()) clearTimeout(timer);
    this._timers.clear();
  }

  /** 按当前账号建立/刷新所有反向连接（未登录时不做任何事）。 */
  start() {
    if (this._stopped) return;
    const urls = this.getUrls() || [];
    if (!urls.length) return;

    const { online, selfId } = this._identity();
    if (!online || !selfId) return;

    for (const url of new Set(urls)) {
      const current = this.clients.get(url);
      const currentSelfId = this.clientSelfIds.get(url);
      if (current && currentSelfId && currentSelfId !== selfId) {
        this.clients.delete(url);
        this.clientSelfIds.delete(url);
        try { current.close(); } catch {}
      }
      this.connectUrl(url);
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
      this.connectUrl(url);
    }, this.reconnectDelayMs);
    timer.unref?.();
    this._timers.set(url, timer);
  }

  /** 会话重置：只清重连定时器，不动已建立的连接。 */
  reset() {
    this._clearAllTimers();
  }

  stop() {
    this._stopped = true;
    this._clearAllTimers();
    for (const ws of this.clients.values()) {
      try { ws.close(); } catch {}
    }
    this.clients.clear();
    this.clientSelfIds.clear();
    this.connecting.clear();
  }
}

module.exports = { ReverseWsManager };
