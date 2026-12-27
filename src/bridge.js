"use strict";

const path = require("path");
const os = require("os");
const fs = require("fs");
const { performance } = require("node:perf_hooks");
const { createListener, addNativeListener } = require("./listener");
const { SessionListeners } = require("./session-listeners");
const { resolveProfile } = require("./qq-profiles");
const { SendThrottle } = require("./send-throttle");

const CMD_TRACE_TAG = "___";

function nativeMethod(obj, name) {
  if (!obj || !/^[A-Za-z_]\w*$/.test(name) || name === "prototype" ||
      Object.hasOwn(Object.prototype, name) || typeof obj[name] !== "function") {
    throw new Error(`Method not found: ${name}`);
  }
  return obj[name];
}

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

function nativeInteger(value) {
  if (typeof value !== "number" && typeof value !== "bigint" &&
      !(typeof value === "string" && /^-?\d+$/.test(value.trim()))) return null;
  const number = Number(value);
  return Number.isSafeInteger(number) ? number : null;
}

function msfStatusNumber(value) {
  const item = Array.isArray(value) ? value[0] : value;
  const status = nativeInteger(item?.status ?? item?.msfStatus ?? item);
  return status !== null && status >= 0 ? status : null;
}

function hasServerTime(value) {
  if (typeof value === "bigint") return value > 0n;
  if (typeof value === "string") return /^0*[1-9]\d*$/.test(value.trim());
  return Number.isFinite(value) && value > 0;
}

function emptyIdentity() {
  return { uin: "", uid: "", nickName: "" };
}

function initialLiveness() {
  return { lastResult: null, msfStatus: null, lastCheckAt: 0, lastOkAt: 0, consecutiveFailures: 0, lastError: "" };
}

function runNativeTransition(name, action) {
  const failed = (error) => console.warn(`[bridge] ${name} failed:`, error?.message || error);
  try {
    const result = action();
    if (typeof result?.then === "function") Promise.resolve(result).catch(failed);
  } catch (error) { failed(error); }
}

function hasReceivedMessage(data) {
  const messages = Array.isArray(data) ? data : (data?.msgList ?? [data]);
  return Array.isArray(messages) && messages.some((msg) => {
    const id = msg?.msgId;
    if (typeof id === "string") return Boolean(id.trim() && id.trim() !== "0");
    return typeof id === "bigint" ? id !== 0n : Number.isFinite(id) && id !== 0;
  });
}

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
 * full Linux QQ desktop client (desktop mode), manages login/session,
 * monitors liveness, registers listeners, and handles call/sendPB requests.
 */
class Bridge {
  constructor(config) {
    this.config = config;
    this.mode = config.mode === "desktop" ? "desktop" : "standalone";
    this.wrapper = null;
    this.session = null;
    this.startupSession = null;
    this.loginService = null;
    this.selfInfo = emptyIdentity();
    this._sessionIdentity = null;
    this._offlineReasons = new Set();
    this._failedLivenessReaders = new Set();
    this._hadMsfService = false;
    this._hardInvalidatedEpoch = null;
    this._lastReloginAt = null;
    this._syncInProgress = false;
    this._sessionEpoch = 0;
    this._attachedSession = null;
    this._sessionListeners = null;
    this._addOnlyServices = new WeakMap();
    this._readyRetryTimer = null;
    this._sessionInitTimer = null;
    this._sessionAnnounced = false;
    this.sessionReady = false;
    this.offlineReason = "";
    this._autoReloginPaused = false;
    this._reloginTimer = null;
    this._offlineGraceTimer = null;
    this._syncStallTimer = null;
    this._msfDisconnectTimer = null;
    this._livenessTimer = null;
    this._livenessCheckEpoch = null;
    this._desktopLoginPollTimer = null;
    this._desktopAttachTimer = null;
    this._desktopBootstrapTimer = null;
    this._desktopDeadlineTimer = null;
    this._desktopBinding = null;
    this._desktopPartial = null;
    this._retiredDesktopBinding = null;
    this._desktopSelfProbe = null;
    this._desktopServiceGap = false;
    this._loginAttempt = null;
    this._loginRevision = 0;
    this._persistentLoginService = null;
    this._observedLoginServices = new WeakSet();
    this._loginTimer = null;
    this._msfTransientErrorTimes = [];
    this._liveness = initialLiveness();
    this.groupSendThrottle = new SendThrottle({
      minIntervalMs: config.sendGroupMinIntervalMs ?? 0,
      jitterMs: config.sendGroupJitterMs ?? 0,
    });
    this.qrcodePath = config.qrcodePath || "/tmp/qrcode.png";
    this.server = null; // set externally after construction
    this.onebotAdapter = null; // set externally after construction
    this.onebot12Adapter = null; // set externally after construction
    this.milkyAdapter = null; // set externally after construction

    this.appDir = config.qqResourceAppDir || "/opt/QQ/resources/app";
    this.packageJSON = JSON.parse(
      fs.readFileSync(path.join(this.appDir, "package.json"), "utf-8")
    );
  }

  /** Optional per-group outbound send pacing (no-op when disabled) */
  paceGroupSend(groupId, fn, canProceed = () => this.isOnline()) {
    return this.groupSendThrottle.run(groupId, fn, canProceed);
  }

  /** True when the session is initialized, logged in, and not marked offline */
  isOnline() {
    return Boolean(this.session && this.sessionReady && this.selfInfo.uin);
  }

  get eventUin() {
    return this.selfInfo.uin || this._sessionIdentity?.uin || "";
  }

  get _recoverableOffline() {
    return this._offlineReasons.size > 0;
  }

  /** Set the BridgeServer instance for pushing events */
  setServer(server) {
    this.server = server;
  }

  /** Set the OneBotAdapter instance for pushing events */
  setOneBotAdapter(adapter) {
    this.onebotAdapter = adapter;
  }

  /** Set the OneBot12Adapter instance for pushing events */
  setOneBot12Adapter(adapter) {
    this.onebot12Adapter = adapter;
  }

  /** Set the MilkyAdapter instance for pushing events */
  setMilkyAdapter(adapter) {
    this.milkyAdapter = adapter;
  }

  // --- Event handler ---

  _onEvent(event, epoch = this._sessionEpoch) {
    if (epoch !== this._sessionEpoch) {
      // QQ can deliver the detailed security kick after a routine kick or SSO
      // error invalidates this same session. It may still veto pending login.
      if (epoch === this._hardInvalidatedEpoch && this._sessionEpoch === epoch + 1 && !this.selfInfo.uin &&
          event.eventName === "onKickedOffLine" && isSecurityKick(event.data)) {
        this._handleKickedOffLine(event.data);
      }
      return;
    }
    let dataStr = "";
    if (event.listenerName !== "nodeIKernelLoginListener") {
      try {
        dataStr = JSON.stringify(event.data, (_, v) => typeof v === "bigint" ? String(v) : v);
      } catch { dataStr = "[native event]"; }
    }
    const isMediaEvent = /[Rr]ich[Mm]edia|[Uu]pload|[Tt]ransfer/.test(event.eventName);
    const maxLen = isMediaEvent ? 2000 : 200;
    const preview = dataStr && dataStr.length > maxLen ? dataStr.substring(0, maxLen) + "..." : dataStr;
    console.log(`[event] ${event.listenerName}/${event.eventName} ${preview}`);
    // A native serializer can reenter the bridge. Reapply the late-kick rule.
    if (epoch !== this._sessionEpoch) return this._onEvent(event, epoch);

    if (event.eventName === "onKickedOffLine") {
      this._handleKickedOffLine(event.data);
    } else if (event.eventName === "onMSFStatusChange") {
      this._handleMsfStatusChange(event.data, epoch);
    } else if (event.eventName === "onMSFSsoError") {
      const [code, desc] = Array.isArray(event.data) ? event.data : [event.data];
      this._handleMsfSsoError(code, desc, epoch);
    } else if (event.eventName === "onSelfStatusChanged") {
      this._handleSelfStatusChanged(event.data);
    } else if (event.eventName === "onNtMsgSyncStart") {
      this._noteMsgSyncStart();
    } else if (event.eventName === "onNtMsgSyncEnd") {
      this._noteMsgSyncEnd(event.data);
    } else if ((event.eventName === "onRecvMsg" || event.eventName === "onRecvActiveMsg") &&
        hasReceivedMessage(event.data)) {
      this._noteRecvMsg(event.eventName);
    }

    const terminalEvent = event.eventName === "onKickedOffLine" || event.eventName === "onMSFSsoError";
    for (const adapter of [this.server, this.onebotAdapter, this.onebot12Adapter, this.milkyAdapter]) {
      // A current kick can announce its own invalidation. A callback cannot
      // deliver traffic under an account that replaced it mid-dispatch.
      if (epoch !== this._sessionEpoch && !(terminalEvent && epoch === this._hardInvalidatedEpoch &&
          this._sessionEpoch === epoch + 1)) return;
      try { adapter?.pushEvent(event.listenerName, event.eventName, event.data); }
      catch (error) { console.warn("[bridge] Event delivery failed:", error.message); }
    }
  }

