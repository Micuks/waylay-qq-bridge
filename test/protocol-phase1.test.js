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

const { resolveMode } = require("../src/mode");
const { parseConfig } = require("../src/index");
const { BridgeServer } = require("../src/server");
const { BinaryWriter, BinaryReader, TlvPackBuilder, Prefix, parseTlvMap } = require("../src/protocol/binary");
const { teaEncrypt, teaDecrypt, aesGcmEncrypt, aesGcmDecrypt, createEcdhSession, md5 } = require("../src/protocol/crypto");
const { encodePb, decodePb, encodeVarint, PbWriter } = require("../src/protocol/pb");
const { DEFAULT_LINUX_APP_INFO, normalizeAppInfo, buildQua, getNtLoginPlatform } = require("../src/protocol/app-info");
const { SessionStore } = require("../src/protocol/session-store");
const { SignClient, LINUX_SIGN_COMMANDS } = require("../src/protocol/sign");
const { RequestType, EncryptType, EMPTY_KEY, MAX_INFLATED_PAYLOAD, encodeSsoPacket, decodeSsoPacket } = require("../src/protocol/sso");
const { MsfTransport } = require("../src/protocol/transport");
const { QRCodeState } = require("../src/protocol/wtlogin");
const { encodeOidb, decodeOidb, decodeKickNT } = require("../src/protocol/system");
const { ProtocolClient } = require("../src/protocol/client");
const { ProtocolBridge } = require("../src/protocol/bridge");

/**
 * Helper: build a mock server-to-client SSO frame (with 4-byte inclusive length prefix).
 */
function buildServerSsoFrame({
  protocol = 12,
  authFlag = EncryptType.WithEmptyKey,
  uin = "0",
  sequence = 1,
  retCode = 0,
  extra = "",
  command = "test.cmd",
  payload = Buffer.alloc(0),
  compressed = false,
  d2Key = EMPTY_KEY,
}) {
  const bodyPayload = compressed ? zlib.deflateSync(payload) : payload;
  const inner = new BinaryWriter();
  inner.barrier(Prefix.UINT_32 | Prefix.INCLUDE_PREFIX, (head) => {
    head.writeUInt32(sequence);
    head.writeInt32(retCode);
    head.writeString(extra, Prefix.UINT_32 | Prefix.INCLUDE_PREFIX);
    head.writeString(command, Prefix.UINT_32 | Prefix.INCLUDE_PREFIX);
    head.writeBytes(Buffer.alloc(0), Prefix.UINT_32 | Prefix.INCLUDE_PREFIX); // messageCookie
    head.writeInt32(compressed ? 1 : 0);
    head.writeBytes(Buffer.from([0xaa, 0xbb]), Prefix.UINT_32 | Prefix.LENGTH_ONLY); // reservedField
  });
  inner.writeBytes(bodyPayload, Prefix.UINT_32 | Prefix.INCLUDE_PREFIX);

  let encrypted = inner.toBuffer();
  if (authFlag === EncryptType.WithD2Key) encrypted = teaEncrypt(encrypted, d2Key);
  else if (authFlag === EncryptType.WithEmptyKey) encrypted = teaEncrypt(encrypted, EMPTY_KEY);

  const frame = new BinaryWriter();
  frame.barrier(Prefix.UINT_32 | Prefix.INCLUDE_PREFIX, (w) => {
    w.writeUInt32(protocol);
    w.writeUInt8(authFlag);
    w.writeUInt8(0);
    w.writeString(String(uin), Prefix.UINT_32 | Prefix.INCLUDE_PREFIX);
    w.writeBytes(encrypted);
  });
  return frame.toBuffer();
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
    if (this._onWrite) this._onWrite(Buffer.from(buf), this);
    if (cb) cb();
    return true;
  }
  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.emit("close");
  }
}

