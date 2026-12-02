"use strict";

const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Module = require("node:module");
const { Bridge } = require("../src/bridge");

const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === "ws") {
    try { return origLoad.call(this, request, parent, isMain); }
    catch { return { WebSocketServer: class {}, WebSocket: { OPEN: 1 } }; }
  }
  return origLoad.call(this, request, parent, isMain);
};
const { BridgeServer } = require("../src/server");
Module._load = origLoad;

function makeTmpAppDir() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "waylay-stab-"));
  fs.writeFileSync(path.join(tmpDir, "package.json"), JSON.stringify({ version: "3.2.36-55123" }));
  return tmpDir;
}

function makeMockServices() {
  const calls = {
    msgListeners: 0,
    buddyListeners: 0,
    profileListeners: 0,
    groupListeners: 0,
    onlineCalls: [],
    msfOffline: 0,
    msfOnline: 0,
    startupStop: 0,
  };
  let msfStatus = 1;
  let serverTime = "1796183819831";
  let servicesReady = true;

  const msgSvc = {
    addKernelMsgListener() { calls.msgListeners++; },
    switchForeGround() {},
  };
  const buddySvc = {
    addKernelBuddyListener() { calls.buddyListeners++; },
    getBuddyNick(uids) { return new Map(uids.map((u) => [u, "喵喵"])); },
  };
  const profileSvc = { addKernelProfileListener() { calls.profileListeners++; } };
  const groupSvc = { addKernelGroupListener() { calls.groupListeners++; } };
  const msfSvc = {
    getMsfStatus: () => msfStatus,
    getServerTime: () => serverTime,
    offline: () => { calls.msfOffline++; },
    online: () => { calls.msfOnline++; },
  };

  const session = {
    onLine: (flag) => { calls.onlineCalls.push(flag); },
    switchToFront: () => {},
    getMsgService: () => (servicesReady ? msgSvc : undefined),
    getBuddyService: () => (servicesReady ? buddySvc : undefined),
    getGroupService: () => (servicesReady ? groupSvc : undefined),
    getProfileService: () => (servicesReady ? profileSvc : undefined),
    getMSFService: () => msfSvc,
    getFlashTransferService: () => ({
      addFileSetDownloadListener() {},
      addFileSetUploadListener() {},
    }),
    getBdhUploadService: () => ({ addKernelBdhUploadListener() {} }),
    getRichMediaService: () => ({ addKernelRichMediaListener() {} }),
  };

  const startupSession = {
    start() {},
    stop() { calls.startupStop++; },
  };

  return {
    calls,
    session,
    startupSession,
    setMsfStatus: (s) => { msfStatus = s; },
    setServerTime: (t) => { serverTime = t; },
    setServicesReady: (r) => { servicesReady = r; },
  };
}

