"use strict";

const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { WebSocketServer, WebSocket } = require("ws");
const { mapReplacer, sendWebSocket } = require("../transport");
const { runAction, GroupMemberPreload } = require("../adapter-session");
const { EventTranslator } = require("../onebot/events");
const { setFileProxyBase, getFileProxyBase, getImageFilePath } = require("../onebot/message");
const { handlers: v11Handlers } = require("../onebot/actions");
const { handleAction } = require("./actions");
const { v11EventToV12, statusUpdateEvent, v12VersionInfo } = require("./events");

const DEFAULT_HEARTBEAT_MS = 30000;
const DEFAULT_REVERSE_RECONNECT_MS = 5000;

/**
 * 媒体代理基址只由第一个声明它的适配器设置。
 * v11 已启用时保持它原有的 URL 形态，避免只开反向 WS 的 v11 用户看到图片地址被改到 v12 端口。
 * 返回是否由本次调用声明。
 */
function claimProxyBase(config, bridge) {
  if (config?.wsPort && !bridge?.onebotAdapter && !getFileProxyBase()) {
    setFileProxyBase(`http://127.0.0.1:${config.wsPort}`);
    return true;
  }
  return false;
}

/**
 * OneBot v12 adapter（基础收发）。
 *
 * Transport:
 *   - Forward WebSocket  ws://host:wsPort/   (also serves the /file/ media proxy)
 *   - Reverse WebSocket  waylay dials ws://app/...  (X-Self-ID / X-Client-Role: Universal)
 *
 * The NTQQ kernel is still driven through the v11 action handlers; this adapter only
 * re-shapes the wire format (see ./message.js and ./events.js).
 */
class OneBot12Adapter {
  constructor(config, bridge) {
    this.config = config;
    this.bridge = bridge;
    // 双开时 v11 已经为同一条消息触发过媒体下载，v12 不再重复请求
    this.eventTranslator = new EventTranslator(bridge, 0, {
      triggerDownloads: !bridge?.onebotAdapter,
    });
    this.memberPreload = new GroupMemberPreload(this, "preload12_");

    this.forwardClients = new Set();
    this.reverseClients = new Map(); // url -> ws
    this.reverseClientSelfIds = new Map(); // url -> selfId
    this.reverseConnecting = new Set();
    this._reverseNoProtocol = new Set(); // 已确认不协商子协议的应用端 URL
    this._reverseReconnectTimers = new Map();
    this._reverseReconnectDelayMs =
      Number(config?.wsReverseReconnectMs) > 0
        ? Number(config.wsReverseReconnectMs)
        : DEFAULT_REVERSE_RECONNECT_MS;

    this.wsHttpServer = null;
    this.wss = null;

    this._heartbeatTimer = null;
    this._heartbeatIntervalMs =
      Number(config?.heartbeatIntervalMs) > 0
        ? Number(config.heartbeatIntervalMs)
        : DEFAULT_HEARTBEAT_MS;

    this._stopped = false;
  }

  // ---- identity ----

  get selfId() {
    const raw = this.bridge?.eventUin ?? this.bridge?.selfInfo?.uin ?? "";
    return String(raw || "").trim();
  }

  isOnline() {
    if (typeof this.bridge?.isOnline === "function") return Boolean(this.bridge.isOnline());
    return Boolean(this.selfId);
  }

  _ctx() {
    return {
      adapter: this,
      bridge: this.bridge,
      eventTranslator: this.eventTranslator,
      selfId: this.selfId,
      isOnline: () => this.isOnline(),
      callV11: (name, params) => {
        const handler = v11Handlers[name];
        if (!handler) throw new Error(`v11 handler not found: ${name}`);
        return runAction(this, handler, params || {});
      },
    };
  }

  // ---- lifecycle ----

  async start() {
    claimProxyBase(this.config, this.bridge);

    if (this.config.wsPort) await this._startForwardWS();
    this._startReverseWS();

    this._heartbeatTimer = setInterval(() => this._sendHeartbeat(), this._heartbeatIntervalMs);
    this._heartbeatTimer.unref?.();

    console.log("[onebot12] Adapter started");
  }

