"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");
const Module = require("node:module");

// Exercise the real request handlers without opening a socket or requiring QQ.
const load = Module._load;
let BridgeServer;
try {
  Module._load = function (name, ...rest) {
    return name === "ws" ? { WebSocket: { OPEN: 1 } } : load.call(this, name, ...rest);
  };
  ({ BridgeServer } = require("../src/server"));
} finally {
  Module._load = load;
}

function server(bridge) {
  return Object.assign(Object.create(BridgeServer.prototype), {
    bridge, port: 13000, host: "localhost", wsClients: new Set(),
  });
}

function request(srv, url, { accept = "*/*", body } = {}) {
  const req = Object.assign(new EventEmitter(), {
    method: body === undefined ? "GET" : "POST", url, headers: { accept },
  });
  return new Promise((resolve) => {
    const res = {
      setHeader() {},
      writeHead(status, headers) { Object.assign(this, { status, headers }); },
      end(data) { resolve({ status: this.status, headers: this.headers, data }); },
    };
    srv._handleHttp(req, res);
    if (body !== undefined) {
      req.emit("data", JSON.stringify(body));
      req.emit("end");
    }
  });
}

test("status separates authenticated identity, usable session, offline reason and probe observations", async () => {
  const bridge = {
    mode: "desktop", config: { livenessCheckIntervalMs: 0 },
    selfInfo: { uin: 123n, nickName: "example" }, sessionReady: false,
    isOnline() { return this.sessionReady; },
    _liveness: { msfStatus: 0, lastCheckAt: 42, lastOkAt: 0, consecutiveFailures: 1, lastError: "offline" },
  };
  const srv = server(bridge);
  async function status() { return JSON.parse((await request(srv, "/api/status")).data); }
  const pending = await status();
  assert.equal(pending.mode, "desktop");
  assert.equal(pending.logged_in, true);
  assert.equal(pending.uin, "123");
  assert.equal(pending.session_ready, false);
  assert.deepEqual(pending.liveness, {
    enabled: false, last_result: null, msf_status: 0, last_check_at: 42, last_ok_at: 0, consecutive_failures: 1, last_error: "offline",
  });
  bridge.sessionReady = true;
  assert.equal((await status()).session_ready, true);
  bridge.offlineReason = "msf_disconnected";
  const offline = await status();
  assert.equal(offline.offline_reason, "msf_disconnected");
  assert.equal(offline.session_ready, false);
});

test("QR endpoints serve only current, nonempty pictures and wait for manual request acceptance", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "waylay-web-qr-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let current = false;
  let eligible = true;
  let issued = 0;
  let accepted = true;
  const bridge = {
    qrcodePath: path.join(dir, "qr.png"), getCurrentQRCode: () => current && eligible ? png : null,
    canRequestQRCode: () => eligible,
    async requestQRCode() { issued++; current = false; return accepted; },
  };
  const srv = server(bridge);
  async function status() { return JSON.parse((await request(srv, "/api/status")).data); }
  const png = Buffer.from("test image");
  fs.writeFileSync(bridge.qrcodePath, png);
  assert.equal((await status()).qrcode_available, false);
  assert.equal((await request(srv, "/qrcode.png")).status, 404);
  const shell = await request(srv, "/qrcode", { accept: "text/html" });
  assert.equal(shell.status, 200);
  assert.match(String(shell.data), /data-qr-img/);
  assert.doesNotMatch(String(shell.data), /src="\/qrcode\.png"/);
  assert.equal(issued, 0);
  current = true;
  fs.writeFileSync(bridge.qrcodePath, "unrelated file");
  assert.equal((await status()).qrcode_available, true);
  for (const url of ["/qrcode", "/qrcode.png", "/qr", "/qr.png"]) {
    const result = await request(srv, url);
    assert.equal(result.headers["Cache-Control"], "no-store");
    assert.deepEqual(result.data, png);
  }
  const refresh = await request(srv, "/api/refresh-qr");
  assert.equal(refresh.status, 200);
  assert.deepEqual(JSON.parse(refresh.data), { ok: true });
  assert.equal((await request(srv, "/qr.png")).status, 404);
  accepted = false;
  assert.equal((await request(srv, "/api/refresh-qr")).status, 503);
  bridge.requestQRCode = () => { issued++; return Promise.reject(null); };
  const rejected = await request(srv, "/api/refresh-qr");
  assert.equal(rejected.status, 503);
  assert.deepEqual(JSON.parse(rejected.data), { ok: false });
  eligible = false;
  assert.equal((await status()).qrcode_refreshable, false);
  assert.equal((await request(srv, "/api/refresh-qr")).status, 503);
  assert.equal(issued, 3);
  current = true;
  fs.truncateSync(bridge.qrcodePath);
  assert.equal((await status()).qrcode_available, false);
  assert.equal((await request(srv, "/qr.png")).status, 404);
});

