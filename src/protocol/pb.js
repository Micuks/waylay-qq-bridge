"use strict";

/**
 * Lightweight zero-dependency Protobuf wire encoder & decoder.
 *
 * Wire types:
 *   0 = Varint (int32, int64, uint32, uint64, sint32, sint64, bool, enum)
 *   1 = 64-bit (fixed64, sfixed64, double)
 *   2 = Length-delimited (string, bytes, embedded messages, packed repeated)
 *   5 = 32-bit (fixed32, sfixed32, float)
 */

const WIRE_VARINT = 0;
const WIRE_FIXED64 = 1;
const WIRE_BYTES = 2;
const WIRE_FIXED32 = 5;

function encodeVarint(val) {
  let n = typeof val === "bigint" ? val : BigInt(val);
  if (n < 0n) {
    // Two's complement 64-bit encoding for negative protobuf varints
    n = BigInt.asUintN(64, n);
  }
  const bytes = [];
  do {
    let byte = Number(n & 0x7fn);
    n >>= 7n;
    if (n !== 0n) byte |= 0x80;
    bytes.push(byte);
  } while (n !== 0n);
  return Buffer.from(bytes);
}

function encodeZigZag(val) {
  const n = typeof val === "bigint" ? val : BigInt(val);
  return (n << 1n) ^ (n >> 63n);
}

function decodeZigZag(n) {
  return (n >> 1n) ^ -(n & 1n);
}

class PbWriter {
  constructor() {
    this._chunks = [];
    this._length = 0;
  }

  _push(buf) {
    if (buf.length > 0) {
      this._chunks.push(buf);
      this._length += buf.length;
    }
    return this;
  }

  _tag(fieldNumber, wireType) {
    return this._push(encodeVarint((BigInt(fieldNumber) << 3n) | BigInt(wireType)));
  }

  varint(fieldNumber, value, { omitZero = false } = {}) {
    if (value == null) return this;
    const n = typeof value === "bigint" ? value : BigInt(value);
    if (omitZero && n === 0n) return this;
    this._tag(fieldNumber, WIRE_VARINT);
    return this._push(encodeVarint(n));
  }

  bool(fieldNumber, value, { omitFalse = false } = {}) {
    if (value == null) return this;
    if (omitFalse && !value) return this;
    return this.varint(fieldNumber, value ? 1 : 0);
  }

  sint(fieldNumber, value, { omitZero = false } = {}) {
    if (value == null) return this;
    const n = typeof value === "bigint" ? value : BigInt(value);
    if (omitZero && n === 0n) return this;
    this._tag(fieldNumber, WIRE_VARINT);
    return this._push(encodeVarint(encodeZigZag(n)));
  }

  fixed32(fieldNumber, value) {
    if (value == null) return this;
    this._tag(fieldNumber, WIRE_FIXED32);
    const b = Buffer.allocUnsafe(4);
    b.writeUInt32LE(Number(value) >>> 0, 0);
    return this._push(b);
  }

  fixed64(fieldNumber, value) {
    if (value == null) return this;
    this._tag(fieldNumber, WIRE_FIXED64);
    const b = Buffer.allocUnsafe(8);
    b.writeBigUInt64LE(BigInt.asUintN(64, BigInt(value)), 0);
    return this._push(b);
  }

  bytes(fieldNumber, value, { omitEmpty = false } = {}) {
    if (value == null) return this;
    const buf = Buffer.isBuffer(value) ? value : Buffer.from(value);
    if (omitEmpty && buf.length === 0) return this;
    this._tag(fieldNumber, WIRE_BYTES);
    this._push(encodeVarint(buf.length));
    return this._push(buf);
  }

  string(fieldNumber, value, { omitEmpty = false } = {}) {
    if (value == null) return this;
    const str = String(value);
    if (omitEmpty && str.length === 0) return this;
    return this.bytes(fieldNumber, Buffer.from(str, "utf8"));
  }

  message(fieldNumber, fnOrWriter, { omitEmpty = false } = {}) {
    if (fnOrWriter == null) return this;
    let buf;
    if (typeof fnOrWriter === "function") {
      const sub = new PbWriter();
      fnOrWriter(sub);
      buf = sub.toBuffer();
    } else if (fnOrWriter instanceof PbWriter) {
      buf = fnOrWriter.toBuffer();
    } else {
      buf = Buffer.isBuffer(fnOrWriter) ? fnOrWriter : Buffer.from(fnOrWriter);
    }
    if (omitEmpty && buf.length === 0) return this;
    return this.bytes(fieldNumber, buf);
  }

  toBuffer() {
    if (this._chunks.length === 0) return Buffer.alloc(0);
    if (this._chunks.length === 1) return Buffer.from(this._chunks[0]);
    return Buffer.concat(this._chunks, this._length);
  }
}

/**
 * Decode a protobuf buffer into a Map<fieldNumber, Array<{ wireType, value }>>.
 * - For WIRE_VARINT, value is a BigInt (unsigned 64-bit).
 * - For WIRE_BYTES, value is a Buffer.
 * - For WIRE_FIXED32, value is a uint32 number.
 * - For WIRE_FIXED64, value is a uint64 BigInt.
 */