  async stop() {
    this._stopped = true;
    if (this._heartbeatTimer) {
      clearInterval(this._heartbeatTimer);
      this._heartbeatTimer = null;
    }
    this.memberPreload.reset();

    for (const timer of this._reverseReconnectTimers.values()) clearTimeout(timer);
    this._reverseReconnectTimers.clear();

    for (const ws of this.reverseClients.values()) {
      try { ws.close(); } catch {}
    }
    this.reverseClients.clear();
    this.reverseClientSelfIds.clear();
    this.reverseConnecting.clear();

    for (const ws of this.forwardClients) {
      try { ws.close(); } catch {}
    }
    this.forwardClients.clear();

    if (this.wss) {
      await new Promise((resolve) => this.wss.close(() => resolve()));
      this.wss = null;
    }
    if (this.wsHttpServer) {
      await new Promise((resolve) => this.wsHttpServer.close(() => resolve()));
      this.wsHttpServer = null;
    }
  }

  resetSession() {
    for (const timer of this._reverseReconnectTimers.values()) clearTimeout(timer);
    this._reverseReconnectTimers.clear();
    this.memberPreload.reset();
    const previous = this.eventTranslator;
    try { previous.close(); } catch {}
    this.eventTranslator = new EventTranslator(this.bridge, previous._msgIdCounter, {
      triggerDownloads: !this.bridge?.onebotAdapter,
    });
  }

  /** Called by the bridge after a successful login. */
  notifyLogin() {
    this._startReverseWS();
    this._broadcast(statusUpdateEvent(this.selfId, this.isOnline()));
    this.memberPreload.schedule();
  }

  // ---- HTTP plumbing (media proxy only) ----

  _authorized(req, url) {
    const token = this.config.token;
    if (!token) return true;
    const auth = req.headers.authorization;
    if (typeof auth === "string") return auth === `Bearer ${token}`;
    return url?.searchParams?.get("access_token") === token;
  }

