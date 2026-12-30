"use strict";

const crypto = require("node:crypto");
const zlib = require("node:zlib");
const { BinaryWriter, BinaryReader, Prefix } = require("./binary");
const { teaEncrypt, teaDecrypt } = require("./crypto");
const { encodePb } = require("./pb");

const RequestType = Object.freeze({
  D2Auth: 12,
  Simple: 13,
});

const EncryptType = Object.freeze({
  None: 0,
  WithD2Key: 1,
  WithEmptyKey: 2,
});

const SSO_FIXED_BYTES = Buffer.from([
  0x02, 0x00, 0x00, 0x00,
  0x00, 0x00, 0x00, 0x00,
  0x00, 0x00, 0x00, 0x00,
]);
const EMPTY_KEY = Buffer.alloc(16, 0);
const MAX_INFLATED_PAYLOAD = 32 * 1024 * 1024;

function generateTrace() {
  const traceId = crypto.randomBytes(16).toString("hex");
  const spanId = crypto.randomBytes(8).toString("hex");
  return `00-${traceId}-${spanId}-01`;
}

function encodeSsoReserved({ trace = generateTrace(), uid = "", msgType = 32, secureInfo = null } = {}) {
  return encodePb((w) => {
    w.string(15, trace, { omitEmpty: true });
    if (uid) w.string(16, uid);
    if (msgType != null) w.varint(21, msgType);
    if (secureInfo && secureInfo.sign && secureInfo.sign.length > 0) {
      w.message(24, (sec) => {
        sec.bytes(1, secureInfo.sign);
        if (secureInfo.token && secureInfo.token.length > 0) sec.bytes(2, secureInfo.token);
        if (secureInfo.extra && secureInfo.extra.length > 0) sec.bytes(3, secureInfo.extra);
      });
    }
  });
}

function encryptSsoBody(plainBuf, encryptType, d2Key) {
  if (encryptType === EncryptType.None) return plainBuf;
  if (encryptType === EncryptType.WithD2Key) return teaEncrypt(plainBuf, d2Key);
  if (encryptType === EncryptType.WithEmptyKey) return teaEncrypt(plainBuf, EMPTY_KEY);
  throw new Error(`Unsupported SSO encryptType: ${encryptType}`);
}

/**
 * Encode an outgoing NTQQ SSO frame (including outer 4-byte inclusive length prefix).
 */
function encodeSsoPacket({
  command,
  sequence,
  payload,
  uin = 0,
  uid = "",
  subAppId,
  currentVersion,
  guid,
  a2 = Buffer.alloc(0),
  d2 = Buffer.alloc(0),
  d2Key = EMPTY_KEY,
  requestType = RequestType.D2Auth,
  encryptType = EncryptType.WithD2Key,
  ssoReservedMsgType = 32,
  secureInfo = null,
}) {
  const ssoReserved = encodeSsoReserved({
    uid,
    msgType: ssoReservedMsgType,
    secureInfo,
  });

  const ssoBody = new BinaryWriter();
  if (requestType === RequestType.D2Auth) {
    ssoBody.barrier(Prefix.UINT_32 | Prefix.INCLUDE_PREFIX, (head) => {
      head.writeInt32(sequence);
      head.writeInt32(subAppId);
      head.writeInt32(2052); // locale id (zh-CN)
      head.writeBytes(SSO_FIXED_BYTES);
      head.writeBytes(a2, Prefix.UINT_32 | Prefix.INCLUDE_PREFIX);
      head.writeString(command, Prefix.UINT_32 | Prefix.INCLUDE_PREFIX);
      head.writeBytes(Buffer.alloc(0), Prefix.UINT_32 | Prefix.INCLUDE_PREFIX);
      head.writeString(Buffer.isBuffer(guid) ? guid.toString("hex") : String(guid || ""), Prefix.UINT_32 | Prefix.INCLUDE_PREFIX);
      head.writeBytes(Buffer.alloc(0), Prefix.UINT_32 | Prefix.INCLUDE_PREFIX);
      head.writeString(currentVersion, Prefix.UINT_16 | Prefix.INCLUDE_PREFIX);
      head.writeBytes(ssoReserved, Prefix.UINT_32 | Prefix.INCLUDE_PREFIX);
    });
  } else if (requestType === RequestType.Simple) {
    ssoBody.barrier(Prefix.UINT_32 | Prefix.INCLUDE_PREFIX, (head) => {
      head.writeString(command, Prefix.UINT_32 | Prefix.INCLUDE_PREFIX);
      head.writeInt32(4); // empty uint32 inclusive bytes
      head.writeBytes(ssoReserved, Prefix.UINT_32 | Prefix.INCLUDE_PREFIX);
    });
  } else {
    throw new Error(`Unsupported SSO requestType: ${requestType}`);
  }
  ssoBody.writeBytes(payload, Prefix.UINT_32 | Prefix.INCLUDE_PREFIX);

  const encrypted = encryptSsoBody(ssoBody.toBuffer(), encryptType, d2Key);

  const outer = new BinaryWriter();
  outer.barrier(Prefix.UINT_32 | Prefix.INCLUDE_PREFIX, (frame) => {
    frame.writeInt32(requestType);
    frame.writeUInt8(encryptType);
    if (requestType === RequestType.D2Auth) {
      const d2Bytes = encryptType === EncryptType.WithD2Key ? d2 : Buffer.alloc(0);
      frame.writeBytes(d2Bytes, Prefix.UINT_32 | Prefix.INCLUDE_PREFIX);
    } else {
      frame.writeInt32(sequence);
    }
    frame.writeUInt8(0);
    frame.writeString(String(uin), Prefix.UINT_32 | Prefix.INCLUDE_PREFIX);
    frame.writeBytes(encrypted);
  });
  return outer.toBuffer();
}

