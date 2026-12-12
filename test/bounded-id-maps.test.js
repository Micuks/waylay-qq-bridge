"use strict";

const { describe, test } = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");

const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === "ws") {
    try { return origLoad.call(this, request, parent, isMain); }
    catch { return { WebSocketServer: class { on() {} }, WebSocket: { OPEN: 1 } }; }
  }
  return origLoad.call(this, request, parent, isMain);
};

const { EventTranslator, DEFAULT_MAX_MSG_ID_MAP: OB_DEFAULT_MAX } = require("../src/onebot/events");
const { MilkyEventTranslator, DEFAULT_MAX_MSG_ID_MAP: MILKY_DEFAULT_MAX } = require("../src/milky/events");
const { ProtocolSession, MAX_MSG_META_CACHE } = require("../src/protocol/session");

function makeBridge() {
  return {
    selfInfo: { uin: "10001", uid: "u_self", nickName: "Tester" },
    config: {},
    _dispatchKernelEvent() {},
  };
}

describe("EventTranslator bounded ID maps", () => {
  test("exports DEFAULT_MAX_MSG_ID_MAP and preserves backwards-compatible constructors", () => {
    assert.equal(OB_DEFAULT_MAX, 10000);

    const t1 = new EventTranslator(makeBridge());
    assert.equal(t1._maxMsgIdMap, OB_DEFAULT_MAX);
    assert.equal(t1._msgIdCounter, 0);

    const t2 = new EventTranslator(makeBridge(), 42);
    assert.equal(t2._maxMsgIdMap, OB_DEFAULT_MAX);
    assert.equal(t2._msgIdCounter, 42);

    for (const bad of [0, -10, 1.5, NaN, Infinity, "10"]) {
      const tBad = new EventTranslator(makeBridge(), 0, { maxMsgIdMap: bad });
      assert.equal(tBad._maxMsgIdMap, OB_DEFAULT_MAX);
    }
  });

  test("caps _msgIdMap and _shortIdMap at maxMsgIdMap and evicts oldest cleanly", () => {
    const translator = new EventTranslator(makeBridge(), 0, { maxMsgIdMap: 4 });
    const ids = [];
    for (let i = 1; i <= 10; i++) {
      const shortId = translator.createShortId(`msg_${i}`);
      ids.push(shortId);
      assert.ok(translator._msgIdMap.size <= 4);
      assert.ok(translator._shortIdMap.size <= 4);
    }

    assert.equal(translator._msgIdMap.size, 4);
    assert.equal(translator._shortIdMap.size, 4);

    // First 6 entries should be evicted from both maps
    for (let i = 1; i <= 6; i++) {
      assert.equal(translator._msgIdMap.has(`msg_${i}`), false);
      assert.equal(translator.resolveShortId(ids[i - 1]), undefined);
    }

    // Last 4 entries remain consistent
    for (let i = 7; i <= 10; i++) {
      assert.equal(translator._msgIdMap.get(`msg_${i}`), ids[i - 1]);
      assert.equal(translator.resolveShortId(ids[i - 1]), `msg_${i}`);
    }
  });

  test("refreshes recency on repeated lookup so hot entries survive eviction", () => {
    const translator = new EventTranslator(makeBridge(), 0, { maxMsgIdMap: 3 });

    const id1 = translator.createShortId("msg_1");
    const id2 = translator.createShortId("msg_2");
    const id3 = translator.createShortId("msg_3");

    // Touch msg_1 so it becomes the most recently used
    assert.equal(translator.createShortId("msg_1"), id1);

    // Inserting msg_4 should evict msg_2 (oldest untouched), keeping msg_1
    const id4 = translator.createShortId("msg_4");

    assert.equal(translator._msgIdMap.size, 3);
    assert.equal(translator._shortIdMap.size, 3);
    assert.equal(translator.resolveShortId(id1), "msg_1");
    assert.equal(translator.resolveShortId(id2), undefined);
    assert.equal(translator.resolveShortId(id3), "msg_3");
    assert.equal(translator.resolveShortId(id4), "msg_4");
    assert.equal(translator._msgIdMap.has("msg_2"), false);
  });

  test("wraps _msgIdCounter past 0 to 1 on 0x7fffffff overflow", () => {
    const translator = new EventTranslator(makeBridge(), 0x7ffffffe, { maxMsgIdMap: 5 });

    const idMax = translator.createShortId("msg_max");
    const idWrap = translator.createShortId("msg_wrap");
    const idNext = translator.createShortId("msg_next");

    assert.equal(idMax, 0x7fffffff);
    assert.equal(idWrap, 1);
    assert.equal(idNext, 2);
    assert.equal(translator.resolveShortId(0x7fffffff), "msg_max");
    assert.equal(translator.resolveShortId(1), "msg_wrap");
    assert.equal(translator.resolveShortId(2), "msg_next");
  });
});

