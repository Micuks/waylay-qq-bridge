"use strict";

const { encodePb, decodePb, encodeVarint } = require("./pb");

const UserInfoKey = Object.freeze({
  AVATAR: 101,
  BIO: 102,
  REMARK: 103,
  LEVEL: 105,
  BUSINESS_LIST: 107,
  NICKNAME: 20002,
  COUNTRY: 20003,
  GENDER: 20009,
  CITY: 20020,
  SCHOOL: 20021,
  REGISTER_TIME: 20026,
  AGE: 20037,
  QID: 27394,
});

const USER_INFO_FETCH_KEYS = [
  UserInfoKey.NICKNAME,
  UserInfoKey.BIO,
  UserInfoKey.GENDER,
  UserInfoKey.REMARK,
  UserInfoKey.LEVEL,
  UserInfoKey.COUNTRY,
  UserInfoKey.CITY,
  UserInfoKey.SCHOOL,
  UserInfoKey.REGISTER_TIME,
  UserInfoKey.AGE,
  UserInfoKey.QID,
];

function encodePackedVarints(nums) {
  return Buffer.concat(nums.map((n) => encodeVarint(n)));
}

function decodePropsMap(msg) {
  const numbers = new Map();
  const strings = new Map();
  if (!msg) return { numbers, strings };
  for (const entry of msg.messages(1)) {
    numbers.set(entry.int32(1), entry.int32(2));
  }
  for (const entry of msg.messages(2)) {
    strings.set(entry.int32(1), entry.string(2));
  }
  return { numbers, strings };
}

/** Map Oidb 0xfe7_3 permission (0=member, 1=owner, 2=admin) to NTQQ role (2=member, 3=admin, 4=owner). */
function permissionToNtRole(permission) {
  if (permission === 1) return 4; // owner
  if (permission === 2) return 3; // admin
  return 2; // member
}

/** Fetch group list (OidbSvcTrpcTcp.0xfe5_2). */
async function fetchGroups(client) {
  const body = encodePb((w) => {
    w.message(1, (cfg) => {
      cfg.message(1, (c1) => {
        for (const f of [1, 2, 3, 4, 5, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32, 5001, 5002, 5003]) {
          c1.bool(f, true);
        }
      });
      cfg.message(2, (c2) => {
        for (const f of [1, 2, 3, 4, 5, 6, 7, 8]) c2.bool(f, true);
      });
      cfg.message(3, (c3) => {
        c3.bool(5, true);
        c3.bool(6, true);
      });
    });
  });

  const resp = decodePb(await client.callOidb(0xfe5, 2, body));
  return resp.messages(2).map((g) => {
    const groupUin = Number(g.varint(3));
    const info = g.message(4);
    const custom = g.message(5);
    return {
      groupCode: String(groupUin),
      groupUin,
      groupName: info?.string(5) || "",
      remarkName: custom?.string(3) || "",
      maxMember: info?.int32(3) || 0,
      memberCount: info?.int32(4) || 0,
      ownerUid: info?.message(1)?.string(2) || "",
      createdTime: Number(info?.varint(2) || 0n),
    };
  });
}

/** Fetch paginated friend list (OidbSvcTrpcTcp.0xfd4_1). */
async function fetchFriends(client) {
  const allFriends = [];
  const categories = new Map();
  let nextUin = null;

  for (let page = 0; page < 50; page++) {
    const body = encodePb((w) => {
      w.varint(2, 300);
      w.message(5, (cookie) => {
        if (nextUin != null) cookie.varint(1, nextUin);
      });
      w.varint(6, 1);
      w.message(10001, (biz) => {
        biz.varint(1, 1);
        biz.message(2, (busi) => {
          busi.bytes(1, encodePackedVarints([
            UserInfoKey.BIO,
            UserInfoKey.REMARK,
            UserInfoKey.NICKNAME,
            UserInfoKey.QID,
            UserInfoKey.AGE,
            UserInfoKey.GENDER,
          ]));
        });
      });
      w.message(10001, (biz) => {
        biz.varint(1, 4);
        biz.message(2, (busi) => {
          busi.bytes(1, encodePackedVarints([100, 101, 102]));
        });
      });
      w.bytes(10002, encodePackedVarints([13579]));
    });

    const resp = decodePb(await client.callOidb(0xfd4, 1, body));
    for (const cat of resp.messages(102)) {
      const id = cat.int32(1);
      const name = cat.string(2);
      if (name || !categories.has(id)) categories.set(id, name);
    }

    for (const fr of resp.messages(101)) {
      const uid = fr.string(1);
      const categoryId = fr.int32(2);
      const uin = Number(fr.varint(3));
      const biz1 = fr.messages(10001).find((e) => e.int32(1) === 1)?.message(2);
      const { numbers, strings } = decodePropsMap(biz1);
      allFriends.push({
        uin: String(uin),
        uid,
        nick: strings.get(UserInfoKey.NICKNAME) || "",
        remark: strings.get(UserInfoKey.REMARK) || "",
        bio: strings.get(UserInfoKey.BIO) || "",
        qid: strings.get(UserInfoKey.QID) || "",
        age: numbers.get(UserInfoKey.AGE) || 0,
        gender: numbers.get(UserInfoKey.GENDER) || 0,
        categoryId,
        categoryName: categories.get(categoryId) || "",
      });
    }

    const cookieMsg = resp.message(2);
    const cookieNext = cookieMsg && cookieMsg.has(1) ? Number(cookieMsg.varint(1)) : null;
    if (!cookieNext || resp.bool(3)) break;
    nextUin = cookieNext;
  }

  return { friends: allFriends, categories };
}

