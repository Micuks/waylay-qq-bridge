"use strict";

const crypto = require("node:crypto");
const { EventEmitter } = require("node:events");
const { DEFAULT_LINUX_APP_INFO, buildQua } = require("./app-info");
const { SessionStore } = require("./session-store");
const { SignClient } = require("./sign");
const { RequestType, EncryptType, EMPTY_KEY, encodeSsoPacket } = require("./sso");
const { MsfTransport } = require("./transport");
const {
  QRCodeState,
  createFetchQrCodeService,
  createQueryQrCodeStateService,
  createPcLoginService,
} = require("./wtlogin");
const {
  createKeyExchangeService,
  createEasyLoginService,
  createUnusualEasyLoginService,
} = require("./ntlogin");
const {
  BotOnlineService,
  BotOfflineService,
  HeartbeatService,
  AliveService,
  decodeKickNT,
  encodeOidb,
  decodeOidb,
} = require("./system");

const CRITICAL_SIGN_COMMANDS = new Set([
  "wtlogin.trans_emp",
  "wtlogin.login",
  "MessageSvc.PbSendMsg",
]);

const DEFAULT_ALIVE_INTERVAL_MS = 10000;
const HEARTBEAT_EVERY_N_ALIVES = 27; // 270s
const DEFAULT_QR_POLL_INTERVAL_MS = 2500;
const DEFAULT_RECONNECT_INITIAL_MS = 2000;
const DEFAULT_RECONNECT_MAX_MS = 30000;
// Disabled by default: healthy NTQQ D2/A2 sessions stay alive via heartbeat,
// whereas periodic proactive EasyLogin can trigger unusual_device QR challenges
// and disrupt a working session. Reactive A1 renewal on startup/reconnect/ticket
// rejection remains enabled when autoRenewSession is true.
const DEFAULT_SESSION_RENEW_INTERVAL_MS = 0;

class SsoServiceError extends Error {
  constructor(cmd, retCode, extra = "") {
    super(`SSO ${cmd} failed (retCode=${retCode}${extra ? `: ${extra}` : ""})`);
    this.name = "SsoServiceError";
    this.cmd = cmd;
    this.retCode = retCode;
    this.extra = extra;
  }
}

/**
 * Pure-JS NTQQ protocol client (Phase 1: connection, auth, QR login,
 * fast relogin, heartbeat, proactive session renewal, KickNT handling,
 * raw SSO/Oidb RPC, and push dispatch).
 */
class ProtocolClient extends EventEmitter {
  constructor({
    appInfo = DEFAULT_LINUX_APP_INFO,
    session = null,
    sessionPath = "",
    signClient = null,
    signUrl = "",
    signToken = "",
    msfHost = undefined,
    msfPort = undefined,
    expectedUin = 0,
    autoRenewSession = true,
    aliveIntervalMs = DEFAULT_ALIVE_INTERVAL_MS,
    qrPollIntervalMs = DEFAULT_QR_POLL_INTERVAL_MS,
    sessionRenewIntervalMs = DEFAULT_SESSION_RENEW_INTERVAL_MS,
    createSocket = null,
    logger = console,
  } = {}) {
    super();
    this.appInfo = { ...DEFAULT_LINUX_APP_INFO, ...appInfo };
    this.sessionPath = sessionPath || "";
    this.session = session || SessionStore.load(this.sessionPath);
    this.signClient = signClient || new SignClient({ url: signUrl, token: signToken });
    this.expectedUin = Number(expectedUin) || 0;
    this.autoRenewSession = autoRenewSession !== false;
    this.aliveIntervalMs = aliveIntervalMs;
    this.qrPollIntervalMs = qrPollIntervalMs;
    this.sessionRenewIntervalMs = sessionRenewIntervalMs;
    this.log = logger;

    this._seq = crypto.randomInt(0x10000, 0x20000);
    this._authenticating = false;
    this._online = false;
    this._stopped = false;
    this._aliveTicks = 0;
    this._heartbeatTimer = null;
    this._renewTimer = null;
    this._reconnectTimer = null;
    this._reconnectDelayMs = DEFAULT_RECONNECT_INITIAL_MS;
    this._qrPollAbort = null;
    this._qrCurrentPng = null;
    this._qrCurrentUrl = "";
    this._qrFetchedAt = 0;

    this.transport = new MsfTransport({
      host: msfHost,
      port: msfPort,
      getD2Key: () => (this._authenticating ? EMPTY_KEY : this.session.d2Key),
      createSocket,
    });

    this.transport.on("push", (sso) => this._handlePush(sso));
    this.transport.on("decodeError", (err) => {
      this.log.warn(`[protocol] SSO decode error: ${err.message}`);
    });
    this.transport.on("disconnect", (err) => this._handleTransportDisconnect(err));
  }

