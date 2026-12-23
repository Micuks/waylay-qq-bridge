"use strict";

const { WebSocketServer, WebSocket } = require("ws");
const { mapReplacer, sendWebSocket } = require("../transport");
const http = require("http");
const fs = require("fs");
const path = require("path");
const { handlers } = require("./actions");
const { runAction, GroupMemberPreload } = require("../adapter-session");
const { EventTranslator } = require("./events");
const { setFileProxyBase, getImageFilePath } = require("./message");
const { VERSION } = require("../version");

/**
 * OneBot v11 adapter.
 *
 * Supports both:
 *   - Forward WS: Yunzai connects to us at ws://host:port/
 *   - Reverse WS: We connect to Yunzai at ws://host:port/OneBotv11
 */
class OneBotAdapter {
  constructor(config, bridge) {
    this.config = config;
    this.bridge = bridge;
    this.eventTranslator = new EventTranslator(bridge);
    this.memberPreload = new GroupMemberPreload(this, "preload_");

    // Forward WS server
    this.httpServer = null;
    this.wss = null;
    this.forwardClients = new Set();

    // Reverse WS connections
    this.reverseClients = new Map(); // url -> ws
    this.reverseClientSelfIds = new Map(); // url -> selfId
    this.reverseConnecting = new Set(); // url
    this._reverseReconnectTimers = new Map(); // url -> timeout
    this._reverseReconnectDelayMs =
      Number(config?.wsReverseReconnectMs) > 0 ? Number(config.wsReverseReconnectMs) : 5000;

    // Heartbeat
    this._heartbeatTimer = null;
  }

  async start() {
    // Configure image file proxy URL so OneBot events use local URLs instead of expiring CDN rkeys
    if (this.config.wsPort) {
      setFileProxyBase(`http://127.0.0.1:${this.config.wsPort}`);
    }

    // Start forward WS server if configured
    if (this.config.wsPort) {
      await this._startForwardWS();
    }

    // Start reverse WS if the QQ session is already online; otherwise notifyLogin() will connect
    this._startReverseWS();

    // Start heartbeat
    this._heartbeatTimer = setInterval(() => this._sendHeartbeat(), 30000);

    console.log("[onebot] Adapter started");
  }

  // ---- Forward WebSocket Server ----

