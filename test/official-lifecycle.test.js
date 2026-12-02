"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { Bridge } = require("../src/bridge");

const alice = { uin: "10001", uid: "u_alice" };
const bob = { uin: "10002", uid: "u_bob" };
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAuMB9TQw2HIAAAAASUVORK5CYII=", "base64");
const picture = { pngBase64QrcodeData: "data:image/png;base64," + png.toString("base64") };
const flush = () => new Promise(setImmediate);

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

// Move both QQ timers and wall-clock deadlines without sleeping. Native async
// operations in these tests use promises controlled by the test.
function clock(t) {
  let now = 100000;
  const timers = new Map();
  t.mock.method(Date, "now", () => now);
  t.mock.method(global, "setTimeout", (fn, ms) => {
    const timer = { unref() {} };
    timers.set(timer, { at: now + ms, fn });
    return timer;
  });
  t.mock.method(global, "clearTimeout", (timer) => timers.delete(timer));
  return async (ms) => {
    const target = now + ms;
    for (;;) {
      const due = [...timers.entries()].sort((a, b) => a[1].at - b[1].at)[0];
      if (!due || due[1].at > target) break;
      now = due[1].at;
      timers.delete(due[0]);
      due[1].fn();
      await flush();
    }
    now = target;
    await flush();
  };
}

function services(getSelfStatus) {
  const listeners = { msg: [], buddy: [], profile: [], group: [] };
  function channel(name, family) {
    const registered = listeners[name];
    return { ["addKernel" + family + "Listener"](l) { registered.push(l); return registered.length; } };
  }
  const profile = { ...channel("profile", "Profile"), getSelfStatus };
  const msg = channel("msg", "Msg");
  const buddy = { ...channel("buddy", "Buddy"), getBuddyNick: () => new Map() };
  const group = channel("group", "Group");
  const session = {
    getMsgService: () => msg, getProfileService: () => profile,
    getBuddyService: () => buddy, getGroupService: () => group,
  };
  return { listeners, profile, session, msg };
}

