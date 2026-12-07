"use strict";

const crypto = require("node:crypto");
const { BinaryWriter, BinaryReader, TlvPackBuilder, Prefix, parseTlvMap } = require("./binary");
const { teaEncrypt, teaDecrypt, createEcdhSession } = require("./crypto");
const { encodePb, decodePb } = require("./pb");
const { RequestType, EncryptType } = require("./sso");

const WTLOGIN_SECP192K1_SERVER_PUB = Buffer.from(
  "04928D8850673088B343264E0C6BACB8496D697799F37211DEB25BB73906CB089FEA9639B4E0260498B51A992D50813DA8",
  "hex"
);

const QRCodeState = Object.freeze({
  UNKNOWN: -1,
  CONFIRMED: 0,
  CODE_EXPIRED: 17,
  WAITING_FOR_SCAN: 48,
  WAITING_FOR_CONFIRMATION: 53,
  CANCELLED: 54,
});

function qrCodeStateName(code) {
  for (const [k, v] of Object.entries(QRCodeState)) {
    if (v === code) return k;
  }
  return "UNKNOWN";
}

class WtLoginError extends Error {
  constructor(code, tag, msg) {
    super(`WTLogin error ${code}${tag ? ` (${tag})` : ""}: ${msg || "unknown"}`);
    this.name = "WtLoginError";
    this.code = code;
    this.tag = tag || "";
    this.detail = msg || "";
  }
}

/**
 * Create a per-request WTLogin outer wrapper with fresh secp192k1 ECDH keypair.
 */
function createWtLoginEnvelope({ uin, appClientVersion, subCmd, body }) {
  const ecdh = createEcdhSession("secp192k1");
  const shareKey = ecdh.computeSharedKey(WTLOGIN_SECP192K1_SERVER_PUB, true);
  const compressedPub = ecdh.getPublicKey(true);
  const encrypted = teaEncrypt(body, shareKey);

  const w = new BinaryWriter();
  w.writeUInt8(0x02);
  w.barrier(
    Prefix.UINT_16 | Prefix.INCLUDE_PREFIX,
    (inner) => {
      inner.writeInt16(8001);
      inner.writeInt16(subCmd);
      inner.writeInt16(0); // sequence
      inner.writeUInt32(Number(uin) >>> 0);
      inner.writeUInt8(3); // extVer
      inner.writeUInt8(135); // cmdVer
      inner.writeInt32(0); // unknown const 0
      inner.writeUInt8(19); // pubId
      inner.writeInt16(0); // insId
      inner.writeUInt16(appClientVersion);
      inner.writeInt32(0); // retryTime
      // encrypt head
      inner.writeUInt8(1);
      inner.writeUInt8(1);
      inner.writeBytes(crypto.randomBytes(16));
      inner.writeUInt16(0x0102);
      inner.writeBytes(compressedPub, Prefix.UINT_16 | Prefix.LENGTH_ONLY);
      // encrypted body + trailer
      inner.writeBytes(encrypted);
      inner.writeUInt8(0x03);
    },
    1 // include leading 0x02 byte
  );

  return {
    packet: w.toBuffer(),
    shareKey,
  };
}

function unwrapWtLoginEnvelope(payload, shareKey) {
  const r = new BinaryReader(payload);
  const header = r.readUInt8();
  if (header !== 0x02) {
    throw new Error(`Invalid WTLogin header byte: 0x${header.toString(16)}`);
  }
  r.skip(15); // internalLength(2) + ver(2) + cmd(2) + seq(2) + uin(4) + flag(1) + retryTime(2)
  const encrypted = r.readBytes(r.remaining - 1);
  const trailer = r.readUInt8();
  if (trailer !== 0x03) {
    throw new Error(`Invalid WTLogin trailer byte: 0x${trailer.toString(16)}`);
  }
  return teaDecrypt(encrypted, shareKey);
}

