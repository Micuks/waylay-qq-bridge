"use strict";

const { BinaryWriter } = require("./binary");
const { aesGcmEncrypt, aesGcmDecrypt, createEcdhSession, sha256 } = require("./crypto");
const { encodePb, decodePb } = require("./pb");
const { buildQua, getNtLoginPlatform } = require("./app-info");
const { RequestType, EncryptType } = require("./sso");

const KEY_EXCHANGE_VERIFY_KEY = Buffer.from(
  "e2733bf403149913cbf80c7a95168bd4ca6935ee53cd39764beebe2e007e3aee",
  "hex"
);
const KEY_EXCHANGE_SERVER_PUB = Buffer.from(
  "049d1423332735980edabe7e9ea451b3395b6f35250db8fc56f25889f628cbae3e8e73077914071eeebc108f4e0170057792bb17aa303af652313d17c1ac815e79",
  "hex"
);

const NTLOGIN_UNUSUAL_DEVICE_CODE = 140022011n;

function createKeyExchangeService() {
  const ecdh = createEcdhSession("prime256v1");

  return {
    cmd: "trpc.login.ecdh.EcdhService.SsoKeyExchange",
    requestType: RequestType.D2Auth,
    encryptType: EncryptType.WithEmptyKey,
    build(ctx) {
      const pubKey = ecdh.getPublicKey(false); // 65-byte uncompressed P-256
      const sharedKey = ecdh.computeSharedKey(KEY_EXCHANGE_SERVER_PUB, false); // 32-byte AES-256 key
      const timestamp = Math.floor(Date.now() / 1000) >>> 0;

      const secretPlain = encodePb((w) => {
        w.string(1, String(ctx.session.uin));
        w.bytes(2, ctx.session.guid);
      });
      const secret = aesGcmEncrypt(secretPlain, sharedKey);

      const verifyBuf = new BinaryWriter();
      verifyBuf.writeBytes(pubKey);
      verifyBuf.writeInt32(1);
      verifyBuf.writeBytes(secret);
      verifyBuf.writeInt32(0);
      verifyBuf.writeUInt32(timestamp);

      const verifyHash = aesGcmEncrypt(sha256(verifyBuf.toBuffer()), KEY_EXCHANGE_VERIFY_KEY);

      return encodePb((w) => {
        w.bytes(1, pubKey);
        w.varint(2, 1);
        w.bytes(3, secret);
        w.varint(4, timestamp);
        w.bytes(5, verifyHash);
      });
    },
    parse(_ctx, payload) {
      const resp = decodePb(payload);
      const serverPub = resp.bytes(3);
      const secretEnc = resp.bytes(1);
      const sharedKey = ecdh.computeSharedKey(serverPub, false);
      const secret = decodePb(aesGcmDecrypt(secretEnc, sharedKey));
      return {
        sessionKey: secret.bytes(1),
        sessionTicket: secret.bytes(2),
        expiration: secret.uint32(3),
      };
    },
  };
}

function buildNtLoginForward(ctx, bodyBuf) {
  const { session, appInfo } = ctx;
  if (!session.keySig || session.keySig.length === 0) {
    throw new Error("NTLogin sessionTicket (keySig) is not initialized");
  }
  if (!session.exchangeKey || session.exchangeKey.length === 0) {
    throw new Error("NTLogin sessionKey (exchangeKey) is not initialized");
  }

  const common = encodePb((w) => {
    w.message(1, (head) => {
      head.message(1, (userInfo) => {
        userInfo.string(1, String(session.uin));
      });
      head.message(2, (clientInfo) => {
        clientInfo.string(1, appInfo.os);
        clientInfo.string(2, session.deviceName);
        clientInfo.varint(3, getNtLoginPlatform(appInfo));
        clientInfo.bytes(4, session.guid);
      });
      head.message(3, (ai) => {
        ai.string(1, appInfo.kernel);
        ai.varint(2, appInfo.appId);
        ai.string(3, appInfo.packageName);
        ai.string(5, buildQua(appInfo));
      });
      head.message(5, (cookie) => {
        if (session.unusualCookies) cookie.string(1, session.unusualCookies);
      });
      head.message(7, (sdk) => {
        sdk.varint(1, 1);
      });
    });
    w.bytes(2, bodyBuf);
  });

  return encodePb((w) => {
    w.bytes(1, session.keySig);
    w.bytes(3, aesGcmEncrypt(common, session.exchangeKey));
    w.varint(4, 1);
  });
}

