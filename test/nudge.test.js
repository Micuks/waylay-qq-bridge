"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");
const { Readable } = require("node:stream");

const originalLoad = Module._load;
Module._load = function (name, ...args) {
  if (name === "ws") {
    try { return originalLoad.call(this, name, ...args); }
    catch { return { WebSocketServer: class {}, WebSocket: { OPEN: 1 } }; }
  }
  return originalLoad.call(this, name, ...args);
};
const { handlers: milkyHandlers } = require("../src/milky/actions");
const { MilkyEventTranslator } = require("../src/milky/events");
const { MilkyAdapter } = require("../src/milky/adapter");
const { handlers: onebotHandlers } = require("../src/onebot/actions");
const { EventTranslator } = require("../src/onebot/events");
const { OneBotAdapter } = require("../src/onebot/adapter");
Module._load = originalLoad;

function createMockBridge({
  selfUin = "100001",
  online = true,
  sendNudgeImpl = async () => ({ result: 0, errMsg: "" }),
  hasSendNudge = true,
  uidInfo = new Map(),
  buddyCategories = [],
} = {}) {
  const calls = [];
  const msgService = hasSendNudge
    ? {
        sendNudge: async (peer, targetUin, chatUin) => {
          calls.push({ peer, targetUin, chatUin });
          return await sendNudgeImpl(peer, targetUin, chatUin);
        },
      }
    : {};

  const bridge = {
    _sessionEpoch: 1,
    wrapper: {},
    selfInfo: { uin: selfUin, uid: "u_self", nickName: "bot" },
    isOnline: () => online,
    calls,
    session: online
      ? {
          getMsgService: () => msgService,
          getProfileService: () => ({
            getUidByUin: async (_tag, uins) => {
              const out = new Map();
              for (const u of uins) {
                if (uidInfo.has(u)) out.set(u, uidInfo.get(u));
              }
              return { uidInfo: out };
            },
          }),
          getBuddyService: () => ({
            getBuddyList: async () => ({ data: buddyCategories }),
          }),
          getGroupService: () => ({}),
        }
      : null,
  };

  return bridge;
}

test("Milky send_group_nudge invokes KernelMsgService.sendNudge with group peer and returns empty object", async () => {
  const bridge = createMockBridge();
  const res = await milkyHandlers.send_group_nudge({ group_id: 721800134, user_id: 2829235964 }, bridge);
  assert.deepEqual(res, {});
  assert.deepEqual(bridge.calls, [
    {
      peer: { chatType: 2, peerUid: "721800134", guildId: "" },
      targetUin: "2829235964",
      chatUin: "721800134",
    },
  ]);
});

test("Milky send_friend_nudge resolves uid from cache/profile/buddy list and supports is_self", async () => {
  const bridge = createMockBridge({
    selfUin: "100001",
    uidInfo: new Map([["200002", "u_profile_200002"]]),
    buddyCategories: [
      {
        buddyList: [{ uin: "300003", uid: "u_buddy_300003" }],
      },
    ],
  });
  const translator = new MilkyEventTranslator(bridge);
  translator.recordUinUid("111111", "u_cached_111111");

  await milkyHandlers.send_friend_nudge({ user_id: 111111 }, bridge, translator);
  await milkyHandlers.send_friend_nudge({ user_id: "200002", is_self: true }, bridge, translator);
  await milkyHandlers.send_friend_nudge({ user_id: 300003 }, bridge, translator);

  assert.deepEqual(bridge.calls, [
    {
      peer: { chatType: 1, peerUid: "u_cached_111111", guildId: "" },
      targetUin: "111111",
      chatUin: "111111",
    },
    {
      peer: { chatType: 1, peerUid: "u_profile_200002", guildId: "" },
      targetUin: "100001",
      chatUin: "200002",
    },
    {
      peer: { chatType: 1, peerUid: "u_buddy_300003", guildId: "" },
      targetUin: "300003",
      chatUin: "300003",
    },
  ]);
  assert.equal(translator.getUidByUin("200002"), "u_profile_200002");
  assert.equal(translator.getUidByUin("300003"), "u_buddy_300003");
});

