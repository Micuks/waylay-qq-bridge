"use strict";

const { encodePb, decodePb, encodeVarint } = require("./pb");
const { md5 } = require("./crypto");
const { RequestType, EncryptType } = require("./sso");

const HIGHWAY_MAX_BLOCK_SIZE = 1024 * 1024; // 1 MiB
const HIGHWAY_APP_ID = 1600001604;

function intToIpString(ipInt) {
  const n = Number(ipInt) >>> 0;
  return `${n & 0xff}.${(n >>> 8) & 0xff}.${(n >>> 16) & 0xff}.${(n >>> 24) & 0xff}`;
}

function packHighwayFrame(headBuf, bodyBuf) {
  const head = Buffer.isBuffer(headBuf) ? headBuf : Buffer.from(headBuf || []);
  const body = Buffer.isBuffer(bodyBuf) ? bodyBuf : Buffer.from(bodyBuf || []);
  const out = Buffer.allocUnsafe(10 + head.length + body.length);
  out[0] = 0x28;
  out.writeUInt32BE(head.length, 1);
  out.writeUInt32BE(body.length, 5);
  head.copy(out, 9);
  body.copy(out, 9 + head.length);
  out[out.length - 1] = 0x29;
  return out;
}

function unpackHighwayFrame(frameBuf) {
  const buf = Buffer.isBuffer(frameBuf) ? frameBuf : Buffer.from(frameBuf || []);
  if (buf.length < 10 || buf[0] !== 0x28 || buf[buf.length - 1] !== 0x29) {
    throw new Error(`Invalid Highway BDH frame (len=${buf.length})`);
  }
  const headLen = buf.readUInt32BE(1);
  const bodyLen = buf.readUInt32BE(5);
  if (10 + headLen + bodyLen > buf.length) {
    throw new Error(`Truncated Highway BDH frame (head=${headLen}, body=${bodyLen}, total=${buf.length})`);
  }
  return {
    head: Buffer.from(buf.subarray(9, 9 + headLen)),
    body: Buffer.from(buf.subarray(9 + headLen, 9 + headLen + bodyLen)),
  };
}

/**
 * Fetch Highway server list and sigSession via HttpConn.0x6ff_501.
 */
async function fetchHighwayInfo(client) {
  const serviceTypesPacked = Buffer.concat([1, 5, 10, 21].map((n) => encodeVarint(n)));
  const reqPayload = encodePb((w) => {
    w.message(0x501, (b) => {
      b.varint(1, BigInt(client.session.uin));
      b.varint(2, 0);
      b.varint(3, 16);
      b.varint(4, 1);
      b.bytes(5, client.session.a2);
      b.varint(6, 3);
      b.bytes(7, serviceTypesPacked);
      b.varint(8, 2);
      b.varint(9, 9);
      b.varint(10, 8);
      b.varint(11, 0);
      b.string(15, "1.0.1");
    });
  });

  const respBuf = await client.sendRawSso("HttpConn.0x6ff_501", reqPayload, {
    requestType: RequestType.D2Auth,
    encryptType: EncryptType.WithD2Key,
  });
  const respBody = decodePb(respBuf).message(0x501);
  if (!respBody) throw new Error("HttpConn.0x6ff_501 returned empty respBody");

  const sigSession = respBody.bytes(1);
  const sessionKey = respBody.bytes(2);
  const servers = new Map();
  for (const srv of respBody.messages(3)) {
    const svcType = srv.int32(1);
    const list = srv.messages(2).map((addr) => {
      const ipEntry = addr.last(2);
      const ipVal = ipEntry ? Number(ipEntry.value) : 0;
      return {
        host: intToIpString(ipVal),
        port: addr.int32(3),
      };
    });
    servers.set(svcType, list);
  }
  return { sigSession, sessionKey, servers };
}

