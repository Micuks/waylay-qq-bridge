"use strict";

function normalizePositiveId(value) {
  const str = typeof value === "string" ? value.trim() : Number.isSafeInteger(value) ? String(value) : "";
  return /^[1-9]\d*$/.test(str) ? str : "";
}

async function resolveFriendUid(session, eventTranslator, friendUin) {
  let uid = eventTranslator?.getUidByUin?.(friendUin) || "";
  if (uid) return uid;
  try {
    const res = await session.getProfileService?.()?.getUidByUin?.("FriendsServiceImpl", [friendUin]);
    uid = res?.uidInfo?.get?.(friendUin) || "";
    if (uid) {
      eventTranslator?.recordUinUid?.(friendUin, uid);
      return uid;
    }
  } catch {}
  try {
    const buddyList = await session.getBuddyService?.()?.getBuddyList?.(true);
    for (const cat of buddyList?.data || []) {
      for (const buddy of cat.buddyList || []) {
        if (String(buddy.uin) === friendUin && buddy.uid) {
          eventTranslator?.recordUinUid?.(friendUin, buddy.uid);
          return buddy.uid;
        }
      }
    }
  } catch {}
  return "";
}

// NTQQ wrapper.node exposes nudge only via 3-arg KernelMsgService.sendNudge(peer, targetUin, chatUin).
async function sendNudge(session, peer, targetUin, chatUin) {
  const msgService = session.getMsgService?.();
  if (typeof msgService?.sendNudge !== "function") {
    throw new Error("KernelMsgService.sendNudge is not available");
  }
  const res = await msgService.sendNudge(peer, targetUin, chatUin);
  if (res && typeof res.result === "number" && res.result !== 0) {
    throw new Error(res.errMsg || `sendNudge failed (result=${res.result})`);
  }
}

async function sendGroupNudge(bridge, groupIdRaw, userIdRaw) {
  const session = bridge?.session;
  if (!session) throw new Error("Session not ready");
  const groupId = normalizePositiveId(groupIdRaw);
  const userId = normalizePositiveId(userIdRaw);
  if (!groupId || !userId) throw new Error("Invalid group_id or user_id");
  await sendNudge(session, { chatType: 2, peerUid: groupId, guildId: "" }, userId, groupId);
}

async function sendFriendNudge(bridge, eventTranslator, friendUinRaw, { isSelf = false } = {}) {
  const session = bridge?.session;
  if (!session) throw new Error("Session not ready");
  const friendUin = normalizePositiveId(friendUinRaw);
  if (!friendUin) throw new Error("Invalid user_id");
  const targetUin = isSelf ? normalizePositiveId(bridge.selfInfo?.uin) : friendUin;
  if (!targetUin) throw new Error("Unable to resolve self uin");
  // C2C Contact requires an NTQQ uid; passing a numeric uin is rejected or dropped.
  const peerUid = await resolveFriendUid(session, eventTranslator, friendUin);
  if (!peerUid) throw new Error(`Unable to resolve uid for friend ${friendUin}`);
  await sendNudge(session, { chatType: 1, peerUid, guildId: "" }, targetUin, friendUin);
}

module.exports = { sendGroupNudge, sendFriendNudge };
