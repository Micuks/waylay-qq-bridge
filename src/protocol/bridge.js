"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { SendThrottle } = require("../send-throttle");
const { DEFAULT_LINUX_APP_INFO, normalizeAppInfo } = require("./app-info");
const { SessionStore } = require("./session-store");
const { ProtocolClient } = require("./client");
const { ProtocolSession } = require("./session");
const { decodePushMsg } = require("./message");

function loadAppInfoOverride(appInfoPath) {
  if (!appInfoPath) return null;
  const raw = JSON.parse(fs.readFileSync(appInfoPath, "utf8"));
  return normalizeAppInfo(raw);
}

/**
 * Pure-JS NTQQ protocol bridge implementing the same public contract as Bridge
 * so BridgeServer (/qrcode, /api/status, /api/refresh-qr, send_pb), OneBotAdapter,
 * and MilkyAdapter can attach seamlessly without wrapper.node or Electron.
 */
class ProtocolBridge {
  constructor(config = {}) {
    this.config = config;
    this.mode = "protocol";
    this.wrapper = null;
    this.session = null;
    this.selfInfo = { uin: "", uid: "", nickName: "" };
    this._sessionEpoch = 0;
    this.sessionReady = false;
    this.offlineReason = "";
    this.qrcodePath = config.qrcodePath || "/tmp/qrcode.png";
    this.server = null;
    this.onebotAdapter = null;
    this.milkyAdapter = null;
    this._bootstrapPromise = null;
    this.groupSendThrottle = new SendThrottle({
      minIntervalMs: config.sendGroupMinIntervalMs ?? 0,
      jitterMs: config.sendGroupJitterMs ?? 0,
    });
    this._liveness = {
      lastResult: null,
      msfStatus: null,
      lastCheckAt: 0,
      lastOkAt: 0,
      consecutiveFailures: 0,
      lastError: "",
    };

    const dataDir = config.protocolDataDir || path.join(os.homedir(), ".config", "waylay-protocol");
    this.dataDir = dataDir;
    this.sessionPath = path.join(dataDir, "session-store.json");

    const appInfo = config.protocolAppInfoPath
      ? loadAppInfoOverride(config.protocolAppInfoPath)
      : (config.protocolAppInfo ? normalizeAppInfo(config.protocolAppInfo) : { ...DEFAULT_LINUX_APP_INFO });

    this.packageJSON = { version: appInfo.currentVersion };
    this.profile = { label: "pure-protocol", resolvedBy: "protocol" };

    const sessionStore = config.sessionStore || SessionStore.load(this.sessionPath, {
      deviceName: config.deviceName || "",
    });

    this.client = config.protocolClient || new ProtocolClient({
      appInfo,
      session: sessionStore,
      sessionPath: this.sessionPath,
      signClient: config.signClient || null,
      signUrl: config.signApiUrl || "",
      signToken: config.signApiToken || "",
      msfHost: config.protocolMsfHost,
      msfPort: config.protocolMsfPort,
      expectedUin: config.quickLoginQQ ? Number(config.quickLoginQQ) : 0,
      autoRenewSession: config.autoRenewSession !== false,
      createSocket: config.createSocket || null,
    });

    this._wireClientEvents();
  }

  _dispatchKernelEvent(listenerName, eventName, data) {
    for (const adapter of [this.server, this.onebotAdapter, this.milkyAdapter]) {
      try {
        adapter?.pushEvent?.(listenerName, eventName, data);
      } catch (err) {
        console.warn(`[protocol] Event dispatch error (${listenerName}/${eventName}): ${err.message}`);
      }
    }
  }