function wrapTransEmpBody(appId, subCmd, code2DBody) {
  const reqBody = new BinaryWriter();
  reqBody.writeInt32(Math.floor(Date.now() / 1000));
  reqBody.writeUInt8(0x02);
  reqBody.writeInt16(43 + code2DBody.length + 1);
  reqBody.writeInt16(subCmd);
  reqBody.writeBytes(Buffer.alloc(21, 0));
  reqBody.writeUInt8(0x03);
  reqBody.writeInt16(0x00); // close
  reqBody.writeInt16(0x32); // version code 50
  reqBody.writeInt32(0); // trans_emp seq
  reqBody.writeUInt64(0n); // dummy uin
  reqBody.writeBytes(code2DBody);
  reqBody.writeUInt8(0x03);
  const reqBuf = reqBody.toBuffer();

  const pkt = new BinaryWriter();
  pkt.writeUInt8(0x00); // encryptMethod
  pkt.writeInt16(reqBuf.length);
  pkt.writeInt32(appId);
  pkt.writeInt32(0x72); // role
  pkt.writeBytes(Buffer.alloc(0), Prefix.UINT_16 | Prefix.LENGTH_ONLY); // uSt
  pkt.writeBytes(Buffer.alloc(0), Prefix.UINT_8 | Prefix.LENGTH_ONLY); // rollback
  pkt.writeBytes(reqBuf);
  return pkt.toBuffer();
}

function unwrapTransEmpBody(wtLoginBuf) {
  const r = new BinaryReader(wtLoginBuf);
  r.readUInt32(); // packetLength
  r.skip(4);
  r.readUInt16(); // command
  r.skip(40);
  r.readUInt32(); // appid
  return r.readBytes();
}

// --- QR Code TLVs & Services ---

function buildQrCodeTlvs(appInfo, session, unusualSig = null) {
  const tlv = new TlvPackBuilder();
  if (unusualSig && unusualSig.length > 0) {
    tlv.writeTlv(0x11, unusualSig);
  }
  tlv.writeTlv(0x16, (w) => {
    w.writeUInt32(0);
    w.writeInt32(appInfo.appId);
    w.writeInt32(appInfo.subAppId);
    w.writeBytes(session.guid);
    w.writeString(appInfo.packageName, Prefix.UINT_16 | Prefix.LENGTH_ONLY);
    w.writeString(appInfo.ptVersion, Prefix.UINT_16 | Prefix.LENGTH_ONLY);
    w.writeString(appInfo.packageName, Prefix.UINT_16 | Prefix.LENGTH_ONLY);
  });
  tlv.writeTlv(0x1b, (w) => {
    w.writeUInt32(0); // micro
    w.writeUInt32(0); // version
    w.writeUInt32(3); // size
    w.writeUInt32(4); // margin
    w.writeUInt32(72); // dpi
    w.writeUInt32(2); // eclevel
    w.writeUInt32(2); // hint
    w.writeUInt16(0);
  });
  tlv.writeTlv(0x1d, (w) => {
    w.writeUInt8(1);
    w.writeInt32(appInfo.mainSigMap);
    w.writeUInt32(0);
    w.writeUInt8(0);
  });
  tlv.writeTlv(0x33, session.guid);
  tlv.writeTlv(0x35, (w) => w.writeInt32(appInfo.ssoVersion));
  tlv.writeTlv(0x66, (w) => w.writeInt32(appInfo.ssoVersion));
  tlv.writeTlv(
    0xd1,
    encodePb((pb) => {
      pb.message(1, (sys) => {
        sys.string(1, appInfo.os);
        sys.string(2, session.deviceName);
      });
      pb.bytes(4, Buffer.from("3001", "hex"));
    })
  );
  return tlv.toBuffer();
}

function createFetchQrCodeService(unusualSig = null) {
  let shareKey = null;
  return {
    cmd: "wtlogin.trans_emp",
    requestType: RequestType.D2Auth,
    encryptType: EncryptType.WithEmptyKey,
    build(ctx) {
      const code2D = new BinaryWriter();
      code2D.writeUInt16(0);
      code2D.writeUInt32(ctx.appInfo.appId);
      code2D.writeUInt64(0n);
      code2D.writeUInt8(0);
      code2D.writeBytes(Buffer.alloc(0), Prefix.UINT_16 | Prefix.LENGTH_ONLY);
      code2D.writeBytes(buildQrCodeTlvs(ctx.appInfo, ctx.session, unusualSig));

      const body = wrapTransEmpBody(ctx.appInfo.appId, 0x31, code2D.toBuffer());
      const env = createWtLoginEnvelope({
        uin: ctx.session.uin,
        appClientVersion: ctx.appInfo.appClientVersion,
        subCmd: 2066,
        body,
      });
      shareKey = env.shareKey;
      return env.packet;
    },
    parse(_ctx, respPayload) {
      const wt = unwrapWtLoginEnvelope(respPayload, shareKey);
      const code2D = unwrapTransEmpBody(wt);
      const r = new BinaryReader(code2D);
      r.skip(1);
      const qrSig = r.readPrefixedBytes(Prefix.UINT_16 | Prefix.LENGTH_ONLY);
      const tlvs = r.readTlvMap();
      const d1 = tlvs.get(0xd1);
      const png = tlvs.get(0x17);
      if (!d1 || !png) {
        throw new Error("FetchQRCode response missing TLV 0xD1 or 0x17");
      }
      const d1Msg = decodePb(d1);
      return {
        qrSig,
        qrCodeUrl: d1Msg.string(2),
        qrCodeString: d1Msg.string(3),
        qrCodePng: png,
      };
    },
  };
}

