"use strict";

const fs = require("node:fs");
const path = require("node:path");
const oidb = require("./oidb");
const msgProto = require("./message");
const { HighwayUploader } = require("./highway");
const {
  getRichMediaDownloadUrl,
  sendLongMsg,
  recvLongMsg,
  buildForwardArkJson,
} = require("./richmedia");
const { registerImageFile, downloadFile } = require("../onebot/message");
const { MsgMetaStore } = require("./msg-store");

const MAX_MSG_META_CACHE = 5000;
const MEDIA_CACHE_DIR = "/tmp/waylay-protocol-media";

/**
 * NTQQ-compatible service facade backed by ProtocolClient (Phase 2 + Phase 3).
 *
 * Implements the 6 session services consumed by src/onebot/actions.js and
 * src/milky/actions.js so both OneBot v11 and Milky work without adapter changes.
 */
class ProtocolSession {
  constructor(bridge, client, { highwayFetch = null, msgStore = null } = {}) {
    this.isProtocolSession = true;
    this.bridge = bridge;
    this.protocolClient = client;
    this.highway = new HighwayUploader(client, {
      fetchImpl: highwayFetch || bridge.config?.highwayFetch || globalThis.fetch,
    });

    this._uinToUid = new Map();
    this._uidToUin = new Map();
    this._msgStore = msgStore || bridge?.msgStore || new MsgMetaStore({ maxEntries: MAX_MSG_META_CACHE });
    this._mediaNodes = new Map(); // elementId or md5 -> { indexNodeBuf, isGroup, kind, fileName, md5Hex }
    this._memberScenes = new Map(); // sceneId -> { groupCode, done }
    this._sceneSeq = 0;
    this._fileReqSeq = 0;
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
    this._msgStore.record(msgId, meta);
  }

  getMsgMeta(msgId) {
    return this._msgStore.get(msgId);
  }

  resolveMsgIdBySeq(chatType, peerKey, seq) {
    return this._msgStore.resolveMsgIdBySeq(chatType, peerKey, seq) || `${chatType}_${peerKey}_${seq}`;
  }

  flushMsgStore() {
    this._msgStore.flush();
  }

