"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const { EventTranslator } = require("../src/onebot/events");
const { handlers: onebotHandlers } = require("../src/onebot/actions");
const { MilkyEventTranslator } = require("../src/milky/events");
const { handlers: milkyHandlers } = require("../src/milky/actions");
const { GroupMemberPreload } = require("../src/adapter-session");

function makeBridge(getNextMemberList) {
  let destroyed = 0;
  return {
    selfInfo: { uin: "10000", uid: "u_self", nick: "bot" },
    isOnline: () => true,
    get destroyedScenes() { return destroyed; },
    session: {
      getMsgService: () => ({}),
      getGroupService: () => ({
        createMemberListScene: (groupCode, name) => `${groupCode}:${name}`,
        getNextMemberList,
        destroyMemberListScene: async () => { destroyed++; },
      }),
    },
  };
}

test("OneBot get_group_member_info and get_group_member_list preserve owner/admin/member roles and metadata", async () => {
  const bridge = makeBridge(async () => ({ errCode: 0 }));
  const translator = new EventTranslator(bridge);

  translator.translate("nodeIKernelGroupListener", "onMemberListChange", {
    groupCode: "88888",
    infos: new Map([
      ["u_owner", {
        uin: "1001", nick: "OwnerNick", cardName: "Boss", role: 4,
        joinTime: 1700000001, lastSpeakTime: 1700001001, memberLevel: 42,
        memberSpecialTitle: "Founder", shutUpTime: 0,
      }],
      ["u_admin", {
        uin: "1002", nick: "AdminNick", cardName: "Mod", role: 3,
        joinTime: 1700000002, lastSpeakTime: 1700001002, memberLevel: 21,
        specialTitle: "Guard", shutUpTime: 0,
      }],
      ["u_member", {
        uin: "1003", nick: "MemberNick", cardName: "", role: 2,
        joinTime: 1700000003, lastSpeakTime: 1700001003, memberRealLevel: 5,
        specialTitle: "", shutUpTime: 1700009999,
      }],
    ]),
  });

  const owner = await onebotHandlers.get_group_member_info({ group_id: 88888, user_id: 1001 }, bridge, translator);
  assert.equal(owner.role, "owner");
  assert.equal(owner.card, "Boss");
  assert.equal(owner.join_time, 1700000001);
  assert.equal(owner.last_sent_time, 1700001001);
  assert.equal(owner.level, "42");
  assert.equal(owner.title, "Founder");

  const admin = await onebotHandlers.get_group_member_info({ group_id: 88888, user_id: 1002 }, bridge, translator);
  assert.equal(admin.role, "admin");
  assert.equal(admin.card, "Mod");
  assert.equal(admin.title, "Guard");

  const member = await onebotHandlers.get_group_member_info({ group_id: 88888, user_id: 1003 }, bridge, translator);
  assert.equal(member.role, "member");
  assert.equal(member.level, "5");
  assert.equal(member.shut_up_timestamp, 1700009999);

  const list = await onebotHandlers.get_group_member_list({ group_id: 88888 }, bridge, translator);
  const rolesByUin = new Map(list.map((m) => [m.user_id, m.role]));
  assert.deepEqual(rolesByUin, new Map([
    [1001, "owner"],
    [1002, "admin"],
    [1003, "member"],
  ]));
});

test("get_group_member_info fetches role when cache only has partial entry from onRecvMsg and supports no_cache", async () => {
  let fetches = 0;
  let currentRole = 3;
  const bridge = makeBridge(async () => {
    fetches++;
    return {
      errCode: 0,
      result: {
        infos: new Map([
          ["u_admin", { uin: "2002", nick: "AdminNick", cardName: "AdminCard", role: currentRole }],
        ]),
      },
    };
  });
  const translator = new EventTranslator(bridge);

  // Incoming message from another member creates a partial cache entry for the group
  translator.translate("nodeIKernelMsgListener", "onRecvMsg", [{
    msgId: "m0",
    chatType: 2,
    peerUin: "99999",
    senderUin: "2001",
    senderUid: "u_other",
    sendNickName: "OtherNick",
    senderMemberName: "OtherCard",
    elements: [{ elementType: 1, textElement: { content: "hey" } }],
  }]);
  // Incoming message from admin creates a partial cache entry (no role yet)
  translator.translate("nodeIKernelMsgListener", "onRecvMsg", [{
    msgId: "m1",
    chatType: 2,
    peerUin: "99999",
    senderUin: "2002",
    senderUid: "u_admin",
    sendNickName: "AdminNick",
    senderMemberName: "AdminCard",
    elements: [{ elementType: 1, textElement: { content: "hi" } }],
  }]);

  assert.equal(translator.getGroupMember("99999", "2002").role, undefined);

  // Should fetch because role is missing, and return "admin" directly from getNextMemberList result
  const info1 = await onebotHandlers.get_group_member_info({ group_id: 99999, user_id: 2002 }, bridge, translator);
  assert.equal(fetches, 1);
  assert.equal(info1.role, "admin");

  // Cached hit should not refetch
  const info2 = await onebotHandlers.get_group_member_info({ group_id: 99999, user_id: 2002 }, bridge, translator);
  assert.equal(fetches, 1);
  assert.equal(info2.role, "admin");

  // no_cache should force a refresh and pick up updated role
  currentRole = 2;
  const info3 = await onebotHandlers.get_group_member_info({ group_id: 99999, user_id: 2002, no_cache: true }, bridge, translator);
  assert.equal(fetches, 2);
  assert.equal(info3.role, "member");
});