describe("Standalone teardown, MSF status, and repeated -10001 escalation", () => {
  test("tears down dead standalone session on MSF -10004 to stop -10003 retry storms", (t) => {
    const tmpDir = makeTmpAppDir();
    const { calls, session, startupSession } = makeMockServices();
    const bridge = new Bridge({
      mode: "standalone",
      qqResourceAppDir: tmpDir,
      qrcodePath: path.join(tmpDir, "qr.png"),
      livenessCheckIntervalMs: 0,
      autoRelogin: false,
    });
    bridge.session = session;
    bridge.startupSession = startupSession;
    bridge.selfInfo = { uin: "3597656306", uid: "u_test", nickName: "喵喵" };
    bridge._sessionIdentity = { ...bridge.selfInfo };
    bridge._sessionEpoch = 1;
    bridge.sessionReady = true;
    t.after(() => {
      bridge._clearWatchdogs();
      bridge._cancelPendingRelogin();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    bridge._handleMsfSsoError(-10004, "身份验证失败，请你重新登录。(s26)");

    assert.equal(bridge.isOnline(), false);
    assert.equal(bridge.offlineReason, "msf_auth_invalid");
    assert.deepEqual(calls.onlineCalls, [false]);
    assert.equal(calls.msfOffline, 1);
    assert.equal(calls.startupStop, 1);
  });

  test("escalates repeated MSF -10001 errors within window, but resets on onRecvMsg", (t) => {
    const tmpDir = makeTmpAppDir();
    const { calls, session, startupSession } = makeMockServices();
    const bridge = new Bridge({
      mode: "standalone",
      qqResourceAppDir: tmpDir,
      qrcodePath: path.join(tmpDir, "qr.png"),
      livenessCheckIntervalMs: 0,
      msfTransientLimit: 3,
      msfTransientWindowMs: 5000,
      autoRelogin: false,
    });
    bridge.session = session;
    bridge.startupSession = startupSession;
    bridge.selfInfo = { uin: "3597656306", uid: "u_test", nickName: "喵喵" };
    bridge._sessionIdentity = { ...bridge.selfInfo };
    bridge._sessionEpoch = 1;
    bridge.sessionReady = true;
    t.after(() => {
      bridge._clearWatchdogs();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    bridge._handleMsfSsoError(-10001, "transient 1");
    bridge._handleMsfSsoError(-10001, "transient 2");
    assert.equal(bridge.isOnline(), true);

    // Incoming message proves session is alive and clears transient error count
    bridge._onEvent({ listenerName: "nodeIKernelMsgListener", eventName: "onRecvMsg", data: [{ msgId: "1" }] });
    bridge._handleMsfSsoError(-10001, "after reset 1");
    bridge._handleMsfSsoError(-10001, "after reset 2");
    assert.equal(bridge.isOnline(), true);

    // 3rd consecutive -10001 within window hard-invalidates and tears down
    bridge._handleMsfSsoError(-10001, "after reset 3");
    assert.equal(bridge.isOnline(), false);
    assert.equal(bridge.offlineReason, "msf_auth_invalid");
    assert.equal(calls.msfOffline, 1);
  });

  test("schedules one recovery relogin after msf_auth_invalid when loginService is present and not paused", async (t) => {
    const tmpDir = makeTmpAppDir();
    const { session } = makeMockServices();
    const bridge = new Bridge({
      mode: "standalone",
      qqResourceAppDir: tmpDir,
      qrcodePath: path.join(tmpDir, "qr.png"),
      livenessCheckIntervalMs: 0,
      reloginDelayMs: 20,
      autoRelogin: true,
    });
    bridge.session = session;
    bridge.loginService = { mock: true };
    bridge.selfInfo = { uin: "3597656306", uid: "u_test", nickName: "喵喵" };
    bridge._sessionIdentity = { ...bridge.selfInfo };
    bridge._sessionEpoch = 1;
    bridge.sessionReady = true;
    let attempts = 0;
    bridge._attemptLogin = () => { attempts++; };
    t.after(() => {
      bridge._clearWatchdogs();
      bridge._cancelPendingRelogin();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    bridge._handleMsfSsoError(-10004, "s26");
    await new Promise((r) => setTimeout(r, 45));
    assert.equal(attempts, 1);
  });

  test("handles MSF status disconnect grace window and recovers on status=1", async (t) => {
    const tmpDir = makeTmpAppDir();
    const { calls, session } = makeMockServices();
    const bridge = new Bridge({
      mode: "standalone",
      qqResourceAppDir: tmpDir,
      qrcodePath: path.join(tmpDir, "qr.png"),
      msfDisconnectGraceMs: 25,
      livenessCheckIntervalMs: 0,
    });
    bridge.session = session;
    bridge.selfInfo = { uin: "3597656306", uid: "u_test", nickName: "喵喵" };
    bridge._sessionIdentity = { ...bridge.selfInfo };
    bridge._sessionEpoch = 1;
    bridge.sessionReady = true;
    t.after(() => {
      bridge._clearWatchdogs();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    bridge._handleMsfStatusChange(2);
    assert.equal(bridge.isOnline(), true);

    await new Promise((r) => setTimeout(r, 45));
    assert.equal(bridge.isOnline(), false);
    assert.equal(bridge.offlineReason, "msf_disconnected");
    assert.equal(calls.msfOnline, 1);

    bridge._handleMsfStatusChange(1);
    assert.equal(bridge.isOnline(), true);
    assert.equal(bridge.selfInfo.uin, "3597656306");
    assert.equal(bridge.offlineReason, "");
  });
});

describe("Active liveness watchdog and /api/status telemetry", () => {
  test("marks silent offline after consecutive MSF liveness failures and recovers when healthy", (t) => {
    const tmpDir = makeTmpAppDir();
    const { session, setMsfStatus } = makeMockServices();
    const bridge = new Bridge({
      mode: "standalone",
      qqResourceAppDir: tmpDir,
      qrcodePath: path.join(tmpDir, "qr.png"),
      livenessCheckIntervalMs: 0,
      livenessFailThreshold: 2,
    });
    bridge.session = session;
    bridge.selfInfo = { uin: "3597656306", uid: "u_test", nickName: "喵喵" };
    bridge._sessionIdentity = { ...bridge.selfInfo };
    bridge._sessionEpoch = 1;
    bridge.sessionReady = true;
    t.after(() => {
      bridge._clearWatchdogs();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    assert.equal(bridge._runLivenessCheck(), true);
    assert.equal(bridge._liveness.msfStatus, 1);
    assert.equal(bridge._liveness.consecutiveFailures, 0);

    // 1st failure does not flip offline yet
    setMsfStatus(2);
    assert.equal(bridge._runLivenessCheck(), false);
    assert.equal(bridge.isOnline(), true);
    assert.equal(bridge._liveness.consecutiveFailures, 1);

    // 2nd consecutive failure flips offline
    assert.equal(bridge._runLivenessCheck(), false);
    assert.equal(bridge.isOnline(), false);
    assert.equal(bridge.offlineReason, "liveness_probe_failed");

    // Recovery when MSF returns to 1
    setMsfStatus(1);
    assert.equal(bridge._runLivenessCheck(), true);
    assert.equal(bridge.isOnline(), true);
    assert.equal(bridge.selfInfo.uin, "3597656306");
    assert.equal(bridge.offlineReason, "");
  });

  test("BridgeServer._handleStatus exposes mode and liveness fields", (t) => {
    const tmpDir = makeTmpAppDir();
    const { session } = makeMockServices();
    const bridge = new Bridge({
      mode: "official",
      qqResourceAppDir: tmpDir,
      qrcodePath: path.join(tmpDir, "qr.png"),
      livenessCheckIntervalMs: 0,
    });
    bridge.session = session;
    bridge.selfInfo = { uin: "3597656306", uid: "u_test", nickName: "喵喵" };
    bridge.sessionReady = true;
    bridge._runLivenessCheck();
    t.after(() => {
      bridge._clearWatchdogs();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    const srv = Object.create(BridgeServer.prototype);
    srv.bridge = bridge;
    srv.port = 13000;
    srv.host = "0.0.0.0";
    srv.wsClients = new Set();
    let body = "";
    srv._handleStatus({}, { writeHead() {}, end(s) { body = s; } });
    const parsed = JSON.parse(body);

    assert.equal(parsed.mode, "official");
    assert.equal(parsed.liveness.msf_status, 1);
    assert.equal(parsed.liveness.consecutive_failures, 0);
    assert.ok(parsed.liveness.last_ok_at > 0);
  });
});

describe("Official client mode (WAYLAY_MODE=official)", () => {
  test("attaches to official QQ singletons after login without calling session.init or onLine", async (t) => {
    const tmpDir = makeTmpAppDir();
    const { calls, session, setServicesReady } = makeMockServices();
    setServicesReady(false); // pre-login state, just like official QQ before login

    let loginListener = null;
    let qrRequested = 0;
    const mockLoginService = {
      getMachineGuid: () => "94103f43659a7790a61467f3a494a611",
      getMsfStatus: () => 1,
      addKernelLoginListener: (l) => { loginListener = l; },
      getLoginList: async () => ({ result: 0, LocalLoginInfoList: [] }),
      getQRCodePicture: () => { qrRequested++; },
    };
    const mockWrapper = {
      NodeIKernelLoginService: { get: () => mockLoginService },
      NodeIQQNTWrapperSession: { getNTWrapperSession: () => session },
      NodeIQQNTStartupSessionWrapper: { create: () => { throw new Error("official mode must not create startupSession"); } },
    };

    const bridge = new Bridge({
      mode: "official",
      wrapper: mockWrapper,
      qqResourceAppDir: tmpDir,
      qrcodePath: path.join(tmpDir, "qr.png"),
      officialPollIntervalMs: 10,
      officialBootstrapDelayMs: 20,
      officialReadyTimeoutMs: 500,
      livenessCheckIntervalMs: 0,
    });
    t.after(() => {
      bridge._clearWatchdogs();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    await bridge.init();
    assert.ok(loginListener);

    // Bootstrap requests QR when no auto-login occurred
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(qrRequested, 1);

    // User scans QR -> official QQ fires onQRCodeLoginSucceed, then brings up session services 25ms later
    loginListener.onQRCodeLoginSucceed({ uin: "3597656306", uid: "u_official" });
    assert.equal(bridge.sessionReady, false);

    await new Promise((r) => setTimeout(r, 25));
    setServicesReady(true);
    await new Promise((r) => setTimeout(r, 35));

    assert.equal(bridge.isOnline(), true);
    assert.equal(bridge.selfInfo.uin, "3597656306");
    assert.equal(calls.msgListeners, 1);
    assert.equal(calls.buddyListeners, 1);
    assert.equal(calls.profileListeners, 1);
    assert.equal(calls.groupListeners, 1);
    // Official mode must NOT call onLine(true) itself
    assert.deepEqual(calls.onlineCalls, []);

    // Official mode liveness detects if official QQ tears down msgService on logout
    setServicesReady(false);
    bridge._runLivenessCheck();
    bridge._runLivenessCheck();
    assert.equal(bridge.isOnline(), false);
    assert.equal(bridge.offlineReason, "liveness_probe_failed");
    // Official mode must NOT tear down or call msf.offline() behind official QQ's back
    assert.equal(calls.msfOffline, 0);
  });

  test("discovers already-logged-in official QQ session during bootstrap", async (t) => {
    const tmpDir = makeTmpAppDir();
    const { calls, session, setServicesReady } = makeMockServices();
    setServicesReady(true); // official QQ already auto-logged in before bootstrap
    session.getProfileService().getSelfStatus = () => ({
      status: 10, uin: "3597656306", uid: "u_auto",
    });

    const mockLoginService = {
      getMachineGuid: () => "94103f43659a7790a61467f3a494a611",
      getMsfStatus: () => 1,
      addKernelLoginListener: () => {},
      getLoginList: async () => ({
        result: 0,
        LocalLoginInfoList: [{ uin: "3597656306", uid: "u_auto" }],
      }),
      getQRCodePicture: () => { throw new Error("should not request QR when already logged in"); },
    };
    const mockWrapper = {
      NodeIKernelLoginService: { get: () => mockLoginService },
      NodeIQQNTWrapperSession: { getNTWrapperSession: () => session },
    };

    const bridge = new Bridge({
      mode: "official",
      wrapper: mockWrapper,
      qqResourceAppDir: tmpDir,
      qrcodePath: path.join(tmpDir, "qr.png"),
      officialPollIntervalMs: 10,
      officialBootstrapDelayMs: 20,
      livenessCheckIntervalMs: 0,
    });
    t.after(() => {
      bridge._clearWatchdogs();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    await bridge.init();
    await new Promise((r) => setTimeout(r, 50));

    assert.equal(bridge.isOnline(), true);
    assert.equal(bridge.selfInfo.uin, "3597656306");
    assert.equal(bridge.selfInfo.uid, "u_auto");
    assert.equal(calls.msgListeners, 1);
  });
});