  recordIncomingMedia(rawMessage) {
    if (!rawMessage?.elements) return;
    const isGroup = rawMessage.chatType === 2;
    for (const el of rawMessage.elements) {
      if (el.picElement?._ntv2IndexNode) {
        const entry = {
          indexNodeBuf: el.picElement._ntv2IndexNode,
          isGroup,
          kind: "image",
          fileName: el.picElement.fileName || `${el.picElement.md5HexStr || "img"}.jpg`,
          md5Hex: el.picElement.md5HexStr || "",
        };
        if (el.elementId) this._mediaNodes.set(el.elementId, entry);
        if (entry.md5Hex) this._mediaNodes.set(entry.md5Hex, entry);
      } else if (el.pttElement?._ntv2IndexNode) {
        const entry = {
          indexNodeBuf: el.pttElement._ntv2IndexNode,
          isGroup,
          kind: "record",
          fileName: el.pttElement.fileName || `${el.pttElement.md5HexStr || "ptt"}.amr`,
          md5Hex: el.pttElement.md5HexStr || "",
        };
        if (el.elementId) this._mediaNodes.set(el.elementId, entry);
        if (entry.md5Hex) this._mediaNodes.set(entry.md5Hex, entry);
      }
    }
    while (this._mediaNodes.size > MAX_MSG_META_CACHE) {
      const oldest = this._mediaNodes.keys().next().value;
      this._mediaNodes.delete(oldest);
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

  /** Bootstrap self nickname, group list, friend list, and Highway upload servers right after login. */
  async bootstrap() {
    const uin = this.protocolClient.session.uin;
    const uid = this.protocolClient.session.uid;
    if (uin) {
      this.recordUinUid(uin, uid);
      try {
        const self = uid
          ? await oidb.fetchUserInfoByUid(this.protocolClient, uid)
          : await oidb.fetchUserInfoByUin(this.protocolClient, uin);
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
    try {
      await this.highway.ensureReady();
    } catch (err) {
      console.warn(`[protocol] Highway server discovery deferred: ${err.message}`);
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
        const isGroup = peer.chatType === 2;
        const groupUin = isGroup ? Number(peer.peerUid) : 0;
        const pbElems = await msgProto.encodeOutgoingElementsAsync(elements, {
          client: this.protocolClient,
          highway: this.highway,
          isGroup,
          groupUin,
          peerUid: peer.peerUid,
          resolveUid: (u) => this._resolveUid(u),
        });
        if (pbElems.length === 0) {
          throw new Error("No supported message elements to send");
        }

        let res;
        let msgId;
        if (isGroup) {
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
          const meta = this.getMsgMeta(id);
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
      setEmojiLike: async (peer, msgSeq, emojiId, emojiType, isAdd = true) => {
        if (peer?.chatType !== 2) {
          throw new Error("Message reactions are only supported for group messages");
        }
        const groupUin = Number(peer.peerUid);
        const seq = Number(msgSeq);
        if (!groupUin || !seq) {
          throw new Error("Missing groupUin or msgSeq for setEmojiLike");
        }
        await oidb.setGroupMessageReaction(this.protocolClient, groupUin, seq, String(emojiId), {
          isAdd: isAdd !== false,
          emojiType: emojiType !== undefined && emojiType !== null ? Number(emojiType) : undefined,
        });
        return { result: 0, errMsg: "" };
      },
      setEssenceMessage: async (groupCode, msgSeq, msgRandom, isSet = true) => {
        const groupUin = Number(groupCode);
        const seq = Number(msgSeq);
        const random = Number(msgRandom) || 0;
        if (!groupUin || !seq) {
          throw new Error("Missing groupCode or msgSeq for setEssenceMessage");
        }
        const res = await oidb.setGroupEssence(this.protocolClient, groupUin, seq, random, isSet !== false);
        return { result: 0, wording: res?.wording || "" };
      },
      sendNudge: async (peer, targetUin, chatUin) => {
        const uin = Number(targetUin || this._resolveUin(peer?.peerUid));
        if (peer?.chatType === 2) {
          const groupUin = Number(chatUin || peer.peerUid);
          await oidb.sendPoke(this.protocolClient, uin, { groupUin });
        } else {
          const friendUin = Number(chatUin || this._resolveUin(peer?.peerUid) || uin);
          await oidb.sendPoke(this.protocolClient, uin, { friendUin });
        }
        return { result: 0, errMsg: "" };
      },
      sendPoke: async (peer, targetUin) => {
        return this._msgService.sendNudge(peer, targetUin, peer?.chatType === 2 ? peer.peerUid : targetUin);
      },
      sendForwardNodes: async (peer, nodes) => {
        const isGroup = peer.chatType === 2;
        const peerUin = isGroup ? Number(peer.peerUid) : Number(this._resolveUin(peer.peerUid)) || 0;
        const peerUid = isGroup ? "" : (this._resolveUid(peer.peerUid) || String(peer.peerUid));
        const commonMsgBufs = [];
        const previews = [];

        for (const node of nodes || []) {
          const senderUin = Number(node.uin || this.bridge.selfInfo.uin) || 10000;
          const senderName = String(node.name || senderUin);
          const pbElems = await msgProto.encodeOutgoingElementsAsync(node.elements || [], {
            client: this.protocolClient,
            highway: this.highway,
            isGroup,
            groupUin: isGroup ? peerUin : 0,
            peerUid,
            resolveUid: (u) => this._resolveUid(u),
          });
          commonMsgBufs.push(
            msgProto.encodeForwardCommonMessage({
              senderUin,
              senderName,
              pbElems,
              groupUin: isGroup ? peerUin : 0,
            })
          );
          const previewText = (node.elements || [])
            .map((e) => e.textElement?.content || (e.picElement ? "[图片]" : ""))
            .join("")
            .slice(0, 40);
          previews.push(`${senderName}: ${previewText || "[消息]"}`);
        }

        const resId = await sendLongMsg(this.protocolClient, {
          isGroup,
          peerUin,
          peerUid,
          commonMsgBufs,
        });
        const arkJson = buildForwardArkJson(resId, previews, isGroup ? "群聊的聊天记录" : "聊天记录");
        return this._msgService.sendMsg("0", peer, [{ elementType: 10, arkElement: { bytesData: arkJson } }]);
      },
      getForwardMessages: async (resId, { isGroup = true } = {}) => {
        return recvLongMsg(this.protocolClient, resId, { isGroup });
      },
      getRichMediaFilePathForGuild: (arg) => {
        const md5Hex = (arg?.md5HexStr || "").toLowerCase();
        const fileName = arg?.fileName || "";
        const ext = (path.extname(fileName).slice(1) || "jpg").toLowerCase();
        if (!md5Hex) return "";
        try { fs.mkdirSync(MEDIA_CACHE_DIR, { recursive: true }); } catch {}
        return path.join(MEDIA_CACHE_DIR, `${md5Hex}.${ext}`);
      },
      downloadRichMedia: async (req) => {
        const entry = this._mediaNodes.get(req?.elementId) || this._mediaNodes.get((req?.md5HexStr || "").toLowerCase());
        if (!entry) return { result: -1 };
        const url = await getRichMediaDownloadUrl(this.protocolClient, entry.indexNodeBuf, {
          isGroup: entry.isGroup,
          kind: entry.kind,
        });
        const ext = (path.extname(entry.fileName).slice(1) || "jpg").toLowerCase();
        const dest = req?.filePath || path.join(MEDIA_CACHE_DIR, `${entry.md5Hex || Date.now()}.${ext}`);
        try { fs.mkdirSync(path.dirname(dest), { recursive: true }); } catch {}
        await downloadFile(url, dest);
        if (entry.md5Hex) registerImageFile(`${entry.md5Hex}.${ext}`, dest);
        return { result: 0, filePath: dest, url };
      },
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
        const isAdmin = Number(role) === 3 || role === true;
        await oidb.setMemberAdmin(this.protocolClient, Number(groupCode), this._resolveUid(uid), isAdmin);
        return { result: 0 };
      },
      modifyMemberCardName: async (groupCode, uid, card) => {
        await oidb.setMemberCard(this.protocolClient, Number(groupCode), this._resolveUid(uid), card);
        return { result: 0 };
      },
      modifyMemberSpecialTitle: async (groupCode, uid, title) => {
        await oidb.setMemberTitle(this.protocolClient, Number(groupCode), this._resolveUid(uid), title);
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
      operateGroupNotify: async (arg) => {
        await oidb.setGroupRequest(this.protocolClient, {
          groupUin: Number(arg?.groupCode || arg?.groupId || 0),
          sequence: arg?.seq || 0,
          eventType: Number(arg?.type || 1),
          accept: Number(arg?.operateType) === 1 ? 1 : 2,
          reason: arg?.doubtfulReason || arg?.reason || "",
        });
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
      approveOrRejectFriendRequest: async (arg) => {
        const uid = this._resolveUid(arg?.friendUid || arg?.uin);
        await oidb.setFriendRequest(this.protocolClient, uid, Boolean(arg?.accept));
        return { result: 0 };
      },
      delBuddy: async (arg) => {
        const uid = this._resolveUid(arg?.friendUid || arg);
        await oidb.deleteFriend(this.protocolClient, uid, Boolean(arg?.tempBlock));
        return { result: 0 };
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
        return { uidInfo: map };
      },
      getUinByUid: async (_tag, uids) => {
        const map = new Map();
        for (const id of uids || []) {
          const uin = this._resolveUin(id);
          if (uin) map.set(String(id), uin);
        }
        return { uinInfo: map };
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
        return { result: 0, profileMap: resultMap };
      },
      getPsKeys: async (domains) => oidb.fetchPsKeys(this.protocolClient, domains),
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
      getGroupFileList: (groupCode, param = {}) => {
        const reqId = ++this._fileReqSeq;
        const folderId = param?.folderId || "/";
        const startIndex = Number(param?.startIndex) || 0;
        const fileCount = Number(param?.fileCount) || 100;
        Promise.resolve()
          .then(async () => {
            const { files, folders } = await oidb.fetchGroupFileList(this.protocolClient, Number(groupCode), {
              folderId,
              startIndex,
              fileCount,
            });
            const item = [
              ...folders.map((folderInfo) => ({ folderInfo })),
              ...files.map((fileInfo) => ({ fileInfo })),
            ];
            this._emitKernelEvent("nodeIKernelRichMediaListener", "onGroupFileInfoUpdate", {
              reqId,
              retCode: 0,
              item,
            });
          })
          .catch((err) => {
            this._emitKernelEvent("nodeIKernelRichMediaListener", "onGroupFileInfoUpdate", {
              reqId,
              retCode: Number(err?.retCode) || -1,
              item: [],
            });
          });
        return reqId;
      },
      getGroupSpace: async (groupCode) => {
        const { totalSpace, usedSpace } = await oidb.fetchGroupFileSpace(this.protocolClient, Number(groupCode));
        return {
          result: 0,
          groupSpaceResult: {
            totalSpace,
            usedSpace,
          },
        };
      },
      getGroupFileCount: async (groupCode) => {
        return oidb.fetchGroupFileCount(this.protocolClient, Number(groupCode));
      },
      getGroupFileUrl: async (groupCode, fileId, busId = 102, fileName = "") => {
        return oidb.fetchGroupFileDownloadUrl(this.protocolClient, Number(groupCode), String(fileId), {
          busId: Number(busId) || 102,
          fileName: String(fileName || ""),
        });
      },
      deleteGroupFile: async (groupCode, busIds, fileIds, parentFolderId = "/") => {
        const files = Array.isArray(fileIds) ? fileIds : [fileIds];
        const buses = Array.isArray(busIds) ? busIds : [busIds];
        for (let i = 0; i < files.length; i++) {
          const fid = files[i];
          if (!fid) continue;
          await oidb.deleteGroupFile(this.protocolClient, Number(groupCode), String(fid), {
            busId: Number(buses[i] ?? buses[0] ?? 102) || 102,
            parentFolderId,
          });
        }
        return { result: 0 };
      },
      moveGroupFile: async (groupCode, busIds, fileIds, targetFolderId = "/", parentFolderId = "/") => {
        const files = Array.isArray(fileIds) ? fileIds : [fileIds];
        const buses = Array.isArray(busIds) ? busIds : [busIds];
        for (let i = 0; i < files.length; i++) {
          const fid = files[i];
          if (!fid) continue;
          await oidb.moveGroupFile(
            this.protocolClient,
            Number(groupCode),
            String(fid),
            targetFolderId || "/",
            {
              busId: Number(buses[i] ?? buses[0] ?? 102) || 102,
              parentFolderId,
            }
          );
        }
        return { result: 0 };
      },
      createGroupFolder: async (groupCode, folderName, parentFolderId = "/") => {
        const created = await oidb.createGroupFolder(this.protocolClient, Number(groupCode), String(folderName), {
          parentFolderId,
        });
        return { result: 0, ...created };
      },
      deleteGroupFolder: async (groupCode, folderId) => {
        await oidb.deleteGroupFolder(this.protocolClient, Number(groupCode), String(folderId));
        return { result: 0 };
      },
      renameGroupFolder: async (groupCode, folderId, newName) => {
        await oidb.renameGroupFolder(this.protocolClient, Number(groupCode), String(folderId), String(newName));
        return { result: 0 };
      },
    };
  }
}

module.exports = { ProtocolSession, MAX_MSG_META_CACHE };