  _clearTransientWatchdogs() {
    this._clearSessionTimeout("_offlineGraceTimer");
    this._clearSessionTimeout("_syncStallTimer");
    this._clearSessionTimeout("_msfDisconnectTimer");
  }

  _clearSessionTimeout(field) {
    clearTimeout(this[field]);
    this[field] = null;
  }

  _setSessionTimeout(field, delay, callback) {
    this._clearSessionTimeout(field);
    const epoch = this._sessionEpoch;
    const timer = setTimeout(() => {
      if (epoch !== this._sessionEpoch || this[field] !== timer) return;
      this[field] = null;
      callback();
    }, delay);
    this[field] = timer;
    timer.unref?.();
  }

  _stopLivenessWatchdog() {
    if (this._livenessTimer) {
      clearInterval(this._livenessTimer);
      this._livenessTimer = null;
    }
  }

  _cancelDesktopTimers() {
    clearTimeout(this._desktopAttachTimer);
    clearTimeout(this._desktopBootstrapTimer);
    clearTimeout(this._desktopDeadlineTimer);
    this._desktopAttachTimer = null;
    this._desktopBootstrapTimer = null;
    this._desktopDeadlineTimer = null;
  }

  // Session boundary. Soft outages keep their other watchdogs and observations.
  _clearWatchdogs() {
    this._clearSessionTimeout("_desktopLoginPollTimer");
    this._clearSessionTimeout("_sessionInitTimer");
    this._clearTransientWatchdogs();
    this._clearSessionTimeout("_readyRetryTimer");
    this._stopLivenessWatchdog();
    this._cancelDesktopTimers();
    this._syncInProgress = false;
    this._offlineReasons.clear();
    this._failedLivenessReaders.clear();
    this._hadMsfService = false;
    this._msfTransientErrorTimes = [];
    this._liveness = initialLiveness();
  }

  _cancelPendingRelogin() {
    this._clearSessionTimeout("_reloginTimer");
  }

  _teardownDeadSession() {
    const session = this.session;
    const startup = this.startupSession;
    this.session = null;
    this.startupSession = null;
    if (this.mode === "desktop") this._releaseDesktopBinding();
    runNativeTransition("Session listener cleanup", () => this._detachSessionListeners());
    if (this.mode !== "standalone") return;
    if (session && this.session !== session) {
      // Some builds drop the MSF getter as soon as onLine(false) returns.
      let msf;
      runNativeTransition("Get retiring MSF service", () => { msf = session.getMSFService?.(); });
      if (this.session !== session) runNativeTransition("Session offline", () => session.onLine?.(false));
      runNativeTransition("MSF offline", () => {
        if (!msf || msf.isNull?.() === true || this.session === session) return;
        const active = this.session;
        if (active && (active.getMSFService?.() === msf || this.session !== active)) return;
        return msf.offline?.();
      });
    }
    if (startup && this.startupSession !== startup) {
      runNativeTransition("Startup session stop", () => startup.stop?.());
    }
  }

  _scheduleRecoveryRelogin(reason) {
    if (this._autoReloginPaused || this._reloginTimer || this.config.autoRelogin === false ||
        !this.loginService || this.selfInfo.uin) return;
    // Back off if a freshly logged-in account was kicked again in the same minute.
    if (this._lastReloginAt !== null && performance.now() - this._lastReloginAt < 60000) {
      console.warn("[bridge] Recovery login is cooling down. Open /qrcode to log in manually.");
      return;
    }
    this._setSessionTimeout("_reloginTimer", this.config.reloginDelayMs ?? 5000, async () => {
      if (this._autoReloginPaused || this.selfInfo.uin) return;
      if (this.mode === "desktop" && !this._ownsLoginService(this._loginAttempt, this._readyDesktopLoginService())) {
        this._cancelLoginWork();
        this._listenForDesktopLogin(() => this._scheduleRecoveryRelogin(reason));
        return;
      }
      this._lastReloginAt = performance.now();
      try { await this._attemptLogin(reason); }
      catch (error) { console.warn("[bridge] Recovery login failed:", error?.message || error); }
    });
  }

  _invalidateSession(reason, detail, { relogin = true } = {}) {
    const security = reason === "security_kick";
    const justInvalidated = this._hardInvalidatedEpoch !== null &&
      this._sessionEpoch === this._hardInvalidatedEpoch + 1;
    if (justInvalidated) {
      if (security && (!this._autoReloginPaused || this._loginAttempt || this._reloginTimer)) {
        this._autoReloginPaused = true;
        this.offlineReason = reason;
        this._cancelPendingRelogin();
        this._cancelLoginWork();
        this._discardQRCode();
        console.warn("[bridge] Security kick paused recovery login.");
      }
      return;
    }

    // Invalidate first: removing a listener, taking MSF offline or stopping the
    // startup session can synchronously call back into this exact listener.
    this._hardInvalidatedEpoch = this._sessionEpoch++;
    const epoch = this._sessionEpoch;
    if (security) this._autoReloginPaused = true;
    this.offlineReason = this._autoReloginPaused ? "security_kick" : reason;
    this.sessionReady = false;
    this.selfInfo = emptyIdentity();
    this._sessionIdentity = null;
    this._cancelPendingRelogin();
    this._cancelLoginWork();
    this._clearWatchdogs();
    this._discardQRCode();
    this._teardownDeadSession();
    console.warn(`[bridge] Session invalidated (${this.offlineReason}): ${detail}`);
    if (this._sessionEpoch !== epoch || this._autoReloginPaused) return;
    const schedule = () => {
      if (relogin && this._sessionEpoch === epoch) this._scheduleRecoveryRelogin(
        reason === "msf_auth_invalid" ? "Auto-relogin after MSF auth error" : "Auto-relogin after kick");
    };
    if (this.mode === "desktop" && (reason === "kicked_offline" || reason === "msf_auth_invalid")) {
      this._listenForDesktopLogin(schedule);
    } else schedule();
  }

  _handleKickedOffLine(data) {
    const security = isSecurityKick(data);
    this._invalidateSession(security ? "security_kick" : "kicked_offline",
      `${data?.tipsTitle || "下线通知"} ${data?.tipsDesc || ""}`);
  }

