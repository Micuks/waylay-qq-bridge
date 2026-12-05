"use strict";

/**
 * Per-key outbound send pacer.
 * Serializes sends for the same key (e.g. a QQ group) and spaces consecutive
 * sends by at least minIntervalMs + random(0..jitterMs). Disabled when both are 0.
 */
class SendThrottle {
  constructor({ minIntervalMs = 0, jitterMs = 0, now = () => Date.now(), random = Math.random } = {}) {
    this.minIntervalMs = Math.max(0, Number(minIntervalMs) || 0);
    this.jitterMs = Math.max(0, Number(jitterMs) || 0);
    this._now = now;
    this._random = random;
    this._tails = new Map();
    this._lastSentAt = new Map();
  }

  get enabled() {
    return this.minIntervalMs > 0 || this.jitterMs > 0;
  }

  run(key, fn, canProceed = null) {
    if (!this.enabled) return Promise.resolve().then(fn);
    const bucket = String(key || "");
    const prev = this._tails.get(bucket) || Promise.resolve();
    const runThis = prev.catch(() => {}).then(async () => {
      if (canProceed && !canProceed()) throw new Error("Session not ready");
      const last = this._lastSentAt.get(bucket);
      if (last != null) {
        const jitter = this.jitterMs > 0 ? Math.floor(this._random() * (this.jitterMs + 1)) : 0;
        const waitMs = (last + this.minIntervalMs + jitter) - this._now();
        if (waitMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, waitMs));
        }
        if (canProceed && !canProceed()) throw new Error("Session not ready");
      }
      this._lastSentAt.set(bucket, this._now());
      return await fn();
    });

    const tail = runThis.catch(() => {});
    this._tails.set(bucket, tail);
    tail.finally(() => {
      if (this._tails.get(bucket) === tail) this._tails.delete(bucket);
    });
    return runThis;
  }

  reset() {
    this._tails.clear();
    this._lastSentAt.clear();
  }
}

module.exports = { SendThrottle };
