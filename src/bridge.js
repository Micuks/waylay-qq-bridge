"use strict";

const path = require("path");
const os = require("os");
const fs = require("fs");
const { createListener } = require("./listener");
const { resolveProfile } = require("./qq-profiles");

const CMD_TRACE_TAG = "___";

const SECURITY_KICK_PATTERN =
  /外挂|违规|冻结|封禁|限制|风险|存在异常|安全|身份已失效|非法|第三方|插件|作弊|环境异常/;

const DEFAULT_SILENT_OFFLINE_GRACE_MS = 60000;
const DEFAULT_SYNC_STALL_MS = 120000;
const DEFAULT_MSF_DISCONNECT_GRACE_MS = 60000;
const DEFAULT_LIVENESS_INTERVAL_MS = 30000;
const DEFAULT_LIVENESS_FAIL_THRESHOLD = 2;
const DEFAULT_MSF_TRANSIENT_LIMIT = 3;
const DEFAULT_MSF_TRANSIENT_WINDOW_MS = 60000;
const AUTH_INVALID_MSF_CODES = new Set([-10003, -10004]);
// NTQQ self presence statuses that indicate an active connected session
// (10=online, 30=away, 40=invisible, 50=busy, 60=chat-me, 70=do-not-disturb).
const CONNECTED_PRESENCE_STATUSES = new Set([10, 30, 40, 50, 60, 70]);

/**
 * Returns true when a kick notification indicates a security / risk-control /
 * anti-cheat kick rather than a routine conflict with another client login.
 * Auto-relogin must pause on security kicks to avoid kick->relogin loops.
 */
function isSecurityKick(data) {
  if (!data || typeof data !== "object") return false;
  if (Number(data.securityKickedType) > 0) return true;
  const text = `${data.tipsTitle || ""} ${data.tipsDesc || ""}`;
  return SECURITY_KICK_PATTERN.test(text);
}

/**
 * Core bridge: initializes NTQQ wrapper.node (standalone) or attaches to the
 * unmodified official Linux QQ client (official mode), manages login/session,
 * monitors liveness, registers listeners, and handles call/sendPB requests.
 */
class Bridge {
  constructor(config) {
    this.config = config;
    this.mode = config.mode === "official" ? "official" : "standalone";
    this.wrapper = null;
    this.session = null;
    this.startupSession = null;
    this.loginService = null;
    this.selfInfo = { uin: "", uid: "", nickName: "" };
    this._sessionIdentity = null;
    this._recoverableOffline = false;
    this._syncInProgress = false;
    this._sessionEpoch = 0;
    this._attachedSession = null;
    this.sessionReady = false;
    this.offlineReason = "";
    this._autoReloginPaused = false;
    this._reloginTimer = null;
    this._offlineGraceTimer = null;
    this._syncStallTimer = null;
    this._msfDisconnectTimer = null;
    this._livenessTimer = null;
    this._officialAttachTimer = null;
    this._officialBootstrapTimer = null;
    this._msfTransientErrorTimes = [];
    this._liveness = {
      msfStatus: null,
      lastCheckAt: 0,
      lastOkAt: 0,
      consecutiveFailures: 0,
      lastError: "",
    };
    this.qrcodePath = config.qrcodePath || "/tmp/qrcode.png";
    this.server = null; // set externally after construction
    this.onebotAdapter = null; // set externally after construction
    this.milkyAdapter = null; // set externally after construction

    this.appDir = config.qqResourceAppDir || "/opt/QQ/resources/app";
    this.packageJSON = JSON.parse(
      fs.readFileSync(path.join(this.appDir, "package.json"), "utf-8")
    );
  }

  /** True when the session is initialized, logged in, and not marked offline */
  isOnline() {
    return Boolean(this.session && this.sessionReady && this.selfInfo.uin);
  }

  /** Set the BridgeServer instance for pushing events */
  setServer(server) {
    this.server = server;
  }

  /** Set the OneBotAdapter instance for pushing events */
  setOneBotAdapter(adapter) {
    this.onebotAdapter = adapter;
  }

  /** Set the MilkyAdapter instance for pushing events */
  setMilkyAdapter(adapter) {
    this.milkyAdapter = adapter;
  }

  // --- Event handler ---

  _onEvent(event) {
    // Log all listener callbacks for debugging
    const dataStr = JSON.stringify(event.data);
    const isMediaEvent = /[Rr]ich[Mm]edia|[Uu]pload|[Tt]ransfer/.test(event.eventName);
    const maxLen = isMediaEvent ? 2000 : 200;
    const preview = dataStr && dataStr.length > maxLen ? dataStr.substring(0, maxLen) + "..." : dataStr;
    console.log(`[event] ${event.listenerName}/${event.eventName} ${preview}`);

    if (event.eventName === "onKickedOffLine") {
      this._handleKickedOffLine(event.data);
    } else if (event.eventName === "onSelfStatusChanged") {
      this._handleSelfStatusChanged(event.data);
    } else if (event.eventName === "onNtMsgSyncStart") {
      this._noteMsgSyncStart();
    } else if (event.eventName === "onNtMsgSyncEnd") {
      this._noteMsgSyncEnd();
    } else if (event.eventName === "onRecvMsg") {
      this._noteRecvMsg();
    }

    if (this.server) {
      this.server.pushEvent(event.listenerName, event.eventName, event.data);
    }
    if (this.onebotAdapter) {
      this.onebotAdapter.pushEvent(event.listenerName, event.eventName, event.data);
    }
    if (this.milkyAdapter) {
      this.milkyAdapter.pushEvent(event.listenerName, event.eventName, event.data);
    }
  }

  _clearTransientWatchdogs() {
    if (this._offlineGraceTimer) {
      clearTimeout(this._offlineGraceTimer);
      this._offlineGraceTimer = null;
    }
    if (this._syncStallTimer) {
      clearTimeout(this._syncStallTimer);
      this._syncStallTimer = null;
    }
    if (this._msfDisconnectTimer) {
      clearTimeout(this._msfDisconnectTimer);
      this._msfDisconnectTimer = null;
    }
  }

  _stopLivenessWatchdog() {
    if (this._livenessTimer) {
      clearInterval(this._livenessTimer);
      this._livenessTimer = null;
    }
  }

  _cancelOfficialTimers() {
    if (this._officialAttachTimer) {
      clearTimeout(this._officialAttachTimer);
      this._officialAttachTimer = null;
    }
    if (this._officialBootstrapTimer) {
      clearTimeout(this._officialBootstrapTimer);
      this._officialBootstrapTimer = null;
    }
  }

  _clearWatchdogs() {
    this._clearTransientWatchdogs();
    this._stopLivenessWatchdog();
    this._cancelOfficialTimers();
  }