  _handleSelfStatusChanged(data) {
    if (!data || (!this.isOnline() && !this._recoverableOffline)) return;
    const identity = this._sessionIdentity || this.selfInfo;
    if (data.uin && String(data.uin) !== String(identity.uin)) return;
    if (data.uid && identity.uid && String(data.uid) !== String(identity.uid)) return;

    const status = nativeInteger(data.status);
    if (status === 20 && !this._offlineGraceTimer && !this._offlineReasons.has("self_offline")) {
      const grace = this.config.silentOfflineGraceMs ?? DEFAULT_SILENT_OFFLINE_GRACE_MS;
      this._setSessionTimeout("_offlineGraceTimer", grace, () => {
        this._markSilentOffline("self_offline", `self status stayed offline for ${grace}ms`);
      });
    } else if (CONNECTED_PRESENCE_STATUSES.has(status)) {
      this._clearSessionTimeout("_offlineGraceTimer");
      this._restoreRecoveredSession(`self status=${status}`, "self_offline");
    }
  }

  _handleMsfStatusChange(status, epoch = this._sessionEpoch) {
    if (epoch !== this._sessionEpoch || (!this.isOnline() && !this._recoverableOffline)) return;
    const value = msfStatusNumber(status);
    if (value === null || epoch !== this._sessionEpoch) return;
    this._liveness.msfStatus = value;
    if (value === 1) {
      this._clearSessionTimeout("_msfDisconnectTimer");
      this._restoreRecoveredSession("MSF connected", "msf_disconnected");
      return;
    }

    if (this._msfDisconnectTimer || this._offlineReasons.has("msf_disconnected")) return;
    const grace = this.config.msfDisconnectGraceMs ?? DEFAULT_MSF_DISCONNECT_GRACE_MS;
    this._setSessionTimeout("_msfDisconnectTimer", grace, () => {
      if (this._markSilentOffline("msf_disconnected", `MSF stayed disconnected for ${grace}ms`) &&
          !this._offlineReasons.has("liveness_probe_failed")) {
        this._requestMsfReconnect();
      }
    });
  }

  _requestMsfReconnect() {
    const session = this.session;
    if (this.mode !== "standalone" || !session) return;
    const epoch = this._sessionEpoch;
    runNativeTransition("MSF reconnect", () => {
      const msf = session.getMSFService?.();
      if (msf?.isNull?.() !== true && epoch === this._sessionEpoch && this.session === session && !this._autoReloginPaused) {
        return msf?.online?.();
      }
    });
  }

  _handleMsfSsoError(code, desc, epoch = this._sessionEpoch) {
    if (epoch !== this._sessionEpoch || (!this.selfInfo.uin && !this._recoverableOffline)) return;
    const value = nativeInteger(code?.code ?? code?.errCode ?? code?.result ?? code);
    if (AUTH_INVALID_MSF_CODES.has(value)) {
      this._invalidateSession("msf_auth_invalid", `MSF SSO ${value}${desc ? " " + desc : ""}`);
    } else if (value === -10001) {
      const now = performance.now();
      const windowMs = this.config.msfTransientWindowMs ?? DEFAULT_MSF_TRANSIENT_WINDOW_MS;
      const limit = this.config.msfTransientLimit ?? DEFAULT_MSF_TRANSIENT_LIMIT;
      this._msfTransientErrorTimes = this._msfTransientErrorTimes.filter((t) => now - t <= windowMs);
      this._msfTransientErrorTimes.push(now);
      if (this._msfTransientErrorTimes.length >= limit) {
        this._invalidateSession("msf_auth_invalid", `${limit} MSF SSO -10001 errors in ${windowMs}ms`);
      }
    }
  }

  _startLivenessWatchdog() {
    this._stopLivenessWatchdog();
    const interval = this.config.livenessCheckIntervalMs ?? DEFAULT_LIVENESS_INTERVAL_MS;
    if (interval <= 0) return;
    const epoch = this._sessionEpoch;
    const timer = setInterval(() => {
      if (epoch !== this._sessionEpoch || this._livenessTimer !== timer) return;
      try { this._runLivenessCheck(); }
      catch (e) { console.warn("[bridge] Liveness check failed:", e.message); }
    }, interval);
    this._livenessTimer = timer;
    timer.unref?.();
  }

  // Only local reads are sampled. Remember which reader failed so that an
  // unrelated, cached server time cannot clear an unresolved MSF status error.
  _sampleLiveness(session, epoch) {
    const current = () => this._sessionEpoch === epoch && this.session === session;
    const passed = new Set();
    let reader = "session services";
    let checked = false;
    let incomplete = false;
    let error = "";
    let msfStatus = null;
    try {
      if (this._attachedSession) {
        const ready = this.mode === "desktop" ? this._checkDesktopSession() : this._checkStandaloneServices();
        if (!ready) throw new Error("unavailable");
        passed.add(reader);
        checked = true;
      }
      if (!current()) return null;

      reader = "MSF service";
      const candidate = session.getMSFService?.();
      const msf = candidate?.isNull?.() === true ? null : candidate;
      if (!current()) return null;
      if (msf) {
        this._hadMsfService = true;
        passed.add(reader);
      } else if (this._hadMsfService) {
        throw new Error("previously available service disappeared");
      }

      reader = "MSF status";
      const statusService = typeof msf?.getMsfStatus === "function" ? msf : this.loginService;
      if (typeof statusService?.getMsfStatus === "function") {
        msfStatus = msfStatusNumber(statusService.getMsfStatus());
        if (!current()) return null;
        if (msfStatus === null) incomplete = true;
        else {
          if (msfStatus !== 1) throw new Error(`disconnected (status=${msfStatus})`);
          passed.add(reader);
          checked = true;
        }
      }

      reader = "MSF server time";
      if (typeof msf?.getServerTime === "function") {
        if (!hasServerTime(msf.getServerTime())) throw new Error("unavailable");
        passed.add(reader);
        checked = true;
      }
    } catch (e) {
      error = `${reader}: ${e?.message || e}`;
    }
    return current() ? { checked, incomplete, msfStatus, passed, reader, error } : null;
  }

  _runLivenessCheck() {
    const session = this.session;
    const epoch = this._sessionEpoch;
    if (!session || this._livenessCheckEpoch === epoch || (!this.isOnline() && !this._recoverableOffline)) return null;
    this._livenessCheckEpoch = epoch;
    let sample;
    try { sample = this._sampleLiveness(session, epoch); }
    finally { if (this._livenessCheckEpoch === epoch) this._livenessCheckEpoch = null; }
    if (!sample) return null;

    const { msfStatus, error } = sample;
    const live = this._liveness;
    live.lastCheckAt = Date.now();
    live.lastResult = "unknown";
    for (const reader of sample.passed) this._failedLivenessReaders.delete(reader);
    if (msfStatus !== null) live.msfStatus = msfStatus;
    if (msfStatus === 1) this._clearSessionTimeout("_msfDisconnectTimer");

    if (error) {
      this._failedLivenessReaders.add(sample.reader);
      live.consecutiveFailures++;
      live.lastResult = "failed";
      live.lastError = error;
      const threshold = this.config.livenessFailThreshold ?? DEFAULT_LIVENESS_FAIL_THRESHOLD;
      // Let an explicitly reported disconnect use its own grace and recovery.
      const msfHandled = msfStatus !== null && msfStatus !== 1 &&
        (this._msfDisconnectTimer || this._offlineReasons.has("msf_disconnected"));
      const newlyOffline = live.consecutiveFailures >= threshold && !msfHandled &&
        this._markSilentOffline("liveness_probe_failed", error);
      if (msfStatus === 1) this._restoreRecoveredSession("MSF connected", "msf_disconnected");
      if (newlyOffline && !this._offlineReasons.has("msf_disconnected")) this._requestMsfReconnect();
      return false;
    }

    live.consecutiveFailures = 0;
    if (!sample.checked || sample.incomplete || this._failedLivenessReaders.size) {
      if (msfStatus === 1) this._restoreRecoveredSession("MSF connected", "msf_disconnected");
      return null;
    }
    live.lastResult = "ok";
    live.lastOkAt = live.lastCheckAt;
    live.lastError = "";
    if (msfStatus === 1) {
      this._restoreRecoveredSession("local liveness check", "msf_disconnected", "liveness_probe_failed");
    } else {
      this._restoreRecoveredSession("local liveness check", "liveness_probe_failed");
    }
    return true;
  }

