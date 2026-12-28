"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const Module = require("node:module");
const { EventEmitter } = require("node:events");
const { Bridge } = require("../src/bridge");
const { parseConfig } = require("../src/index");
const { runAction, fetchMemberPage } = require("../src/adapter-session");

const originalLoad = Module._load;
Module._load = function (name, ...args) {
  if (name === "ws") {
    try { return originalLoad.call(this, name, ...args); }
    catch { return { WebSocketServer: class {}, WebSocket: { OPEN: 1 } }; }
  }
  return originalLoad.call(this, name, ...args);
};
const { OneBotAdapter } = require("../src/onebot/adapter");
const { MilkyAdapter } = require("../src/milky/adapter");
Module._load = originalLoad;

function signedIn(t, mode = "standalone") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "waylay-owner-"));
  const bridge = new Bridge({ mode, qqResourceAppDir: path.resolve(__dirname, ".."),
    qrcodePath: path.join(dir, "qr.png"), autoRelogin: false, livenessCheckIntervalMs: 0 });
  bridge.selfInfo = { uin: "10001", uid: "u_first", nickName: "" };
  bridge._sessionIdentity = { ...bridge.selfInfo };
  bridge._getGlobalDataDir = () => dir;
  bridge._sessionEpoch = 1;
  t.after(() => {
    bridge._clearWatchdogs();
    bridge._cancelPendingRelogin();
    bridge._detachSessionListeners();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return bridge;
}

function kernel() {
  const added = [];
  const removed = [];
  const services = {};
  const session = {};
  for (const name of ["Msg", "Buddy", "Profile", "Group"]) {
    services[name] = {
      ["addKernel" + name + "Listener"](listener) {
        added.push({ name, listener });
        return added.length - 1; // zero is also a valid native removal handle
      },
      ["removeKernel" + name + "Listener"](handle) { removed.push(handle); },
    };
    session["get" + name + "Service"] = () => services[name];
  }
  return { services, added, removed, session };
}

test("timers accept zero and reject partial, negative and overflowing environment values", () => {
  const valid = parseConfig(["--mode=desktop"], { WAYLAY_MODE: "standalone",
    LIVENESS_CHECK_INTERVAL_MS: "0", LIVENESS_FAIL_THRESHOLD: "0", MSF_DISCONNECT_GRACE_MS: "1" });
  assert.equal(valid.mode, "desktop");
  assert.equal(valid.livenessCheckIntervalMs, 0);
  assert.equal(valid.livenessFailThreshold, 1);
  assert.equal(valid.msfDisconnectGraceMs, 1);
  for (const value of ["", "-1", "1e3", "0.1", "2s", "2147483648", "Infinity"]) {
    const cfg = parseConfig([], { WAYLAY_MODE: "DESKTOP", LIVENESS_CHECK_INTERVAL_MS: value,
      LIVENESS_FAIL_THRESHOLD: value, MSF_DISCONNECT_GRACE_MS: value });
    assert.deepEqual([cfg.mode, cfg.livenessCheckIntervalMs, cfg.livenessFailThreshold, cfg.msfDisconnectGraceMs],
      ["desktop", 30000, 2, 60000]);
  }
});

test("standalone retries a partial registration once and announces only a usable session", (t) => {
  const bridge = signedIn(t);
  const { session, services, added, removed } = kernel();
  bridge.session = session;
  const updates = [];
  const online = [];
  let samples = 0;
  session.onLine = (state) => online.push(state);
  session.getMSFService = () => ({ getMsfStatus: () => { samples++; return 1; } });
  bridge.setServer({ broadcast: (data) => updates.push(data), pushEvent() {} });
  const original = services.Profile.addKernelProfileListener;
  services.Profile.addKernelProfileListener = () => { throw new Error("still starting"); };

  assert.equal(bridge._onSessionReady(1), false);
  assert.equal(bridge.isOnline(), false);
  assert.deepEqual(added.map((x) => x.name), ["Msg", "Buddy"]);
  const retry = bridge._readyRetryTimer;
  assert.ok(retry);
  assert.equal(bridge._onSessionReady(1), false);
  assert.equal(bridge._readyRetryTimer, retry);
  assert.equal(updates.length, 0);
  for (const rejected of [false, -1]) {
    services.Profile.addKernelProfileListener = () => rejected;
    assert.equal(bridge._onSessionReady(1), false);
    assert.equal(bridge.isOnline(), false);
    assert.equal(bridge._readyRetryTimer, retry);
  }

  services.Profile.addKernelProfileListener = original;
  assert.equal(bridge._onSessionReady(1), true);
  assert.equal(bridge._onSessionReady(1), true);
  assert.equal(bridge._readyRetryTimer, null);
  assert.equal(bridge.isOnline(), true);
  assert.deepEqual(added.map((x) => x.name), ["Msg", "Buddy", "Profile", "Group"]);
  assert.deepEqual(online, [true]);
  assert.equal(samples, 0);
  assert.equal(updates.length, 1);

  bridge._handleKickedOffLine({ kickedType: 1 });
  assert.deepEqual(online, [true, false]);
  assert.equal(bridge.session, null);
  assert.deepEqual(removed.filter(Number.isInteger), [0, 1, 2, 3]);
  assert.equal(bridge._onSessionReady(1), false);
});

test("kick inside a native listener registration cannot finish bringing a dead session online", (t) => {
  const bridge = signedIn(t);
  const { session, services, removed } = kernel();
  bridge.session = session;
  services.Msg.addKernelMsgListener = (listener) => {
    listener.onKickedOffLine({ securityKickedType: 1 });
    return 42;
  };
  assert.equal(bridge._onSessionReady(1), false);
  assert.equal(bridge._readyRetryTimer, null);
  assert.equal(bridge.offlineReason, "security_kick");
  assert.equal(bridge.session, null);
  assert.deepEqual(removed, [42]);
});

test("service identity checks support fresh native facades and add-only service reuse", (t) => {
  const bridge = signedIn(t, "desktop");
  const { session, services, added } = kernel();
  delete services.Msg.removeKernelMsgListener;
  delete services.Buddy.removeKernelBuddyListener;
  session.getBuddyService = () => ({ ...services.Buddy });
  bridge.session = session;
  assert.equal(bridge._onSessionReady(1), true);
  assert.equal(bridge._sessionListenersMatch(session), true);
  const msgListener = added.find((item) => item.name === "Msg").listener;
  const queued = msgListener.onKickedOffLine;
  const previousGroup = services.Group;
  services.Group = { ...previousGroup };
  assert.equal(bridge._sessionListenersMatch(session), false);
  bridge._handleKickedOffLine({ kickedType: 1 });

  bridge._sessionEpoch++;
  bridge.selfInfo = { uin: "20002", uid: "u_second", nickName: "" };
  bridge._sessionIdentity = { ...bridge.selfInfo };
  bridge.session = session;
  assert.equal(bridge._onSessionReady(bridge._sessionEpoch), true);
  assert.equal(added.filter((item) => item.name === "Msg").length, 1);
  assert.equal(added.filter((item) => item.name === "Buddy").length, 1);
  queued({ securityKickedType: 1 });
  assert.equal(bridge.isOnline(), true);
  msgListener.onKickedOffLine({ securityKickedType: 1 });
  assert.equal(bridge.offlineReason, "security_kick");
});

test("standalone invalidation during async native init never starts the retired handles", async (t) => {
  const bridge = signedIn(t);
  const { session } = kernel();
  let finish, depends, listener;
  let starts = 0, stops = 0;
  session.init = (_cfg, callbacks, _dispatcher, l) => {
    depends = callbacks;
    listener = l;
    return new Promise((resolve) => { finish = resolve; });
  };
  bridge.profile = { session: { mode: "startup-session", wrapperName: "nt_1" }, appid: {} };
  bridge.wrapper = {
    NodeIQQNTStartupSessionWrapper: { create: () => ({ start() { starts++; }, stop() { stops++; } }) },
    NodeIQQNTWrapperSession: { getNTWrapperSession: () => session },
  };
  bridge.loginService = { getMachineGuid: () => "a".repeat(32) };
  const creating = bridge._initSession("10001", "u_first", 1);
  depends.onMSFSsoError(-10003, "auth");
  finish();
  await creating;
  assert.equal(bridge.session, null);
  assert.equal(starts, 0);
  assert.equal(stops, 1);
  assert.equal(bridge.offlineReason, "msf_auth_invalid");

  bridge._sessionEpoch++;
  bridge.session = session;
  bridge.sessionReady = true;
  bridge.offlineReason = "";
  bridge.selfInfo = { uin: "20002", uid: "u_second", nickName: "" };
  bridge._sessionIdentity = { ...bridge.selfInfo };
  depends.onMSFStatusChange(2);
  depends.onMSFSsoError(-10004, "old callback");
  listener.onOpentelemetryInit({ is_init: true });
  assert.equal(bridge.isOnline(), true);
  assert.equal(bridge._attachedSession, null);
  assert.equal(bridge._msfDisconnectTimer, null);
});

test("legacy bridge RPC uses the current login flow and requires a ready session for kernel calls", async (t) => {
  const bridge = signedIn(t);
  let requests = 0;
  bridge.requestQRCode = () => { requests++; return true; };
  bridge.requestQuickLogin = (uin) => ({ uin });
  await bridge.handleCall("loginService.getQRCodePicture", []);
  assert.equal(requests, 1);
  assert.deepEqual(await bridge.handleCall("loginService.quickLoginWithUin", ["10001"]), { uin: "10001" });
  bridge.session = { getMsgService: () => ({ ping: (n) => n }) };
  for (const func of ["wrapperSession.getMsgService().ping", "getMsgService().ping"]) {
    await assert.rejects(bridge.handleCall(func, [4]), /Session not ready/);
  }
  await assert.rejects(bridge.handleSendPB("ping", ""), /Session not ready/);
  bridge.sessionReady = true;
  assert.equal(await bridge.handleCall("wrapperSession.getMsgService().ping", [4]), 4);
  await assert.rejects(bridge.handleCall("wrapperSession.toString", []), /Method not found/);
});

for (const Adapter of [OneBotAdapter, MilkyAdapter]) {
  test(Adapter.name + " retires caches, waiters, and preloads without reusing message IDs", async (t) => {
    const bridge = signedIn(t);
    const { session, services } = kernel();
    bridge.session = session;
    bridge.sessionReady = true;
    const adapter = new Adapter({}, bridge);
    const old = adapter.eventTranslator;
    const issue = (translator, ntId) => Adapter === OneBotAdapter ?
      translator.createShortId(ntId) : translator.createSeq(ntId);
    const first = issue(old, "old-message");
    old.recordUinUid("99", "u_secret");
    const waiter = old.waitForSendMsg({ chatType: 1, peerUid: "abc" });
    const fileWait = old.waitForGroupFileInfo?.("req");
    const profileWait = old.waitForProfile?.("u_test");
    old._groupList.set("g1", { groupCode: "g1" });
    old._groupList.set("g2", { groupCode: "g2" });
    const released = [], attempted = [];
    let rejectPage;
    services.Group.createMemberListScene = (group) => { attempted.push(group); return 0; };
    services.Group.destroyMemberListScene = (scene) => released.push(scene);
    services.Group.getNextMemberList = () => new Promise((_, reject) => { rejectPage = reject; });
    adapter.memberPreload.schedule();
    const timer = adapter.memberPreload.timer;
    assert.ok(timer);
    adapter.notifyLogin();
    assert.equal(adapter.memberPreload.timer, timer);
    const preload = adapter.memberPreload.load(old);
    const action = runAction(adapter, async (_params, ctx) => {
      await waiter.promise;
      return ctx.session.getGroupService();
    }, {});
    bridge._sessionEpoch++;
    adapter.resetSession();
    rejectPage(new Error("session stopped"));
    await preload;
    await assert.rejects(action, /Session/);
    assert.equal(await waiter.promise, null);
    if (fileWait) assert.equal(await fileWait, null);
    if (profileWait) assert.equal(await profileWait, null);
    assert.deepEqual(released, [0]);
    assert.deepEqual(attempted, ["g1"]);
    assert.equal(adapter.memberPreload.timer, null);
    assert.equal(adapter.eventTranslator.getUidByUin("99"), undefined);
    assert.ok(issue(adapter.eventTranslator, "new-message") > first);
  });
}

test("OneBot profile lookup timers only expire their own caller", async () => {
  const adapter = new OneBotAdapter({}, {});
  const translator = adapter.eventTranslator;
  const first = translator.waitForProfile("u_1", 5);
  const second = translator.waitForProfile("u_1", 500);
  await assert.rejects(first, /timeout/);
  translator.translate("nodeIKernelProfileListener", "onProfileSimpleChanged", new Map([["u_1", { nick: "QQ" }]]));
  assert.deepEqual(await second, { nick: "QQ" });
});

test("invalid OneBot frames and file encodings leave the adapter available", async () => {
  const adapter = new OneBotAdapter({}, {});
  await adapter._handleMessage({}, "null");
  const response = { writeHead(code) { this.code = code; }, end() {} };
  await adapter._serveFile({ url: "/file/%" }, response);
  assert.equal(response.code, 400);
  assert.equal((await adapter._handleAction("toString", {})).retcode, 1404);
});

test("Milky retains an SSE client until its response stream closes", () => {
  const adapter = new MilkyAdapter({}, {});
  const req = new EventEmitter();
  const res = Object.assign(new EventEmitter(), { writeHead() {}, write() {} });
  adapter._handleSSE(req, res);
  req.emit("close");
  assert.equal(adapter.sseClients.size, 1);
  res.emit("close");
  assert.equal(adapter.sseClients.size, 0);
});

test("standalone rebinds replaced services and ignores queued callbacks from the retired registration", (t) => {
  const bridge = signedIn(t);
  const { session, services, added } = kernel();
  bridge.session = session;
  assert.equal(bridge._onSessionReady(1), true);
  const oldListener = added.find((item) => item.name === "Msg").listener;
  const originalMsg = services.Msg;
  services.Msg = null;
  assert.equal(bridge._runLivenessCheck(), false);
  assert.equal(bridge._runLivenessCheck(), false);
  assert.equal(bridge.offlineReason, "liveness_probe_failed");
  services.Msg = { ...originalMsg };
  assert.equal(bridge._runLivenessCheck(), true);
  assert.equal(bridge.isOnline(), true);
  oldListener.onKickedOffLine({ securityKickedType: 2 });
  assert.equal(bridge.isOnline(), true);
  const msgs = added.filter((item) => item.name === "Msg");
  assert.equal(msgs.length, 2);
  msgs[1].listener.onKickedOffLine({ securityKickedType: 2 });
  assert.equal(bridge.offlineReason, "security_kick");
});

test("both protocols keep the account ID on a recoverable outage and drop it on a hard logout", (t) => {
  const bridge = signedIn(t);
  bridge.session = kernel().session;
  assert.equal(bridge._onSessionReady(1), true);
  const onebot = new OneBotAdapter({}, bridge);
  const milky = new MilkyAdapter({}, bridge);
  const heartbeats = [];
  onebot._broadcast = (event) => heartbeats.push(event);
  bridge._markSilentOffline("msf_disconnected", "test");
  bridge._markSilentOffline("sync_stalled", "test");
  bridge._onEvent({ listenerName: "nodeIKernelMsgListener", eventName: "onRecvMsg", data: [{ msgId: "1" }] });
  assert.equal(bridge.offlineReason, "msf_disconnected");
  onebot._sendHeartbeat();
  assert.deepEqual(heartbeats[0].status, { online: false, good: false });
  assert.equal(heartbeats[0].self_id, 10001);
  assert.equal(onebot.eventTranslator.selfId, 10001);
  assert.equal(milky.eventTranslator.selfId, "10001");
  bridge._handleKickedOffLine({ securityKickedType: 1 });
  assert.equal(onebot.eventTranslator.selfId, 0);
  assert.equal(milky.eventTranslator.selfId, "0");
});

test("release metadata and deployment entry points carry the configured mode and timer settings", () => {
  const root = path.resolve(__dirname, "..");
  const manifest = require("../package.json");
  const lock = require("../package-lock.json");
  assert.equal(lock.version, manifest.version);
  assert.equal(lock.packages[""].version, manifest.version);
  assert.deepEqual(lock.packages[""].dependencies, manifest.dependencies);
  const compose = fs.readFileSync(path.join(root, "docker-compose.yml"), "utf8");
  const args = ["WAYLAY_MODE", "AUTO_RELOGIN", "LIVENESS_CHECK_INTERVAL_MS",
    "LIVENESS_FAIL_THRESHOLD", "MSF_DISCONNECT_GRACE_MS"];
  for (const key of args) assert.ok(compose.includes(key + "=${" + key + ":-"));
  const startup = fs.readFileSync(path.join(root, "startup.sh"), "utf8");
  assert.match(startup, /exec dbus-run-session [^]*"\$@"\s*$/);
  const install = fs.readFileSync(path.join(root, "install.sh"), "utf8");
  assert.match(install, /Environment=WAYLAY_DIR=\./);
  assert.match(install, /WorkingDirectory=\$\{install_path/);
  assert.match(install, /ExecStart=\/usr\/bin\/xvfb-run [^\n]*\/usr\/bin\/dbus-run-session \/opt\/QQ\/qq/);
});

test("standalone readiness timeout releases staging handles and permits manual QR", async (t) => {
  const bridge = signedIn(t);
  const { session } = kernel();
  let readyListener, starts = 0, stops = 0;
  bridge.config.sessionReadyTimeoutMs = 10;
  bridge.profile = { session: { mode: "startup-session" }, appid: {} };
  bridge.wrapper = {
    NodeIQQNTStartupSessionWrapper: { create: () => ({ start() { starts++; }, stop() { stops++; } }) },
    NodeIQQNTWrapperSession: { getNTWrapperSession: () => session },
  };
  bridge.loginService = { getMachineGuid: () => "a".repeat(32), getQRCodePicture() {} };
  session.init = (_cfg, _callbacks, _dispatcher, listener) => { readyListener = listener; };
  await bridge._initSession("10001", "u_first", 1);
  assert.equal(starts, 1);
  assert.equal(bridge.canRequestQRCode(), false);
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(stops, 1);
  assert.equal(bridge._sessionInitTimer, null);
  assert.equal(bridge.offlineReason, "session_init_failed");
  readyListener.onOpentelemetryInit({ is_init: true });
  assert.equal(bridge.isOnline(), false);
  assert.equal(bridge.canRequestQRCode(), true);
});

test("OneBot removes only the failed native profile request, including synchronous errors", async () => {
  const translator = new OneBotAdapter({}, {}).eventTranslator;
  const success = translator.waitForProfile("u_same", 500);
  await assert.rejects(translator.waitForProfile("u_same", 500, () => { throw Error("sync failure"); }), /sync failure/);
  await assert.rejects(translator.waitForProfile("u_same", 500, () => Promise.reject(Error("async failure"))), /async failure/);
  translator.translate("nodeIKernelProfileListener", "onProfileSimpleChanged", new Map([["u_same", { nick: "QQ" }]]));
  assert.deepEqual(await success, { nick: "QQ" });
  assert.equal(translator._pendingProfileReqs.size, 0);
});

test("late asynchronous bridge calls cannot return a replacement account's result", async (t) => {
  const bridge = signedIn(t);
  let finish;
  bridge.session = { lookup: () => new Promise((resolve) => { finish = resolve; }) };
  bridge.sessionReady = true;
  const result = bridge.handleCall("wrapperSession.lookup", []);
  bridge._sessionEpoch++;
  finish("old result");
  await assert.rejects(result, /Session changed/);
  bridge.session.getMsgService = () => ({ sendSsoCmdReqByContend: () => Promise.reject(Error("offline")) });
  await assert.rejects(bridge.handleSendPB("test", ""), /offline/);
  bridge.session.getMsgService = () => ({
    sendSsoCmdReqByContend: () => new Promise((resolve) => { finish = resolve; }),
  });
  const send = bridge.handleSendPB("test", "");
  bridge._sessionEpoch++;
  finish();
  await assert.rejects(send, /Session changed/);
});

test("adapter event delivery preserves native int64 values and isolates failed consumers", (t) => {
  const bridge = signedIn(t);
  bridge.session = kernel().session;
  bridge._onSessionReady(1);
  const seen = [];
  let closed = 0;
  bridge.setServer({ pushEvent() { throw Error("connection closed"); } });
  for (const Adapter of [OneBotAdapter, MilkyAdapter]) {
    const adapter = new Adapter({}, bridge);
    const clients = adapter.forwardClients || adapter.wsClients;
    clients.add({ readyState: 1, send() { throw Error("closed"); }, terminate() { closed++; } });
    clients.add({ readyState: 1, send(_data, cb) { cb(Error("write failed")); }, terminate() { closed++; } });
    clients.add({ readyState: 1, send(payload) { seen.push(JSON.parse(payload)); } });
    adapter.eventTranslator.translate = () => [{ id: 9007199254740993n }];
    if (Adapter === OneBotAdapter) bridge.setOneBotAdapter(adapter);
    else bridge.setMilkyAdapter(adapter);
  }
  bridge._onEvent({ listenerName: "nodeIKernelGroupListener", eventName: "testEvent", data: 1n });
  assert.deepEqual(seen, [{ id: "9007199254740993" }, { id: "9007199254740993" }]);
  assert.equal(closed, 4);
});

test("readiness notifications isolate consumer errors and stop on reentrant account loss", (t) => {
  const bridge = signedIn(t);
  bridge.session = kernel().session;
  const seen = [];
  bridge.setServer({ broadcast() { throw Error("consumer closed"); } });
  bridge.setOneBotAdapter({ notifyLogin() { seen.push("onebot"); throw Error("consumer closed"); } });
  bridge.setMilkyAdapter({ notifyLogin() { seen.push("milky"); } });
  bridge._onSessionReady(1);
  assert.deepEqual(seen, ["onebot", "milky"]);
  bridge._sessionAnnounced = false;
  bridge.setServer({ broadcast() { bridge._handleKickedOffLine({ securityKickedType: 1 }); } });
  bridge._announceSessionReady();
  assert.equal(bridge.isOnline(), false);
  assert.deepEqual(seen, ["onebot", "milky"]);
});

test("reentrant native liveness getters sample an epoch only once", (t) => {
  const bridge = signedIn(t);
  const { session } = kernel();
  let reads = 0;
  session.getMSFService = () => ({
    getMsfStatus() {
      reads++;
      assert.equal(bridge._runLivenessCheck(), null);
      return 2;
    },
  });
  bridge.session = session;
  bridge.sessionReady = true;
  assert.equal(bridge._runLivenessCheck(), false);
  assert.equal(reads, 1);
  assert.equal(bridge._liveness.consecutiveFailures, 1);
});

test("asynchronous member-scene cleanup preserves the page error", async () => {
  let closed = 0;
  const service = {
    createMemberListScene: () => 0,
    async getNextMemberList() { throw Error("page failed"); },
    async destroyMemberListScene(id) { assert.equal(id, 0); closed++; throw Error("already gone"); },
  };
  await assert.rejects(fetchMemberPage(service, "1", "group"), /page failed/);
  assert.equal(closed, 1);
});

test("Milky bounds outgoing webhooks and consumes the response", (t) => {
  const http = require("node:http");
  const adapter = new MilkyAdapter({ token: "example" }, {});
  const req = Object.assign(new EventEmitter(), { write() {}, end() {} });
  let options;
  t.mock.method(http, "request", (opts) => { options = opts; return req; });
  adapter._postWebhook("http://localhost:80/event?a=b", "{}");
  assert.equal(options.path, "/event?a=b");
  assert.equal(options.headers.Authorization, "Bearer example");
  assert.ok(options.signal instanceof AbortSignal);
  let drained = false;
  req.emit("response", { resume() { drained = true; } });
  assert.ok(drained);
  options = null;
  adapter._postWebhook("file:///invalid", "{}");
  assert.equal(options, null);
});

test("malformed Milky requests end with a client error", () => {
  const adapter = new MilkyAdapter({ token: "example" }, {});
  const res = { setHeader() {}, writeHead(status) { this.status = status; }, end() {} };
  adapter._handleHttp({ method: "GET", url: "//[", headers: {} }, res);
  assert.equal(res.status, 400);
});

test("duplicate reverse endpoints start one connection and malformed configurations remain local", async (t) => {
  const bridge = { selfInfo: { uin: "" }, isOnline: () => Boolean(bridge.selfInfo.uin) };
  const adapter = new OneBotAdapter({ wsReverseUrls: ["ws://localhost/one", "ws://localhost/one"] }, bridge);
  const attempts = [];
  assert.doesNotThrow(() => adapter.reverse.connect("bad-url"));
  // 连接生命周期收在共用管理器里，这里直接观察它的 connect
  adapter.reverse.connect = (url) => attempts.push(url);
  t.after(() => clearInterval(adapter._heartbeatTimer));
  await adapter.start();
  assert.deepEqual(attempts, []);
  bridge.selfInfo.uin = "10001";
  adapter.notifyLogin();
  assert.deepEqual(attempts, ["ws://localhost/one"]);
});
