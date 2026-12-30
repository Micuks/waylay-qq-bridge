"use strict";

const net = require("node:net");
const { EventEmitter } = require("node:events");
const { decodeSsoPacket } = require("./sso");

const DEFAULT_MSF_HOST = "msfwifi.3g.qq.com";
const DEFAULT_MSF_PORT = 8080;
const MAX_FRAME_LEN = 32 * 1024 * 1024;
const PUSH_DEDUP_LIMIT = 2048;

/**
 * Framed TCP transport for QQ MSF servers.
 *
 * Handles:
 *   - 4-byte big-endian inclusive length framing across TCP chunks without
 *     repeatedly concatenating the whole receive buffer
 *   - Request/response correlation by SSO sequence number with timeouts
 *   - Server push dispatch with duplicate sequence filtering scoped to one
 *     connection generation
 *   - Clean teardown and disconnect notifications
 */
class MsfTransport extends EventEmitter {
  constructor({
    host = DEFAULT_MSF_HOST,
    port = DEFAULT_MSF_PORT,
    connectTimeoutMs = 10000,
    getD2Key = () => Buffer.alloc(16, 0),
    createSocket = null,
  } = {}) {
    super();
    this.host = host;
    this.port = port;
    this.connectTimeoutMs = connectTimeoutMs;
    this._getD2Key = getD2Key;
    this._createSocket = createSocket;

    this.socket = null;
    this.connected = false;
    this._rxChunks = [];
    this._rxStart = 0;
    this._rxHead = 0;
    this._rxLength = 0;
    this._pending = new Map(); // seq -> { resolve, reject, timer }
    this._pushSeen = new Set();
    this._pushQueue = [];
  }

  async connect() {
    if (this.connected && this.socket && !this.socket.destroyed) return;
    this.disconnect(new Error("Reconnecting"));

    await new Promise((resolve, reject) => {
      let settled = false;
      const sock = this._createSocket
        ? this._createSocket({ host: this.host, port: this.port })
        : net.createConnection({ host: this.host, port: this.port });

      const timeout = setTimeout(() => {
        if (settled) return;
        settled = true;
        sock.destroy();
        reject(new Error(`TCP connect timeout to ${this.host}:${this.port}`));
      }, this.connectTimeoutMs);
      timeout.unref?.();

      const cleanupStartup = () => {
        clearTimeout(timeout);
        sock.removeListener("connect", onConnect);
        sock.removeListener("error", onConnectErr);
      };

      const onConnect = () => {
        if (settled) return;
        settled = true;
        cleanupStartup();
        sock.setKeepAlive?.(true, 30000);
        sock.setNoDelay?.(true);
        this.socket = sock;
        this.connected = true;
        this._resetRx();
        // Push sequence generators are server-side per connection; do not let
        // a previous connection's dedup history drop fresh pushes after
        // reconnecting.
        this._pushSeen.clear();
        this._pushQueue.length = 0;
        this._attachSocket(sock);
        this.emit("connect");
        resolve();
      };

      const onConnectErr = (err) => {
        if (settled) return;
        settled = true;
        cleanupStartup();
        sock.destroy();
        reject(err);
      };

      sock.once("connect", onConnect);
      sock.once("error", onConnectErr);
    });
  }

  _attachSocket(sock) {
    sock.on("data", (chunk) => {
      if (this.socket !== sock) return;
      this._onData(chunk);
    });
    sock.on("error", (err) => {
      if (this.socket !== sock) return;
      this._handleDisconnect(err);
    });
    sock.on("close", () => {
      if (this.socket !== sock) return;
      this._handleDisconnect(new Error("TCP socket closed"));
    });
  }

  _resetRx() {
    this._rxChunks = [];
    this._rxStart = 0;
    this._rxHead = 0;
    this._rxLength = 0;
  }

  _compactRx() {
    if (this._rxStart === this._rxChunks.length) {
      this._rxChunks = [];
      this._rxStart = 0;
      this._rxHead = 0;
    } else if (this._rxStart >= 64 && this._rxStart * 2 >= this._rxChunks.length) {
      this._rxChunks = this._rxChunks.slice(this._rxStart);
      this._rxStart = 0;
    }
  }

  _advanceRx(bytes) {
    let remaining = bytes;
    while (remaining > 0) {
      const chunk = this._rxChunks[this._rxStart];
      const available = chunk.length - this._rxHead;
      if (remaining < available) {
        this._rxHead += remaining;
        break;
      }
      remaining -= available;
      this._rxChunks[this._rxStart] = null;
      this._rxStart += 1;
      this._rxHead = 0;
    }
    this._rxLength -= bytes;
    this._compactRx();
  }