  _armSyncStallTimer() {
    const stall = this.config.syncStallMs ?? DEFAULT_SYNC_STALL_MS;
    this._setSessionTimeout("_syncStallTimer", stall, () => {
      this._markSilentOffline("sync_stalled", `message sync made no progress for ${stall}ms`);
    });
  }

  _noteMsgSyncStart() {
    if ((!this.isOnline() && !this._recoverableOffline) || this._syncInProgress) return;
    this._syncInProgress = true;
    this._armSyncStallTimer();
  }

  _noteMsgSyncEnd(data) {
    if (!this.isOnline() && !this._recoverableOffline) return;
    const result = data?.result ?? data?.errCode;
    if (result != null && nativeInteger(result) !== 0) return;
    this._syncInProgress = false;
    this._msfTransientErrorTimes = [];
    this._clearSessionTimeout("_syncStallTimer");
    this._clearSessionTimeout("_offlineGraceTimer");
    this._restoreRecoveredSession("onNtMsgSyncEnd", "self_offline", "sync_stalled");
  }

  _noteRecvMsg(name) {
    if (!this.isOnline() && !this._recoverableOffline) return;
    this._msfTransientErrorTimes = [];
    this._clearSessionTimeout("_offlineGraceTimer");
    if (this._syncInProgress) this._armSyncStallTimer();
    this._restoreRecoveredSession(name, "self_offline", "sync_stalled");
  }

  _markSilentOffline(reason, detail) {
    if ((!this.isOnline() && !this._recoverableOffline) || this._offlineReasons.has(reason)) return false;
    if (this.isOnline()) {
      this._sessionIdentity = { ...this.selfInfo };
      this.selfInfo = emptyIdentity();
      this.sessionReady = false;
      this._discardQRCode();
    }
    this._offlineReasons.add(reason);
    this.offlineReason = this._offlineReasons.values().next().value;
    console.warn(`[bridge] Silent offline (${reason}): ${detail}`);
    return true;
  }

  _restoreRecoveredSession(trigger, ...reasons) {
    if (!this._recoverableOffline) return;
    for (const reason of reasons) this._offlineReasons.delete(reason);
    this.offlineReason = this._offlineReasons.values().next().value || "";
    if (this._recoverableOffline) return;
    this.selfInfo = { ...this._sessionIdentity };
    this.sessionReady = true;
    console.log(`[bridge] Session recovered via ${trigger}.`);
    this._announceSessionReady();
  }

  _getDeviceName() {
    return (this.config && this.config.deviceName) || os.hostname();
  }

  // --- Initialization ---

  async init() {
    if (this.mode === "desktop") {
      return this._initDesktopMode();
    }
    return this._initStandaloneMode();
  }

  _discardQRCode() {
    if (this._loginAttempt) this._loginAttempt.qrImage = null;
    try { fs.unlinkSync(this.qrcodePath); } catch {}
  }

  _cancelLoginWork() {
    this._clearSessionTimeout("_desktopLoginPollTimer");
    const attempt = this._loginAttempt;
    ++this._loginRevision;
    this._loginAttempt = null; // Retire callbacks before calling back into native code.
    clearTimeout(this._loginTimer);
    this._loginTimer = null;
    this._cancelDesktopTimers();
    if (!attempt) return;
    if (this._persistentLoginService === attempt.service) this._closedLoginEpoch = attempt.epoch;
    attempt.finishQR?.(false);
    attempt.finishLookup?.("");
    this._discardQRCode();
    if (attempt.registered) this._removeLoginListener(attempt);
  }

  _removeLoginListener(attempt) {
    runNativeTransition("Login listener removal", () =>
      attempt.service.removeKernelLoginListener?.(attempt.listenerId ?? attempt.listener));
  }

  _canStartLogin() {
    return !this.sessionReady && !this._sessionIdentity?.uin && !this.selfInfo.uin && !this._recoverableOffline;
  }

  _qrService() {
    if (!this._canStartLogin()) return null;
    const service = this.mode === "desktop" ? this._readyDesktopLoginService() : this.loginService;
    return typeof service?.getQRCodePicture === "function" ? service : null;
  }

  _ownsLoginService(attempt, service) {
    return Boolean(attempt && service && (attempt.service === service ||
      (this.mode === "desktop" && this._stableDesktopLoginHandle === false)));
  }

  canRequestQRCode() {
    return Boolean(this._qrService());
  }

  hasCurrentQRCode() {
    return Boolean(this.getCurrentQRCode());
  }

  getCurrentQRCode() {
    const attempt = this._loginAttempt;
    return attempt?.qrImage && this._ownsLoginService(attempt, this._qrService()) ? attempt.qrImage : null;
  }

  _registerLoginListener(manual = false, phase = "waiting", service = this.mode === "desktop"
    ? this._readyDesktopLoginService() : this.loginService) {
    if (!service) throw new Error("Login service unavailable");
    const epoch = this._sessionEpoch;
    const revision = this._loginRevision;
    this._cancelLoginWork();
    if (this._sessionEpoch !== epoch || this._loginRevision !== revision + 1) {
      throw new Error("Login superseded during listener removal");
    }
    this.loginService = service;
    const attempt = { service, manual, phase, qrImage: null, epoch };
    this._loginAttempt = attempt;
    const current = () => this._loginAttempt === attempt;
    const allowQR = () => current() && this._ownsLoginService(attempt, this._qrService()) &&
      (!this._autoReloginPaused || manual) &&
      (attempt.phase === "qr" || (this.mode === "desktop" && attempt.phase === "waiting"));
    const acceptedIdentity = (data) => {
      if (!current() || attempt.phase === "accepting" ||
          (this._autoReloginPaused && !(manual && attempt.qrImage))) return null;
      if (this.mode === "desktop" && !this._ownsLoginService(attempt, this._readyDesktopLoginService())) return null;
      const identity = loginIdentity(data);
      if (!identity.uin || !identity.uid) return null;
      if (attempt.phase === "quick" && attempt.uin !== identity.uin &&
          (this.mode !== "desktop" || attempt.explicitQuick)) return null;
      if (identity.uin === this._sessionIdentity?.uin && identity.uid === this._sessionIdentity?.uid) return null;
      return identity;
    };

    attempt.listener = createListener("nodeIKernelLoginListener", {
      onQRCodeGetPicture: (data) => {
        if (!allowQR()) return;
        const b64 = data?.pngBase64QrcodeData;
        if (typeof b64 !== "string") return;
        const buf = Buffer.from(b64.replace(/^data:image\/png;base64,/i, ""), "base64");
        if (buf.length < 8 || buf.toString("hex", 0, 8) !== "89504e470d0a1a0a") return;
        publishQR(this.qrcodePath, buf);
        attempt.qrImage = buf;
        attempt.qrPendingUntil = 0;
        attempt.finishQR?.(true);
        clearTimeout(this._loginTimer);
        console.log("[bridge] Login QR code available at /qrcode");
      },
      onQRCodeSessionFailed: () => {
        if (!allowQR()) return;
        this._discardQRCode();
        attempt.qrPendingUntil = 0;
        attempt.finishQR?.(false);
        clearTimeout(this._loginTimer);
        if (this._autoReloginPaused) return;
        this._loginTimer = setTimeout(() => {
          if (allowQR()) this._requestLoginQR(attempt);
        }, 1000);
        this._loginTimer.unref?.();
      },
      onQRCodeLoginSucceed: (data) => {
        const identity = acceptedIdentity(data);
        if (identity) this._acceptLogin(attempt, identity);
      },
      onLogoutSucceed: () => {
        if (!current() || !this._sessionIdentity) return;
        // Desktop Linux QQ emits onLogoutSucceed right after onQRCodeLoginSucceed
        // while closing the login-window context before bringing up the main session.
        // Only treat it as a sign-out once a desktop session is actually attached.
        if (this.mode === "desktop" && !this.session) {
          console.log("[bridge] Ignoring pre-attach onLogoutSucceed during desktop QQ login handoff");
          return;
        }
        this._invalidateSession("logged_out", "QQ reported logout", { relogin: false });
        this._listenForDesktopLogin();
      },
      onLoginFailed: () => {
        if (!current()) return;
        console.warn("[bridge] QQ login failed");
        if (attempt.phase === "quick" && !attempt.explicitQuick) this._requestLoginQR(attempt);
      },
      onQRCodeSessionQuickLoginFailed: () => {
        if (current() && attempt.phase === "quick" && !attempt.explicitQuick) this._requestLoginQR(attempt);
      },
    }, (event) => {
      if (!current()) {
        if (event.eventName === "onKickedOffLine" && isSecurityKick(event.data)) {
          this._onEvent(event, attempt.epoch);
        }
        return;
      }
      if (event.eventName === "onQRCodeGetPicture" && !allowQR()) return;
      if (event.eventName === "onQRCodeLoginSucceed" && !acceptedIdentity(event.data)) return;
      this._onEvent(event);
    });
    try {
      if (typeof attempt.service.removeKernelLoginListener === "function") {
        attempt.listenerId = addNativeListener(service, "addKernelLoginListener", attempt.listener);
        attempt.registered = true;
        if (!current()) this._removeLoginListener(attempt);
      } else {
        // Older wrappers offer no remove. Keep one listener on that singleton
        // and route callbacks only while its current login window is open.
        this._persistentLoginService = service;
        if (!this._observedLoginServices.has(service)) {
          this._observedLoginServices.add(service);
          try {
            addNativeListener(service, "addKernelLoginListener", createListener("nodeIKernelLoginListener", {}, (event) => {
              if (this._loginAttempt?.service === service) this._loginAttempt.listener[event.eventName](event.data);
              else if (service === this._persistentLoginService && event.eventName === "onKickedOffLine" &&
                  isSecurityKick(event.data)) this._onEvent(event, this._closedLoginEpoch);
            }));
          } catch (error) {
            this._observedLoginServices.delete(service);
            throw error;
          }
        }
      }
    } catch (error) {
      if (current()) this._loginAttempt = null;
      if (this._persistentLoginService === attempt.service) this._persistentLoginService = null;
      throw error;
    }
    return attempt;
  }