  _cancelPendingRelogin() {
    if (this._reloginTimer) {
      clearTimeout(this._reloginTimer);
      this._reloginTimer = null;
    }
  }

  /**
   * Cleanly quiet a hard-invalidated standalone session so wrapper.node stops
   * hammering MSF with expired D2 tickets (-10003 w21 retry storms).
   * In official mode the official QQ app owns the native session lifecycle.
   */
  _teardownDeadSession() {
    this._attachedSession = null;
    if (this.mode === "official") return;
    const s = this.session;
    if (s) {
      try { if (typeof s.onLine === "function") s.onLine(false); } catch {}
      try {
        const msf = typeof s.getMSFService === "function" ? s.getMSFService() : null;
        if (msf && typeof msf.offline === "function") msf.offline();
      } catch {}
    }
    if (this.startupSession && typeof this.startupSession.stop === "function") {
      try { this.startupSession.stop(); } catch {}
    }
  }

  _scheduleRecoveryRelogin(reason) {
    if (this._autoReloginPaused) {
      console.warn(`[bridge] Skipping ${reason} — auto-relogin is paused after an earlier security kick.`);
      return false;
    }
    if (this.config.autoRelogin === false) {
      console.log(`[bridge] Auto-relogin disabled; open /qrcode to log in again.`);
      return false;
    }
    if (!this.loginService) {
      return false;
    }
    const now = Date.now();
    const sinceLast = now - (this._lastReloginAt || 0);
    const COOLDOWN_MS = 60000;
    if (sinceLast < COOLDOWN_MS) {
      console.warn(`[bridge] ${reason} throttled (${Math.round(sinceLast / 1000)}s since last relogin); backing off. Open /qrcode to log in manually.`);
      return false;
    }
    this._lastReloginAt = now;
    const reloginDelayMs = this.config.reloginDelayMs ?? 5000;
    console.log(`[bridge] Attempting ${reason} in ${Math.round(reloginDelayMs / 1000)}s...`);
    this._reloginTimer = setTimeout(() => {
      this._reloginTimer = null;
      if (this._autoReloginPaused) {
        console.warn("[bridge] Skipping pending auto-relogin because security pause is active.");
        return;
      }
      this._attemptLogin(reason);
    }, reloginDelayMs);
    if (typeof this._reloginTimer.unref === "function") this._reloginTimer.unref();
    return true;
  }

  _handleKickedOffLine(data) {
    const title = data?.tipsTitle || "下线通知";
    const desc  = data?.tipsDesc  || "";
    const kickedType = data?.kickedType;
    const securityKickedType = data?.securityKickedType;
    const sameDevice = data?.sameDevice;
    console.warn(
      `[bridge] Kicked offline · ${title}${desc ? " · " + desc : ""} ` +
      `(kickedType=${kickedType}, securityKickedType=${securityKickedType}, sameDevice=${sameDevice})`
    );
    this._clearWatchdogs();
    this._cancelPendingRelogin();
    this._teardownDeadSession();
    this._sessionEpoch++;
    this._syncInProgress = false;
    this._recoverableOffline = false;
    this._sessionIdentity = null;
    this._msfTransientErrorTimes = [];
    this.sessionReady = false;
    // Flip login state so /api/status and the dashboard reflect reality.
    this.selfInfo = { uin: "", uid: "", nickName: "" };
    // Drop the stale QR on disk so /qrcode stops returning the old PNG.
    try { fs.unlinkSync(this.qrcodePath); } catch (_) {}

    if (isSecurityKick(data)) {
      this._autoReloginPaused = true;
      this.offlineReason = "security_kick";
      console.warn(
        "[bridge] Security / risk-control kick detected; pausing auto-relogin to avoid a kick loop or account freeze. " +
        "Check your deployment environment / account status, then log in manually via /qrcode or restart."
      );
      return;
    }

    if (this._autoReloginPaused) {
      this.offlineReason = "security_kick";
      console.warn("[bridge] Auto-relogin remains paused after an earlier security kick; open /qrcode to log in manually.");
      return;
    }

    this.offlineReason = "kicked_offline";

    // Recover: without this, a kick leaves the bridge offline forever (no new
    // QR, no auto-login) until the process is restarted.
    if (this.config.autoRelogin === false) {
      console.log("[bridge] Auto-relogin disabled; open /qrcode to log in again.");
      return;
    }
    const now = Date.now();
    const sinceLast = now - (this._lastReloginAt || 0);
    const COOLDOWN_MS = 60000;
    if (sinceLast < COOLDOWN_MS) {
      // Repeated kicks in quick succession usually mean a genuine conflict with
      // another PC-slot login — don't hammer it into a tug-of-war.
      console.warn(`[bridge] Kicked again ${Math.round(sinceLast / 1000)}s after last relogin; backing off. Open /qrcode to log in manually.`);
      return;
    }
    this._lastReloginAt = now;
    const reloginDelayMs = this.config.reloginDelayMs ?? 5000;
    console.log(`[bridge] Attempting auto-relogin in ${Math.round(reloginDelayMs / 1000)}s...`);
    this._reloginTimer = setTimeout(() => {
      this._reloginTimer = null;
      if (this._autoReloginPaused) {
        console.warn("[bridge] Skipping pending auto-relogin because security pause is active.");
        return;
      }
      this._attemptLogin("Auto-relogin after kick");
    }, reloginDelayMs);
    if (typeof this._reloginTimer.unref === "function") this._reloginTimer.unref();
  }

  _handleSelfStatusChanged(data) {
    if (!data || typeof data !== "object") return;
    const identity = this.selfInfo.uin
      ? this.selfInfo
      : (this._recoverableOffline ? this._sessionIdentity : null);
    if (!identity || !identity.uin) return;
    if (data.uin && String(data.uin) !== String(identity.uin)) return;
    if (data.uid && identity.uid && data.uid !== identity.uid) return;

    const status = Number(data.status);
    if (status === 20) {
      // status=20 indicates NTQQ entered offline state. Allow a grace window so
      // brief network blips that self-recover do not falsely invalidate the session.
      if (!this.selfInfo.uin || this._offlineGraceTimer) return;
      const graceMs = this.config.silentOfflineGraceMs ?? DEFAULT_SILENT_OFFLINE_GRACE_MS;
      console.warn(`[bridge] NTQQ reported self status=20 (offline); waiting ${Math.round(graceMs / 1000)}s for recovery...`);
      this._offlineGraceTimer = setTimeout(() => {
        this._offlineGraceTimer = null;
        if (!this.selfInfo.uin) return;
        this._markSilentOffline(
          "self_offline",
          `NTQQ remained offline (status=20) for ${Math.round(graceMs / 1000)}s without recovery`,
          { recoverable: true }
        );
      }, graceMs);
      if (typeof this._offlineGraceTimer.unref === "function") this._offlineGraceTimer.unref();
    } else if (CONNECTED_PRESENCE_STATUSES.has(status)) {
      if (this._offlineGraceTimer) {
        console.log(`[bridge] NTQQ self status recovered to connected presence (status=${status}).`);
        clearTimeout(this._offlineGraceTimer);
        this._offlineGraceTimer = null;
      }
      if (this._recoverableOffline) {
        this._restoreRecoveredSession(`status=${status}`);
      }
    }
  }