  async _startForwardWS() {
    this.httpServer = http.createServer((req, res) => {
      // Serve cached image files via local proxy (avoids CDN rkey expiration)
      if (req.method === "GET" && req.url.startsWith("/file/")) {
        return this._serveFile(req, res);
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ status: "ok", version: "waylay/" + VERSION }));
    });

    this.wss = new WebSocketServer({ server: this.httpServer });
    this.wss.on("connection", (ws, req) => {
      // Check token if configured
      if (this.config.token) {
        const auth = req.headers.authorization;
        let token = auth?.replace("Bearer ", "");
        if (!token) {
          try { token = new URL(req.url, "http://localhost").searchParams.get("access_token"); } catch {}
        }
        if (token !== this.config.token) {
          console.warn("[onebot] Forward WS: auth failed");
          ws.close(1008, "Unauthorized");
          return;
        }
      }

      console.log("[onebot] Forward WS client connected");
      this.forwardClients.add(ws);

      ws.on("message", (raw) => this._handleMessage(ws, raw));
      ws.on("close", () => {
        console.log("[onebot] Forward WS client disconnected");
        this.forwardClients.delete(ws);
      });
      ws.on("error", (e) => {
        console.error("[onebot] Forward WS error:", e.message);
        this.forwardClients.delete(ws);
      });

      // Send lifecycle event
      this._sendLifecycle(ws);
    });

    return new Promise((resolve, reject) => {
      this.httpServer.listen(this.config.wsPort, this.config.wsHost || "0.0.0.0", () => {
        console.log(`[onebot] Forward WS listening on ${this.config.wsHost || "0.0.0.0"}:${this.config.wsPort}`);
        resolve();
      });
      this.httpServer.on("error", reject);
    });
  }

  /** Serve a cached image file by key (md5.ext), waiting for NTQQ download if needed */
  async _serveFile(req, res) {
    let key;
    try { key = decodeURIComponent(req.url.slice(6)); }
    catch { res.writeHead(400); return res.end("Bad file path"); }

    // Try to find the file, waiting up to 10s for NTQQ download to complete
    let filePath = getImageFilePath(key);
    if (!filePath || !fs.existsSync(filePath)) {
      for (let i = 0; i < 20; i++) {
        await new Promise(r => setTimeout(r, 500));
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
      const mime = { jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", gif: "image/gif", webp: "image/webp", bmp: "image/bmp" };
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

  // ---- Reverse WebSocket Client ----

  _getReverseIdentity() {
    const rawUin = this.bridge.eventUin ?? this.bridge.selfInfo?.uin ?? "";
    const selfId = String(rawUin || "").trim();
    const online = typeof this.bridge.isOnline === "function"
      ? this.bridge.isOnline()
      : Boolean(selfId);
    return { online, selfId };
  }

  _clearReverseReconnectTimer(url) {
    const timer = this._reverseReconnectTimers.get(url);
    if (timer) {
      clearTimeout(timer);
      this._reverseReconnectTimers.delete(url);
    }
  }

  _clearAllReverseReconnectTimers() {
    for (const timer of this._reverseReconnectTimers.values()) {
      clearTimeout(timer);
    }
    this._reverseReconnectTimers.clear();
  }

  _scheduleReverseReconnect(url) {
    if (this._stopped || this._reverseReconnectTimers.has(url)) return;
    const { online, selfId } = this._getReverseIdentity();
    if (!online || !selfId) return;

    const timer = setTimeout(() => {
      this._reverseReconnectTimers.delete(url);
      this._connectReverseWS(url);
    }, this._reverseReconnectDelayMs);
    this._reverseReconnectTimers.set(url, timer);
  }

  _startReverseWS() {
    if (this._stopped || !this.config.wsReverseUrls?.length) return;
    const { online, selfId } = this._getReverseIdentity();
    if (!online || !selfId) return;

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

    const { online, selfId } = this._getReverseIdentity();
    if (!online || !selfId) return;

    const current = this.reverseClients.get(url);
    if (
      (current && current.readyState !== WebSocket.CLOSED) ||
      this.reverseConnecting.has(url)
    ) {
      return;
    }

    const headers = {
      "X-Self-ID": selfId,
      "X-Client-Role": "Universal",
    };
    if (this.config.token) {
      headers.Authorization = `Bearer ${this.config.token}`;
    }

    let ws, origin;
    try {
      origin = new URL(url).origin;
      this.reverseConnecting.add(url);
      ws = new WebSocket(url, { headers });
    } catch {
      this.reverseConnecting.delete(url);
      console.warn("[onebot] Invalid reverse WebSocket URL");
      return;
    }
    console.log(`[onebot] Connecting reverse WS to ${origin}...`);

    ws.on("open", () => {
      this.reverseConnecting.delete(url);

      const { online: stillOnline, selfId: currentSelfId } = this._getReverseIdentity();
      if (this._stopped || !stillOnline || currentSelfId !== selfId) {
        try { ws.close(); } catch {}
        return;
      }

      console.log(`[onebot] Reverse WS connected to ${origin}`);
      this.reverseClients.set(url, ws);
      this.reverseClientSelfIds.set(url, selfId);
      this._sendLifecycle(ws);
    });

    ws.on("message", (raw) => this._handleMessage(ws, raw));

    ws.on("close", () => {
      this.reverseConnecting.delete(url);
      console.log(`[onebot] Reverse WS disconnected from ${origin}`);
      if (this.reverseClients.get(url) === ws) {
        this.reverseClients.delete(url);
        this.reverseClientSelfIds.delete(url);
      }
      // Auto reconnect only when still online
      this._scheduleReverseReconnect(url);
    });

    ws.on("error", (e) => {
      this.reverseConnecting.delete(url);
      console.error(`[onebot] Reverse WS error (${origin}):`, e.code || e.name);
      if (this.reverseClients.get(url) === ws) {
        this.reverseClients.delete(url);
        this.reverseClientSelfIds.delete(url);
      }
    });
  }

  // ---- Message handling ----

  async _handleMessage(ws, raw) {
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return;
    }

    // API request from Yunzai
    if (typeof msg?.action === "string") {
      console.log("[onebot] <- action:", msg.action);
      try {
        const response = await this._handleAction(msg.action, msg.params || {}, msg.echo);
        sendWebSocket(ws, JSON.stringify(response, mapReplacer));
        if (response.retcode !== 0) {
          console.log(`[onebot] -> ${msg.action} failed: ${response.msg}`);
        }
      } catch (e) {
        console.error(`[onebot] -> ${msg.action} unhandled error:`, e.message);
      }
    }
  }

  async _handleAction(action, params, echo) {
    const handler = Object.hasOwn(handlers, action) && handlers[action];
    if (!handler) {
      console.warn(`[onebot] Unknown action: ${action}`);
      return { status: "failed", retcode: 1404, msg: "不支持的 API", data: null, echo };
    }

    try {
      const data = await runAction(this, handler, params);
      return { status: "ok", retcode: 0, data, echo };
    } catch (e) {
      console.error(`[onebot] Action ${action} error:`, e.message);
      return { status: "failed", retcode: 1400, msg: e.message, data: null, echo };
    }
  }

  // ---- Event push ----

  /** Called by the bridge when a kernel event fires */
  pushEvent(listenerName, eventName, data) {
    const events = this.eventTranslator.translate(listenerName, eventName, data);
    for (const event of events) {
      this._broadcast(event);
    }
    // Pre-populate member cache once the group list arrives
    if (listenerName === "nodeIKernelGroupListener" && eventName === "onGroupListUpdate") {
      this.memberPreload.schedule();
    }
  }

  _broadcast(event) {
    const payload = JSON.stringify(event, mapReplacer);

    for (const ws of this.forwardClients) sendWebSocket(ws, payload);
    for (const ws of this.reverseClients.values()) sendWebSocket(ws, payload);
  }

  // ---- Lifecycle / Heartbeat ----

  _sendLifecycle(ws) {
    const event = {
      time: Math.floor(Date.now() / 1000),
      self_id: Number(this.bridge.eventUin ?? this.bridge.selfInfo.uin) || 0,
      post_type: "meta_event",
      meta_event_type: "lifecycle",
      sub_type: "connect",
    };
    sendWebSocket(ws, JSON.stringify(event));
  }

  _sendHeartbeat() {
    const ready = typeof this.bridge.isOnline === "function"
      ? this.bridge.isOnline()
      : Boolean(this.bridge.session);
    const event = {
      time: Math.floor(Date.now() / 1000),
      self_id: Number(this.bridge.eventUin ?? this.bridge.selfInfo.uin) || 0,
      post_type: "meta_event",
      meta_event_type: "heartbeat",
      interval: 30000,
      status: {
        online: ready,
        good: ready,
      },
    };
    this._broadcast(event);
  }

  /** Re-send lifecycle to all connections and start reverse WS (called after login success) */
  notifyLogin() {
    this._startReverseWS();
    const event = {
      time: Math.floor(Date.now() / 1000),
      self_id: Number(this.bridge.eventUin ?? this.bridge.selfInfo?.uin) || 0,
      post_type: "meta_event",
      meta_event_type: "lifecycle",
      sub_type: "connect",
    };
    this._broadcast(event);
    this.memberPreload.schedule();
  }

  resetSession() {
    this._clearAllReverseReconnectTimers();
    this.memberPreload.reset();
    const previous = this.eventTranslator;
    previous.close();
    this.eventTranslator = new EventTranslator(this.bridge, previous._msgIdCounter);
  }

  async stop() {
    this._stopped = true;
    this._clearAllReverseReconnectTimers();
    if (this._heartbeatTimer) {
      clearInterval(this._heartbeatTimer);
      this._heartbeatTimer = null;
    }
    this.memberPreload.reset();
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
    if (this.httpServer) {
      await new Promise((resolve) => this.httpServer.close(() => resolve()));
      this.httpServer = null;
    }
  }
}

module.exports = { OneBotAdapter };
