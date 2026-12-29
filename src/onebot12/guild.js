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
 * 会话一致性：频道查询往往要多次调用内核（分页、兜底列表），中途可能切换账号或重置
 * 会话。每个入口记录当时的 `bridge._sessionEpoch`，每次 await 之后（含兜底前）都复核，
 * 不一致就作废本次请求，避免把新账号的数据回给旧请求。
 *
 * 消息收发不依赖 GuildService，走的是 msgService + peer{chatType:3, peerUid, guildId}，
 * 与群聊共用同一条发送管线（见 ../onebot/actions.js 的 sendMessage）。
 */

const str = (v) => (v == null ? "" : String(v));
const MAX_MEMBER_PAGES = 100;
const MEMBER_PAGE_SIZE = 200;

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

// ---------------------------------------------------------------- session guard

function sessionEpoch(ctx) {
  const epoch = ctx?.bridge?._sessionEpoch;
  return epoch === undefined || epoch === null ? null : epoch;
}

/** 写操作前确认账号仍在线；离线时内核调用会静默失败或打到旧会话。 */
function assertOnline(ctx, action) {
  if (ctx?.bridge?.isOnline?.() === false) {
    throw new ApiError(RTC.PLATFORM, `当前不在线，${action} 请求已拒绝`);
  }
}

function assertSession(ctx, epoch, action) {
  if (epoch === null) return;
  if (ctx?.bridge?._sessionEpoch !== epoch) {
    throw new ApiError(RTC.PLATFORM, `会话已切换，${action} 请求已作废`);
  }
}

// ---------------------------------------------------------------- service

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

/** 平台返回 { result: 非 0, errMsg } 视为拒绝，不能当成成功空数据。 */
function assertServiceOk(result, label) {
  if (!result || typeof result !== "object" || Array.isArray(result)) return result;
  const raw = result.result ?? result.data?.result;
  if (raw === undefined || raw === null) return result;
  if (Number(raw) !== 0) {
    throw new ApiError(
      RTC.PLATFORM,
      result.errMsg || result.message || result.data?.errMsg || `${label} 被平台拒绝`
    );
  }
  return result;
}

/** 调用 GuildService 上第一个存在的方法；都不存在时报 34001 而不是 TypeError。 */
async function callService(ctx, methodNames, args, label) {
  const service = requireGuildService(ctx);
  for (const name of methodNames) {
    if (typeof service[name] === "function") {
      const result = await service[name](...args);
      return assertServiceOk(result, label);
    }
  }
  throw new ApiError(RTC.PLATFORM_UNAVAILABLE, `当前内核未提供 ${label}（已尝试 ${methodNames.join(" / ")}）`);
}

// ---------------------------------------------------------------- pagination helpers

function readHasMore(result) {
  const shells = [result, result?.data].filter((v) => v && typeof v === "object");
  for (const shell of shells) {
    for (const key of ["hasMore", "has_more", "hasNext", "has_next"]) {
      if (shell[key] !== undefined) return Boolean(shell[key]);
    }
  }
  return false;
}

function readNextStart(result) {
  const shells = [result, result?.data].filter((v) => v && typeof v === "object");
  for (const shell of shells) {
    for (const key of ["nextStart", "next_start", "nextOffset", "next_offset"]) {
      const value = shell[key];
      if (value !== undefined && Number.isFinite(Number(value))) return Number(value);
    }
  }
  return null;
}

// ---------------------------------------------------------------- guild

async function getGuildList(ctx) {
  const epoch = sessionEpoch(ctx);
  const result = await callService(ctx, ["getGuildList", "getGuilds"], [true], "GuildService.getGuildList");
  assertSession(ctx, epoch, "get_guild_list");
  return extractList(result, ["guilds", "guildList", "list"]).map(normalizeGuild).filter((g) => g.guild_id);
}

async function getGuildInfo(ctx, guildId) {
  const epoch = sessionEpoch(ctx);
  const service = requireGuildService(ctx);
  for (const name of ["getGuildInfo", "getGuildProfile"]) {
    if (typeof service[name] === "function") {
      const info = assertServiceOk(await service[name](guildId), "GuildService.getGuildInfo");
      assertSession(ctx, epoch, "get_guild_info");
      const normalized = normalizeGuild(info?.guild || info?.data || info || {});
      if (normalized.guild_id) return normalized;
    }
  }

  // 兜底查询前先确认会话没换，避免把新账号的列表回给旧请求
  assertSession(ctx, epoch, "get_guild_info");
  const found = (await getGuildList(ctx)).find((g) => g.guild_id === str(guildId));
  assertSession(ctx, epoch, "get_guild_info");
  if (found) return found;
  throw new ApiError(RTC.LOGIC, `群组不存在或不可见: ${guildId}`);
}

async function setGuildName(ctx, guildId, guildName) {
  assertOnline(ctx, "set_guild_name");
  const epoch = sessionEpoch(ctx);
  await callService(ctx, ["setGuildName", "modifyGuildName"], [guildId, guildName], "GuildService.setGuildName");
  assertSession(ctx, epoch, "set_guild_name");
  return null;
}

