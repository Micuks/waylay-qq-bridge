"use strict";

const { runAction } = require("../adapter-session");
const { resolveRecallTarget } = require("../onebot/actions");
const {
  SegmentError,
  v12MessageToV11,
  v11MessageToV12,
  altMessage,
} = require("./message");
const { v12VersionInfo, selfOf } = require("./events");
const { RTC, ApiError } = require("./errors");

/**
 * OneBot v12 动作表（基础收发）。
 *
 * 每个 handler 收到 (params, ctx)，返回 v12 的 `data`。失败抛 ApiError / SegmentError，
 * 由 handleAction 统一转成 { status, retcode, data, message, echo }。
 *
 * ctx = {
 *   adapter, bridge, eventTranslator, selfId,
 *   isOnline(),
 *   callV11(actionName, params) -> v11 handler 结果
 * }
 */

const str = (v) => (v == null ? "" : String(v));

function requireId(params, key, label) {
  const raw = params?.[key];
  if (raw === undefined || raw === null || str(raw).trim() === "") {
    throw new ApiError(RTC.BAD_PARAM, `缺少参数 ${key}${label ? `（${label}）` : ""}`);
  }
  return str(raw).trim();
}

function optionalId(params, key) {
  const raw = params?.[key];
  if (raw === undefined || raw === null || str(raw).trim() === "") return "";
  return str(raw).trim();
}

function requireMessage(params) {
  if (params?.message === undefined || params?.message === null) {
    throw new ApiError(RTC.BAD_PARAM, "缺少参数 message");
  }
  try {
    return v12MessageToV11(params.message);
  } catch (e) {
    if (e instanceof SegmentError) throw new ApiError(e.code, e.message);
    throw e;
  }
}

// ---------------------------------------------------------------- helpers

function userInfoFromV11(u) {
  return {
    user_id: str(u?.user_id || ""),
    user_name: str(u?.nickname || u?.nick || ""),
    user_displayname: "",
    user_remark: str(u?.remark || ""),
  };
}

function groupInfoFromV11(g) {
  return {
    group_id: str(g?.group_id || ""),
    group_name: str(g?.group_name || ""),
  };
}

function memberInfoFromV11(m) {
  return {
    user_id: str(m?.user_id || ""),
    user_name: str(m?.nickname || ""),
    user_displayname: str(m?.card || ""),
  };
}

// ---------------------------------------------------------------- meta

const actions = {};

actions.get_version = async () => v12VersionInfo();

actions.get_status = async (params, ctx) => {
  const online = ctx.isOnline();
  return {
    good: online,
    bots: [{ self: selfOf(ctx.selfId), online }],
  };
};

// ---------------------------------------------------------------- user

actions.get_self_info = async (params, ctx) => {
  const info = await ctx.callV11("get_login_info", {});
  return {
    user_id: str(info?.user_id || ctx.selfId),
    user_name: str(info?.nickname || ""),
    user_displayname: "",
  };
};

actions.get_user_info = async (params, ctx) => {
  const userId = requireId(params, "user_id");
  const info = await ctx.callV11("get_stranger_info", { user_id: userId });
  return userInfoFromV11({ ...info, user_id: info?.user_id || userId });
};

actions.get_friend_list = async (params, ctx) => {
  const list = await ctx.callV11("get_friend_list", {});
  return (Array.isArray(list) ? list : []).map(userInfoFromV11);
};

// ---------------------------------------------------------------- group

actions.get_group_info = async (params, ctx) => {
  const groupId = requireId(params, "group_id");
  const info = await ctx.callV11("get_group_info", { group_id: groupId });
  return groupInfoFromV11({ ...info, group_id: info?.group_id || groupId });
};

actions.get_group_list = async (params, ctx) => {
  const list = await ctx.callV11("get_group_list", {});
  return (Array.isArray(list) ? list : []).map(groupInfoFromV11);
};

actions.get_group_member_info = async (params, ctx) => {
  const groupId = requireId(params, "group_id");
  const userId = requireId(params, "user_id");
  const info = await ctx.callV11("get_group_member_info", {
    group_id: groupId,
    user_id: userId,
    no_cache: Boolean(params?.no_cache),
  });
  return memberInfoFromV11({ ...info, user_id: info?.user_id || userId });
};

