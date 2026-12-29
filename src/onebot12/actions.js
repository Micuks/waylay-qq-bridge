"use strict";

const { runAction } = require("../adapter-session");
const { sendMessage, resolveRecallTarget } = require("../onebot/actions");
const {
  SegmentError,
  v12MessageToV11,
} = require("./message");
const { v12VersionInfo, selfOf } = require("./events");
const { RTC, ApiError } = require("./errors");
const guild = require("./guild");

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

actions.get_latest_events = async (params, ctx) => {
  if (ctx?.transport === "ws") {
    // 文档约定只供 HTTP 轮询；WS 调用会留下无人消费的等待者
    throw new ApiError(RTC.UNSUPPORTED_ACTION, "get_latest_events 仅支持 HTTP 轮询");
  }
  const limit = params?.limit === undefined ? 0 : params.limit;
  if (!Number.isInteger(limit) || limit < 0) {
    throw new ApiError(RTC.BAD_PARAM, "limit 必须是非负整数");
  }
  // OneBot 12 的 timeout 单位是秒
  const timeoutSec = params?.timeout === undefined ? 0 : params.timeout;
  if (!Number.isInteger(timeoutSec) || timeoutSec < 0) {
    throw new ApiError(RTC.BAD_PARAM, "timeout 必须是非负整数（秒）");
  }
  return ctx.adapter.takeEvents(limit, timeoutSec * 1000, ctx.signal);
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
  } else if (detailType === "channel") {
    // protocol 模式的 ProtocolSession 没有 chatType=3 的收发路由，会退化成好友消息；
    // 路由接好前直接拒绝，避免发错地方。
    guild.requireGuildService(ctx);
    const guildId = requireId(params, "guild_id");
    const channelId = requireId(params, "channel_id");
    const peer = guild.channelPeer(guildId, channelId);
    try {
      result = await runAction(
        ctx,
        (p, bridgeCtx, eventTranslator) => sendMessage(peer, segments, bridgeCtx, eventTranslator, { strict: true }),
        {}
      );
    } catch (e) {
      if (e instanceof ApiError) throw e;
      // 平台明确拒绝（sendMsg result > 0）时按 34000 返回，保留拒绝原因
      throw new ApiError(RTC.PLATFORM, e?.message || "发送频道消息被平台拒绝");
    }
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
  if (target.peer.chatType === 3) {
    // protocol 模式没有 chatType=3 的撤回路由，会退化成好友撤回，直接拒绝
    let service = null;
    try { service = bridge.session?.getGuildService?.(); } catch {}
    if (!service) {
      throw new ApiError(RTC.PLATFORM_UNAVAILABLE, "当前运行模式不支持频道消息撤回（GuildService 不可用）");
    }
  }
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

/** 平台返回 { result: 非 0, errMsg } 视为拒绝，v12 统一报 34000。 */
function assertPlatformResult(result, label) {
  if (result && typeof result === "object" && result.result !== undefined && Number(result.result) !== 0) {
    throw new ApiError(RTC.PLATFORM, result.errMsg || result.message || `${label} 被平台拒绝`);
  }
  return result;
}

async function callGroupService(ctx, label, fn) {
  return runAction(ctx.adapter, async (p, bridge) => {
    let result;
    try {
      result = await fn(bridge.session.getGroupService());
    } catch (e) {
      if (e instanceof ApiError) throw e;
      throw new ApiError(RTC.PLATFORM, e?.message || `${label} 被平台拒绝`);
    }
    return assertPlatformResult(result, label);
  }, {});
}

actions["qq.set_group_member_card"] = async (params, ctx) => {
  const groupId = requireId(params, "group_id");
  const userId = requireId(params, "user_id");
  const card = params?.card;
  // 漏传 card 会被内核当成空串清空名片，必须显式传（空字符串表示清空）
  if (typeof card !== "string") {
    throw new ApiError(RTC.BAD_PARAM, "缺少参数 card（清空请显式传空字符串）");
  }
  await callGroupService(ctx, "设置名片", (service) =>
    service.modifyMemberCardName(String(groupId), String(userId), card));
  return null;
};

actions["qq.set_group_member_admin"] = async (params, ctx) => {
  const groupId = requireId(params, "group_id");
  const userId = requireId(params, "user_id");
  const enable = params?.enable;
  if (typeof enable !== "boolean") throw new ApiError(RTC.BAD_PARAM, "enable 必须是布尔值");

  // 直接走内核调用并检查 result：v11 handler 会忽略平台返回的失败结果
  return runAction(ctx.adapter, async (p, bridge) => {
    let result;
    try {
      result = await bridge.session.getGroupService().setMemberRole(String(groupId), String(userId), enable ? 3 : 2);
    } catch (e) {
      throw new ApiError(RTC.PLATFORM, e?.message || "设置管理员被平台拒绝");
    }
    if (result && typeof result === "object" && result.result !== undefined && Number(result.result) !== 0) {
      throw new ApiError(RTC.PLATFORM, result.errMsg || "设置管理员被平台拒绝");
    }
    return null;
  }, {});
};

actions["qq.set_group_member_mute"] = async (params, ctx) => {
  const groupId = requireId(params, "group_id");
  const userId = requireId(params, "user_id");
  // 缺省 0 会被内核当成解禁，必须要求显式传非负整数（0 表示解除）
  const duration = params?.duration;
  if (duration === undefined || duration === null) {
    throw new ApiError(RTC.BAD_PARAM, "缺少参数 duration");
  }
  if (!Number.isInteger(duration) || duration < 0) {
    throw new ApiError(RTC.BAD_PARAM, "duration 必须是非负整数（秒）");
  }
  await callGroupService(ctx, "设置禁言", (service) =>
    service.setMemberShutUp(String(groupId), [{ uid: String(userId), timeStamp: duration }]));
  return null;
};

actions["qq.set_group_whole_mute"] = async (params, ctx) => {
  const groupId = requireId(params, "group_id");
  const duration = params?.duration;
  if (duration === undefined || duration === null) {
    throw new ApiError(RTC.BAD_PARAM, "缺少参数 duration");
  }
  if (!Number.isInteger(duration) || duration < 0) {
    throw new ApiError(RTC.BAD_PARAM, "duration 必须是非负整数（秒）");
  }
  await callGroupService(ctx, "设置全员禁言", (service) =>
    service.setGroupShutUp(String(groupId), duration > 0));
  return null;
};

actions["qq.kick_group_member"] = async (params, ctx) => {
  const groupId = requireId(params, "group_id");
  const userId = requireId(params, "user_id");
  const reject = params?.reject_add_request;
  // 字符串 "false" 会被 Boolean() 当成 true，必须要求真正的布尔值
  if (reject !== undefined && typeof reject !== "boolean") {
    throw new ApiError(RTC.BAD_PARAM, "reject_add_request 必须是布尔值");
  }
  await callGroupService(ctx, "踢出成员", (service) =>
    service.kickMember(String(groupId), [String(userId)], reject === true));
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

actions["qq.get_group_msg_history"] = async () => {
  // v11 侧只是固定返回空数组的桩，v12 不假装成功
  throw new ApiError(RTC.UNSUPPORTED_ACTION, "qq.get_group_msg_history 暂不支持");
};

actions["qq.send_like"] = async (params, ctx) => {
  const userId = requireId(params, "user_id");
  const times = params?.times === undefined ? 10 : params.times;
  if (!Number.isInteger(times) || times < 1) {
    throw new ApiError(RTC.BAD_PARAM, "times 必须是正整数");
  }

  // v11 handler 会吞掉平台错误，这里直接调用并检查结果
  return runAction(ctx.adapter, async (p, bridge, eventTranslator) => {
    let uid = eventTranslator.getUidByUin(userId);
    if (!uid) {
      try {
        const r = await bridge.session.getProfileService().getUidByUin("FriendsServiceImpl", [userId]);
        uid = r?.uidInfo?.get(userId);
        if (uid) eventTranslator.recordUinUid(userId, uid);
      } catch {}
    }
    if (!uid) throw new ApiError(RTC.LOGIC, `无法解析用户 UID: ${userId}`);

    let result;
    try {
      result = await bridge.session.getProfileLikeService().setBuddyProfileLike({
        friendUid: uid,
        sourceId: 71,
        doLikeCount: Math.min(times, 20),
        doLikeTollCount: 0,
      });
    } catch (e) {
      throw new ApiError(RTC.PLATFORM, e?.message || "点赞被平台拒绝");
    }
    if (result && typeof result === "object" && result.result !== undefined && Number(result.result) !== 0) {
      throw new ApiError(RTC.PLATFORM, result.errMsg || "点赞被平台拒绝");
    }
    return null;
  }, {});
};

// ---------------------------------------------------------------- guild / channel

actions.get_guild_list = async (params, ctx) => guild.getGuildList(ctx);

actions.get_guild_info = async (params, ctx) => {
  const guildId = requireId(params, "guild_id");
  return guild.getGuildInfo(ctx, guildId);
};

actions.set_guild_name = async (params, ctx) => {
  const guildId = requireId(params, "guild_id");
  const guildName = params?.guild_name;
  if (typeof guildName !== "string" || !guildName.trim()) {
    throw new ApiError(RTC.BAD_PARAM, "缺少参数 guild_name");
  }
  return guild.setGuildName(ctx, guildId, guildName);
};

actions.get_guild_member_list = async (params, ctx) => {
  const guildId = requireId(params, "guild_id");
  return guild.getGuildMemberList(ctx, guildId);
};

actions.get_guild_member_info = async (params, ctx) => {
  const guildId = requireId(params, "guild_id");
  const userId = requireId(params, "user_id");
  return guild.getGuildMemberInfo(ctx, guildId, userId);
};

actions.leave_guild = async (params, ctx) => {
  const guildId = requireId(params, "guild_id");
  return guild.leaveGuild(ctx, guildId);
};

actions.get_channel_list = async (params, ctx) => {
  const guildId = requireId(params, "guild_id");
  return guild.getChannelList(ctx, guildId, Boolean(params?.joined_only));
};

actions.get_channel_info = async (params, ctx) => {
  const guildId = requireId(params, "guild_id");
  const channelId = requireId(params, "channel_id");
  return guild.getChannelInfo(ctx, guildId, channelId);
};

actions.set_channel_name = async (params, ctx) => {
  const guildId = requireId(params, "guild_id");
  const channelId = requireId(params, "channel_id");
  const channelName = params?.channel_name;
  if (typeof channelName !== "string" || !channelName.trim()) {
    throw new ApiError(RTC.BAD_PARAM, "缺少参数 channel_name");
  }
  return guild.setChannelName(ctx, guildId, channelId, channelName);
};

actions.get_channel_member_list = async (params, ctx) => {
  const guildId = requireId(params, "guild_id");
  const channelId = requireId(params, "channel_id");
  return guild.getChannelMemberList(ctx, guildId, channelId);
};

actions.get_channel_member_info = async (params, ctx) => {
  const guildId = requireId(params, "guild_id");
  const channelId = requireId(params, "channel_id");
  const userId = requireId(params, "user_id");
  return guild.getChannelMemberInfo(ctx, guildId, channelId, userId);
};

actions.leave_channel = async (params, ctx) => {
  const guildId = requireId(params, "guild_id");
  const channelId = requireId(params, "channel_id");
  return guild.leaveChannel(ctx, guildId, channelId);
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