  /** Serve cached media by key (md5.ext), waiting briefly for the NTQQ download. */
  async _serveFile(req, res) {
    let key;
    try { key = decodeURIComponent(req.url.slice(6).split("?")[0]); }
    catch { res.writeHead(400); return res.end("Bad file path"); }

    let filePath = getImageFilePath(key);
    if (!filePath || !fs.existsSync(filePath)) {
      for (let i = 0; i < 20; i++) {
        await new Promise((r) => setTimeout(r, 500));
        filePath = getImageFilePath(key);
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
      const mime = {
        jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png",
        gif: "image/gif", webp: "image/webp", bmp: "image/bmp",
      };
      res.writeHead(200, {
        "Content-Type": mime[ext] || "application/octet-stream",
        "Content-Length": buf.length,
      });
      res.end(buf);
    } catch {
      res.writeHead(500);
      res.end("Read error");
    }
  }

  _httpHandler(req, res) {
    if (req.method === "GET" && req.url.startsWith("/file/")) {
      return this._serveFile(req, res);
    }
    res.writeHead(405, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Method Not Allowed");
  }

  // ---- Forward WebSocket ----

  _handleUpgrade(req, socket, head) {
    let url;
    try { url = new URL(req.url, "http://localhost"); }
    catch { url = new URL("http://localhost/"); }

    if (url.pathname !== "/") {
      socket.write("HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return false;
    }

    if (!this._authorized(req, url)) {
      console.warn("[onebot12] Forward WS: auth failed");
      socket.write("HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return false;
    }

    this.wss.handleUpgrade(req, socket, head, (ws) => this.wss.emit("connection", ws, req));
    return true;
  }

  async _startForwardWS() {
    this.wsHttpServer = http.createServer((req, res) => this._httpHandler(req, res));

    // noServer + 手动 upgrade：鉴权失败要在握手阶段返回 HTTP 401，
    // 而不是先 101 再关闭连接。
    this.wss = new WebSocketServer({ noServer: true });
    this.wsHttpServer.on("upgrade", (req, socket, head) => this._handleUpgrade(req, socket, head));

    this.wss.on("connection", (ws, req) => {
      console.log("[onebot12] Forward WS client connected");
      this.forwardClients.add(ws);

      ws.on("message", (raw) => this._handleSocketMessage(ws, raw));
      ws.on("close", () => {
        console.log("[onebot12] Forward WS client disconnected");
        this.forwardClients.delete(ws);
      });
      ws.on("error", (e) => {
        console.error("[onebot12] Forward WS error:", e.message);
        this.forwardClients.delete(ws);
      });

      this._sendConnect(ws);
    });

    return new Promise((resolve, reject) => {
      this.wsHttpServer.listen(this.config.wsPort, this.config.wsHost || "0.0.0.0", () => {
        console.log(`[onebot12] Forward WS listening on ${this.config.wsHost || "0.0.0.0"}:${this.config.wsPort}`);
        resolve();
      });
      this.wsHttpServer.on("error", reject);
    });
  }

  // ---- Reverse WebSocket ----

  _clearReverseReconnectTimer(url) {
    const timer = this._reverseReconnectTimers.get(url);
    if (timer) {
      clearTimeout(timer);
      this._reverseReconnectTimers.delete(url);
    }
  }

  _scheduleReverseReconnect(url) {
    if (this._stopped || this._reverseReconnectTimers.has(url)) return;
    const selfId = this.selfId;
    if (!this.isOnline() || !selfId) return;
    const timer = setTimeout(() => {
      this._reverseReconnectTimers.delete(url);
      this._connectReverseWS(url);
    }, this._reverseReconnectDelayMs);
    timer.unref?.();
    this._reverseReconnectTimers.set(url, timer);
  }

  /** 反向 WS 握手头：OneBot 12 要求 Sec-WebSocket-Protocol: <onebot_version>.<impl> */
  _reverseHandshake(selfId, withProtocol = true) {
    const headers = {
      "X-Self-ID": selfId,
      "X-Client-Role": "Universal",
      "User-Agent": "Waylay/onebot12",
    };
    if (this.config.token) headers.Authorization = `Bearer ${this.config.token}`;
    return {
      protocols: withProtocol ? ["12.waylay"] : [],
      options: { headers },
    };
  }

  _startReverseWS() {
    if (this._stopped || !this.config.wsReverseUrls?.length) return;
    const selfId = this.selfId;
    if (!this.isOnline() || !selfId) return;

    for (const url of new Set(this.config.wsReverseUrls)) {
      const current = this.reverseClients.get(url);
      const currentSelfId = this.reverseClientSelfIds.get(url);
      if (current && currentSelfId && currentSelfId !== selfId) {
        this.reverseClients.delete(url);
        this.reverseClientSelfIds.delete(url);
        try { current.close(); } catch {}
      }
      this._connectReverseWS(url);
    }
  }

  _connectReverseWS(url) {
    if (this._stopped) return;
    this._clearReverseReconnectTimer(url);

    const selfId = this.selfId;
    if (!this.isOnline() || !selfId) return;

    const current = this.reverseClients.get(url);
    if ((current && current.readyState !== WebSocket.CLOSED) || this.reverseConnecting.has(url)) return;

    const withProtocol = !this._reverseNoProtocol.has(url);
    const handshake = this._reverseHandshake(selfId, withProtocol);

    let ws, origin;
    try {
      origin = new URL(url).origin;
      this.reverseConnecting.add(url);
      ws = new WebSocket(url, handshake.protocols, handshake.options);
    } catch {
      this.reverseConnecting.delete(url);
      console.warn("[onebot12] Invalid reverse WebSocket URL");
      return;
    }
    console.log(`[onebot12] Connecting reverse WS to ${origin}...`);

    ws.on("open", () => {
      this.reverseConnecting.delete(url);
      if (this._stopped || !this.isOnline() || this.selfId !== selfId) {
        try { ws.close(); } catch {}
        return;
      }
      console.log(`[onebot12] Reverse WS connected to ${origin}`);
      this.reverseClients.set(url, ws);
      this.reverseClientSelfIds.set(url, selfId);
      this._sendConnect(ws);
    });

    ws.on("message", (raw) => this._handleSocketMessage(ws, raw));

    ws.on("close", () => {
      this.reverseConnecting.delete(url);
      console.log(`[onebot12] Reverse WS disconnected from ${origin}`);
      if (this.reverseClients.get(url) === ws) {
        this.reverseClients.delete(url);
        this.reverseClientSelfIds.delete(url);
      }
      this._scheduleReverseReconnect(url);
    });

    ws.on("error", (e) => {
      this.reverseConnecting.delete(url);
      console.error(`[onebot12] Reverse WS error (${origin}):`, e.code || e.name);
      if (this.reverseClients.get(url) === ws) {
        this.reverseClients.delete(url);
        this.reverseClientSelfIds.delete(url);
      }
      // 应用端不回显 12.waylay 子协议时退化为普通握手，避免整条反向链路不可用
      if (withProtocol && !this.reverseClients.has(url) && /subprotocol/i.test(e.message || "")) {
        this._reverseNoProtocol.add(url);
        console.warn("[onebot12] 应用端未回显 12.waylay 子协议，改用普通握手重连");
        this._scheduleReverseReconnect(url);
      }
    });
  }

  // ---- socket request handling ----

  async _handleSocketMessage(ws, raw) {
    let request;
    try {
      request = JSON.parse(raw.toString());
    } catch {
      sendWebSocket(ws, JSON.stringify({
        status: "failed", retcode: 10001, data: null, message: "请求体不是合法 JSON",
      }));
      return;
    }

    if (typeof request?.action !== "string") {
      sendWebSocket(ws, JSON.stringify({
        status: "failed", retcode: 10001, data: null, message: "缺少 action 字段",
      }));
      return;
    }

    const response = await handleAction(request, this._ctx());
    sendWebSocket(ws, JSON.stringify(response, mapReplacer));
    if (response.retcode !== 0) {
      console.log(`[onebot12] -> ${request.action} failed (${response.retcode}): ${response.message}`);
    }
  }

  // ---- event push ----

  /** Called by the bridge for every kernel event. */
  pushEvent(listenerName, eventName, data) {
    let v11Events = [];
    try {
      v11Events = this.eventTranslator.translate(listenerName, eventName, data) || [];
    } catch (e) {
      console.error(`[onebot12] translate ${listenerName}.${eventName} failed:`, e.message);
      return;
    }

    const options = { online: this.isOnline(), interval: this._heartbeatIntervalMs };
    for (const v11Event of v11Events) {
      for (const event of v11EventToV12(v11Event, this.selfId, options)) {
        this._broadcast(event);
      }
    }

    if (listenerName === "nodeIKernelGroupListener" && eventName === "onGroupListUpdate") {
      this.memberPreload.schedule();
    }
  }

  _broadcast(event) {
    const payload = JSON.stringify(event, mapReplacer);
    for (const ws of this.forwardClients) sendWebSocket(ws, payload);
    for (const ws of this.reverseClients.values()) sendWebSocket(ws, payload);
  }

  // ---- meta events ----

  _sendConnect(ws) {
    sendWebSocket(ws, JSON.stringify({
      id: crypto.randomUUID(),
      time: Date.now() / 1000,
      type: "meta",
      detail_type: "connect",
      sub_type: "",
      version: v12VersionInfo(),
    }));
    sendWebSocket(ws, JSON.stringify(statusUpdateEvent(this.selfId, this.isOnline())));
  }

  _sendHeartbeat() {
    const event = {
      id: crypto.randomUUID(),
      time: Date.now() / 1000,
      type: "meta",
      detail_type: "heartbeat",
      sub_type: "",
      interval: this._heartbeatIntervalMs,
    };
    const payload = JSON.stringify(event);
    for (const ws of this.forwardClients) sendWebSocket(ws, payload);
    for (const ws of this.reverseClients.values()) sendWebSocket(ws, payload);
  }
}

module.exports = { OneBot12Adapter, claimProxyBase };