test("Milky nudge actions reject instead of silently succeeding on missing API, bad params, unresolved uid, or non-zero result", async () => {
  const noApiBridge = createMockBridge({ hasSendNudge: false });
  await assert.rejects(
    () => milkyHandlers.send_group_nudge({ group_id: 123, user_id: 456 }, noApiBridge),
    /KernelMsgService\.sendNudge is not available/
  );

  const bridge = createMockBridge({
    sendNudgeImpl: async () => ({ result: 1002, errMsg: "frequency limit" }),
  });
  const translator = new MilkyEventTranslator(bridge);

  await assert.rejects(
    () => milkyHandlers.send_group_nudge({ group_id: 0, user_id: 456 }, bridge),
    /Invalid group_id or user_id/
  );
  await assert.rejects(
    () => milkyHandlers.send_friend_nudge({ user_id: "abc" }, bridge, translator),
    /Invalid user_id/
  );
  await assert.rejects(
    () => milkyHandlers.send_friend_nudge({ user_id: 999999 }, bridge, translator),
    /Unable to resolve uid for friend 999999/
  );
  await assert.rejects(
    () => milkyHandlers.send_group_nudge({ group_id: 123, user_id: 456 }, bridge),
    /frequency limit/
  );
});

test("Milky HTTP /api/send_group_nudge surfaces status=ok on success and status=failed on native error", async () => {
  let nextResult = { result: 0, errMsg: "" };
  const bridge = createMockBridge({
    sendNudgeImpl: async () => nextResult,
  });
  const adapter = new MilkyAdapter({}, bridge);

  const post = (action, body) => new Promise((resolve, reject) => {
    const req = Object.assign(Readable.from([JSON.stringify(body)]), {
      method: "POST",
      url: `/api/${action}`,
      headers: { "content-type": "application/json" },
    });
    const res = {
      destroyed: false,
      setHeader() {},
      writeHead(status) { this.status = status; },
      end(payload) { resolve(JSON.parse(payload)); },
      destroy(err) { this.destroyed = true; reject(err); },
    };
    adapter._handleHttp(req, res);
  });

  assert.deepEqual(await post("send_group_nudge", { group_id: 1001, user_id: 2002 }), {
    status: "ok",
    retcode: 0,
    data: {},
  });

  nextResult = { result: -1, errMsg: "nudge blocked" };
  assert.deepEqual(await post("send_group_nudge", { group_id: 1001, user_id: 2002 }), {
    status: "failed",
    retcode: 1400,
    data: null,
  });
});

test("OneBot group_poke and friend_poke invoke KernelMsgService.sendNudge and propagate errors", async () => {
  const bridge = createMockBridge({
    uidInfo: new Map([["55555", "u_friend_55555"]]),
  });
  const adapter = new OneBotAdapter({}, bridge);

  const okGroup = await adapter._handleAction("group_poke", { group_id: 77777, user_id: 88888 }, "e1");
  assert.deepEqual(okGroup, { status: "ok", retcode: 0, data: null, echo: "e1" });

  const okGroupAlias = await adapter._handleAction("send_group_poke", { group_id: "77777", user_id: "99999" }, "e2");
  assert.deepEqual(okGroupAlias, { status: "ok", retcode: 0, data: null, echo: "e2" });

  const okFriend = await adapter._handleAction("friend_poke", { user_id: 55555 }, "e3");
  assert.deepEqual(okFriend, { status: "ok", retcode: 0, data: null, echo: "e3" });

  assert.deepEqual(bridge.calls, [
    {
      peer: { chatType: 2, peerUid: "77777", guildId: "" },
      targetUin: "88888",
      chatUin: "77777",
    },
    {
      peer: { chatType: 2, peerUid: "77777", guildId: "" },
      targetUin: "99999",
      chatUin: "77777",
    },
    {
      peer: { chatType: 1, peerUid: "u_friend_55555", guildId: "" },
      targetUin: "55555",
      chatUin: "55555",
    },
  ]);

  const badFriend = await adapter._handleAction("friend_poke", { user_id: 66666 }, "e4");
  assert.equal(badFriend.status, "failed");
  assert.equal(badFriend.retcode, 1400);
  assert.match(badFriend.msg, /Unable to resolve uid for friend 66666/);

  assert.equal(onebotHandlers.send_group_poke, onebotHandlers.group_poke);
  const obEt = new EventTranslator(bridge);
  await assert.rejects(() => onebotHandlers.group_poke({ group_id: "", user_id: 1 }, bridge, obEt));
});
