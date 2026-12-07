"use strict";

const crypto = require("node:crypto");

const TEA_DELTA = 0x9e3779b9;
const TEA_ROUNDS = 16;
const TEA_DECRYPT_SUM = (TEA_DELTA * TEA_ROUNDS) >>> 0; // 0xe3779b90

const AES_GCM_IV_LEN = 12;
const AES_GCM_TAG_LEN = 16;

function md5(data) {
  return crypto.createHash("md5").update(data).digest();
}

function sha256(data) {
  return crypto.createHash("sha256").update(data).digest();
}

function teaEncipherBlock(block, key) {
  let y = block.readUInt32BE(0);
  let z = block.readUInt32BE(4);
  const k0 = key.readUInt32BE(0);
  const k1 = key.readUInt32BE(4);
  const k2 = key.readUInt32BE(8);
  const k3 = key.readUInt32BE(12);
  let sum = 0;

  for (let i = 0; i < TEA_ROUNDS; i++) {
    sum = (sum + TEA_DELTA) >>> 0;
    y = (y + ((((z << 4) + k0) ^ (z + sum) ^ ((z >>> 5) + k1)))) >>> 0;
    z = (z + ((((y << 4) + k2) ^ (y + sum) ^ ((y >>> 5) + k3)))) >>> 0;
  }

  const out = Buffer.allocUnsafe(8);
  out.writeUInt32BE(y, 0);
  out.writeUInt32BE(z, 4);
  return out;
}

function teaDecipherBlock(block, key) {
  let y = block.readUInt32BE(0);
  let z = block.readUInt32BE(4);
  const k0 = key.readUInt32BE(0);
  const k1 = key.readUInt32BE(4);
  const k2 = key.readUInt32BE(8);
  const k3 = key.readUInt32BE(12);
  let sum = TEA_DECRYPT_SUM;

  for (let i = 0; i < TEA_ROUNDS; i++) {
    z = (z - ((((y << 4) + k2) ^ (y + sum) ^ ((y >>> 5) + k3)))) >>> 0;
    y = (y - ((((z << 4) + k0) ^ (z + sum) ^ ((z >>> 5) + k1)))) >>> 0;
    sum = (sum - TEA_DELTA) >>> 0;
  }

  const out = Buffer.allocUnsafe(8);
  out.writeUInt32BE(y, 0);
  out.writeUInt32BE(z, 4);
  return out;
}

/**
 * QQ 16-round TEA encryption with standard 10-byte + padLen framing and CBC chaining.
 */
function teaEncrypt(plaintext, key, randBytes = null) {
  const src = Buffer.isBuffer(plaintext) ? plaintext : Buffer.from(plaintext);
  const k = Buffer.isBuffer(key) ? key : Buffer.from(key);
  if (k.length !== 16) throw new Error(`TEA key must be 16 bytes, got ${k.length}`);

  const rem = (src.length + 10) % 8;
  const padLen = rem === 0 ? 0 : 8 - rem;
  const totalLen = padLen + src.length + 10;

  // Build framed plaintext: [headerByte] [padLen rand] [2 salt rand] [src] [7 zeros]
  const framed = Buffer.alloc(totalLen, 0);
  const rng = randBytes
    ? Buffer.from(randBytes)
    : crypto.randomBytes(1 + padLen + 2);
  framed[0] = (rng[0] & 0xf8) | padLen;
  for (let i = 0; i < padLen + 2; i++) {
    framed[1 + i] = rng[1 + i] ?? 0;
  }
  src.copy(framed, 1 + padLen + 2);

  const out = Buffer.allocUnsafe(totalLen);
  let prePlain = Buffer.alloc(8, 0);
  let preCrypt = Buffer.alloc(8, 0);
  const xored = Buffer.allocUnsafe(8);

  for (let off = 0; off < totalLen; off += 8) {
    for (let i = 0; i < 8; i++) {
      xored[i] = framed[off + i] ^ preCrypt[i];
    }
    const enc = teaEncipherBlock(xored, k);
    for (let i = 0; i < 8; i++) {
      out[off + i] = enc[i] ^ prePlain[i];
    }
    prePlain = Buffer.from(xored);
    preCrypt = out.subarray(off, off + 8);
  }

  return out;
}

/**
 * QQ 16-round TEA decryption. Throws if framing or trailing zero padding is invalid.
 */