  _acceptLogin(attempt, identity, candidate = null) {
    if (attempt !== this._loginAttempt) return false;
    if (this._autoReloginPaused && !(attempt.manual && attempt.qrImage && !candidate)) return false;
    const previous = this._sessionIdentity;
    if (previous && identity.uin === previous.uin && identity.uid === previous.uid) return false;
    const epoch = ++this._sessionEpoch;
    attempt.phase = "accepting";
    attempt.finishLookup?.("");
    this._clearWatchdogs();
    this._cancelPendingRelogin();
    clearTimeout(this._loginTimer);
    this._discardQRCode();
    attempt.finishQR?.(false);
    this._teardownDeadSession();
    this._desktopPartial = null;
    if (epoch !== this._sessionEpoch || this._loginAttempt !== attempt) return false;
    this._autoReloginPaused = false;
    this.selfInfo = { ...identity };
    this._sessionIdentity = { ...identity };
    this.sessionReady = false;
    this.offlineReason = "";
    // A saved login callback can still be delivered after account switches.
    // Bind subsequent events to the authenticated epoch before starting it.
    try { this._registerLoginListener(false, "authenticated", attempt.service); }
    catch (error) {
      if (this._sessionEpoch === epoch) this._invalidateSession("login_listener_failed", error.message, { relogin: false });
      return false;
    }
    if (epoch !== this._sessionEpoch) return false;
    if (this.mode === "desktop") {
      if (!candidate || !this._bindDesktopSession(epoch, candidate)) this._attachDesktopSession(epoch);
    } else {
      this._initSession(identity.uin, identity.uid, epoch).catch((error) => {
        if (epoch === this._sessionEpoch) this._invalidateSession("session_init_failed", error.message, { relogin: false });
      });
    }
    return true;
  }

  async _initDesktopMode() {
    this.wrapper = this.config.wrapper || require(path.join(this.appDir, "wrapper.node"));
    this.profile = resolveProfile(this.packageJSON.version, this.wrapper);
    const pollMs = Math.max(1, this.config.desktopPollIntervalMs ?? 250);
    const deadline = Date.now() + (this.config.desktopReadyTimeoutMs ?? 30000);
    let attempt;
    // Register only on a usable login service belonging to QQ. Its presence
    // alone can precede its initialization in the desktop launcher.
    do {
      try {
        const service = this._readyDesktopLoginService();
        if (service) {
          attempt = this._registerLoginListener(false, "waiting", service);
          break;
        }
      } catch {}
      this.loginService = null;
      if (Date.now() >= deadline) break;
      await new Promise((resolve) => setTimeout(resolve, Math.min(pollMs, deadline - Date.now())));
    } while (true);
    if (!attempt) throw new Error("Timed out waiting for desktop QQ login service to initialize");
    console.log("[bridge] Observing desktop QQ login service");
    if (attempt === this._loginAttempt && attempt.phase === "waiting") {
      this._desktopBootstrapTimer = setTimeout(() => this._bootstrapDesktop(attempt),
        this.config.desktopBootstrapDelayMs ?? 3000);
      this._desktopBootstrapTimer.unref?.();
    }
  }

  _readyDesktopLoginService() {
    try {
      const singleton = this.wrapper?.NodeIKernelLoginService;
      let service = singleton?.get?.();
      if (typeof service?.addKernelLoginListener !== "function" || service.isNull?.() === true) return null;
      if (this._persistentLoginService && this._stableDesktopLoginHandle === false &&
          this._persistentLoginService.isNull?.() !== true) {
        // The same add-only native service can be wrapped in a new JS object
        // on every get(). Reuse the facade on which our relay was installed.
        service = this._persistentLoginService;
      } else if (this.loginService !== service) {
        this._stableDesktopLoginHandle = singleton.get() === service;
      }
      let guid;
      try { guid = service.getMachineGuid?.(); } catch {}
      if (typeof guid === "string" && guid.trim()) return service;
      return service.getMsfStatus?.() === 1 ? service : null;
    } catch { return null; }
  }

  _listenForDesktopLogin(onReady) {
    if (this.mode !== "desktop" || this._autoReloginPaused) return;
    const epoch = this._sessionEpoch;
    const pollMs = Math.max(1, this.config.desktopPollIntervalMs ?? 250);
    let attempt = this._loginAttempt;
    if (!attempt) {
      const service = this._readyDesktopLoginService();
      if (service) {
        try { attempt = this._registerLoginListener(false, "passive", service); }
        catch (error) { console.warn("[bridge] Unable to observe desktop QQ login:", error.message); }
      }
      if (this._sessionEpoch !== epoch || this._autoReloginPaused) return;
      if (!attempt && !this._loginAttempt) {
        this.loginService = null;
        // QQ can replace its login singleton during logout or recovery.
        // Subscribe when it returns, even with automatic login disabled.
        if (!this._desktopLoginPollTimer) this._setSessionTimeout("_desktopLoginPollTimer", pollMs,
          () => this._listenForDesktopLogin(onReady));
        return;
      }
    }
    const observing = () => attempt === this._loginAttempt && attempt?.phase === "passive";
    if (!observing()) return;
    onReady?.(attempt);
    const checkInterval = Math.max(pollMs, 1000);
    const check = () => {
      if (!observing()) return;
      if (this._ownsLoginService(attempt, this._readyDesktopLoginService())) {
        this._setSessionTimeout("_desktopLoginPollTimer", checkInterval, check);
      } else {
        this._cancelPendingRelogin();
        this._cancelLoginWork();
        this._listenForDesktopLogin(onReady);
      }
    };
    if (observing()) this._setSessionTimeout("_desktopLoginPollTimer", checkInterval, check);
  }