test("bridge envelopes tolerate JSON null, preserve falsy echoes, and encode native 64-bit IDs", async () => {
  const srv = server({ handleCall: async () => new Map([["id", 9007199254740993n]]) });
  const unknown = JSON.parse((await request(srv, "/", { body: null })).data);
  assert.equal(unknown.type, "unknown");
  assert.ok(unknown.data.echo);
  const call = { type: "call", data: { func: "example", echo: 0 } };
  assert.deepEqual(JSON.parse((await request(srv, "/", { body: call })).data).data, {
    result: { id: "9007199254740993" }, echo: 0,
  });
  const ws = Object.assign(new EventEmitter(), { readyState: 1 });
  srv._handleWsConnection(ws);
  const response = new Promise((resolve) => { ws.send = (data) => resolve(JSON.parse(data)); });
  ws.emit("message", "null");
  assert.equal((await response).type, "unknown");
  ws.send = (data) => assert.deepEqual(JSON.parse(data), { id: "9007199254740993" });
  srv.broadcast({ id: 9007199254740993n });
});

const web = path.join(__dirname, "../src/web");
const flush = () => new Promise((resolve) => setImmediate(resolve));

// Bind the two production scripts to the controls present in the actual page.
// Deliberately allow an aborted fetch to resolve to exercise stale-response handling.
function browser(page) {
  const html = fs.readFileSync(path.join(web, page + ".html"), "utf8");
  function element() {
    return Object.assign(new EventTarget(), {
      dataset: {}, classList: { toggle() {} }, textContent: "",
      getAttribute() { return null; }, setAttribute() {},
      toggleAttribute(name, force) { this[name] = force; },
      removeAttribute(name) { delete this[name]; },
      appendChild(child) { this.textContent = child.textContent; },
    });
  }
  const nodes = new Map();
  for (const [, name, value] of html.matchAll(/\b(data-(?:status|qr|action)[a-z-]*)(?:="([^"]+)")?/g)) {
    nodes.set(value ? `[${name}='${value}']` : `[${name}]`, element());
  }
  const document = Object.assign(new EventTarget(), {
    readyState: "loading", documentElement: element(), createElement: element,
    querySelector: (sel) => nodes.get(sel) || null,
    querySelectorAll(sel) {
      if (sel === "[data-status]") return [...nodes].filter(([key]) => key.startsWith("[data-status=")).map(([, el]) => el);
      return nodes.has(sel) ? [nodes.get(sel)] : [];
    },
  });
  const calls = [];
  const timers = new Map();
  const context = vm.createContext({
    document, Event, AbortController, URL, URLSearchParams,
    location: { search: "?lang=en" }, navigator: { language: "zh" },
    localStorage: { getItem: () => "zh", setItem() {} },
    fetch: (url, options) => new Promise((reply) => calls.push({ url, options, reply })),
    setTimeout(fn, delay) { timers.set(fn, delay); return fn; },
    clearTimeout(fn) { timers.delete(fn); },
  });
  context.window = context;
  for (const file of ["i18n.js", "app.js"]) {
    vm.runInContext(fs.readFileSync(path.join(web, "static", file), "utf8"), context, { filename: file });
  }
  document.dispatchEvent(new Event("DOMContentLoaded"));
  return {
    nodes, calls, lang: context.WL_I18N.setLang,
    poll(delay) {
      const matches = [...timers].filter(([, ms]) => ms === delay);
      assert.equal(matches.length, 1);
      const [fn] = matches[0];
      timers.delete(fn);
      fn();
    },
    async reply(url, data, ok = true) {
      const next = calls.shift();
      assert.equal(next?.url, url);
      next.reply({ ok, json: async () => data, blob: async () => new Blob([data], { type: "image/png" }) });
      await flush();
    },
  };
}