function parseNtLoginForward(ctx, payload) {
  const forward = decodePb(payload);
  const encBuf = forward.bytes(3);
  const common = decodePb(aesGcmDecrypt(encBuf, ctx.session.exchangeKey));
  const head = common.message(1);
  const cookieContent = head?.message(5)?.string(1) || "";
  if (cookieContent) {
    ctx.session.unusualCookies = cookieContent;
  }
  const errMsg = head?.message(4);
  const error = errMsg
    ? {
        errCode: errMsg.varint(1, 0n),
        title: errMsg.string(2),
        content: errMsg.string(3),
      }
    : { errCode: 0n, title: "", content: "" };

  return {
    error,
    body: common.bytes(2),
  };
}

function parseTickets(ticketsMsg) {
  if (!ticketsMsg) {
    return { a1: Buffer.alloc(0), a2: Buffer.alloc(0), d2: Buffer.alloc(0), d2Key: Buffer.alloc(0) };
  }
  return {
    a1: ticketsMsg.bytes(3),
    a2: ticketsMsg.bytes(4),
    d2: ticketsMsg.bytes(5),
    d2Key: ticketsMsg.bytes(6),
  };
}

function createEasyLoginService() {
  return {
    cmd: "trpc.login.ecdh.EcdhService.SsoNTLoginEasyLogin",
    requestType: RequestType.D2Auth,
    encryptType: EncryptType.WithEmptyKey,
    build(ctx) {
      if (!ctx.session.encryptedA1 || ctx.session.encryptedA1.length === 0) {
        throw new Error("encryptedA1 is not initialized");
      }
      const body = encodePb((w) => w.bytes(1, ctx.session.encryptedA1));
      return buildNtLoginForward(ctx, body);
    },
    parse(ctx, payload) {
      const { error, body } = parseNtLoginForward(ctx, payload);
      if (error.errCode === 0n) {
        const rsp = decodePb(body);
        return { status: "success", tickets: parseTickets(rsp.message(1)) };
      }
      if (error.errCode === NTLOGIN_UNUSUAL_DEVICE_CODE) {
        const rsp = decodePb(body);
        const unusualSig = rsp.message(3)?.bytes(2) || Buffer.alloc(0);
        if (unusualSig.length > 0) {
          return { status: "unusual_device", unusualSig, error };
        }
      }
      return { status: "failure", error };
    },
  };
}

function createUnusualEasyLoginService() {
  return {
    cmd: "trpc.login.ecdh.EcdhService.SsoNTLoginEasyLoginUnusualDevice",
    requestType: RequestType.D2Auth,
    encryptType: EncryptType.WithEmptyKey,
    build(ctx) {
      if (!ctx.session.encryptedA1 || ctx.session.encryptedA1.length === 0) {
        throw new Error("encryptedA1 is not initialized");
      }
      const body = encodePb((w) => w.bytes(1, ctx.session.encryptedA1));
      return buildNtLoginForward(ctx, body);
    },
    parse(ctx, payload) {
      const { error, body } = parseNtLoginForward(ctx, payload);
      if (error.errCode !== 0n) {
        return { status: "failure", error };
      }
      const rsp = decodePb(body);
      return { status: "success", tickets: parseTickets(rsp.message(1)) };
    },
  };
}

module.exports = {
  NTLOGIN_UNUSUAL_DEVICE_CODE,
  createKeyExchangeService,
  createEasyLoginService,
  createUnusualEasyLoginService,
};