/** Fetch paginated group member list (OidbSvcTrpcTcp.0xfe7_3). */
async function fetchGroupMembers(client, groupUin) {
  const gid = BigInt(groupUin);
  const members = [];
  let cookie = null;

  for (let page = 0; page < 50; page++) {
    const body = encodePb((w) => {
      w.varint(1, gid);
      w.varint(2, 5);
      w.varint(3, 2);
      w.message(4, (b) => {
        for (const f of [10, 11, 12, 17, 100, 101, 102, 107]) b.bool(f, true);
      });
      if (cookie && cookie.length > 0) w.bytes(15, cookie);
    });

    const resp = decodePb(await client.callOidb(0xfe7, 3, body));
    for (const m of resp.messages(2)) {
      const id = m.message(1);
      const uid = id?.string(2) || "";
      const uin = String(id?.varint(4) || 0n);
      const permission = m.int32(107);
      members.push({
        uin,
        uid,
        nick: m.string(10),
        cardName: m.message(11)?.string(2) || "",
        memberSpecialTitle: m.string(17),
        memberLevel: m.message(12)?.int32(2) || 0,
        joinTime: Number(m.varint(100) || 0n),
        lastSpeakTime: Number(m.varint(101) || 0n),
        shutUpTime: Number(m.varint(102) || 0n),
        role: permissionToNtRole(permission),
      });
    }

    const nextCookie = resp.bytes(15);
    if (!nextCookie || nextCookie.length === 0) break;
    cookie = nextCookie;
  }

  return members;
}

function parseUserInfoResp(buf) {
  const resp = decodePb(buf);
  const body = resp.message(1);
  const uin = Number(body?.varint(3) || 0n);
  const { numbers, strings } = decodePropsMap(body?.message(2));
  return {
    uin,
    nickname: strings.get(UserInfoKey.NICKNAME) || "",
    bio: strings.get(UserInfoKey.BIO) || "",
    gender: numbers.get(UserInfoKey.GENDER) || 0,
    remark: strings.get(UserInfoKey.REMARK) || "",
    level: numbers.get(UserInfoKey.LEVEL) || 0,
    country: strings.get(UserInfoKey.COUNTRY) || "",
    city: strings.get(UserInfoKey.CITY) || "",
    school: strings.get(UserInfoKey.SCHOOL) || "",
    registerTime: numbers.get(UserInfoKey.REGISTER_TIME) || 0,
    age: numbers.get(UserInfoKey.AGE) || 0,
    qid: strings.get(UserInfoKey.QID) || "",
  };
}

async function fetchUserInfoByUin(client, uin) {
  const body = encodePb((w) => {
    w.varint(1, BigInt(uin));
    for (const k of USER_INFO_FETCH_KEYS) {
      w.message(3, (kw) => kw.varint(1, k));
    }
  });
  return parseUserInfoResp(await client.callOidb(0xfe1, 2, body, { reserved: true, ssoReservedMsgType: 0 }));
}

async function fetchUserInfoByUid(client, uid) {
  const body = encodePb((w) => {
    w.string(1, String(uid));
    for (const k of USER_INFO_FETCH_KEYS) {
      w.message(3, (kw) => kw.varint(1, k));
    }
  });
  return parseUserInfoResp(await client.callOidb(0xfe1, 2, body));
}

async function setMemberMute(client, groupUin, memberUid, durationSec) {
  const body = encodePb((w) => {
    w.varint(1, BigInt(groupUin));
    w.varint(2, 1);
    w.message(3, (b) => {
      b.string(1, String(memberUid));
      b.varint(2, Math.max(0, Number(durationSec) || 0));
    });
  });
  await client.callOidb(0x1253, 1, body);
}

async function setGroupWholeMute(client, groupUin, enable) {
  const body = encodePb((w) => {
    w.varint(1, BigInt(groupUin));
    w.message(2, (st) => {
      st.varint(17, enable ? -1 : 0);
    });
  });
  await client.callOidb(0x89a, 0, body);
}

