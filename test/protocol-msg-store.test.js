"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const {
  MsgMetaStore,
  DEFAULT_MAX_MSG_STORE_ENTRIES,
  DEFAULT_FLUSH_DEBOUNCE_MS,
} = require("../src/protocol/msg-store");

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "waylay-msg-store-"));
  const cleanup = () => {
    fs.rmSync(dir, { recursive: true, force: true });
  };
  try {
    const res = fn(dir);
    if (res && typeof res.then === "function") {
      return res.finally(cleanup);
    }
    cleanup();
    return res;
  } catch (err) {
    cleanup();
    throw err;
  }
}

describe("MsgMetaStore", () => {
  it("exports expected default constants", () => {
    assert.equal(DEFAULT_MAX_MSG_STORE_ENTRIES, 5000);
    assert.equal(DEFAULT_FLUSH_DEBOUNCE_MS, 1000);
  });

  it("records group & friend messages, flushes with 0600 permissions, and reloads from disk", () => {
    withTempDir((dir) => {
      const filePath = path.join(dir, "nested", "msg-store.json");
      const nowSec = Math.floor(Date.now() / 1000);
      const store = new MsgMetaStore({ filePath, flushDebounceMs: 60_000 });

      store.record("2_10001_55", {
        chatType: 2,
        groupUin: 10001,
        msgSeq: 55,
        clientSeq: 7,
        random: 123456,
        timestamp: nowSec,
      });

      store.record("1_u_friend_abc_9", {
        chatType: 1,
        peerUin: 20002,
        peerUid: "u_friend_abc",
        msgSeq: 9,
        clientSeq: 11,
        random: 654321,
        timestamp: nowSec,
      });

      assert.equal(store.size, 2);
      assert.deepEqual(store.get("2_10001_55"), {
        msgId: "2_10001_55",
        chatType: 2,
        groupUin: 10001,
        peerUin: 0,
        peerUid: "",
        msgSeq: 55,
        clientSeq: 7,
        random: 123456,
        timestamp: nowSec,
      });
      assert.deepEqual(store.get("1_u_friend_abc_9"), {
        msgId: "1_u_friend_abc_9",
        chatType: 1,
        groupUin: 0,
        peerUin: 20002,
        peerUid: "u_friend_abc",
        msgSeq: 9,
        clientSeq: 11,
        random: 654321,
        timestamp: nowSec,
      });

      assert.equal(store.resolveMsgIdBySeq(2, 10001, 55), "2_10001_55");
      assert.equal(store.resolveMsgIdBySeq(2, "10001", "55"), "2_10001_55");
      assert.equal(store.resolveMsgIdBySeq(1, "u_friend_abc", 9), "1_u_friend_abc_9");
      assert.equal(store.resolveMsgIdBySeq(2, 10001, 999), null);

      store.flush();

      assert.equal(fs.existsSync(filePath), true);
      const stat = fs.statSync(filePath);
      assert.equal(stat.mode & 0o777, 0o600);

      const diskJson = JSON.parse(fs.readFileSync(filePath, "utf8"));
      assert.equal(diskJson.version, 1);
      assert.equal(diskJson.entries.length, 2);

      // No leftover temp files
      const siblings = fs.readdirSync(path.dirname(filePath));
      assert.deepEqual(siblings, ["msg-store.json"]);

      const reloaded = MsgMetaStore.load(filePath);
      assert.equal(reloaded.size, 2);
      assert.deepEqual(reloaded.get("2_10001_55"), store.get("2_10001_55"));
      assert.deepEqual(reloaded.get("1_u_friend_abc_9"), store.get("1_u_friend_abc_9"));
      assert.equal(reloaded.resolveMsgIdBySeq(2, 10001, 55), "2_10001_55");
      assert.equal(reloaded.resolveMsgIdBySeq(1, "u_friend_abc", 9), "1_u_friend_abc_9");
      reloaded.close();
      store.close();
    });
  });

  it("evicts oldest entries on maxEntries overflow and protects reverse seq index ownership", () => {
    const store = new MsgMetaStore({ maxEntries: 3 });

    store.record("m1", { chatType: 2, groupUin: 100, msgSeq: 1, timestamp: 1700000001 });
    store.record("m2", { chatType: 2, groupUin: 100, msgSeq: 2, timestamp: 1700000002 });
    store.record("m3", { chatType: 2, groupUin: 100, msgSeq: 3, timestamp: 1700000003 });
    assert.equal(store.size, 3);

    // Re-record m1 to refresh its recency; m2 is now the oldest
    store.record("m1", { chatType: 2, groupUin: 100, msgSeq: 1, random: 42, timestamp: 1700000004 });
    assert.equal(store.size, 3);

    // Adding m4 should evict m2 (not m1)
    store.record("m4", { chatType: 2, groupUin: 100, msgSeq: 4, timestamp: 1700000005 });
    assert.equal(store.size, 3);
    assert.equal(store.get("m2"), undefined);
    assert.equal(store.resolveMsgIdBySeq(2, 100, 2), null);
    assert.equal(store.get("m1")?.random, 42);
    assert.equal(store.resolveMsgIdBySeq(2, 100, 1), "m1");
    assert.equal(store.resolveMsgIdBySeq(2, 100, 4), "m4");

    // Reverse index collision protection: newer m5 takes over seq=3 from oldest m3
    // Current order (oldest -> newest): m3, m1, m4
    store.record("m5", { chatType: 2, groupUin: 100, msgSeq: 3, timestamp: 1700000006 });
    assert.equal(store.size, 3);
    assert.equal(store.get("m3"), undefined);
    // m5 owns seq=3 and must NOT have been deleted when m3 was evicted
    assert.equal(store.resolveMsgIdBySeq(2, 100, 3), "m5");
    assert.equal(store.get("m5")?.msgSeq, 3);
  });

  it("debounces auto-save asynchronously and flushes immediately on close()", async () => {
    await withTempDir(async (dir) => {
      const autoPath = path.join(dir, "auto.json");
      const store = new MsgMetaStore({ filePath: autoPath, flushDebounceMs: 30 });

      store.record("g1", { chatType: 2, groupUin: 500, msgSeq: 10, timestamp: 1700000010 });
      // Should not have written synchronously before debounce fires
      assert.equal(fs.existsSync(autoPath), false);

      await new Promise((resolve) => setTimeout(resolve, 90));
      assert.equal(fs.existsSync(autoPath), true);

      const loadedAuto = MsgMetaStore.load(autoPath);
      assert.equal(loadedAuto.resolveMsgIdBySeq(2, 500, 10), "g1");
      loadedAuto.close();
      store.close();

      // close() flushes immediately even with a very long debounce delay
      const closePath = path.join(dir, "close.json");
      const store2 = new MsgMetaStore({ filePath: closePath, flushDebounceMs: 60_000 });
      store2.record("f1", { chatType: 1, peerUid: "u_close", msgSeq: 77, timestamp: 1700000020 });
      assert.equal(fs.existsSync(closePath), false);

      store2.close();
      assert.equal(fs.existsSync(closePath), true);
      const loadedClose = MsgMetaStore.load(closePath);
      assert.equal(loadedClose.resolveMsgIdBySeq(1, "u_close", 77), "f1");
      loadedClose.close();
    });
  });

  it("prunes expired entries by retainMs (unix seconds and ms timestamps)", () => {
    const nowMs = Date.now();
    const nowSec = Math.floor(nowMs / 1000);
    const store = new MsgMetaStore({ retainMs: 60_000 });

    // Expired unix-seconds entry (120s old)
    store.record("old_sec", { chatType: 2, groupUin: 900, msgSeq: 1, timestamp: nowSec - 120 });
    // Expired unix-ms entry (90s old)
    store.record("old_ms", { chatType: 1, peerUid: "u_old", msgSeq: 2, timestamp: nowMs - 90_000 });
    // Fresh unix-seconds entry (10s old)
    store.record("fresh_sec", { chatType: 2, groupUin: 900, msgSeq: 3, timestamp: nowSec - 10 });

    const pruned = store.prune(nowMs);
    assert.equal(pruned, 2);
    assert.equal(store.size, 1);
    assert.equal(store.get("old_sec"), undefined);
    assert.equal(store.resolveMsgIdBySeq(2, 900, 1), null);
    assert.equal(store.resolveMsgIdBySeq(1, "u_old", 2), null);
    assert.equal(store.resolveMsgIdBySeq(2, 900, 3), "fresh_sec");

    // Lazy expiration via get() and resolveMsgIdBySeq() using real wall clock
    const liveStore = new MsgMetaStore({ retainMs: 30_000 });
    const expiredSec = Math.floor(Date.now() / 1000) - 60;
    const freshSec = Math.floor(Date.now() / 1000);
    liveStore.record("lazy_exp", { chatType: 2, groupUin: 901, msgSeq: 5, timestamp: expiredSec });
    liveStore.record("lazy_seq", { chatType: 1, peerUid: "u_lazy", msgSeq: 6, timestamp: expiredSec });
    liveStore.record("lazy_ok", { chatType: 2, groupUin: 901, msgSeq: 7, timestamp: freshSec });

    assert.equal(liveStore.get("lazy_exp"), undefined);
    assert.equal(liveStore.resolveMsgIdBySeq(1, "u_lazy", 6), null);
    assert.equal(liveStore.size, 1);
    assert.equal(liveStore.get("lazy_ok")?.msgSeq, 7);
  });

  it("recovers gracefully on missing or corrupted JSON files without throwing", () => {
    withTempDir((dir) => {
      const warnings = [];
      const logger = { warn: (msg) => warnings.push(String(msg)) };

      // Missing file: starts empty silently without warning
      const missingPath = path.join(dir, "does-not-exist.json");
      const missingStore = MsgMetaStore.load(missingPath, { logger });
      assert.equal(missingStore.size, 0);
      assert.equal(warnings.length, 0);

      // Corrupted JSON syntax: warns and starts empty without throwing
      const corruptPath = path.join(dir, "corrupt.json");
      fs.writeFileSync(corruptPath, "{not valid json!!!", "utf8");
      const corruptStore = MsgMetaStore.load(corruptPath, { logger });
      assert.equal(corruptStore.size, 0);
      assert.equal(warnings.length, 1);

      // Invalid schema version: warns and starts empty without throwing
      const badSchemaPath = path.join(dir, "bad-schema.json");
      fs.writeFileSync(badSchemaPath, JSON.stringify({ version: 99, entries: [] }), "utf8");
      const badSchemaStore = MsgMetaStore.load(badSchemaPath, { logger });
      assert.equal(badSchemaStore.size, 0);
      assert.equal(warnings.length, 2);

      // Store recovered from corrupt file can still record and overwrite cleanly on flush
      corruptStore.record("recovered_1", { chatType: 2, groupUin: 777, msgSeq: 1, timestamp: 1700000100 });
      corruptStore.close();
      const reloaded = MsgMetaStore.load(corruptPath, { logger });
      assert.equal(reloaded.size, 1);
      assert.equal(reloaded.resolveMsgIdBySeq(2, 777, 1), "recovered_1");
      assert.equal(warnings.length, 2);
      reloaded.close();
    });
  });
});
