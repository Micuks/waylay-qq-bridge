"use strict";

const { sendWebSocket } = require("../transport");

/**
 * 正向连接客户端集合（OneBot v11 / v12 共用）。
 *
 * 两个适配器原来各自维护一个 Set，并在连接/断开/广播/停止时重复同样的操作。
 * 这里保留 Set 的常用接口（size / add / delete / values / 迭代），
 * 让适配器原有的 `forwardClients` 用法（含测试与 /api/status）不变。
 */
class ClientHub {
  constructor() {
    this._clients = new Set();
  }

  get size() {
    return this._clients.size;
  }

  add(ws) {
    this._clients.add(ws);
    return this;
  }

  delete(ws) {
    return this._clients.delete(ws);
  }

  has(ws) {
    return this._clients.has(ws);
  }

  values() {
    return this._clients.values();
  }

  [Symbol.iterator]() {
    return this._clients[Symbol.iterator]();
  }

  /** 向所有已连接客户端推送（sendWebSocket 内部会跳过非 OPEN 的连接）。 */
  broadcast(payload) {
    for (const ws of this._clients) sendWebSocket(ws, payload);
  }

  closeAll() {
    for (const ws of this._clients) {
      try { ws.close(); } catch {}
    }
    this._clients.clear();
  }
}

module.exports = { ClientHub };