  _wireClientEvents() {
    this.client.on("qrcode", ({ png }) => {
      try {
        if (this.qrcodePath && png?.length) {
          fs.writeFileSync(this.qrcodePath, png);
        }
      } catch (err) {
        console.warn(`[protocol] Failed to write QR PNG to ${this.qrcodePath}: ${err.message}`);
      }
    });

    this.client.on("online", ({ uin, uid }) => {
      this._sessionEpoch += 1;
      this.selfInfo = {
        uin: String(uin || ""),
        uid: String(uid || ""),
        nickName: this.selfInfo.nickName || "",
      };
      this.packageJSON = { version: this.client.appInfo.currentVersion };
      this.sessionReady = true;
      this.offlineReason = "";
      this.session = new ProtocolSession(this, this.client);
      this._liveness = {
        lastResult: "ok",
        msfStatus: 1,
        lastCheckAt: Date.now(),
        lastOkAt: Date.now(),
        consecutiveFailures: 0,
        lastError: "",
      };
      try { if (this.qrcodePath && fs.existsSync(this.qrcodePath)) fs.unlinkSync(this.qrcodePath); } catch {}
      this.onebotAdapter?.notifyLogin?.();
      this.milkyAdapter?.notifyLogin?.();
      if (this.config.protocolAutoBootstrap !== false) {
        this._bootstrapPromise = this.session.bootstrap().catch((err) => {
          console.warn(`[protocol] Post-online bootstrap warning: ${err.message}`);
        });
      }
    });

    this.client.on("push", (sso) => {
      if (sso.command === "trpc.msg.olpush.OlPushService.MsgPush") {
        try {
          const decoded = decodePushMsg(sso.payload, this.client.session.uin);
          if (decoded?.kind === "message") {
            const raw = decoded.rawMessage;
            if (this.session) {
              if (raw.senderUin && raw.senderUid) this.session.recordUinUid(raw.senderUin, raw.senderUid);
              this.session.recordMsgMeta(raw.msgId, decoded.meta);
            }
            this._dispatchKernelEvent("nodeIKernelMsgListener", "onRecvMsg", [raw]);
          }
        } catch (err) {
          console.warn(`[protocol] MsgPush decode error: ${err.message}`);
        }
      }
    });

    this.client.on("heartbeat", ({ ok, at, error }) => {
      this._liveness.lastCheckAt = at;
      if (ok) {
        this._liveness.lastResult = "ok";
        this._liveness.msfStatus = 1;
        this._liveness.lastOkAt = at;
        this._liveness.consecutiveFailures = 0;
        this._liveness.lastError = "";
      } else {
        this._liveness.lastResult = "fail";
        this._liveness.msfStatus = 2;
        this._liveness.consecutiveFailures += 1;
        this._liveness.lastError = error || "heartbeat failed";
      }
    });

    this.client.on("disconnected", ({ reason }) => {
      this.sessionReady = false;
      this.offlineReason = reason || "disconnected";
      this._liveness.lastResult = "fail";
      this._liveness.msfStatus = 2;
      this._liveness.lastCheckAt = Date.now();
      this._liveness.lastError = this.offlineReason;
    });

    this.client.on("offline", ({ reason, kicked }) => {
      this._sessionEpoch += 1;
      this.sessionReady = false;
      this.session = null;
      this.offlineReason = reason || (kicked ? "kicked" : "offline");
      this._liveness.lastResult = "fail";
      this._liveness.msfStatus = 2;
      this._liveness.lastCheckAt = Date.now();
      this._liveness.lastError = this.offlineReason;
      this.onebotAdapter?.resetSession?.();
      this.milkyAdapter?.resetSession?.();
      if (kicked) {
        const eventData = { tipsTitle: "Kicked", tipsDesc: this.offlineReason };
        this._dispatchKernelEvent("nodeIKernelMsgListener", "onKickedOffLine", eventData);
      }
    });
  }

  paceGroupSend(groupId, fn, canProceed = () => this.isOnline()) {
    return this.groupSendThrottle.run(groupId, fn, canProceed);
  }

  isOnline() {
    return Boolean(this.sessionReady && this.selfInfo.uin && this.client.isOnline);
  }

  get eventUin() {
    return this.selfInfo.uin || (this.client.session.uin ? String(this.client.session.uin) : "");
  }

  setServer(server) {
    this.server = server;
  }

  setOneBotAdapter(adapter) {
    this.onebotAdapter = adapter;
  }

  setMilkyAdapter(adapter) {
    this.milkyAdapter = adapter;
  }

  getCurrentQRCode() {
    return this.client.getCurrentQRCode();
  }

  canRequestQRCode() {
    return !this.isOnline();
  }

  async requestQRCode() {
    if (this.isOnline()) return false;
    await this.client.startQrLogin();
    return Boolean(this.client.getCurrentQRCode()?.length);
  }

  async init() {
    await this.client.start();
  }

  async stop(opts) {
    await this.client.stop(opts);
  }

  async handleCall(func) {
    throw new Error(`Native bridge call "${func}" is not supported in protocol mode`);
  }

  async handleSendPB(cmd, pbHex) {
    if (!this.isOnline()) throw new Error("Protocol session not ready");
    const payload = typeof pbHex === "string" ? Buffer.from(pbHex, "hex") : Buffer.from(pbHex || []);
    const resp = await this.client.sendRawSso(cmd, payload);
    return { pb: resp.toString("hex") };
  }
}

module.exports = { ProtocolBridge };