describe("Protocol Phase 1 primitives", () => {
  test("BinaryWriter/Reader and TLV pack round-trip", () => {
    const w = new BinaryWriter();
    w.writeUInt8(0x7f)
      .writeUInt16(0x1234)
      .writeInt32(-42)
      .writeString("hello", Prefix.UINT_16 | Prefix.LENGTH_ONLY)
      .writeBytes(Buffer.from([1, 2, 3]), Prefix.UINT_32 | Prefix.INCLUDE_PREFIX);
    const tlv = new TlvPackBuilder()
      .writeTlv(0x16, Buffer.from("abc"))
      .writeTlv(0x33, (b) => b.writeUInt32(0xdeadbeef));
    w.writeBytes(tlv.toBuffer());

    const r = new BinaryReader(w.toBuffer());
    assert.equal(r.readUInt8(), 0x7f);
    assert.equal(r.readUInt16(), 0x1234);
    assert.equal(r.readInt32(), -42);
    assert.equal(r.readPrefixedString(Prefix.UINT_16 | Prefix.LENGTH_ONLY), "hello");
    assert.deepEqual(r.readPrefixedBytes(Prefix.UINT_32 | Prefix.INCLUDE_PREFIX), Buffer.from([1, 2, 3]));
    const map = r.readTlvMap();
    assert.equal(map.size, 2);
    assert.deepEqual(map.get(0x16), Buffer.from("abc"));
    assert.deepEqual(map.get(0x33), Buffer.from([0xde, 0xad, 0xbe, 0xef]));
    assert.equal(r.remaining, 0);
    assert.equal(parseTlvMap(tlv.toBuffer()).size, 2);
  });

  test("PbWriter preserves ordering and nested snapshot semantics", () => {
    const large = Buffer.alloc(1024 * 1024, 0x5a);
    const encoded = encodePb((w) => {
      w.varint(1, 7);
      w.bytes(2, large);
      w.string(3, "after");
      w.message(4, (m) => {
        m.bytes(1, large);
        m.varint(2, 9);
      });
    });
    const decoded = decodePb(encoded);
    assert.equal(decoded.varint(1), 7n);
    assert.deepEqual(decoded.bytes(2), large);
    assert.equal(decoded.string(3), "after");
    assert.deepEqual(decoded.message(4).bytes(1), large);
    assert.equal(decoded.message(4).varint(2), 9n);

    const input = Buffer.alloc(4096, 0x41);
    const writer = new PbWriter();
    writer.message(1, (sub) => sub.bytes(1, input));
    input.fill(0x42);
    const snapshot = decodePb(writer.toBuffer()).message(1).bytes(1);
    assert.equal(snapshot[0], 0x41);
    assert.equal(snapshot[snapshot.length - 1], 0x41);

    const self = new PbWriter();
    self.varint(1, 1);
    self.message(2, self);
    assert.deepEqual(self.toBuffer(), Buffer.from("080112020801", "hex"));
  });

  test("varint entry points share uint64 bounds and signed-complement behavior", () => {
    const max = 0xffffffffffffffffn;
    assert.equal(encodeVarint(max).length, 10);
    assert.equal(decodePb(encodePb((w) => w.varint(1, max))).varint(1), max);
    assert.equal(decodePb(encodePb((w) => w.varint(1, -1))).varint(1), max);
    assert.throws(() => encodeVarint(1n << 70n), /uint64 range/);
    assert.throws(() => encodePb((w) => w.varint(1, 1n << 70n)), /uint64 range/);
    const writer = new PbWriter();
    writer.varint(1, 1);
    assert.throws(() => writer.sint(2, 1n << 63n), /uint64 range/);
    writer.varint(3, 7);
    assert.deepEqual(writer.toBuffer(), Buffer.from("08011807", "hex"));
  });

  test("QQ TEA encrypt/decrypt round-trip across sizes 0..64 and 4096 + wrong key rejection", () => {
    const key = crypto.randomBytes(16);
    const wrongKey = crypto.randomBytes(16);
    for (let len = 0; len <= 64; len++) {
      const plain = crypto.randomBytes(len);
      const ct = teaEncrypt(plain, key);
      assert.equal(ct.length % 8, 0);
      assert.ok(ct.length >= 16);
      assert.deepEqual(teaDecrypt(ct, key), plain);
    }
    const big = crypto.randomBytes(4096);
    assert.deepEqual(teaDecrypt(teaEncrypt(big, key), key), big);
    assert.throws(() => teaDecrypt(teaEncrypt(Buffer.from("secret"), key), wrongKey));
    assert.throws(() => teaDecrypt(Buffer.alloc(8), key));
  });

  test("AES-256-GCM and ECDH (secp192k1 & prime256v1) agreement", () => {
    const k32 = crypto.randomBytes(32);
    const plain = Buffer.from("ntqq-key-exchange-payload");
    const env = aesGcmEncrypt(plain, k32);
    assert.deepEqual(aesGcmDecrypt(env, k32), plain);
    env[env.length - 1] ^= 0xff;
    assert.throws(() => aesGcmDecrypt(env, k32));

    for (const [curve, hash] of [["secp192k1", true], ["prime256v1", false]]) {
      const a = createEcdhSession(curve);
      const b = createEcdhSession(curve);
      const sA = a.computeSharedKey(b.getPublicKey(false), hash);
      const sB = b.computeSharedKey(a.getPublicKey(true), hash);
      assert.deepEqual(sA, sB);
      assert.equal(sA.length, hash ? 16 : 32);
    }
  });

  test("Protobuf encode/decode handles varint, negative int, sint, fixed, bytes, nested, repeated", () => {
    const encoded = encodePb((w) => {
      w.varint(1, 12345678901234n);
      w.varint(2, -100);
      w.sint(3, -55);
      w.string(4, "橡飘飘");
      w.bytes(5, Buffer.from([0xde, 0xad]));
      w.message(6, (sub) => {
        sub.string(1, "inner");
        sub.bool(2, true);
      });
      w.string(7, "a");
      w.string(7, "b");
      w.fixed32(8, 0x11223344);
      w.fixed64(9, 0x1122334455667788n);
    });
    const m = decodePb(encoded);
    assert.equal(m.varint(1), 12345678901234n);
    assert.equal(m.int32(2), -100);
    assert.equal(m.sint(3), -55n);
    assert.equal(m.string(4), "橡飘飘");
    assert.deepEqual(m.bytes(5), Buffer.from([0xde, 0xad]));
    assert.equal(m.message(6).string(1), "inner");
    assert.equal(m.message(6).bool(2), true);
    assert.deepEqual(m.strings(7), ["a", "b"]);
    assert.equal(m.last(8).value, 0x11223344);
    assert.equal(m.last(9).value, 0x1122334455667788n);
  });

  test("AppInfo normalizes ntqq-sign-server /api/sign/appinfo response", () => {
    const info = normalizeAppInfo({
      Os: "Linux",
      Kernel: "Linux",
      VendorOs: "linux",
      CurrentVersion: "3.2.36-55123",
      PTVersion: "2.0.0",
      AppId: 1600001615,
      SubAppId: 537404659,
      AppClientVersion: 13172,
    });
    assert.equal(info.ptVersion, "2.0.0");
    assert.equal(info.appClientVersion, 55123);
    assert.equal(buildQua(info), "V1_LNX_NQ_3.2.36_55123_GW_B");
    assert.equal(getNtLoginPlatform(info), 7);
  });

  test("SessionStore persists and reloads credentials with 0600 permissions", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "waylay-proto-test-"));
    const file = path.join(dir, "session-store.json");
    try {
      const store = new SessionStore({ deviceName: "lab-node" });
      store.uin = 1732167820;
      store.uid = "u_test_uid";
      store.updateCredentials({
        a1: Buffer.from("a1a1", "hex"),
        a2: Buffer.from("a2a2", "hex"),
        d2: Buffer.from("d2d2", "hex"),
        d2Key: Buffer.alloc(16, 0x42),
      });
      assert.equal(store.hasOnlineCredentials(), true);
      assert.equal(store.hasRenewalCredentials(), true);
      store.save(file);

      const loaded = SessionStore.load(file);
      assert.equal(loaded.uin, 1732167820);
      assert.equal(loaded.uid, "u_test_uid");
      assert.deepEqual(loaded.guid, store.guid);
      assert.deepEqual(loaded.d2Key, store.d2Key);
      assert.equal(fs.statSync(file).mode & 0o777, 0o600);

      loaded.clearCredentials({ keepDevice: true });
      assert.equal(loaded.hasOnlineCredentials(), false);
      assert.deepEqual(loaded.guid, store.guid);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("SignClient signs whitelisted commands via /api/sign/sec-sign and skips unlisted commands", async () => {
    const calls = [];
    const client = new SignClient({
      url: "http://127.0.0.1:8089",
      fetchImpl: async (url, init) => {
        calls.push({ url, body: init.body ? JSON.parse(init.body) : null });
        if (url.endsWith("/api/sign/appinfo")) {
          return {
            ok: true,
            json: async () => ({ CurrentVersion: "3.2.36-55123", SubAppId: 537404659, AppClientVersion: 13172 }),
          };
        }
        return {
          ok: true,
          json: async () => ({
            code: 0,
            value: { sec_sign: "aabbcc", sec_token: "1122", sec_extra: "3344" },
          }),
        };
      },
    });

    assert.equal(LINUX_SIGN_COMMANDS.has("wtlogin.trans_emp"), true);
    assert.equal(await client.sign("Heartbeat.Alive", 1, Buffer.from([1, 2])), null);
    assert.equal(calls.length, 0);

    const signed = await client.sign("wtlogin.trans_emp", 42, Buffer.from("deadbeef", "hex"), {
      uin: 12345,
      guid: "00".repeat(16),
      qua: "V1_LNX_NQ_3.2.36_55123_GW_B",
    });
    assert.equal(calls[0].url, "http://127.0.0.1:8089/api/sign/sec-sign");
    assert.equal(calls[0].body.command, "wtlogin.trans_emp");
    assert.equal(calls[0].body.body, "deadbeef");
    assert.deepEqual(signed.sign, Buffer.from("aabbcc", "hex"));
    assert.deepEqual(signed.token, Buffer.from("1122", "hex"));
    assert.deepEqual(signed.extra, Buffer.from("3344", "hex"));

    const appInfo = await client.fetchAppInfo();
    assert.equal(appInfo.appClientVersion, 55123);
  });

  test("SSO encode/decode supports Protocol 12/13, TEA, and zlib decompression", () => {
    const d2Key = crypto.randomBytes(16);
    const out12 = encodeSsoPacket({
      command: "trpc.qq_new_tech.status_svc.StatusService.Register",
      sequence: 70001,
      payload: Buffer.from("hello-register"),
      uin: 1732167820,
      uid: "u_1",
      subAppId: DEFAULT_LINUX_APP_INFO.subAppId,
      currentVersion: DEFAULT_LINUX_APP_INFO.currentVersion,
      guid: Buffer.alloc(16, 0x11),
      a2: Buffer.from("a2"),
      d2: Buffer.from("d2"),
      d2Key,
      requestType: RequestType.D2Auth,
      encryptType: EncryptType.WithD2Key,
    });
    assert.equal(out12.readUInt32BE(0), out12.length);
    assert.equal(out12.readUInt32BE(4), 12);
    assert.equal(out12.readUInt8(8), EncryptType.WithD2Key);

    const out13 = encodeSsoPacket({
      command: "Heartbeat.Alive",
      sequence: 70002,
      payload: Buffer.from([0, 0, 0, 4]),
      uin: 1732167820,
      subAppId: DEFAULT_LINUX_APP_INFO.subAppId,
      currentVersion: DEFAULT_LINUX_APP_INFO.currentVersion,
      guid: Buffer.alloc(16, 0x11),
      requestType: RequestType.Simple,
      encryptType: EncryptType.None,
    });
    assert.equal(out13.readUInt32BE(0), out13.length);
    assert.equal(out13.readUInt32BE(4), 13);

    const serverFrame = buildServerSsoFrame({
      protocol: 12,
      authFlag: EncryptType.WithD2Key,
      uin: "1732167820",
      sequence: 70001,
      retCode: 0,
      command: "trpc.qq_new_tech.status_svc.StatusService.Register",
      payload: Buffer.from("compressed-payload-hello-world-repeated-repeated"),
      compressed: true,
      d2Key,
    });
    const decoded = decodeSsoPacket(serverFrame.subarray(4), d2Key);
    assert.equal(decoded.sequence, 70001);
    assert.equal(decoded.retCode, 0);
    assert.equal(decoded.command, "trpc.qq_new_tech.status_svc.StatusService.Register");
    assert.equal(decoded.payload.toString("utf8"), "compressed-payload-hello-world-repeated-repeated");
  });

  test("Oidb and KickNT helpers round-trip cleanly", () => {
    const req = encodeOidb(0xfe5, 2, Buffer.from("body"), true);
    const decoded = decodeOidb(req);
    assert.equal(decoded.command, 0xfe5);
    assert.equal(decoded.service, 2);
    assert.deepEqual(decoded.body, Buffer.from("body"));

    const kick = decodeKickNT(
      encodePb((w) => {
        w.string(3, "登录已失效");
        w.string(4, "下线通知");
      })
    );
    assert.equal(kick.tip, "登录已失效");
    assert.equal(kick.title, "下线通知");
  });

  test("MsfTransport reassembles chunked TCP frames, correlates responses, and deduplicates pushes", async () => {
    let activeSock = null;
    const transport = new MsfTransport({
      createSocket: () => {
        activeSock = new MockSocket();
        queueMicrotask(() => activeSock.emit("connect"));
        return activeSock;
      },
    });
    await transport.connect();

    const pushes = [];
    transport.on("push", (sso) => pushes.push(sso));

    const reqPromise = transport.sendAndWait(999, Buffer.from("ignored"), 3000);
    const respFrame = buildServerSsoFrame({
      authFlag: EncryptType.None,
      sequence: 999,
      command: "Heartbeat.Alive",
      payload: Buffer.from("ok"),
    });
    // Drip-feed 3 bytes at a time
    for (let i = 0; i < respFrame.length; i += 3) {
      activeSock.emit("data", respFrame.subarray(i, i + 3));
    }
    const resp = await reqPromise;
    assert.equal(resp.sequence, 999);
    assert.equal(resp.payload.toString("utf8"), "ok");

    // Duplicate push with same sequence should only emit once
    const pushFrame = buildServerSsoFrame({
      authFlag: EncryptType.None,
      sequence: 5555,
      command: "trpc.msg.olpush.OlPushService.MsgPush",
      payload: Buffer.from("msg1"),
    });
    activeSock.emit("data", pushFrame);
    activeSock.emit("data", pushFrame);
    assert.equal(pushes.length, 1);

    transport.disconnect();
  });

  test("MsfTransport resets push dedup on reconnect and ignores late old-socket data", async () => {
    let createCalls = 0;
    const sockets = [];
    const transport = new MsfTransport({
      createSocket: () => {
        createCalls += 1;
        const socket = new MockSocket();
        sockets.push(socket);
        queueMicrotask(() => socket.emit("connect"));
        return socket;
      },
    });
    try {
      await transport.connect();
      const pushes = [];
      transport.on("push", (sso) => pushes.push(sso.payload.toString("utf8")));
      const frame = (payload) => buildServerSsoFrame({
        authFlag: EncryptType.None,
        sequence: 41,
        command: "trpc.msg.olpush.OlPushService.MsgPush",
        payload: Buffer.from(payload),
      });
      sockets[0].emit("data", frame("old"));
      sockets[0].emit("data", frame("old"));
      assert.deepEqual(pushes, ["old"]);

      transport.disconnect();
      await transport.connect();
      assert.equal(createCalls, 2);
      sockets[0].emit("data", frame("late-old"));
      sockets[1].emit("data", frame("new"));
      assert.deepEqual(pushes, ["old", "new"]);
    } finally {
      transport.disconnect();
    }
  });

  test("connect triggered from a connect listener establishes a fresh socket", async () => {
    const sockets = [];
    const transport = new MsfTransport({
      createSocket: () => {
        const socket = new MockSocket();
        sockets.push(socket);
        queueMicrotask(() => socket.emit("connect"));
        return socket;
      },
    });
    try {
      transport.once("connect", () => {
        transport.disconnect();
        transport.connect().catch(() => {});
      });
      await transport.connect();
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(sockets.length, 2);
      assert.equal(transport.connected, true);
      assert.equal(transport.socket, sockets[1]);
    } finally {
      transport.disconnect();
    }
  });

  test("decodeSsoPacket rejects inflated payloads larger than the limit", () => {
    const frame = buildServerSsoFrame({
      authFlag: EncryptType.None,
      sequence: 1,
      command: "bomb",
      payload: Buffer.alloc(MAX_INFLATED_PAYLOAD + 1),
      compressed: true,
    });
    assert.throws(
      () => decodeSsoPacket(frame.subarray(4), EMPTY_KEY),
      /maximum inflated size/
    );
  });

  test("MsfTransport reassembles a large payload split into tiny chunks", async () => {
    const socket = new MockSocket();
    const transport = new MsfTransport({
      createSocket: () => {
        queueMicrotask(() => socket.emit("connect"));
        return socket;
      },
    });
    try {
      await transport.connect();
      const pushes = [];
      transport.on("push", (sso) => pushes.push(sso));
      const payload = Buffer.alloc(4 * 1024 * 1024, 0x5a);
      const frame = buildServerSsoFrame({
        authFlag: EncryptType.None,
        sequence: 99,
        command: "trpc.msg.olpush.OlPushService.MsgPush",
        payload,
      });
      for (let offset = 0; offset < frame.length; offset += 65) {
        socket.emit("data", frame.subarray(offset, Math.min(offset + 65, frame.length)));
      }
      assert.equal(pushes.length, 1);
      assert.equal(pushes[0].payload.length, payload.length);
    } finally {
      transport.disconnect();
    }
  });
});

