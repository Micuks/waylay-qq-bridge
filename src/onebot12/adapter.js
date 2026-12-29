"use strict";

const http = require("http");
const { WebSocketServer, WebSocket } = require("ws");
const { mapReplacer, sendWebSocket } = require("../transport");
const { runAction, GroupMemberPreload } = require("../adapter-session");
const { EventTranslator } = require("../onebot/events");
const { setFileProxyBase, getFileProxyBase, getImageFilePath, ntToOneBot } = require("../onebot/message");
const { handlers: v11Handlers } = require("../onebot/actions");
const { handleAction } = require("./actions");
const {
  v11EventToV12,
  statusUpdateEvent,
  connectEvent,
  heartbeatEvent,
  channelMessageEvent,
  channelMessageDeleteEvent,
} = require("./events");
const { OneBotTransport, reverseHeaders, serveMediaFile } = require("../onebot-common");

const DEFAULT_HEARTBEAT_MS = 30000;
const DEFAULT_EVENT_BUFFER = 1000;

/**
 * 媒体代理基址只由第一个声明它的适配器设置。
 * v11 已启用时保持它原有的 URL 形态，避免只开反向 WS 的 v11 用户看到图片地址被改到 v12 端口。
 * 返回是否由本次调用声明。
 */
function claimProxyBase(config, bridge) {
  const port = config?.wsPort || config?.httpPort;
  if (port && !bridge?.onebotAdapter && !getFileProxyBase()) {
    setFileProxyBase(`http://127.0.0.1:${port}`);
    return true;
  }
  return false;
}

/**
 * OneBot v12 over forward/reverse WebSocket and HTTP. The HTTP API can
 * share the forward WebSocket port or listen on a separate port.
 */
class OneBot12Adapter extends OneBotTransport {
  constructor(config, bridge) {
    super(config, bridge, {
      logPrefix: "[onebot12]",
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
    });
    this._reverseNoProtocol = new Set();
    this.wsHttpServer = null;
    // 双开时 v11 已经为同一条消息触发过媒体下载，v12 不再重复请求
    this.eventTranslator = new EventTranslator(bridge, 0, {
      triggerDownloads: !bridge?.onebotAdapter,
    });
    this.memberPreload = new GroupMemberPreload(this, "preload12_");

    // HTTP 通信方式：get_latest_events 的事件缓冲
    this._events = [];
    this._eventWaiters = [];
    this._eventBufferCap =
      config?.eventBufferSize === undefined || config?.eventBufferSize === null
        ? DEFAULT_EVENT_BUFFER
        : Math.max(0, Number(config.eventBufferSize) || 0);

    this._heartbeatIntervalMs =
      Number(config?.heartbeatIntervalMs) > 0
        ? Number(config.heartbeatIntervalMs)
        : DEFAULT_HEARTBEAT_MS;
  }

