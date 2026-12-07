"use strict";

const { describe, test } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Module = require("node:module");
const { EventEmitter } = require("node:events");

const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === "ws") {
    try { return origLoad.call(this, request, parent, isMain); }
    catch { return { WebSocketServer: class { on() {} }, WebSocket: { OPEN: 1 } }; }
  }
  return origLoad.call(this, request, parent, isMain);
};

const { encodePb, decodePb, encodeVarint } = require("../src/protocol/pb");
const { BinaryWriter, BinaryReader, Prefix } = require("../src/protocol/binary");
const { teaEncrypt, teaDecrypt } = require("../src/protocol/crypto");
const { EncryptType, EMPTY_KEY } = require("../src/protocol/sso");
const { decodeOidb, encodeOidb } = require("../src/protocol/system");
const { decodePushMsg, encodeNtElementsToPb, PushMsgType } = require("../src/protocol/message");
const oidb = require("../src/protocol/oidb");
const { SessionStore } = require("../src/protocol/session-store");
const { SignClient } = require("../src/protocol/sign");
const { ProtocolBridge } = require("../src/protocol/bridge");
const { OneBotAdapter } = require("../src/onebot/adapter");
const { MilkyAdapter } = require("../src/milky/adapter");

function buildServerSsoFrame({
  protocol = 12,
  authFlag = EncryptType.WithD2Key,
  uin = "1732167820",
  sequence = 1,
  retCode = 0,
  command = "",
  payload = Buffer.alloc(0),
  d2Key = EMPTY_KEY,
}) {
  const inner = new BinaryWriter();
  inner.barrier(Prefix.UINT_32 | Prefix.INCLUDE_PREFIX, (head) => {
    head.writeUInt32(sequence);
    head.writeInt32(retCode);
    head.writeString("", Prefix.UINT_32 | Prefix.INCLUDE_PREFIX);
    head.writeString(command, Prefix.UINT_32 | Prefix.INCLUDE_PREFIX);
    head.writeBytes(Buffer.alloc(0), Prefix.UINT_32 | Prefix.INCLUDE_PREFIX);
    head.writeInt32(0);
    head.writeBytes(Buffer.alloc(0), Prefix.UINT_32 | Prefix.LENGTH_ONLY);
  });
  inner.writeBytes(payload, Prefix.UINT_32 | Prefix.INCLUDE_PREFIX);

  const enc = authFlag === EncryptType.WithD2Key
    ? teaEncrypt(inner.toBuffer(), d2Key)
    : (authFlag === EncryptType.WithEmptyKey ? teaEncrypt(inner.toBuffer(), EMPTY_KEY) : inner.toBuffer());

  const frame = new BinaryWriter();
  frame.barrier(Prefix.UINT_32 | Prefix.INCLUDE_PREFIX, (w) => {
    w.writeUInt32(protocol);
    w.writeUInt8(authFlag);
    w.writeUInt8(0);
    w.writeString(String(uin), Prefix.UINT_32 | Prefix.INCLUDE_PREFIX);
    w.writeBytes(enc);
  });
  return frame.toBuffer();
}

function decodeClientPacket(packet, d2Key) {
  const r = new BinaryReader(packet.subarray(4));
  const proto = r.readUInt32();
  const auth = r.readUInt8();
  if (proto === 13) {
    const seq = r.readUInt32();
    return { proto, seq, cmd: "Heartbeat.Alive", payload: Buffer.alloc(0) };
  }
  r.readPrefixedBytes(Prefix.UINT_32 | Prefix.INCLUDE_PREFIX); // d2
  r.readUInt8();
  r.readPrefixedString(Prefix.UINT_32 | Prefix.INCLUDE_PREFIX); // uin
  const enc = r.readBytes();
  const plain = auth === EncryptType.WithD2Key ? teaDecrypt(enc, d2Key) : teaDecrypt(enc, EMPTY_KEY);
  const sr = new BinaryReader(plain);
  const head = sr.readPrefixedBytes(Prefix.UINT_32 | Prefix.INCLUDE_PREFIX);
  const payload = sr.readPrefixedBytes(Prefix.UINT_32 | Prefix.INCLUDE_PREFIX);
  const hr = new BinaryReader(head);
  const seq = hr.readUInt32();
  hr.skip(20);
  hr.readPrefixedBytes(Prefix.UINT_32 | Prefix.INCLUDE_PREFIX); // a2
  const cmd = hr.readPrefixedString(Prefix.UINT_32 | Prefix.INCLUDE_PREFIX);
  return { proto, seq, cmd, payload };
}