async function collectGuildMembers(ctx, guildId) {
  const epoch = sessionEpoch(ctx);
  const members = [];
  let start = 0;
  let complete = false;

  for (let page = 0; page < MAX_MEMBER_PAGES; page++) {
    const result = await callService(
      ctx,
      ["getGuildMemberList", "getGuildMembers"],
      [guildId, start, MEMBER_PAGE_SIZE],
      "GuildService.getGuildMemberList"
    );
    assertSession(ctx, epoch, "get_guild_member_list");

    const pageMembers = extractList(result, ["members", "memberList", "infos", "list"])
      .map(normalizeMember)
      .filter((m) => m.user_id);
    members.push(...pageMembers);

    if (!readHasMore(result)) {
      complete = true;
      break;
    }
    const next = readNextStart(result);
    start = next !== null ? next : start + (pageMembers.length || MEMBER_PAGE_SIZE);
    if (!pageMembers.length) break; // 有 hasMore 却没有新数据，避免死循环
  }

  return { members, complete };
}

async function getGuildMemberList(ctx, guildId) {
  const { members } = await collectGuildMembers(ctx, guildId);
  return members;
}

async function getGuildMemberInfo(ctx, guildId, userId) {
  const epoch = sessionEpoch(ctx);
  const { members, complete } = await collectGuildMembers(ctx, guildId);
  assertSession(ctx, epoch, "get_guild_member_info");
  const found = members.find((m) => m.user_id === str(userId));
  if (found) return found;
  if (!complete) {
    // 分页上限截断时列表不完整，不能断言成员不存在
    throw new ApiError(
      RTC.PLATFORM,
      `成员列表超过 ${MAX_MEMBER_PAGES} 页分页上限，结果不完整，无法确认成员是否存在: ${userId}`
    );
  }
  throw new ApiError(RTC.LOGIC, `群组成员不存在: ${userId}`);
}

async function leaveGuild(ctx, guildId) {
  assertOnline(ctx, "leave_guild");
  const epoch = sessionEpoch(ctx);
  await callService(ctx, ["quitGuild", "leaveGuild"], [guildId], "GuildService.quitGuild");
  assertSession(ctx, epoch, "leave_guild");
  return null;
}

// ---------------------------------------------------------------- channel

async function getChannelList(ctx, guildId, joinedOnly = false) {
  const epoch = sessionEpoch(ctx);
  const result = await callService(
    ctx,
    ["getChannelList", "getChannels"],
    [guildId, Boolean(joinedOnly)],
    "GuildService.getChannelList"
  );
  assertSession(ctx, epoch, "get_channel_list");
  return extractList(result, ["channels", "channelList", "list"]).map(normalizeChannel).filter((c) => c.channel_id);
}

async function getChannelInfo(ctx, guildId, channelId) {
  const epoch = sessionEpoch(ctx);
  const service = guildService(ctx);
  if (service) {
    for (const name of ["getChannelInfo", "getChannelProfile"]) {
      if (typeof service[name] === "function") {
        const info = assertServiceOk(await service[name](guildId, channelId), "GuildService.getChannelInfo");
        assertSession(ctx, epoch, "get_channel_info");
        const normalized = normalizeChannel(info?.channel || info?.data || info || {});
        if (normalized.channel_id) return normalized;
      }
    }
  }

  assertSession(ctx, epoch, "get_channel_info");
  const found = (await getChannelList(ctx, guildId)).find((c) => c.channel_id === str(channelId));
  assertSession(ctx, epoch, "get_channel_info");
  if (found) return found;
  throw new ApiError(RTC.LOGIC, `频道不存在或不可见: ${guildId}/${channelId}`);
}

async function setChannelName(ctx, guildId, channelId, channelName) {
  assertOnline(ctx, "set_channel_name");
  const epoch = sessionEpoch(ctx);
  await callService(
    ctx,
    ["setChannelName", "modifyChannelName"],
    [guildId, channelId, channelName],
    "GuildService.setChannelName"
  );
  assertSession(ctx, epoch, "set_channel_name");
  return null;
}

async function getChannelMemberList(ctx, guildId, channelId) {
  const epoch = sessionEpoch(ctx);
  const result = await callService(
    ctx,
    ["getChannelMemberList", "getChannelMembers"],
    [guildId, channelId],
    "GuildService.getChannelMemberList"
  );
  assertSession(ctx, epoch, "get_channel_member_list");
  return extractList(result, ["members", "memberList", "infos", "list"]).map(normalizeMember).filter((m) => m.user_id);
}

async function getChannelMemberInfo(ctx, guildId, channelId, userId) {
  const epoch = sessionEpoch(ctx);
  const members = await getChannelMemberList(ctx, guildId, channelId);
  assertSession(ctx, epoch, "get_channel_member_info");
  const found = members.find((m) => m.user_id === str(userId));
  if (!found) throw new ApiError(RTC.LOGIC, `频道成员不存在: ${channelId}/${userId}`);
  return found;
}

async function leaveChannel(ctx, guildId, channelId) {
  assertOnline(ctx, "leave_channel");
  const epoch = sessionEpoch(ctx);
  await callService(ctx, ["quitChannel", "leaveChannel"], [guildId, channelId], "GuildService.quitChannel");
  assertSession(ctx, epoch, "leave_channel");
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
  assertServiceOk,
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