  _handleMsfStatusChange(status) {
    const numStatus = typeof status === "object" && status !== null
      ? Number(status.status ?? status.msfStatus)
      : Number(status);
    console.log(`[bridge] MSF status change: ${JSON.stringify(status)}`);
    if (!Number.isFinite(numStatus)) return;
    this._liveness.msfStatus = numStatus;

    if (numStatus === 1) {
      if (this._msfDisconnectTimer) {
        clearTimeout(this._msfDisconnectTimer);
        this._msfDisconnectTimer = null;
        console.log("[bridge] MSF status recovered to connected (1).");
      }
      if (this._recoverableOffline && this.offlineReason === "msf_disconnected") {
        this._restoreRecoveredSession("MSF status=1");
      }
      return;
    }

    // Disconnected / non-connected MSF status while logged in: wait grace period before flagging offline.
    if (!this.selfInfo.uin || this._msfDisconnectTimer) return;
    const graceMs = this.config.msfDisconnectGraceMs ?? DEFAULT_MSF_DISCONNECT_GRACE_MS;
    console.warn(`[bridge] MSF status changed to ${numStatus}; waiting ${Math.round(graceMs / 1000)}s for recovery...`);
    this._msfDisconnectTimer = setTimeout(() => {
      this._msfDisconnectTimer = null;
      if (!this.selfInfo.uin) return;
      this._markSilentOffline(
        "msf_disconnected",
        `MSF remained disconnected (status=${numStatus}) for ${Math.round(graceMs / 1000)}s`,
        { recoverable: true }
      );
      if (this.mode === "standalone") {
        try { this.session?.getMSFService?.()?.online?.(); } catch {}
      }
    }, graceMs);
    if (typeof this._msfDisconnectTimer.unref === "function") this._msfDisconnectTimer.unref();
  }

  _handleMsfSsoError(code, desc) {
    const numCode = typeof code === "object" && code !== null
      ? Number(code.code ?? code.errCode ?? code.result)
      : Number(code);
    console.warn(`[bridge] MSF SSO error: code=${numCode}${desc ? ` desc=${desc}` : ""}`);
    const hasSession = Boolean(this.selfInfo.uin || this._recoverableOffline);
    if (!hasSession) return;

    if (AUTH_INVALID_MSF_CODES.has(numCode)) {
      this._msfTransientErrorTimes = [];
      this._markSilentOffline("msf_auth_invalid", `MSF SSO auth error (${numCode})`, { recoverable: false });
      this._scheduleRecoveryRelogin("Auto-relogin after MSF auth error");
      return;
    }

    // -10001 can occur transiently on ticket/cache refresh, but repeated -10001 errors
    // within a short window indicate an unrecoverable server-side session rejection.
    if (numCode === -10001) {
      const now = Date.now();
      const windowMs = this.config.msfTransientWindowMs ?? DEFAULT_MSF_TRANSIENT_WINDOW_MS;
      const limit = this.config.msfTransientLimit ?? DEFAULT_MSF_TRANSIENT_LIMIT;
      this._msfTransientErrorTimes = this._msfTransientErrorTimes.filter((t) => now - t <= windowMs);
      this._msfTransientErrorTimes.push(now);
      if (this._msfTransientErrorTimes.length >= limit) {
        this._msfTransientErrorTimes = [];
        this._markSilentOffline(
          "msf_auth_invalid",
          `Repeated MSF SSO -10001 errors (${limit} within ${Math.round(windowMs / 1000)}s)`,
          { recoverable: false }
        );
        this._scheduleRecoveryRelogin("Auto-relogin after repeated MSF -10001");
      }
    }
  }

  _startLivenessWatchdog() {
    this._stopLivenessWatchdog();
    const intervalMs = this.config.livenessCheckIntervalMs ?? DEFAULT_LIVENESS_INTERVAL_MS;
    if (!intervalMs || intervalMs <= 0) return;
    this._livenessTimer = setInterval(() => {
      try { this._runLivenessCheck(); } catch (e) {
        console.warn("[bridge] Liveness check threw:", e.message);
      }
    }, intervalMs);
    if (typeof this._livenessTimer.unref === "function") this._livenessTimer.unref();
  }

  /**
   * Local, zero-spam session liveness check (works in both official and standalone modes).
   * Verifies MSF connection status, kernel service availability, and MSF server time.
   */
  _runLivenessCheck() {
    const active = this.isOnline() || (this._recoverableOffline && this.offlineReason === "liveness_probe_failed");
    if (!this.session || !active) return true;

    const now = Date.now();
    this._liveness.lastCheckAt = now;
    let errReason = "";

    // In official mode, QQ tears down session sub-services when logged out or kicked.
    if (this.mode === "official" && typeof this.session.getMsgService === "function") {
      try {
        if (!this.session.getMsgService()) {
          errReason = "official QQ msgService unavailable";
        }
      } catch (e) {
        errReason = `official QQ msgService error: ${e.message}`;
      }
    }

    if (!errReason) {
      let msfService = null;
      try {
        msfService = typeof this.session.getMSFService === "function" ? this.session.getMSFService() : null;
      } catch (e) {
        errReason = `getMSFService failed: ${e.message}`;
      }

      if (!errReason) {
        let msfStatus = null;
        try {
          if (msfService && typeof msfService.getMsfStatus === "function") {
            msfStatus = Number(msfService.getMsfStatus());
          } else if (this.loginService && typeof this.loginService.getMsfStatus === "function") {
            msfStatus = Number(this.loginService.getMsfStatus());
          }
        } catch (e) {
          errReason = `getMsfStatus failed: ${e.message}`;
        }

        if (!errReason && msfStatus !== null && Number.isFinite(msfStatus)) {
          this._liveness.msfStatus = msfStatus;
          if (msfStatus !== 1) {
            errReason = `MSF not connected (status=${msfStatus})`;
          }
        }

        if (!errReason && msfService && typeof msfService.getServerTime === "function") {
          try {
            const t = msfService.getServerTime();
            if (t !== undefined && t !== null && String(t).trim() === "") {
              errReason = "MSF server time empty";
            }
          } catch (e) {
            errReason = `getServerTime failed: ${e.message}`;
          }
        }
      }
    }

    if (errReason) {
      this._liveness.consecutiveFailures++;
      this._liveness.lastError = errReason;
      const threshold = this.config.livenessFailThreshold ?? DEFAULT_LIVENESS_FAIL_THRESHOLD;
      console.warn(
        `[bridge] Liveness check failed (${this._liveness.consecutiveFailures}/${threshold}): ${errReason}`
      );
      if (this._liveness.consecutiveFailures >= threshold && this.isOnline()) {
        this._markSilentOffline(
          "liveness_probe_failed",
          `Liveness check failed ${this._liveness.consecutiveFailures}x: ${errReason}`,
          { recoverable: true }
        );
        if (this.mode === "standalone") {
          try { this.session?.getMSFService?.()?.online?.(); } catch {}
        }
      }
      return false;
    }

    this._liveness.consecutiveFailures = 0;
    this._liveness.lastOkAt = now;
    this._liveness.lastError = "";
    this._msfTransientErrorTimes = [];
    if (this._recoverableOffline && this.offlineReason === "liveness_probe_failed") {
      this._restoreRecoveredSession("liveness_probe");
    }
    return true;
  }