actions.get_group_member_list = async (params, ctx) => {
  const groupId = requireId(params, "group_id");
  const list = await ctx.callV11("get_group_member_list", { group_id: groupId });
  return (Array.isArray(list) ? list : []).map(memberInfoFromV11);
};

actions.set_group_name = async (params, ctx) => {
  const groupId = requireId(params, "group_id");
  const groupName = params?.group_name;
  if (typeof groupName !== "string" || !groupName.trim()) {
    throw new ApiError(RTC.BAD_PARAM, "缺少参数 group_name");
  }
  try {
    await ctx.callV11("set_group_name", { group_id: groupId, group_name: groupName });
  } catch (e) {
    throw new ApiError(RTC.PLATFORM, e?.message || "平台拒绝设置群名");
  }
  return null;
};

actions.leave_group = async (params, ctx) => {
  const groupId = requireId(params, "group_id");
  // 内核只提供 quitGroup，没有解散群（dismiss）能力，直接拒绝而不是假装成功
  if (params?.is_dismiss) {
    throw new ApiError(RTC.UNSUPPORTED_PARAM, "暂不支持解散群（is_dismiss=true）");
  }
  try {
    await ctx.callV11("set_group_leave", { group_id: groupId });
  } catch (e) {
    throw new ApiError(RTC.PLATFORM, e?.message || "平台拒绝退群");
  }
  return null;
};

// ---------------------------------------------------------------- message

actions.send_message = async (params, ctx) => {
  const detailType = str(params?.detail_type || "").trim();
  if (!detailType) throw new ApiError(RTC.BAD_PARAM, "缺少参数 detail_type");

  const segments = requireMessage(params);
  if (!segments.length) throw new ApiError(RTC.BAD_PARAM, "message 不能为空");

  let result;
  if (detailType === "group") {
    const groupId = requireId(params, "group_id");
    result = await ctx.callV11("send_group_msg", { group_id: groupId, message: segments });
  } else if (detailType === "private") {
    const userId = requireId(params, "user_id");
    result = await ctx.callV11("send_private_msg", { user_id: userId, message: segments });
  } else {
    throw new ApiError(RTC.UNSUPPORTED_PARAM, `不支持的 detail_type: ${detailType}`);
  }

  return {
    message_id: str(result?.message_id ?? ""),
    time: Date.now() / 1000,
  };
};

async function recallMessage(params, bridge, eventTranslator) {
  const target = resolveRecallTarget(params, bridge, eventTranslator);
  if (!target) throw new ApiError(RTC.LOGIC, "消息不存在或不在缓存中，无法撤回");
  try {
    const res = await bridge.session.getMsgService().recallMsg(target.peer, [target.msgId]);
    if (Number(res?.result)) throw new Error(res.errMsg || "平台拒绝撤回消息");
  } catch (e) {
    throw new ApiError(RTC.PLATFORM, e?.message || "平台拒绝撤回消息");
  }
  return null;
}

actions.delete_message = async (params, ctx) => {
  const message_id = requireId(params, "message_id");
  return runAction(ctx.adapter, recallMessage, { message_id });
};

// ---------------------------------------------------------------- QQ 扩展动作

actions["qq.set_group_member_card"] = async (params, ctx) => {
  const groupId = requireId(params, "group_id");
  const userId = requireId(params, "user_id");
  const card = str(params?.card ?? "");
  await ctx.callV11("set_group_card", { group_id: groupId, user_id: userId, card });
  return null;
};

actions["qq.set_group_member_admin"] = async (params, ctx) => {
  const groupId = requireId(params, "group_id");
  const userId = requireId(params, "user_id");
  const enable = params?.enable;
  if (typeof enable !== "boolean") throw new ApiError(RTC.BAD_PARAM, "enable 必须是布尔值");
  await ctx.callV11("set_group_admin", { group_id: groupId, user_id: userId, enable });
  return null;
};

actions["qq.set_group_member_mute"] = async (params, ctx) => {
  const groupId = requireId(params, "group_id");
  const userId = requireId(params, "user_id");
  const duration = Number(params?.duration ?? 0);
  if (!Number.isFinite(duration) || duration < 0) {
    throw new ApiError(RTC.BAD_PARAM, "duration 必须是非负整数（秒）");
  }
  await ctx.callV11("set_group_ban", {
    group_id: groupId,
    user_id: userId,
    duration: Math.floor(duration),
  });
  return null;
};

