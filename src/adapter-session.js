"use strict";

// An action can await media or a lookup before using the native session.
// Bind every later lookup to the login that accepted the request.
async function runAction(adapter, handler, params) {
  const { bridge, eventTranslator } = adapter;
  const epoch = bridge._sessionEpoch;
  const current = () => epoch === bridge._sessionEpoch;
  const context = {
    wrapper: bridge.wrapper,
    selfInfo: bridge.selfInfo,
    isOnline: () => current() && bridge.isOnline(),
    paceGroupSend: (groupId, fn) => typeof bridge.paceGroupSend === "function"
      ? bridge.paceGroupSend(groupId, fn, () => current() && bridge.isOnline())
      : Promise.resolve().then(fn),
    get session() {
      if (!this.isOnline()) throw new Error("Session not ready");
      return bridge.session;
    },
  };
  const result = await handler(params, context, eventTranslator);
  if (!current()) throw new Error("Session changed");
  return result;
}

async function fetchMemberPage(service, groupCode, name) {
  const scene = service.createMemberListScene(groupCode, name);
  try {
    return await service.getNextMemberList(scene, undefined, 3000);
  } finally {
    try { await service.destroyMemberListScene(scene); } catch {}
  }
}

class GroupMemberPreload {
  constructor(adapter, prefix) {
    this.adapter = adapter;
    this.prefix = prefix;
    this.reset();
  }

  reset() {
    clearTimeout(this.timer);
    this.timer = null;
    this.started = false;
  }

  schedule() {
    const { bridge, eventTranslator } = this.adapter;
    if (this.started || !bridge.isOnline() || !eventTranslator.getGroupList().length) return;
    this.started = true;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.load(eventTranslator).catch((e) => console.warn("[bridge] Member preload failed:", e.message));
    }, 2000);
    this.timer.unref?.();
  }

  async load(translator) {
    const { bridge } = this.adapter;
    const active = () => this.adapter.eventTranslator === translator && bridge.isOnline();
    if (!active()) {
      if (this.adapter.eventTranslator === translator) this.started = false;
      return;
    }
    const service = bridge.session.getGroupService();
    for (const { groupCode } of translator.getGroupList()) {
      if (!active()) break;
      try {
        const res = await fetchMemberPage(service, groupCode, this.prefix + groupCode);
        if (!active()) break;
        const infos = res?.result?.infos || res?.infos;
        if (infos && typeof translator._cacheMemberInfo === "function") {
          translator._cacheMemberInfo({ groupCode, infos });
        }
      } catch {}
    }
  }
}

module.exports = { runAction, fetchMemberPage, GroupMemberPreload };
