"use strict";

const { RTC, ApiError } = require("./errors");

/**
 * Guild / Channel（QQ 频道）支撑层。
 *
 * QQ 频道在 NTQQ 内核里由 GuildService 提供，而纯协议模式（WAYLAY_MODE=protocol）
 * 的会话只实现了群/好友/资料/富媒体服务，没有 GuildService。因此这里所有查询都做
 * 能力探测：
 *   - 有 GuildService 且方法存在 → 调用并归一化返回值
 *   - 缺失 → 抛出 retcode 34001 的 ApiError，明确告知当前模式不支持，而不是假装成功
 *
 * 消息收发不依赖 GuildService，走的是 msgService + peer{chatType:3, peerUid, guildId}，
 * 与群聊共用同一条发送管线（见 ../onebot/actions.js 的 sendMessage）。
 */

const str = (v) => (v == null ? "" : String(v));

function pickField(obj, keys) {
  for (const key of keys) {
    const value = obj?.[key];
    if (value !== undefined && value !== null && value !== "") return value;
  }
  return "";
}

/** 从各种返回壳里取出列表：数组 / {guilds|channels|members|data|list} / {data:{...}} */
function extractList(result, keys) {
  if (Array.isArray(result)) return result;
  if (!result || typeof result !== "object") return [];
  for (const key of keys) {
    if (Array.isArray(result[key])) return result[key];
  }
  const inner = result.data;
  if (Array.isArray(inner)) return inner;
  if (inner && typeof inner === "object") {
    for (const key of keys) {
      if (Array.isArray(inner[key])) return inner[key];
    }
  }
  return [];
}

function normalizeGuild(g) {
  return {
    guild_id: str(pickField(g, ["guildId", "guild_id", "guildCode", "id"])),
    guild_name: str(pickField(g, ["guildName", "guild_name", "name"])),
  };
}

function normalizeChannel(c) {
  return {
    channel_id: str(pickField(c, ["channelId", "channel_id", "peerUid", "id"])),
    channel_name: str(pickField(c, ["channelName", "channel_name", "name"])),
  };
}

function normalizeMember(m) {
  return {
    // 频道体系里的 user_id 用 tinyId（频道内成员编号），与 message.channel 的 user_id 对齐
    user_id: str(pickField(m, ["tinyId", "tiny_id", "uin", "userId", "user_id", "uid"])),
    user_name: str(pickField(m, ["nick", "nickName", "nickname", "name", "user_name"])),
    user_displayname: str(pickField(m, ["cardName", "card", "displayName", "user_displayname"])),
  };
}

function guildService(ctx) {
  try {
    const service = ctx?.bridge?.session?.getGuildService?.();
    return service && typeof service === "object" ? service : null;
  } catch {
    return null;
  }
}

function requireGuildService(ctx) {
  const service = guildService(ctx);
  if (!service) {
    throw new ApiError(
      RTC.PLATFORM_UNAVAILABLE,
      "当前运行模式不提供频道接口（GuildService 不可用；protocol 模式请改用 desktop / standalone）"
    );
  }
  return service;
}

/** 调用 GuildService 上第一个存在的方法；都不存在时报 34001 而不是 TypeError。 */
async function callService(ctx, methodNames, args, label) {
  const service = requireGuildService(ctx);
  for (const name of methodNames) {
    if (typeof service[name] === "function") {
      return service[name](...args);
    }
  }
  throw new ApiError(RTC.PLATFORM_UNAVAILABLE, `当前内核未提供 ${label}（已尝试 ${methodNames.join(" / ")}）`);
}

// ---------------------------------------------------------------- guild

async function getGuildList(ctx) {
  const result = await callService(ctx, ["getGuildList", "getGuilds"], [true], "GuildService.getGuildList");
  return extractList(result, ["guilds", "guildList", "list"]).map(normalizeGuild).filter((g) => g.guild_id);
}

async function getGuildInfo(ctx, guildId) {
  const service = requireGuildService(ctx);
  for (const name of ["getGuildInfo", "getGuildProfile"]) {
    if (typeof service[name] === "function") {
      const info = await service[name](guildId);
      const normalized = normalizeGuild(info?.guild || info?.data || info || {});
      if (normalized.guild_id) return normalized;
    }
  }
  // 回退：从列表里找
  const found = (await getGuildList(ctx)).find((g) => g.guild_id === str(guildId));
  if (found) return found;
  throw new ApiError(RTC.PLATFORM_UNAVAILABLE, `群组不存在或不可见: ${guildId}`);
}