test("dashboard localizes current status on language switch and clears stale values on fetch failure", async () => {
  const ui = browser("index");
  const row = (name) => ui.nodes.get(`[data-status='${name}']`).textContent;
  await ui.reply("/api/status", {
    mode: "desktop", logged_in: true, session_ready: false, uin: "123",
    onebot: { enabled: true, ws_port: 3001, clients: 1 },
    onebot12: { enabled: true, http_port: 3002, reverse_urls: 2, reverse_clients: 2, clients: 2 },
    liveness: { enabled: false, msf_status: null, last_ok_at: 0, consecutive_failures: 0 },
  });
  assert.equal(row("mode"), "Desktop");
  assert.equal(row("login"), "Signed in · 123");
  assert.equal(row("session_ready"), "Preparing session");
  assert.equal(row("last_ok_at"), "—");
  assert.equal(row("probe"), "Disabled");
  assert.equal(row("onebot"), "ws :3001");
  assert.equal(row("onebot12"), "http :3002 · reverse 2/2");
  assert.equal(row("onebot12_clients"), "2");
  ui.lang("zh");
  assert.equal(row("session_ready"), "正在准备会话");
  assert.equal(ui.calls.length, 0);
  ui.poll(4000);
  await ui.reply("/api/status", { logged_in: false, session_ready: false, offline_reason: "msf_auth_invalid" });
  assert.equal(row("onebot12"), "未启用");
  assert.equal(row("offline_reason"), "MSF 鉴权失效");
  ui.poll(4000);
  await ui.reply("/api/status", null, false);
  assert.equal(row("login"), "—");
  assert.equal(ui.nodes.get("[data-status-error]").hidden, false);
});

test("manual refresh retires the old image, ignores a superseded poll, and disables refresh after login", async () => {
  const ui = browser("qrcode");
  const get = (name) => ui.nodes.get(`[data-qr-${name}]`);
  const button = ui.nodes.get("[data-action='refresh-qr']");
  const waiting = { mode: "desktop", logged_in: false, session_ready: false,
    qrcode_refreshable: true, qrcode_available: true, offline_reason: "security_kick" };
  await ui.reply("/api/status", waiting);
  await ui.reply("/qrcode.png", "old");
  assert.equal(get("img").hidden, false);
  assert.match(get("reason").textContent, /security check/);
  ui.poll(3000);
  await ui.reply("/api/status", waiting); // the old image request is still in flight
  const old = ui.calls[0];
  button.dispatchEvent(new Event("click"));
  button.dispatchEvent(new Event("click"));
  assert.equal(button.disabled, true);
  assert.equal(get("img").hidden, true);
  assert.equal(old.options.signal.aborted, true);
  assert.deepEqual(ui.calls.map(({ url }) => url), ["/qrcode.png", "/api/refresh-qr"]);
  await ui.reply("/qrcode.png", "late");
  assert.equal(get("img").hidden, true);
  await ui.reply("/api/refresh-qr", { ok: false }, false);
  await ui.reply("/api/status", { ...waiting, qrcode_available: false });
  assert.match(get("hint").textContent, /Refresh failed/);
  ui.poll(3000);
  await ui.reply("/api/status", { ...waiting, logged_in: true, uin: "123", offline_reason: "" });
  assert.equal(get("placeholder").textContent, "Preparing session");
  assert.equal(get("success").hidden, true);
  assert.equal(button.disabled, true);
  assert.equal(ui.calls.length, 0);
  ui.lang("zh");
  ui.poll(3000);
  await ui.reply("/api/status", { logged_in: true, session_ready: true, uin: "123" });
  assert.equal(get("placeholder").textContent, "会话已就绪");
  assert.equal(get("success").hidden, false);
  assert.equal(get("uin").textContent, "123");
  assert.equal(get("dashboard").hidden, false);
  assert.equal(button.hidden, true);
  assert.equal(get("img").hidden, true);
});

test("liveness distinguishes individual failed, inconclusive and healthy readings in both languages", async () => {
  const ui = browser("index");
  const probe = () => ui.nodes.get("[data-status='probe']").textContent;
  for (const [result, en, zh] of [
    [null, "Awaiting first check", "等待首次检测"],
    ["failed", "Last check failed", "最近检测失败"],
    ["unknown", "Inconclusive reading", "未取得有效读数"],
    ["ok", "Last check passed", "最近检测正常"],
  ]) {
    ui.lang("en");
    await ui.reply("/api/status", { logged_in: true, session_ready: true, liveness: { enabled: true, last_result: result } });
    assert.equal(probe(), en);
    ui.lang("zh");
    assert.equal(probe(), zh);
    ui.poll(4000);
  }
});
