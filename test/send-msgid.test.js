"use strict";

const test = require("node:test");
const assert = require("node:assert");

const { EventTranslator } = require("../src/onebot/events");
const { MilkyEventTranslator } = require("../src/milky/events");
const { handlers: onebotHandlers } = require("../src/onebot/actions");
const { handlers: milkyHandlers } = require("../src/milky/actions");
const { VERSION } = require("../src/version");

function makeFakeBridge(translator, emittedMsgId = "7788109884627222704", emittedSeq = "21036") {
  const recalled = [];
  const bridge = {
    selfInfo: { uin: "10001", uid: "u_self", nickName: "Tester" },
    session: {
      getMsgService: () => ({
        sendMsg: async (_msgId, peer, elements) => {
          // Simulate NTQQ: sendMsg returns { result: 0 } with no msgId,
          // while onAddSendMsg fires asynchronously with the real msgId.
          setImmediate(() => {
            translator.translate("nodeIKernelMsgListener", "onAddSendMsg", {
              msgId: emittedMsgId,
              msgSeq: "0",
              chatType: peer.chatType,
              peerUid: peer.peerUid,
              peerUin: peer.peerUid,
              senderUin: "10001",
              sendNickName: "Tester",
              msgTime: String(Math.floor(Date.now() / 1000)),
              elements,
            });
            setImmediate(() => {
              translator.translate("nodeIKernelMsgListener", "onMsgInfoListUpdate", [{
                msgId: emittedMsgId,
                msgSeq: emittedSeq,
                chatType: peer.chatType,
                peerUid: peer.peerUid,
                peerUin: peer.peerUid,
                recallTime: "0",
              }]);
            });
          });
          return { result: 0, errMsg: "" };
        },
        recallMsg: async (peer, msgIds) => {
          recalled.push({ peer, msgIds });
          return { result: 0 };
        },
      }),
    },
  };
  return { bridge, recalled };
}

test("OneBot get_version_info returns package.json VERSION", async () => {
  const info = await onebotHandlers.get_version_info({}, {}, {});
  assert.strictEqual(info.app_version, VERSION);
  assert.strictEqual(info.app_full_name, `waylay v${VERSION}`);
});

test("OneBot send_group_msg captures real msgId via onAddSendMsg, caches for get_msg and delete_msg, and refreshes _ntMsgSeq", async () => {
  const translator = new EventTranslator({ selfInfo: { uin: "10001", uid: "u_self", nickName: "Tester" } });
  const { bridge, recalled } = makeFakeBridge(translator, "7788000000000000001", "9988");
  translator.bridge = bridge;

  const r1 = await onebotHandlers.send_group_msg({ group_id: 614990477, message: "hello" }, bridge, translator);
  assert.ok(r1.message_id > 0);
  assert.strictEqual(translator.resolveShortId(r1.message_id), "7788000000000000001");

  const got = await onebotHandlers.get_msg({ message_id: r1.message_id }, bridge, translator);
  assert.ok(got);
  assert.strictEqual(got.raw_message, "hello");

  // Wait a tick for onMsgInfoListUpdate to refresh _ntMsgSeq
  await new Promise((r) => setTimeout(r, 20));
  assert.strictEqual(translator.getCachedMsg(r1.message_id)._ntMsgSeq, "9988");

  await onebotHandlers.delete_msg({ message_id: r1.message_id }, bridge, translator);
  assert.strictEqual(recalled.length, 1);
  assert.deepStrictEqual(recalled[0].msgIds, ["7788000000000000001"]);
  assert.strictEqual(recalled[0].peer.peerUid, "614990477");
});

test("OneBot consecutive sends get distinct message_ids instead of colliding on '0'", async () => {
  const translator = new EventTranslator({ selfInfo: { uin: "10001", uid: "u_self", nickName: "Tester" } });
  let counter = 1;
  const bridge = {
    selfInfo: { uin: "10001", uid: "u_self", nickName: "Tester" },
    session: {
      getMsgService: () => ({
        sendMsg: async (_id, peer, elements) => {
          const nextId = `778800000000000000${counter++}`;
          setImmediate(() => {
            translator.translate("nodeIKernelMsgListener", "onAddSendMsg", {
              msgId: nextId,
              msgSeq: String(counter),
              chatType: peer.chatType,
              peerUid: peer.peerUid,
              peerUin: peer.peerUid,
              senderUin: "10001",
              msgTime: "1796030000",
              elements,
            });
          });
          return { result: 0 };
        },
      }),
    },
  };
  translator.bridge = bridge;

  const a = await onebotHandlers.send_group_msg({ group_id: 614990477, message: "msg1" }, bridge, translator);
  const b = await onebotHandlers.send_group_msg({ group_id: 614990477, message: "msg2" }, bridge, translator);
  assert.notStrictEqual(a.message_id, b.message_id);
  assert.strictEqual(translator.resolveShortId(a.message_id), "7788000000000000001");
  assert.strictEqual(translator.resolveShortId(b.message_id), "7788000000000000002");
});

test("Milky send_group_message captures real msgId via onAddSendMsg and caches for get_message", async () => {
  const translator = new MilkyEventTranslator({ selfInfo: { uin: "10001", uid: "u_self", nickName: "Tester" } });
  const { bridge } = makeFakeBridge(translator, "7788000000000000099", "4321");
  translator.bridge = bridge;

  const res = await milkyHandlers.send_group_message({
    group_id: 614990477,
    message: [{ type: "text", data: { text: "hi milky" } }],
  }, bridge, translator);

  assert.ok(res.message_seq > 0);
  assert.strictEqual(translator.resolveSeq(res.message_seq), "7788000000000000099");

  const got = await milkyHandlers.get_message({ message_seq: res.message_seq }, bridge, translator);
  assert.ok(got);
  assert.strictEqual(got.peer_id, "614990477");

  await new Promise((r) => setTimeout(r, 20));
  assert.strictEqual(translator.getCachedMsg(res.message_seq)._ntMsgSeq, "4321");
});