  _peekFrameLength() {
    if (this._rxLength < 4) return null;
    const first = this._rxChunks[this._rxStart];
    if (first.length - this._rxHead >= 4) {
      return first.readUInt32BE(this._rxHead);
    }
    let value = 0;
    let needed = 4;
    for (let index = this._rxStart; index < this._rxChunks.length && needed > 0; index++) {
      const chunk = this._rxChunks[index];
      const start = index === this._rxStart ? this._rxHead : 0;
      const take = Math.min(needed, chunk.length - start);
      for (let i = 0; i < take; i++) {
        value = ((value << 8) | chunk[start + i]) >>> 0;
      }
      needed -= take;
    }
    return needed === 0 ? value : null;
  }

  _takeFrame(frameLen) {
    const first = this._rxChunks[this._rxStart];
    if (first.length - this._rxHead >= frameLen) {
      const body = first.subarray(this._rxHead + 4, this._rxHead + frameLen);
      this._advanceRx(frameLen);
      return body;
    }
    const frame = Buffer.allocUnsafe(frameLen);
    let written = 0;
    let remaining = frameLen;
    while (remaining > 0) {
      const chunk = this._rxChunks[this._rxStart];
      const start = this._rxHead;
      const take = Math.min(remaining, chunk.length - start);
      chunk.copy(frame, written, start, start + take);
      written += take;
      remaining -= take;
      if (start + take === chunk.length) {
        this._rxChunks[this._rxStart] = null;
        this._rxStart += 1;
        this._rxHead = 0;
      } else {
        this._rxHead = start + take;
      }
    }
    this._rxLength -= frameLen;
    this._compactRx();
    return frame.subarray(4);
  }

  _onData(chunk) {
    if (!chunk || chunk.length === 0) return;
    this._rxChunks.push(chunk);
    this._rxLength += chunk.length;

    while (this._rxLength >= 4) {
      const frameLen = this._peekFrameLength();
      if (frameLen < 4 || frameLen > MAX_FRAME_LEN) {
        this._handleDisconnect(new Error(`Invalid SSO frame length: ${frameLen}`));
        return;
      }
      if (this._rxLength < frameLen) return;

      const body = this._takeFrame(frameLen);
      let sso;
      try {
        sso = decodeSsoPacket(body, this._getD2Key());
      } catch (err) {
        this.emit("decodeError", err);
        continue;
      }

      const pending = this._pending.get(sso.sequence);
      if (pending) {
        this._pending.delete(sso.sequence);
        clearTimeout(pending.timer);
        pending.resolve(sso);
        continue;
      }

      if (this._isDuplicatePush(sso.sequence)) continue;
      this.emit("push", sso);
    }
  }

  _isDuplicatePush(seq) {
    if (this._pushSeen.has(seq)) return true;
    this._pushSeen.add(seq);
    this._pushQueue.push(seq);
    if (this._pushQueue.length > PUSH_DEDUP_LIMIT) {
      this._pushSeen.delete(this._pushQueue.shift());
    }
    return false;
  }

  sendAndWait(sequence, packetBuf, timeoutMs = 10000) {
    if (!this.connected || !this.socket || this.socket.destroyed) {
      return Promise.reject(new Error("MSF transport is not connected"));
    }
    if (this._pending.has(sequence)) {
      return Promise.reject(new Error(`Duplicate SSO sequence: ${sequence}`));
    }

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this._pending.delete(sequence);
        reject(new Error(`SSO request timeout (seq=${sequence}, ${timeoutMs}ms)`));
      }, timeoutMs);

      this._pending.set(sequence, { resolve, reject, timer });

      this.socket.write(packetBuf, (err) => {
        if (!err) return;
        const entry = this._pending.get(sequence);
        if (entry) {
          this._pending.delete(sequence);
          clearTimeout(entry.timer);
          entry.reject(err);
        }
      });
    });
  }

  disconnect(reason = new Error("Disconnected")) {
    const sock = this.socket;
    if (!sock) return;
    this._handleDisconnect(reason);
  }

  _handleDisconnect(reason) {
    const sock = this.socket;
    const wasConnected = this.connected;
    this.socket = null;
    this.connected = false;
    this._resetRx();

    if (sock && !sock.destroyed) {
      sock.destroy();
    }

    for (const [seq, entry] of this._pending) {
      this._pending.delete(seq);
      clearTimeout(entry.timer);
      entry.reject(reason);
    }

    if (wasConnected) {
      this.emit("disconnect", reason);
    }
  }
}

module.exports = {
  DEFAULT_MSF_HOST,
  DEFAULT_MSF_PORT,
  MsfTransport,
};