  _armSyncStallTimer() {
    if (this._syncStallTimer) {
      clearTimeout(this._syncStallTimer);
      this._syncStallTimer = null;
    }
    const stallMs = this.config.syncStallMs ?? DEFAULT_SYNC_STALL_MS;
    this._syncStallTimer = setTimeout(() => {
      this._syncStallTimer = null;
      if (!this.selfInfo.uin) return;
      this._markSilentOffline(
        "sync_stalled",
        `NTQQ message sync stalled for ${Math.round(stallMs / 1000)}s without onNtMsgSyncEnd`,
        { recoverable: true }
      );
    }, stallMs);
    if (typeof this._syncStallTimer.unref === "function") this._syncStallTimer.unref();
  }

  _noteMsgSyncStart() {
    if ((!this.sessionReady || !this.selfInfo.uin) && !this._recoverableOffline) return;
    this._syncInProgress = true;
    if (this.selfInfo.uin) {
      this._armSyncStallTimer();
    }
  }

  _noteMsgSyncEnd() {
    this._syncInProgress = false;
    this._msfTransientErrorTimes = [];
    this._clearTransientWatchdogs();
    if (this._recoverableOffline) {
      this._restoreRecoveredSession("onNtMsgSyncEnd");
    }
  }

  _noteRecvMsg() {
    this._msfTransientErrorTimes = [];
    if (this._offlineGraceTimer) {
      clearTimeout(this._offlineGraceTimer);
      this._offlineGraceTimer = null;
    }
    if (this._msfDisconnectTimer) {
      clearTimeout(this._msfDisconnectTimer);
      this._msfDisconnectTimer = null;
    }
    if (this._recoverableOffline) {
      this._restoreRecoveredSession("onRecvMsg");
    }
    // Partial message delivery extends the sync inactivity deadline,
    // but only onNtMsgSyncEnd or session teardown disarms the sync watchdog.
    if (this._syncInProgress && this.selfInfo.uin) {
      this._armSyncStallTimer();
    }
  }

  _markSilentOffline(reason, detail, { recoverable = false } = {}) {
    if (recoverable) {
      this._clearTransientWatchdogs();
      if (this.selfInfo.uin) {
        this._sessionIdentity = { ...this.selfInfo };
      }
      this._recoverableOffline = Boolean(this._sessionIdentity && this._sessionIdentity.uin);
    } else {
      this._clearWatchdogs();
      this._teardownDeadSession();
      this._sessionEpoch++;
      this._syncInProgress = false;
      this._recoverableOffline = false;
      this._sessionIdentity = null;
      this._cancelPendingRelogin();
    }
    this.sessionReady = false;
    this.offlineReason = reason;
    this.selfInfo = { uin: "", uid: "", nickName: "" };
    try { fs.unlinkSync(this.qrcodePath); } catch (_) {}
    console.warn(`[bridge] Silent offline detected (${reason}): ${detail}. Marked session offline.`);
  }

  _restoreRecoveredSession(trigger) {
    if (!this._recoverableOffline || !this._sessionIdentity || !this._sessionIdentity.uin) return;
    this.selfInfo = { ...this._sessionIdentity };
    this._recoverableOffline = false;
    this.sessionReady = true;
    this.offlineReason = "";
    this._liveness.consecutiveFailures = 0;
    this._liveness.lastError = "";
    console.log(`[bridge] Session recovered via ${trigger}; restored uin=${this.selfInfo.uin}.`);
  }

  _getDeviceName() {
    return (this.config && this.config.deviceName) || os.hostname();
  }

  // --- Initialization ---

  async init() {
    if (this.mode === "official") {
      return this._initOfficialMode();
    }
    return this._initStandaloneMode();
  }

  _registerLoginListener(onLoginSucceed) {
    this.loginService.addKernelLoginListener(
      createListener(
        "nodeIKernelLoginListener",
        {
          onQRCodeGetPicture: (data) => {
            let b64 = data?.pngBase64QrcodeData || "";
            if (b64) {
              const commaIdx = b64.indexOf(",");
              if (commaIdx !== -1 && b64.startsWith("data:")) {
                b64 = b64.substring(commaIdx + 1);
              }
              const buf = Buffer.from(b64, "base64");
              fs.writeFileSync(this.qrcodePath, buf);
              const host = this.config.host === "0.0.0.0" || this.config.host === "::" ? "0.0.0.0" : this.config.host;
              console.log(`[bridge] QR code saved (${buf.length} bytes). View at http://${host}:${this.config.port}/qrcode`);
            } else {
              console.log("[bridge] QR code event (no image data)");
            }
          },
          onQRCodeSessionFailed: (...args) => {
            if (this.selfInfo.uin || this.sessionReady) return;
            console.warn("[bridge] QR session failed, requesting new QR code...");
            setTimeout(() => {
              if (!this.selfInfo.uin && !this.sessionReady) {
                this.loginService.getQRCodePicture();
              }
            }, 1000);
          },
          onQRCodeLoginSucceed: (data) => {
            console.log(`[bridge] Login success: uin=${data.uin} uid=${data.uid}`);
            this._clearWatchdogs();
            this._cancelPendingRelogin();
            this._autoReloginPaused = false;
            this._recoverableOffline = false;
            this._syncInProgress = false;
            this._msfTransientErrorTimes = [];
            this.sessionReady = false;
            this.offlineReason = "";
            this.selfInfo.uin = data.uin;
            this.selfInfo.uid = data.uid;
            this._sessionIdentity = { ...this.selfInfo };
            onLoginSucceed(data);
          },
          onLoginFailed: (...args) => {
            console.error("[bridge] Login failed:", args);
          },
        },
        (e) => this._onEvent(e)
      )
    );
  }