class MockSocket extends EventEmitter {
  constructor(onWrite) {
    super();
    this.destroyed = false;
    this._onWrite = onWrite;
  }
  setKeepAlive() {}
  setNoDelay() {}
  write(buf, cb) {
    this._onWrite?.(Buffer.from(buf), this);
    cb?.();
    return true;
  }
  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.emit("close");
  }
}

describe("Protocol Phase 2 message codecs & Oidb", () => {
  test("decodePushMsg decodes group text, @mention, face, reply, and image into NTQQ RawMessage", () => {
    const pushBuf = encodePb((w) => {
      w.message(1, (msg) => {
        msg.message(1, (rh) => {
          rh.varint(1, 10001);
          rh.string(2, "u_sender_10001");
          rh.message(8, (grp) => {
            grp.varint(1, 987654321);
            grp.string(4, "测试群名片");
            grp.string(7, "测试群");
          });
        });
        msg.message(2, (ch) => {
          ch.varint(1, PushMsgType.GROUP_MESSAGE);
          ch.varint(4, 123456);
          ch.varint(5, 88);
          ch.varint(6, 1796600000);
          ch.varint(12, 777777777777n);
        });
        msg.message(3, (body) => {
          body.message(1, (rt) => {
            // Reply
            rt.message(2, (el) => {
              el.message(45, (s) => {
                s.bytes(1, encodeVarint(87));
                s.varint(2, 20002);
                s.varint(3, 1796599990);
              });
            });
            // @mention
            rt.message(2, (el) => {
              el.message(1, (t) => {
                t.string(1, "@橡飘飘");
                t.bytes(12, encodePb((r) => {
                  r.varint(3, 2);
                  r.varint(4, 1732167820);
                  r.string(9, "u_self");
                }));
              });
            });
            // Text
            rt.message(2, (el) => {
              el.message(1, (t) => t.string(1, " 你好"));
            });
            // Face
            rt.message(2, (el) => {
              el.message(2, (f) => f.varint(1, 178));
            });
          });
        });
      });
    });

    const decoded = decodePushMsg(pushBuf, 1732167820);
    assert.equal(decoded.kind, "message");
    const raw = decoded.rawMessage;
    assert.equal(raw.chatType, 2);
    assert.equal(raw.peerUid, "987654321");
    assert.equal(raw.senderUin, "10001");
    assert.equal(raw.senderUid, "u_sender_10001");
    assert.equal(raw.sendMemberName, "测试群名片");
    assert.equal(raw.msgSeq, "88");
    assert.equal(raw.elements.length, 4);
    assert.equal(raw.elements[0].replyElement.replayMsgSeq, "87");
    assert.equal(raw.elements[1].textElement.atType, 2);
    assert.equal(raw.elements[1].textElement.atUid, "1732167820");
    assert.equal(raw.elements[2].textElement.content, " 你好");
    assert.equal(raw.elements[3].faceElement.faceIndex, 178);
  });

  test("encodeNtElementsToPb encodes text, @all, @member, face, and reply", () => {
    const elems = encodeNtElementsToPb(
      [
        { elementType: 1, textElement: { content: "hi ", atType: 0 } },
        { elementType: 1, textElement: { content: "@全体成员", atType: 1 } },
        { elementType: 1, textElement: { content: "@小明", atType: 2, atUid: "12345" } },
        { elementType: 6, faceElement: { faceIndex: 66 } },
      ],
      { resolveUid: (u) => (u === "12345" ? "u_12345" : "") }
    );
    assert.equal(elems.length, 4);
    assert.equal(decodePb(elems[0]).message(1).string(1), "hi ");
    const atAllResv = decodePb(decodePb(elems[1]).message(1).bytes(12));
    assert.equal(atAllResv.int32(3), 1);
    const atMemberResv = decodePb(decodePb(elems[2]).message(1).bytes(12));
    assert.equal(atMemberResv.int32(3), 2);
    assert.equal(atMemberResv.varint(4), 12345n);
    assert.equal(atMemberResv.string(9), "u_12345");
    assert.equal(decodePb(elems[3]).message(2).int32(1), 66);
  });

  test("permissionToNtRole maps Oidb 0xfe7_3 permissions (1=owner->4, 2=admin->3, 0=member->2)", () => {
    assert.equal(oidb.permissionToNtRole(1), 4);
    assert.equal(oidb.permissionToNtRole(2), 3);
    assert.equal(oidb.permissionToNtRole(0), 2);
  });
});