  get isOnline() {
    return this._online && this.transport.connected;
  }

  getCurrentQRCode() {
    return this._qrCurrentPng;
  }

  _nextSeq() {
    const s = this._seq;
    this._seq = (this._seq + 1) & 0x7fffffff;
    if (this._seq < 0x10000) this._seq = 0x10000;
    return s;
  }

  _persistSession() {
    try {
      if (this.sessionPath) this.session.save(this.sessionPath);
    } catch (err) {
      this.log.warn(`[protocol] Failed to save session store: ${err.message}`);
    }
  }

  /**
   * Call a protocol service object ({ cmd, requestType, encryptType, build(ctx), parse(ctx, payload) }).
   */
  async callService(service, { timeoutMs = 10000, authenticating = this._authenticating } = {}) {
    const seq = this._nextSeq();
    const ctx = { appInfo: this.appInfo, session: this.session };
    const payload = service.build(ctx);

    let secureInfo = null;
    if (this.signClient.shouldSign(service.cmd)) {
      try {
        secureInfo = await this.signClient.sign(service.cmd, seq, payload, {
          uin: this.session.uin,
          guid: this.session.guid.toString("hex"),
          qua: buildQua(this.appInfo),
        });
      } catch (err) {
        if (CRITICAL_SIGN_COMMANDS.has(service.cmd)) throw err;
        this.log.warn(`[protocol] Sign failed for ${service.cmd}: ${err.message}`);
      }
    }

    const packet = encodeSsoPacket({
      command: service.cmd,
      sequence: seq,
      payload,
      uin: this.session.uin,
      uid: this.session.uid,
      subAppId: this.appInfo.subAppId,
      currentVersion: this.appInfo.currentVersion,
      guid: this.session.guid,
      a2: authenticating ? Buffer.alloc(0) : this.session.a2,
      d2: authenticating ? Buffer.alloc(0) : this.session.d2,
      d2Key: authenticating ? EMPTY_KEY : this.session.d2Key,
      requestType: service.requestType ?? RequestType.D2Auth,
      encryptType: service.encryptType ?? EncryptType.WithD2Key,
      ssoReservedMsgType: service.ssoReservedMsgType ?? 32,
      secureInfo,
    });

    const resp = await this.transport.sendAndWait(seq, packet, timeoutMs);
    if (resp.retCode !== 0) {
      throw new SsoServiceError(service.cmd, resp.retCode, resp.extra);
    }
    return service.parse(ctx, resp.payload);
  }

  /**
   * Send a raw SSO protobuf packet (also backs BridgeServer send_pb).
   */
  async sendRawSso(cmd, payloadBuf, { timeoutMs = 10000, requestType = RequestType.D2Auth, encryptType = EncryptType.WithD2Key, ssoReservedMsgType = 32 } = {}) {
    return this.callService(
      {
        cmd,
        requestType,
        encryptType,
        ssoReservedMsgType,
        build: () => (Buffer.isBuffer(payloadBuf) ? payloadBuf : Buffer.from(payloadBuf || [])),
        parse: (_ctx, resp) => resp,
      },
      { timeoutMs }
    );
  }