  /**
   * Official client mode: the unmodified official Linux QQ app has already been
   * booted inside Xvfb by electron-entry.js and owns engine/session creation,
   * RDelivery, ticket refresh, and MSF background lifecycle. We simply attach
   * to the live C++ wrapper.node singletons without patching or hooking.
   */
  async _initOfficialMode() {
    console.log("[bridge] Initializing in official client mode...");
    this.wrapper = this.config.wrapper || require(path.join(this.appDir, "wrapper.node"));
    this.profile = resolveProfile(this.packageJSON.version, this.wrapper);
    console.log(
      `[bridge] profile: ${this.profile.label} (${this.profile.resolvedBy}) | mode: official | wrapper: ${this.profile.session.wrapperName || "nt_1"}`
    );

    const pollMs = this.config.officialPollIntervalMs ?? 250;
    const timeoutMs = this.config.officialReadyTimeoutMs ?? 30000;
    const deadline = Date.now() + timeoutMs;

    while (Date.now() < deadline) {
      try {
        const svc = this.wrapper.NodeIKernelLoginService?.get?.();
        if (svc) {
          // Verify official QQ has initialized the login service singleton.
          let ready = false;
          try {
            const guid = typeof svc.getMachineGuid === "function" ? svc.getMachineGuid() : "";
            if (guid) ready = true;
          } catch {}
          if (!ready) {
            try {
              const st = typeof svc.getMsfStatus === "function" ? svc.getMsfStatus() : null;
              if (typeof st === "number" && Number.isFinite(st)) ready = true;
            } catch {}
          }
          if (ready) {
            this.loginService = svc;
            break;
          }
        }
      } catch {}
      await new Promise((r) => setTimeout(r, pollMs));
    }

    if (!this.loginService) {
      this.loginService = this.wrapper.NodeIKernelLoginService?.get?.() || null;
    }
    if (!this.loginService) {
      throw new Error("Timed out waiting for official QQ NodeIKernelLoginService singleton");
    }

    console.log("[bridge] Attached to official QQ login service singleton");
    this._registerLoginListener(() => {
      const epoch = ++this._sessionEpoch;
      this._attachOfficialSession(epoch);
    });

    const bootstrapDelayMs = this.config.officialBootstrapDelayMs ?? 3000;
    this._officialBootstrapTimer = setTimeout(async () => {
      this._officialBootstrapTimer = null;
      if (this.selfInfo.uin || this.sessionReady) return;
      const attached = await this._tryAttachExistingOfficialSession();
      if (!attached && !this.selfInfo.uin) {
        this._attemptLogin("Official mode initial login");
      }
    }, bootstrapDelayMs);
    if (typeof this._officialBootstrapTimer.unref === "function") this._officialBootstrapTimer.unref();
  }

  _getOfficialSessionSingleton() {
    const SessionClass = this.wrapper?.NodeIQQNTWrapperSession;
    if (!SessionClass) return null;
    const wrapperName = (this.profile && this.profile.session && this.profile.session.wrapperName) || "nt_1";
    if (typeof SessionClass.getNTWrapperSession === "function") {
      try { return SessionClass.getNTWrapperSession(wrapperName); } catch { return null; }
    }
    return null;
  }

  _isOfficialSessionInitialized(sess) {
    if (!sess) return false;
    try {
      return Boolean(
        sess.getMsgService?.() &&
        sess.getBuddyService?.() &&
        sess.getGroupService?.() &&
        sess.getProfileService?.()
      );
    } catch {
      return false;
    }
  }

  /**
   * If official QQ already auto-logged in via its own saved state before our
   * login listener observed onQRCodeLoginSucceed, discover the active session
   * and attach cleanly.
   */
  async _tryAttachExistingOfficialSession() {
    const sess = this._getOfficialSessionSingleton();
    if (!this._isOfficialSessionInitialized(sess)) return false;

    let uin = this.config.quickLoginQQ || "";
    let uid = "";
    try {
      const r = await this.loginService.getLoginList();
      const list = firstPresent(r, this.profile.loginListFields) || [];
      const entry = uin
        ? list.find((e) => String(firstPresent(e, this.profile.uinFields) || "") === String(uin)) || list[0]
        : list[0];
      if (entry) {
        uin = uin || String(firstPresent(entry, this.profile.uinFields) || "");
        uid = String(entry.uid || entry.Uid || "");
      }
    } catch {}

    if (!uin) return false;
    if (!uid) {
      try {
        const uidMap = await sess.getProfileService()?.getUidByUin?.("FriendsServiceImpl", [uin]);
        uid = uidMap && typeof uidMap.get === "function" ? String(uidMap.get(uin) || "") : "";
      } catch {}
    }
    console.log(`[bridge] Discovered already-logged-in official QQ session for ${uin}`);
    const epoch = ++this._sessionEpoch;
    this.selfInfo.uin = uin;
    this.selfInfo.uid = uid;
    this._sessionIdentity = { ...this.selfInfo };
    this.session = sess;
    this._onSessionReady(epoch, { officialManaged: true });
    return true;
  }

  _attachOfficialSession(epoch) {
    this._cancelOfficialTimers();
    const pollMs = this.config.officialPollIntervalMs ?? 250;
    const timeoutMs = this.config.officialReadyTimeoutMs ?? 30000;
    const deadline = Date.now() + timeoutMs;

    const tryAttach = () => {
      this._officialAttachTimer = null;
      if (epoch !== this._sessionEpoch || !this.selfInfo.uin) return;
      const sess = this._getOfficialSessionSingleton();
      if (this._isOfficialSessionInitialized(sess)) {
        console.log("[bridge] Official QQ session services are ready; attaching listeners...");
        this.session = sess;
        this._onSessionReady(epoch, { officialManaged: true });
        return;
      }
      if (Date.now() >= deadline) {
        console.error("[bridge] Timed out waiting for official QQ session services to initialize");
        return;
      }
      this._officialAttachTimer = setTimeout(tryAttach, pollMs);
      if (typeof this._officialAttachTimer.unref === "function") this._officialAttachTimer.unref();
    };

    tryAttach();
  }