  _getDesktopSessionSingleton() {
    const Class = this.wrapper?.NodeIQQNTWrapperSession;
    try {
      if (typeof Class?.getNTWrapperSession === "function") {
        return Class.getNTWrapperSession(this.profile?.session.wrapperName || "nt_1");
      }
      return Class?.get?.() || null;
    } catch { return null; }
  }

  _desktopCandidate() {
    const session = this._getDesktopSessionSingleton();
    try {
      const msg = session?.getMsgService?.();
      const profile = session?.getProfileService?.();
      const core = [msg, profile, session?.getBuddyService?.(), session?.getGroupService?.()];
      if (core.some((service) => !service || service.isNull?.() === true)) return null;
      return {
        session, profile, msg,
        stableMsg: msg === session.getMsgService(),
        stableSession: session === this._getDesktopSessionSingleton(),
      };
    } catch { return null; }
  }

  _sameDesktopCandidate(a, b) {
    // Native versions can return new JS wrappers for an unchanged service.
    return Boolean(a && b && (!a.stableSession || a.session === b.session) &&
      (!a.stableMsg || a.msg === b.msg));
  }

  _releaseDesktopBinding() {
    const active = this._desktopBinding;
    if (active) {
      this._retiredDesktopBinding = {
        session: active.stableSession ? new WeakRef(active.session) : null,
        msg: active.stableMsg ? new WeakRef(active.msg) : null,
        uin: active.uin, uid: active.uid,
      };
    }
    this._desktopBinding = null;
    this._desktopPartial = null;
    this._desktopSelfProbe = null;
  }

  async _readDesktopSelf(profile, current) {
    const raw = await profile.getSelfStatus?.();
    if (!current()) return null;
    const data = raw?.statusInfo || raw?.selfStatusInfo || raw?.selfStatus || raw;
    const identity = loginIdentity(data);
    const presence = typeof data === "object" ? data?.status : data;
    const status = nativeInteger(presence);
    const connected = status === null ? null : CONNECTED_PRESENCE_STATUSES.has(status);
    if (raw?.result != null && String(raw.result) !== "0") return { connected: null, uin: "", uid: "" };
    if (connected && identity.uid && !identity.uin) {
      const map = await profile.getUinByUid?.("FriendsServiceImpl", [identity.uid]);
      identity.uin = loginIdentity({ uin: (map?.uinInfo || map)?.get?.(identity.uid) }).uin;
    } else if (connected && identity.uin && !identity.uid) {
      const map = await profile.getUidByUin?.("FriendsServiceImpl", [identity.uin]);
      identity.uid = loginIdentity({ uid: (map?.uidInfo || map)?.get?.(identity.uin) }).uid;
    }
    return { ...identity, status, connected };
  }

  _bindDesktopSession(epoch, candidate) {
    if (epoch !== this._sessionEpoch || !candidate) return false;
    if (this._desktopPartial && !this._sameDesktopCandidate(this._desktopPartial, candidate)) {
      this._detachSessionListeners();
    }
    const previous = this._desktopBinding;
    this._desktopPartial = candidate;
    this.session = candidate.session;
    this._desktopBinding = { ...candidate, uin: this._sessionIdentity.uin, uid: this._sessionIdentity.uid };
    this._desktopServiceGap = false;
    if (this._onSessionReady(epoch, { desktopManaged: true })) {
      this._desktopPartial = null;
      return true;
    }
    if (epoch === this._sessionEpoch) this._desktopBinding = previous;
    return false;
  }

  _bootstrapDesktop(attempt, passive = false) {
    if (attempt !== this._loginAttempt || attempt.phase !== (passive ? "passive" : "waiting") ||
        this._autoReloginPaused) return;
    if (passive || this._desktopCandidate()) {
      // A populated singleton may still belong to an earlier account. Wait
      // for its authenticated self, or for QQ's regular login notification.
      this._attachDesktopSession(this._sessionEpoch, attempt, passive);
    } else {
      this._attemptLogin("Desktop mode initial login");
    }
  }

  _attachDesktopSession(epoch, discovery = null, passive = false) {
    this._cancelDesktopTimers();
    const attempt = this._loginAttempt;
    let expired = false;
    const current = () => !expired && this._sessionEpoch === epoch && this._loginAttempt === attempt &&
      (!discovery || (!this._autoReloginPaused && attempt.phase === (passive ? "passive" : "waiting")));
    const pollMs = Math.max(1, this.config.desktopPollIntervalMs ?? 250);
    const retry = () => {
      if (!current()) return;
      this._desktopAttachTimer = setTimeout(poll, pollMs);
      this._desktopAttachTimer.unref?.();
    };
    const poll = async () => {
      if (!current()) return;
      const candidate = this._desktopCandidate();
      if (!candidate) {
        this._desktopServiceGap = true;
        retry();
        return;
      }
      let self;
      try { self = await this._readDesktopSelf(candidate.profile, current); } catch {}
      if (!current()) return;
      const latest = this._desktopCandidate();
      if (!this._sameDesktopCandidate(candidate, latest)) return retry();
      if (discovery) {
        const expected = attempt.expectedSelf;
        if (self?.connected && self.uin && self.uid &&
            (!expected || (self.uin === expected.uin && self.uid === expected.uid))) {
          this._acceptLogin(attempt, loginIdentity(self), latest);
          return;
        }
      } else {
        const expected = this._sessionIdentity;
        if (!expected) return;
        const disagrees = self?.connected === false || (self?.uin && self.uin !== expected.uin) ||
          (self?.uid && self.uid !== expected.uid);
        const verified = self?.connected && (self.uin === expected.uin || self.uid === expected.uid);
        const old = this._retiredDesktopBinding;
        const reused = old && !this._desktopServiceGap && (!old.session || old.session.deref() === latest.session) &&
          (!old.msg || old.msg.deref() === latest.msg);
        const sameAccount = old?.uin === expected.uin && old.uid === expected.uid;
        // An observed login may precede the old account's services disappearing.
        if (!disagrees && (verified || !reused || sameAccount) && this._bindDesktopSession(epoch, latest)) {
          this._cancelDesktopTimers();
          return;
        }
      }
      retry();
    };
    this._desktopDeadlineTimer = setTimeout(() => {
      if (!current()) return;
      expired = true;
      if (discovery) {
        this._cancelDesktopTimers();
        if (passive) return; // Continue listening for a new native login.
        // With active services and no identity proof, offer a user-confirmed
        // login instead of selecting a user from the local account history.
        attempt.phase = "qr";
        this.offlineReason = "desktop_identity_unavailable";
        this._requestLoginQR(attempt);
      } else {
        const expected = this._sessionIdentity;
        this._invalidateSession("desktop_attach_timeout", "Desktop QQ services did not become ready", { relogin: false });
        this._observeDesktopSession(expected);
      }
    }, this.config.desktopReadyTimeoutMs ?? 30000);
    this._desktopDeadlineTimer.unref?.();
    poll();
  }

  _checkDesktopSession() {
    const current = this._desktopCandidate();
    if (!current) {
      this._desktopServiceGap = true;
      return false;
    }
    if (this._desktopServiceGap || !this._sameDesktopCandidate(this._desktopBinding, current) ||
        !this._sessionListenersMatch(current.session)) {
      this._rediscoverDesktopSession();
      return false;
    }
    // QQ may switch accounts on the very same native objects. Only accept
    // a self-status result that still belongs to this session and probe.
    const epoch = this._sessionEpoch;
    const active = this._desktopSelfProbe;
    if (typeof current.profile.getSelfStatus === "function" && (!active || active.deadline <= Date.now())) {
      const probe = { deadline: Date.now() + (this.config.desktopReadyTimeoutMs ?? 30000) };
      this._desktopSelfProbe = probe;
      const valid = () => this._desktopSelfProbe === probe && this._sessionEpoch === epoch;
      this._readDesktopSelf(current.profile, valid).then((self) => {
        const expected = this._sessionIdentity;
        if (!valid() || !self || !expected || !this._sameDesktopCandidate(current, this._desktopCandidate())) return;
        const differs = (self.uin && self.uin !== expected.uin) || (self.uid && self.uid !== expected.uid);
        if (differs && self.connected) this._rediscoverDesktopSession();
        else if (!differs && (self.uin === expected.uin || self.uid === expected.uid) &&
            (self.status === 20 || self.connected)) this._handleSelfStatusChanged(self);
      }).catch(() => {}).finally(() => {
        if (valid()) this._desktopSelfProbe = null;
      });
    }
    return true;
  }

