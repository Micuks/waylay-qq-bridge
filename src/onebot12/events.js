"use strict";

const crypto = require("crypto");
const { VERSION } = require("../version");
const { v11MessageToV12, altMessage } = require("./message");

/**
 * OneBot v11 event -> OneBot v12 event translation.
 *
 * The v11 EventTranslator already does the hard part (NTQQ element parsing,
 * msgId bookkeeping, caches). This module only re-shapes its output into the
 * v12 envelope: { id, time, type, detail_type, sub_type, self, ... }.
 */

const QQ = "qq.";

const str = (v) => (v == null ? "" : String(v));
const eventId = () => crypto.randomUUID();

function selfOf(selfId) {
  return { platform: "qq", user_id: str(selfId) };
}

function v12VersionInfo() {
  return { impl: "waylay", version: VERSION, onebot_version: "12" };
}

// ---------------------------------------------------------------- message

function translateMessage(event, selfId) {
  const isGroup = event.message_type === "group";
  const message = v11MessageToV12(event.message);
  const sender = event.sender || {};

  const out = {
    id: eventId(),
    time: Number(event.time) || Math.floor(Date.now() / 1000),
    type: "message",
    detail_type: isGroup ? "group" : "private",
    sub_type: "",
    self: selfOf(selfId),
    message_id: str(event.message_id),
    message,
    alt_message: altMessage(message),
    user_id: str(event.user_id),
    [QQ + "sender"]: {
      user_id: str(event.user_id),
      user_name: str(sender.nickname),
      user_displayname: str(sender.card || sender.nickname),
      ...(sender.role ? { role: str(sender.role) } : {}),
    },
    [QQ + "chat_type"]: isGroup ? "group" : event.sub_type === "group" ? "temp" : "friend",
  };
  if (isGroup) out.group_id = str(event.group_id);
  return out;
}

// ---------------------------------------------------------------- channel

/**
 * 频道消息事件（message.channel）。
 * 频道消息不经由 v11 EventTranslator（它只处理 chatType 1/2/100），
 * 由适配器直接从内核原始消息构造，这里只负责整形。
 */
function channelMessageEvent({ time, selfId, messageId, segments, guildId, channelId, userId, sender = {} }) {
  const message = v11MessageToV12(segments);
  return {
    id: eventId(),
    time: Number(time) || Math.floor(Date.now() / 1000),
    type: "message",
    detail_type: "channel",
    sub_type: "",
    self: selfOf(selfId),
    message_id: str(messageId),
    message,
    alt_message: altMessage(message),
    guild_id: str(guildId),
    channel_id: str(channelId),
    user_id: str(userId),
    [QQ + "sender"]: {
      user_id: str(userId),
      user_name: str(sender.nickname),
      user_displayname: str(sender.card || sender.nickname),
    },
  };
}

/** 频道消息撤回（notice.channel_message_delete）。 */
function channelMessageDeleteEvent({ time, selfId, messageId, guildId, channelId, userId, operatorId }) {
  return {
    id: eventId(),
    time: Number(time) || Math.floor(Date.now() / 1000),
    type: "notice",
    detail_type: "channel_message_delete",
    sub_type: "",
    self: selfOf(selfId),
    guild_id: str(guildId),
    channel_id: str(channelId),
    message_id: str(messageId),
    user_id: str(userId),
    operator_id: str(operatorId || userId),
  };
}

// ---------------------------------------------------------------- notice