  /**
   * Initialize the bridge in standalone mode: load wrapper, init engine, login, create session.
   */
  async _initStandaloneMode() {
    console.log("[bridge] Loading wrapper.node...");
    this.wrapper = this.config.wrapper || require(path.join(this.appDir, "wrapper.node"));

    this.profile = resolveProfile(this.packageJSON.version, this.wrapper);
    console.log(
      `[bridge] profile: ${this.profile.label} (${this.profile.resolvedBy}) | mode: standalone | session: ${this.profile.session.mode}`
    );

    console.log("[bridge] Initializing engine...");
    const engine = this.wrapper.NodeIQQNTWrapperEngine.get();

    const globalDataDir = this._getGlobalDataDir();
    if (!fs.existsSync(globalDataDir)) {
      fs.mkdirSync(globalDataDir, { recursive: true });
    }

    const qqVer = this.packageJSON.version;
    const platform = os.platform() === "win32" ? "WIN" : "LNX";
    const qua = `V1_${platform}_NQ_${qqVer.replaceAll("-", "_")}_GW_B`;

    engine.initWithDeskTopConfig(
      {
        base_path_prefix: "",
        platform_type: os.platform() === "win32" ? 3 : os.platform() === "darwin" ? 4 : 5,
        app_type: 4,
        app_version: qqVer,
        os_version: os.release(),
        use_xlog: true,
        qua,
        global_path_config: { desktopGlobalPath: globalDataDir },
        thumb_config: { maxSide: 324, minSide: 48, longLimit: 6, density: 2 },
      },
      createListener(null)
    );
    try { if (typeof engine.readyToShow === "function") engine.readyToShow(); } catch {}

    const appid = this._getAppid(globalDataDir);
    console.log(`[bridge] QQ version: ${qqVer}, appid: ${appid}`);

    this.loginService = this.wrapper.NodeIKernelLoginService.get();
    this.loginService.initConfig({
      machineId: "",
      appid,
      platVer: os.release(),
      commonPath: globalDataDir,
      clientVer: qqVer,
      hostName: this._getDeviceName(),
      externalVersion: false,
    });

    this._registerLoginListener((data) => {
      this._initSession(data.uin, data.uid);
    });

    this.loginService.connect();
    console.log("[bridge] Login service connected, waiting for login...");

    setTimeout(() => this._attemptLogin("Initial login"), 1000);
  }

  /**
   * Trigger a login attempt: quick-login if we know a uin (configured or a
   * previous record), otherwise request a QR code. Shared by initial startup
   * and post-kick recovery.
   */
  async _attemptLogin(reason) {
    if (this._autoReloginPaused) {
      console.warn(`[bridge] ${reason} skipped — auto-relogin is paused after a security kick.`);
      return;
    }
    let uin = this.config.quickLoginQQ;
    if (!uin) {
      uin = await this._pickLastLoggedInUin();
    }
    if (uin) {
      console.log(`[bridge] ${reason} — quick-login as ${uin}`);
      this._quickLogin(uin);
    } else {
      console.log(`[bridge] ${reason} — requesting QR code`);
      this.loginService.getQRCodePicture();
    }
  }

  async _pickLastLoggedInUin() {
    try {
      const r = await this.loginService.getLoginList();
      if (r.result !== 0) {
        console.warn("[bridge] getLoginList failed:", r);
        return null;
      }
      // Field-name candidates come from the resolved profile.
      const list = firstPresent(r, this.profile.loginListFields) || [];
      if (!list.length) {
        console.log("[bridge] No previous login record; falling back to QR code");
        return null;
      }
      const first = list[0];
      const uin = String(firstPresent(first, this.profile.uinFields) || "");
      if (!uin) {
        console.warn("[bridge] Could not extract uin from login list entry:", JSON.stringify(first));
        return null;
      }
      console.log(`[bridge] Auto-login using previously logged-in account ${uin}`);
      return uin;
    } catch (e) {
      console.error("[bridge] getLoginList error:", e);
      return null;
    }
  }

  // --- Session initialization ---

  async _initSession(uin, uid) {
    const epoch = ++this._sessionEpoch;
    console.log("[bridge] Creating session...");
    const SessionClass = this.wrapper.NodeIQQNTWrapperSession;

    // Session-creation flow varies by QQ version; resolved into this.profile.
    if (this.profile.session.mode === "startup-session") {
      const StartupSession = this.wrapper.NodeIQQNTStartupSessionWrapper;
      this.startupSession = StartupSession.create();
      this.session = SessionClass.getNTWrapperSession(this.profile.session.wrapperName || "nt_1");
    } else if (typeof SessionClass.create === "function") {
      this.session = SessionClass.create();
    } else {
      throw new Error("Cannot create session - no known factory method");
    }
    if (!this.session) throw new Error("Session creation returned undefined");
    console.log("[bridge] Session created");

    const globalDataDir = this._getGlobalDataDir();
    const desktopPathConfig = os.platform() === "win32"
      ? path.join(process.env.USERPROFILE, "Documents", "Tencent Files")
      : path.join(process.env.HOME, ".config", "QQ");
    const downloadPath = os.platform() === "win32"
      ? path.join(process.env.USERPROFILE, "Downloads")
      : path.join(process.env.HOME, "Downloads");

    const appid = this._getAppid(globalDataDir);
    const qqVer = this.packageJSON.version;

    // Get GUID from login service and format as UUID (must match what was registered during login)
    let guid = "";
    try {
      const rawGuid = this.loginService.getMachineGuid();
      // Format as UUID: xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx
      guid = rawGuid.slice(0, 8) + "-" + rawGuid.slice(8, 12) + "-" + rawGuid.slice(12, 16) + "-" + rawGuid.slice(16, 20) + "-" + rawGuid.slice(20);
      console.log("[bridge] GUID:", guid);
    } catch (e) {
      guid = this._getOrCreateGuid(globalDataDir);
      console.log("[bridge] GUID from file fallback:", guid);
    }

    // Platform: 3=Windows, 4=Mac, 5=Linux
    const systemPlatform = os.platform() === "win32" ? 3 : os.platform() === "darwin" ? 4 : 5;

    const onEvent = (e) => this._onEvent(e);

    const sessionConfig = {
      selfUin: uin,
      selfUid: uid,
      desktopPathConfig: { account_path: desktopPathConfig },
      clientVer: qqVer,
      a2: "",
      d2: "",
      d2Key: "",
      machineId: "",
      platform: systemPlatform,
      platVer: os.release(),
      appid,
      rdeliveryConfig: {
        appKey: "",
        systemId: 0,
        appId: "",
        logicEnvironment: "",
        platform: systemPlatform,
        language: "",
        sdkVersion: "",
        userId: "",
        appVersion: "",
        osVersion: "",
        bundleId: "",
        serverUrl: "",
        fixedAfterHitKeys: [""],
      },
      defaultFileDownloadPath: downloadPath,
      deviceInfo: {
        guid,
        buildVer: qqVer,
        localId: 2052,
        devName: this._getDeviceName(),
        devType: os.type(),
        vendorName: "",
        osVer: os.release(),
        vendorOsName: os.type(),
        setMute: false,
        vendorType: 0,
      },
      deviceConfig: '{"appearance":{"isSplitViewMode":true},"msg":{}}',
    };

    const sessionListener = createListener("nodeIKernelSessionListener", {
      onOpentelemetryInit: (info) => {
        if (info && info.is_init) {
          console.log("[bridge] Session initialized");
          this._onSessionReady(epoch);
        }
      },
      onUserOnlineResult: (res) => {
        if (res && typeof res === "object" && res.result && Number(res.result) !== 0) {
          console.warn(`[bridge] onUserOnlineResult non-zero: ${JSON.stringify(res)}`);
        }
      },
    }, onEvent);

    const dependsAdapter = {
      onMSFStatusChange: (status) => {
        this._handleMsfStatusChange(status);
      },
      onMSFSsoError: (code, desc) => {
        this._handleMsfSsoError(code, desc);
      },
      getGroupCode() {},
    };
    const dispatcherAdapter = {
      dispatchRequest() {},
      dispatchCall() {},
      dispatchCallWithJson() {},
    };

    this.session.init(sessionConfig, dependsAdapter, dispatcherAdapter, sessionListener);

    // Start the session
    if (this.startupSession && typeof this.startupSession.start === "function") {
      this.startupSession.start();
    } else {
      try {
        this.session.startNT(0);
      } catch {
        this.session.startNT();
      }
    }
  }