actions["qq.set_group_whole_mute"] = async (params, ctx) => {
  const groupId = requireId(params, "group_id");
  const duration = Number(params?.duration ?? 0);
  if (!Number.isFinite(duration) || duration < 0) {
    throw new ApiError(RTC.BAD_PARAM, "duration 必须是非负整数（秒）");
  }
  await ctx.callV11("set_group_whole_ban", {
    group_id: groupId,
    enable: Math.floor(duration) > 0,
  });
  return null;
};

actions["qq.kick_group_member"] = async (params, ctx) => {
  const groupId = requireId(params, "group_id");
  const userId = requireId(params, "user_id");
  await ctx.callV11("set_group_kick", {
    group_id: groupId,
    user_id: userId,
    reject_add_request: Boolean(params?.reject_add_request),
  });
  return null;
};

actions["qq.send_nudge"] = async (params, ctx) => {
  const groupId = optionalId(params, "group_id");
  const userId = requireId(params, "user_id");
  const targetId = optionalId(params, "target_id") || userId;
  if (groupId) {
    await ctx.callV11("group_poke", { group_id: groupId, user_id: targetId });
  } else {
    await ctx.callV11("friend_poke", { user_id: targetId });
  }
  return null;
};

actions["qq.get_group_msg_history"] = async (params, ctx) => {
  const groupId = requireId(params, "group_id");
  const history = await ctx.callV11("get_group_msg_history", {
    group_id: groupId,
    count: Number(params?.count) || 20,
  });
  const messages = Array.isArray(history?.messages) ? history.messages : [];
  return messages.map((m) => {
    const message = v11MessageToV12(m.message);
    return {
      message_id: str(m.message_id),
      time: Number(m.time) || 0,
      message,
      alt_message: altMessage(message),
      user_id: str(m.sender?.user_id || m.user_id || ""),
      ...(m.group_id ? { group_id: str(m.group_id) } : {}),
    };
  });
};

actions["qq.send_like"] = async (params, ctx) => {
  const userId = requireId(params, "user_id");
  await ctx.callV11("send_like", { user_id: userId, times: Number(params?.times) || 10 });
  return null;
};

// ---------------------------------------------------------------- dispatch

/** 执行动作请求体 { action, params, echo }。 */
async function handleAction(request, ctx) {
  const echo = typeof request?.echo === "string" ? request.echo : undefined;
  const name = str(request?.action || "").trim();

  const reply = (status, retcode, data, message) => ({
    status,
    retcode,
    data: data ?? null,
    message: message || "",
    ...(echo !== undefined ? { echo } : {}),
  });

  if (!name) return reply("failed", RTC.BAD_REQUEST, null, "缺少 action 字段");

  // 单账号连接下 self 可以缺省；一旦指定，必须是当前账号（v12 10102）
  const META_ACTIONS = new Set(["get_version", "get_status"]);
  if (!META_ACTIONS.has(name) && request.self !== undefined && request.self !== null) {
    const self = request.self;
    if (typeof self !== "object" || Array.isArray(self) || self.user_id === undefined) {
      return reply("failed", RTC.BAD_REQUEST, null, "self 字段格式错误");
    }
    const platform = self.platform === undefined ? "qq" : str(self.platform);
    if (platform !== "qq" || str(self.user_id) !== ctx.selfId) {
      return reply("failed", RTC.UNKNOWN_SELF, null, `未知的机器人账号: ${platform}:${str(self.user_id)}`);
    }
  }

  // 扩展动作同时接受带 qq. 前缀和不带前缀的写法
  const resolved = Object.hasOwn(actions, name)
    ? name
    : Object.hasOwn(actions, "qq." + name)
      ? "qq." + name
      : "";
  const handler = resolved ? actions[resolved] : null;
  if (!handler) {
    return reply("failed", RTC.UNSUPPORTED_ACTION, null, `不支持的动作: ${name}`);
  }

  const params = request?.params && typeof request.params === "object" ? request.params : {};
  try {
    const data = await handler(params, ctx);
    return reply("ok", RTC.OK, data, "");
  } catch (e) {
    const code = e?.retcode || e?.code;
    if (typeof code === "number") {
      return reply("failed", code, null, e.message);
    }
    console.error(`[onebot12] action ${name} failed:`, e?.message);
    return reply("failed", RTC.INTERNAL, null, e?.message || "内部错误");
  }
}

module.exports = { actions, handleAction, ApiError, RTC };