  _rediscoverDesktopSession() {
    this._invalidateSession("desktop_session_changed", "Desktop QQ changed its session or account", { relogin: false });
    this._observeDesktopSession();
  }

  _observeDesktopSession(expectedSelf) {
    this._listenForDesktopLogin((attempt) => {
      attempt.expectedSelf = expectedSelf;
      this._bootstrapDesktop(attempt, true);
    });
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

    const attempt = this._registerLoginListener();
    this.loginService.connect();
    console.log("[bridge] Login service connected, waiting for login...");
    if (attempt === this._loginAttempt && attempt.phase === "waiting") {
      this._loginTimer = setTimeout(() => {
        if (attempt === this._loginAttempt) this._attemptLogin("Initial login");
      }, 1000);
      this._loginTimer.unref?.();
    }
  }

  async _attemptLogin(reason) {
    if (this._autoReloginPaused || !this._canStartLogin()) return false;
    let attempt;
    try { attempt = this._loginAttempt || this._registerLoginListener(); }
    catch (error) {
      console.warn("[bridge] Unable to observe login:", error.message);
      return false;
    }
    if ((attempt.phase !== "waiting" && attempt.phase !== "passive") || attempt.manual) return false;
    attempt.phase = "lookup";
    // An unresponsive history lookup must not prevent the configured login or
    // the initial QR. A newer attempt can wake this one up to release it.
    const timeout = new Promise((resolve) => {
      attempt.finishLookup = resolve;
      this._loginTimer = setTimeout(() => resolve(""), 5000);
      this._loginTimer.unref?.();
    });
    const previousUin = await Promise.race([this._pickLastLoggedInUin(), timeout]);
    attempt.finishLookup = null;
    if (this._loginAttempt !== attempt || attempt.phase !== "lookup" ||
        this._autoReloginPaused || !this._canStartLogin()) return false;
    clearTimeout(this._loginTimer);
    const configured = String(this.config.quickLoginQQ ?? "").trim();
    const uin = configured ? loginIdentity({ uin: configured }).uin : previousUin;
    if (uin) {
      attempt.phase = "quick";
      attempt.uin = uin;
      console.log(`[bridge] ${reason}: quick login for ${uin}`);
      // Allow QQ to load its local login records before quick login.
      this._loginTimer = setTimeout(() => this._quickLogin(uin, attempt), 1000);
      this._loginTimer.unref?.();
      return true;
    }
    if (attempt.qrImage) {
      attempt.phase = "qr";
      return true;
    }
    return this._requestLoginQR(attempt);
  }

  async _pickLastLoggedInUin() {
    try {
      const result = await this.loginService.getLoginList();
      if (String(result?.result) !== "0") return "";
      const entries = firstPresent(result, this.profile.loginListFields);
      if (!Array.isArray(entries)) return "";
      for (const entry of entries) {
        if (entry?.isQuickLogin === false) continue;
        const uin = loginIdentity({ uin: firstPresent(entry, this.profile.uinFields) }).uin;
        if (uin) return uin;
      }
    } catch (error) {
      console.warn("[bridge] Cannot read login history:", error.message);
    }
    return "";
  }

  // --- Session initialization ---

  async _initSession(uin, uid, epoch = this._sessionEpoch) {
    if (epoch !== this._sessionEpoch) return;
    // A missing native readiness callback or a permanently absent core service
    // must eventually release the staged identity so manual login can proceed.
    this._setSessionTimeout("_sessionInitTimer", this.config.sessionReadyTimeoutMs ?? 120000, () => {
      this._invalidateSession("session_init_failed", "Timed out waiting for QQ session initialization", { relogin: false });
    });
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

    const onEvent = (event) => this._onEvent(event, epoch);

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
        if (epoch === this._sessionEpoch && info?.is_init) {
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
        this._handleMsfStatusChange(status, epoch);
      },
      onMSFSsoError: (code, desc) => {
        this._handleMsfSsoError(code, desc, epoch);
      },
      getGroupCode() {},
    };
    const dispatcherAdapter = {
      dispatchRequest() {},
      dispatchCall() {},
      dispatchCallWithJson() {},
    };

    const session = this.session;
    const initialized = session.init(sessionConfig, dependsAdapter, dispatcherAdapter, sessionListener);
    if (typeof initialized?.then === "function") await initialized;
    if (epoch !== this._sessionEpoch) return;

