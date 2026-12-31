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

const UINT64_MAX = (1n << 64n) - 1n;
const LARGE_PAYLOAD_THRESHOLD = 4096;

function normalizeVarint(val) {
  if (typeof val === "number" && Number.isSafeInteger(val) && val >= 0) return val;
  let n;
  if (typeof val === "bigint") {
    n = val;
  } else {
    n = BigInt(val);
  }
  if (n < 0n) {
    // Two's complement 64-bit encoding for negative protobuf varints.
    n = BigInt.asUintN(64, n);
  }
  if (n > UINT64_MAX) {
    throw new RangeError("Protobuf varint value exceeds uint64 range");
  }
  return n;
}

function encodeVarint(val) {
  const normalized = normalizeVarint(val);
  const out = Buffer.allocUnsafe(10);
  let offset = 0;
  if (typeof normalized === "number") {
    let n = normalized;
    do {
      let byte = n % 128;
      n = Math.floor(n / 128);
      if (n !== 0) byte |= 0x80;
      out[offset++] = byte;
    } while (n !== 0);
    return out.subarray(0, offset);
  }
  let n = normalized;
  do {
    let byte = Number(n & 0x7fn);
    n >>= 7n;
    if (n !== 0n) byte |= 0x80;
    out[offset++] = byte;
  } while (n !== 0n);
  return out.subarray(0, offset);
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
    this._scratch = Buffer.allocUnsafe(128);
    this._scratchLength = 0;
    this._length = 0;
  }

  _ensureScratch(extra) {
    const required = this._scratchLength + extra;
    if (required <= this._scratch.length) return;
    let capacity = this._scratch.length || 128;
    while (capacity < required) capacity *= 2;
    const next = Buffer.allocUnsafe(capacity);
    this._scratch.copy(next, 0, 0, this._scratchLength);
    this._scratch = next;
  }

  _flushScratch() {
    if (this._scratchLength === 0) return;
    this._chunks.push(this._scratch.subarray(0, this._scratchLength));
    this._scratch = Buffer.allocUnsafe(128);
    this._scratchLength = 0;
  }

  _writeVarintNormalized(n) {
    if (typeof n === "number") {
      let value = n;
      do {
        this._ensureScratch(1);
        let byte = value % 128;
        value = Math.floor(value / 128);
        if (value !== 0) byte |= 0x80;
        this._scratch[this._scratchLength++] = byte;
        this._length += 1;
      } while (value !== 0);
      return;
    }
    let value = n;
    do {
      this._ensureScratch(1);
      let byte = Number(value & 0x7fn);
      value >>= 7n;
      if (value !== 0n) byte |= 0x80;
      this._scratch[this._scratchLength++] = byte;
      this._length += 1;
    } while (value !== 0n);
  }

  _appendPayload(buf) {
    if (buf.length === 0) return;
    if (buf.length >= LARGE_PAYLOAD_THRESHOLD) {
      this._flushScratch();
      this._chunks.push(buf);
      this._length += buf.length;
      return;
    }
    this._ensureScratch(buf.length);
    buf.copy(this._scratch, this._scratchLength, 0, buf.length);
    this._scratchLength += buf.length;
    this._length += buf.length;
  }

  _tag(fieldNumber, wireType) {
    const tag = Number(fieldNumber) * 8 + wireType;
    if (Number.isSafeInteger(tag) && tag >= 0) {
      this._writeVarintNormalized(tag);
    } else {
      this._writeVarintNormalized(normalizeVarint((BigInt(fieldNumber) << 3n) | BigInt(wireType)));
    }
  }

  varint(fieldNumber, value, { omitZero = false } = {}) {
    if (value == null) return this;
    const n = normalizeVarint(value);
    if (omitZero && (typeof n === "number" ? n === 0 : n === 0n)) return this;
    this._tag(fieldNumber, WIRE_VARINT);
    this._writeVarintNormalized(n);
    return this;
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
    const normalized = normalizeVarint(encodeZigZag(n));
    this._tag(fieldNumber, WIRE_VARINT);
    this._writeVarintNormalized(normalized);
    return this;
  }

  fixed32(fieldNumber, value) {
    if (value == null) return this;
    this._tag(fieldNumber, WIRE_FIXED32);
    this._ensureScratch(4);
    this._scratch.writeUInt32LE(Number(value) >>> 0, this._scratchLength);
    this._scratchLength += 4;
    this._length += 4;
    return this;
  }

  fixed64(fieldNumber, value) {
    if (value == null) return this;
    this._tag(fieldNumber, WIRE_FIXED64);
    this._ensureScratch(8);
    this._scratch.writeBigUInt64LE(BigInt.asUintN(64, BigInt(value)), this._scratchLength);
    this._scratchLength += 8;
    this._length += 8;
    return this;
  }

  bytes(fieldNumber, value, { omitEmpty = false } = {}) {
    if (value == null) return this;
    const buf = Buffer.isBuffer(value) ? value : Buffer.from(value);
    if (omitEmpty && buf.length === 0) return this;
    this._tag(fieldNumber, WIRE_BYTES);
    this._writeVarintNormalized(normalizeVarint(buf.length));
    this._appendPayload(buf);
    return this;
  }

  string(fieldNumber, value, { omitEmpty = false } = {}) {
    if (value == null) return this;
    const str = String(value);
    if (omitEmpty && str.length === 0) return this;
    return this.bytes(fieldNumber, Buffer.from(str, "utf8"));
  }

  message(fieldNumber, fnOrWriter, { omitEmpty = false } = {}) {
    if (fnOrWriter == null) return this;
    if (typeof fnOrWriter === "function" || fnOrWriter instanceof PbWriter) {
      let sub;
      if (typeof fnOrWriter === "function") {
        sub = new PbWriter();
        fnOrWriter(sub);
      } else {
        sub = fnOrWriter;
      }
      if (omitEmpty && sub._length === 0) return this;
      if (sub === this) {
        // Snapshot before appending: the tag/length writes below would
        // otherwise mutate the same writer while it is being copied.
        const snapshot = this.toBuffer();
        return this.bytes(fieldNumber, snapshot);
      }
      const subLength = sub._length;
      this._tag(fieldNumber, WIRE_BYTES);
      this._writeVarintNormalized(normalizeVarint(subLength));
      if (subLength > 0) {
        this._flushScratch();
        for (const chunk of sub._chunks) {
          // Nested messages snapshot borrowed large payloads at this boundary,
          // matching the previous sub.toBuffer() semantics.
          this._chunks.push(chunk.length >= LARGE_PAYLOAD_THRESHOLD ? Buffer.from(chunk) : chunk);
        }
        if (sub._scratchLength > 0) {
          const tail = sub._scratch.subarray(0, sub._scratchLength);
          this._chunks.push(tail.length >= LARGE_PAYLOAD_THRESHOLD ? Buffer.from(tail) : tail);
        }
        this._length += subLength;
      }
      return this;
    }
    const buf = Buffer.isBuffer(fnOrWriter) ? fnOrWriter : Buffer.from(fnOrWriter);
    if (omitEmpty && buf.length === 0) return this;
    return this.bytes(fieldNumber, buf);
  }

  toBuffer() {
    if (this._chunks.length === 0) {
      if (this._scratchLength === 0) return Buffer.alloc(0);
      return Buffer.from(this._scratch.subarray(0, this._scratchLength));
    }
    if (this._scratchLength > 0) {
      return Buffer.concat([...this._chunks, this._scratch.subarray(0, this._scratchLength)], this._length);
    }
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