function createQueryQrCodeStateService() {
  let shareKey = null;
  return {
    cmd: "wtlogin.trans_emp",
    requestType: RequestType.D2Auth,
    encryptType: EncryptType.WithEmptyKey,
    build(ctx) {
      const code2D = new BinaryWriter();
      code2D.writeUInt16(0);
      code2D.writeUInt32(ctx.appInfo.appId);
      code2D.writeBytes(ctx.session.qrSig, Prefix.UINT_16 | Prefix.LENGTH_ONLY);
      code2D.writeUInt64(0n);
      code2D.writeUInt8(0);
      code2D.writeBytes(Buffer.alloc(0), Prefix.UINT_16 | Prefix.LENGTH_ONLY);
      code2D.writeUInt16(0); // tlv count = 0

      const body = wrapTransEmpBody(ctx.appInfo.appId, 0x12, code2D.toBuffer());
      const env = createWtLoginEnvelope({
        uin: ctx.session.uin,
        appClientVersion: ctx.appInfo.appClientVersion,
        subCmd: 2066,
        body,
      });
      shareKey = env.shareKey;
      return env.packet;
    },
    parse(_ctx, respPayload) {
      const wt = unwrapWtLoginEnvelope(respPayload, shareKey);
      const code2D = unwrapTransEmpBody(wt);
      const r = new BinaryReader(code2D);
      const rawState = r.readInt8();
      const state = Object.values(QRCodeState).includes(rawState) ? rawState : QRCodeState.UNKNOWN;
      if (state === QRCodeState.CONFIRMED) {
        r.skip(4);
        const uin = r.readUInt32();
        r.skip(4);
        const tlvs = r.readTlvMap();
        return {
          state,
          stateName: "CONFIRMED",
          confirmed: true,
          uin,
          tgtgt: tlvs.get(0x1e) || Buffer.alloc(0),
          encryptedA1: tlvs.get(0x18) || Buffer.alloc(0),
          noPicSig: tlvs.get(0x19) || Buffer.alloc(0),
        };
      }
      return {
        state,
        stateName: qrCodeStateName(state),
        confirmed: false,
      };
    },
  };
}

// --- PCLogin (wtlogin.login subCmd 2064, internalCmd 9) ---