  // --- Register all listeners after session is ready ---

  _onSessionReady(epoch, { officialManaged = false } = {}) {
    if (epoch !== undefined && epoch !== this._sessionEpoch) {
      console.warn(`[bridge] Ignoring stale _onSessionReady for invalidated/superseded session epoch ${epoch} (current=${this._sessionEpoch})`);
      return;
    }
    if (!this.selfInfo.uin) {
      console.warn("[bridge] Ignoring _onSessionReady because session is no longer logged in.");
      return;
    }
    this.sessionReady = true;
    this.offlineReason = "";
    this._liveness.consecutiveFailures = 0;
    this._liveness.lastError = "";
    const s = this.session;
    const onEvent = (e) => this._onEvent(e);

    if (!officialManaged) {
      // Signal online and foreground status in standalone mode
      try { s.onLine(true); } catch {}
      try { s.switchToFront(); } catch {}
      try { s.getMsgService()?.switchForeGround(); } catch {}
    }

    const msgSvc = typeof s.getMsgService === "function" ? s.getMsgService() : null;
    const alreadyAttached = Boolean(msgSvc && this._attachedSession === msgSvc);
    if (!alreadyAttached) {
      this._attachedSession = msgSvc || s;

      // Core listeners
      s.getMsgService().addKernelMsgListener(
        createListener("nodeIKernelMsgListener", {}, onEvent)
      );
      s.getBuddyService().addKernelBuddyListener(
        createListener("nodeIKernelBuddyListener", {}, onEvent)
      );
      s.getProfileService().addKernelProfileListener(
        createListener("nodeIKernelProfileListener", {}, onEvent)
      );
      s.getGroupService().addKernelGroupListener(
        createListener("nodeIKernelGroupListener", {}, onEvent)
      );

      // FlashTransfer listeners
      try {
        const ft = s.getFlashTransferService();
        ft.addFileSetDownloadListener(
          createListener("nodeIKernelFlashTransferDownloadListener", {}, onEvent)
        );
        ft.addFileSetUploadListener(
          createListener("nodeIKernelFlashTransferUploadListener", {}, onEvent)
        );
      } catch (e) {
        console.warn("[bridge] FlashTransfer listener registration failed:", e.message);
      }

      // BDH upload listener
      try {
        s.getBdhUploadService().addKernelBdhUploadListener(
          createListener("nodeIKernelBdhUploadListener", {}, onEvent)
        );
      } catch {}

      // Rich media listener
      try {
        s.getRichMediaService().addKernelRichMediaListener(
          createListener("nodeIKernelRichMediaListener", {}, onEvent)
        );
      } catch {}

      // === Extended listeners ===
      const extended = [
        ["getOnlineStatusService", "addKernelOnlineStatusListener", "nodeIKernelOnlineStatusListener"],
        ["getRobotService", "addKernelRobotListener", "nodeIKernelRobotListener"],
        ["getRecentContactService", "addKernelRecentContactListener", "nodeIKernelRecentContactListener"],
        ["getCollectionService", "addKernelCollectionListener", "nodeIKernelCollectionListener"],
        ["getSearchService", "addKernelSearchListener", "nodeIKernelSearchListener"],
        ["getSettingService", "addKernelSettingListener", "nodeIKernelSettingListener"],
        ["getFileAssistantService", "addKernelFileAssistantListener", "nodeIKernelFileAssistantListener"],
        ["getYellowFaceService", "addKernelYellowFaceListener", "nodeIKernelYellowFaceListener"],
        ["getBaseEmojiService", "addKernelBaseEmojiListener", "nodeIKernelBaseEmojiListener"],
        ["getNodeMiscService", "addKernelNodeMiscListener", "nodeIKernelNodeMiscListener"],
        ["getConfigMgrService", "addKernelConfigMgrListener", "nodeIKernelConfigMgrListener"],
        ["getTicketService", "addKernelTicketListener", "nodeIKernelTicketListener"],
      ];

      for (const [getService, addListener, listenerName] of extended) {
        try {
          const service = s[getService]();
          if (service && typeof service[addListener] === "function") {
            service[addListener](createListener(listenerName, {}, onEvent));
          }
        } catch {}
      }
    }

    // Start active liveness watchdog (works in both official and standalone modes)
    this._startLivenessWatchdog();
    try { this._runLivenessCheck(); } catch {}

    // Notify self info
    const notifyTimer = setTimeout(() => {
      if (epoch !== undefined && epoch !== this._sessionEpoch) return;
      if (!this.selfInfo.uin) return;
      try {
        if (this.selfInfo.uid) {
          const nickMap = s.getBuddyService().getBuddyNick([this.selfInfo.uid]);
          this.selfInfo.nickName = nickMap.get(this.selfInfo.uid) || "";
          if (this._sessionIdentity && this._sessionIdentity.uin === this.selfInfo.uin) {
            this._sessionIdentity.nickName = this.selfInfo.nickName;
          }
        }
        console.log(`[bridge] Self: ${this.selfInfo.nickName} (${this.selfInfo.uin})`);
      } catch (e) {
        console.warn("[bridge] Failed to get self nick:", e.message);
      }
      this.server?.broadcast({
        type: "on_session",
        data: { sub_type: "onSessionInitComplete", data: {} },
      });
      // Re-notify adapters so clients re-fetch friend/group lists
      if (this.onebotAdapter) this.onebotAdapter.notifyLogin();
      if (this.milkyAdapter) this.milkyAdapter.notifyLogin();
    }, 3000);
    if (typeof notifyTimer.unref === "function") notifyTimer.unref();
  }

