"use strict";

const fs = require("node:fs");
const path = require("node:path");

const DEFAULT_MAX_MSG_STORE_ENTRIES = 5000;
const DEFAULT_FLUSH_DEBOUNCE_MS = 1000;
const STORE_SCHEMA_VERSION = 1;
const MS_TIMESTAMP_THRESHOLD = 1e12;

function toTimestampMs(ts) {
  const n = Number(ts);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return n >= MS_TIMESTAMP_THRESHOLD ? n : n * 1000;
}

function normalizeMeta(msgId, meta) {
  const id = String(msgId || "");
  if (!id || !meta || typeof meta !== "object") return null;
  const rawTs = Number(meta.timestamp);
  return {
    msgId: id,
    chatType: Number(meta.chatType) || 0,
    groupUin: Number(meta.groupUin) || 0,
    peerUin: Number(meta.peerUin) || 0,
    peerUid: meta.peerUid !== undefined && meta.peerUid !== null ? String(meta.peerUid) : "",
    msgSeq: Number(meta.msgSeq) || 0,
    clientSeq: Number(meta.clientSeq) || 0,
    random: Number(meta.random) || 0,
    timestamp: Number.isFinite(rawTs) && rawTs > 0 ? rawTs : Math.floor(Date.now() / 1000),
  };
}

function buildSeqKey(meta) {
  if (!meta) return "";
  const peerKey = meta.chatType === 2 ? String(meta.groupUin || "") : String(meta.peerUid || "");
  if (!peerKey || !meta.msgSeq) return "";
  return `${meta.chatType}:${peerKey}:${meta.msgSeq}`;
}

/**
 * Lightweight persistent msgId <-> seq and message metadata store for protocol mode.
 */
class MsgMetaStore {
  /**
   * @param {object} [options]
   * @param {string} [options.filePath=""]
   * @param {number} [options.maxEntries=DEFAULT_MAX_MSG_STORE_ENTRIES]
   * @param {number} [options.retainMs=0]
   * @param {number} [options.flushDebounceMs=DEFAULT_FLUSH_DEBOUNCE_MS]
   * @param {{ warn?: Function }} [options.logger=console]
   */
  constructor({
    filePath = "",
    maxEntries = DEFAULT_MAX_MSG_STORE_ENTRIES,
    retainMs = 0,
    flushDebounceMs = DEFAULT_FLUSH_DEBOUNCE_MS,
    logger = console,
  } = {}) {
    const parsedMax = Number(maxEntries);
    const parsedRetain = Number(retainMs);
    const parsedDebounce = Number(flushDebounceMs);

    this.filePath = typeof filePath === "string" ? filePath : "";
    this.maxEntries = Number.isFinite(parsedMax) && parsedMax > 0
      ? Math.floor(parsedMax)
      : DEFAULT_MAX_MSG_STORE_ENTRIES;
    this.retainMs = Number.isFinite(parsedRetain) && parsedRetain > 0 ? parsedRetain : 0;
    this.flushDebounceMs = Number.isFinite(parsedDebounce) && parsedDebounce >= 0
      ? parsedDebounce
      : DEFAULT_FLUSH_DEBOUNCE_MS;
    this.logger = logger || console;

    this._entries = new Map();
    this._seqToMsgId = new Map();
    this._dirty = false;
    this._flushTimer = null;
  }

  /**
   * Load persisted metadata entries from disk (JSON v1 schema).
   * Starts empty silently when the file does not exist, and logs a warning
   * without throwing when the file is unreadable or corrupted.
   *
   * @param {string} filePath
   * @param {object} [opts]
   * @returns {MsgMetaStore}
   */
  static load(filePath, opts = {}) {
    const store = new MsgMetaStore({ ...opts, filePath: filePath || "" });
    if (!store.filePath) return store;

    let raw;
    try {
      raw = fs.readFileSync(store.filePath, "utf8");
    } catch (err) {
      if (err && err.code === "ENOENT") {
        return store;
      }
      store.logger?.warn?.(`[protocol] Failed to read msg store ${store.filePath}: ${err.message}`);
      return store;
    }

    try {
      const parsed = JSON.parse(raw);
      if (
        !parsed ||
        typeof parsed !== "object" ||
        parsed.version !== STORE_SCHEMA_VERSION ||
        !Array.isArray(parsed.entries)
      ) {
        throw new Error("Invalid msg store schema");
      }

      for (const item of parsed.entries) {
        if (!item || typeof item !== "object") continue;
        const normalized = normalizeMeta(item.msgId, item);
        if (normalized) {
          store._put(normalized);
        }
      }

      if (store.retainMs > 0) {
        store._pruneEntries(Date.now());
      }
    } catch (err) {
      store._entries.clear();
      store._seqToMsgId.clear();
      store.logger?.warn?.(`[protocol] Failed to load msg store ${store.filePath}: ${err.message}`);
    }

    return store;
  }

  /**
   * Number of stored message metadata entries.
   * @returns {number}
   */
  get size() {
    return this._entries.size;
  }

