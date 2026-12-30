"use strict";

const { describe, test } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const zlib = require("node:zlib");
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

const { encodePb, decodePb } = require("../src/protocol/pb");
const { BinaryWriter, BinaryReader, Prefix } = require("../src/protocol/binary");
const { teaEncrypt, teaDecrypt } = require("../src/protocol/crypto");
const { EncryptType, EMPTY_KEY } = require("../src/protocol/sso");
const { decodeOidb } = require("../src/protocol/system");
const { intToIpString, packHighwayFrame, unpackHighwayFrame, HighwayUploader } = require("../src/protocol/highway");
const { detectImageMeta, uploadImageAndBuildElems, uploadRecordAndBuildElems, getRichMediaDownloadUrl, parseMsgInfoElem, sendLongMsg, recvLongMsg } = require("../src/protocol/richmedia");
const { decodePushMsg, PushMsgType, encodeOutgoingElementsAsync } = require("../src/protocol/message");
const oidb = require("../src/protocol/oidb");
const { SessionStore } = require("../src/protocol/session-store");
const { SignClient } = require("../src/protocol/sign");
const { ProtocolBridge } = require("../src/protocol/bridge");
const { OneBotAdapter } = require("../src/onebot/adapter");

// Minimal valid 2x3 PNG header
function makeFakePng(w = 2, h = 3) {
  const b = Buffer.alloc(32, 0);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b, 0);
  b.writeUInt32BE(w, 16);
  b.writeUInt32BE(h, 20);
  return b;
}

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
  if (proto === 13) return { proto, seq: r.readUInt32(), cmd: "Heartbeat.Alive", payload: Buffer.alloc(0) };
  r.readPrefixedBytes(Prefix.UINT_32 | Prefix.INCLUDE_PREFIX);
  r.readUInt8();
  r.readPrefixedString(Prefix.UINT_32 | Prefix.INCLUDE_PREFIX);
  const enc = r.readBytes();
  const plain = auth === EncryptType.WithD2Key ? teaDecrypt(enc, d2Key) : teaDecrypt(enc, EMPTY_KEY);
  const sr = new BinaryReader(plain);
  const head = sr.readPrefixedBytes(Prefix.UINT_32 | Prefix.INCLUDE_PREFIX);
  const payload = sr.readPrefixedBytes(Prefix.UINT_32 | Prefix.INCLUDE_PREFIX);
  const hr = new BinaryReader(head);
  const seq = hr.readUInt32();
  hr.skip(20);
  hr.readPrefixedBytes(Prefix.UINT_32 | Prefix.INCLUDE_PREFIX);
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
  write(buf, cb) { this._onWrite?.(Buffer.from(buf), this); cb?.(); return true; }
  destroy() { if (!this.destroyed) { this.destroyed = true; this.emit("close"); } }
}