function translateNotice(event, selfId) {
  const base = {
    id: eventId(),
    time: Number(event.time) || Math.floor(Date.now() / 1000),
    type: "notice",
    sub_type: "",
    self: selfOf(selfId),
  };

  switch (event.notice_type) {
    case "group_recall":
      return [{
        ...base,
        detail_type: "group_message_delete",
        group_id: str(event.group_id),
        message_id: str(event.message_id),
        user_id: str(event.user_id),
        operator_id: str(event.operator_id || event.user_id),
      }];

    case "friend_recall":
      return [{
        ...base,
        detail_type: "private_message_delete",
        message_id: str(event.message_id),
        user_id: str(event.user_id),
      }];

    case "group_increase":
      return [{
        ...base,
        detail_type: "group_member_increase",
        sub_type: event.sub_type === "invite" ? "invite" : "join",
        group_id: str(event.group_id),
        user_id: str(event.user_id),
        operator_id: str(event.operator_id || ""),
      }];

    case "group_decrease":
      return [{
        ...base,
        detail_type: "group_member_decrease",
        sub_type: event.sub_type === "kick" ? "kick" : "leave",
        group_id: str(event.group_id),
        user_id: str(event.user_id),
        operator_id: str(event.operator_id || ""),
      }];

    case "group_admin":
      return [{
        ...base,
        detail_type: "group_admin_change",
        sub_type: event.sub_type === "set" ? "set" : "unset",
        group_id: str(event.group_id),
        user_id: str(event.user_id),
        operator_id: str(event.operator_id || ""),
      }];

    case "group_ban": {
      const banned = event.sub_type === "ban";
      return [{
        ...base,
        detail_type: "group_ban",
        sub_type: banned ? "ban" : "lift_ban",
        group_id: str(event.group_id),
        user_id: str(event.user_id || 0),
        operator_id: str(event.operator_id || ""),
        duration: Number(event.duration) || 0,
      }];
    }

    case "group_upload":
      return [{
        ...base,
        detail_type: QQ + "group_file_upload",
        group_id: str(event.group_id),
        user_id: str(event.user_id),
        file_id: str(event.file?.id || ""),
        [QQ + "file"]: {
          id: str(event.file?.id || ""),
          name: str(event.file?.name || ""),
          size: Number(event.file?.size) || 0,
          busid: Number(event.file?.busid) || 0,
        },
      }];

    case "friend_add":
      return [{ ...base, detail_type: "friend_increase", user_id: str(event.user_id) }];

    case "notify": {
      const sub = event.sub_type || "";
      if (sub === "poke") {
        return [{
          ...base,
          detail_type: QQ + "nudge",
          sub_type: "poke",
          user_id: str(event.user_id),
          ...(event.group_id ? { group_id: str(event.group_id) } : {}),
          [QQ + "target_id"]: str(event.target_id || event.user_id),
        }];
      }
      if (sub === "lucky_king") {
        return [{
          ...base,
          detail_type: QQ + "lucky_king",
          group_id: str(event.group_id),
          user_id: str(event.user_id),
          [QQ + "target_id"]: str(event.target_id || ""),
        }];
      }
      if (sub === "honor") {
        return [{
          ...base,
          detail_type: QQ + "group_honor",
          group_id: str(event.group_id),
          user_id: str(event.user_id),
          [QQ + "honor_type"]: str(event.honor_type || ""),
        }];
      }
      return [];
    }

    default:
      // Unknown v11 notice -> extension notice, keeping the payload intact.
      return [{
        ...base,
        detail_type: QQ + str(event.notice_type || "unknown"),
        ...(event.group_id ? { group_id: str(event.group_id) } : {}),
        ...(event.user_id ? { user_id: str(event.user_id) } : {}),
      }];
  }
}

// ---------------------------------------------------------------- request

function translateRequest(event, selfId) {
  const base = {
    id: eventId(),
    time: Number(event.time) || Math.floor(Date.now() / 1000),
    type: "request",
    self: selfOf(selfId),
  };

  if (event.request_type === "friend") {
    return [{
      ...base,
      detail_type: "friend",
      sub_type: "",
      user_id: str(event.user_id),
      comment: str(event.comment || ""),
      [QQ + "flag"]: str(event.flag || ""),
    }];
  }

  if (event.request_type === "group") {
    return [{
      ...base,
      detail_type: "group",
      sub_type: event.sub_type === "invite" ? "invite" : "add",
      group_id: str(event.group_id),
      user_id: str(event.user_id),
      comment: str(event.comment || ""),
      [QQ + "flag"]: str(event.flag || ""),
    }];
  }

  return [];
}

// ---------------------------------------------------------------- meta

function translateMeta(event, selfId, { online = true, interval = 30000 } = {}) {
  const time = Number(event.time) || Math.floor(Date.now() / 1000);
  const metaType = event.meta_event_type;

  if (metaType === "lifecycle") {
    return [{
      id: eventId(),
      time,
      type: "meta",
      detail_type: "connect",
      sub_type: "",
      version: v12VersionInfo(),
    }];
  }

  if (metaType === "heartbeat") {
    return [{
      id: eventId(),
      time,
      type: "meta",
      detail_type: "heartbeat",
      sub_type: "",
      interval: Number(event.interval) || interval,
    }];
  }

  return [];
}

/** status_update is not derived from a v11 event; the adapter builds it directly. */
function statusUpdateEvent(selfId, online) {
  return {
    id: eventId(),
    time: Date.now() / 1000,
    type: "meta",
    detail_type: "status_update",
    sub_type: "",
    status: {
      good: Boolean(online),
      bots: [{ self: selfOf(selfId), online: Boolean(online) }],
    },
  };
}

// ---------------------------------------------------------------- dispatcher

/**
 * Translate one v11 event into zero or more v12 events.
 * `options` carries adapter state that v12 events need but v11 events don't.
 */
function v11EventToV12(event, selfId, options = {}) {
  if (!event || typeof event !== "object") return [];

  try {
    switch (event.post_type) {
      case "message":
        return [translateMessage(event, selfId)];
      case "notice":
        return translateNotice(event, selfId);
      case "request":
        return translateRequest(event, selfId);
      case "meta_event":
        return translateMeta(event, selfId, options);
      default:
        return [];
    }
  } catch (e) {
    console.error(`[onebot12-events] translate ${event.post_type} failed:`, e.message);
    return [];
  }
}

module.exports = {
  v11EventToV12,
  channelMessageEvent,
  channelMessageDeleteEvent,
  statusUpdateEvent,
  v12VersionInfo,
  selfOf,
  eventId,
};