describe("Protocol Phase 2 end-to-end OneBot & Milky integration", () => {
  test("ProtocolBridge + OneBotAdapter + MilkyAdapter handle bootstrap, MsgPush, send_group_msg, member role, mute, recall, and like", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "waylay-proto-p2-"));
    const d2Key = crypto.randomBytes(16);
    const session = new SessionStore({ deviceName: "p2-test" });
    session.uin = 1732167820;
    session.uid = "u_self_1732";
    session.updateCredentials({
      a1: Buffer.alloc(16, 1),
      a2: Buffer.alloc(16, 2),
      d2: Buffer.alloc(16, 3),
      d2Key,
    });
    session.save(path.join(dir, "session-store.json"));

    let sockRef = null;
    const sentOidbs = [];
    const sentPbMsgs = [];
    const recalls = [];

    const signClient = new SignClient({
      url: "http://mock-sign",
      fetchImpl: async (url) => {
        if (url.endsWith("appinfo")) return { ok: false, status: 404 };
        return { ok: true, json: async () => ({ code: 0, value: { sec_sign: "aabb", sec_token: "", sec_extra: "" } }) };
      },
    });

    const bridge = new ProtocolBridge({
      mode: "protocol",
      protocolDataDir: dir,
      signClient,
      qrcodePath: path.join(dir, "qrcode.png"),
      createSocket: () => {
        sockRef = new MockSocket((packet, sock) => {
          const { seq, cmd, payload } = decodeClientPacket(packet, d2Key);
          let respPayload = Buffer.alloc(0);

          if (cmd === "trpc.qq_new_tech.status_svc.StatusService.Register") {
            respPayload = encodePb((w) => w.string(2, "register success"));
          } else if (cmd.startsWith("OidbSvcTrpcTcp.")) {
            const reqOidb = decodeOidb(payload);
            sentOidbs.push({ cmd, command: reqOidb.command, service: reqOidb.service, body: reqOidb.body });
            let body = Buffer.alloc(0);

            if (reqOidb.command === 0xfe1 && reqOidb.service === 2) {
              // FetchUserInfo
              body = encodePb((w) => {
                w.message(1, (b) => {
                  b.varint(3, 1732167820);
                  b.message(2, (props) => {
                    props.message(2, (s) => { s.varint(1, 20002); s.string(2, "橡飘飘"); });
                  });
                });
              });
            } else if (reqOidb.command === 0xfe5 && reqOidb.service === 2) {
              // FetchGroups
              body = encodePb((w) => {
                w.message(2, (g) => {
                  g.varint(3, 987654321);
                  g.message(4, (info) => {
                    info.varint(3, 500);
                    info.varint(4, 42);
                    info.string(5, "纯协议测试群");
                  });
                });
              });
            } else if (reqOidb.command === 0xfd4 && reqOidb.service === 1) {
              // FetchFriends
              body = encodePb((w) => {
                w.bool(3, true);
                w.message(102, (c) => { c.varint(1, 0); c.string(2, "我的好友"); });
                w.message(101, (f) => {
                  f.string(1, "u_friend_888");
                  f.varint(2, 0);
                  f.varint(3, 888888);
                  f.message(10001, (b) => {
                    b.varint(1, 1);
                    b.message(2, (p) => {
                      p.message(2, (s) => { s.varint(1, 20002); s.string(2, "好友A"); });
                      p.message(2, (s) => { s.varint(1, 103); s.string(2, "备注A"); });
                    });
                  });
                });
              });
            } else if (reqOidb.command === 0xfe7 && reqOidb.service === 3) {
              // FetchGroupMembers
              body = encodePb((w) => {
                w.varint(1, 987654321);
                // Owner (permission=1)
                w.message(2, (m) => {
                  m.message(1, (id) => { id.string(2, "u_owner"); id.varint(4, 10001); });
                  m.string(10, "群主");
                  m.varint(107, 1);
                });
                // Admin (permission=2)
                w.message(2, (m) => {
                  m.message(1, (id) => { id.string(2, "u_admin"); id.varint(4, 10002); });
                  m.string(10, "管理");
                  m.varint(107, 2);
                });
                // Member (permission=0)
                w.message(2, (m) => {
                  m.message(1, (id) => { id.string(2, "u_member"); id.varint(4, 10003); });
                  m.string(10, "群员");
                  m.varint(107, 0);
                });
              });
            }

            respPayload = encodePb((w) => {
              w.varint(1, reqOidb.command);
              w.varint(2, reqOidb.service);
              w.varint(3, 0);
              w.bytes(4, body);
            });
          } else if (cmd === "MessageSvc.PbSendMsg") {
            sentPbMsgs.push(decodePb(payload));
            respPayload = encodePb((w) => {
              w.varint(1, 0);
              w.varint(3, 1796600100);
              w.varint(11, 501);
            });
          } else if (cmd === "trpc.msg.msg_svc.MsgService.SsoGroupRecallMsg") {
            recalls.push(decodePb(payload));
          }

          const reply = buildServerSsoFrame({
            protocol: cmd === "Heartbeat.Alive" ? 13 : 12,
            authFlag: cmd === "Heartbeat.Alive" ? EncryptType.None : EncryptType.WithD2Key,
            sequence: seq,
            command: cmd,
            payload: respPayload,
            d2Key,
          });
          queueMicrotask(() => sock.emit("data", reply));
        });
        queueMicrotask(() => sockRef.emit("connect"));
        return sockRef;
      },
    });
    bridge.client.aliveIntervalMs = 60000;

    const onebot = new OneBotAdapter({}, bridge);
    const milky = new MilkyAdapter({}, bridge);
    const obEvents = [];
    const mkEvents = [];
    onebot._broadcast = (e) => obEvents.push(e);
    milky._broadcast = (e) => mkEvents.push(e);
    bridge.setOneBotAdapter(onebot);
    bridge.setMilkyAdapter(milky);

    try {
      await bridge.init();
      await bridge._bootstrapPromise;

      // 1. Self profile, group list, friend list bootstrapped cleanly
      assert.equal(bridge.selfInfo.nickName, "橡飘飘");

      const loginInfo = await onebot._handleAction("get_login_info", {}, "e1");
      assert.equal(loginInfo.data.user_id, 1732167820);
      assert.equal(loginInfo.data.nickname, "橡飘飘");

      const groupList = await onebot._handleAction("get_group_list", {}, "e2");
      assert.equal(groupList.retcode, 0);
      assert.equal(groupList.data.length, 1);
      assert.equal(groupList.data[0].group_id, 987654321);
      assert.equal(groupList.data[0].group_name, "纯协议测试群");

      const friendList = await onebot._handleAction("get_friend_list", {}, "e3");
      assert.equal(friendList.retcode, 0);
      assert.equal(friendList.data.length, 1);
      assert.equal(friendList.data[0].user_id, 888888);
      assert.equal(friendList.data[0].remark, "备注A");

      // 2. Group member list & accurate owner/admin/member role resolution
      const ownerInfo = await onebot._handleAction("get_group_member_info", { group_id: 987654321, user_id: 10001 }, "e4");
      assert.equal(ownerInfo.data.role, "owner");
      const adminInfo = await onebot._handleAction("get_group_member_info", { group_id: 987654321, user_id: 10002 }, "e5");
      assert.equal(adminInfo.data.role, "admin");
      const memberInfo = await onebot._handleAction("get_group_member_info", { group_id: 987654321, user_id: 10003 }, "e6");
      assert.equal(memberInfo.data.role, "member");

      // 3. Incoming MsgPush translates to BOTH OneBot v11 AND Milky events!
      const incomingPush = buildServerSsoFrame({
        sequence: 90001,
        command: "trpc.msg.olpush.OlPushService.MsgPush",
        payload: encodePb((w) => {
          w.message(1, (msg) => {
            msg.message(1, (rh) => {
              rh.varint(1, 10003);
              rh.string(2, "u_member");
              rh.message(8, (g) => { g.varint(1, 987654321); g.string(4, "群员名片"); g.string(7, "纯协议测试群"); });
            });
            msg.message(2, (ch) => {
              ch.varint(1, PushMsgType.GROUP_MESSAGE);
              ch.varint(4, 999);
              ch.varint(5, 500);
              ch.varint(6, 1796600050);
              ch.varint(12, 999000111n);
            });
            msg.message(3, (b) => {
              b.message(1, (rt) => {
                rt.message(2, (el) => el.message(1, (t) => t.string(1, "hello waylay")));
              });
            });
          });
        }),
        d2Key,
      });
      sockRef.emit("data", incomingPush);

      const obMsg = obEvents.find((e) => e.post_type === "message" && e.message_type === "group");
      assert.ok(obMsg, "OneBot group message event should be emitted");
      assert.equal(obMsg.group_id, 987654321);
      assert.equal(obMsg.user_id, 10003);
      assert.equal(obMsg.raw_message, "hello waylay");

      const mkMsg = mkEvents.find((e) => e.event_type === "message_receive");
      assert.ok(mkMsg, "Milky message_receive event should be emitted");
      assert.equal(String(mkMsg.data.peer_id), "987654321");

      // 4. Outgoing OneBot send_group_msg + delete_msg (recall)
      const sendRes = await onebot._handleAction(
        "send_group_msg",
        { group_id: 987654321, message: [{ type: "at", data: { qq: "10003" } }, { type: "text", data: { text: " pong" } }] },
        "e7"
      );
      assert.equal(sendRes.retcode, 0);
      assert.ok(sendRes.data.message_id > 0);
      assert.equal(sentPbMsgs.length, 1);

      const recallRes = await onebot._handleAction("delete_msg", { message_id: sendRes.data.message_id }, "e8");
      assert.equal(recallRes.retcode, 0);
      assert.equal(recalls.length, 1);
      assert.equal(recalls[0].varint(2), 987654321n);
      assert.equal(recalls[0].message(3).varint(1), 501n);

      // 5. Group mute & profile like
      const muteRes = await onebot._handleAction("set_group_ban", { group_id: 987654321, user_id: 10003, duration: 60 }, "e9");
      assert.equal(muteRes.retcode, 0);
      assert.ok(sentOidbs.some((o) => o.command === 0x1253 && o.service === 1));

      const likeRes = await onebot._handleAction("send_like", { user_id: 888888, times: 5 }, "e10");
      assert.equal(likeRes.retcode, 0);
      assert.ok(sentOidbs.some((o) => o.command === 0x7e5 && o.service === 104));

      // 6. Group poke & friend nudge (including is_self via src/nudge.js -> sendNudge)
      const gPoke = await onebot._handleAction("group_poke", { group_id: 987654321, user_id: 10003 }, "e11");
      assert.equal(gPoke.retcode, 0);
      const fPoke = await onebot._handleAction("friend_poke", { user_id: 888888 }, "e12");
      assert.equal(fPoke.retcode, 0);
      const { handlers: milkyHandlers } = require("../src/milky/actions");
      const { runAction } = require("../src/adapter-session");
      const selfNudge = await runAction(milky, milkyHandlers.send_friend_nudge, { user_id: 888888, is_self: true });
      assert.deepEqual(selfNudge, {});

      const pokes = sentOidbs.filter((o) => o.command === 0xed3 && o.service === 1).map((o) => decodePb(o.body));
      assert.equal(pokes.length, 3);
      assert.equal(pokes[0].varint(1), 10003n);
      assert.equal(pokes[0].varint(2), 987654321n);
      assert.equal(pokes[1].varint(1), 888888n);
      assert.equal(pokes[1].varint(5), 888888n);
      // is_self=true: targetUin is self (1732167820), friendUin is chatUin (888888)
      assert.equal(pokes[2].varint(1), 1732167820n);
      assert.equal(pokes[2].varint(5), 888888n);
    } finally {
      onebot.resetSession();
      milky.resetSession();
      await bridge.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
