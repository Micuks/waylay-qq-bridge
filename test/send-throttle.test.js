"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const { SendThrottle } = require("../src/send-throttle");
const { parseConfig } = require("../src/index");

test("SendThrottle is a pass-through when disabled (minIntervalMs=0, jitterMs=0)", async () => {
  const throttle = new SendThrottle({ minIntervalMs: 0, jitterMs: 0 });
  assert.equal(throttle.enabled, false);
  const res = await throttle.run("100", async () => "ok");
  assert.equal(res, "ok");
});

test("SendThrottle serializes same-group sends with minInterval + jitter while keeping different groups concurrent", async () => {
  const throttle = new SendThrottle({
    minIntervalMs: 35,
    jitterMs: 10,
    random: () => 0.5, // jitter = floor(0.5 * 11) = 5 => total 40ms
  });
  const times = [];
  const p1 = throttle.run("g1", async () => { times.push(["g1-1", Date.now()]); return 1; });
  const p2 = throttle.run("g1", async () => { times.push(["g1-2", Date.now()]); return 2; });
  const p3 = throttle.run("g2", async () => { times.push(["g2-1", Date.now()]); return 3; });

  assert.deepEqual(await Promise.all([p1, p2, p3]), [1, 2, 3]);
  const tG1_1 = times.find(([k]) => k === "g1-1")[1];
  const tG1_2 = times.find(([k]) => k === "g1-2")[1];
  const tG2_1 = times.find(([k]) => k === "g2-1")[1];
  assert.ok(tG1_2 - tG1_1 >= 35, `expected >=35ms gap, got ${tG1_2 - tG1_1}ms`);
  assert.ok(Math.abs(tG2_1 - tG1_1) < 30, `different groups should not block each other (${tG2_1 - tG1_1}ms)`);
});

test("SendThrottle aborts queued sends when session goes offline and survives prior send errors", async () => {
  const throttle = new SendThrottle({ minIntervalMs: 30, jitterMs: 0 });
  let online = true;
  let ranSecond = false;

  const p1 = throttle.run("g1", async () => {
    online = false;
    throw new Error("boom");
  }, () => online);
  const p2 = throttle.run("g1", async () => {
    ranSecond = true;
    return "should-not-run";
  }, () => online);

  await assert.rejects(p1, /boom/);
  await assert.rejects(p2, /Session not ready/);
  assert.equal(ranSecond, false);

  online = true;
  const p3 = throttle.run("g1", async () => "recovered", () => online);
  assert.equal(await p3, "recovered");
});

test("parseConfig parses SEND_GROUP_MIN_INTERVAL_MS and SEND_GROUP_JITTER_MS safely", () => {
  const def = parseConfig([], {});
  assert.equal(def.sendGroupMinIntervalMs, 0);
  assert.equal(def.sendGroupJitterMs, 0);

  const custom = parseConfig([], { SEND_GROUP_MIN_INTERVAL_MS: "1800", SEND_GROUP_JITTER_MS: "1200" });
  assert.equal(custom.sendGroupMinIntervalMs, 1800);
  assert.equal(custom.sendGroupJitterMs, 1200);

  const bad = parseConfig([], { SEND_GROUP_MIN_INTERVAL_MS: "-5", SEND_GROUP_JITTER_MS: "abc" });
  assert.equal(bad.sendGroupMinIntervalMs, 0);
  assert.equal(bad.sendGroupJitterMs, 0);
});
