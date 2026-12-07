"use strict";

const oidb = require("./oidb");
const msgProto = require("./message");

const MAX_MSG_META_CACHE = 5000;

/**
 * NTQQ-compatible service facade backed by ProtocolClient (Phase 2).
 *
 * Implements the 6 session services consumed by src/onebot/actions.js and
 * src/milky/actions.js so both OneBot v11 and Milky work without adapter changes.
 */
class ProtocolSession {
  constructor(bridge, client) {
    this.isProtocolSession = true;
    this.bridge = bridge;
    this.protocolClient = client;

    this._uinToUid = new Map();
    this._uidToUin = new Map();
    this._msgMeta = new Map(); // msgId -> { chatType, groupUin, peerUid, msgSeq, clientSeq, random, timestamp }
    this._memberScenes = new Map(); // sceneId -> { groupCode, done }
    this._sceneSeq = 0;
    this._msgListeners = new Set();

    this._msgService = this._buildMsgService();
    this._groupService = this._buildGroupService();
    this._buddyService = this._buildBuddyService();
    this._profileService = this._buildProfileService();
    this._profileLikeService = this._buildProfileLikeService();
    this._richMediaService = this._buildRichMediaService();
  }

  recordUinUid(uin, uid) {
    if (uin && uid) {
      this._uinToUid.set(String(uin), String(uid));
      this._uidToUin.set(String(uid), String(uin));
    }
  }

  recordMsgMeta(msgId, meta) {
    if (!msgId || !meta) return;
    this._msgMeta.set(String(msgId), meta);
    if (this._msgMeta.size > MAX_MSG_META_CACHE) {
      const oldest = this._msgMeta.keys().next().value;
      this._msgMeta.delete(oldest);
    }
  }

  _resolveUid(uinOrUid) {
    const s = String(uinOrUid || "");
    if (!s) return "";
    if (s.startsWith("u_")) return s;
    return this._uinToUid.get(s) || this.bridge.onebotAdapter?.eventTranslator?.getUidByUin(s) || "";
  }

  _resolveUin(uidOrUin) {
    const s = String(uidOrUin || "");
    if (!s) return "";
    if (/^\d+$/.test(s)) return s;
    return this._uidToUin.get(s) || this.bridge.onebotAdapter?.eventTranslator?.getUinByUid(s) || "";
  }

  /** Bootstrap self nickname, group list, and friend list right after login. */
  async bootstrap() {
    const uin = this.protocolClient.session.uin;
    if (uin) {
      this.recordUinUid(uin, this.protocolClient.session.uid);
      try {
        const self = await oidb.fetchUserInfoByUin(this.protocolClient, uin);
        if (self?.nickname) {
          this.bridge.selfInfo.nickName = self.nickname;
        }
      } catch (err) {
        console.warn(`[protocol] Self profile fetch failed: ${err.message}`);
      }
    }
    try {
      await this._groupService.getGroupList(true);
    } catch (err) {
      console.warn(`[protocol] Initial group list fetch failed: ${err.message}`);
    }
    try {
      await this._buddyService.getBuddyList(true);
    } catch (err) {
      console.warn(`[protocol] Initial friend list fetch failed: ${err.message}`);
    }
  }

  getMsgService() { return this._msgService; }
  getGroupService() { return this._groupService; }
  getBuddyService() { return this._buddyService; }
  getProfileService() { return this._profileService; }
  getProfileLikeService() { return this._profileLikeService; }
  getRichMediaService() { return this._richMediaService; }

  _emitKernelEvent(listenerName, eventName, data) {
    this.bridge._dispatchKernelEvent(listenerName, eventName, data);
  }