  _ctx(transport = "http") {
    return {
      adapter: this,
      transport,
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
    if (this.config.httpPort && this.config.httpPort !== this.config.wsPort) {
      await this._startHttpApi();
    }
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
    this._flushEventWaiters();
    await this._closeForward();
  }

  resetSession() {
    this.reverse.reset();
    this.memberPreload.reset();
    const previous = this.eventTranslator;
    try { previous.close(); } catch {}
    this.eventTranslator = new EventTranslator(this.bridge, previous._msgIdCounter, {
      triggerDownloads: !this.bridge?.onebotAdapter,
    });
    this._events = [];
    this._flushEventWaiters();
  }

  /** Called by the bridge after a successful login. */
  notifyLogin() {
    this._startReverseWS();
    this._broadcast(statusUpdateEvent(this.selfId, this.isOnline()));
    this.memberPreload.schedule();
  }

  // ---- HTTP actions and media proxy ----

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
    let url;
    try { url = new URL(req.url, "http://localhost"); }
    catch { url = new URL("http://localhost/"); }

    if (req.method === "GET" && url.pathname.startsWith("/file/")) {
      return this._serveFile(req, res);
    }

    if (req.method === "POST") {
      const rawPath = (url.pathname || "/").replace(/\/+$/, "");
      const forcedAction = rawPath && rawPath !== "" ? rawPath.slice(1) : "";
      return this._serveActionRequest(req, res, url, forcedAction);
    }

    res.writeHead(405, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Method Not Allowed");
  }

  _readBody(req, limit = 8 * 1024 * 1024) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      let size = 0;
      let overflow = false;
      const onData = (chunk) => {
        if (overflow) return;
        size += chunk.length;
        if (size > limit) {
          overflow = true;
          const err = new Error("请求体过大");
          err.statusCode = 413;
          // 先停下读取，让调用方能把 413 写回去；直接 destroy 会让客户端收到 ECONNRESET
          req.pause?.();
          req.removeListener("data", onData);
          reject(err);
          return;
        }
        chunks.push(chunk);
      };
      req.on("data", onData);
      req.on("end", () => { if (!overflow) resolve(Buffer.concat(chunks).toString("utf8")); });
      req.on("error", (e) => { if (!overflow) reject(e); });
    });
  }

  async _serveActionRequest(req, res, url, forcedAction) {
    const fail = (status, message) => {
      if (res.writableEnded) return;
      res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
      return res.end(JSON.stringify({ status: "failed", retcode: 10001, data: null, message }));
    };
    if (!this._authorized(req, url)) return fail(401, "Unauthorized");
    const contentType = String(req.headers?.["content-type"] || "").split(";")[0].trim().toLowerCase();
    if (contentType !== "application/json") return fail(415, "仅支持 Content-Type: application/json");

    // 客户端断开时取消长轮询等待者，避免事件被死连接吃掉
    const controller = new AbortController();
    const onClose = () => { if (!res.writableEnded) controller.abort(); };
    // req 的 "close" 在请求体读完后也会触发，用 "aborted" 区分真正的客户端断开
    req.on("aborted", onClose);
    res.on("close", onClose);

    let body;
    try {
      body = await this._readBody(req);
    } catch (e) {
      const status = e.statusCode === 413 ? 413 : 400;
      fail(status, e.message);
      if (status === 413) req.resume?.();
      return;
    }

    let request;
    try {
      const parsed = body ? JSON.parse(body) : {};
      request = forcedAction
        ? { action: forcedAction, params: parsed && typeof parsed === "object" ? parsed : {} }
        : parsed;
    } catch {
      // 请求体读完后按规范返回 200 + 非零 retcode
      return fail(200, "请求体不是合法 JSON");
    }

    const response = await handleAction(request, { ...this._ctx(), signal: controller.signal });
    if (res.writableEnded) return;
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify(response, mapReplacer));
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

    this.wss.on("connection", (ws) => this._acceptForward(ws));
    return this._listen(this.wsHttpServer, this.config.wsPort, this.config.wsHost || "0.0.0.0");
  }

  async _startHttpApi() {
    this.httpServer = http.createServer((req, res) => this._httpHandler(req, res));
    const host = this.config.httpHost || this.config.wsHost || "0.0.0.0";
    return this._listen(this.httpServer, this.config.httpPort, host, "HTTP API");
  }

  /** 反向 WS 握手头：OneBot 12 要求 Sec-WebSocket-Protocol: <onebot_version>.<impl> */
  _reverseHandshake(selfId, withProtocol = true) {
    const headers = reverseHeaders(selfId, this.config.token);
    headers["User-Agent"] = "Waylay/onebot12";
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

    // 事件轮询只供 HTTP；WS 上调用会留下无人消费的等待者，直接拒绝
    const response = await handleAction(request, this._ctx("ws"));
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

    const options = { interval: this._heartbeatIntervalMs };
    for (const v11Event of v11Events) {
      for (const event of v11EventToV12(v11Event, this.selfId, options)) {
        this._broadcast(this._mapReplyIds(event));
      }
    }

    // 频道消息不走 v11 翻译器（chatType=3 不在其分支里），这里直接构造
    if (listenerName === "nodeIKernelMsgListener") {
      for (const event of this._channelEvents(eventName, data)) {
        this._broadcast(this._mapReplyIds(event));
      }
    }

    if (listenerName === "nodeIKernelGroupListener" && eventName === "onGroupListUpdate") {
      this.memberPreload.schedule();
    }
  }

  // ---- channel (guild) events ----

  _msgList(data) {
    if (Array.isArray(data)) return data;
    if (Array.isArray(data?.msgList)) return data.msgList;
    return data ? [data] : [];
  }

  _cacheChannelMessage(msg) {
    const shortId = this.eventTranslator.createShortId(msg.msgId);
    const segments = ntToOneBot(msg.elements, msg);
    this.eventTranslator.cacheMsg(shortId, {
      time: parseInt(msg.msgTime) || Math.floor(Date.now() / 1000),
      self_id: Number(this.selfId) || 0,
      message: segments,
      // 频道 ID 可能是 19 位，Number 会丢精度，统一保留字符串
      user_id: msg.senderUin == null ? "" : String(msg.senderUin),
      sender: {
        user_id: msg.senderUin == null ? "" : String(msg.senderUin),
        nickname: msg.sendNickName || "",
        card: msg.senderMemberName || msg.sendMemberName || "",
      },
      _ntMsgSeq: msg.msgSeq || "0",
      // 有些内核事件只带 peerUin，撤回时同样要能定位
      _peerUid: msg.peerUid || msg.peerUin || "",
      _chatType: 3,
      _guildId: msg.guildId || "",
    });
    return shortId;
  }

  _channelEvents(eventName, data) {
    if (eventName === "onAddSendMsg") {
      // 自己发出的频道消息只入缓存，供 delete_message 使用（与 v11 行为一致）
      for (const msg of this._msgList(data)) {
        if (msg && msg.chatType === 3 && msg.msgId && msg.msgId !== "0") {
          this._cacheChannelMessage(msg);
        }
      }
      return [];
    }

    if (eventName === "onRecvMsg" || eventName === "onRecvActiveMsg") {
      const events = [];
      for (const msg of this._msgList(data)) {
        if (!msg || msg.chatType !== 3 || !msg.msgId) continue;
        const shortId = this._cacheChannelMessage(msg);
        const cached = this.eventTranslator.getCachedMsg(shortId);
        events.push(channelMessageEvent({
          time: parseInt(msg.msgTime) || Math.floor(Date.now() / 1000),
          selfId: this.selfId,
          messageId: shortId,
          segments: cached?.message || [],
          guildId: msg.guildId || "",
          channelId: msg.peerUid || msg.peerUin || "",
          userId: msg.senderUin || "",
          sender: {
            nickname: msg.sendNickName || "",
            card: msg.senderMemberName || msg.sendMemberName || "",
          },
        }));
      }
      return events;
    }

    if (eventName === "onMsgInfoListUpdate") {
      const events = [];
      for (const msg of this._msgList(data)) {
        if (!msg || msg.chatType !== 3) continue;
        if (!msg.recallTime || msg.recallTime === "0") continue;
        const shortId = this.eventTranslator._msgIdMap.get(msg.msgId) || 0;
        events.push(channelMessageDeleteEvent({
          time: Math.floor(Date.now() / 1000),
          selfId: this.selfId,
          messageId: shortId,
          guildId: msg.guildId || "",
          channelId: msg.peerUid || msg.peerUin || "",
          userId: msg.senderUin || "",
          operatorId: msg.senderUin || "",
        }));
      }
      return events;
    }

    return [];
  }

  /**
   * 回复段里的 id 是内核原生 msgId，事件里的 message_id 是短 ID。
   * 统一成短 ID，客户端拿事件里的 message_id 才能直接回发。
   */
  _mapReplyIds(event) {
    if (!event || event.type !== "message" || !Array.isArray(event.message)) return event;
    const map = this.eventTranslator?._msgIdMap;
    if (!map) return event;
    for (const seg of event.message) {
      if (seg?.type === "reply" && seg.data?.message_id) {
        const short = map.get(String(seg.data.message_id));
        if (short !== undefined) seg.data.message_id = String(short);
      }
    }
    return event;
  }

  _broadcast(event) {
    super._broadcast(event);
    this._bufferEvent(event);
  }

  _bufferEvent(event) {
    this._events.push(event);
    if (this._eventBufferCap > 0 && this._events.length > this._eventBufferCap) {
      this._events.splice(0, this._events.length - this._eventBufferCap);
    }
    this._flushEventWaiters();
  }

  _flushEventWaiters() {
    if (!this._eventWaiters.length) return;
    const waiters = this._eventWaiters;
    this._eventWaiters = [];
    for (const wake of waiters) {
      try { wake(); } catch {}
    }
  }

  /**
   * Drain buffered events for get_latest_events.
   * limit = 0 表示取全部；timeout 等待首条事件最多 N 毫秒。
   */
  takeEvents(limit = 0, timeout = 0, signal) {
    const take = () => {
      const n = limit > 0 ? Math.min(limit, this._events.length) : this._events.length;
      return this._events.splice(0, n);
    };

    if (signal?.aborted) return [];
    if (this._events.length > 0 || timeout <= 0) return take();

    return new Promise((resolve) => {
      let timer;
      const cleanup = () => {
        clearTimeout(timer);
        const idx = this._eventWaiters.indexOf(finish);
        if (idx >= 0) this._eventWaiters.splice(idx, 1);
        signal?.removeEventListener?.("abort", onAbort);
      };
      const finish = () => { cleanup(); resolve(take()); };
      const onAbort = () => { cleanup(); resolve([]); };
      timer = setTimeout(finish, Math.min(timeout, 60000));
      this._eventWaiters.push(finish);
      signal?.addEventListener?.("abort", onAbort, { once: true });
    });
  }

  // ---- meta events ----

  _sendConnect(ws) {
    sendWebSocket(ws, JSON.stringify(connectEvent()));
    sendWebSocket(ws, JSON.stringify(statusUpdateEvent(this.selfId, this.isOnline())));
  }

  _sendHeartbeat() {
    // Heartbeats go to sockets only, never to the HTTP event buffer.
    super._broadcast(heartbeatEvent(this._heartbeatIntervalMs));
  }
}

module.exports = { OneBot12Adapter, claimProxyBase };