async function setGuildName(ctx, guildId, guildName) {
  await callService(ctx, ["setGuildName", "modifyGuildName"], [guildId, guildName], "GuildService.setGuildName");
  return null;
}

async function getGuildMemberList(ctx, guildId) {
  const result = await callService(
    ctx,
    ["getGuildMemberList", "getGuildMembers"],
    [guildId, 0, 200],
    "GuildService.getGuildMemberList"
  );
  return extractList(result, ["members", "memberList", "infos", "list"]).map(normalizeMember).filter((m) => m.user_id);
}

async function getGuildMemberInfo(ctx, guildId, userId) {
  const members = await getGuildMemberList(ctx, guildId);
  const found = members.find((m) => m.user_id === str(userId));
  if (found) return found;
  return { user_id: str(userId), user_name: "", user_displayname: "" };
}

async function leaveGuild(ctx, guildId) {
  await callService(ctx, ["quitGuild", "leaveGuild"], [guildId], "GuildService.quitGuild");
  return null;
}

// ---------------------------------------------------------------- channel

async function getChannelList(ctx, guildId, joinedOnly = false) {
  const result = await callService(
    ctx,
    ["getChannelList", "getChannels"],
    [guildId, Boolean(joinedOnly)],
    "GuildService.getChannelList"
  );
  return extractList(result, ["channels", "channelList", "list"]).map(normalizeChannel).filter((c) => c.channel_id);
}

async function getChannelInfo(ctx, guildId, channelId) {
  const service = guildService(ctx);
  if (service) {
    for (const name of ["getChannelInfo", "getChannelProfile"]) {
      if (typeof service[name] === "function") {
        const info = await service[name](guildId, channelId);
        const normalized = normalizeChannel(info?.channel || info?.data || info || {});
        if (normalized.channel_id) return normalized;
      }
    }
  }
  const found = (await getChannelList(ctx, guildId)).find((c) => c.channel_id === str(channelId));
  if (found) return found;
  throw new ApiError(RTC.PLATFORM_UNAVAILABLE, `频道不存在或不可见: ${guildId}/${channelId}`);
}

async function setChannelName(ctx, guildId, channelId, channelName) {
  await callService(
    ctx,
    ["setChannelName", "modifyChannelName"],
    [guildId, channelId, channelName],
    "GuildService.setChannelName"
  );
  return null;
}

async function getChannelMemberList(ctx, guildId, channelId) {
  const result = await callService(
    ctx,
    ["getChannelMemberList", "getChannelMembers"],
    [guildId, channelId],
    "GuildService.getChannelMemberList"
  );
  return extractList(result, ["members", "memberList", "infos", "list"]).map(normalizeMember).filter((m) => m.user_id);
}

async function getChannelMemberInfo(ctx, guildId, channelId, userId) {
  const members = await getChannelMemberList(ctx, guildId, channelId);
  const found = members.find((m) => m.user_id === str(userId));
  if (found) return found;
  return { user_id: str(userId), user_name: "", user_displayname: "" };
}

async function leaveChannel(ctx, guildId, channelId) {
  await callService(ctx, ["quitChannel", "leaveChannel"], [guildId, channelId], "GuildService.quitChannel");
  return null;
}

/** 频道消息 peer：NTQQ 用 chatType=3 表示 guild channel。 */
function channelPeer(guildId, channelId) {
  return { chatType: 3, peerUid: str(channelId), guildId: str(guildId) };
}

module.exports = {
  guildService,
  requireGuildService,
  normalizeGuild,
  normalizeChannel,
  normalizeMember,
  extractList,
  getGuildList,
  getGuildInfo,
  setGuildName,
  getGuildMemberList,
  getGuildMemberInfo,
  leaveGuild,
  getChannelList,
  getChannelInfo,
  setChannelName,
  getChannelMemberList,
  getChannelMemberInfo,
  leaveChannel,
  channelPeer,
};