  /**
   * Send an OidbSvcTrpcTcp request and unwrap its Oidb response envelope.
   */
  async callOidb(command, service, bodyBuf = Buffer.alloc(0), { reserved = false, timeoutMs = 10000, ssoReservedMsgType = 32 } = {}) {
    const cmd = `OidbSvcTrpcTcp.0x${command.toString(16)}_${service}`;
    const raw = await this.sendRawSso(cmd, encodeOidb(command, service, bodyBuf, reserved), { timeoutMs, ssoReservedMsgType });
    const parsed = decodeOidb(raw);
    if (parsed.result !== 0) {
      throw new Error(`OIDB ${cmd} failed (result=${parsed.result}: ${parsed.message})`);
    }
    return parsed.body;
  }

  /**
   * Connect and authenticate using saved credentials if available, otherwise start QR login.
   */
  async start() {
    this._stopped = false;
    // Optionally sync AppInfo from sign server if available
    const remoteAppInfo = await this.signClient.fetchAppInfo();
    if (remoteAppInfo) {
      this.appInfo = remoteAppInfo;
      this.log.log(
        `[protocol] Loaded AppInfo from sign server: ${this.appInfo.os} ${this.appInfo.currentVersion} (subAppId=${this.appInfo.subAppId}, clientVer=${this.appInfo.appClientVersion})`
      );
    }

    if (this.expectedUin && this.session.uin && this.session.uin !== this.expectedUin) {
      this.log.warn(
        `[protocol] Saved session uin=${this.session.uin} != expectedUin=${this.expectedUin}; clearing saved tickets`
      );
      this.session.clearCredentials({ keepDevice: true });
      this._persistSession();
    }

    await this.transport.connect();

    // 1. Try existing D2/A2 fast online
    if (this.session.hasOnlineCredentials()) {
      try {
        await this._goOnline();
        return;
      } catch (err) {
        this.log.warn(`[protocol] Fast online with saved session failed: ${err.message}`);
      }
    }

    // 2. Try A1 EasyLogin renewal
    if (this.session.hasRenewalCredentials()) {
      try {
        await this.renewSession();
        return;
      } catch (err) {
        this.log.warn(`[protocol] EasyLogin renewal failed: ${err.message}`);
      }
    }

    // 3. Fall back to QR login
    await this.startQrLogin();
  }

  async _goOnline() {
    this._authenticating = false;
    await this.callService(BotOnlineService);
    this._online = true;
    this._qrCurrentPng = null;
    this._qrCurrentUrl = "";
    this._reconnectDelayMs = DEFAULT_RECONNECT_INITIAL_MS;
    this._startHeartbeat();
    this._scheduleSessionRenewal();
    this.log.log(`[protocol] Online as uin=${this.session.uin} uid=${this.session.uid || "(pending)"}`);
    this.emit("online", { uin: this.session.uin, uid: this.session.uid });
  }

