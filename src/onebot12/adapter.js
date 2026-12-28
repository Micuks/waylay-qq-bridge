"use strict";

const http = require("http");
const crypto = require("crypto");
const { WebSocketServer, WebSocket } = require("ws");
const { mapReplacer, sendWebSocket } = require("../transport");
const { runAction, GroupMemberPreload } = require("../adapter-session");
const { EventTranslator } = require("../onebot/events");
const { setFileProxyBase, getFileProxyBase, getImageFilePath } = require("../onebot/message");
const { handlers: v11Handlers } = require("../onebot/actions");
const { handleAction } = require("./actions");
const { v11EventToV12, statusUpdateEvent, v12VersionInfo } = require("./events");
const { ReverseWsManager, serveMediaFile } = require("../onebot-common");

const DEFAULT_HEARTBEAT_MS = 30000;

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
    this._reverseNoProtocol = new Set(); // 已确认不协商子协议的应用端 URL
    this.reverse = new ReverseWsManager({
      getIdentity: () => ({ online: this.isOnline(), selfId: this.selfId }),
      getUrls: () => this.config.wsReverseUrls || [],
      buildHandshake: (selfId, url) => this._reverseHandshake(selfId, !this._reverseNoProtocol.has(url)),
      createSocket: (url, handshake) => new WebSocket(url, handshake.protocols, handshake.options),
      onOpen: (ws) => this._sendConnect(ws),
      onMessage: (ws, raw) => this._handleSocketMessage(ws, raw),
      onError: (ws, url, e) => {
        // 应用端不回显 12.waylay 子协议时退化为普通握手，避免整条反向链路不可用
        if (!this._reverseNoProtocol.has(url) && /subprotocol/i.test(e.message || "")) {
          this._reverseNoProtocol.add(url);
          console.warn("[onebot12] 应用端未回显 12.waylay 子协议，改用普通握手重连");
          this.reverse.scheduleReconnect(url);
        }
      },
      reconnectDelayMs: config?.wsReverseReconnectMs,
      logPrefix: "[onebot12]",
    });

    this.wsHttpServer = null;
    this.wss = null;

    this._heartbeatTimer = null;
    this._heartbeatIntervalMs =
      Number(config?.heartbeatIntervalMs) > 0
        ? Number(config.heartbeatIntervalMs)
        : DEFAULT_HEARTBEAT_MS;

  }

  // 供 /api/status 与既有调用方读取，语义与原来的 Map 一致
  get reverseClients() {
    return this.reverse.clients;
  }

  get reverseConnecting() {
    return this.reverse.connecting;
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
    if (this._heartbeatTimer) {
      clearInterval(this._heartbeatTimer);
      this._heartbeatTimer = null;
    }
    this.memberPreload.reset();
    this.reverse.stop();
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
    this.reverse.reset();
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
    // v12 保持原有行为：先去掉查询串再取 key
    return serveMediaFile(req, res, { getFilePath: getImageFilePath, stripQuery: true });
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

  /** 反向连接入口：生命周期由共用管理器负责，握手头由本适配器提供 */
  _startReverseWS() {
    return this.reverse.start();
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
    for (const ws of this.reverse.clients.values()) sendWebSocket(ws, payload);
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
