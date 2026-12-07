"use strict";

/**
 * Big-endian binary reader/writer and TLV helpers for the NTQQ wire protocol.
 */

const Prefix = Object.freeze({
  NONE: 0,
  UINT_8: 1,
  UINT_16: 2,
  UINT_32: 4,
  LENGTH_ONLY: 0,
  INCLUDE_PREFIX: 0x10,
});

function prefixSize(flags) {
  return flags & 0x0f;
}

class BinaryWriter {
  constructor() {
    this._chunks = [];
    this._length = 0;
  }

  get length() {
    return this._length;
  }

  writeUInt8(val) {
    const b = Buffer.allocUnsafe(1);
    b[0] = val & 0xff;
    this._chunks.push(b);
    this._length += 1;
    return this;
  }

  writeInt8(val) {
    return this.writeUInt8(val & 0xff);
  }

  writeUInt16(val) {
    const b = Buffer.allocUnsafe(2);
    b.writeUInt16BE(val & 0xffff, 0);
    this._chunks.push(b);
    this._length += 2;
    return this;
  }

  writeInt16(val) {
    const b = Buffer.allocUnsafe(2);
    b.writeInt16BE(val, 0);
    this._chunks.push(b);
    this._length += 2;
    return this;
  }

  writeUInt32(val) {
    const b = Buffer.allocUnsafe(4);
    b.writeUInt32BE(Number(val) >>> 0, 0);
    this._chunks.push(b);
    this._length += 4;
    return this;
  }

  writeInt32(val) {
    const b = Buffer.allocUnsafe(4);
    b.writeInt32BE(Number(val) | 0, 0);
    this._chunks.push(b);
    this._length += 4;
    return this;
  }

  writeUInt64(val) {
    const b = Buffer.allocUnsafe(8);
    b.writeBigUInt64BE(BigInt(val) & 0xffffffffffffffffn, 0);
    this._chunks.push(b);
    this._length += 8;
    return this;
  }

  writeBytes(buf, prefix = Prefix.NONE) {
    const data = Buffer.isBuffer(buf) ? buf : Buffer.from(buf || []);
    const pSize = prefixSize(prefix);
    if (pSize > 0) {
      const len = (prefix & Prefix.INCLUDE_PREFIX) ? data.length + pSize : data.length;
      this._writePrefixLen(pSize, len);
    }
    if (data.length > 0) {
      this._chunks.push(data);
      this._length += data.length;
    }
    return this;
  }

  writeString(str, prefix = Prefix.NONE) {
    return this.writeBytes(Buffer.from(String(str ?? ""), "utf8"), prefix);
  }

  /**
   * Write a length-prefixed sub-section constructed by `fn(subWriter)`.
   * `addition` is added to the written prefix length (used by WTLogin outer framing).
   */
  barrier(prefix, fn, addition = 0) {
    const sub = new BinaryWriter();
    fn(sub);
    const body = sub.toBuffer();
    const pSize = prefixSize(prefix);
    const len = ((prefix & Prefix.INCLUDE_PREFIX) ? body.length + pSize : body.length) + addition;
    this._writePrefixLen(pSize, len);
    if (body.length > 0) {
      this._chunks.push(body);
      this._length += body.length;
    }
    return this;
  }

  _writePrefixLen(pSize, len) {
    if (pSize === 1) this.writeUInt8(len);
    else if (pSize === 2) this.writeUInt16(len);
    else if (pSize === 4) this.writeUInt32(len);
    else throw new Error(`Unsupported prefix size: ${pSize}`);
  }

  toBuffer() {
    if (this._chunks.length === 0) return Buffer.alloc(0);
    if (this._chunks.length === 1) return Buffer.from(this._chunks[0]);
    return Buffer.concat(this._chunks, this._length);
  }
}

class BinaryReader {
  constructor(buf, offset = 0) {
    this.buf = Buffer.isBuffer(buf) ? buf : Buffer.from(buf || []);
    this.offset = offset;
  }

  get remaining() {
    return this.buf.length - this.offset;
  }

  _ensure(n) {
    if (n < 0 || this.offset + n > this.buf.length) {
      throw new RangeError(`BinaryReader out of bounds: need ${n}, remaining ${this.remaining}`);
    }
  }

  skip(n) {
    this._ensure(n);
    this.offset += n;
    return this;
  }

  readUInt8() {
    this._ensure(1);
    const v = this.buf[this.offset];
    this.offset += 1;
    return v;
  }

  readInt8() {
    this._ensure(1);
    const v = this.buf.readInt8(this.offset);
    this.offset += 1;
    return v;
  }

  readUInt16() {
    this._ensure(2);
    const v = this.buf.readUInt16BE(this.offset);
    this.offset += 2;
    return v;
  }

  readInt16() {
    this._ensure(2);
    const v = this.buf.readInt16BE(this.offset);
    this.offset += 2;
    return v;
  }

  readUInt32() {
    this._ensure(4);
    const v = this.buf.readUInt32BE(this.offset);
    this.offset += 4;
    return v;
  }

  readInt32() {
    this._ensure(4);
    const v = this.buf.readInt32BE(this.offset);
    this.offset += 4;
    return v;
  }

  readBytes(len = this.remaining) {
    this._ensure(len);
    const out = this.buf.subarray(this.offset, this.offset + len);
    this.offset += len;
    return Buffer.from(out);
  }

  readPrefixedBytes(prefix) {
    const pSize = prefixSize(prefix);
    let rawLen;
    if (pSize === 1) rawLen = this.readUInt8();
    else if (pSize === 2) rawLen = this.readUInt16();
    else if (pSize === 4) rawLen = this.readUInt32();
    else throw new Error(`Unsupported prefix size: ${pSize}`);
    const bodyLen = (prefix & Prefix.INCLUDE_PREFIX) ? rawLen - pSize : rawLen;
    if (bodyLen < 0) {
      throw new RangeError(`Invalid prefixed length ${rawLen} for prefix size ${pSize}`);
    }
    return this.readBytes(bodyLen);
  }

  readPrefixedString(prefix) {
    return this.readPrefixedBytes(prefix).toString("utf8");
  }

  readTlvMap() {
    const count = this.readUInt16();
    const map = new Map();
    for (let i = 0; i < count; i++) {
      const tag = this.readUInt16();
      const val = this.readPrefixedBytes(Prefix.UINT_16 | Prefix.LENGTH_ONLY);
      map.set(tag, val);
    }
    return map;
  }
}

class TlvPackBuilder {
  constructor() {
    this._writer = new BinaryWriter();
    this._count = 0;
  }

  writeTlv(tag, fnOrBuf) {
    this._count += 1;
    this._writer.writeUInt16(tag);
    if (typeof fnOrBuf === "function") {
      this._writer.barrier(Prefix.UINT_16 | Prefix.LENGTH_ONLY, fnOrBuf);
    } else {
      this._writer.writeBytes(fnOrBuf || Buffer.alloc(0), Prefix.UINT_16 | Prefix.LENGTH_ONLY);
    }
    return this;
  }

  toBuffer() {
    const out = new BinaryWriter();
    out.writeUInt16(this._count);
    out.writeBytes(this._writer.toBuffer());
    return out.toBuffer();
  }
}

function parseTlvMap(buf) {
  return new BinaryReader(buf).readTlvMap();
}

module.exports = {
  Prefix,
  BinaryWriter,
  BinaryReader,
  TlvPackBuilder,
  parseTlvMap,
};