describe("Protocol Phase 3 rich media, Highway, LongMsg, and notices", () => {
  test("detectImageMeta detects PNG, GIF, BMP, WebP, JPEG dimensions and hashes", () => {
    const png = detectImageMeta(makeFakePng(640, 480));
    assert.equal(png.ext, "png");
    assert.equal(png.picFormat, 1001);
    assert.equal(png.width, 640);
    assert.equal(png.height, 480);
    assert.equal(png.md5Hex.length, 32);
    assert.equal(png.sha1Hex.length, 40);

    const gifBuf = Buffer.alloc(16, 0);
    gifBuf.write("GIF89a", 0, "ascii");
    gifBuf.writeUInt16LE(120, 6);
    gifBuf.writeUInt16LE(90, 8);
    const gif = detectImageMeta(gifBuf);
    assert.equal(gif.ext, "gif");
    assert.equal(gif.picFormat, 2000);
    assert.equal(gif.width, 120);
    assert.equal(gif.height, 90);
  });

  test("Highway framing, little-endian IP decode, and chunked HTTP upload work end-to-end", async () => {
    assert.equal(intToIpString(0x01020304), "4.3.2.1");

    const f = packHighwayFrame(Buffer.from("head"), Buffer.from("body123"));
    const u = unpackHighwayFrame(f);
    assert.deepEqual(u.head, Buffer.from("head"));
    assert.deepEqual(u.body, Buffer.from("body123"));

    // Mock client answering HttpConn.0x6ff_501
    const mockClient = {
      session: { uin: 1732167820, a2: Buffer.from("a2") },
      sendRawSso: async (cmd) => {
        assert.equal(cmd, "HttpConn.0x6ff_501");
        return encodePb((w) => {
          w.message(0x501, (b) => {
            b.bytes(1, Buffer.from("sig-session-token"));
            b.message(3, (srv) => {
              srv.varint(1, 1);
              srv.message(2, (addr) => {
                addr.varint(1, 1);
                addr.fixed32(2, 0x0100007f); // 127.0.0.1
                addr.varint(3, 8088);
              });
            });
          });
        });
      },
    };

    const uploadedChunks = [];
    const highway = new HighwayUploader(mockClient, {
      blockSize: 10,
      fetchImpl: async (url, init) => {
        assert.equal(url, "http://127.0.0.1:8088/cgi-bin/httpconn?htcmd=0x6FF0087&uin=1732167820");
        const { head, body } = unpackHighwayFrame(init.body);
        const reqHead = decodePb(head);
        uploadedChunks.push({
          cmd: reqHead.message(1).int32(8),
          offset: Number(reqHead.message(2).varint(3)),
          len: body.length,
        });
        const respHead = encodePb((w) => w.varint(3, 0));
        return { ok: true, arrayBuffer: async () => packHighwayFrame(respHead, Buffer.alloc(0)) };
      },
    });

    const data = Buffer.alloc(25, 0xab);
    const msgInfoBuf = encodePb((w) => {
      w.message(1, (b) => b.message(1, (idx) => idx.string(2, "uuid-123")));
    });
    await highway.uploadImage({
      data,
      md5Buf: crypto.createHash("md5").update(data).digest(),
      sha1Buf: crypto.createHash("sha1").update(data).digest(),
      uploadResp: { uKey: "ukey-xyz", ipv4s: [{ outIP: 0x0100007f, outPort: 8088 }], msgInfoBuf },
      isGroup: true,
    });

    assert.equal(uploadedChunks.length, 3); // 10 + 10 + 5
    assert.deepEqual(uploadedChunks.map((c) => c.offset), [0, 10, 20]);
    assert.equal(uploadedChunks[0].cmd, 1004);
  });

  test("protocol video keeps mixed text, uploads both parts and honors fast upload", async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "waylay-video-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const filePath = path.join(dir, "clip.mp4");
    const thumb = path.join(dir, "thumb.png");
    fs.writeFileSync(filePath, Buffer.alloc(1024 * 1024 + 1, 0xab));
    fs.writeFileSync(thumb, makeFakePng());
    const video = { videoElement: { filePath, fileTime: 3, thumbPath: new Map([[0, thumb]]) } };
    const text = { textElement: { content: "caption" } };
    const highway = new HighwayUploader({});
    const uploads = [];
    highway.uploadBuffer = async ({ cmd, extendInfo }) => {
      const ext = decodePb(extendInfo);
      uploads.push([cmd, ext.string(1), ext.string(2)]);
      if (cmd === 1005) {
        const hashes = ext.message(11).bytesList(1);
        assert.equal(hashes.length, 2);
        assert.equal(hashes[0].toString("hex"), "1b144e9300db1d95e4471042b060d98f320c94c6");
      }
    };
    const client = {};
    client.callOidb = async (cmd, svc, req) => {
      const root = decodePb(req);
      const scene = root.message(1).message(2);
      const group = scene.int32(200) === 2;
      assert.deepEqual([cmd, svc], [group ? 0x11ea : 0x11e9, 100]);
      assert.equal(group ? scene.message(202).int32(1) : scene.message(201).string(2), group ? 42 : "u_peer");
      const files = root.message(2).messages(1);
      assert.deepEqual(files.map((f) => [f.int32(2), f.message(1).message(5).int32(1)]), [[0, 2], [100, 1]]);
      return encodePb(w => w.message(2, up => {
        up.message(6, info => {
          for (const id of ["clip", "cover"]) info.message(1, b => b.message(1, i => i.string(2, id)));
        });
        if (group) up.string(1, "v").message(10, sub => sub.varint(1, 100).string(2, "t"));
      }));
    };
    const options = { client, highway, isGroup: true, groupUin: 42 };
    const mixed = await encodeOutgoingElementsAsync([text, video], options);
    assert.equal(mixed.length, 2);
    assert.equal(decodePb(mixed[0]).message(1).string(1), "caption");
    assert.equal(decodePb(mixed[1]).message(53).int32(3), 21);
    const direct = await encodeOutgoingElementsAsync([video], { client, highway, isGroup: false, peerUid: "u_peer" });
    assert.equal(decodePb(direct[0]).message(53).int32(3), 11);
    assert.deepEqual(uploads, [[1005, "clip", "v"], [1006, "cover", "t"]]);
    highway.uploadBuffer = async () => { throw new Error("upload failed"); };
    await assert.rejects(encodeOutgoingElementsAsync([text, video], options), /upload failed/);
  });

  test("uploadImageAndBuildElems + parseMsgInfoElem + getRichMediaDownloadUrl + sendLongMsg/recvLongMsg", async () => {
    const msgInfoBuf = encodePb((w) => {
      w.message(1, (b) => {
        b.message(1, (idx) => {
          idx.message(1, (fi) => {
            fi.varint(1, 32);
            fi.string(2, "abcdef0123456789abcdef0123456789");
            fi.string(4, "pic.png");
            fi.message(5, (ft) => ft.varint(1, 1));
            fi.varint(6, 100);
            fi.varint(7, 200);
          });
          idx.string(2, "uuid-pic-1");
        });
        b.message(2, (pic) => {
          pic.string(1, "/download?appid=1407");
          pic.string(3, "multimedia.nt.qq.com.cn");
        });
      });
    });

    const parsed = parseMsgInfoElem(msgInfoBuf);
    assert.equal(parsed.fileUuid, "uuid-pic-1");
    assert.equal(parsed.width, 100);
    assert.equal(parsed.height, 200);

    let highwayCalled = 0;
    const mockClient = {
      appInfo: { os: "Linux" },
      session: { uin: 1732167820, uid: "u_self" },
      callOidb: async (cmd, svc) => {
        if (cmd === 0x11c4 && svc === 100) {
          return encodePb((w) => {
            w.message(1, (h) => h.varint(2, 0));
            w.message(2, (u) => {
              u.string(1, "ukey-1");
              u.bytes(6, msgInfoBuf);
              u.bytes(8, Buffer.from("compat-custom-face"));
            });
          });
        }
        if (cmd === 0x11c4 && svc === 200) {
          return encodePb((w) => {
            w.message(1, (h) => h.varint(2, 0));
            w.message(3, (dl) => {
              dl.string(1, "&rkey=fresh_rkey_123");
              dl.message(3, (info) => {
                info.string(1, "multimedia.nt.qq.com.cn");
                info.string(2, "/download?fileid=uuid-pic-1");
              });
            });
          });
        }
        if (cmd === 0x126e && svc === 100) {
          return encodePb((w) => {
            w.message(1, (h) => h.varint(2, 0));
            w.message(2, (u) => {
              u.string(1, ""); // fast-upload dedup (empty uKey skips highway!)
              u.bytes(6, msgInfoBuf);
            });
          });
        }
        return Buffer.alloc(0);
      },
      sendRawSso: async (cmd, payload) => {
        if (cmd === "trpc.group.long_msg_interface.MsgService.SsoSendLongMsg") {
          const req = decodePb(payload);
          const gz = req.message(2).bytes(4);
          assert.ok(zlib.gunzipSync(gz).length > 0);
          return encodePb((w) => w.message(2, (r) => r.string(3, "resid_abc_123")));
        }
        if (cmd === "trpc.group.long_msg_interface.MsgService.SsoRecvLongMsg") {
          const transmit = encodePb((w) => {
            w.message(2, (it) => {
              it.string(1, "MultiMsg");
              it.message(2, (mm) => mm.bytes(1, Buffer.from("inner-msg-bytes")));
            });
          });
          return encodePb((w) => w.message(1, (r) => r.bytes(4, zlib.gzipSync(transmit))));
        }
        return Buffer.alloc(0);
      },
    };
    const mockHighway = {
      uploadImage: async () => { highwayCalled++; },
      uploadRecord: async () => { highwayCalled++; },
    };

    const up = await uploadImageAndBuildElems({
      client: mockClient,
      highway: mockHighway,
      data: makeFakePng(100, 200),
      isGroup: true,
      groupUin: 987654321,
    });
    assert.equal(highwayCalled, 1);
    assert.equal(up.elems.length, 2);
    assert.equal(decodePb(up.elems[1]).message(53).int32(1), 48);
    assert.equal(decodePb(up.elems[1]).message(53).int32(3), 20);

    // Record fast-upload dedup skips highway
    const rec = await uploadRecordAndBuildElems({
      client: mockClient,
      highway: mockHighway,
      data: Buffer.from("fake-silk-audio"),
      isGroup: true,
      groupUin: 987654321,
      durationSec: 3,
    });
    assert.equal(highwayCalled, 1);
    assert.equal(decodePb(rec.elems[0]).message(53).int32(3), 22);

    const url = await getRichMediaDownloadUrl(mockClient, parsed.indexNodeBuf, { isGroup: true, kind: "image" });
    assert.equal(url, "https://multimedia.nt.qq.com.cn/download?fileid=uuid-pic-1&rkey=fresh_rkey_123");

    const resId = await sendLongMsg(mockClient, { isGroup: true, peerUin: 987654321, commonMsgBufs: [Buffer.from("m1")] });
    assert.equal(resId, "resid_abc_123");
    const msgs = await recvLongMsg(mockClient, resId, { isGroup: true });
    assert.deepEqual(msgs, [Buffer.from("inner-msg-bytes")]);
  });

  test("ProtocolBridge decodes group recall, increase, decrease, ban, admin notices and forwards to OneBotAdapter", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "waylay-proto-p3-"));
    const d2Key = crypto.randomBytes(16);
    const session = new SessionStore({ deviceName: "p3-test" });
    session.uin = 1732167820;
    session.uid = "u_self";
    session.updateCredentials({
      a1: Buffer.alloc(16, 1),
      a2: Buffer.alloc(16, 2),
      d2: Buffer.alloc(16, 3),
      d2Key,
    });
    session.save(path.join(dir, "session-store.json"));

    let sockRef = null;
    const signClient = new SignClient({
      url: "http://mock-sign",
      fetchImpl: async (url) => {
        if (url.endsWith("appinfo")) return { ok: false, status: 404 };
        return { ok: true, json: async () => ({ code: 0, value: { sec_sign: "aa", sec_token: "", sec_extra: "" } }) };
      },
    });

    const bridge = new ProtocolBridge({
      mode: "protocol",
      protocolDataDir: dir,
      protocolAutoBootstrap: false,
      signClient,
      qrcodePath: path.join(dir, "qrcode.png"),
      createSocket: () => {
        sockRef = new MockSocket((packet, sock) => {
          const { seq, cmd, payload } = decodeClientPacket(packet, d2Key);
          let respPayload = Buffer.alloc(0);
          if (cmd === "trpc.qq_new_tech.status_svc.StatusService.Register") {
            respPayload = encodePb((w) => w.string(2, "register success"));
          } else if (cmd === "trpc.group.long_msg_interface.MsgService.SsoSendLongMsg") {
            respPayload = encodePb((w) => w.message(2, (r) => r.string(3, "fwd_resid_999")));
          } else if (cmd === "MessageSvc.PbSendMsg") {
            respPayload = encodePb((w) => { w.varint(1, 0); w.varint(3, 1796600200); w.varint(11, 777); });
          } else if (cmd.startsWith("OidbSvcTrpcTcp.")) {
            const req = decodeOidb(payload);
            let body = Buffer.alloc(0);
            if (req.command === 0x102a && req.service === 0) {
              body = encodePb((w) => w.message(1, (e) => { e.string(1, "qun.qq.com"); e.string(2, "pskey_val"); }));
            }
            respPayload = encodePb((w) => {
              w.varint(1, req.command);
              w.varint(2, req.service);
              w.varint(3, 0);
              w.bytes(4, body);
            });
          }
          queueMicrotask(() => sock.emit("data", buildServerSsoFrame({
            protocol: cmd === "Heartbeat.Alive" ? 13 : 12,
            authFlag: cmd === "Heartbeat.Alive" ? EncryptType.None : EncryptType.WithD2Key,
            sequence: seq,
            command: cmd,
            payload: respPayload,
            d2Key,
          })));
        });
        queueMicrotask(() => sockRef.emit("connect"));
        return sockRef;
      },
    });
    bridge.client.aliveIntervalMs = 60000;

    const onebot = new OneBotAdapter({}, bridge);
    const obEvents = [];
    onebot._broadcast = (e) => obEvents.push(e);
    bridge.setOneBotAdapter(onebot);

    try {
      await bridge.init();
      bridge.session.recordUinUid("10003", "u_member");
      bridge.session.recordUinUid("10001", "u_admin");

      // 1. Send a group forward message via OneBot send_group_forward_msg -> SsoSendLongMsg
      const fwdRes = await onebot._handleAction("send_group_forward_msg", {
        group_id: 987654321,
        messages: [
          { type: "node", data: { user_id: "10003", nickname: "测试员", content: "第一条转发" } },
          { type: "node", data: { user_id: "10001", nickname: "管理员", content: "第二条转发" } },
        ],
      }, "fwd1");
      assert.equal(fwdRes.retcode, 0);
      assert.ok(fwdRes.data.message_id > 0);

      // 2. Push a GroupRecall (0x2DC subType 17) for seq 777
      const recallHeader = Buffer.alloc(7, 0);
      recallHeader.writeUInt32BE(987654321, 0);
      const recallGen = encodePb((w) => {
        w.message(11, (rec) => {
          rec.string(1, "u_admin");
          rec.message(3, (m) => { m.varint(1, 777); m.string(6, "u_member"); });
        });
      });
      const emitPush = (seq, msgType, subType, msgContentBuf) => {
        const pushBuf = encodePb((w) => {
          w.message(1, (msg) => {
            msg.message(1, (rh) => rh.varint(1, 10001));
            msg.message(2, (ch) => { ch.varint(1, msgType); ch.varint(2, subType); ch.varint(6, 1796600300); });
            msg.message(3, (b) => b.bytes(2, msgContentBuf));
          });
        });
        sockRef.emit("data", buildServerSsoFrame({
          sequence: seq,
          command: "trpc.msg.olpush.OlPushService.MsgPush",
          payload: pushBuf,
          d2Key,
        }));
      };

      emitPush(91001, PushMsgType.EVENT_0x2DC, 17, Buffer.concat([recallHeader, recallGen]));
      const recallEv = obEvents.find((e) => e.notice_type === "group_recall");
      assert.ok(recallEv, "group_recall notice should be emitted");
      assert.equal(recallEv.group_id, 987654321);
      assert.equal(recallEv.message_id, fwdRes.data.message_id);

      // 3. Push GroupMute (0x2DC subType 12)
      emitPush(91002, PushMsgType.EVENT_0x2DC, 12, encodePb((w) => {
        w.varint(1, 987654321);
        w.string(4, "u_admin");
        w.message(5, (info) => info.message(3, (st) => { st.string(1, "u_member"); st.varint(2, 120); }));
      }));
      const banEv = obEvents.find((e) => e.notice_type === "group_ban");
      assert.ok(banEv, "group_ban notice should be emitted");
      assert.equal(banEv.sub_type, "ban");
      assert.equal(banEv.duration, 120);
      assert.equal(banEv.user_id, 10003);

      // 4. Push GroupMemberIncrease (33) and GroupAdminChange (44)
      emitPush(91003, PushMsgType.GROUP_MEMBER_INCREASE, 0, encodePb((w) => {
        w.varint(1, 987654321);
        w.string(3, "u_member");
        w.varint(4, 130);
      }));
      assert.ok(obEvents.some((e) => e.notice_type === "group_increase" && e.user_id === 10003));

      emitPush(91004, PushMsgType.GROUP_ADMIN_CHANGE, 0, encodePb((w) => {
        w.varint(1, 987654321);
        w.message(4, (b) => b.message(2, (t) => t.string(1, "u_member")));
      }));
      assert.ok(obEvents.some((e) => e.notice_type === "group_admin" && e.sub_type === "set" && e.user_id === 10003));

      // 5. Phase 3 Oidb helpers
      const psKeys = await bridge.session.getProfileService().getPsKeys(["qun.qq.com"]);
      assert.equal(psKeys["qun.qq.com"], "pskey_val");
      await oidb.setGroupRequest(bridge.client, { groupUin: 987654321, sequence: 1, accept: 1 });
      await oidb.setFriendRequest(bridge.client, "u_member", true);
      await oidb.deleteFriend(bridge.client, "u_member", false);
      await oidb.setMemberTitle(bridge.client, 987654321, "u_member", "大佬");
    } finally {
      onebot.resetSession();
      await bridge.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