  /**
   * Renew A2/D2/D2Key using saved encryptedA1 via KeyExchange + NTLogin.EasyLogin on a fresh TCP connection.
   * When `proactive` is true, any failure or unusual-device challenge restores the existing
   * D2/A2 session instead of forcing a QR login or stranding the client offline.
   */
  async renewSession({ proactive = false } = {}) {
    if (!this.session.hasRenewalCredentials()) {
      throw new Error("No encryptedA1 available for session renewal");
    }
    this._stopHeartbeat();
    this._stopSessionRenewal();
    this._online = false;
    this._authenticating = true;
    let handoffToQr = false;

    try {
      this.transport.disconnect(new Error("Renewing session"));
      await this.transport.connect();
      const kx = await this.callService(createKeyExchangeService(), { authenticating: true });
      this.session.keySig = kx.sessionTicket;
      this.session.exchangeKey = kx.sessionKey;
      this.session.unusualCookies = "";

      const res = await this.callService(createEasyLoginService(), { authenticating: true });
      if (res.status === "success") {
        this.session.updateCredentials(res.tickets);
        this._persistSession();
        this._authenticating = false;
        await this._goOnline();
        this.emit("sessionRenewed", { uin: this.session.uin });
        return { status: "renewed" };
      }
      if (res.status === "unusual_device") {
        if (proactive) {
          this.log.warn(
            "[protocol] Proactive EasyLogin requires unusual-device confirmation; restoring existing session"
          );
          await this._restoreExistingSessionAfterProactiveFailure();
          return { status: "kept_existing", reason: "unusual_device" };
        }
        this.log.warn("[protocol] EasyLogin requires unusual-device QR confirmation");
        handoffToQr = true;
        await this.startQrLogin({ unusualSig: res.unusualSig });
        return { status: "unusual_device" };
      }
      throw new Error(
        `EasyLogin failed (${res.error.errCode}): ${res.error.title} ${res.error.content}`.trim()
      );
    } catch (err) {
      if (proactive && !this._stopped) {
        this.log.warn(
          `[protocol] Proactive session renewal failed (${err.message}); restoring existing session`
        );
        await this._restoreExistingSessionAfterProactiveFailure();
        return { status: "kept_existing", reason: err.message };
      }
      throw err;
    } finally {
      if (!handoffToQr) {
        this._authenticating = false;
      }
    }
  }

  async _restoreExistingSessionAfterProactiveFailure() {
    if (this._stopped) return;
    this._authenticating = false;
    if (!this.session.hasOnlineCredentials()) {
      this._scheduleReconnect();
      return;
    }
    try {
      this.transport.disconnect(new Error("Restoring session after proactive renewal"));
      await this.transport.connect();
      await this._goOnline();
    } catch (err) {
      this.log.warn(`[protocol] Failed to restore existing session (${err.message}); scheduling reconnect`);
      this._scheduleReconnect();
    }
  }

  /**
   * Request a fresh QR code PNG and begin polling until confirmed/expired/cancelled.
   */
  async startQrLogin({ unusualSig = null } = {}) {
    this.cancelQrLogin();
    this._stopHeartbeat();
    this._stopSessionRenewal();
    this._online = false;
    this._authenticating = true;

    if (!this.transport.connected) {
      await this.transport.connect();
    }

    const qr = await this.callService(createFetchQrCodeService(unusualSig), { authenticating: true });
    this.session.qrSig = qr.qrSig;
    this._qrCurrentPng = qr.qrCodePng;
    this._qrCurrentUrl = qr.qrCodeUrl;
    this._qrFetchedAt = Date.now();

    this.log.log(`[protocol] QR code ready (${qr.qrCodePng.length} bytes), waiting for scan...`);
    this.emit("qrcode", {
      png: qr.qrCodePng,
      url: qr.qrCodeUrl,
      qrCodeString: qr.qrCodeString,
    });

    const controller = { cancelled: false, timer: null };
    this._qrPollAbort = controller;
    this._pollQrState(controller, unusualSig).catch((err) => {
      if (!controller.cancelled && !this._stopped) {
        this.log.warn(`[protocol] QR login poll failed: ${err.message}`);
        this.emit("qrError", err);
      }
    });
    return qr;
  }

  cancelQrLogin() {
    if (this._qrPollAbort) {
      this._qrPollAbort.cancelled = true;
      clearTimeout(this._qrPollAbort.timer);
      this._qrPollAbort = null;
    }
  }

