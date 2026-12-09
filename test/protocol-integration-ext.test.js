"use strict";

const { describe, test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Module = require("node:module");

const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === "ws") {
    try { return origLoad.call(this, request, parent, isMain); }
    catch { return { WebSocketServer: class { on() {} }, WebSocket: { OPEN: 1 } }; }
  }
  return origLoad.call(this, request, parent, isMain);
};

const { encodePb, decodePb } = require("../src/protocol/pb");
const { MsgMetaStore } = require("../src/protocol/msg-store");
const { ProtocolSession } = require("../src/protocol/session");
const { EventTranslator } = require("../src/onebot/events");
const { handlers } = require("../src/onebot/actions");
const handleAction = (action, params, bridge, translator) => handlers[action](params, bridge, translator);

function createMockHarness(msgStore) {
  const oidbCalls = [];
  const rawSsoCalls = [];
  const client = {
    session: { uin: 1732167820, uid: "u_self" },
    callOidb: async (command, service, bodyBuf) => {
      oidbCalls.push({ command, service, body: decodePb(bodyBuf) });
      if (command === 0x6d8 && service === 1) {
        return encodePb((w) => {
          w.message(2, (inner) => {
            inner.varint(1, 0);
            inner.bool(4, true);
            inner.message(5, (item) => {
              item.varint(1, 2);
              item.message(2, (folder) => {
                folder.string(1, "/folder_docs");
                folder.string(2, "/");
                folder.string(3, "Docs");
                folder.varint(4, 1700000001);
                folder.varint(5, 1700000002);
                folder.varint(6, 123456);
                folder.string(7, "Alice");
                folder.varint(8, 3);
              });
            });
            inner.message(5, (item) => {
              item.varint(1, 1);
              item.message(3, (file) => {
                file.string(1, "/file_readme");
                file.string(2, "readme.pdf");
                file.varint(3, 4096);
                file.varint(4, 102);
                file.varint(6, 1700000010);
                file.varint(7, 1700900010);
                file.varint(8, 1700000020);
                file.varint(9, 7);
                file.varint(14, 654321);
                file.string(15, "Bob");
              });
            });
          });
        });
      }
      if (command === 0x6d8 && service === 2) {
        return encodePb((w) => {
          w.message(3, (inner) => {
            inner.varint(1, 0);
            inner.varint(4, 42);
            inner.varint(6, 10000);
            inner.bool(7, false);
          });
        });
      }
      if (command === 0x6d8 && service === 3) {
        return encodePb((w) => {
          w.message(4, (inner) => {
            inner.varint(1, 0);
            inner.varint(4, 10737418240);
            inner.varint(5, 2097152);
          });
        });
      }
      if (command === 0x6d6 && service === 2) {
        return encodePb((w) => {
          w.message(3, (inner) => {
            inner.varint(1, 0);
            inner.string(4, "1.2.3.4");
            inner.string(5, "gzc-download.ftn.qq.com");
            inner.bytes(6, Buffer.from("deadbeef", "hex"));
            inner.string(11, "ck=1");
          });
        });
      }
      if (command === 0x6d7 && service === 0) {
        return encodePb((w) => {
          w.message(1, (inner) => {
            inner.varint(1, 0);
            inner.message(4, (f) => {
              f.string(1, "/new_folder_id");
              f.string(3, "Slides");
            });
          });
        });
      }
      if (command === 0xeac) {
        return encodePb((w) => w.string(1, ""));
      }
      return encodePb((w) => {
        // Generic retCode=0 wrapper for 0x6d6 / 0x6d7 delete/move/rename
        w.message(2, (m) => m.varint(1, 0));
        w.message(4, (m) => m.varint(1, 0));
        w.message(6, (m) => m.varint(1, 0));
      });
    },
    sendRawSso: async (cmd, payload) => {
      rawSsoCalls.push({ cmd, payload: decodePb(payload) });
      return Buffer.alloc(0);
    },
  };

  let translator = null;
  const bridge = {
    selfInfo: { uin: "1732167820", uid: "u_self", nickName: "Bot" },
    config: {},
    msgStore,
    session: null,
    _dispatchKernelEvent(listenerName, eventName, data) {
      translator?.translate(listenerName, eventName, data);
    },
  };
  const session = new ProtocolSession(bridge, client, { msgStore });
  bridge.session = session;
  translator = new EventTranslator(bridge);
  return { bridge, session, translator, oidbCalls, rawSsoCalls };
}

