"use strict";

const { describe, it, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");

const {
  v11MessageToV12,
  v12MessageToV11,
  altMessage,
  SegmentError,
  normalizeV12Message,
} = require("../src/onebot12/message");
const { v11EventToV12, statusUpdateEvent } = require("../src/onebot12/events");
const { handleAction } = require("../src/onebot12/actions");
const { OneBot12Adapter, claimProxyBase } = require("../src/onebot12/adapter");
const { EventTranslator } = require("../src/onebot/events");
const { handlers: v11, sendMessage } = require("../src/onebot/actions");
const { setFileProxyBase, getFileProxyBase } = require("../src/onebot/message");

// ---------------------------------------------------------------- fixtures

function createMockBridge({ online = true, uin = "10001", onebotAdapter = null } = {}) {
  return {
    eventUin: uin,
    selfInfo: { uin, uid: "", nickName: "Waylay" },
    session: null,
    onebotAdapter,
    isOnline: () => online,
    paceGroupSend: (groupId, fn) => fn(),
  };
}

function createAdapter(overrides = {}) {
  return new OneBot12Adapter(
    {
      wsPort: 0,
      wsReverseUrls: [],
      token: "",
      heartbeatIntervalMs: 30000,
      ...overrides,
    },
    createMockBridge(overrides.bridge || {})
  );
}

function fakeSocket() {
  return {
    readyState: 1,
    sent: [],
    send(payload) { this.sent.push(JSON.parse(payload)); },
    close() {},
  };
}

function createCtx(overrides = {}) {
  const calls = [];
  return {
    calls,
    adapter: {},
    bridge: createMockBridge(),
    eventTranslator: {},
    selfId: "10001",
    isOnline: () => true,
    callV11: async (name, params) => {
      calls.push({ name, params });
      if (overrides.callV11) return overrides.callV11(name, params);
      return {};
    },
  };
}

afterEach(() => setFileProxyBase(""));

// ---------------------------------------------------------------- message

describe("onebot12 message segments", () => {
  it("maps v11 segments to standard v12 segments", () => {
    const out = v11MessageToV12([
      { type: "text", data: { text: "hi" } },
      { type: "at", data: { qq: "all" } },
      { type: "at", data: { qq: "123", name: "Alice" } },
      { type: "image", data: { file: "a.jpg", url: "http://127.0.0.1:3001/file/a.jpg" } },
      { type: "face", data: { id: "14" } },
      { type: "json", data: { data: "{\"app\":\"x\"}" } },
    ]);

    assert.deepEqual(out[0], { type: "text", data: { text: "hi" } });
    assert.deepEqual(out[1], { type: "mention_all", data: {} });
    assert.deepEqual(out[2], { type: "mention", data: { user_id: "123", "qq.name": "Alice" } });
    assert.equal(out[3].data.file_id, "http://127.0.0.1:3001/file/a.jpg");
    assert.equal(out[3].data["qq.file"], "a.jpg");
    assert.equal(out[4].type, "qq.face");
    assert.equal(out[5].type, "qq.light_app");
    assert.equal(altMessage(out), "hi@全体成员@123[图片][表情][卡片消息]");
  });

  it("maps v12 segments back to v11 segments", () => {
    const out = v12MessageToV11([
      { type: "text", data: { text: "hi" } },
      { type: "mention", data: { user_id: 123 } },
      { type: "mention_all", data: {} },
      { type: "image", data: { file_id: "http://127.0.0.1:3001/file/a.jpg" } },
      { type: "voice", data: { file_id: "http://x/a.amr" } },
      { type: "qq.face", data: { id: "14" } },
      { type: "reply", data: { message_id: 7 } },
    ]);

    assert.deepEqual(out[0], { type: "text", data: { text: "hi" } });
    assert.deepEqual(out[1], { type: "at", data: { qq: "123" } });
    assert.deepEqual(out[2], { type: "at", data: { qq: "all" } });
    assert.deepEqual(out[3], { type: "image", data: { file: "http://127.0.0.1:3001/file/a.jpg" } });
    assert.deepEqual(out[4], { type: "record", data: { file: "http://x/a.amr" } });
    assert.deepEqual(out[5], { type: "face", data: { id: "14" } });
    assert.deepEqual(out[6], { type: "reply", data: { id: "7" } });
  });

  it("accepts string, single segment and flat segments as message", () => {
    assert.deepEqual(normalizeV12Message("hello"), [{ type: "text", data: { text: "hello" } }]);
    assert.equal(normalizeV12Message({ type: "text", data: { text: "x" } }).length, 1);
    assert.deepEqual(v12MessageToV11({ type: "text", text: "flat" }), [
      { type: "text", data: { text: "flat" } },
    ]);
  });

  it("rejects unsupported or malformed segments with OneBot 12 retcodes", () => {
    const codeOf = (message) => {
      try {
        v12MessageToV11(message);
      } catch (e) {
        assert.ok(e instanceof SegmentError);
        return e.code;
      }
      return 0;
    };
    assert.equal(codeOf([{ type: "location", data: {} }]), 10005);
    assert.equal(codeOf([{ type: "mention", data: {} }]), 10006);
    assert.equal(codeOf([{ type: "node", data: { message_id: "1" } }]), 10005);
  });
});

// ---------------------------------------------------------------- events

describe("onebot12 events", () => {
  it("shapes group and private message events", () => {
    const [group, priv] = [
      ...v11EventToV12({
        time: 1700000000,
        post_type: "message",
        message_type: "group",
        sub_type: "normal",
        message_id: 42,
        group_id: 555,
        user_id: 777,
        message: [{ type: "text", data: { text: "hello" } }],
        sender: { user_id: 777, nickname: "nick", card: "card", role: "admin" },
      }, "10001"),
      ...v11EventToV12({
        time: 1700000000,
        post_type: "message",
        message_type: "private",
        sub_type: "friend",
        message_id: 7,
        user_id: 888,
        message: [{ type: "text", data: { text: "hi" } }],
        sender: { user_id: 888, nickname: "bob" },
      }, "10001"),
    ];

    assert.equal(group.detail_type, "group");
    assert.equal(group.group_id, "555");
    assert.equal(group.message_id, "42");
    assert.equal(group.alt_message, "hello");
    assert.deepEqual(group.self, { platform: "qq", user_id: "10001" });
    assert.equal(group["qq.sender"].user_displayname, "card");

    assert.equal(priv.detail_type, "private");
    assert.equal(priv.group_id, undefined);
    assert.equal(priv["qq.chat_type"], "friend");
  });

  it("maps recall and ban notices", () => {
    const [recall] = v11EventToV12({
      time: 1700000000,
      post_type: "notice",
      notice_type: "group_recall",
      group_id: 555,
      user_id: 777,
      operator_id: 777,
      message_id: 42,
    }, "10001");
    assert.equal(recall.detail_type, "group_message_delete");
    assert.equal(recall.message_id, "42");

    const [ban] = v11EventToV12({
      time: 1700000000,
      post_type: "notice",
      notice_type: "group_ban",
      sub_type: "ban",
      group_id: 555,
      user_id: 777,
      operator_id: 999,
      duration: 600,
    }, "10001");
    assert.equal(ban.detail_type, "group_ban");
    assert.equal(ban.sub_type, "ban");
    assert.equal(ban.duration, 600);
    assert.equal(ban.operator_id, "999");
  });

  it("maps friend requests and meta events", () => {
    const [request] = v11EventToV12({
      time: 1700000000,
      post_type: "request",
      request_type: "friend",
      user_id: 888,
      comment: "加个好友",
      flag: "abc",
    }, "10001");
    assert.equal(request.detail_type, "friend");
    assert.equal(request.user_id, "888");
    assert.equal(request["qq.flag"], "abc");

    const [connect] = v11EventToV12({
      time: 1700000000,
      post_type: "meta_event",
      meta_event_type: "lifecycle",
      sub_type: "connect",
    }, "10001");
    assert.equal(connect.detail_type, "connect");
    assert.equal(connect.self, undefined);
    assert.equal(connect.version.onebot_version, "12");

    const status = statusUpdateEvent("10001", true);
    assert.equal(status.detail_type, "status_update");
    assert.deepEqual(status.status.bots[0].self, { platform: "qq", user_id: "10001" });
  });
});

// ---------------------------------------------------------------- actions

describe("onebot12 actions", () => {
  it("answers get_version and get_status", async () => {
    const version = await handleAction({ action: "get_version", params: {}, echo: "e1" }, createCtx());
    assert.equal(version.status, "ok");
    assert.equal(version.data.onebot_version, "12");
    assert.equal(version.echo, "e1");

    const status = await handleAction({ action: "get_status", params: {} }, createCtx());
    assert.equal(status.data.good, true);
    assert.equal(status.data.bots[0].self.user_id, "10001");
  });

  it("rejects unknown actions and missing params", async () => {
    assert.equal((await handleAction({ action: "nope" }, createCtx())).retcode, 10002);
    assert.equal((await handleAction({ action: "get_user_info", params: {} }, createCtx())).retcode, 10003);
  });

  it("translates send_message into the v11 handler call", async () => {
    const ctx = createCtx({ callV11: async () => ({ message_id: 123 }) });
    const res = await handleAction({
      action: "send_message",
      params: {
        detail_type: "group",
        group_id: 555,
        message: [
          { type: "text", data: { text: "hi" } },
          { type: "mention", data: { user_id: "777" } },
        ],
      },
    }, ctx);

    assert.equal(res.status, "ok");
    assert.equal(res.data.message_id, "123");
    assert.equal(ctx.calls[0].name, "send_group_msg");
    assert.deepEqual(ctx.calls[0].params, {
      group_id: "555",
      message: [
        { type: "text", data: { text: "hi" } },
        { type: "at", data: { qq: "777" } },
      ],
    });
  });

  it("rejects unsupported segments and detail_type inside send_message", async () => {
    const badSegment = await handleAction({
      action: "send_message",
      params: { detail_type: "private", user_id: 888, message: [{ type: "location", data: {} }] },
    }, createCtx());
    assert.equal(badSegment.retcode, 10005);

    const badDetail = await handleAction({
      action: "send_message",
      params: { detail_type: "guild", message: "hi" },
    }, createCtx());
    assert.equal(badDetail.retcode, 10004);
  });

  it("maps friend and group member lists into v12 shapes", async () => {
    const friends = await handleAction({ action: "get_friend_list", params: {} }, createCtx({
      callV11: async () => ([{ user_id: 888, nickname: "bob", remark: "B" }]),
    }));
    assert.deepEqual(friends.data, [
      { user_id: "888", user_name: "bob", user_displayname: "", user_remark: "B" },
    ]);

    const members = await handleAction({ action: "get_group_member_list", params: { group_id: "555" } }, createCtx({
      callV11: async () => ([{ user_id: 777, nickname: "nick", card: "card" }]),
    }));
    assert.deepEqual(members.data, [
      { user_id: "777", user_name: "nick", user_displayname: "card" },
    ]);
  });
});

// ---------------------------------------------------------------- adapter

describe("onebot12 adapter", () => {
  it("broadcasts translated events to connected clients", () => {
    const adapter = createAdapter();
    const socket = fakeSocket();
    adapter.forwardClients.add(socket);

    adapter.pushEvent("nodeIKernelMsgListener", "onRecvMsg", {
      msgId: "1234567890123",
      chatType: 2,
      peerUin: "555",
      senderUin: "777",
      msgTime: "1700000000",
      msgType: 1,
      sendNickName: "nick",
      senderMemberName: "card",
      elements: [{ textElement: { content: "hello", atType: 0 } }],
    });

    assert.equal(socket.sent.length, 1);
    assert.equal(socket.sent[0].type, "message");
    assert.equal(socket.sent[0].detail_type, "group");
  });

  it("enforces the access token and reports identity", () => {
    const adapter = createAdapter({ token: "secret", bridge: { online: false, uin: "20002" } });
    assert.equal(adapter._authorized({ headers: { authorization: "Bearer secret" } }, new URL("http://x/")), true);
    assert.equal(adapter._authorized({ headers: { authorization: "Bearer nope" } }, new URL("http://x/")), false);
    assert.equal(adapter._authorized({ headers: {} }, new URL("http://x/?access_token=secret")), true);
    assert.equal(adapter._authorized({ headers: {} }, new URL("http://x/")), false);
    assert.equal(adapter.selfId, "20002");
    assert.equal(adapter.isOnline(), false);
  });

  it("does not claim the media proxy or re-download media when v11 is enabled", () => {
    const v11Bridge = createMockBridge({ onebotAdapter: {} });
    assert.equal(claimProxyBase({ wsPort: 3002 }, v11Bridge), false);
    assert.equal(getFileProxyBase(), "");

    const soloBridge = createMockBridge();
    assert.equal(claimProxyBase({ wsPort: 3002 }, soloBridge), true);
    assert.equal(getFileProxyBase(), "http://127.0.0.1:3002");

    const dual = new OneBot12Adapter({ wsPort: 0, wsReverseUrls: [] }, v11Bridge);
    assert.equal(dual.eventTranslator._triggerDownloads, false);
    const solo = new OneBot12Adapter({ wsPort: 0, wsReverseUrls: [] }, createMockBridge());
    assert.equal(solo.eventTranslator._triggerDownloads, true);
  });

  it("serializes sends to the same peer so concurrent adapters keep their own msgId", async () => {
    let sendCount = 0;
    const bridge = {
      eventUin: "10001",
      selfInfo: { uin: "10001", nickName: "Waylay" },
      isOnline: () => true,
      session: {
        getMsgService: () => ({
          sendMsg: async (type, peer) => {
            sendCount += 1;
            const msgId = `native-${sendCount}`;
            setTimeout(() => {
              const payload = {
                msgId,
                msgType: 1,
                chatType: peer.chatType,
                peerUid: peer.peerUid,
                peerUin: peer.peerUid,
                senderUin: "10001",
                msgTime: "1700000000",
                elements: [{ textElement: { content: "x", atType: 0 } }],
              };
              for (const translator of translators) {
                translator.translate("nodeIKernelMsgListener", "onAddSendMsg", payload);
              }
            }, 5);
            return { result: 0 };
          },
          getRichMediaFilePathForGuild: () => "",
        }),
      },
    };
    const translators = [new EventTranslator(bridge), new EventTranslator(bridge)];
    const ctx = { session: bridge.session };
    const peer = { chatType: 1, peerUid: "u_friend", guildId: "" };

    const [first, second] = await Promise.all([
      sendMessage(peer, "a", ctx, translators[0]),
      sendMessage(peer, "b", ctx, translators[1]),
    ]);

    assert.notEqual(first.message_id, second.message_id);
    assert.equal(first.message_id, 1);
    assert.equal(second.message_id, 2);
  });
});

// ---------------------------------------------------------------- review regressions

describe("onebot12 review regressions", () => {
  it("surfaces platform rejection instead of answering ok", async () => {
    const ctx = createCtx({
      callV11: async () => { throw new Error("platform denied"); },
    });
    const res = await handleAction({
      action: "set_group_name",
      params: { group_id: "555", group_name: "new" },
    }, ctx);
    assert.equal(res.status, "failed");
    assert.equal(res.retcode, 34000);
    assert.match(res.message, /platform denied/);

    const leave = await handleAction({
      action: "leave_group",
      params: { group_id: "555" },
    }, createCtx({ callV11: async () => { throw new Error("nope"); } }));
    assert.equal(leave.retcode, 34000);
  });

  it("rejects leave_group with is_dismiss instead of silently quitting", async () => {
    const ctx = createCtx();
    const res = await handleAction({
      action: "leave_group",
      params: { group_id: "555", is_dismiss: true },
    }, ctx);
    assert.equal(res.retcode, 10004);
    assert.equal(ctx.calls.length, 0);
  });

  it("rejects unknown short and raw message IDs without recalling", async () => {
    const ctx = createAdapter()._ctx();
    ctx.bridge.session = { getMsgMeta: () => undefined };
    for (const message_id of ["42", "2_44444_999"]) {
      const res = await handleAction({ action: "delete_message", params: { message_id } }, ctx);
      assert.equal(res.status, "failed");
      assert.equal(res.retcode, 35000);
    }
  });

  it("reports recall rejection in v12 and keeps v11 delete_msg compatible", async () => {
    const ctx = createAdapter()._ctx();
    const params = { message_id: ctx.eventTranslator.createShortId("2_44444_900") };
    ctx.eventTranslator.cacheMsg(params.message_id, { group_id: "44444" });
    const recallMsg = async () => { throw new Error("platform denied"); };
    ctx.bridge.session = { getMsgService: () => ({ recallMsg }) };
    const res = await handleAction({ action: "delete_message", params }, ctx);
    assert.equal(res.retcode, 34000);
    assert.match(res.message, /platform denied/);
    assert.equal(await v11.delete_msg(params, ctx.bridge, ctx.eventTranslator), null);
  });

  it("refuses mixed messages containing segments the sender cannot build", async () => {
    for (const type of ["qq.mface", "qq.markdown", "qq.node", "qq.shake"]) {
      const ctx = createCtx();
      const res = await handleAction({
        action: "send_message",
        params: {
          detail_type: "private",
          user_id: "777",
          message: [
            { type: "text", data: { text: "hi" } },
            { type, data: { id: "1", content: "x", message_id: "1" } },
          ],
        },
      }, ctx);
      assert.equal(res.retcode, 10005, type);
      assert.equal(ctx.calls.length, 0, `${type} 不应发出部分消息`);
    }
  });

  it("round-trips a file segment with fileUuid plus a resolvable path", () => {
    const [v12] = v11MessageToV12([
      { type: "file", data: { file: "a.pdf", url: "/tmp/a.pdf", file_id: "uuid-1", file_size: "10" } },
    ]);
    assert.equal(v12.data.file_id, "/tmp/a.pdf");
    assert.equal(v12.data["qq.file"], "a.pdf");

    const [back] = v12MessageToV11([v12]);
    assert.deepEqual(back, { type: "file", data: { file: "/tmp/a.pdf", name: "a.pdf" } });
  });

  it("rejects actions addressed to another self", async () => {
    const other = await handleAction({
      action: "get_self_info",
      params: {},
      self: { platform: "qq", user_id: "99999" },
    }, createCtx());
    assert.equal(other.retcode, 10102);

    const same = await handleAction({
      action: "get_self_info",
      params: {},
      self: { platform: "qq", user_id: "10001" },
    }, createCtx());
    assert.equal(same.status, "ok");

    const meta = await handleAction({
      action: "get_version",
      params: {},
      self: { platform: "qq", user_id: "99999" },
    }, createCtx());
    assert.equal(meta.status, "ok");
  });

  it("keeps '=' inside the CLI token", () => {
    const { parseConfig } = require("../src/index");
    const config = parseConfig(["node", "index.js", "--onebot12-token=abc=="], {});
    assert.equal(config.onebot12Token, "abc==");
  });

  it("answers 401 during the websocket upgrade when auth fails", () => {
    const adapter = createAdapter({ token: "t" });
    let upgraded = false;
    adapter.wss = { handleUpgrade: () => { upgraded = true; } };

    const socket = {
      written: "",
      write(chunk) { this.written += chunk; },
      destroy() { this.destroyed = true; },
    };

    assert.equal(adapter._handleUpgrade({ headers: {}, url: "/" }, socket, null), false);
    assert.match(socket.written, /401 Unauthorized/);
    assert.equal(socket.destroyed, true);
    assert.equal(upgraded, false);

    const okSocket = {
      written: "",
      write(chunk) { this.written += chunk; },
      destroy() { this.destroyed = true; },
    };
    assert.equal(
      adapter._handleUpgrade({ headers: { authorization: "Bearer t" }, url: "/" }, okSocket, null),
      true
    );
    assert.equal(upgraded, true);
  });

  it("advertises the 12.waylay subprotocol on reverse websocket handshakes", () => {
    const adapter = createAdapter({ token: "t" });
    const handshake = adapter._reverseHandshake("10001");
    assert.deepEqual(handshake.protocols, ["12.waylay"]);
    assert.equal(handshake.options.headers["X-Self-ID"], "10001");
    assert.equal(handshake.options.headers.Authorization, "Bearer t");
    assert.deepEqual(adapter._reverseHandshake("10001", false).protocols, []);
  });
});

// ---------------------------------------------------------------- http

function mockReq(body, headers = {}) {
  const req = new EventEmitter();
  req.headers = { "content-type": "application/json", ...headers };
  req.paused = 0;
  req.resumed = 0;
  req.pause = () => { req.paused++; };
  req.resume = () => { req.resumed++; };
  process.nextTick(() => {
    if (body !== undefined) req.emit("data", Buffer.from(body));
    req.emit("end");
  });
  return req;
}

function mockRes() {
  return {
    statusCode: 0,
    body: "",
    writableEnded: false,
    on() {},
    writeHead(code) { this.statusCode = code; },
    end(payload) { this.body = payload; this.writableEnded = true; },
  };
}

describe("onebot12 http transport", () => {
  it("buffers events and drains them by limit", () => {
    const adapter = createAdapter({ eventBufferSize: 2 });
    for (let i = 0; i < 5; i++) {
      adapter._broadcast({ id: String(i), type: "message", detail_type: "group" });
    }
    assert.deepEqual(adapter.takeEvents(0, 0).map((e) => e.id), ["3", "4"]);
    assert.equal(adapter.takeEvents(0, 0).length, 0);
  });

  it("waits for the timeout when the buffer is empty", async () => {
    const adapter = createAdapter();
    const started = Date.now();
    assert.deepEqual(await adapter.takeEvents(10, 40), []);
    assert.ok(Date.now() - started >= 20);
  });

  it("drops the waiter and keeps the event when the client disconnects", async () => {
    const adapter = createAdapter();
    const controller = new AbortController();
    const pending = adapter.takeEvents(0, 5000, controller.signal);
    assert.equal(adapter._eventWaiters.length, 1);

    controller.abort();
    assert.deepEqual(await pending, []);
    assert.equal(adapter._eventWaiters.length, 0);

    adapter._broadcast({ id: "after-abort", type: "message", detail_type: "private" });
    assert.deepEqual(adapter.takeEvents(0, 0).map((e) => e.id), ["after-abort"]);
  });

  it("answers get_latest_events from the adapter buffer", async () => {
    const adapter = createAdapter();
    adapter._broadcast({ id: "a", type: "message", detail_type: "private" });
    const ctx = { ...createCtx(), adapter };
    const res = await handleAction({ action: "get_latest_events", params: { limit: 10 } }, ctx);
    assert.equal(res.status, "ok");
    assert.equal(res.data.length, 1);
    assert.equal(res.data[0].id, "a");
  });

  it("validates integers and converts timeout from seconds to milliseconds", async () => {
    const adapter = createAdapter();
    const ctx = { ...createCtx(), adapter };

    assert.equal((await handleAction({ action: "get_latest_events", params: { limit: 0.5 } }, ctx)).retcode, 10003);
    assert.equal((await handleAction({ action: "get_latest_events", params: { timeout: 0.5 } }, ctx)).retcode, 10003);

    let captured = null;
    adapter.takeEvents = (limit, timeoutMs, signal) => {
      captured = { limit, timeoutMs, hasSignal: Boolean(signal) };
      return [];
    };
    await handleAction({ action: "get_latest_events", params: { limit: 2, timeout: 3 } }, ctx);
    assert.deepEqual(captured, { limit: 2, timeoutMs: 3000, hasSignal: false });
  });

  it("serves actions over POST with token auth", async () => {
    const adapter = createAdapter({ token: "t" });
    const url = new URL("http://localhost/");

    const unauthorized = mockRes();
    await adapter._serveActionRequest(mockReq("{}"), unauthorized, url, "");
    assert.equal(unauthorized.statusCode, 401);

    const ok = mockRes();
    await adapter._serveActionRequest(
      mockReq(JSON.stringify({ action: "get_version", params: {}, echo: "e" }), { authorization: "Bearer t" }),
      ok, url, ""
    );
    assert.equal(ok.statusCode, 200);
    assert.equal(JSON.parse(ok.body).data.onebot_version, "12");
    assert.equal(JSON.parse(ok.body).echo, "e");

    const pathAction = mockRes();
    await adapter._serveActionRequest(mockReq("{}", { authorization: "Bearer t" }), pathAction, url, "get_version");
    assert.equal(JSON.parse(pathAction.body).status, "ok");
  });

  it("requires JSON content type and reports parse errors with 200 + retcode", async () => {
    const adapter = createAdapter({ token: "t" });
    const url = new URL("http://localhost/");

    const wrongType = mockRes();
    await adapter._serveActionRequest(
      mockReq("{}", { authorization: "Bearer t", "content-type": "text/plain" }),
      wrongType, url, ""
    );
    assert.equal(wrongType.statusCode, 415);

    const badJson = mockRes();
    await adapter._serveActionRequest(
      mockReq("{", { authorization: "Bearer t" }),
      badJson, url, ""
    );
    assert.equal(badJson.statusCode, 200);
    assert.equal(JSON.parse(badJson.body).retcode, 10001);
  });

  it("answers 413 without resetting the connection when the body is too large", async () => {
    const adapter = createAdapter({ token: "t" });
    const req = mockReq(Buffer.alloc(8 * 1024 * 1024 + 1), { authorization: "Bearer t" });
    const res = mockRes();

    await adapter._serveActionRequest(req, res, new URL("http://localhost/"), "");

    assert.equal(res.statusCode, 413);
    assert.equal(req.paused, 1);
    assert.equal(req.resumed, 1);
  });

  it("rejects get_latest_events over WS and keeps the event for HTTP", async () => {
    const adapter = createAdapter();
    const sent = [];
    const ws = { readyState: 1, send: (payload) => sent.push(JSON.parse(payload)), close() {} };

    await adapter._handleSocketMessage(ws, JSON.stringify({
      action: "get_latest_events",
      params: { timeout: 5 },
    }));

    assert.equal(sent[0].retcode, 10002);
    assert.equal(adapter._eventWaiters.length, 0);

    adapter._broadcast({ id: "evt2", type: "message", detail_type: "private" });
    assert.deepEqual(adapter.takeEvents(0, 0).map((e) => e.id), ["evt2"]);
  });

  it("does not expose an anonymous status endpoint", () => {
    const adapter = createAdapter({ token: "t" });
    const res = mockRes();
    adapter._httpHandler({ method: "GET", url: "/", headers: {} }, res);
    assert.equal(res.statusCode, 405);
  });
});

// ---------------------------------------------------------------- qq extensions

describe("onebot12 qq extension actions", () => {
  it("maps mute and kick onto the group service", async () => {
    const calls = [];
    const adapter = createAdapter();
    const ctx = adapter._ctx();
    ctx.bridge.session = {
      getGroupService: () => ({
        setMemberShutUp: async (...args) => { calls.push(["mute", ...args]); return { result: 0 }; },
        kickMember: async (...args) => { calls.push(["kick", ...args]); return { result: 0 }; },
      }),
    };

    const mute = await handleAction({
      action: "set_group_member_mute",
      params: { group_id: "555", user_id: "777", duration: 60 },
    }, ctx);
    assert.equal(mute.status, "ok");
    assert.deepEqual(calls[0], ["mute", "555", [{ uid: "777", timeStamp: 60 }]]);

    await handleAction({
      action: "qq.kick_group_member",
      params: { group_id: "555", user_id: "777", reject_add_request: true },
    }, ctx);
    assert.deepEqual(calls[1], ["kick", "555", ["777"], true]);
  });

  it("keeps explicit false and zero semantics", async () => {
    const calls = [];
    const adapter = createAdapter();
    const ctx = adapter._ctx();
    ctx.bridge.session = {
      getGroupService: () => ({
        setMemberShutUp: async (...args) => { calls.push(["mute", ...args]); return { result: 0 }; },
        setGroupShutUp: async (...args) => { calls.push(["whole", ...args]); return { result: 0 }; },
        kickMember: async (...args) => { calls.push(["kick", ...args]); return { result: 0 }; },
      }),
    };

    await handleAction({
      action: "qq.set_group_member_mute",
      params: { group_id: "1", user_id: "2", duration: 0 },
    }, ctx);
    assert.deepEqual(calls[0], ["mute", "1", [{ uid: "2", timeStamp: 0 }]]);

    await handleAction({ action: "qq.set_group_whole_mute", params: { group_id: "1", duration: 0 } }, ctx);
    assert.deepEqual(calls[1], ["whole", "1", false]);

    await handleAction({
      action: "qq.kick_group_member",
      params: { group_id: "1", user_id: "2", reject_add_request: false },
    }, ctx);
    assert.deepEqual(calls[2], ["kick", "1", ["2"], false]);
  });

  it("requires card but allows an explicit empty string", async () => {
    const calls = [];
    const adapter = createAdapter();
    const ctx = adapter._ctx();
    ctx.bridge.session = {
      getGroupService: () => ({
        modifyMemberCardName: async (...args) => { calls.push(args); return { result: 0 }; },
      }),
    };

    const missing = await handleAction({
      action: "qq.set_group_member_card",
      params: { group_id: "555", user_id: "777" },
    }, ctx);
    assert.equal(missing.retcode, 10003);
    assert.equal(calls.length, 0);

    const clear = await handleAction({
      action: "qq.set_group_member_card",
      params: { group_id: "555", user_id: "777", card: "" },
    }, ctx);
    assert.equal(clear.status, "ok");
    assert.deepEqual(calls[0], ["555", "777", ""]);
  });

  it("returns 34000 when the group service rejects a write", async () => {
    const cases = [
      ["qq.set_group_member_card", { group_id: "1", user_id: "2", card: "x" }, "modifyMemberCardName"],
      ["qq.set_group_member_mute", { group_id: "1", user_id: "2", duration: 10 }, "setMemberShutUp"],
      ["qq.set_group_whole_mute", { group_id: "1", duration: 10 }, "setGroupShutUp"],
      ["qq.kick_group_member", { group_id: "1", user_id: "2" }, "kickMember"],
    ];
    for (const [action, params, method] of cases) {
      const adapter = createAdapter();
      const ctx = adapter._ctx();
      ctx.bridge.session = {
        getGroupService: () => ({ [method]: async () => ({ result: 1, errMsg: "denied" }) }),
      };
      const res = await handleAction({ action, params }, ctx);
      assert.equal(res.retcode, 34000, action);
      assert.match(res.message, /denied/, action);
    }
  });

  it("routes nudge to group or friend poke", async () => {
    const groupCtx = createCtx();
    await handleAction({ action: "qq.send_nudge", params: { group_id: "555", user_id: "777" } }, groupCtx);
    assert.equal(groupCtx.calls[0].name, "group_poke");
    assert.equal(groupCtx.calls[0].params.user_id, "777");

    const friendCtx = createCtx();
    await handleAction({ action: "qq.send_nudge", params: { user_id: "777" } }, friendCtx);
    assert.equal(friendCtx.calls[0].name, "friend_poke");
  });

  it("surfaces platform rejection for admin and like", async () => {
    const adminCtx = createAdapter()._ctx();
    adminCtx.bridge.session = {
      getGroupService: () => ({ setMemberRole: async () => ({ result: 1, errMsg: "denied" }) }),
    };
    const admin = await handleAction({
      action: "qq.set_group_member_admin",
      params: { group_id: "1", user_id: "2", enable: true },
    }, adminCtx);
    assert.equal(admin.retcode, 34000);
    assert.match(admin.message, /denied/);

    const likeCtx = createAdapter()._ctx();
    likeCtx.bridge.session = {
      getProfileService: () => ({ getUidByUin: async () => ({ uidInfo: new Map([["777", "u_777"]]) }) }),
      getProfileLikeService: () => ({ setBuddyProfileLike: async () => { throw new Error("platform denied"); } }),
    };
    const like = await handleAction({ action: "qq.send_like", params: { user_id: "777" } }, likeCtx);
    assert.equal(like.retcode, 34000);
    assert.match(like.message, /platform denied/);
  });

  it("defaults send_like times to 10 and caps at 20", async () => {
    const captured = [];
    const ctx = createAdapter()._ctx();
    ctx.bridge.session = {
      getProfileService: () => ({ getUidByUin: async () => ({ uidInfo: new Map([["777", "u_777"]]) }) }),
      getProfileLikeService: () => ({
        setBuddyProfileLike: async (args) => { captured.push(args.doLikeCount); return { result: 0 }; },
      }),
    };

    assert.equal((await handleAction({ action: "qq.send_like", params: { user_id: "777" } }, ctx)).status, "ok");
    assert.equal((await handleAction({ action: "qq.send_like", params: { user_id: "777", times: 99 } }, ctx)).status, "ok");
    assert.deepEqual(captured, [10, 20]);

    const bad = await handleAction({ action: "qq.send_like", params: { user_id: "777", times: 0 } }, ctx);
    assert.equal(bad.retcode, 10003);
  });

  it("reports unsupported group history instead of ok []", async () => {
    const res = await handleAction({ action: "qq.get_group_msg_history", params: { group_id: "555" } }, createCtx());
    assert.equal(res.status, "failed");
    assert.equal(res.retcode, 10002);
    assert.match(res.message, /暂不支持/);
  });
});

// ---------------------------------------------------------------- channel

function channelMsg(overrides = {}) {
  return {
    msgId: "9876543210001",
    chatType: 3,
    peerUid: "67890",
    guildId: "12345",
    senderUin: "777",
    msgTime: "1700000000",
    msgType: 1,
    sendNickName: "nick",
    elements: [{ textElement: { content: "channel hi", atType: 0 } }],
    ...overrides,
  };
}

describe("onebot12 channel support", () => {
  it("emits message.channel for chatType=3 messages", () => {
    const adapter = createAdapter();
    adapter.pushEvent("nodeIKernelMsgListener", "onRecvMsg", channelMsg());

    const socket = fakeSocket();
    adapter.forwardClients.add(socket);
    adapter.pushEvent("nodeIKernelMsgListener", "onRecvMsg", channelMsg({ msgId: "9876543210002" }));

    const event = socket.sent[0];
    assert.equal(event.type, "message");
    assert.equal(event.detail_type, "channel");
    assert.equal(event.guild_id, "12345");
    assert.equal(event.channel_id, "67890");
    assert.equal(event.user_id, "777");
    assert.equal(event.alt_message, "channel hi");
  });

  it("emits channel_message_delete on channel recall", () => {
    const adapter = createAdapter();
    const socket = fakeSocket();
    adapter.forwardClients.add(socket);

    adapter.pushEvent("nodeIKernelMsgListener", "onRecvMsg", channelMsg());
    const messageId = socket.sent[0].message_id;

    adapter.pushEvent("nodeIKernelMsgListener", "onMsgInfoListUpdate", {
      msgId: "9876543210001",
      chatType: 3,
      peerUid: "67890",
      guildId: "12345",
      senderUin: "777",
      recallTime: "1700000001",
    });

    const recall = socket.sent[1];
    assert.equal(recall.detail_type, "channel_message_delete");
    assert.equal(recall.message_id, messageId);
    assert.equal(recall.guild_id, "12345");
    assert.equal(recall.channel_id, "67890");
  });

  it("caches self-sent channel messages without emitting them", () => {
    const adapter = createAdapter();
    const socket = fakeSocket();
    adapter.forwardClients.add(socket);
    adapter.pushEvent("nodeIKernelMsgListener", "onAddSendMsg", channelMsg({ msgId: "5550001" }));
    assert.equal(socket.sent.length, 0);
    assert.ok(adapter.eventTranslator._msgIdMap.has("5550001"));
  });

  it("sends channel messages with a chatType=3 peer", async () => {
    const sent = [];
    const bridge = {
      eventUin: "10001",
      selfInfo: { uin: "10001", nickName: "Waylay" },
      _sessionEpoch: 0,
      isOnline: () => true,
      session: {
        getGuildService: () => ({}),
        getMsgService: () => ({
          sendMsg: async (type, peer, elements) => {
            sent.push({ peer, elements });
            return { msgId: "999" };
          },
          getRichMediaFilePathForGuild: () => "",
        }),
      },
    };
    const translator = new EventTranslator(bridge);
    const ctx = {
      adapter: {},
      bridge,
      eventTranslator: translator,
      selfId: "10001",
      isOnline: () => true,
      callV11: async () => ({}),
    };

    const res = await handleAction({
      action: "send_message",
      params: {
        detail_type: "channel",
        guild_id: "12345",
        channel_id: "67890",
        message: [{ type: "text", data: { text: "hi" } }],
      },
    }, ctx);

    assert.equal(res.status, "ok");
    assert.deepEqual(sent[0].peer, { chatType: 3, peerUid: "67890", guildId: "12345" });
    assert.equal(typeof res.data.message_id, "string");
  });

  it("refuses channel sends when the mode has no channel routing", async () => {
    const res = await handleAction({
      action: "send_message",
      params: { detail_type: "channel", guild_id: "12345", channel_id: "67890", message: "hi" },
    }, createCtx());
    assert.equal(res.retcode, 34001);
    assert.match(res.message, /GuildService/);
  });

  it("reports 34001 when the kernel has no GuildService", async () => {
    const ctx = createCtx();
    ctx.bridge = { ...createMockBridge(), session: {} };
    const res = await handleAction({ action: "get_guild_list", params: {} }, ctx);
    assert.equal(res.retcode, 34001);
    assert.match(res.message, /GuildService/);
  });

  it("normalizes guild, channel and member lists from the guild service", async () => {
    const ctx = createCtx();
    ctx.bridge = {
      ...createMockBridge(),
      session: {
        getGuildService: () => ({
          getGuildList: async () => ({ result: 0, guilds: [{ guildId: "12345", guildName: "G" }] }),
          getChannelList: async () => ({ result: 0, channels: [{ channelId: "67890", channelName: "C" }] }),
          getGuildMemberList: async () => ({ result: 0, members: [{ tinyId: "777", nick: "nick", cardName: "card" }] }),
        }),
      },
    };

    assert.deepEqual((await handleAction({ action: "get_guild_list", params: {} }, ctx)).data,
      [{ guild_id: "12345", guild_name: "G" }]);
    assert.deepEqual((await handleAction({ action: "get_channel_list", params: { guild_id: "12345" } }, ctx)).data,
      [{ channel_id: "67890", channel_name: "C" }]);
    assert.equal((await handleAction({ action: "get_channel_info", params: { guild_id: "12345", channel_id: "67890" } }, ctx)).data.channel_name, "C");
    assert.deepEqual((await handleAction({ action: "get_guild_member_list", params: { guild_id: "12345" } }, ctx)).data,
      [{ user_id: "777", user_name: "nick", user_displayname: "card" }]);
  });

  it("reports 34001 when the guild service lacks a write method", async () => {
    const ctx = createCtx();
    ctx.bridge = { ...createMockBridge(), session: { getGuildService: () => ({}) } };
    const res = await handleAction({
      action: "set_channel_name",
      params: { guild_id: "12345", channel_id: "67890", channel_name: "new" },
    }, ctx);
    assert.equal(res.retcode, 34001);
    assert.match(res.message, /setChannelName/);

  });

  it("recalls channel messages with chatType=3 and guildId", async () => {
    const adapter = createAdapter();
    const ctx = adapter._ctx();
    const shortId = ctx.eventTranslator.createShortId("3_67890_1");
    ctx.eventTranslator.cacheMsg(shortId, { _chatType: 3, _peerUid: "67890", _guildId: "12345" });

    let recalled = null;
    ctx.bridge.session = {
      getGuildService: () => ({}),
      getMsgService: () => ({
        recallMsg: async (peer, ids) => { recalled = { peer, ids }; return { result: 0 }; },
      }),
    };

    const res = await handleAction({ action: "delete_message", params: { message_id: String(shortId) } }, ctx);
    assert.equal(res.status, "ok");
    assert.deepEqual(recalled.peer, { chatType: 3, peerUid: "67890", guildId: "12345" });
  });

  it("refuses channel recall when the mode has no channel routing", async () => {
    const adapter = createAdapter();
    const ctx = adapter._ctx();
    const shortId = ctx.eventTranslator.createShortId("3_67890_2");
    ctx.eventTranslator.cacheMsg(shortId, { _chatType: 3, _peerUid: "67890", _guildId: "12345" });
    ctx.bridge.session = { getMsgService: () => ({ recallMsg: async () => ({ result: 0 }) }) };

    const res = await handleAction({ action: "delete_message", params: { message_id: String(shortId) } }, ctx);
    assert.equal(res.retcode, 34001);
  });
});

// ---------------------------------------------------------------- channel review regressions

describe("onebot12 channel review regressions", () => {
  it("invalidates guild queries when the session changes mid-flight", async () => {
    const ctx = createCtx();
    let resolveList;
    const bridge = {
      ...createMockBridge(),
      _sessionEpoch: 1,
      session: {
        getGuildService: () => ({
          getGuildList: () => new Promise((resolve) => { resolveList = resolve; }),
        }),
      },
    };
    ctx.bridge = bridge;

    const pending = handleAction({ action: "get_guild_list", params: {} }, ctx);
    bridge._sessionEpoch = 2; // 切换账号 / 重置会话
    resolveList({ result: 0, guilds: [{ guildId: "1", guildName: "old-account" }] });

    const res = await pending;
    assert.equal(res.status, "failed");
    assert.equal(res.retcode, 34000);
    assert.match(res.message, /会话已切换/);
  });

  it("rejects stale guild info fallback instead of returning the new account", async () => {
    const ctx = createCtx();
    let resolveList;
    const bridge = {
      ...createMockBridge(),
      _sessionEpoch: 5,
      session: {
        getGuildService: () => ({
          getGuildInfo: async () => ({}),
          getGuildList: () => new Promise((resolve) => { resolveList = resolve; }),
        }),
      },
    };
    ctx.bridge = bridge;

    const pending = handleAction({ action: "get_guild_info", params: { guild_id: "12345" } }, ctx);
    await new Promise((r) => setTimeout(r, 10));
    bridge._sessionEpoch = 6;
    resolveList({ result: 0, guilds: [{ guildId: "12345", guildName: "new-account" }] });

    const res = await pending;
    assert.equal(res.retcode, 34000);
    assert.equal(res.data, null);
  });

  it("treats non-zero GuildService results as platform rejection", async () => {
    const ctx = createCtx();
    ctx.bridge = {
      ...createMockBridge(),
      session: {
        getGuildService: () => ({
          getGuildList: async () => ({ result: 1, errMsg: "denied" }),
          setChannelName: async () => ({ result: 1, errMsg: "denied" }),
        }),
      },
    };

    const list = await handleAction({ action: "get_guild_list", params: {} }, ctx);
    assert.equal(list.retcode, 34000);
    assert.match(list.message, /denied/);

    const rename = await handleAction({
      action: "set_channel_name",
      params: { guild_id: "1", channel_id: "2", channel_name: "x" },
    }, ctx);
    assert.equal(rename.retcode, 34000);
  });

  it("paginates guild members and reports missing members as 35000", async () => {
    const page1 = Array.from({ length: 200 }, (_, i) => ({ tinyId: String(1000 + i), nick: `u${i}` }));
    const page2 = [{ tinyId: "999999999999999999", nick: "last" }];
    const starts = [];
    const ctx = createCtx();
    ctx.bridge = {
      ...createMockBridge(),
      session: {
        getGuildService: () => ({
          getGuildMemberList: async (guildId, start) => {
            starts.push(start);
            return start === 0
              ? { result: 0, members: page1, hasMore: true }
              : { result: 0, members: page2, hasMore: false };
          },
        }),
      },
    };

    const info = await handleAction({
      action: "get_guild_member_info",
      params: { guild_id: "1", user_id: "999999999999999999" },
    }, ctx);
    assert.equal(info.status, "ok");
    assert.equal(info.data.user_name, "last");
    assert.deepEqual(starts, [0, 200]);

    const missing = await handleAction({
      action: "get_guild_member_info",
      params: { guild_id: "1", user_id: "404" },
    }, ctx);
    assert.equal(missing.retcode, 35000);
  });

  it("reports missing channel members as 35000", async () => {
    const ctx = createCtx();
    ctx.bridge = {
      ...createMockBridge(),
      session: {
        getGuildService: () => ({
          getChannelMemberList: async () => ({ result: 0, members: [] }),
        }),
      },
    };
    const res = await handleAction({
      action: "get_channel_member_info",
      params: { guild_id: "1", channel_id: "2", user_id: "404" },
    }, ctx);
    assert.equal(res.retcode, 35000);
  });

  it("maps reply ids to short ids and keeps 19-digit ids as strings", () => {
    const adapter = createAdapter();
    const socket = fakeSocket();
    adapter.forwardClients.add(socket);

    const nativeId = "9876543210001";
    const shortId = adapter.eventTranslator.createShortId(nativeId);
    adapter.pushEvent("nodeIKernelMsgListener", "onRecvMsg", {
      msgId: nativeId,
      chatType: 3,
      peerUid: "67890",
      guildId: "12345",
      senderUin: "1234567890123456789",
      msgTime: "1700000000",
      msgType: 1,
      sendNickName: "nick",
      elements: [
        { textElement: { content: "hi", atType: 0 } },
        { replyElement: { sourceMsgIdInRecords: nativeId } },
      ],
    });

    const event = socket.sent[0];
    assert.equal(event.message_id, String(shortId));
    assert.equal(event.user_id, "1234567890123456789");
    const reply = event.message.find((seg) => seg.type === "reply");
    assert.equal(reply.data.message_id, String(shortId));
  });

  it("recalls channel messages when the kernel only reports peerUin", async () => {
    const adapter = createAdapter();
    const socket = fakeSocket();
    adapter.forwardClients.add(socket);
    adapter.pushEvent("nodeIKernelMsgListener", "onRecvMsg", {
      msgId: "3_67890_1",
      chatType: 3,
      peerUin: "67890",
      guildId: "12345",
      senderUin: "777",
      msgTime: "1700000000",
      msgType: 1,
      elements: [{ textElement: { content: "x", atType: 0 } }],
    });
    const event = socket.sent[0];

    const ctx = adapter._ctx();
    let recalled = null;
    ctx.bridge.session = {
      getGuildService: () => ({}),
      getMsgService: () => ({
        recallMsg: async (peer, ids) => { recalled = { peer, ids }; return { result: 0 }; },
      }),
    };

    const res = await handleAction({ action: "delete_message", params: { message_id: event.message_id } }, ctx);
    assert.equal(res.status, "ok");
    assert.deepEqual(recalled.peer, { chatType: 3, peerUid: "67890", guildId: "12345" });
  });
  it("fails channel sends when sendMsg explicitly rejects, but keeps async media path", async () => {
    const makeCtx = (sendResult, translatorOverride) => {
      const bridge = {
        ...createMockBridge(),
        session: {
          getGuildService: () => ({}),
          getMsgService: () => ({
            sendMsg: async () => sendResult,
            getRichMediaFilePathForGuild: () => "",
          }),
        },
      };
      const translator = new EventTranslator(bridge);
      if (translatorOverride) translatorOverride(translator);
      return {
        adapter: {},
        bridge,
        eventTranslator: translator,
        selfId: "10001",
        isOnline: () => true,
        callV11: async () => ({}),
      };
    };
    const params = {
      detail_type: "channel",
      guild_id: "1",
      channel_id: "2",
      message: [{ type: "text", data: { text: "hi" } }],
    };

    const denied = await handleAction({ action: "send_message", params }, makeCtx({ result: 1, errMsg: "denied" }));
    assert.equal(denied.retcode, 34000);
    assert.match(denied.message, /denied/);

    let mediaCtx;
    const asyncMedia = await handleAction({ action: "send_message", params }, mediaCtx = makeCtx({ result: -1 }, (translator) => {
      translator.waitForSendMsg = () => ({ promise: Promise.resolve({ msgId: "42" }), cancel() {} });
    }));
    assert.equal(asyncMedia.status, "ok");
    assert.equal(mediaCtx.eventTranslator.resolveShortId(Number(asyncMedia.data.message_id)), "42");
  });

  it("blocks leave_guild while the account is offline", async () => {
    let quitCalls = 0;
    const ctx = createCtx();
    ctx.bridge = {
      ...createMockBridge(),
      isOnline: () => false,
      session: {
        getGuildService: () => ({
          quitGuild: async () => { quitCalls++; return { result: 0 }; },
        }),
      },
    };
    const res = await handleAction({ action: "leave_guild", params: { guild_id: "1" } }, ctx);
    assert.equal(res.retcode, 34000);
    assert.equal(quitCalls, 0);
  });

  it("flags incomplete member lists instead of claiming a member is missing", async () => {
    const total = 20001;
    const ctx = createCtx();
    ctx.bridge = {
      ...createMockBridge(),
      session: {
        getGuildService: () => ({
          getGuildMemberList: async (guildId, start) => {
            const count = Math.max(0, Math.min(200, total - start));
            return {
              result: 0,
              members: Array.from({ length: count }, (_, i) => ({ tinyId: String(start + i + 1) })),
              hasMore: start + count < total,
            };
          },
        }),
      },
    };

    const list = await handleAction({ action: "get_guild_member_list", params: { guild_id: "1" } }, ctx);
    assert.equal(list.data.length, 100 * 200);

    const info = await handleAction({
      action: "get_guild_member_info",
      params: { guild_id: "1", user_id: "20001" },
    }, ctx);
    assert.equal(info.retcode, 34000);
    assert.match(info.message, /结果不完整/);
  });

});
