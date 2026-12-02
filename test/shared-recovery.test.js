"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { Bridge } = require("../src/bridge");

const wait = (ms = 10) => new Promise((resolve) => setTimeout(resolve, ms));
const routine = { kickedType: 1, securityKickedType: 0 };
const security = { securityKickedType: 2 };
const identity = { uin: "10001", uid: "u_1", nickName: "First" };

function fixture(t, config = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "waylay-recovery-"));
  fs.writeFileSync(path.join(dir, "package.json"), '{"version":"3.2.36"}');
  const bridge = new Bridge({
    qqResourceAppDir: dir, qrcodePath: path.join(dir, "qr.png"),
    autoRelogin: true, reloginDelayMs: 0, livenessCheckIntervalMs: 0,
    ...config,
  });
  const attempts = [];
  bridge.loginService = {};
  bridge._attemptLogin = (reason) => { attempts.push(reason); };
  t.after(() => {
    bridge._cancelPendingRelogin();
    bridge._clearWatchdogs();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { bridge, attempts };
}

// Exercise callbacks kept by the native services, including after removal.
function attach(bridge, account = identity) {
  const listeners = {};
  const calls = [];
  const msf = {
    getMsfStatus: () => 1, getServerTime: () => "1700000000",
    online: () => calls.push("msf-online"), offline: () => calls.push("msf-offline"),
  };
  function service(add, name) {
    return { [add](listener) { listeners[name] = listener; } };
  }
  const msg = service("addKernelMsgListener", "msg");
  const buddy = service("addKernelBuddyListener", "buddy");
  const group = service("addKernelGroupListener", "group");
  const profile = service("addKernelProfileListener", "profile");
  const session = {
    getMsgService: () => msg, getBuddyService: () => buddy,
    getGroupService: () => group, getProfileService: () => profile, getMSFService: () => msf,
    onLine: (up) => calls.push(up ? "online" : "offline"),
  };
  const startup = { stop: () => calls.push("stop") };
  const epoch = ++bridge._sessionEpoch;
  bridge.session = session;
  bridge.startupSession = startup;
  bridge.selfInfo = { ...account };
  bridge._sessionIdentity = { ...account };
  assert.equal(bridge._onSessionReady(epoch), true);
  calls.length = 0;
  return { epoch, msf, session, startup, listeners, calls };
}

test("routine duplicates and nested auth errors retain one teardown and one delayed login", async (t) => {
  const { bridge, attempts } = fixture(t);
  const { epoch, listeners, msf, session, calls } = attach(bridge);
  bridge._runLivenessCheck();
  assert.ok(bridge._liveness.lastOkAt);
  fs.writeFileSync(bridge.qrcodePath, "old QR");
  let duringTeardown;
  session.onLine = (up) => {
    calls.push(up ? "online" : "offline");
    duringTeardown = { session: bridge.session, online: bridge.isOnline(), epoch: bridge._sessionEpoch };
    listeners.profile.onKickedOffLine(routine);
    bridge._handleMsfSsoError(-10004, "duplicate", epoch);
  };
  msf.offline = () => {
    calls.push("msf-offline");
    listeners.msg.onRecvMsg([{ msgId: "123" }]);
  };
  listeners.profile.onKickedOffLine(routine);
  const timer = bridge._reloginTimer;
  assert.ok(timer);
  listeners.profile.onKickedOffLine(routine);
  bridge._handleKickedOffLine(routine);
  bridge._handleMsfSsoError(-10003, "duplicate");
  assert.equal(bridge._sessionEpoch, epoch + 1);
  assert.deepEqual(duringTeardown, { session: null, online: false, epoch: epoch + 1 });
  assert.equal(bridge._reloginTimer, timer);
  assert.equal(bridge.startupSession, null);
  assert.equal(bridge._sessionIdentity, null);
  assert.deepEqual(bridge._liveness, {
    lastResult: null, msfStatus: null, lastCheckAt: 0, lastOkAt: 0, consecutiveFailures: 0, lastError: "",
  });
  assert.deepEqual(calls, ["offline", "msf-offline", "stop"]);
  assert.equal(fs.existsSync(bridge.qrcodePath), false);
  await wait();
  assert.equal(attempts.length, 1);
});

test("security during native teardown wins over the initiating SSO error", async (t) => {
  const { bridge, attempts } = fixture(t);
  const { epoch, listeners, startup, calls } = attach(bridge);
  startup.stop = () => {
    calls.push("stop");
    listeners.profile.onKickedOffLine(security);
    listeners.profile.onKickedOffLine(routine);
  };
  bridge._handleMsfSsoError({ errCode: "-10004" }, undefined, epoch);
  assert.deepEqual(calls, ["offline", "msf-offline", "stop"]);
  assert.equal(bridge._autoReloginPaused, true);
  assert.equal(bridge.offlineReason, "security_kick");
  assert.equal(bridge._reloginTimer, null);
  await wait();
  assert.deepEqual(attempts, []);
});

test("native errors leave the remaining teardown steps and one recovery attempt runnable", async (t) => {
  const { bridge, attempts } = fixture(t);
  const { session, msf, startup, calls } = attach(bridge);
  session.onLine = () => { calls.push("offline"); throw new Error("already closed"); };
  msf.offline = async () => { calls.push("msf-offline"); throw new Error("disconnected"); };
  startup.stop = () => calls.push("stop");
  bridge._handleMsfSsoError(-10003);
  await wait();
  assert.deepEqual(calls, ["offline", "msf-offline", "stop"]);
  assert.equal(attempts.length, 1);
});

test("a direct session releases its old MSF handle even when onLine(false) removes the getter", (t) => {
  const { bridge } = fixture(t, { autoRelogin: false });
  const { session, calls } = attach(bridge);
  bridge.startupSession = null;
  session.onLine = () => {
    calls.push("offline");
    session.getMSFService = () => null;
  };
  bridge._handleMsfSsoError(-10003);
  assert.deepEqual(calls, ["offline", "msf-offline"]);
  assert.equal(bridge.session, null);
});

test("teardown skips a native MSF or startup handle synchronously adopted by another session", (t) => {
  const { bridge } = fixture(t);
  const { session, msf, startup, calls } = attach(bridge);
  const replacement = { getMSFService: () => msf };
  session.onLine = () => {
    calls.push("offline");
    bridge._sessionEpoch++;
    bridge.session = replacement;
    bridge.startupSession = startup;
  };
  bridge._handleMsfSsoError(-10004);
  assert.deepEqual(calls, ["offline"]);
  assert.equal(bridge.session, replacement);
  assert.equal(bridge.startupSession, startup);
  assert.equal(bridge._reloginTimer, null);
});

test("a security kick inside the MSF getter cancels the soft reconnect before online() is called", async (t) => {
  const { bridge, attempts } = fixture(t, { msfDisconnectGraceMs: 0 });
  const { calls, session, msf, listeners } = attach(bridge);
  session.getMSFService = () => {
    session.getMSFService = () => msf;
    listeners.profile.onKickedOffLine(security);
    return msf;
  };
  bridge._handleMsfStatusChange(2);
  await wait();
  assert.deepEqual(calls, ["offline", "msf-offline", "stop"]);
  assert.equal(bridge.offlineReason, "security_kick");
  assert.deepEqual(attempts, []);
});

test("late security vetoes an auth retry during delay and cooldown; old accounts cannot veto a new epoch", async (t) => {
  const { bridge, attempts } = fixture(t);
  let active = attach(bridge);
  bridge._handleMsfSsoError(-10003, "ticket expired", active.epoch);
  active.listeners.profile.onKickedOffLine(security);
  assert.equal(bridge.offlineReason, "security_kick");
  await wait();
  assert.equal(attempts.length, 0);

  // A subsequent explicit login has authenticated a new account and epoch.
  bridge._autoReloginPaused = false;
  bridge._clearWatchdogs();
  const old = active;
  active = attach(bridge, { uin: "20002", uid: "u_2", nickName: "Second" });
  const forwarded = [];
  bridge.setServer({ broadcast() {}, pushEvent(name, event) { forwarded.push(event); } });
  old.listeners.profile.onKickedOffLine(security);
  old.listeners.msg.onRecvMsg([{ msgId: "stale" }]);
  bridge._handleMsfSsoError(-10003, "stale", old.epoch);
  assert.equal(bridge.selfInfo.uin, "20002");
  assert.equal(bridge._autoReloginPaused, false);
  assert.deepEqual(forwarded, []);

  active.listeners.profile.onKickedOffLine(routine);
  await wait();
  assert.equal(attempts.length, 1);
  bridge._clearWatchdogs();
  active = attach(bridge);
  active.listeners.profile.onKickedOffLine(routine);
  assert.equal(bridge._reloginTimer, null);
  active.listeners.profile.onKickedOffLine(security);
  assert.equal(bridge.offlineReason, "security_kick");
  assert.equal(bridge._autoReloginPaused, true);
  await wait();
  assert.equal(attempts.length, 1);
});

test("a fresh explicit QR request during security pause is revoked by a further security kick", async (t) => {
  const { bridge, attempts } = fixture(t);
  const { listeners } = attach(bridge);
  let login;
  bridge.loginService = {
    addKernelLoginListener(listener) { login = listener; },
    removeKernelLoginListener() {},
    getQRCodePicture() {
      login.onQRCodeGetPicture({ pngBase64QrcodeData: "iVBORw0KGgo=" });
    },
  };
  listeners.profile.onKickedOffLine(security);
  assert.equal(await bridge.requestQRCode(), true);
  assert.equal(bridge.hasCurrentQRCode(), true);
  listeners.profile.onKickedOffLine(security);
  assert.equal(bridge.hasCurrentQRCode(), false);
  login.onQRCodeLoginSucceed(identity);
  assert.equal(bridge._autoReloginPaused, true);
  assert.equal(bridge.selfInfo.uin, "");
  assert.equal(bridge._reloginTimer, null);
  assert.deepEqual(attempts, []);
});

test("a new session outside the recovery cooldown can schedule one login", async (t) => {
  const { bridge, attempts } = fixture(t);
  let current = attach(bridge);
  current.listeners.profile.onKickedOffLine(routine);
  await wait();
  assert.equal(attempts.length, 1);
  bridge._lastReloginAt -= 60001;
  current = attach(bridge);
  bridge._handleMsfSsoError(-10004, "expired", current.epoch);
  current.listeners.profile.onKickedOffLine(routine);
  await wait();
  assert.equal(attempts.length, 2);
});

test("official auth invalidation drops bridge references and never stops or restarts QQ", async (t) => {
  const { bridge, attempts } = fixture(t, { mode: "official", autoRelogin: false, msfDisconnectGraceMs: 0 });
  const { epoch, listeners, calls } = attach(bridge);
  bridge._handleMsfStatusChange({ status: 2 }, epoch);
  await wait();
  assert.equal(bridge.offlineReason, "msf_disconnected");
  bridge._handleMsfSsoError(-10003, "expired", epoch);
  listeners.profile.onKickedOffLine(routine);
  assert.deepEqual(calls, []);
  assert.equal(bridge.session, null);
  assert.equal(bridge.startupSession, null);
  assert.equal(bridge._attachedSession, null);
  assert.equal(bridge.offlineReason, "msf_auth_invalid");
  assert.deepEqual(attempts, []);
});

test("MSF, presence and sync deadlines stay independent, including partial sync progress", async (t) => {
  const { bridge } = fixture(t, { msfDisconnectGraceMs: 0, silentOfflineGraceMs: 0, syncStallMs: 0 });
  const { listeners, calls } = attach(bridge);
  listeners.msg.onNtMsgSyncStart();
  const deadline = bridge._syncStallTimer;
  listeners.msg.onNtMsgSyncStart();
  assert.equal(bridge._syncStallTimer, deadline);
  listeners.profile.onSelfStatusChanged({ ...identity, status: 20 });
  bridge._handleMsfStatusChange(2);
  await wait();
  assert.equal(bridge.isOnline(), false);
  listeners.profile.onSelfStatusChanged({ ...identity, status: 30 });
  assert.equal(bridge.isOnline(), false);
  bridge._handleMsfStatusChange("1");
  assert.equal(bridge.offlineReason, "sync_stalled");
  listeners.msg.onRecvMsg([]);
  listeners.msg.onNtMsgSyncEnd({ result: -1 });
  assert.equal(bridge.offlineReason, "sync_stalled");
  listeners.msg.onRecvMsg({ msgList: [{ msgId: 42n }] });
  assert.equal(bridge.isOnline(), true);
  assert.deepEqual(bridge.selfInfo, identity);
  assert.ok(bridge._syncStallTimer);
  await wait();
  assert.equal(bridge.offlineReason, "sync_stalled");
  listeners.msg.onNtMsgSyncEnd();
  assert.equal(bridge.isOnline(), true);
  assert.equal(bridge._syncStallTimer, null);
  assert.deepEqual(calls, ["msf-online"]);
});

test("healthy sync and repeated local samples cannot shorten an explicit MSF grace", async (t) => {
  const { bridge } = fixture(t, { msfDisconnectGraceMs: 0, livenessFailThreshold: 1 });
  const { listeners, msf, calls } = attach(bridge);
  msf.getMsfStatus = () => 2;
  bridge._handleMsfStatusChange([2]);
  const timer = bridge._msfDisconnectTimer;
  listeners.msg.onRecvMsg([{ msgId: "1" }]);
  listeners.msg.onNtMsgSyncStart();
  listeners.msg.onNtMsgSyncEnd();
  for (let i = 0; i < 3; i++) assert.equal(bridge._runLivenessCheck(), false);
  assert.equal(bridge._msfDisconnectTimer, timer);
  assert.equal(bridge.isOnline(), true);
  await wait();
  assert.equal(bridge.offlineReason, "msf_disconnected");
  bridge._runLivenessCheck();
  listeners.msg.onRecvMsg([{ msgId: "2" }]);
  assert.equal(bridge.offlineReason, "msf_disconnected");
  assert.deepEqual(calls, ["msf-online"]);
  msf.getMsfStatus = () => 1;
  assert.equal(bridge._runLivenessCheck(), true);
  assert.equal(bridge.isOnline(), true);
});

test("local health clears only its own outage and needs its failed reader to recover", async (t) => {
  const { bridge } = fixture(t, { syncStallMs: 0, livenessFailThreshold: 2 });
  const { listeners, msf } = attach(bridge);
  assert.equal(bridge._runLivenessCheck(), true);
  const lastOk = bridge._liveness.lastOkAt;
  listeners.msg.onNtMsgSyncStart();
  await wait();
  assert.equal(bridge.offlineReason, "sync_stalled");
  msf.getMsfStatus = () => 2;
  bridge._runLivenessCheck();
  bridge._runLivenessCheck();
  listeners.msg.onNtMsgSyncEnd();
  assert.equal(bridge.offlineReason, "liveness_probe_failed");
  delete msf.getMsfStatus; // only a cached clock is still available
  assert.equal(bridge._runLivenessCheck(), null);
  assert.equal(bridge._liveness.lastOkAt, lastOk);
  assert.equal(bridge.isOnline(), false);
  msf.getMsfStatus = () => 1;
  assert.equal(bridge._runLivenessCheck(), true);
  assert.equal(bridge.isOnline(), true);
});

test("unavailable probes are inconclusive; invalid clock and throwing readers require positive recovery", (t) => {
  const { bridge } = fixture(t);
  const msf = {};
  bridge.session = { getMSFService: () => msf };
  bridge.selfInfo = { ...identity };
  bridge.sessionReady = true;
  assert.equal(bridge._runLivenessCheck(), null);
  assert.equal(bridge._liveness.lastOkAt, 0);
  msf.getServerTime = () => 0;
  assert.equal(bridge._runLivenessCheck(), false);
  msf.getServerTime = () => { throw new Error("reader unavailable"); };
  assert.equal(bridge._runLivenessCheck(), false);
  assert.equal(bridge.isOnline(), false);
  msf.getMsfStatus = () => 1;
  delete msf.getServerTime;
  assert.equal(bridge._runLivenessCheck(), null);
  assert.equal(bridge.isOnline(), false);
  msf.getServerTime = () => 1700000000n;
  assert.equal(bridge._runLivenessCheck(), true);
  assert.equal(bridge.isOnline(), true);
});

test("loss of registered services or the session MSF service is visible even with cached healthy reads", (t) => {
  const { bridge } = fixture(t, { livenessFailThreshold: 1 });
  const { session, msf, calls } = attach(bridge);
  bridge.loginService.getMsfStatus = () => 1;
  assert.equal(bridge._runLivenessCheck(), true);
  const getGroupService = session.getGroupService;
  session.getGroupService = () => null;
  assert.equal(bridge._runLivenessCheck(), false);
  assert.equal(bridge.offlineReason, "liveness_probe_failed");
  session.getGroupService = getGroupService;
  assert.equal(bridge._runLivenessCheck(), true);
  assert.equal(bridge.isOnline(), true);
  session.getMSFService = () => null;
  assert.equal(bridge._runLivenessCheck(), false);
  assert.equal(bridge.isOnline(), false);
  session.getMSFService = () => msf;
  assert.equal(bridge._runLivenessCheck(), true);
  assert.deepEqual(calls, ["msf-online"]);
});

test("a malformed native MSF status cannot acquire a healthy timestamp from a cached server time", (t) => {
  const { bridge } = fixture(t);
  const { msf } = attach(bridge);
  for (const value of [null, {}, NaN, " ", false, { msfStatus: "junk" }]) {
    msf.getMsfStatus = () => value;
    assert.equal(bridge._runLivenessCheck(), null);
    assert.equal(bridge._liveness.lastOkAt, 0);
    assert.equal(bridge._liveness.consecutiveFailures, 0);
    assert.equal(bridge.isOnline(), true);
  }
  msf.getMsfStatus = () => ({ msfStatus: "1" });
  assert.equal(bridge._runLivenessCheck(), true);
  assert.ok(bridge._liveness.lastOkAt > 0);
});

test("login event names can be logged without logging their QR and authentication payloads", (t) => {
  const { bridge } = fixture(t);
  const lines = [];
  const original = console.log;
  try {
    console.log = (message) => lines.push(message);
    bridge._onEvent({ listenerName: "nodeIKernelLoginListener", eventName: "onQRCodeGetPicture",
      data: { pngBase64QrcodeData: "qr-fixture-value" } });
    bridge._onEvent({ listenerName: "nodeIKernelLoginListener", eventName: "onLoginFailed",
      data: { challenge: "challenge-fixture-value" } });
  } finally { console.log = original; }
  assert.match(lines.join("\n"), /onQRCodeGetPicture/);
  assert.match(lines.join("\n"), /onLoginFailed/);
  assert.doesNotMatch(lines.join("\n"), /fixture-value/);
});

test("only current message or successful sync progress clears an in-window SSO burst", (t) => {
  const { bridge } = fixture(t, { autoRelogin: false });
  const { msf, listeners, epoch } = attach(bridge);
  const transient = () => bridge._handleMsfSsoError(-10001, "refresh", epoch);
  transient(); transient();
  listeners.msg.onNtMsgSyncStart();
  listeners.msg.onNtMsgSyncEnd();
  transient(); transient();
  listeners.msg.onRecvMsg({ msgList: [{ msgId: "123" }] });
  transient(); transient();
  listeners.msg.onRecvActiveMsg({ msgList: [] });
  assert.equal(bridge._msfTransientErrorTimes.length, 2);
  listeners.msg.onRecvActiveMsg([{ msgId: "124" }]);
  assert.equal(bridge._msfTransientErrorTimes.length, 0);
  transient(); transient();
  msf.getMsfStatus = () => 1;
  assert.equal(bridge._runLivenessCheck(), true);
  for (const value of [[], {}, { msgList: [] }, [{}, null], [{ msgId: "" }], [{ msgId: 0 }]]) {
    listeners.msg.onRecvMsg(value);
  }
  listeners.msg.onNtMsgSyncEnd({ errCode: 4 });
  bridge._onEvent({ listenerName: "nodeIKernelMsgListener", eventName: "onRecvMsg",
    data: [{ msgId: "stale" }] }, epoch - 1);
  transient();
  assert.equal(bridge.offlineReason, "msf_auth_invalid");
});

test("expired -10001 samples and invalid MSF status payloads carry no failure into the next window", (t) => {
  const { bridge } = fixture(t, { msfTransientWindowMs: 60000, autoRelogin: false });
  attach(bridge);
  for (const status of [null, "", false, {}, NaN, { status: "" }]) bridge._handleMsfStatusChange(status);
  assert.equal(bridge._liveness.msfStatus, null);
  assert.equal(bridge._msfDisconnectTimer, null);
  bridge._handleMsfSsoError(-10001);
  bridge._handleMsfSsoError(-10001);
  bridge._msfTransientErrorTimes = bridge._msfTransientErrorTimes.map((time) => time - 60001);
  bridge._handleMsfSsoError(-10001);
  assert.equal(bridge.isOnline(), true);
  assert.equal(bridge._msfTransientErrorTimes.length, 1);
  bridge._handleMsfSsoError(-10001);
  bridge._handleMsfSsoError(-10001);
  assert.equal(bridge.offlineReason, "msf_auth_invalid");
});

test("a getter that invalidates its own session cannot stamp a healthy result on the next epoch", (t) => {
  const { bridge } = fixture(t, { autoRelogin: false });
  const { epoch, msf } = attach(bridge);
  msf.getMsfStatus = () => {
    bridge._handleMsfSsoError(-10004, "invalid", epoch);
    return 1;
  };
  let clockReads = 0;
  msf.getServerTime = () => { clockReads++; return 42; };
  assert.equal(bridge._runLivenessCheck(), null);
  assert.equal(clockReads, 0);
  assert.equal(bridge._liveness.lastCheckAt, 0);
  assert.equal(bridge._liveness.lastOkAt, 0);
  assert.equal(bridge.offlineReason, "msf_auth_invalid");
});

test("an event invalidated during dispatch cannot reach another protocol with the wrong identity", (t) => {
  const { bridge } = fixture(t, { autoRelogin: false });
  const { epoch, listeners } = attach(bridge);
  let forwarded = false;
  bridge.setServer({ pushEvent() { bridge._handleMsfSsoError(-10003, "expired", epoch); } });
  bridge.setOneBotAdapter({ pushEvent() { forwarded = true; } });
  listeners.msg.onRecvMsg([{ msgId: "47" }]);
  assert.equal(bridge.offlineReason, "msf_auth_invalid");
  assert.equal(forwarded, false);
});

test("pre-ready soft indications cannot manufacture readiness, while pre-ready auth is binding", async (t) => {
  const { bridge } = fixture(t, { silentOfflineGraceMs: 0, syncStallMs: 0, msfDisconnectGraceMs: 0, autoRelogin: false });
  bridge.session = {};
  bridge.selfInfo = { ...identity };
  bridge._sessionIdentity = { ...identity };
  bridge._handleMsfStatusChange(2);
  bridge._handleSelfStatusChanged({ ...identity, status: 20 });
  bridge._noteMsgSyncStart();
  await wait();
  bridge._handleMsfStatusChange(1);
  bridge._handleSelfStatusChanged({ ...identity, status: 10 });
  bridge._noteMsgSyncEnd();
  assert.equal(bridge.sessionReady, false);
  assert.equal(bridge.isOnline(), false);
  bridge._handleMsfSsoError(-10003);
  assert.equal(bridge.offlineReason, "msf_auth_invalid");
  assert.equal(bridge.session, null);
});