// Highway video hashes include the unpadded SHA-1 state (little-endian words)
// after each full MiB, then the regular file digest. Hash.copy().digest() pads.
async function videoHashes(data, digest) {
  const hashes = [];
  const state = new Int32Array([0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476, 0xc3d2e1f0]);
  const words = new Int32Array(80);
  const rol = (v, n) => (v << n) | (v >>> (32 - n));
  for (let end = HIGHWAY_MAX_BLOCK_SIZE; end <= data.length; end += HIGHWAY_MAX_BLOCK_SIZE) {
    for (let offset = end - HIGHWAY_MAX_BLOCK_SIZE; offset < end; offset += 64) {
      for (let i = 0; i < 16; i++) words[i] = data.readInt32BE(offset + i * 4);
      for (let i = 16; i < 80; i++) {
        words[i] = rol(words[i - 3] ^ words[i - 8] ^ words[i - 14] ^ words[i - 16], 1);
      }
      let a = state[0], b = state[1], c = state[2], d = state[3], e = state[4];
      for (let i = 0; i < 80; i++) {
        let f;
        if (i < 20) f = ((b & c) | (~b & d)) + 0x5a827999;
        else if (i < 40) f = (b ^ c ^ d) + 0x6ed9eba1;
        else if (i < 60) f = ((b & c) | (b & d) | (c & d)) + 0x8f1bbcdc;
        else f = (b ^ c ^ d) + 0xca62c1d6;
        const next = (rol(a, 5) + f + e + words[i]) | 0;
        e = d;
        d = c;
        c = rol(b, 30);
        b = a;
        a = next;
      }
      state[0] += a;
      state[1] += b;
      state[2] += c;
      state[3] += d;
      state[4] += e;
    }
    const bytes = Buffer.alloc(20);
    state.forEach((word, i) => bytes.writeInt32LE(word, i * 4));
    hashes.push(bytes);
    await new Promise((resolve) => setImmediate(resolve));
  }
  hashes.push(digest);
  return hashes;
}

function buildNtv2HighwayExt(uploadResp, hashes, index = 0) {
  const msgInfo = decodePb(uploadResp.msgInfoBuf);
  const bodiesRaw = msgInfo.bytesList(1);
  const fileUuid = msgInfo.messages(1)[index]?.message(1)?.string(2) || "";

  return encodePb((w) => {
    w.string(1, fileUuid);
    w.string(2, uploadResp.uKey || "");
    w.message(5, (net) => {
      for (const ip of uploadResp.ipv4s || []) {
        net.message(1, (v4) => {
          v4.message(1, (dom) => {
            dom.bool(1, true);
            dom.string(2, intToIpString(ip.outIP));
          });
          v4.varint(2, ip.outPort);
        });
      }
    });
    for (const bodyRaw of bodiesRaw) {
      w.bytes(6, bodyRaw);
    }
    w.varint(10, HIGHWAY_MAX_BLOCK_SIZE);
    w.message(11, (h) => {
      for (const hash of Array.isArray(hashes) ? hashes : [hashes]) h.bytes(1, hash);
    });
  });
}

function buildPicUpHead({ uin, cmd, fileSize, offset, blockLen, sigSession, blockMd5, fileMd5, extendInfo }) {
  return encodePb((w) => {
    w.message(1, (base) => {
      base.varint(1, 1);
      base.string(2, String(uin));
      base.string(3, "PicUp.DataUp");
      base.varint(4, 0);
      base.varint(5, 0);
      base.varint(6, HIGHWAY_APP_ID);
      base.varint(7, 16);
      base.varint(8, cmd);
    });
    w.message(2, (seg) => {
      seg.varint(1, 0);
      seg.varint(2, BigInt(fileSize));
      seg.varint(3, BigInt(offset));
      seg.varint(4, blockLen);
      seg.bytes(6, sigSession);
      seg.bytes(8, blockMd5);
      seg.bytes(9, fileMd5);
      seg.varint(10, 0);
      seg.varint(13, 0);
    });
    if (extendInfo && extendInfo.length > 0) {
      w.bytes(3, extendInfo);
    }
    w.varint(4, 0);
    w.message(5, (login) => {
      login.varint(1, 8);
      login.varint(3, HIGHWAY_APP_ID);
    });
  });
}