describe("Protocol mode config, client lifecycle, and BridgeServer integration", () => {
  test("resolveMode and parseConfig support WAYLAY_MODE=protocol and --mode=protocol", () => {
    assert.equal(resolveMode([], { WAYLAY_MODE: "protocol" }), "protocol");
    assert.equal(resolveMode(["node", "src/index.js", "--mode=protocol"], {}), "protocol");
    const cfg = parseConfig(
      ["node", "src/index.js", "--mode=protocol", "--sign-api-url=http://127.0.0.1:8089"],
      { AUTO_RENEW_SESSION: "false" }
    );
    assert.equal(cfg.mode, "protocol");
    assert.equal(cfg.signApiUrl, "http://127.0.0.1:8089");
    assert.equal(cfg.autoRenewSession, false);
  });

  test("ProtocolBridge handles fast online, heartbeat, KickNT, and /api/status cleanly", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "waylay-proto-bridge-"));
    const sessionFile = path.join(dir, "session-store.json");
    const d2Key = crypto.randomBytes(16);
    const session = new SessionStore({ deviceName: "test-host" });
    session.uin = 1732167820;
    session.uid = "u_mock_1732";
    session.updateCredentials({
      a1: Buffer.from("11".repeat(16), "hex"),
      a2: Buffer.from("22".repeat(16), "hex"),
      d2: Buffer.from("33".repeat(16), "hex"),
      d2Key,
    });
    session.save(sessionFile);

    let sockRef = null;
    const seenCommands = [];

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
      signClient,
      qrcodePath: path.join(dir, "qrcode.png"),
      createSocket: () => {
        sockRef = new MockSocket((packet, sock) => {
          // Decode client outer frame to read sequence & command
          const r = new BinaryReader(packet.subarray(4));
          const proto = r.readUInt32();
          const auth = r.readUInt8();
          let seq;
          if (proto === 12) {
            r.readPrefixedBytes(Prefix.UINT_32 | Prefix.INCLUDE_PREFIX); // d2
            r.readUInt8();
            r.readPrefixedString(Prefix.UINT_32 | Prefix.INCLUDE_PREFIX); // uin
            const enc = r.readBytes();
            const plain = auth === EncryptType.WithD2Key ? teaDecrypt(enc, d2Key) : teaDecrypt(enc, EMPTY_KEY);
            const sr = new BinaryReader(plain);
            sr.readUInt32(); // headLen
            seq = sr.readUInt32();
            sr.skip(20); // subAppId(4) + locale(4) + fixed(12)
            sr.readPrefixedBytes(Prefix.UINT_32 | Prefix.INCLUDE_PREFIX); // a2
            const cmd = sr.readPrefixedString(Prefix.UINT_32 | Prefix.INCLUDE_PREFIX);
            seenCommands.push(cmd);

            let respPayload = Buffer.alloc(0);
            if (cmd === "trpc.qq_new_tech.status_svc.StatusService.Register") {
              respPayload = encodePb((w) => w.string(2, "register success"));
            }
            const reply = buildServerSsoFrame({
              protocol: 12,
              authFlag: EncryptType.WithD2Key,
              uin: "1732167820",
              sequence: seq,
              command: cmd,
              payload: respPayload,
              d2Key,
            });
            queueMicrotask(() => sock.emit("data", reply));
          } else if (proto === 13) {
            seq = r.readUInt32();
            seenCommands.push("Heartbeat.Alive");
            const reply = buildServerSsoFrame({
              protocol: 13,
              authFlag: EncryptType.None,
              uin: "1732167820",
              sequence: seq,
              command: "Heartbeat.Alive",
              payload: Buffer.alloc(0),
            });
            queueMicrotask(() => sock.emit("data", reply));
          }
        });
        queueMicrotask(() => sockRef.emit("connect"));
        return sockRef;
      },
    });
    // Speed up heartbeat for test
    bridge.client.aliveIntervalMs = 30;

    try {
      await bridge.init();
      assert.equal(bridge.isOnline(), true);
      assert.equal(bridge.selfInfo.uin, "1732167820");
      assert.equal(bridge.canRequestQRCode(), false);

      // Wait for at least one Alive heartbeat
      await new Promise((resolve) => setTimeout(resolve, 60));
      assert.ok(seenCommands.includes("trpc.qq_new_tech.status_svc.StatusService.Register"));
      assert.ok(seenCommands.includes("Heartbeat.Alive"));

      // Verify BridgeServer._handleStatus reflects protocol mode
      const server = new BridgeServer(0, "127.0.0.1", bridge);
      bridge.setServer(server);
      let statusJson = null;
      server._handleStatus({}, {
        writeHead() {},
        end(body) { statusJson = JSON.parse(body); },
      });
      assert.equal(statusJson.mode, "protocol");
      assert.equal(statusJson.logged_in, true);
      assert.equal(statusJson.session_ready, true);
      assert.equal(statusJson.uin, "1732167820");
      assert.equal(statusJson.liveness.last_result, "ok");

      // Simulate server KickNT push
      const kickedEvents = [];
      bridge.setOneBotAdapter({
        resetSession() {},
        pushEvent(l, e, d) { kickedEvents.push({ l, e, d }); },
      });
      const kickFrame = buildServerSsoFrame({
        protocol: 12,
        authFlag: EncryptType.WithD2Key,
        uin: "1732167820",
        sequence: 88888,
        command: "trpc.qq_new_tech.status_svc.StatusService.KickNT",
        payload: encodePb((w) => {
          w.string(3, "账号已在其他设备登录");
          w.string(4, "下线通知");
        }),
        d2Key,
      });
      sockRef.emit("data", kickFrame);

      assert.equal(bridge.isOnline(), false);
      assert.match(bridge.offlineReason, /账号已在其他设备登录/);
      assert.equal(kickedEvents.length, 1);
      assert.equal(kickedEvents[0].e, "onKickedOffLine");
      assert.equal(bridge.canRequestQRCode(), true);
    } finally {
      await bridge.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("ProtocolClient disables proactive renewal timer by default and safely restores online session on proactive renewal failure", async () => {
    const session = new SessionStore({ deviceName: "test-host" });
    session.uin = 1732167820;
    session.uid = "u_mock_1732";
    session.updateCredentials({
      a1: Buffer.from("11".repeat(16), "hex"),
      a2: Buffer.from("22".repeat(16), "hex"),
      d2: Buffer.from("33".repeat(16), "hex"),
      d2Key: crypto.randomBytes(16),
    });

    let socketCount = 0;
    let easyLoginOutcome = "unusual_device";
    let qrStarted = 0;

    const client = new ProtocolClient({
      session,
      signClient: {
        shouldSign: () => false,
        fetchAppInfo: async () => null,
      },
      aliveIntervalMs: 5000,
      createSocket: () => {
        socketCount += 1;
        const sock = new MockSocket();
        queueMicrotask(() => sock.emit("connect"));
        return sock;
      },
      logger: { log() {}, warn() {}, error() {} },
    });

    const origStartQr = client.startQrLogin.bind(client);
    client.startQrLogin = async (opts) => {
      qrStarted += 1;
      return origStartQr(opts);
    };

    client.callService = async (service) => {
      if (service.cmd === "trpc.qq_new_tech.status_svc.StatusService.Register") {
        return { message: "register success" };
      }
      if (service.cmd === "trpc.login.ecdh.EcdhService.SsoKeyExchange") {
        return { sessionTicket: Buffer.from("sig"), sessionKey: Buffer.alloc(16, 1) };
      }
      if (service.cmd === "trpc.login.ecdh.EcdhService.SsoNTLoginEasyLogin") {
        if (easyLoginOutcome === "unusual_device") {
          return { status: "unusual_device", unusualSig: Buffer.from("unusual") };
        }
        throw new Error("simulated EasyLogin timeout");
      }
      return {};
    };

    try {
      assert.equal(client.sessionRenewIntervalMs, 0);
      await client.start();
      assert.equal(client.isOnline, true);
      assert.equal(client._renewTimer, null);
      assert.equal(socketCount, 1);

      // Proactive renewal hitting unusual_device must NOT enter QR login and must restore online session
      const res1 = await client.renewSession({ proactive: true });
      assert.equal(res1.status, "kept_existing");
      assert.equal(res1.reason, "unusual_device");
      assert.equal(qrStarted, 0);
      assert.equal(client.isOnline, true);
      assert.equal(client._authenticating, false);
      assert.ok(client._heartbeatTimer !== null);
      assert.ok(socketCount >= 3); // 1 initial + 1 fresh renewal + 1 fresh restore

      // Proactive renewal throwing an error must also restore online session
      easyLoginOutcome = "error";
      const res2 = await client.renewSession({ proactive: true });
      assert.equal(res2.status, "kept_existing");
      assert.match(res2.reason, /simulated EasyLogin timeout/);
      assert.equal(qrStarted, 0);
      assert.equal(client.isOnline, true);
      assert.equal(client._authenticating, false);
      assert.ok(client._heartbeatTimer !== null);
    } finally {
      await client.stop();
    }
  });

  test("Reactive renewSession preserves _authenticating during QR polling and clears it on expiry", async () => {
    const session = new SessionStore({ deviceName: "test-host" });
    session.uin = 1732167820;
    session.uid = "u_mock_1732";
    session.updateCredentials({
      a1: Buffer.from("11".repeat(16), "hex"),
      a2: Buffer.from("22".repeat(16), "hex"),
      d2: Buffer.from("33".repeat(16), "hex"),
      d2Key: crypto.randomBytes(16),
    });

    const client = new ProtocolClient({
      session,
      signClient: {
        shouldSign: () => false,
        fetchAppInfo: async () => null,
      },
      qrPollIntervalMs: 15,
      createSocket: () => {
        const sock = new MockSocket();
        queueMicrotask(() => sock.emit("connect"));
        return sock;
      },
      logger: { log() {}, warn() {}, error() {} },
    });

    client.callService = async (service) => {
      if (service.cmd === "trpc.login.ecdh.EcdhService.SsoKeyExchange") {
        return { sessionTicket: Buffer.from("sig"), sessionKey: Buffer.alloc(16, 1) };
      }
      if (service.cmd === "trpc.login.ecdh.EcdhService.SsoNTLoginEasyLogin") {
        return { status: "unusual_device", unusualSig: Buffer.from("unusual") };
      }
      if (service.cmd === "wtlogin.trans_emp") {
        if (!session.qrSig?.length) {
          return { qrSig: Buffer.from("qrsig"), qrCodePng: Buffer.from("png"), qrCodeUrl: "https://qr" };
        }
        return { state: QRCodeState.CODE_EXPIRED, stateName: "CODE_EXPIRED", confirmed: false };
      }
      return {};
    };

    try {
      const expired = new Promise((resolve, reject) => {
        const guard = setTimeout(() => reject(new Error("timed out waiting for qrExpired")), 2000);
        client.once("qrExpired", () => {
          clearTimeout(guard);
          resolve();
        });
      });
      const res = await client.renewSession();
      assert.equal(res.status, "unusual_device");
      assert.equal(client._authenticating, true);
      assert.ok(client._qrPollAbort !== null);

      await expired;
      // Allow finally block in _pollQrState to settle
      await new Promise((resolve) => setTimeout(resolve, 10));
      assert.equal(client._authenticating, false);
      assert.equal(client._qrPollAbort, null);
      assert.equal(client.getCurrentQRCode(), null);
    } finally {
      await client.stop();
    }
  });
});