describe("MilkyEventTranslator bounded ID maps", () => {
  test("exports DEFAULT_MAX_MSG_ID_MAP and preserves backwards-compatible constructors", () => {
    assert.equal(MILKY_DEFAULT_MAX, 10000);

    const t1 = new MilkyEventTranslator(makeBridge());
    assert.equal(t1._maxMsgIdMap, MILKY_DEFAULT_MAX);
    assert.equal(t1._seqCounter, 0);

    const t2 = new MilkyEventTranslator(makeBridge(), 99);
    assert.equal(t2._maxMsgIdMap, MILKY_DEFAULT_MAX);
    assert.equal(t2._seqCounter, 99);

    for (const bad of [0, -1, 2.5, NaN, Infinity, "5"]) {
      const tBad = new MilkyEventTranslator(makeBridge(), 0, { maxMsgIdMap: bad });
      assert.equal(tBad._maxMsgIdMap, MILKY_DEFAULT_MAX);
    }
  });

  test("caps _msgIdToSeq and _seqToMsgId at maxMsgIdMap and evicts oldest cleanly", () => {
    const translator = new MilkyEventTranslator(makeBridge(), 0, { maxMsgIdMap: 4 });
    const seqs = [];
    for (let i = 1; i <= 10; i++) {
      const seq = translator.createSeq(`msg_${i}`);
      seqs.push(seq);
      assert.ok(translator._msgIdToSeq.size <= 4);
      assert.ok(translator._seqToMsgId.size <= 4);
    }

    assert.equal(translator._msgIdToSeq.size, 4);
    assert.equal(translator._seqToMsgId.size, 4);

    for (let i = 1; i <= 6; i++) {
      assert.equal(translator._msgIdToSeq.has(`msg_${i}`), false);
      assert.equal(translator.resolveSeq(seqs[i - 1]), undefined);
    }

    for (let i = 7; i <= 10; i++) {
      assert.equal(translator._msgIdToSeq.get(`msg_${i}`), seqs[i - 1]);
      assert.equal(translator.resolveSeq(seqs[i - 1]), `msg_${i}`);
    }
  });

  test("refreshes recency on repeated lookup so hot entries survive eviction", () => {
    const translator = new MilkyEventTranslator(makeBridge(), 0, { maxMsgIdMap: 3 });

    const s1 = translator.createSeq("msg_1");
    const s2 = translator.createSeq("msg_2");
    const s3 = translator.createSeq("msg_3");

    // Touch msg_1 to promote it to most recently used
    assert.equal(translator.createSeq("msg_1"), s1);

    // Inserting msg_4 should evict msg_2 and preserve msg_1
    const s4 = translator.createSeq("msg_4");

    assert.equal(translator._msgIdToSeq.size, 3);
    assert.equal(translator._seqToMsgId.size, 3);
    assert.equal(translator.resolveSeq(s1), "msg_1");
    assert.equal(translator.resolveSeq(s2), undefined);
    assert.equal(translator.resolveSeq(s3), "msg_3");
    assert.equal(translator.resolveSeq(s4), "msg_4");
    assert.equal(translator._msgIdToSeq.has("msg_2"), false);
  });
});

describe("ProtocolSession recordIncomingMedia bounded cache", () => {
  test("strictly caps _mediaNodes at MAX_MSG_META_CACHE for multi-image messages adding 2 keys per element", () => {
    const client = { session: { uin: 10001, uid: "u_self" } };
    const session = new ProtocolSession(makeBridge(), client);

    // Each message contains 3 images, each adding 2 keys (elementId + md5Hex) = 6 keys per message.
    // Sending 1000 messages attempts to insert 6000 keys (> MAX_MSG_META_CACHE = 5000).
    const totalMessages = Math.ceil((MAX_MSG_META_CACHE + 1000) / 6);
    for (let m = 0; m < totalMessages; m++) {
      const elements = [];
      for (let e = 0; e < 3; e++) {
        const idx = m * 3 + e;
        elements.push({
          elementId: `el_${idx}`,
          picElement: {
            _ntv2IndexNode: Buffer.from([idx & 0xff]),
            fileName: `img_${idx}.jpg`,
            md5HexStr: `md5_${idx}`,
          },
        });
      }
      session.recordIncomingMedia({ chatType: 2, elements });
      assert.ok(
        session._mediaNodes.size <= MAX_MSG_META_CACHE,
        `expected _mediaNodes.size (${session._mediaNodes.size}) <= ${MAX_MSG_META_CACHE}`
      );
    }

    assert.equal(session._mediaNodes.size, MAX_MSG_META_CACHE);
    // Earliest keys should have been evicted
    assert.equal(session._mediaNodes.has("el_0"), false);
    assert.equal(session._mediaNodes.has("md5_0"), false);

    // Latest keys should remain cached
    const lastIdx = totalMessages * 3 - 1;
    assert.equal(session._mediaNodes.has(`el_${lastIdx}`), true);
    assert.equal(session._mediaNodes.has(`md5_${lastIdx}`), true);
  });
});