  _put(normalized) {
    const id = normalized.msgId;
    const prev = this._entries.get(id);
    if (prev) {
      const prevSeqKey = buildSeqKey(prev);
      const nextSeqKey = buildSeqKey(normalized);
      if (prevSeqKey && prevSeqKey !== nextSeqKey && this._seqToMsgId.get(prevSeqKey) === id) {
        this._seqToMsgId.delete(prevSeqKey);
      }
      this._entries.delete(id);
    }

    this._entries.set(id, normalized);
    const seqKey = buildSeqKey(normalized);
    if (seqKey) {
      this._seqToMsgId.set(seqKey, id);
    }

    while (this._entries.size > this.maxEntries) {
      const oldestId = this._entries.keys().next().value;
      this._removeById(oldestId);
    }
  }

  _removeById(id) {
    const existing = this._entries.get(id);
    if (!existing) return false;
    this._entries.delete(id);
    const seqKey = buildSeqKey(existing);
    if (seqKey && this._seqToMsgId.get(seqKey) === id) {
      this._seqToMsgId.delete(seqKey);
    }
    return true;
  }

  _isExpired(meta, nowMs = Date.now()) {
    if (this.retainMs <= 0) return false;
    const tsMs = toTimestampMs(meta.timestamp);
    return tsMs < nowMs - this.retainMs;
  }

  _pruneEntries(nowMs) {
    if (this.retainMs <= 0) return 0;
    const cutoffMs = nowMs - this.retainMs;
    let pruned = 0;
    for (const [id, meta] of this._entries) {
      if (toTimestampMs(meta.timestamp) < cutoffMs) {
        this._removeById(id);
        pruned += 1;
      }
    }
    return pruned;
  }

  _scheduleFlush() {
    if (!this.filePath) return;
    if (this._flushTimer) {
      clearTimeout(this._flushTimer);
      this._flushTimer = null;
    }
    this._flushTimer = setTimeout(() => {
      this._flushTimer = null;
      try {
        this.flush();
      } catch (err) {
        this.logger?.warn?.(`[protocol] Failed to persist msg store ${this.filePath}: ${err.message}`);
      }
    }, this.flushDebounceMs);
    this._flushTimer.unref?.();
  }

  /**
   * Record or update message metadata and its reverse seq index.
   *
   * @param {string} msgId
   * @param {object} meta
   * @returns {object|undefined}
   */
  record(msgId, meta) {
    const normalized = normalizeMeta(msgId, meta);
    if (!normalized) return undefined;
    this._put(normalized);
    this._dirty = true;
    this._scheduleFlush();
    return normalized;
  }

  /**
   * Retrieve metadata for a message ID, pruning it if expired by retainMs.
   *
   * @param {string} msgId
   * @returns {object|undefined}
   */
  get(msgId) {
    const id = String(msgId || "");
    if (!id) return undefined;
    const meta = this._entries.get(id);
    if (!meta) return undefined;
    if (this._isExpired(meta)) {
      this._removeById(id);
      this._dirty = true;
      this._scheduleFlush();
      return undefined;
    }
    return meta;
  }

  /**
   * Resolve a message ID from (chatType, peerKey, seq) via the reverse index.
   *
   * @param {number|string} chatType
   * @param {number|string} peerKey
   * @param {number|string} seq
   * @returns {string|null}
   */
  resolveMsgIdBySeq(chatType, peerKey, seq) {
    const pKey = peerKey !== undefined && peerKey !== null ? String(peerKey) : "";
    const sNum = Number(seq) || 0;
    if (!pKey || !sNum) return null;
    const key = `${Number(chatType) || 0}:${pKey}:${sNum}`;
    const msgId = this._seqToMsgId.get(key);
    if (!msgId) return null;
    if (!this.get(msgId)) return null;
    return msgId;
  }

  /**
   * Remove entries older than `nowMs - retainMs` when `retainMs > 0`.
   *
   * @param {number} [nowMs=Date.now()]
   * @returns {number} Number of pruned entries
   */
  prune(nowMs = Date.now()) {
    const pruned = this._pruneEntries(nowMs);
    if (pruned > 0) {
      this._dirty = true;
      this._scheduleFlush();
    }
    return pruned;
  }

  /**
   * Cancel any pending debounce timer and atomically write dirty state to disk.
   */
  flush() {
    if (this._flushTimer) {
      clearTimeout(this._flushTimer);
      this._flushTimer = null;
    }
    if (!this.filePath || !this._dirty) return;

    const dir = path.dirname(this.filePath);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });

    const payload = JSON.stringify({
      version: STORE_SCHEMA_VERSION,
      entries: Array.from(this._entries.values()),
    }) + "\n";

    const tmpPath = `${this.filePath}.tmp.${process.pid}.${Date.now()}`;
    try {
      fs.writeFileSync(tmpPath, payload, { mode: 0o600 });
      fs.renameSync(tmpPath, this.filePath);
      this._dirty = false;
    } catch (err) {
      try {
        if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
      } catch {}
      throw err;
    }
  }

  /**
   * Flush pending writes immediately and cancel any active debounce timer.
   */
  close() {
    if (this._flushTimer) {
      clearTimeout(this._flushTimer);
      this._flushTimer = null;
    }
    this.flush();
  }
}

module.exports = {
  MsgMetaStore,
  DEFAULT_MAX_MSG_STORE_ENTRIES,
  DEFAULT_FLUSH_DEBOUNCE_MS,
};