  _buildMsgService() {
    return {
      addKernelMsgListener: (listener) => {
        if (listener) this._msgListeners.add(listener);
        return listener;
      },
      removeKernelMsgListener: (listener) => {
        this._msgListeners.delete(listener);
      },
      sendMsg: async (_msgId, peer, elements) => {
        const pbElems = msgProto.encodeNtElementsToPb(elements, {
          resolveUid: (u) => this._resolveUid(u),
        });
        if (pbElems.length === 0) {
          throw new Error("No supported message elements to send (rich media upload arrives in Phase 3)");
        }

        const isGroup = peer.chatType === 2;
        let res;
        let msgId;
        if (isGroup) {
          const groupUin = Number(peer.peerUid);
          res = await msgProto.sendGroupMessage(this.protocolClient, groupUin, pbElems);
          msgId = `2_${groupUin}_${res.sequence}`;
          this.recordMsgMeta(msgId, {
            chatType: 2,
            groupUin,
            msgSeq: res.sequence,
            clientSeq: res.clientSequence,
            random: res.random,
            timestamp: res.sendTime || Math.floor(Date.now() / 1000),
            msgId,
          });
        } else {
          const peerUid = String(peer.peerUid || "");
          const peerUin = Number(this._resolveUin(peerUid)) || 0;
          const uid = this._resolveUid(peerUid) || peerUid;
          res = await msgProto.sendFriendMessage(this.protocolClient, peerUin, uid, pbElems);
          msgId = `1_${uid}_${res.sequence || res.clientSequence}`;
          this.recordMsgMeta(msgId, {
            chatType: 1,
            peerUin,
            peerUid: uid,
            msgSeq: res.sequence,
            clientSeq: res.clientSequence,
            random: res.random,
            timestamp: res.sendTime || Math.floor(Date.now() / 1000),
            msgId,
          });
        }

        const sentRecord = {
          msgId,
          msgSeq: String(res.sequence || res.clientSequence || 0),
          msgTime: String(res.sendTime || Math.floor(Date.now() / 1000)),
          msgRandom: String(res.random),
          chatType: peer.chatType,
          peerUid: String(peer.peerUid),
          peerUin: isGroup ? String(peer.peerUid) : this._resolveUin(peer.peerUid),
          senderUin: String(this.bridge.selfInfo.uin),
          senderUid: String(this.bridge.selfInfo.uid),
          sendNickName: this.bridge.selfInfo.nickName || "",
          elements,
        };
        for (const l of this._msgListeners) {
          try { l.onAddSendMsg?.(sentRecord); } catch {}
        }
        this._emitKernelEvent("nodeIKernelMsgListener", "onAddSendMsg", sentRecord);
        return { result: 0, msgId };
      },
      recallMsg: async (peer, msgIds) => {
        const list = Array.isArray(msgIds) ? msgIds : [msgIds];
        for (const id of list) {
          const meta = this._msgMeta.get(String(id));
          if (peer.chatType === 2) {
            const seq = meta?.msgSeq ?? Number(String(id).split("_").pop());
            if (!seq) throw new Error(`Cannot resolve group msgSeq for recall: ${id}`);
            await msgProto.recallGroupMessage(this.protocolClient, Number(peer.peerUid), seq);
          } else {
            if (!meta) throw new Error(`Cannot recall uncached friend message: ${id}`);
            await msgProto.recallFriendMessage(this.protocolClient, meta.peerUid || peer.peerUid, {
              clientSequence: meta.clientSeq,
              messageSequence: meta.msgSeq,
              random: meta.random,
              timestamp: meta.timestamp,
            });
          }
        }
        return { result: 0 };
      },
      sendPoke: async (peer, targetUin) => {
        const uin = Number(targetUin || this._resolveUin(peer?.peerUid));
        if (peer?.chatType === 2) {
          await oidb.sendPoke(this.protocolClient, uin, { groupUin: Number(peer.peerUid) });
        } else {
          await oidb.sendPoke(this.protocolClient, uin, { friendUin: uin });
        }
        return { result: 0 };
      },
      getRichMediaFilePathForGuild: () => "",
      downloadRichMedia: async () => ({ result: 0 }),
    };
  }

