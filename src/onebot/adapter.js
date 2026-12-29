"use strict";

const { WebSocketServer } = require("ws");
const { mapReplacer, sendWebSocket } = require("../transport");
const http = require("http");
const { handlers } = require("./actions");
const { runAction, GroupMemberPreload } = require("../adapter-session");
const { EventTranslator } = require("./events");
const { setFileProxyBase, getImageFilePath } = require("./message");
const { VERSION } = require("../version");
const { OneBotTransport, serveMediaFile } = require("../onebot-common");

/**
 * OneBot v11 adapter.
 *
 * Supports both:
 *   - Forward WS: Yunzai connects to us at ws://host:port/
 *   - Reverse WS: We connect to Yunzai at ws://host:port/OneBotv11
 *
 * 反向连接生命周期、正向客户端集合与 /file/ 媒体代理由 src/onebot-common 提供，
 * 与 OneBot v12 适配器共用；本文件只保留 v11 自己的握手头与事件格式。
 */
class OneBotAdapter extends OneBotTransport {
  constructor(config, bridge) {
    super(config, bridge, {
      logPrefix: "[onebot]",
      onOpen: (ws) => this._sendLifecycle(ws),
      onMessage: (ws, raw) => this._handleMessage(ws, raw),
    });
    this.eventTranslator = new EventTranslator(bridge);
    this.memberPreload = new GroupMemberPreload(this, "preload_");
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

      this._acceptForward(ws);
    });
    return this._listen(this.httpServer, this.config.wsPort, this.config.wsHost || "0.0.0.0");
  }

  /** Serve a cached image file by key (md5.ext), waiting for NTQQ download if needed */
  async _serveFile(req, res) {
    // v11 保持原有行为：查询串参与 key 计算
    return serveMediaFile(req, res, { getFilePath: getImageFilePath, stripQuery: false });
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

  // ---- Lifecycle / Heartbeat ----

  _lifecycleEvent() {
    return {
      time: Math.floor(Date.now() / 1000),
      self_id: Number(this.bridge.eventUin ?? this.bridge.selfInfo?.uin) || 0,
      post_type: "meta_event",
      meta_event_type: "lifecycle",
      sub_type: "connect",
    };
  }

  _sendLifecycle(ws) {
    sendWebSocket(ws, JSON.stringify(this._lifecycleEvent()));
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
    this._broadcast(this._lifecycleEvent());
    this.memberPreload.schedule();
  }

  resetSession() {
    this.reverse.reset();
    this.memberPreload.reset();
    const previous = this.eventTranslator;
    previous.close();
    this.eventTranslator = new EventTranslator(this.bridge, previous._msgIdCounter);
  }

  async stop() {
    this.reverse.stop();
    if (this._heartbeatTimer) {
      clearInterval(this._heartbeatTimer);
      this._heartbeatTimer = null;
    }
    this.memberPreload.reset();
    await this._closeForward();
  }
}

module.exports = { OneBotAdapter };
