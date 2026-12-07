"use strict";

const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const crypto = require("node:crypto");

const HEX_FIELDS = [
  "guid",
  "a2",
  "d2",
  "d2Key",
  "tgtgt",
  "encryptedA1",
  "noPicSig",
  "qrSig",
  "keySig",
  "exchangeKey",
];

function bufToHex(buf) {
  return Buffer.isBuffer(buf) && buf.length > 0 ? buf.toString("hex") : "";
}

function hexToBuf(str, fallbackLen = 0) {
  if (typeof str === "string" && str.length > 0 && str.length % 2 === 0 && /^[0-9a-fA-F]+$/.test(str)) {
    return Buffer.from(str, "hex");
  }
  return fallbackLen > 0 ? Buffer.alloc(fallbackLen) : Buffer.alloc(0);
}

/**
 * Persistent NTQQ protocol credential store.
 */
class SessionStore {
  constructor(data = {}) {
    this.uin = Number(data.uin) || 0;
    this.uid = String(data.uid || "");
    this.deviceName = String(data.deviceName || os.hostname() || "Linux");
    this.guid = Buffer.isBuffer(data.guid) && data.guid.length === 16
      ? Buffer.from(data.guid)
      : (hexToBuf(data.guid).length === 16 ? hexToBuf(data.guid) : crypto.randomBytes(16));

    this.a2 = Buffer.isBuffer(data.a2) ? Buffer.from(data.a2) : hexToBuf(data.a2);
    this.d2 = Buffer.isBuffer(data.d2) ? Buffer.from(data.d2) : hexToBuf(data.d2);
    this.d2Key = Buffer.isBuffer(data.d2Key) && data.d2Key.length === 16
      ? Buffer.from(data.d2Key)
      : (hexToBuf(data.d2Key).length === 16 ? hexToBuf(data.d2Key) : Buffer.alloc(16));
    this.tgtgt = Buffer.isBuffer(data.tgtgt) ? Buffer.from(data.tgtgt) : hexToBuf(data.tgtgt);
    this.encryptedA1 = Buffer.isBuffer(data.encryptedA1) ? Buffer.from(data.encryptedA1) : hexToBuf(data.encryptedA1);
    this.noPicSig = Buffer.isBuffer(data.noPicSig) ? Buffer.from(data.noPicSig) : hexToBuf(data.noPicSig);
    this.qrSig = Buffer.isBuffer(data.qrSig) ? Buffer.from(data.qrSig) : hexToBuf(data.qrSig);
    this.keySig = Buffer.isBuffer(data.keySig) ? Buffer.from(data.keySig) : hexToBuf(data.keySig);
    this.exchangeKey = Buffer.isBuffer(data.exchangeKey) ? Buffer.from(data.exchangeKey) : hexToBuf(data.exchangeKey);
    this.unusualCookies = data.unusualCookies ? String(data.unusualCookies) : "";
  }

  hasOnlineCredentials() {
    return this.uin > 0 && this.a2.length > 0 && this.d2.length > 0 && this.d2Key.length === 16;
  }

  hasRenewalCredentials() {
    return this.uin > 0 && this.encryptedA1.length > 0;
  }

  updateCredentials({ a1, a2, d2, d2Key }) {
    if (a1 && a1.length > 0) this.encryptedA1 = Buffer.from(a1);
    if (a2 && a2.length > 0) this.a2 = Buffer.from(a2);
    if (d2 && d2.length > 0) this.d2 = Buffer.from(d2);
    if (d2Key && d2Key.length === 16) this.d2Key = Buffer.from(d2Key);
  }

  clearCredentials({ keepDevice = true } = {}) {
    this.uin = 0;
    this.uid = "";
    this.a2 = Buffer.alloc(0);
    this.d2 = Buffer.alloc(0);
    this.d2Key = Buffer.alloc(16);
    this.tgtgt = Buffer.alloc(0);
    this.encryptedA1 = Buffer.alloc(0);
    this.noPicSig = Buffer.alloc(0);
    this.qrSig = Buffer.alloc(0);
    this.keySig = Buffer.alloc(0);
    this.exchangeKey = Buffer.alloc(0);
    this.unusualCookies = "";
    if (!keepDevice) {
      this.guid = crypto.randomBytes(16);
    }
  }

  toJSON() {
    const out = {
      uin: this.uin,
      uid: this.uid,
      deviceName: this.deviceName,
      unusualCookies: this.unusualCookies,
    };
    for (const field of HEX_FIELDS) {
      out[field] = bufToHex(this[field]);
    }
    return out;
  }

  static load(filePath, { deviceName = "" } = {}) {
    try {
      if (filePath && fs.existsSync(filePath)) {
        const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
        const store = new SessionStore(parsed);
        if (deviceName) store.deviceName = deviceName;
        return store;
      }
    } catch (err) {
      console.warn(`[protocol] Failed to load session store ${filePath}: ${err.message}`);
    }
    return new SessionStore({ deviceName: deviceName || os.hostname() || "Linux" });
  }

  save(filePath) {
    if (!filePath) return;
    const dir = path.dirname(filePath);
    fs.mkdirSync(dir, { recursive: true });
    const tmp = `${filePath}.tmp.${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(this.toJSON(), null, 2) + "\n", { mode: 0o600 });
    fs.renameSync(tmp, filePath);
  }
}

module.exports = { SessionStore };