async function kickMember(client, groupUin, memberUid, rejectAddRequest = false, reason = "") {
  const body = encodePb((w) => {
    w.varint(1, BigInt(groupUin));
    w.varint(2, 0);
    w.string(3, String(memberUid));
    w.bool(4, Boolean(rejectAddRequest));
    if (reason) w.string(5, String(reason));
  });
  await client.callOidb(0x8a0, 1, body);
}

async function setMemberAdmin(client, groupUin, memberUid, isAdmin) {
  const body = encodePb((w) => {
    w.varint(1, BigInt(groupUin));
    w.string(2, String(memberUid));
    w.bool(3, Boolean(isAdmin));
  });
  await client.callOidb(0x1096, 1, body);
}

async function setMemberCard(client, groupUin, memberUid, card) {
  const body = encodePb((w) => {
    w.varint(1, BigInt(groupUin));
    w.message(3, (m) => {
      m.string(1, String(memberUid));
      m.bytes(8, Buffer.from(String(card || ""), "utf8"));
    });
  });
  await client.callOidb(0x8fc, 3, body);
}

async function setGroupName(client, groupUin, name) {
  const body = encodePb((w) => {
    w.varint(1, BigInt(groupUin));
    w.string(2, String(name || ""));
  });
  await client.callOidb(0x89a, 15, body);
}

async function quitGroup(client, groupUin) {
  const body = encodePb((w) => {
    w.varint(1, BigInt(groupUin));
  });
  await client.callOidb(0x1097, 1, body);
}

async function sendPoke(client, targetUin, { groupUin = 0, friendUin = 0 } = {}) {
  const body = encodePb((w) => {
    w.varint(1, BigInt(targetUin));
    if (groupUin) w.varint(2, BigInt(groupUin));
    if (friendUin) w.varint(5, BigInt(friendUin));
    w.varint(6, 0);
  });
  await client.callOidb(0xed3, 1, body);
}

async function sendProfileLike(client, targetUid, count = 1) {
  const body = encodePb((w) => {
    w.string(11, String(targetUid));
    w.varint(12, 71);
    w.varint(13, Math.max(1, Number(count) || 1));
  });
  await client.callOidb(0x7e5, 104, body);
}

async function setGroupRequest(client, { groupUin, sequence, eventType = 1, accept = 1, reason = "", filtered = false }) {
  const body = encodePb((w) => {
    w.varint(1, accept);
    w.message(2, (b) => {
      b.varint(1, BigInt(sequence));
      b.varint(2, eventType);
      b.varint(3, BigInt(groupUin));
      if (reason) b.string(4, String(reason));
    });
  });
  await client.callOidb(0x10c8, filtered ? 2 : 1, body);
}

async function setFriendRequest(client, targetUid, accept = true) {
  const body = encodePb((w) => {
    w.varint(1, accept ? 3 : 5);
    w.string(2, String(targetUid));
  });
  await client.callOidb(0xb5d, 44, body);
}

async function deleteFriend(client, friendUid, block = false) {
  const body = encodePb((w) => {
    w.message(1, (b) => {
      b.string(1, String(friendUid));
      b.message(2, (f2) => {
        f2.varint(1, 130);
        f2.varint(2, 109);
        f2.message(3, (f3) => {
          f3.varint(1, 8);
          f3.varint(2, 8);
          f3.varint(3, 50);
        });
      });
      b.bool(3, Boolean(block));
    });
  });
  await client.callOidb(0x126b, 0, body);
}

async function setMemberTitle(client, groupUin, memberUid, title = "") {
  const body = encodePb((w) => {
    w.varint(1, BigInt(groupUin));
    w.message(3, (m) => {
      m.string(1, String(memberUid));
      m.bytes(5, Buffer.from(String(title || ""), "utf8"));
      m.varint(6, -1);
      m.bytes(7, Buffer.from(String(title || ""), "utf8"));
    });
  });
  await client.callOidb(0x8fc, 2, body);
}

async function fetchPsKeys(client, domains = []) {
  const body = encodePb((w) => {
    for (const d of domains) w.string(1, String(d));
  });
  const resp = decodePb(await client.callOidb(0x102a, 0, body));
  const out = {};
  for (const entry of resp.messages(1)) {
    const key = entry.string(1);
    const val = entry.string(2);
    if (key) out[key] = val;
  }
  return out;
}

const oidbExt = require("./oidb-ext");

module.exports = {
  UserInfoKey,
  permissionToNtRole,
  fetchGroups,
  fetchFriends,
  fetchGroupMembers,
  fetchUserInfoByUin,
  fetchUserInfoByUid,
  setMemberMute,
  setGroupWholeMute,
  kickMember,
  setMemberAdmin,
  setMemberCard,
  setGroupName,
  quitGroup,
  sendPoke,
  sendProfileLike,
  setGroupRequest,
  setFriendRequest,
  deleteFriend,
  setMemberTitle,
  fetchPsKeys,
  ...oidbExt,
};
