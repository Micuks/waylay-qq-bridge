"use strict";

const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Module = require("node:module");
const { Bridge, isSecurityKick } = require("../src/bridge");

// Allow running zero-dep `node --test` without `npm ci` when testing BridgeServer / OneBotAdapter.
const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === "ws") {
    try { return origLoad.call(this, request, parent, isMain); }
    catch { return { WebSocketServer: class {}, WebSocket: { OPEN: 1 } }; }
  }
  return origLoad.call(this, request, parent, isMain);
};
const { BridgeServer } = require("../src/server");
const { OneBotAdapter } = require("../src/onebot/adapter");
const { handlers: onebotActions } = require("../src/onebot/actions");
Module._load = origLoad;

function makeBridge(extraConfig = {}) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "waylay-test-"));
  fs.writeFileSync(path.join(tmpDir, "package.json"), JSON.stringify({ version: "3.2.36-55123" }));
  const qrPath = path.join(tmpDir, "qrcode.png");
  const bridge = new Bridge({
    qqResourceAppDir: tmpDir,
    qrcodePath: qrPath,
    autoRelogin: true,
    reloginDelayMs: 30,
    silentOfflineGraceMs: 40,
    syncStallMs: 40,
    ...extraConfig,
  });
  bridge.session = { mock: true };
  bridge.loginService = {};
  bridge.selfInfo = { uin: "3597656306", uid: "u_test", nickName: "喵喵" };
  bridge._sessionIdentity = { ...bridge.selfInfo };
  bridge._sessionEpoch = 1;
  bridge.sessionReady = true;
  return {
    bridge,
    qrPath,
    cleanup: () => {
      bridge._clearWatchdogs();
      bridge._cancelPendingRelogin();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    },
  };
}

describe("isSecurityKick", () => {
  test("detects non-zero securityKickedType", () => {
    assert.equal(isSecurityKick({ kickedType: 1, securityKickedType: 2, tipsTitle: "下线通知", tipsDesc: "" }), true);
  });

  test("detects anti-cheat / plugin / security wording in tipsDesc", () => {
    assert.equal(
      isSecurityKick({
        kickedType: 0,
        securityKickedType: 0,
        tipsTitle: "下线通知",
        tipsDesc: "设备存在外挂或其他软件影响QQ正常使用",
      }),
      true
    );
    assert.equal(
      isSecurityKick({
        kickedType: 0,
        securityKickedType: 0,
        tipsTitle: "下线通知",
        tipsDesc: "你的用户身份已失效，为保证账号安全，请你重新登录。",
      }),
      true
    );
  });

  test("returns false for routine multi-client kick", () => {
    assert.equal(
      isSecurityKick({
        kickedType: 1,
        securityKickedType: 0,
        tipsTitle: "下线通知",
        tipsDesc: "你的QQ在另一台电脑上登录，如非本人操作请及时修改密码",
      }),
      false
    );
  });
});