function fixture(t, mode = "official", config = {}) {
  const tick = clock(t);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "waylay-login-"));
  fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ version: "3.2.36" }));
  const calls = { qr: 0, quick: [], history: 0 };
  const loginListeners = [];
  const removed = [];
  const native = services();
  const login = {
    getMachineGuid: () => "machine",
    addKernelLoginListener(l) { loginListeners.push(l); return loginListeners.length - 1; },
    removeKernelLoginListener(id) { removed.push(id); },
    async getLoginList() { calls.history++; return { result: 0, LocalLoginInfoList: [] }; },
    getQRCodePicture() { calls.qr++; return true; },
    async quickLoginWithUin(uin) { calls.quick.push(uin); return { result: 0 }; },
    initConfig() {}, connect() {},
  };
  const wrapper = {
    NodeIKernelLoginService: { get: () => login },
    NodeIQQNTWrapperSession: { getNTWrapperSession: () => native.session },
    NodeIQQNTWrapperEngine: { get: () => ({ initWithDeskTopConfig() {} }) },
  };
  const bridge = new Bridge({
    mode, wrapper, qqResourceAppDir: root, qrcodePath: path.join(root, "qr.png"),
    officialBootstrapDelayMs: 10, officialPollIntervalMs: 5, officialReadyTimeoutMs: 50,
    livenessCheckIntervalMs: 0, autoRelogin: false, ...config,
  });
  bridge._getGlobalDataDir = () => root;
  bridge._getAppid = () => "1";
  t.after(() => {
    bridge._cancelLoginWork();
    bridge._clearWatchdogs();
    bridge._cancelPendingRelogin();
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { tick, bridge, native, login, wrapper, calls, loginListeners, removed };
}

test("uninitialized official login singleton times out with no listener or native startup", async (t) => {
  const { bridge, login, tick, loginListeners } = fixture(t);
  login.getMachineGuid = () => { throw new Error("not ready"); };
  login.getMsfStatus = () => 0;
  const rejected = assert.rejects(bridge.init(), /Timed out waiting for official QQ login service/);
  await tick(50);
  await rejected;
  assert.equal(bridge.canRequestQRCode(), false);
  assert.equal(loginListeners.length, 0);
});

test("official bootstrap uses the connected self and a UID mapping even when configured and saved users differ", async (t) => {
  const { bridge, login, native, calls, tick } = fixture(t, "official", { quickLoginQQ: alice.uin });
  login.getLoginList = () => { throw new Error("history is not an active identity"); };
  native.profile.getSelfStatus = () => ({ statusInfo: { status: 30, uid: bob.uid } });
  native.profile.getUinByUid = (_, uids) => {
    assert.deepEqual(uids, [bob.uid]);
    return { uinInfo: new Map([[bob.uid, bob.uin]]) };
  };
  await bridge.init();
  await tick(10);
  assert.equal(bridge.isOnline(), true);
  assert.equal(bridge.selfInfo.uin, bob.uin);
  assert.equal(bridge.selfInfo.uid, bob.uid);
  assert.equal(calls.qr, 0);
  assert.equal(calls.quick.length, 0);
});

test("a ready singleton and local history alone never publish an identity or quick-login over it", async (t) => {
  const { bridge, login, native, calls, tick } = fixture(t, "official", { quickLoginQQ: alice.uin });
  login.getLoginList = async () => ({ result: 0, LocalLoginInfoList: [alice] });
  native.profile.getSelfStatus = () => ({ status: 10 });
  await bridge.init();
  await tick(2000);
  assert.equal(bridge.isOnline(), false);
  assert.equal(bridge.selfInfo.uin, "");
  assert.deepEqual(calls.quick, []);
  assert.equal(calls.qr, 1);
  assert.equal(bridge.offlineReason, "official_identity_unavailable");
});

test("login success wins over in-flight discovery, and differing services wait for the new account", async (t) => {
  const { bridge, native, loginListeners, tick } = fixture(t);
  const earlier = deferred();
  native.profile.getSelfStatus = () => earlier.promise;
  await bridge.init();
  await tick(10);
  native.profile.getSelfStatus = () => ({ ...alice, status: 10 });
  loginListeners.at(-1).onQRCodeLoginSucceed(bob);
  earlier.resolve({ ...alice, status: 10 });
  await tick(5);
  assert.equal(bridge.isOnline(), false);
  assert.equal(bridge.canRequestQRCode(), false);
  native.profile.getSelfStatus = () => ({ ...bob, status: 10 });
  await tick(5);
  assert.equal(bridge.selfInfo.uin, bob.uin);
  assert.equal(bridge.isOnline(), true);
  const epoch = bridge._sessionEpoch;
  loginListeners.at(-1).onQRCodeLoginSucceed(bob);
  assert.equal(bridge._sessionEpoch, epoch);
  assert.equal(native.listeners.msg.length, 1);
});

test("failed core listener attachment retries the same authenticated singleton without a self getter", async (t) => {
  const { bridge, native, loginListeners, tick } = fixture(t);
  const add = native.profile.addKernelProfileListener;
  native.profile.addKernelProfileListener = () => { throw new Error("registration not ready"); };
  await bridge.init();
  loginListeners.at(-1).onQRCodeLoginSucceed(alice);
  await flush();
  assert.equal(bridge.isOnline(), false);
  native.profile.addKernelProfileListener = add;
  await tick(5);
  assert.equal(bridge.isOnline(), true);
  assert.equal(native.listeners.msg.length, 1);
  assert.equal(native.listeners.profile.length, 1);
});

test("an official attach timeout clears a staged identity and permits manual QR after a hung native getter", async (t) => {
  const { bridge, native, loginListeners, tick } = fixture(t);
  const hung = deferred();
  native.profile.getSelfStatus = () => hung.promise;
  await bridge.init();
  loginListeners.at(-1).onQRCodeLoginSucceed(alice);
  await tick(50);
  assert.equal(bridge.offlineReason, "official_attach_timeout");
  assert.equal(bridge.canRequestQRCode(), true);
  // The old lookup and the fresh observation already in progress both report
  // a different account; neither is proof that the timed-out Alice is live.
  hung.resolve({ ...bob, status: 10 });
  await flush();
  assert.equal(bridge.isOnline(), false);
  assert.equal(bridge.selfInfo.uin, "");
  assert.equal(bridge.requestQRCode(), true);
});

test("official session or account replacement immediately retires its listeners and validates the new self", async (t) => {
  const { bridge, native, wrapper, tick } = fixture(t);
  native.profile.getSelfStatus = () => ({ ...alice, status: 10 });
  await bridge.init();
  await tick(10);
  assert.equal(bridge.selfInfo.uid, alice.uid);
  const old = native.listeners.msg[0];
  const status = deferred();
  const next = services(() => status.promise);
  wrapper.NodeIQQNTWrapperSession.getNTWrapperSession = () => next.session;
  bridge._runLivenessCheck();
  assert.equal(bridge.isOnline(), false);
  assert.equal(bridge.selfInfo.uid, "");
  status.resolve({ ...bob, status: 10 });
  await flush();
  old.onKickedOffLine({ securityKickedType: 1 });
  assert.equal(bridge.selfInfo.uid, bob.uid);
  assert.equal(bridge.isOnline(), true);
  next.profile.getSelfStatus = () => ({ ...alice, status: 10 });
  bridge._runLivenessCheck();
  await flush();
  assert.equal(bridge.selfInfo.uid, alice.uid);
});

for (const mode of ["official", "standalone"]) {
  test(mode + " cancels a pending auto-login history read and delayed QR retry on a security kick", async (t) => {
    const { bridge, login, wrapper, calls, loginListeners, tick } = fixture(t, mode);
    wrapper.NodeIQQNTWrapperSession.getNTWrapperSession = () => null;
    const history = deferred();
    login.getLoginList = () => history.promise;
    await bridge.init();
    await tick(1000);
    const old = loginListeners.at(-1);
    bridge._handleKickedOffLine({ securityKickedType: 1 });
    history.resolve({ result: 0, LocalLoginInfoList: [alice] });
    old.onQRCodeSessionFailed();
    old.onQRCodeGetPicture(picture);
    old.onQRCodeLoginSucceed(alice);
    await tick(3000);
    assert.deepEqual(calls.quick, []);
    assert.equal(calls.qr, 0);
    assert.equal(bridge.hasCurrentQRCode(), false);
    assert.equal(bridge.isOnline(), false);
    assert.equal(bridge.offlineReason, "security_kick");
  });

  test(mode + " ignores a superseded native quick login and retains only the current manual QR", async (t) => {
    const { bridge, login, wrapper, calls, loginListeners, tick } = fixture(t, mode, { quickLoginQQ: alice.uin });
    wrapper.NodeIQQNTWrapperSession.getNTWrapperSession = () => null;
    const quick = deferred();
    login.quickLoginWithUin = (uin) => { calls.quick.push(uin); return quick.promise; };
    fs.writeFileSync(bridge.qrcodePath, "previous process");
    assert.equal(bridge.hasCurrentQRCode(), false);
    await bridge.init();
    await tick(2000);
    assert.deepEqual(calls.quick, [alice.uin]);
    const old = loginListeners.at(-1);
    assert.equal(bridge.requestQRCode(), true);
    assert.equal(bridge.requestQRCode(), true);
    assert.equal(calls.qr, 1);
    old.onQRCodeGetPicture(picture);
    old.onQRCodeLoginSucceed(alice);
    quick.reject(new Error("too late"));
    await flush();
    assert.equal(calls.qr, 1);
    assert.equal(bridge.selfInfo.uin, "");
    const manual = loginListeners.at(-1);
    manual.onQRCodeGetPicture(picture);
    assert.equal(bridge.hasCurrentQRCode(), true);
    assert.deepEqual(fs.readFileSync(bridge.qrcodePath), png);
    manual.onQRCodeSessionFailed();
    bridge._handleKickedOffLine({ securityKickedType: 1 });
    await tick(2000);
    assert.equal(calls.qr, 1);
    assert.equal(bridge.hasCurrentQRCode(), false);
  });
}

test("manual QR after a security kick requires a current picture and a fresh success; native quick login stays paused", async (t) => {
  const { bridge, native, loginListeners } = fixture(t);
  const observations = [];
  bridge.setServer({ broadcast() {}, pushEvent(_listener, name, data) {
    if (name === "onQRCodeLoginSucceed") observations.push(data.uin);
  } });
  await bridge.init();
  const old = loginListeners.at(-1);
  bridge._handleKickedOffLine({ securityKickedType: 1 });
  assert.throws(() => bridge.requestQuickLogin(alice.uin), /unavailable/);
  assert.equal(bridge.requestQRCode(), true);
  const manual = loginListeners.at(-1);
  manual.onQRCodeLoginSucceed(bob);
  assert.equal(bridge._autoReloginPaused, true);
  manual.onQRCodeGetPicture(picture);
  old.onQRCodeLoginSucceed(alice);
  assert.equal(bridge._autoReloginPaused, true);
  assert.deepEqual(observations, []);
  assert.equal(bridge.hasCurrentQRCode(), true);
  manual.onQRCodeLoginSucceed(bob);
  await flush();
  assert.equal(bridge._autoReloginPaused, false);
  assert.equal(bridge.isOnline(), true);
  assert.equal(bridge.selfInfo.uid, bob.uid);
  assert.deepEqual(observations, [bob.uin]);
  assert.equal(native.listeners.msg.length, 1);
  manual.onQRCodeGetPicture(picture);
  assert.equal(bridge.hasCurrentQRCode(), false);
  assert.equal(fs.existsSync(bridge.qrcodePath), false);
  assert.equal(bridge.requestQRCode(), false);
});

test("QR native failure, timeout, cancellation and duplicate requests resolve their HTTP callers", async (t) => {
  const { bridge, login, tick, calls } = fixture(t);
  await bridge.init();
  login.getQRCodePicture = () => false;
  assert.equal(bridge.requestQRCode(), false);
  const hung = deferred();
  login.getQRCodePicture = () => { calls.qr++; return hung.promise; };
  const pending = bridge.requestQRCode();
  assert.equal(bridge.requestQRCode(), pending);
  assert.equal(calls.qr, 1);
  await tick(5000);
  assert.equal(await pending, false);
  const later = bridge.requestQRCode();
  bridge._handleKickedOffLine({ securityKickedType: 1 });
  assert.equal(await later, false);
  hung.resolve(true);
  assert.equal(bridge.hasCurrentQRCode(), false);
});

test("a login singleton without a listener removal method receives one registration through QR refreshes", async (t) => {
  const { bridge, login, loginListeners } = fixture(t);
  delete login.removeKernelLoginListener;
  await bridge.init();
  assert.equal(bridge.requestQRCode(), true);
  loginListeners[0].onQRCodeGetPicture(picture);
  assert.equal(bridge.requestQRCode(), true);
  loginListeners[0].onQRCodeGetPicture(picture);
  assert.equal(loginListeners.length, 1);
  assert.equal(bridge.hasCurrentQRCode(), true);
  bridge._handleKickedOffLine({});
  loginListeners[0].onKickedOffLine({ securityKickedType: 1 });
  assert.equal(bridge._autoReloginPaused, true);
  loginListeners[0].onQRCodeLoginSucceed(alice);
  assert.equal(bridge.selfInfo.uin, "");
});

test("atomic QR publication replaces symlinks without following them, and the HTTP image belongs to this attempt", async (t) => {
  const { bridge, loginListeners } = fixture(t);
  await bridge.init();
  assert.equal(bridge.requestQRCode(), true);
  const other = path.join(path.dirname(bridge.qrcodePath), "other");
  fs.writeFileSync(other, "keep");
  fs.symlinkSync(other, bridge.qrcodePath);
  const current = loginListeners.at(-1);
  current.onQRCodeGetPicture(picture);
  assert.equal(fs.lstatSync(bridge.qrcodePath).isSymbolicLink(), false);
  assert.equal(fs.statSync(bridge.qrcodePath).mode & 0o777, 0o600);
  assert.equal(fs.readFileSync(other, "utf8"), "keep");
  fs.chmodSync(bridge.qrcodePath, 0o644);
  current.onQRCodeGetPicture(picture);
  assert.equal(fs.statSync(bridge.qrcodePath).mode & 0o777, 0o600);
  fs.writeFileSync(bridge.qrcodePath, "external replacement");
  assert.deepEqual(bridge.getCurrentQRCode(), png);
  assert.equal(bridge.requestQRCode(), true);
  assert.equal(bridge.getCurrentQRCode(), null);
});

test("a synchronous valid QR callback wins when the native method returns a never-settling promise", async (t) => {
  const { bridge, login, loginListeners, tick } = fixture(t);
  await bridge.init();
  login.getQRCodePicture = () => {
    loginListeners.at(-1).onQRCodeGetPicture(picture);
    return new Promise(() => {});
  };
  assert.equal(await bridge.requestQRCode(), true);
  await tick(6000);
  assert.deepEqual(bridge.getCurrentQRCode(), png);
  assert.equal(bridge.hasCurrentQRCode(), true);
});

test("late official confirmation recovers a timed-out attach without another native quick-login or QR", async (t) => {
  const { bridge, native, calls, loginListeners, tick } = fixture(t);
  native.profile.getSelfStatus = () => ({ ...alice, status: 10 });
  await bridge.init();
  const old = loginListeners.at(-1);
  old.onQRCodeLoginSucceed(bob);
  await tick(120);
  assert.equal(bridge.offlineReason, "official_attach_timeout");
  assert.equal(bridge.selfInfo.uin, "");
  assert.deepEqual(calls.quick, []);
  assert.equal(calls.qr, 0);
  native.profile.getSelfStatus = () => ({ ...bob, status: 10 });
  old.onQRCodeLoginSucceed(alice);
  const current = loginListeners.at(-1);
  current.onQRCodeLoginSucceed(bob);
  await flush();
  assert.equal(bridge.selfInfo.uin, bob.uin);
  assert.equal(bridge.isOnline(), true);
});

test("the official client's own confirmed login supersedes the automatic quick-login candidate", async (t) => {
  const { bridge, loginListeners, wrapper, native, calls, tick } = fixture(t, "official", { quickLoginQQ: alice.uin });
  wrapper.NodeIQQNTWrapperSession.getNTWrapperSession = () => null;
  await bridge.init();
  await tick(10);
  native.profile.getSelfStatus = () => ({ ...bob, status: 10 });
  wrapper.NodeIQQNTWrapperSession.getNTWrapperSession = () => native.session;
  loginListeners.at(-1).onQRCodeLoginSucceed(bob);
  await tick(1000);
  assert.equal(bridge.selfInfo.uid, bob.uid);
  assert.deepEqual(calls.quick, []);
});

test("an explicit official logout stays offline until a new confirmed login, even with auto-relogin enabled", async (t) => {
  const { bridge, native, loginListeners, calls, tick } = fixture(t, "official", { autoRelogin: true });
  native.profile.getSelfStatus = () => ({ ...alice, status: 10 });
  await bridge.init();
  await tick(10);
  const old = loginListeners.at(-1);
  old.onLogoutSucceed();
  await tick(90000);
  assert.equal(bridge.offlineReason, "logged_out");
  assert.equal(bridge.isOnline(), false);
  assert.equal(calls.qr, 0);
  assert.deepEqual(calls.quick, []);
  old.onQRCodeLoginSucceed(alice);
  assert.equal(bridge.isOnline(), false);
  native.profile.getSelfStatus = () => ({ ...bob, status: 10 });
  loginListeners.at(-1).onQRCodeLoginSucceed(bob);
  await flush();
  assert.equal(bridge.selfInfo.uin, bob.uin);
});

test("official self-status checks use the same presence grace and recovery as native events", async (t) => {
  const { bridge, native, tick } = fixture(t, "official", { silentOfflineGraceMs: 20 });
  let status = 10;
  native.profile.getSelfStatus = () => ({ ...alice, status });
  await bridge.init();
  await tick(10);
  status = 20;
  bridge._runLivenessCheck();
  await flush();
  assert.equal(bridge.isOnline(), true);
  await tick(21);
  assert.equal(bridge.offlineReason, "self_offline");
  status = 10;
  bridge._runLivenessCheck();
  await flush();
  assert.equal(bridge.isOnline(), true);
});

test("raw quick login observes only the requested account and returns the native result, and unsupported explicit UIN never chooses history", async (t) => {
  const { bridge, login, calls, loginListeners, tick } = fixture(t, "standalone", { quickLoginQQ: "invalid" });
  login.getLoginList = () => ({ result: 0, LocalLoginInfoList: [alice] });
  await bridge.init();
  await tick(2000);
  assert.equal(calls.qr, 1);
  assert.deepEqual(calls.quick, []);
  const result = { result: "17" };
  login.quickLoginWithUin = () => result;
  assert.equal(await bridge.requestQuickLogin(bob.uin), result);
  loginListeners.at(-1).onQRCodeLoginSucceed(alice);
  assert.equal(bridge.selfInfo.uin, "");
  assert.throws(() => bridge.requestQuickLogin({}), /unavailable/);
});

for (const recovery of ["disabled", "delay", "cooldown"]) {
  test("official QQ can reauthenticate while bridge recovery is " + recovery, async (t) => {
    const { bridge, loginListeners, native, calls, tick } = fixture(t, "official", {
      autoRelogin: recovery !== "disabled", reloginDelayMs: 1000,
    });
    native.profile.getSelfStatus = () => ({ ...alice, status: 10 });
    await bridge.init();
    await tick(10);
    const stale = loginListeners.at(-1);
    if (recovery === "cooldown") bridge._lastReloginAt = performance.now();
    if (recovery === "delay") bridge._handleMsfSsoError(-10003);
    else bridge._handleKickedOffLine({ kickedType: 1 });
    const passive = loginListeners.at(-1);
    assert.notEqual(passive, stale);
    assert.equal(Boolean(bridge._reloginTimer), recovery === "delay");
    stale.onQRCodeLoginSucceed(alice);
    passive.onQRCodeSessionFailed();
    await tick(500);
    assert.equal(bridge.selfInfo.uin, "");
    assert.equal(bridge.isOnline(), false);
    assert.equal(calls.qr, 0);
    assert.deepEqual(calls.quick, []);
    // No self getter on this version. A new success on the current official
    // listener can confirm recovery on the same services and account.
    delete native.profile.getSelfStatus;
    passive.onQRCodeLoginSucceed(alice);
    await flush();
    assert.equal(bridge.selfInfo.uin, alice.uin);
    assert.equal(bridge.isOnline(), true);
    assert.equal(bridge._reloginTimer, null);
    stale.onKickedOffLine({ securityKickedType: 1 });
    await tick(1500);
    assert.equal(bridge._autoReloginPaused, false);
    assert.equal(calls.qr, 0);
    assert.deepEqual(calls.quick, []);
  });
}

test("native account switch retires login callbacks and preserves the new account on late results", async (t) => {
  const { bridge, native, loginListeners, tick } = fixture(t);
  native.profile.getSelfStatus = () => ({ ...alice, status: 10 });
  await bridge.init();
  await tick(10);
  const aliceMonitor = loginListeners.at(-1);
  native.profile.getSelfStatus = () => ({ ...bob, status: 10 });
  aliceMonitor.onQRCodeLoginSucceed(bob);
  await flush();
  const epoch = bridge._sessionEpoch;
  aliceMonitor.onKickedOffLine({ securityKickedType: 1 });
  aliceMonitor.onQRCodeLoginSucceed(alice);
  assert.equal(bridge._sessionEpoch, epoch);
  assert.equal(bridge.selfInfo.uid, bob.uid);
  assert.equal(bridge.isOnline(), true);
  assert.equal(bridge._autoReloginPaused, false);
});

for (const autoRelogin of [true, false]) {
  test("official recovery rediscovers an unavailable login singleton with auto-relogin " + autoRelogin, async (t) => {
    const { bridge, native, wrapper, login, loginListeners, calls, tick } = fixture(t, "official", {
      autoRelogin, reloginDelayMs: 25,
    });
    native.profile.getSelfStatus = () => ({ ...alice, status: 10 });
    await bridge.init();
    await tick(10);
    const previous = loginListeners.at(-1);
    let current = null;
    wrapper.NodeIKernelLoginService.get = () => current;
    bridge._handleMsfSsoError(-10003);
    assert.equal(bridge.canRequestQRCode(), false);
    await tick(50);
    current = { ...login, isNull: () => true };
    await tick(5);
    assert.equal(bridge.requestQRCode(), false);
    current = { ...login, addKernelLoginListener: () => -1 };
    await tick(5);
    current = { ...login };
    await tick(5);
    assert.equal(bridge.canRequestQRCode(), true);
    assert.equal(Boolean(bridge._reloginTimer), autoRelogin);
    previous.onQRCodeLoginSucceed(alice);
    assert.equal(bridge.isOnline(), false);
    native.profile.getSelfStatus = () => ({ ...bob, status: 10 });
    loginListeners.at(-1).onQRCodeLoginSucceed(bob);
    await tick(50);
    assert.equal(bridge.selfInfo.uid, bob.uid);
    assert.equal(bridge.isOnline(), true);
    assert.equal(bridge._officialLoginPollTimer, null);
    assert.equal(calls.qr, 0);
    assert.deepEqual(calls.quick, []);
  });
}

test("security kick cancels singleton rediscovery; manual QR remains available when QQ returns", async (t) => {
  const { bridge, native, wrapper, login, loginListeners, calls, tick } = fixture(t, "official", { autoRelogin: true });
  native.profile.getSelfStatus = () => ({ ...alice, status: 10 });
  await bridge.init();
  await tick(10);
  const retired = loginListeners.at(-1);
  wrapper.NodeIKernelLoginService.get = () => null;
  bridge._handleKickedOffLine({});
  retired.onKickedOffLine({ securityKickedType: 1 });
  assert.equal(bridge._officialLoginPollTimer, null);
  const observed = loginListeners.length;
  wrapper.NodeIKernelLoginService.get = () => login;
  await tick(10000);
  assert.equal(loginListeners.length, observed);
  assert.equal(bridge.offlineReason, "security_kick");
  assert.deepEqual([calls.qr, calls.history], [0, 0]);
  assert.equal(bridge.requestQRCode(), true);
  loginListeners.at(-1).onQRCodeGetPicture(picture);
  loginListeners.at(-1).onQRCodeLoginSucceed(alice);
  await flush();
  assert.equal(bridge.isOnline(), true);
});

test("a passive official observer follows singleton replacements without issuing login", async (t) => {
  const { bridge, native, wrapper, login, loginListeners, calls, tick } = fixture(t);
  native.profile.getSelfStatus = () => ({ ...alice, status: 10 });
  await bridge.init();
  await tick(10);
  loginListeners.at(-1).onLogoutSucceed();
  const retired = loginListeners.at(-1);
  const next = { ...login };
  wrapper.NodeIKernelLoginService.get = () => next;
  retired.onQRCodeLoginSucceed(alice);
  assert.equal(bridge.isOnline(), false);
  await tick(1000);
  assert.notEqual(loginListeners.at(-1), retired);
  loginListeners.at(-1).onQRCodeLoginSucceed(alice);
  await flush();
  assert.equal(bridge.isOnline(), true);
  assert.deepEqual([calls.qr, calls.history], [0, 0]);
});

test("retired add-only login singletons cannot publish a QR and reuse their existing relay when they return", async (t) => {
  const { bridge, wrapper, login, loginListeners } = fixture(t);
  delete login.removeKernelLoginListener;
  await bridge.init();
  assert.equal(bridge.requestQRCode(), true);
  const a = loginListeners[0];
  a.onQRCodeGetPicture(picture);
  assert.deepEqual(bridge.getCurrentQRCode(), png);
  const next = { ...login };
  wrapper.NodeIKernelLoginService.get = () => next;
  assert.equal(bridge.getCurrentQRCode(), null);
  a.onQRCodeLoginSucceed(alice);
  assert.equal(bridge.selfInfo.uin, "");
  assert.equal(bridge.requestQRCode(), true);
  wrapper.NodeIKernelLoginService.get = () => login;
  assert.equal(bridge.requestQRCode(), true);
  assert.equal(loginListeners.length, 2);
  loginListeners[1].onQRCodeGetPicture(picture);
  assert.equal(bridge.getCurrentQRCode(), null);
  a.onQRCodeGetPicture(picture);
  assert.deepEqual(bridge.getCurrentQRCode(), png);
});

test("standalone init failure invalidates only its own epoch and leaves manual recovery available", async (t) => {
  const { bridge, loginListeners } = fixture(t, "standalone");
  await bridge.init();
  const pending = deferred();
  bridge._initSession = () => pending.promise;
  loginListeners.at(-1).onQRCodeLoginSucceed(alice);
  bridge._initSession = async () => { throw new Error("cannot initialize Bob"); };
  loginListeners.at(-1).onQRCodeLoginSucceed(bob);
  await flush();
  assert.equal(bridge.offlineReason, "session_init_failed");
  assert.equal(bridge.canRequestQRCode(), true);
  const epoch = bridge._sessionEpoch;
  pending.reject(new Error("old attempt"));
  await flush();
  assert.equal(bridge._sessionEpoch, epoch);
  assert.equal(bridge.canRequestQRCode(), true);
});

test("nonzero native login-list result and thrown quick login each fall back to one usable QR", async (t) => {
  const { bridge, login, calls, tick } = fixture(t, "standalone", { quickLoginQQ: " 10002 " });
  login.getLoginList = () => ({ result: "99", LocalLoginInfoList: [alice] });
  login.quickLoginWithUin = (uin) => { calls.quick.push(uin); throw new Error("not eligible"); };
  await bridge.init();
  await tick(2000);
  assert.deepEqual(calls.quick, [bob.uin]);
  assert.equal(calls.qr, 1);
});

test("fresh JS handles for an add-only login singleton reuse the callback relay across a hard invalidation", async (t) => {
  const { bridge, login, wrapper, native, loginListeners, tick } = fixture(t);
  delete login.removeKernelLoginListener;
  wrapper.NodeIKernelLoginService.get = () => ({ ...login });
  native.profile.getSelfStatus = () => ({ ...alice, status: 10 });
  await bridge.init();
  await tick(10);
  assert.equal(loginListeners.length, 1);
  bridge._handleKickedOffLine({ kickedType: 1 });
  loginListeners[0].onQRCodeLoginSucceed(alice);
  await flush();
  assert.equal(bridge.isOnline(), true);
  assert.equal(loginListeners.length, 1);
});

test("a hung active self-status read permits a newer observation without late account rollback", async (t) => {
  const { bridge, native, tick } = fixture(t);
  native.profile.getSelfStatus = () => ({ ...alice, status: 10 });
  await bridge.init();
  await tick(10);
  const stuck = deferred();
  native.profile.getSelfStatus = () => stuck.promise;
  bridge._runLivenessCheck();
  await tick(51);
  native.profile.getSelfStatus = () => ({ ...bob, status: 10 });
  bridge._runLivenessCheck();
  await flush();
  assert.equal(bridge.selfInfo.uid, bob.uid);
  stuck.resolve({ ...alice, status: 10 });
  await flush();
  assert.equal(bridge.selfInfo.uid, bob.uid);
});

test("official mode ignores pre-attach onLogoutSucceed during login-window to main-session handoff", async (t) => {
  const { bridge, native, loginListeners, tick } = fixture(t);
  native.ready = false;
  await bridge.init();

  // Official QQ emits onQRCodeLoginSucceed and immediately fires onLogoutSucceed
  // while closing the login window before the nt_1 session services initialize.
  loginListeners.at(-1).onQRCodeLoginSucceed(alice);
  loginListeners.at(-1).onLogoutSucceed();
  assert.equal(bridge.offlineReason, "");
  assert.equal(bridge.selfInfo.uin, alice.uin);

  // Once official QQ brings up session services, Waylay attaches cleanly.
  native.ready = true;
  native.profile.getSelfStatus = () => ({ ...alice, status: 10 });
  await tick(20);
  assert.equal(bridge.isOnline(), true);
  assert.equal(bridge.selfInfo.uin, alice.uin);

  // A subsequent onLogoutSucceed after session attachment still signs out properly.
  loginListeners.at(-1).onLogoutSucceed();
  assert.equal(bridge.isOnline(), false);
  assert.equal(bridge.offlineReason, "logged_out");
});