  _buildGroupService() {
    return {
      getGroupList: async () => {
        const groups = await oidb.fetchGroups(this.protocolClient);
        this._emitKernelEvent("nodeIKernelGroupListener", "onGroupListUpdate", [0, groups]);
        return { result: 0, groupList: groups };
      },
      createMemberListScene: (groupCode) => {
        const id = `proto_scene_${++this._sceneSeq}`;
        this._memberScenes.set(id, { groupCode: String(groupCode), done: false });
        return id;
      },
      getNextMemberList: async (sceneId) => {
        const scene = this._memberScenes.get(sceneId);
        if (!scene || scene.done) {
          return { errCode: 0, result: { infos: new Map(), finish: true } };
        }
        scene.done = true;
        const members = await oidb.fetchGroupMembers(this.protocolClient, Number(scene.groupCode));
        const infos = new Map();
        for (const m of members) {
          if (m.uid) this.recordUinUid(m.uin, m.uid);
          infos.set(m.uid || m.uin, m);
        }
        return { errCode: 0, result: { infos, finish: true } };
      },
      destroyMemberListScene: async (sceneId) => {
        this._memberScenes.delete(sceneId);
      },
      setMemberShutUp: async (groupCode, list) => {
        for (const item of list || []) {
          const uid = this._resolveUid(item.uid);
          await oidb.setMemberMute(this.protocolClient, Number(groupCode), uid, item.timeStamp);
        }
        return { result: 0 };
      },
      setGroupShutUp: async (groupCode, enable) => {
        await oidb.setGroupWholeMute(this.protocolClient, Number(groupCode), Boolean(enable));
        return { result: 0 };
      },
      kickMember: async (groupCode, uids, refuseForever = false, reason = "") => {
        for (const uid of uids || []) {
          await oidb.kickMember(this.protocolClient, Number(groupCode), this._resolveUid(uid), refuseForever, reason);
        }
        return { result: 0 };
      },
      setMemberRole: async (groupCode, uid, role) => {
        // NTQQ role: 3 = admin, 2 = member
        const isAdmin = Number(role) === 3 || role === true;
        await oidb.setMemberAdmin(this.protocolClient, Number(groupCode), this._resolveUid(uid), isAdmin);
        return { result: 0 };
      },
      modifyMemberCardName: async (groupCode, uid, card) => {
        await oidb.setMemberCard(this.protocolClient, Number(groupCode), this._resolveUid(uid), card);
        return { result: 0 };
      },
      modifyGroupName: async (groupCode, name) => {
        await oidb.setGroupName(this.protocolClient, Number(groupCode), name);
        return { result: 0 };
      },
      quitGroup: async (groupCode) => {
        await oidb.quitGroup(this.protocolClient, Number(groupCode));
        return { result: 0 };
      },
      sendPoke: async (groupCode, targetUin) => {
        await oidb.sendPoke(this.protocolClient, Number(targetUin), { groupUin: Number(groupCode) });
        return { result: 0 };
      },
    };
  }

  _buildBuddyService() {
    return {
      getBuddyList: async () => {
        const { friends, categories } = await oidb.fetchFriends(this.protocolClient);
        const byCat = new Map();
        for (const fr of friends) {
          this.recordUinUid(fr.uin, fr.uid);
          if (!byCat.has(fr.categoryId)) {
            byCat.set(fr.categoryId, {
              categoryId: fr.categoryId,
              categroyName: categories.get(fr.categoryId) || "",
              buddyList: [],
            });
          }
          byCat.get(fr.categoryId).buddyList.push(fr);
        }
        const payload = Array.from(byCat.values());
        this._emitKernelEvent("nodeIKernelBuddyListener", "onBuddyListChange", payload);
        return { result: 0, data: payload };
      },
    };
  }

  _buildProfileService() {
    return {
      getUidByUin: async (_tag, uins) => {
        const map = new Map();
        for (const u of uins || []) {
          const uid = this._resolveUid(u);
          if (uid) map.set(String(u), uid);
        }
        return map;
      },
      getUinByUid: async (_tag, uids) => {
        const map = new Map();
        for (const id of uids || []) {
          const uin = this._resolveUin(id);
          if (uin) map.set(String(id), uin);
        }
        return map;
      },
      getUserSimpleInfo: async (_force, uids) => {
        const resultMap = new Map();
        for (const uid of uids || []) {
          try {
            const info = uid.startsWith("u_")
              ? await oidb.fetchUserInfoByUid(this.protocolClient, uid)
              : await oidb.fetchUserInfoByUin(this.protocolClient, Number(uid));
            if (info?.uin && uid.startsWith("u_")) this.recordUinUid(info.uin, uid);
            resultMap.set(uid, {
              uid,
              uin: String(info.uin || ""),
              nick: info.nickname,
              coreInfo: {
                uid,
                uin: String(info.uin || ""),
                nick: info.nickname,
                remark: info.remark,
              },
              baseInfo: {
                age: info.age,
                sex: info.gender,
                longNick: info.bio,
                qid: info.qid,
              },
            });
          } catch {}
        }
        if (resultMap.size > 0) {
          this._emitKernelEvent("nodeIKernelProfileListener", "onProfileSimpleChanged", resultMap);
        }
        return { result: 0 };
      },
    };
  }

  _buildProfileLikeService() {
    return {
      setBuddyProfileLike: async ({ friendUid, doLikeCount = 1 } = {}) => {
        const uid = this._resolveUid(friendUid);
        if (!uid) throw new Error(`Cannot resolve UID for profile like: ${friendUid}`);
        await oidb.sendProfileLike(this.protocolClient, uid, doLikeCount);
        return { result: 0 };
      },
    };
  }

  _buildRichMediaService() {
    return {
      getGroupFileList: async () => { throw new Error("Group files not yet implemented in protocol mode (Phase 3)"); },
      getGroupSpace: async () => { throw new Error("Group files not yet implemented in protocol mode (Phase 3)"); },
    };
  }
}

module.exports = { ProtocolSession };