describe("Bridge kick and silent-offline handling", () => {
  test("isolates QR file operations to configured qrcodePath", (t) => {
    const { bridge, qrPath, cleanup } = makeBridge();
    t.after(cleanup);

    fs.writeFileSync(qrPath, Buffer.from("fake-qr"));
    bridge._handleKickedOffLine({
      kickedType: 0,
      securityKickedType: 1,
      tipsTitle: "风险提醒",
      tipsDesc: "安全下线",
    });
    assert.equal(fs.existsSync(qrPath), false);
  });

  test("pauses auto-relogin on security kick and latches across subsequent routine kicks", async (t) => {
    const { bridge, cleanup } = makeBridge({ reloginDelayMs: 25 });
    t.after(cleanup);

    let reloginAttempts = 0;
    bridge._attemptLogin = () => { reloginAttempts++; };

    // Security kick first
    bridge._handleKickedOffLine({
      kickedType: 0,
      securityKickedType: 0,
      tipsTitle: "风险提醒",
      tipsDesc: "设备存在外挂或其他软件影响QQ正常使用",
    });

    assert.equal(bridge.selfInfo.uin, "");
    assert.equal(bridge.sessionReady, false);
    assert.equal(bridge.offlineReason, "security_kick");
    assert.equal(bridge._autoReloginPaused, true);

    // Subsequent routine kick must NOT schedule a new login while latched
    bridge._handleKickedOffLine({
      kickedType: 1,
      securityKickedType: 0,
      tipsTitle: "下线通知",
      tipsDesc: "你的QQ在另一台电脑上登录",
    });
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(reloginAttempts, 0);
    assert.equal(bridge.offlineReason, "security_kick");
  });

  test("cancels pending routine relogin timer if a security kick arrives during the delay window", async (t) => {
    const { bridge, cleanup } = makeBridge({ reloginDelayMs: 40 });
    t.after(cleanup);

    let reloginAttempts = 0;
    bridge._attemptLogin = () => { reloginAttempts++; };

    // Routine kick schedules relogin in 40ms
    bridge._handleKickedOffLine({
      kickedType: 1,
      securityKickedType: 0,
      tipsTitle: "下线通知",
      tipsDesc: "你的QQ在另一台电脑上登录",
    });
    assert.ok(bridge._reloginTimer);

    // Security kick arrives 10ms later -> must cancel pending timer and latch pause
    await new Promise((r) => setTimeout(r, 10));
    bridge._handleKickedOffLine({
      kickedType: 0,
      securityKickedType: 2,
      tipsTitle: "风险提醒",
      tipsDesc: "设备存在外挂或其他软件影响QQ正常使用",
    });
    assert.equal(bridge._reloginTimer, null);

    await new Promise((r) => setTimeout(r, 60));
    assert.equal(reloginAttempts, 0);
  });

  test("schedules auto-relogin on routine kick when not paused", async (t) => {
    const { bridge, cleanup } = makeBridge({ reloginDelayMs: 20 });
    t.after(cleanup);

    let reloginAttempts = 0;
    bridge._attemptLogin = () => { reloginAttempts++; };

    bridge._handleKickedOffLine({
      kickedType: 1,
      securityKickedType: 0,
      tipsTitle: "下线通知",
      tipsDesc: "你的QQ在另一台电脑上登录",
    });

    assert.equal(bridge.offlineReason, "kicked_offline");
    await new Promise((r) => setTimeout(r, 45));
    assert.equal(reloginAttempts, 1);
  });

  test("marks silent offline on status=20 and restores identity + readiness on later recovery", async (t) => {
    const { bridge, cleanup } = makeBridge({ silentOfflineGraceMs: 25 });
    t.after(cleanup);

    bridge._onEvent({
      listenerName: "nodeIKernelProfileListener",
      eventName: "onSelfStatusChanged",
      data: { uin: "3597656306", uid: "u_test", status: 20 },
    });

    assert.equal(bridge.isOnline(), true);
    await new Promise((r) => setTimeout(r, 50));

    assert.equal(bridge.selfInfo.uin, "");
    assert.equal(bridge.sessionReady, false);
    assert.equal(bridge.isOnline(), false);
    assert.equal(bridge.offlineReason, "self_offline");

    // Late reconnect without re-login restores identity and readiness
    bridge._onEvent({
      listenerName: "nodeIKernelProfileListener",
      eventName: "onSelfStatusChanged",
      data: { uin: "3597656306", uid: "u_test", status: 10 },
    });

    assert.equal(bridge.selfInfo.uin, "3597656306");
    assert.equal(bridge.selfInfo.nickName, "喵喵");
    assert.equal(bridge.sessionReady, true);
    assert.equal(bridge.isOnline(), true);
    assert.equal(bridge.offlineReason, "");
  });

  test("restores identity before forwarding onRecvMsg after recoverable silent outage", async (t) => {
    const { bridge, cleanup } = makeBridge({ silentOfflineGraceMs: 20 });
    t.after(cleanup);

    let observedSelfIdDuringForward = "";
    bridge.setOneBotAdapter({
      pushEvent() {
        observedSelfIdDuringForward = bridge.selfInfo.uin;
      },
    });

    bridge._onEvent({
      listenerName: "nodeIKernelProfileListener",
      eventName: "onSelfStatusChanged",
      data: { uin: "3597656306", uid: "u_test", status: 20 },
    });
    await new Promise((r) => setTimeout(r, 45));
    assert.equal(bridge.selfInfo.uin, "");

    // Incoming message proves session recovered -> selfInfo restored before adapter sees it
    bridge._onEvent({
      listenerName: "nodeIKernelMsgListener",
      eventName: "onRecvMsg",
      data: [{ msgId: "1" }],
    });
    assert.equal(observedSelfIdDuringForward, "3597656306");
    assert.equal(bridge.isOnline(), true);
  });

  test("cancels status=20 grace timer on connected presence transitions such as 20 -> 30", async (t) => {
    const { bridge, cleanup } = makeBridge({ silentOfflineGraceMs: 45 });
    t.after(cleanup);

    bridge._onEvent({
      listenerName: "nodeIKernelProfileListener",
      eventName: "onSelfStatusChanged",
      data: { uin: "3597656306", uid: "u_test", status: 20 },
    });
    await new Promise((r) => setTimeout(r, 15));
    bridge._onEvent({
      listenerName: "nodeIKernelProfileListener",
      eventName: "onSelfStatusChanged",
      data: { uin: "3597656306", uid: "u_test", status: 30 },
    });
    await new Promise((r) => setTimeout(r, 55));

    assert.equal(bridge.selfInfo.uin, "3597656306");
    assert.equal(bridge.sessionReady, true);
    assert.equal(bridge.offlineReason, "");
  });

  test("MSF SSO auth error (-10003) hard-invalidates session and blocks stale _onSessionReady", (t) => {
    const { bridge, cleanup } = makeBridge();
    t.after(cleanup);

    const epochBefore = bridge._sessionEpoch;
    bridge.sessionReady = false; // simulate post-login, pre-onOpentelemetryInit window

    bridge._handleMsfSsoError(-10001, "transient");
    assert.equal(bridge.selfInfo.uin, "3597656306");

    bridge._handleMsfSsoError(-10003, "auth invalidated");
    assert.equal(bridge.selfInfo.uin, "");
    assert.equal(bridge.sessionReady, false);
    assert.equal(bridge.offlineReason, "msf_auth_invalid");

    // Stale readiness callback from the invalidated epoch must be ignored
    bridge._onSessionReady(epochBefore);
    assert.equal(bridge.sessionReady, false);
    assert.equal(bridge.offlineReason, "msf_auth_invalid");

    // Hard-invalidated session must NOT recover via onSelfStatusChanged
    bridge._onEvent({
      listenerName: "nodeIKernelProfileListener",
      eventName: "onSelfStatusChanged",
      data: { uin: "3597656306", uid: "u_test", status: 10 },
    });
    assert.equal(bridge.selfInfo.uin, "");
    assert.equal(bridge.sessionReady, false);
  });

  test("sync watchdog extends on partial onRecvMsg progress and still fires if onNtMsgSyncEnd never arrives", async (t) => {
    const { bridge, cleanup } = makeBridge({ syncStallMs: 35 });
    t.after(cleanup);

    bridge._onEvent({ listenerName: "nodeIKernelMsgListener", eventName: "onNtMsgSyncStart", data: undefined });
    await new Promise((r) => setTimeout(r, 20));
    // Partial progress extends deadline, does not disarm watchdog
    bridge._onEvent({ listenerName: "nodeIKernelMsgListener", eventName: "onRecvMsg", data: [{ msgId: "1" }] });
    await new Promise((r) => setTimeout(r, 20));
    // Still online right after the extended deadline starts
    assert.equal(bridge.isOnline(), true);

    // Silence after partial progress -> watchdog must still fire
    await new Promise((r) => setTimeout(r, 35));
    assert.equal(bridge.isOnline(), false);
    assert.equal(bridge.offlineReason, "sync_stalled");

    // Late onNtMsgSyncEnd restores readiness
    bridge._onEvent({ listenerName: "nodeIKernelMsgListener", eventName: "onNtMsgSyncEnd", data: undefined });
    assert.equal(bridge.isOnline(), true);
    assert.equal(bridge.offlineReason, "");
  });

  test("OneBot get_status and _sendHeartbeat reflect silent offline state", async (t) => {
    const { bridge, cleanup } = makeBridge({ silentOfflineGraceMs: 20 });
    t.after(cleanup);

    const adapter = Object.create(OneBotAdapter.prototype);
    adapter.bridge = bridge;
    const broadcasted = [];
    adapter._broadcast = (ev) => broadcasted.push(ev);

    // Healthy state
    assert.deepEqual(await onebotActions.get_status({}, bridge), { online: true, good: true });
    adapter._sendHeartbeat();
    assert.deepEqual(broadcasted.at(-1).status, { online: true, good: true });

    // Trigger silent offline (native bridge.session still exists!)
    bridge._onEvent({
      listenerName: "nodeIKernelProfileListener",
      eventName: "onSelfStatusChanged",
      data: { uin: "3597656306", uid: "u_test", status: 20 },
    });
    await new Promise((r) => setTimeout(r, 45));

    assert.ok(bridge.session);
    assert.deepEqual(await onebotActions.get_status({}, bridge), { online: false, good: false });
    adapter._sendHeartbeat();
    assert.deepEqual(broadcasted.at(-1).status, { online: false, good: false });
  });

  test("_getDeviceName uses DEVICE_NAME override and falls back to hostname", (t) => {
    const { bridge: b1, cleanup: c1 } = makeBridge({ deviceName: "my-workstation" });
    const { bridge: b2, cleanup: c2 } = makeBridge({ deviceName: "" });
    t.after(() => { c1(); c2(); });

    assert.equal(b1._getDeviceName(), "my-workstation");
    assert.equal(b2._getDeviceName(), os.hostname());
  });

  test("BridgeServer._handleStatus exposes session_ready, offline_reason, and isolated qrcodePath", (t) => {
    const { bridge, qrPath, cleanup } = makeBridge();
    t.after(cleanup);

    fs.writeFileSync(qrPath, Buffer.from("png-bytes"));
    bridge.sessionReady = false;
    bridge.offlineReason = "security_kick";
    bridge.selfInfo = { uin: "", uid: "", nickName: "" };

    const srv = Object.create(BridgeServer.prototype);
    srv.bridge = bridge;
    srv.port = 13000;
    srv.host = "0.0.0.0";
    srv.wsClients = new Set();

    let payload = "";
    const res = {
      writeHead() {},
      end(body) { payload = body; },
    };
    srv._handleStatus({}, res);
    const parsed = JSON.parse(payload);
    assert.equal(parsed.logged_in, false);
    assert.equal(parsed.session_ready, false);
    assert.equal(parsed.offline_reason, "security_kick");
    // A file left on disk is not a QR received by this bridge instance.
    assert.equal(parsed.qrcode_available, false);
  });
});