function decodePbRaw(buf) {
  const data = Buffer.isBuffer(buf) ? buf : Buffer.from(buf || []);
  const fields = new Map();
  let off = 0;

  function readVarint() {
    let result = 0n;
    let shift = 0n;
    while (off < data.length) {
      const byte = data[off++];
      result |= BigInt(byte & 0x7f) << shift;
      if ((byte & 0x80) === 0) return result;
      shift += 7n;
      if (shift > 70n) throw new Error("Protobuf varint overflow");
    }
    throw new RangeError("Truncated protobuf varint");
  }

  while (off < data.length) {
    const tag = readVarint();
    const fieldNumber = Number(tag >> 3n);
    const wireType = Number(tag & 0x7n);
    if (fieldNumber <= 0) throw new Error(`Invalid protobuf field number: ${fieldNumber}`);

    let value;
    if (wireType === WIRE_VARINT) {
      value = readVarint();
    } else if (wireType === WIRE_FIXED64) {
      if (off + 8 > data.length) throw new RangeError("Truncated protobuf fixed64");
      value = data.readBigUInt64LE(off);
      off += 8;
    } else if (wireType === WIRE_BYTES) {
      const len = Number(readVarint());
      if (len < 0 || off + len > data.length) {
        throw new RangeError(`Truncated protobuf bytes: need ${len}, have ${data.length - off}`);
      }
      value = Buffer.from(data.subarray(off, off + len));
      off += len;
    } else if (wireType === WIRE_FIXED32) {
      if (off + 4 > data.length) throw new RangeError("Truncated protobuf fixed32");
      value = data.readUInt32LE(off);
      off += 4;
    } else {
      throw new Error(`Unsupported protobuf wire type: ${wireType}`);
    }

    let list = fields.get(fieldNumber);
    if (!list) {
      list = [];
      fields.set(fieldNumber, list);
    }
    list.push({ wireType, value });
  }

  return new PbMessage(fields);
}

class PbMessage {
  constructor(fields) {
    this._fields = fields;
  }

  has(fieldNumber) {
    return this._fields.has(fieldNumber);
  }

  all(fieldNumber) {
    return this._fields.get(fieldNumber) || [];
  }

  last(fieldNumber) {
    const list = this._fields.get(fieldNumber);
    return list && list.length ? list[list.length - 1] : null;
  }

  varint(fieldNumber, fallback = 0n) {
    const entry = this.last(fieldNumber);
    return entry && entry.wireType === WIRE_VARINT ? entry.value : BigInt(fallback);
  }

  uint32(fieldNumber, fallback = 0) {
    const entry = this.last(fieldNumber);
    return entry && entry.wireType === WIRE_VARINT ? Number(BigInt.asUintN(32, entry.value)) : fallback;
  }

  int32(fieldNumber, fallback = 0) {
    const entry = this.last(fieldNumber);
    return entry && entry.wireType === WIRE_VARINT ? Number(BigInt.asIntN(32, entry.value)) : fallback;
  }

  int64(fieldNumber, fallback = 0n) {
    const entry = this.last(fieldNumber);
    return entry && entry.wireType === WIRE_VARINT ? BigInt.asIntN(64, entry.value) : BigInt(fallback);
  }

  sint(fieldNumber, fallback = 0n) {
    const entry = this.last(fieldNumber);
    return entry && entry.wireType === WIRE_VARINT ? decodeZigZag(entry.value) : BigInt(fallback);
  }

  bool(fieldNumber, fallback = false) {
    const entry = this.last(fieldNumber);
    return entry && entry.wireType === WIRE_VARINT ? entry.value !== 0n : fallback;
  }

  bytes(fieldNumber, fallback = Buffer.alloc(0)) {
    const entry = this.last(fieldNumber);
    return entry && entry.wireType === WIRE_BYTES ? entry.value : fallback;
  }

  string(fieldNumber, fallback = "") {
    const entry = this.last(fieldNumber);
    return entry && entry.wireType === WIRE_BYTES ? entry.value.toString("utf8") : fallback;
  }

  message(fieldNumber) {
    const entry = this.last(fieldNumber);
    if (!entry || entry.wireType !== WIRE_BYTES) return null;
    return decodePbRaw(entry.value);
  }

  messages(fieldNumber) {
    return this.all(fieldNumber)
      .filter((e) => e.wireType === WIRE_BYTES)
      .map((e) => decodePbRaw(e.value));
  }

  strings(fieldNumber) {
    return this.all(fieldNumber)
      .filter((e) => e.wireType === WIRE_BYTES)
      .map((e) => e.value.toString("utf8"));
  }

  bytesList(fieldNumber) {
    return this.all(fieldNumber)
      .filter((e) => e.wireType === WIRE_BYTES)
      .map((e) => e.value);
  }
}

function encodePb(fn) {
  const w = new PbWriter();
  fn(w);
  return w.toBuffer();
}

module.exports = {
  WIRE_VARINT,
  WIRE_FIXED64,
  WIRE_BYTES,
  WIRE_FIXED32,
  encodeVarint,
  encodeZigZag,
  decodeZigZag,
  PbWriter,
  PbMessage,
  encodePb,
  decodePb: decodePbRaw,
};