/**
 * Decode an incoming NTQQ SSO frame (WITHOUT the outer 4-byte TCP length prefix).
 */
function decodeSsoPacket(frameBuf, d2Key = EMPTY_KEY) {
  const raw = new BinaryReader(frameBuf);
  const protocol = raw.readUInt32();
  const authFlag = raw.readUInt8();
  raw.readUInt8(); // dummy
  const uin = raw.readPrefixedString(Prefix.UINT_32 | Prefix.INCLUDE_PREFIX);
  if (protocol !== 12 && protocol !== 13) {
    throw new Error(`Unrecognized SSO protocol: ${protocol}`);
  }

  const encrypted = raw.readBytes();
  let decrypted;
  if (authFlag === EncryptType.None) {
    decrypted = encrypted;
  } else if (authFlag === EncryptType.WithD2Key) {
    decrypted = teaDecrypt(encrypted, d2Key);
  } else if (authFlag === EncryptType.WithEmptyKey) {
    decrypted = teaDecrypt(encrypted, EMPTY_KEY);
  } else {
    throw new Error(`Unrecognized SSO authFlag: ${authFlag}`);
  }

  const r = new BinaryReader(decrypted);
  r.readUInt32(); // headLen
  const sequence = r.readUInt32();
  const retCode = r.readInt32();
  const extra = r.readPrefixedString(Prefix.UINT_32 | Prefix.INCLUDE_PREFIX);
  const command = r.readPrefixedString(Prefix.UINT_32 | Prefix.INCLUDE_PREFIX);
  r.readPrefixedBytes(Prefix.UINT_32 | Prefix.INCLUDE_PREFIX); // messageCookie
  const isCompressed = r.readInt32() === 1;
  r.readPrefixedBytes(Prefix.UINT_32 | Prefix.LENGTH_ONLY); // reservedField (length-only!)
  let payload = r.readPrefixedBytes(Prefix.UINT_32 | Prefix.INCLUDE_PREFIX);

  if (isCompressed && payload.length > 0) {
    try {
      payload = zlib.inflateSync(payload, { maxOutputLength: MAX_INFLATED_PAYLOAD });
    } catch (err) {
      if (err && err.code === "ERR_BUFFER_TOO_LARGE") {
        throw new Error(`SSO payload exceeds maximum inflated size of ${MAX_INFLATED_PAYLOAD} bytes`);
      }
      throw err;
    }
  }

  return {
    protocol,
    uin,
    sequence,
    retCode,
    extra: retCode === 0 ? "" : extra,
    command,
    payload,
  };
}

module.exports = {
  RequestType,
  EncryptType,
  EMPTY_KEY,
  MAX_INFLATED_PAYLOAD,
  generateTrace,
  encodeSsoReserved,
  encodeSsoPacket,
  decodeSsoPacket,
};