  async _pollQrState(controller, unusualSig) {
    let lastState = null;
    try {
      while (!controller.cancelled && !this._stopped) {
        await new Promise((resolve) => {
          controller.timer = setTimeout(resolve, this.qrPollIntervalMs);
          controller.timer.unref?.();
        });
        if (controller.cancelled || this._stopped) return;

        const res = await this.callService(createQueryQrCodeStateService(), { authenticating: true });
        if (controller.cancelled || this._stopped) return;

        if (res.state !== lastState) {
          lastState = res.state;
          this.emit("qrState", { state: res.state, stateName: res.stateName });
          if (res.state === QRCodeState.WAITING_FOR_CONFIRMATION) {
            this.log.log("[protocol] QR scanned, waiting for phone confirmation...");
          }
        }

        if (res.confirmed) {
          if (this.expectedUin && res.uin !== this.expectedUin) {
            this._qrCurrentPng = null;
            throw new Error(`Confirmed uin ${res.uin} does not match expectedUin ${this.expectedUin}`);
          }
          this.log.log(`[protocol] QR confirmed for uin=${res.uin}`);
          this.session.uin = res.uin;
          this.session.tgtgt = res.tgtgt;
          this.session.encryptedA1 = res.encryptedA1;
          this.session.noPicSig = res.noPicSig;

          if (!unusualSig) {
            const loginRes = await this.callService(createPcLoginService(), { authenticating: true });
            this.session.uid = loginRes.uid;
            this.session.updateCredentials({
              a1: loginRes.encryptedA1,
              a2: loginRes.a2,
              d2: loginRes.d2,
              d2Key: loginRes.d2Key,
            });
          } else {
            const unusualRes = await this.callService(createUnusualEasyLoginService(), { authenticating: true });
            if (unusualRes.status !== "success") {
              throw new Error(
                `UnusualEasyLogin failed (${unusualRes.error.errCode}): ${unusualRes.error.content}`
              );
            }
            this.session.updateCredentials(unusualRes.tickets);
          }

          this._persistSession();
          this._qrPollAbort = null;
          this._authenticating = false;
          await this._goOnline();
          return;
        }

        if (res.state === QRCodeState.CODE_EXPIRED) {
          this._qrCurrentPng = null;
          this.log.warn("[protocol] QR code expired");
          this.emit("qrExpired");
          return;
        }
        if (res.state === QRCodeState.CANCELLED) {
          this._qrCurrentPng = null;
          this.log.warn("[protocol] QR login cancelled by user");
          this.emit("qrCancelled");
          return;
        }
      }
    } finally {
      if (this._qrPollAbort === controller) {
        this._qrPollAbort = null;
        this._authenticating = false;
      }
    }
  }

  _startHeartbeat() {
    this._stopHeartbeat();
    this._aliveTicks = 0;
    const tick = async () => {
      if (!this._online || this._stopped) return;
      this._aliveTicks += 1;
      try {
        await this.callService(AliveService, { timeoutMs: 8000 });
        if (this._aliveTicks >= HEARTBEAT_EVERY_N_ALIVES) {
          await this.callService(HeartbeatService, { timeoutMs: 10000 });
          this._aliveTicks = 0;
        }
        this.emit("heartbeat", { ok: true, at: Date.now() });
      } catch (err) {
        if (err instanceof SsoServiceError) {
          this.log.error(`[protocol] Heartbeat rejected (retCode=${err.retCode}): ${err.extra}`);
          this._handleOffline(`Heartbeat rejected (retCode=${err.retCode})`, { tryRenew: true });
          return;
        }
        this.log.warn(`[protocol] Heartbeat failed: ${err.message}`);
        this.emit("heartbeat", { ok: false, at: Date.now(), error: err.message });
        if (!this.transport.connected) return;
        this.transport.disconnect(err);
        return;
      }
      if (this._online && !this._stopped) {
        this._heartbeatTimer = setTimeout(tick, this.aliveIntervalMs);
        this._heartbeatTimer.unref?.();
      }
    };
    this._heartbeatTimer = setTimeout(tick, this.aliveIntervalMs);
    this._heartbeatTimer.unref?.();
  }

  _stopHeartbeat() {
    clearTimeout(this._heartbeatTimer);
    this._heartbeatTimer = null;
  }