describe("Protocol persistent MsgMetaStore & extended Oidb OneBot integration", () => {
  test("Persisted msgId <-> seq metadata survives restart for delete_msg, set_essence_msg, and set_msg_emoji_like", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "waylay-proto-int-"));
    const storePath = path.join(dir, "msg-store.json");

    try {
      // Session 1: record group + friend message metadata and flush to disk
      const store1 = MsgMetaStore.load(storePath, { flushDebounceMs: 5000 });
      const h1 = createMockHarness(store1);
      h1.session.recordMsgMeta("2_614990477_9001", {
        chatType: 2,
        groupUin: 614990477,
        msgSeq: 9001,
        clientSeq: 111,
        random: 987654,
        timestamp: 1796700000,
      });
      h1.session.recordMsgMeta("1_u_friend_42", {
        chatType: 1,
        peerUin: 10001,
        peerUid: "u_friend",
        msgSeq: 42,
        clientSeq: 77,
        random: 555666,
        timestamp: 1796700005,
      });
      store1.close();

      // Session 2: cold restart with empty EventTranslator cache
      const store2 = MsgMetaStore.load(storePath);
      const h2 = createMockHarness(store2);

      assert.equal(h2.session.resolveMsgIdBySeq(2, "614990477", 9001), "2_614990477_9001");
      assert.equal(h2.session.resolveMsgIdBySeq(1, "u_friend", 42), "1_u_friend_42");

      // Set & delete essence using persisted msgId (verifies random=987654 carried across restart!)
      await handleAction("set_essence_msg", { message_id: "2_614990477_9001" }, h2.bridge, h2.translator);
      await handleAction("delete_essence_msg", { message_id: "2_614990477_9001" }, h2.bridge, h2.translator);
      assert.equal(h2.oidbCalls[0].command, 0xeac);
      assert.equal(h2.oidbCalls[0].service, 1);
      assert.equal(Number(h2.oidbCalls[0].body.varint(1)), 614990477);
      assert.equal(Number(h2.oidbCalls[0].body.varint(2)), 9001);
      assert.equal(Number(h2.oidbCalls[0].body.varint(3)), 987654);
      assert.equal(h2.oidbCalls[1].command, 0xeac);
      assert.equal(h2.oidbCalls[1].service, 2);

      // Add & remove emoji reaction via OneBot set_msg_emoji_like
      await handleAction(
        "set_msg_emoji_like",
        { message_id: "2_614990477_9001", emoji_id: "66", set: true },
        h2.bridge,
        h2.translator
      );
      await handleAction(
        "set_msg_emoji_like",
        { message_id: "2_614990477_9001", emoji_id: "128077", set: false },
        h2.bridge,
        h2.translator
      );
      assert.equal(h2.oidbCalls[2].command, 0x9082);
      assert.equal(h2.oidbCalls[2].service, 1);
      assert.equal(Number(h2.oidbCalls[2].body.varint(5)), 1); // QQ face
      assert.equal(h2.oidbCalls[3].command, 0x9082);
      assert.equal(h2.oidbCalls[3].service, 2);
      assert.equal(Number(h2.oidbCalls[3].body.varint(5)), 2); // Unicode emoji

      // Recall both group & friend messages after restart via delete_msg
      await handleAction("delete_msg", { message_id: "2_614990477_9001" }, h2.bridge, h2.translator);
      await handleAction("delete_msg", { message_id: "1_u_friend_42" }, h2.bridge, h2.translator);
      assert.equal(h2.rawSsoCalls.length, 2);
      assert.equal(h2.rawSsoCalls[0].cmd, "trpc.msg.msg_svc.MsgService.SsoGroupRecallMsg");
      assert.equal(h2.rawSsoCalls[1].cmd, "trpc.msg.msg_svc.MsgService.SsoC2CRecallMsg");

      store2.close();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("OneBot group file actions work end-to-end in protocol mode", async () => {
    const store = new MsgMetaStore();
    const { bridge, translator, oidbCalls } = createMockHarness(store);

    const root = await handleAction("get_group_root_files", { group_id: 614990477 }, bridge, translator);
    assert.equal(root.folders.length, 1);
    assert.equal(root.folders[0].folder_id, "/folder_docs");
    assert.equal(root.folders[0].folder_name, "Docs");
    assert.equal(root.files.length, 1);
    assert.equal(root.files[0].file_id, "/file_readme");
    assert.equal(root.files[0].file_name, "readme.pdf");
    assert.equal(root.files[0].file_size, 4096);

    const sub = await handleAction(
      "get_group_files_by_folder",
      { group_id: 614990477, folder_id: "/folder_docs" },
      bridge,
      translator
    );
    assert.equal(sub.files.length, 1);
    assert.equal(oidbCalls[1].body.message(2).string(3), "/folder_docs");

    const fsInfo = await handleAction("get_group_file_system_info", { group_id: 614990477 }, bridge, translator);
    assert.deepEqual(fsInfo, {
      file_count: 42,
      limit_count: 10000,
      used_space: 2097152,
      total_space: 10737418240,
    });

    const urlRes = await handleAction(
      "get_group_file_url",
      { group_id: 614990477, file_id: "/file_readme", busid: 102, file_name: "readme.pdf" },
      bridge,
      translator
    );
    assert.equal(urlRes.url, "https://gzc-download.ftn.qq.com/ftn_handler/deadbeef/?fname=readme.pdf");

    await handleAction("create_group_file_folder", { group_id: 614990477, name: "Slides" }, bridge, translator);
    await handleAction("move_group_file", { group_id: 614990477, file_id: "/file_readme", folder_id: "/new_folder_id" }, bridge, translator);
    await handleAction("delete_group_file", { group_id: 614990477, file_id: "/file_readme", busid: 102 }, bridge, translator);
    await handleAction("delete_group_folder", { group_id: 614990477, folder_id: "/new_folder_id" }, bridge, translator);

    const cmds = oidbCalls.map((c) => `0x${c.command.toString(16)}_${c.service}`);
    assert.ok(cmds.includes("0x6d8_1"));
    assert.ok(cmds.includes("0x6d8_2"));
    assert.ok(cmds.includes("0x6d8_3"));
    assert.ok(cmds.includes("0x6d6_2"));
    assert.ok(cmds.includes("0x6d7_0"));
    assert.ok(cmds.includes("0x6d6_5"));
    assert.ok(cmds.includes("0x6d6_3"));
    assert.ok(cmds.includes("0x6d7_1"));
  });
});
