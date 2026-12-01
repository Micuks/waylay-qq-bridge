"use strict";

const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Module = require("node:module");
const { Bridge, isSecurityKick } = require("../src/bridge");

// Allow running zero-dep `node --test` without `npm ci` when testing BridgeServer._handleStatus.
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

function makeBridge(extraConfig = {}) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "waylay-test-"));
  fs.writeFileSync(path.join(tmpDir, "package.json"), JSON.stringify({ version: "3.2.36-55123" }));
  const bridge = new Bridge({
    qqResourceAppDir: tmpDir,
    autoRelogin: true,
    silentOfflineGraceMs: 40,
    syncStallMs: 40,
    ...extraConfig,
  });
  bridge.selfInfo = { uin: "3597656306", uid: "u_test", nickName: "喵喵" };
  bridge.sessionReady = true;
  return { bridge, cleanup: () => fs.rmSync(tmpDir, { recursive: true, force: true }) };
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
  test("pauses auto-relogin on security kick to prevent kick loops", (t) => {
    const { bridge, cleanup } = makeBridge();
    t.after(cleanup);

    let reloginAttempts = 0;
    bridge._attemptLogin = () => { reloginAttempts++; };

    bridge._handleKickedOffLine({
      kickedType: 0,
      securityKickedType: 0,
      tipsTitle: "风险提醒",
      tipsDesc: "设备存在外挂或其他软件影响QQ正常使用",
    });

    assert.equal(bridge.selfInfo.uin, "");
    assert.equal(bridge.sessionReady, false);
    assert.equal(bridge.offlineReason, "security_kick");
    assert.equal(bridge._lastReloginAt, undefined);
    assert.equal(reloginAttempts, 0);
  });

  test("schedules auto-relogin on routine kick and enforces cooldown", (t) => {
    const { bridge, cleanup } = makeBridge();
    t.after(cleanup);

    bridge._handleKickedOffLine({
      kickedType: 1,
      securityKickedType: 0,
      tipsTitle: "下线通知",
      tipsDesc: "你的QQ在另一台电脑上登录",
    });

    assert.equal(bridge.selfInfo.uin, "");
    assert.equal(bridge.sessionReady, false);
    assert.equal(bridge.offlineReason, "kicked_offline");
    assert.ok(typeof bridge._lastReloginAt === "number");
  });

  test("marks silent offline when onSelfStatusChanged stays status=20 past grace period", async (t) => {
    const { bridge, cleanup } = makeBridge({ silentOfflineGraceMs: 30 });
    t.after(cleanup);

    bridge._onEvent({
      listenerName: "nodeIKernelProfileListener",
      eventName: "onSelfStatusChanged",
      data: { uin: "3597656306", uid: "u_test", status: 20 },
    });

    // Still online during grace period
    assert.equal(bridge.selfInfo.uin, "3597656306");
    await new Promise((r) => setTimeout(r, 60));

    assert.equal(bridge.selfInfo.uin, "");
    assert.equal(bridge.sessionReady, false);
    assert.equal(bridge.offlineReason, "self_offline");
  });

  test("cancels silent offline when status recovers to 10 within grace period", async (t) => {
    const { bridge, cleanup } = makeBridge({ silentOfflineGraceMs: 50 });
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
      data: { uin: "3597656306", uid: "u_test", status: 10 },
    });
    await new Promise((r) => setTimeout(r, 60));

    assert.equal(bridge.selfInfo.uin, "3597656306");
    assert.equal(bridge.sessionReady, true);
    assert.equal(bridge.offlineReason, "");
  });

  test("marks silent offline immediately on MSF SSO auth error (-10003/-10004)", (t) => {
    const { bridge, cleanup } = makeBridge();
    t.after(cleanup);

    bridge._handleMsfSsoError(-10001, "transient");
    assert.equal(bridge.selfInfo.uin, "3597656306");

    bridge._handleMsfSsoError(-10003, "auth invalidated");
    assert.equal(bridge.selfInfo.uin, "");
    assert.equal(bridge.sessionReady, false);
    assert.equal(bridge.offlineReason, "msf_auth_invalid");
  });

  test("marks silent offline when onNtMsgSyncStart stalls without onNtMsgSyncEnd", async (t) => {
    const { bridge, cleanup } = makeBridge({ syncStallMs: 30 });
    t.after(cleanup);

    bridge._onEvent({ listenerName: "nodeIKernelMsgListener", eventName: "onNtMsgSyncStart", data: undefined });
    await new Promise((r) => setTimeout(r, 60));

    assert.equal(bridge.selfInfo.uin, "");
    assert.equal(bridge.sessionReady, false);
    assert.equal(bridge.offlineReason, "sync_stalled");
  });

  test("clears sync stall watchdog on onNtMsgSyncEnd", async (t) => {
    const { bridge, cleanup } = makeBridge({ syncStallMs: 50 });
    t.after(cleanup);

    bridge._onEvent({ listenerName: "nodeIKernelMsgListener", eventName: "onNtMsgSyncStart", data: undefined });
    await new Promise((r) => setTimeout(r, 15));
    bridge._onEvent({ listenerName: "nodeIKernelMsgListener", eventName: "onNtMsgSyncEnd", data: undefined });
    await new Promise((r) => setTimeout(r, 60));

    assert.equal(bridge.selfInfo.uin, "3597656306");
    assert.equal(bridge.sessionReady, true);
  });

  test("_getDeviceName uses DEVICE_NAME override and falls back to hostname", (t) => {
    const { bridge: b1, cleanup: c1 } = makeBridge({ deviceName: "my-workstation" });
    const { bridge: b2, cleanup: c2 } = makeBridge({ deviceName: "" });
    t.after(() => { c1(); c2(); });

    assert.equal(b1._getDeviceName(), "my-workstation");
    assert.equal(b2._getDeviceName(), os.hostname());
  });

  test("BridgeServer._handleStatus exposes session_ready and offline_reason", (t) => {
    const { bridge, cleanup } = makeBridge();
    t.after(cleanup);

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
  });
});