test("onRecvMsg preserves cached role and enriches sender.role; group_admin gray tip updates cached role", async () => {
  const bridge = makeBridge(async () => ({ errCode: 0 }));
  const translator = new EventTranslator(bridge);

  translator.translate("nodeIKernelGroupListener", "onMemberInfoChange", [
    "77777",
    0,
    new Map([["u_mod", { uin: "3003", nick: "Mod", cardName: "ModCard", role: 3, memberLevel: 12, specialTitle: "VIP" }]]),
  ]);

  const events = translator.translate("nodeIKernelMsgListener", "onRecvMsg", [{
    msgId: "m2",
    chatType: 2,
    peerUin: "77777",
    senderUin: "3003",
    senderUid: "u_mod",
    sendNickName: "Mod",
    senderMemberName: "ModCard",
    elements: [{ elementType: 1, textElement: { content: "hello" } }],
  }]);

  assert.equal(events.length, 1);
  assert.equal(events[0].sender.role, "admin");
  assert.equal(events[0].sender.level, "12");
  assert.equal(events[0].sender.title, "VIP");
  // Partial recordGroupMember from onRecvMsg must not wipe cached role
  assert.equal(translator.getGroupMember("77777", "3003").role, 3);

  // Admin unset gray tip updates cached role to member (2)
  translator.translate("nodeIKernelMsgListener", "onRecvMsg", [{
    msgId: "m3",
    msgType: 5,
    chatType: 2,
    peerUin: "77777",
    elements: [{
      grayTipElement: {
        subElementType: 4,
        groupElement: { type: 13, memberUin: "3003", memberUid: "u_mod" },
      },
    }],
  }]);
  const afterUnset = await onebotHandlers.get_group_member_info({ group_id: 77777, user_id: 3003 }, bridge, translator);
  assert.equal(afterUnset.role, "member");

  // Admin set gray tip updates cached role back to admin (3)
  translator.translate("nodeIKernelMsgListener", "onRecvMsg", [{
    msgId: "m4",
    msgType: 5,
    chatType: 2,
    peerUin: "77777",
    elements: [{
      grayTipElement: {
        subElementType: 4,
        groupElement: { type: 5, memberUin: "3003", memberUid: "u_mod" },
      },
    }],
  }]);
  const afterSet = await onebotHandlers.get_group_member_info({ group_id: 77777, user_id: 3003 }, bridge, translator);
  assert.equal(afterSet.role, "admin");
});

test("Milky get_group_member_info/list and GroupMemberPreload preserve roles from direct getNextMemberList results", async () => {
  const bridge = makeBridge(async () => ({
    errCode: 0,
    result: {
      infos: new Map([
        ["u_owner", { uin: "4001", nick: "Owner", cardName: "Lead", role: 4 }],
        ["u_admin", { uin: "4002", nick: "Admin", cardName: "", role: 3 }],
      ]),
    },
  }));
  const translator = new MilkyEventTranslator(bridge);
  translator.translate("nodeIKernelGroupListener", "onGroupListUpdate", [0, [{ groupCode: "55555", groupName: "G" }]]);

  const preload = new GroupMemberPreload({ bridge, eventTranslator: translator }, "milky_preload_");
  await preload.load(translator);

  const owner = await milkyHandlers.get_group_member_info({ group_id: "55555", user_id: "4001" }, bridge, translator);
  assert.equal(owner.role, "owner");

  const list = await milkyHandlers.get_group_member_list({ group_id: "55555" }, bridge, translator);
  assert.deepEqual(list.map((m) => [m.user_id, m.role]), [
    ["4001", "owner"],
    ["4002", "admin"],
  ]);
  assert.equal(bridge.destroyedScenes, 1);
});