    // Start the session
    if (this.startupSession && typeof this.startupSession.start === "function") {
      return this.startupSession.start();
    } else {
      try {
        return session.startNT(0);
      } catch {
        if (epoch !== this._sessionEpoch) return;
        return session.startNT();
      }
    }
  }

  // --- Register all listeners after session is ready ---

  _detachSessionListeners() {
    this._clearSessionTimeout("_sessionInitTimer");
    this._clearSessionTimeout("_readyRetryTimer");
    const listeners = this._sessionListeners;
    this._sessionListeners = null;
    this._attachedSession = null;
    this._sessionAnnounced = false;
    this.onebotAdapter?.resetSession?.();
    this.onebot12Adapter?.resetSession?.();
    this.milkyAdapter?.resetSession?.();
    listeners?.close();
  }

  _sessionListenersMatch(session) {
    try { return Boolean(this._sessionListeners?.matches(session)); }
    catch { return false; }
  }

  _checkStandaloneServices() {
    return this._sessionListenersMatch(this.session) || Boolean(this._sessionListeners?.attach());
  }

  _onSessionReady(epoch = this._sessionEpoch, { desktopManaged = this.mode === "desktop" } = {}) {
    const session = this.session;
    if (epoch !== this._sessionEpoch || !this.selfInfo.uin || !session) return false;
    if (this._attachedSession === session) return true;
    if (!this._sessionListeners) {
      this._sessionListeners = new SessionListeners(session, (event) => this._onEvent(event, epoch), this._addOnlyServices);
    } else {
      this._sessionListeners.session = session;
    }
    if (!this._sessionListeners.attach()) {
      if (!desktopManaged && epoch === this._sessionEpoch && !this._readyRetryTimer) {
        this._setSessionTimeout("_readyRetryTimer", 500, () => this._onSessionReady(epoch));
      }
      return false;
    }
    if (epoch !== this._sessionEpoch) return false;
    this._clearSessionTimeout("_sessionInitTimer");
    this._clearSessionTimeout("_readyRetryTimer");
    this._attachedSession = session;
    this.sessionReady = true;
    this.offlineReason = "";

    if (!desktopManaged) {
      runNativeTransition("Session online", () => session.onLine?.(true));
      if (epoch !== this._sessionEpoch) return false;
      runNativeTransition("Session foreground", () => session.switchToFront?.());
      if (epoch !== this._sessionEpoch) return false;
      runNativeTransition("Message service foreground", () => session.getMsgService()?.switchForeGround?.());
    }
    if (epoch !== this._sessionEpoch) return false;
    this._startLivenessWatchdog();
    if (this._livenessTimer) this._runLivenessCheck();
    this._announceSessionReady();
    return epoch === this._sessionEpoch;
  }

  _announceSessionReady() {
    if (this._sessionAnnounced || !this._attachedSession || !this.isOnline()) return;
    this._sessionAnnounced = true;
    const epoch = this._sessionEpoch;
    const uid = this.selfInfo.uid;
    if (uid) {
      try {
        const names = this.session.getBuddyService().getBuddyNick([uid]);
        const update = (map) => {
          if (epoch !== this._sessionEpoch) return;
          const nick = map?.get?.(uid);
          if (nick && this._sessionIdentity) this._sessionIdentity.nickName = nick;
          if (nick && this.selfInfo.uid === uid) this.selfInfo.nickName = nick;
        };
        if (typeof names?.then === "function") Promise.resolve(names).then(update).catch(() => {});
        else update(names);
      } catch {}
    }
    if (epoch !== this._sessionEpoch) return;
    if (!this.isOnline()) {
      this._sessionAnnounced = false;
      return;
    }
    runNativeTransition("Session announcement", () => this.server?.broadcast({
      type: "on_session",
      data: { sub_type: "onSessionInitComplete", data: {} },
    }));
    for (const adapter of [this.onebotAdapter, this.onebot12Adapter, this.milkyAdapter]) {
      if (epoch !== this._sessionEpoch || !this.isOnline()) return;
      runNativeTransition("Adapter login notification", () => adapter?.notifyLogin());
    }
  }

  // --- Handle "call" requests ---

  async handleCall(func, args) {
    if (!Array.isArray(args)) args = [args];

    // Special case: getSelfInfo
    if (func === "getSelfInfo") {
      return this.selfInfo;
    }
    if (typeof func !== "string") throw new Error("Invalid function name");

    // Parse function path: "wrapperSession.getMsgService().sendMsg"
    // or direct: "loginService.quickLoginWithUin"
    try {
      if (func.startsWith("loginService.")) {
        const method = func.replace("loginService.", "");
        if (method === "getQRCodePicture") {
          if (!await this.requestQRCode()) throw new Error("QR code unavailable");
          return;
        }
        if (method === "quickLoginWithUin") return await this.requestQuickLogin(args[0]);
        return await this._callMethod(this.loginService, method, args);
      }
      if (!this.isOnline()) throw new Error("Session not ready");
      const epoch = this._sessionEpoch;
      const result = await this._evalChain(this.session, func.replace(/^wrapperSession\./, ""), args);
      if (epoch !== this._sessionEpoch) throw new Error("Session changed");
      return result;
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
      obj = nativeMethod(obj, methodName).call(obj);
    }

    const finalMethod = parts[parts.length - 1].replace("()", "");
    return await this._callMethod(obj, finalMethod, args);
  }

  async _callMethod(obj, method, args) {
    return nativeMethod(obj, method).apply(obj, args);
  }

  // --- Handle "send" (raw SSO packet) requests ---

  async handleSendPB(cmd, pbHex) {
    if (!this.isOnline()) throw new Error("Session not ready");
    const epoch = this._sessionEpoch;
    const echo = require("crypto").randomUUID();
    const ssoCmd = `${cmd}${CMD_TRACE_TAG}${echo}${CMD_TRACE_TAG}${pbHex}`;
    await this.session.getMsgService().sendSsoCmdReqByContend(ssoCmd, pbHex);
    if (this._sessionEpoch !== epoch) throw new Error("Session changed");
    return { pb: "", echo };
  }

  // --- Quick login ---

  requestQuickLogin(value) {
    const uin = loginIdentity({ uin: value }).uin;
    const service = this.mode === "desktop" ? this._readyDesktopLoginService() : this.loginService;
    if (!uin || this._autoReloginPaused || !this._canStartLogin() ||
        typeof service?.quickLoginWithUin !== "function") {
      throw new Error("Quick login unavailable");
    }
    this._cancelPendingRelogin();
    const attempt = this._registerLoginListener(false, "waiting", service);
    if (this._loginAttempt !== attempt || attempt.phase !== "waiting" ||
        this._autoReloginPaused || !this._canStartLogin()) throw new Error("Quick login superseded");
    attempt.phase = "quick";
    attempt.explicitQuick = true;
    attempt.uin = uin;
    return attempt.service.quickLoginWithUin(uin);
  }

  async _quickLogin(uin, attempt) {
    const current = () => this._loginAttempt === attempt && attempt.phase === "quick" &&
      !this._autoReloginPaused && this._canStartLogin();
    if (!current()) return;
    try {
      const result = await attempt.service.quickLoginWithUin(uin);
      if (String(result?.result) === "0") return; // QQ delivers the account in the login callback.
    } catch (error) {
      if (current()) console.warn("[bridge] Quick login failed:", error.message);
    }
    if (current()) this._requestLoginQR(attempt);
  }

  _requestLoginQR(attempt) {
    if (this._loginAttempt !== attempt || !this._ownsLoginService(attempt, this._qrService()) ||
        (this._autoReloginPaused && !attempt.manual)) return false;
    this._discardQRCode();
    attempt.phase = "qr";
    // A native getter can return before its asynchronous picture callback.
    const timeoutMs = 5000;
    attempt.qrPendingUntil = Date.now() + timeoutMs;
    const finish = (result) => {
      if (this._loginAttempt !== attempt || attempt.phase !== "qr") return false;
      if (result === false || (result?.result != null && String(result.result) !== "0")) {
        attempt.qrPendingUntil = 0;
        this._discardQRCode();
        return false;
      }
      return true;
    };
    try {
      const result = attempt.service.getQRCodePicture();
      if (this._loginAttempt !== attempt || attempt.phase !== "qr" || !attempt.qrPendingUntil) {
        // Native may synchronously deliver the picture or invalidate the
        // request before returning a Promise which settles later, if ever.
        Promise.resolve(result).catch(() => {});
        return Boolean(this._loginAttempt === attempt && attempt.qrImage);
      }
      if (typeof result?.then !== "function") return finish(result);
      // Returning an answer to HTTP callers also needs a bound if a wrapper
      // operation never settles. Retiring this attempt resolves its caller.
      const pending = new Promise((resolve) => {
        const timer = setTimeout(() => settle(false), timeoutMs);
        timer.unref?.();
        const settle = (value) => {
          if (attempt.finishQR !== settle) return;
          clearTimeout(timer);
          attempt.finishQR = null;
          attempt.qrRequest = null;
          resolve(finish(value));
        };
        attempt.finishQR = settle;
        Promise.resolve(result).then(settle, () => settle(false));
      });
      attempt.qrRequest = pending;
      return pending;
    } catch (error) {
      console.warn("[bridge] Unable to request login QR:", error.message);
      return finish(false);
    }
  }

  requestQRCode() {
    const service = this._qrService();
    if (!service) return false;
    const current = this._loginAttempt;
    if (current?.phase === "qr" && current.qrPendingUntil > Date.now() &&
        this._ownsLoginService(current, service)) return current.qrRequest || true;
    try {
      this._cancelPendingRelogin();
      return this._requestLoginQR(this._registerLoginListener(true, "waiting", service));
    } catch (error) {
      console.warn("[bridge] Unable to observe login QR:", error.message);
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

function publishQR(file, image) {
  const temporary = `${file}.${require("node:crypto").randomUUID()}.tmp`;
  const fd = fs.openSync(temporary, "wx", 0o600);
  try {
    try { fs.writeFileSync(fd, image); }
    finally { fs.closeSync(fd); }
    fs.renameSync(temporary, file);
  } catch (error) {
    try { fs.unlinkSync(temporary); } catch {}
    throw error;
  }
}

function loginIdentity(data) {
  const value = data?.uin;
  const uin = typeof value === "string" || Number.isSafeInteger(value) || typeof value === "bigint"
    ? String(value) : "";
  return {
    uin: /^[1-9]\d*$/.test(uin) ? uin : "",
    uid: typeof data?.uid === "string" && data.uid.trim() && data.uid !== "0" ? data.uid : "",
    nickName: typeof data?.nickName === "string" ? data.nickName : "",
  };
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