  _scheduleSessionRenewal() {
    this._stopSessionRenewal();
    if (!this.autoRenewSession || !this.sessionRenewIntervalMs) return;
    this._renewTimer = setTimeout(() => {
      if (!this._online || this._stopped) return;
      this.log.log("[protocol] Starting proactive session renewal...");
      this.renewSession({ proactive: true }).catch((err) => {
        this.log.warn(`[protocol] Proactive session renewal failed: ${err.message}`);
      });
    }, this.sessionRenewIntervalMs);
    this._renewTimer.unref?.();
  }

  _stopSessionRenewal() {
    clearTimeout(this._renewTimer);
    this._renewTimer = null;
  }

  _handlePush(sso) {
    if (sso.command === "trpc.qq_new_tech.status_svc.StatusService.KickNT") {
      let kick = { title: "", tip: "" };
      try {
        kick = decodeKickNT(sso.payload);
      } catch {}
      const reason = [kick.title, kick.tip].filter(Boolean).join(" ").trim() || "Kicked offline (KickNT)";
      this.log.error(`[protocol] KickNT received: ${reason}`);
      this.emit("kick", { ...kick, reason });
      this._handleOffline(reason, { tryRenew: false, kicked: true });
      return;
    }
    this.emit("push", sso);
  }

  _handleTransportDisconnect(err) {
    if (this._stopped || this._authenticating) return;
    const wasOnline = this._online;
    this._online = false;
    this._stopHeartbeat();
    if (!wasOnline) return;

    this.log.warn(`[protocol] Disconnected (${err.message}); scheduling reconnect in ${this._reconnectDelayMs}ms`);
    this.emit("disconnected", { reason: err.message });
    this._scheduleReconnect();
  }

  _scheduleReconnect() {
    clearTimeout(this._reconnectTimer);
    if (this._stopped) return;
    const delay = this._reconnectDelayMs;
    this._reconnectDelayMs = Math.min(this._reconnectDelayMs * 2, DEFAULT_RECONNECT_MAX_MS);
    this._reconnectTimer = setTimeout(async () => {
      if (this._stopped) return;
      try {
        await this.transport.connect();
        await this._goOnline();
      } catch (err) {
        this.log.warn(`[protocol] Reconnect online failed: ${err.message}`);
        if (this.autoRenewSession && this.session.hasRenewalCredentials()) {
          try {
            await this.renewSession();
            return;
          } catch (renewErr) {
            this.log.warn(`[protocol] Reconnect EasyLogin renewal failed: ${renewErr.message}`);
          }
        }
        this._scheduleReconnect();
      }
    }, delay);
    this._reconnectTimer.unref?.();
  }

  _handleOffline(reason, { tryRenew = false, kicked = false } = {}) {
    this._online = false;
    this._stopHeartbeat();
    this._stopSessionRenewal();
    clearTimeout(this._reconnectTimer);
    this._reconnectTimer = null;
    this.emit("offline", { reason, kicked });

    if (tryRenew && this.autoRenewSession && this.session.hasRenewalCredentials() && !this._stopped) {
      this.renewSession().catch((err) => {
        this.log.warn(`[protocol] Recovery session renewal failed: ${err.message}`);
        if (!this._stopped && !this._online && !this._qrPollAbort) {
          this._scheduleReconnect();
        }
      });
    }
  }

  async stop({ sendOffline = false } = {}) {
    this._stopped = true;
    this.cancelQrLogin();
    this._stopHeartbeat();
    this._stopSessionRenewal();
    clearTimeout(this._reconnectTimer);
    this._reconnectTimer = null;
    if (sendOffline && this.isOnline) {
      try {
        await this.callService(BotOfflineService, { timeoutMs: 3000 });
      } catch {}
    }
    this._online = false;
    this.transport.disconnect(new Error("Client stopped"));
  }
}

module.exports = {
  SsoServiceError,
  ProtocolClient,
};