function buildPcLoginTlvs(appInfo, session) {
  const tlv = new TlvPackBuilder();
  // 0x106 (encrypted A1)
  tlv.writeTlv(0x106, session.encryptedA1);
  // 0x144 (encrypted inner device TLVs with tgtgt)
  const inner144 = new TlvPackBuilder();
  inner144.writeTlv(0x16e, Buffer.from(session.deviceName, "utf8"));
  inner144.writeTlv(0x147, (w) => {
    w.writeInt32(appInfo.appId);
    w.writeString(appInfo.ptVersion, Prefix.UINT_16 | Prefix.LENGTH_ONLY);
    w.writeString(appInfo.packageName, Prefix.UINT_16 | Prefix.LENGTH_ONLY);
  });
  inner144.writeTlv(0x128, (w) => {
    w.writeUInt16(0);
    w.writeUInt8(0); // guid new
    w.writeUInt8(0); // guid available
    w.writeUInt8(0); // guid changed
    w.writeUInt32(0); // guid flag
    w.writeString(appInfo.os, Prefix.UINT_16 | Prefix.LENGTH_ONLY);
    w.writeBytes(session.guid, Prefix.UINT_16 | Prefix.LENGTH_ONLY);
    w.writeString("", Prefix.UINT_16 | Prefix.LENGTH_ONLY);
  });
  inner144.writeTlv(0x124, Buffer.alloc(12, 0));
  tlv.writeTlv(0x144, teaEncrypt(inner144.toBuffer(), session.tgtgt));

  // 0x116
  tlv.writeTlv(0x116, (w) => {
    w.writeUInt8(0);
    w.writeUInt32(12058620);
    w.writeInt32(appInfo.subSigMap);
    w.writeUInt8(0);
  });
  // 0x142
  tlv.writeTlv(0x142, (w) => {
    w.writeUInt16(0);
    w.writeString(appInfo.packageName, Prefix.UINT_16 | Prefix.LENGTH_ONLY);
  });
  // 0x145
  tlv.writeTlv(0x145, session.guid);
  // 0x18
  tlv.writeTlv(0x18, (w) => {
    w.writeUInt16(0);
    w.writeUInt32(5);
    w.writeUInt32(0);
    w.writeUInt32(8001);
    w.writeUInt32(Number(session.uin) >>> 0);
    w.writeUInt16(0);
    w.writeUInt16(0);
  });
  // 0x141
  tlv.writeTlv(0x141, (w) => {
    w.writeString("Unknown", Prefix.UINT_32 | Prefix.LENGTH_ONLY);
    w.writeUInt32(0);
  });
  // 0x177
  tlv.writeTlv(0x177, (w) => {
    w.writeUInt8(1);
    w.writeUInt32(0);
    w.writeString(appInfo.wtLoginSdk, Prefix.UINT_16 | Prefix.LENGTH_ONLY);
  });
  // 0x191
  tlv.writeTlv(0x191, Buffer.from([0x00]));
  // 0x100
  tlv.writeTlv(0x100, (w) => {
    w.writeUInt16(0);
    w.writeUInt32(5);
    w.writeInt32(appInfo.appId);
    w.writeInt32(appInfo.subAppId);
    w.writeInt32(appInfo.appClientVersion);
    w.writeInt32(appInfo.mainSigMap);
  });
  // 0x107
  tlv.writeTlv(0x107, (w) => {
    w.writeUInt16(1);
    w.writeUInt8(0x0d);
    w.writeUInt16(0);
    w.writeUInt8(1);
  });
  // 0x318
  tlv.writeTlv(0x318, Buffer.alloc(0));
  // 0x16a
  tlv.writeTlv(0x16a, session.noPicSig);
  // 0x166
  tlv.writeTlv(0x166, Buffer.from([0x05]));
  // 0x521
  tlv.writeTlv(0x521, (w) => {
    w.writeUInt32(0x13);
    w.writeString("basicim", Prefix.UINT_16 | Prefix.LENGTH_ONLY);
  });
  return tlv.toBuffer();
}

function createPcLoginService() {
  let shareKey = null;
  return {
    cmd: "wtlogin.login",
    requestType: RequestType.D2Auth,
    encryptType: EncryptType.WithEmptyKey,
    build(ctx) {
      const body = new BinaryWriter();
      body.writeUInt16(9); // internalCmd = 9
      body.writeBytes(buildPcLoginTlvs(ctx.appInfo, ctx.session));

      const env = createWtLoginEnvelope({
        uin: ctx.session.uin,
        appClientVersion: ctx.appInfo.appClientVersion,
        subCmd: 2064,
        body: body.toBuffer(),
      });
      shareKey = env.shareKey;
      return env.packet;
    },
    parse(ctx, respPayload) {
      const wt = unwrapWtLoginEnvelope(respPayload, shareKey);
      const r = new BinaryReader(wt);
      r.readUInt16(); // internalCmd
      const state = r.readUInt8();
      const tlvPack = r.readTlvMap();

      if (state === 0) {
        const tlv119 = tlvPack.get(0x119);
        if (!tlv119) throw new Error("PCLogin response missing TLV 0x119");
        const inner = parseTlvMap(teaDecrypt(tlv119, ctx.session.tgtgt));
        const tlv543 = inner.get(0x543);
        let uid = "";
        if (tlv543) {
          uid = decodePb(tlv543).message(9)?.message(11)?.string(1) || "";
        }
        return {
          d2Key: inner.get(0x305) || Buffer.alloc(16),
          uid,
          a2: inner.get(0x10a) || Buffer.alloc(0),
          d2: inner.get(0x143) || Buffer.alloc(0),
          encryptedA1: inner.get(0x106) || Buffer.alloc(0),
        };
      }

      const tlv146 = tlvPack.get(0x146);
      if (tlv146) {
        const er = new BinaryReader(tlv146);
        const code = er.readInt32();
        const tag = er.readPrefixedString(Prefix.UINT_16 | Prefix.LENGTH_ONLY);
        const msg = er.readPrefixedString(Prefix.UINT_16 | Prefix.LENGTH_ONLY);
        throw new WtLoginError(code, tag, msg);
      }
      throw new WtLoginError(state, "PCLogin", `Unexpected WTLogin state ${state}`);
    },
  };
}

module.exports = {
  QRCodeState,
  qrCodeStateName,
  WtLoginError,
  createFetchQrCodeService,
  createQueryQrCodeStateService,
  createPcLoginService,
};