  // --- Handle "call" requests ---

  async handleCall(func, args) {
    if (!Array.isArray(args)) args = [args];

    // Special case: getSelfInfo
    if (func === "getSelfInfo") {
      return this.selfInfo;
    }

    // Parse function path: "wrapperSession.getMsgService().sendMsg"
    // or direct: "loginService.quickLoginWithUin"
    try {
      let target;
      if (func.startsWith("wrapperSession.")) {
        target = this.session;
        const chain = func.replace("wrapperSession.", "");
        return await this._evalChain(target, chain, args);
      } else if (func.startsWith("loginService.")) {
        target = this.loginService;
        const method = func.replace("loginService.", "");
        return await this._callMethod(target, method, args);
      } else {
        // Fallback: try as global path
        return await this._evalChain(this.session, func, args);
      }
    } catch (e) {
      console.error(`[bridge] call error: ${func}`, e.message);
      throw e;
    }
  }

  /** Evaluate a method chain like "getMsgService().sendMsg" on a target object */
  async _evalChain(target, chain, args) {
    // Split on ")." to get intermediate calls
    // e.g. "getMsgService().sendMsg" → ["getMsgService()", "sendMsg"]
    const parts = chain.split(/\)\./);
    let obj = target;

    for (let i = 0; i < parts.length - 1; i++) {
      const methodName = parts[i].replace("(", "").replace(")", "");
      if (typeof obj[methodName] !== "function") {
        throw new Error(`Method not found: ${methodName}`);
      }
      obj = obj[methodName]();
    }

    const finalMethod = parts[parts.length - 1].replace("()", "");
    return await this._callMethod(obj, finalMethod, args);
  }

  async _callMethod(obj, method, args) {
    if (typeof obj[method] !== "function") {
      throw new Error(`Method not found: ${method}`);
    }
    const result = obj[method](...args);
    if (result && typeof result.then === "function") {
      return await result;
    }
    return result;
  }

  // --- Handle "send" (raw SSO packet) requests ---

  async handleSendPB(cmd, pbHex) {
    if (!this.session) throw new Error("Session not ready");
    const echo = require("crypto").randomUUID();
    const ssoCmd = `${cmd}${CMD_TRACE_TAG}${echo}${CMD_TRACE_TAG}${pbHex}`;
    this.session.getMsgService().sendSsoCmdReqByContend(ssoCmd, pbHex);
    return { pb: "", echo };
  }

  // --- Quick login ---

  _quickLogin(uin) {
    console.log(`[bridge] Attempting quick login for ${uin}...`);
    this.loginService.getLoginList().then((r) => {
      if (r.result !== 0) {
        console.warn("[bridge] getLoginList failed:", r);
      }
      setTimeout(() => {
        this.loginService.quickLoginWithUin(uin).then((res) => {
          if (res.result === "0" || res.result === 0) {
            console.log("[bridge] Quick login success");
          } else {
            console.warn("[bridge] Quick login failed:", JSON.stringify(res));
            console.log("[bridge] Falling back to QR code login...");
            this.loginService.getQRCodePicture();
          }
        }).catch((e) => {
          console.error("[bridge] Quick login error:", e);
          console.log("[bridge] Falling back to QR code login...");
          this.loginService.getQRCodePicture();
        });
      }, 1000);
    });
  }

  /**
   * Actively request a fresh login QR code. Used by the web console's
   * "refresh QR" button so it produces a new code instead of re-reading a
   * (possibly deleted) file on disk. Returns whether the request was issued.
   */
  requestQRCode() {
    if (!this.loginService) return false;
    try {
      this.loginService.getQRCodePicture();
      return true;
    } catch (e) {
      console.error("[bridge] requestQRCode failed:", e);
      return false;
    }
  }

  // --- Helpers ---

  _getGlobalDataDir() {
    // NapCat uses: dataPath + /nt_qq/global where dataPath = ~/.config/QQ
    if (os.platform() === "win32") {
      return path.join(process.env.USERPROFILE, "Documents", "Tencent Files", "nt_qq", "global");
    }
    return path.join(process.env.HOME, ".config", "QQ", "nt_qq", "global");
  }

  _getOrCreateGuid(globalDir) {
    const guidPath = path.join(globalDir, "guid");
    if (fs.existsSync(guidPath)) {
      return fs.readFileSync(guidPath, "utf-8");
    }
    const guid = genUUID();
    fs.writeFileSync(guidPath, guid);
    return guid;
  }

  _getAppid(globalDir) {
    const appidPath = path.join(globalDir, "appid.json");
    const qqVer = this.packageJSON.version;
    let appidJson = {};

    if (fs.existsSync(appidPath)) {
      try {
        appidJson = JSON.parse(fs.readFileSync(appidPath, "utf-8"));
        if (appidJson[qqVer]) return appidJson[qqVer];
      } catch {}
    }

    // Extract appid from major.node binary (the REAL protocol appid).
    // package.json.appid is the store/platform appid which differs from the
    // actual protocol appid embedded in the encrypted code.
    let appid = "";
    try {
      const majorPath = path.join(this.appDir, "major.node");
      const majorContent = fs.readFileSync(majorPath);
      const match = majorContent.toString("latin1").match(new RegExp(this.profile.appid.regex));
      if (match) appid = match[1];
    } catch {}

    // Fallback to package.json
    if (!appid) {
      const platformKey = os.platform();
      if (this.packageJSON.appid && this.packageJSON.appid[platformKey]) {
        appid = String(this.packageJSON.appid[platformKey]);
      }
    }

    if (appid) {
      appidJson[qqVer] = appid;
      fs.writeFileSync(appidPath, JSON.stringify(appidJson, null, 2));
    }

    return appid || this.packageJSON.appid?.linux || "";
  }
}

/** 返回 obj 上 keys 里第一个真值属性，语义等同 obj[a] || obj[b] || ...。 */
function firstPresent(obj, keys) {
  if (!obj) return undefined;
  for (const k of keys) {
    if (obj[k]) return obj[k];
  }
  return undefined;
}

function genUUID() {
  let d = Date.now();
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
    const r = ((d + Math.random() * 16) % 16) | 0;
    d = Math.floor(d / 16);
    return (c === "x" ? r : (r & 0x3) | 0x8).toString(16);
  });
}

module.exports = { Bridge, isSecurityKick };