function teaDecrypt(ciphertext, key) {
  const src = Buffer.isBuffer(ciphertext) ? ciphertext : Buffer.from(ciphertext);
  const k = Buffer.isBuffer(key) ? key : Buffer.from(key);
  if (k.length !== 16) throw new Error(`TEA key must be 16 bytes, got ${k.length}`);
  if (src.length < 16 || src.length % 8 !== 0) {
    throw new Error(`TEA ciphertext length invalid: ${src.length}`);
  }

  const framed = Buffer.allocUnsafe(src.length);
  let prePlain = teaDecipherBlock(src.subarray(0, 8), k);
  prePlain.copy(framed, 0);

  const xored = Buffer.allocUnsafe(8);
  for (let off = 8; off < src.length; off += 8) {
    for (let i = 0; i < 8; i++) {
      xored[i] = src[off + i] ^ prePlain[i];
    }
    const dec = teaDecipherBlock(xored, k);
    for (let i = 0; i < 8; i++) {
      framed[off + i] = dec[i] ^ src[off - 8 + i];
    }
    prePlain = dec;
  }

  const padLen = framed[0] & 0x07;
  const plainStart = 1 + padLen + 2;
  const plainLen = src.length - padLen - 10;
  if (plainLen < 0) {
    throw new Error("TEA decrypt failed: negative payload length");
  }
  for (let i = src.length - 7; i < src.length; i++) {
    if (framed[i] !== 0) {
      throw new Error("TEA decrypt failed: invalid zero padding");
    }
  }
  return Buffer.from(framed.subarray(plainStart, plainStart + plainLen));
}

/**
 * AES-256-GCM (or AES-128-GCM depending on key length) envelope: iv(12) || ciphertext || tag(16).
 */
function aesGcmEncrypt(plaintext, key, iv = null) {
  const k = Buffer.isBuffer(key) ? key : Buffer.from(key);
  const nonce = iv ? Buffer.from(iv) : crypto.randomBytes(AES_GCM_IV_LEN);
  if (nonce.length !== AES_GCM_IV_LEN) {
    throw new Error(`AES-GCM IV must be ${AES_GCM_IV_LEN} bytes`);
  }
  const algo = k.length === 16 ? "aes-128-gcm" : "aes-256-gcm";
  const cipher = crypto.createCipheriv(algo, k, nonce);
  const ct = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([nonce, ct, tag]);
}

function aesGcmDecrypt(envelope, key) {
  const data = Buffer.isBuffer(envelope) ? envelope : Buffer.from(envelope);
  const k = Buffer.isBuffer(key) ? key : Buffer.from(key);
  if (data.length < AES_GCM_IV_LEN + AES_GCM_TAG_LEN) {
    throw new Error(`AES-GCM envelope too short: ${data.length}`);
  }
  const nonce = data.subarray(0, AES_GCM_IV_LEN);
  const tag = data.subarray(data.length - AES_GCM_TAG_LEN);
  const ct = data.subarray(AES_GCM_IV_LEN, data.length - AES_GCM_TAG_LEN);
  const algo = k.length === 16 ? "aes-128-gcm" : "aes-256-gcm";
  const decipher = crypto.createDecipheriv(algo, k, nonce);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ct), decipher.final()]);
}

const CURVE_PACK_SIZE = Object.freeze({
  secp192k1: 24,
  prime256v1: 16,
});

/**
 * Create an ECDH key pair backed by Node's native OpenSSL implementation.
 */
function createEcdhSession(curveName) {
  const ecdh = crypto.createECDH(curveName);
  ecdh.generateKeys();
  const packSize = CURVE_PACK_SIZE[curveName] || ecdh.getPublicKey(null, "compressed").length - 1;

  return {
    curveName,
    getPublicKey(compressed = false) {
      return ecdh.getPublicKey(null, compressed ? "compressed" : "uncompressed");
    },
    computeSharedKey(peerPublicKey, hashWithMd5 = false) {
      const peer = Buffer.isBuffer(peerPublicKey) ? peerPublicKey : Buffer.from(peerPublicKey);
      const sharedX = ecdh.computeSecret(peer);
      return hashWithMd5 ? md5(sharedX.subarray(0, packSize)) : sharedX;
    },
  };
}

module.exports = {
  md5,
  sha256,
  teaEncrypt,
  teaDecrypt,
  aesGcmEncrypt,
  aesGcmDecrypt,
  createEcdhSession,
};
