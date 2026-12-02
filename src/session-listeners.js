"use strict";

const { createListener, addNativeListener } = require("./listener");

const CORE = [
  ["getMsgService", "addKernelMsgListener", "nodeIKernelMsgListener"],
  ["getBuddyService", "addKernelBuddyListener", "nodeIKernelBuddyListener"],
  ["getProfileService", "addKernelProfileListener", "nodeIKernelProfileListener"],
  ["getGroupService", "addKernelGroupListener", "nodeIKernelGroupListener"],
];
const OPTIONAL = [
  ["getFlashTransferService", "addFileSetDownloadListener", "nodeIKernelFlashTransferDownloadListener"],
  ["getFlashTransferService", "addFileSetUploadListener", "nodeIKernelFlashTransferUploadListener"],
  ["getBdhUploadService", "addKernelBdhUploadListener", "nodeIKernelBdhUploadListener"],
  ["getRichMediaService", "addKernelRichMediaListener", "nodeIKernelRichMediaListener"],
  ["getOnlineStatusService", "addKernelOnlineStatusListener", "nodeIKernelOnlineStatusListener"],
  ["getRobotService", "addKernelRobotListener", "nodeIKernelRobotListener"],
  ["getRecentContactService", "addKernelRecentContactListener", "nodeIKernelRecentContactListener"],
  ["getCollectionService", "addKernelCollectionListener", "nodeIKernelCollectionListener"],
  ["getSearchService", "addKernelSearchListener", "nodeIKernelSearchListener"],
  ["getSettingService", "addKernelSettingListener", "nodeIKernelSettingListener"],
  ["getFileAssistantService", "addKernelFileAssistantListener", "nodeIKernelFileAssistantListener"],
  ["getYellowFaceService", "addKernelYellowFaceListener", "nodeIKernelYellowFaceListener"],
  ["getBaseEmojiService", "addKernelBaseEmojiListener", "nodeIKernelBaseEmojiListener"],
  ["getNodeMiscService", "addKernelNodeMiscListener", "nodeIKernelNodeMiscListener"],
  ["getConfigMgrService", "addKernelConfigMgrListener", "nodeIKernelConfigMgrListener"],
  ["getTicketService", "addKernelTicketListener", "nodeIKernelTicketListener"],
];

function remove({ service, add, listener, id }) {
  try {
    const result = service[add.replace(/^add/, "remove")]?.(id ?? listener);
    if (typeof result?.then === "function") Promise.resolve(result).catch(() => {});
  } catch {}
}

function canReuseRelay(relay) {
  try { return relay && relay.facade?.deref()?.isNull?.() !== true; }
  catch { return false; }
}

// One set of registrations per authenticated session. A native add can call
// back synchronously, including a kick which closes this set before add returns.
class SessionListeners {
  constructor(session, onEvent, addOnlyServices) {
    this.session = session;
    this.onEvent = onEvent;
    this.addOnlyServices = addOnlyServices;
    this.bindings = new Map();
    this.closed = false;
  }

  register([get, add, name]) {
    if (this.closed) return false;
    let binding;
    try {
      const service = this.session[get]?.();
      const available = typeof service?.[add] === "function" && service.isNull?.() !== true;
      const previous = this.bindings.get(add);
      if (previous) {
        if (available && (!previous.stable || previous.service === service)) return true;
        this.bindings.delete(add);
        previous.route.replaced = true;
        if (!previous.stable && previous.relays && previous.relays.get(add) === previous.slot) {
          previous.relays.delete(add);
        }
        remove(previous);
      }
      if (!available) return false;
      // Some native getters wrap the same service in a fresh JS object on
      // every call. Only stable references can identify a service replacement.
      const stable = this.session[get]() === service;
      if (this.closed) return false;
      const route = { replaced: false };
      const deliver = this.onEvent;
      binding = { service, add, stable, route };
      const listener = createListener(name, {}, (event) => {
        if (!route.replaced) deliver(event);
      });
      binding.listener = listener;
      if (typeof service[add.replace(/^add/, "remove")] === "function") {
        binding.id = addNativeListener(service, add, listener);
      } else {
        // Older add-only services can survive logout. Keep a single native
        // registration and switch its destination when the service is reused.
        // If QQ returns fresh facades, the parent session and method identify
        // this registration across logins on that same session.
        const owner = stable ? service : this.session;
        let relays = this.addOnlyServices.get(owner);
        if (!relays) {
          relays = new Map();
          this.addOnlyServices.set(owner, relays);
        }
        const relay = relays.get(add);
        if (canReuseRelay(relay)) {
          relay.listener = listener;
        } else {
          const slot = { listener, facade: stable ? null : new WeakRef(service) };
          relays.set(add, slot);
          try { addNativeListener(service, add, new Proxy({}, { get: (_, key) => slot.listener[key] })); }
          catch (error) { relays.delete(add); throw error; }
        }
        binding.relays = relays;
        binding.slot = relays.get(add);
      }
      if (this.closed) {
        remove(binding);
        return false;
      }
      this.bindings.set(add, binding);
      return true;
    } catch {
      if (binding) {
        binding.route.replaced = true;
        remove(binding);
      }
      return false;
    }
  }

  attach() {
    if (this.attaching) return false;
    this.attaching = true;
    try {
      if (!CORE.every((spec) => this.register(spec))) return false;
      for (const spec of OPTIONAL) this.register(spec);
      return !this.closed;
    } finally {
      this.attaching = false;
    }
  }

  matches(session) {
    if (!session || this.closed) return false;
    return CORE.every(([get, add]) => {
      const binding = this.bindings.get(add);
      const service = session[get]?.();
      return binding && typeof service?.[add] === "function" && service.isNull?.() !== true &&
        (!binding.stable || binding.service === service);
    });
  }

  close() {
    this.closed = true;
    for (const binding of this.bindings.values()) remove(binding);
    this.bindings.clear();
    this.session = null;
  }
}

module.exports = { SessionListeners };