/**
 * Chunked BDH HTTP uploader for NTV2 rich media.
 */
class HighwayUploader {
  constructor(client, { fetchImpl = globalThis.fetch, blockSize = HIGHWAY_MAX_BLOCK_SIZE } = {}) {
    this.client = client;
    this._fetch = fetchImpl;
    this.blockSize = blockSize;
    this.host = "";
    this.port = 0;
    this.sigSession = Buffer.alloc(0);
  }

  async ensureReady() {
    if (this.host && this.port && this.sigSession.length > 0) return;
    const info = await fetchHighwayInfo(this.client);
    const list = info.servers.get(1) || info.servers.values().next().value || [];
    if (!list.length) throw new Error("No Highway upload servers returned by 0x6ff_501");
    this.host = list[0].host;
    this.port = list[0].port;
    this.sigSession = info.sigSession;
  }

  async uploadBuffer({ cmd, data, fileMd5, extendInfo, timeoutMs = 120000 }) {
    await this.ensureReady();
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
    const total = buf.length;
    const url = `http://${this.host}:${this.port}/cgi-bin/httpconn?htcmd=0x6FF0087&uin=${this.client.session.uin}`;

    for (let offset = 0; offset < total; offset += this.blockSize) {
      const end = Math.min(total, offset + this.blockSize);
      const chunk = buf.subarray(offset, end);
      const head = buildPicUpHead({
        uin: this.client.session.uin,
        cmd,
        fileSize: total,
        offset,
        blockLen: chunk.length,
        sigSession: this.sigSession,
        blockMd5: md5(chunk),
        fileMd5,
        extendInfo,
      });
      const frame = packHighwayFrame(head, chunk);

      const res = await this._fetch(url, {
        method: "POST",
        headers: {
          Connection: "Keep-Alive",
          "Accept-Encoding": "identity",
          "User-Agent": "Mozilla/5.0 (compatible; MSIE 10.0; Windows NT 6.2)",
          "Content-Length": String(frame.length),
        },
        body: frame,
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) {
        throw new Error(`Highway HTTP ${res.status} at offset ${offset}`);
      }
      const rawResp = Buffer.from(await res.arrayBuffer());
      const { head: respHeadBuf } = unpackHighwayFrame(rawResp);
      const respHead = decodePb(respHeadBuf);
      const errCode = respHead.int32(3);
      if (errCode !== 0) {
        throw new Error(`Highway BDH upload failed (errorCode=${errCode}) at offset ${offset}`);
      }
    }
  }

  async uploadImage({ data, md5Buf, sha1Buf, uploadResp, isGroup }) {
    const ext = buildNtv2HighwayExt(uploadResp, sha1Buf);
    await this.uploadBuffer({
      cmd: isGroup ? 1004 : 1003,
      data,
      fileMd5: md5Buf,
      extendInfo: ext,
    });
  }

  async uploadVideo({ data, md5Buf, sha1Buf, uploadResp, isGroup, isThumbnail = false }) {
    const hashes = isThumbnail ? [sha1Buf] : await videoHashes(data, sha1Buf);
    await this.uploadBuffer({
      cmd: (isGroup ? 1005 : 1001) + (isThumbnail ? 1 : 0),
      data,
      fileMd5: md5Buf,
      extendInfo: buildNtv2HighwayExt(uploadResp, hashes, isThumbnail ? 1 : 0),
    });
  }

  async uploadRecord({ data, md5Buf, sha1Buf, uploadResp, isGroup }) {
    const ext = buildNtv2HighwayExt(uploadResp, sha1Buf);
    await this.uploadBuffer({
      cmd: isGroup ? 1008 : 1007,
      data,
      fileMd5: md5Buf,
      extendInfo: ext,
    });
  }
}

module.exports = {
  HIGHWAY_MAX_BLOCK_SIZE,
  intToIpString,
  packHighwayFrame,
  unpackHighwayFrame,
  fetchHighwayInfo,
  buildNtv2HighwayExt,
  HighwayUploader,
};
