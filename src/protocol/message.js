"use strict";

const crypto = require("node:crypto");
const zlib = require("node:zlib");
const { encodePb, decodePb, encodeVarint } = require("./pb");
const { RequestType, EncryptType } = require("./sso");

const PushMsgType = Object.freeze({
  GROUP_MESSAGE: 82,
  FRIEND_MESSAGE: 166,
  TEMP_MESSAGE: 141,
  EVENT_0x210: 0x210,
  EVENT_0x2DC: 0x2dc,
});

function buildSyntheticMsgId(chatType, peerKey, seq, msgUid) {
  if (msgUid && BigInt(msgUid) !== 0n) return String(msgUid);
  return `${chatType}_${peerKey}_${seq}`;
}

function decodeIncomingElem(elem) {
  const out = [];

  // 1: Text / @mention
  const textMsg = elem.message(1);
  if (textMsg) {
    const content = textMsg.string(1);
    const pbResv = textMsg.bytes(12);
    const attr6 = textMsg.bytes(3);
    let atType = 0;
    let atUin = "0";
    let atUid = "";

    if (pbResv.length > 0) {
      try {
        const resv = decodePb(pbResv);
        const type = resv.int32(3);
        if (type === 1) {
          atType = 1; // @all
        } else if (type === 2) {
          atType = 2; // @member
          atUin = String(resv.varint(4) || 0n);
          atUid = resv.string(9);
        }
      } catch {}
    } else if (attr6.length >= 11 && attr6[6] <= 1) {
      // Legacy attr6Buf mention format: [0..1 count][2..3 start][4..5 len][6 flag][7..10 uin]
      const flag = attr6[6];
      if (flag === 1) {
        atType = 1;
      } else {
        const uin = attr6.readUInt32BE(7);
        if (uin > 0) {
          atType = 2;
          atUin = String(uin);
        }
      }
    }

    if (atType === 1) {
      out.push({
        elementType: 1,
        textElement: { content: content || "@全体成员", atType: 1, atUid: "0", atNtUid: "" },
      });
    } else if (atType === 2) {
      out.push({
        elementType: 1,
        textElement: { content: content || `@${atUin}`, atType: 2, atUid: atUin, atNtUid: atUid },
      });
    } else if (content) {
      out.push({
        elementType: 1,
        textElement: { content, atType: 0, atUid: "0", atNtUid: "" },
      });
    }
  }

  // 2: Face
  const faceMsg = elem.message(2);
  if (faceMsg) {
    out.push({
      elementType: 6,
      faceElement: { faceIndex: faceMsg.int32(1), faceType: 1 },
    });
  }

  // 45: SourceMsg (Reply)
  const srcMsg = elem.message(45);
  if (srcMsg) {
    let origSeq = 0n;
    const rawSeqs = srcMsg.all(1);
    if (rawSeqs.length > 0) {
      const first = rawSeqs[0];
      if (first.wireType === 0) {
        origSeq = first.value;
      } else if (first.wireType === 2 && first.value.length > 0) {
        // packed varints: read first varint
        let v = 0n;
        let shift = 0n;
        for (const byte of first.value) {
          v |= BigInt(byte & 0x7f) << shift;
          if ((byte & 0x80) === 0) break;
          shift += 7n;
        }
        origSeq = v;
      }
    }
    const senderUin = String(srcMsg.varint(2) || 0n);
    const pbResv = srcMsg.bytes(8);
    let sourceMsgId = "0";
    if (pbResv.length > 0) {
      try {
        const resv = decodePb(pbResv);
        const id = resv.varint(2, 0n);
        if (id !== 0n) sourceMsgId = String(id);
      } catch {}
    }
    out.push({
      elementType: 7,
      replyElement: {
        replayMsgSeq: String(origSeq),
        replayMsgId: sourceMsgId !== "0" ? sourceMsgId : String(origSeq),
        sourceMsgIdInRecords: sourceMsgId !== "0" ? sourceMsgId : String(origSeq),
        senderUid: senderUin,
        replyMsgTime: String(srcMsg.varint(3) || 0n),
      },
    });
  }

  // 8: CustomFace (group image)
  const customFaceBuf = elem.bytes(8);
  if (customFaceBuf.length > 0) {
    try {
      const cf = decodePb(customFaceBuf);
      const md5Hex = cf.bytes(13).toString("hex");
      const url = cf.string(16) || cf.string(15) || cf.string(14) || "";
      out.push({
        elementType: 2,
        picElement: {
          fileName: cf.string(2) || (md5Hex ? `${md5Hex}.jpg` : ""),
          md5HexStr: md5Hex,
          fileSize: String(cf.uint32(25)),
          picWidth: cf.uint32(22),
          picHeight: cf.uint32(23),
          originImageUrl: url,
          picSubType: cf.message(34)?.int32(1) || 0,
        },
      });
    } catch {}
  }

  // 4: NotOnlineImage (friend image)
  const notOnlineBuf = elem.bytes(4);
  if (notOnlineBuf.length > 0) {
    try {
      const img = decodePb(notOnlineBuf);
      const md5Hex = img.bytes(7).toString("hex");
      const url = img.string(15) || img.string(14) || img.string(12) || "";
      out.push({
        elementType: 2,
        picElement: {
          fileName: img.bytes(1).toString("utf8") || (md5Hex ? `${md5Hex}.jpg` : ""),
          md5HexStr: md5Hex,
          fileSize: String(img.uint32(2)),
          picWidth: img.uint32(9),
          picHeight: img.uint32(8),
          originImageUrl: url,
          picSubType: 0,
        },
      });
    } catch {}
  }

  // 51: LightAppElem (Ark JSON card)
  const lightApp = elem.message(51);
  if (lightApp) {
    const raw = lightApp.bytes(1);
    if (raw.length > 1) {
      let jsonStr = "";
      try {
        jsonStr = raw[0] === 0x01 ? zlib.inflateSync(raw.subarray(1)).toString("utf8") : raw.subarray(1).toString("utf8");
      } catch {
        jsonStr = raw.toString("utf8");
      }
      if (jsonStr) {
        out.push({ elementType: 10, arkElement: { bytesData: jsonStr } });
      }
    }
  }

  return out;
}

/**
 * Decode a `trpc.msg.olpush.OlPushService.MsgPush` SSO push payload.
 * Returns `{ kind: "message", rawMessage, meta }` for group/friend messages,
 * or `{ kind: "other", msgType, subType, commonMessage }`.
 */
function decodePushMsg(payloadBuf, selfUin = 0) {
  const push = decodePb(payloadBuf);
  const msg = push.message(1);
  if (!msg) return null;

  const routing = msg.message(1);
  const content = msg.message(2);
  const body = msg.message(3);
  if (!routing || !content) return null;

  const msgType = content.int32(1);
  const subType = content.int32(2);
  const seq = Number(content.varint(5) || 0n);
  const clientSeq = Number(content.varint(11) || 0n);
  const msgTime = Number(content.varint(6) || 0n) || Math.floor(Date.now() / 1000);
  const msgRandom = content.uint32(4);
  const msgUid = content.varint(12, 0n);

  if (msgType !== PushMsgType.GROUP_MESSAGE && msgType !== PushMsgType.FRIEND_MESSAGE && msgType !== PushMsgType.TEMP_MESSAGE) {
    return { kind: "other", msgType, subType, routing, content, body };
  }

  const fromUin = Number(routing.varint(1) || 0n);
  const fromUid = routing.string(2);
  const toUin = Number(routing.varint(5) || 0n);
  const toUid = routing.string(6);
  const richText = body?.message(1);
  const elements = [];
  if (richText) {
    for (const el of richText.messages(2)) {
      elements.push(...decodeIncomingElem(el));
    }
  }

  if (msgType === PushMsgType.GROUP_MESSAGE) {
    const grp = routing.message(8);
    const groupCode = String(grp?.varint(1) || 0n);
    const groupName = grp?.string(7) || "";
    const groupCard = grp?.string(4) || "";
    const msgId = buildSyntheticMsgId(2, groupCode, seq, msgUid);
    return {
      kind: "message",
      rawMessage: {
        msgId,
        msgSeq: String(seq),
        msgTime: String(msgTime),
        msgRandom: String(msgRandom),
        msgType: 2,
        chatType: 2,
        peerUid: groupCode,
        peerUin: groupCode,
        peerName: groupName,
        senderUin: String(fromUin),
        senderUid: fromUid,
        sendNickName: groupCard || String(fromUin),
        sendMemberName: groupCard,
        senderMemberName: groupCard,
        elements,
      },
      meta: {
        chatType: 2,
        groupUin: Number(groupCode),
        msgSeq: seq,
        clientSeq,
        random: msgRandom,
        timestamp: msgTime,
        msgId,
      },
    };
  }

  // Friend / Temp message
  const isSelf = selfUin && fromUin === Number(selfUin);
  const peerUin = String(isSelf ? toUin : fromUin);
  const peerUid = (isSelf ? toUid : fromUid) || peerUin;
  const chatType = msgType === PushMsgType.TEMP_MESSAGE ? 100 : 1;
  const msgId = buildSyntheticMsgId(chatType, peerUid, seq, msgUid);
  const c2cName = routing.message(7)?.string(6) || "";

  return {
    kind: "message",
    rawMessage: {
      msgId,
      msgSeq: String(seq),
      msgTime: String(msgTime),
      msgRandom: String(msgRandom),
      msgType: 2,
      chatType,
      peerUid,
      peerUin,
      peerName: c2cName,
      senderUin: String(fromUin),
      senderUid: fromUid,
      sendNickName: c2cName || String(fromUin),
      elements,
    },
    meta: {
      chatType,
      peerUin: Number(peerUin),
      peerUid,
      msgSeq: seq,
      clientSeq,
      random: msgRandom,
      timestamp: msgTime,
      msgId,
    },
  };
}

/**
 * Convert NTQQ outgoing elements (from oneBotToNt / milkyToNt) into Protobuf Elem buffers.
 */
function encodeNtElementsToPb(elements, { resolveUid = () => "" } = {}) {
  const pbElems = [];
  for (const el of elements || []) {
    if (el.textElement) {
      const te = el.textElement;
      if (te.atType === 1) {
        pbElems.push(
          encodePb((w) => {
            w.message(1, (t) => {
              t.string(1, te.content || "@全体成员");
              t.bytes(
                12,
                encodePb((r) => {
                  r.varint(3, 1);
                  r.varint(4, 0);
                  r.string(9, "all");
                })
              );
            });
          })
        );
      } else if (te.atType === 2) {
        const uin = Number(te.atUid) || 0;
        const uid = te.atNtUid || resolveUid(String(uin)) || "";
        pbElems.push(
          encodePb((w) => {
            w.message(1, (t) => {
              t.string(1, te.content || `@${uin}`);
              t.bytes(
                12,
                encodePb((r) => {
                  r.varint(3, 2);
                  if (uin) r.varint(4, uin);
                  if (uid) r.string(9, uid);
                })
              );
            });
          })
        );
      } else if (te.content) {
        pbElems.push(
          encodePb((w) => {
            w.message(1, (t) => t.string(1, String(te.content)));
          })
        );
      }
    } else if (el.faceElement) {
      pbElems.push(
        encodePb((w) => {
          w.message(2, (f) => f.varint(1, Number(el.faceElement.faceIndex) || 0));
        })
      );
    } else if (el.replyElement) {
      const re = el.replyElement;
      const origSeq = BigInt(re.replayMsgSeq || re.sourceMsgIdInRecords || 0);
      const senderUin = BigInt(re.senderUid && /^\d+$/.test(String(re.senderUid)) ? re.senderUid : 0);
      const time = BigInt(re.replyMsgTime || 0);
      pbElems.push(
        encodePb((w) => {
          w.message(45, (s) => {
            if (origSeq > 0n) s.bytes(1, encodeVarint(origSeq));
            if (senderUin > 0n) s.varint(2, senderUin);
            if (time > 0n) s.varint(3, time);
            s.varint(4, 1);
          });
        })
      );
    } else if (el.arkElement?.bytesData) {
      const compressed = Buffer.concat([Buffer.from([0x01]), zlib.deflateSync(Buffer.from(el.arkElement.bytesData, "utf8"))]);
      pbElems.push(
        encodePb((w) => {
          w.message(51, (a) => a.bytes(1, compressed));
        })
      );
    }
  }
  return pbElems;
}

function buildPbSendMsgReq({ groupUin = 0, friendUin = 0, friendUid = "", pbElems, clientSequence, random }) {
  return encodePb((w) => {
    w.message(1, (rh) => {
      if (groupUin) {
        rh.message(2, (g) => g.varint(1, BigInt(groupUin)));
      } else {
        rh.message(1, (c) => {
          if (friendUin) c.varint(1, BigInt(friendUin));
          if (friendUid) c.string(2, String(friendUid));
        });
      }
    });
    w.message(2, (ch) => ch.varint(1, 1));
    w.message(3, (body) => {
      body.message(1, (rt) => {
        for (const elemBuf of pbElems) {
          rt.bytes(2, elemBuf);
        }
      });
    });
    w.varint(4, BigInt(clientSequence));
    w.varint(5, random >>> 0);
  });
}

function parsePbSendMsgResp(payload, isGroup) {
  const resp = decodePb(payload);
  return {
    result: resp.int32(1),
    errMsg: resp.string(2),
    sendTime: Number(resp.varint(3) || 0n),
    sequence: Number(isGroup ? resp.varint(11, 0n) : resp.varint(14, 0n)),
  };
}

let _clientSeqCounter = crypto.randomInt(1000, 50000);
function nextClientSeq() {
  _clientSeqCounter = (_clientSeqCounter + 1) & 0x7fffffff;
  return _clientSeqCounter;
}

async function sendGroupMessage(client, groupUin, pbElems) {
  const clientSequence = nextClientSeq();
  const random = crypto.randomInt(0, 0x7fffffff);
  const raw = await client.callService({
    cmd: "MessageSvc.PbSendMsg",
    requestType: RequestType.D2Auth,
    encryptType: EncryptType.WithD2Key,
    build: () => buildPbSendMsgReq({ groupUin, pbElems, clientSequence, random }),
    parse: (_ctx, payload) => parsePbSendMsgResp(payload, true),
  });
  if (raw.result !== 0) {
    throw new Error(`SendGroupMessage failed (${raw.result}): ${raw.errMsg}`);
  }
  return { ...raw, clientSequence, random };
}

async function sendFriendMessage(client, friendUin, friendUid, pbElems) {
  const clientSequence = nextClientSeq();
  const random = crypto.randomInt(0, 0x7fffffff);
  const raw = await client.callService({
    cmd: "MessageSvc.PbSendMsg",
    requestType: RequestType.D2Auth,
    encryptType: EncryptType.WithD2Key,
    build: () => buildPbSendMsgReq({ friendUin, friendUid, pbElems, clientSequence, random }),
    parse: (_ctx, payload) => parsePbSendMsgResp(payload, false),
  });
  if (raw.result !== 0) {
    throw new Error(`SendFriendMessage failed (${raw.result}): ${raw.errMsg}`);
  }
  return { ...raw, clientSequence, random };
}

async function recallGroupMessage(client, groupUin, sequence) {
  const payload = encodePb((w) => {
    w.varint(1, 1);
    w.varint(2, BigInt(groupUin));
    w.message(3, (info) => {
      info.varint(1, BigInt(sequence));
      info.varint(3, 0);
    });
    w.message(4, (f4) => f4.varint(1, 0));
  });
  await client.sendRawSso("trpc.msg.msg_svc.MsgService.SsoGroupRecallMsg", payload);
}

async function recallFriendMessage(client, targetUid, { clientSequence, messageSequence, random, timestamp }) {
  const messageId = (0x01000000n << 32n) | BigInt(random >>> 0);
  const payload = encodePb((w) => {
    w.varint(1, 1);
    w.string(3, String(targetUid));
    w.message(4, (info) => {
      info.varint(1, BigInt(clientSequence || 0));
      info.varint(2, random >>> 0);
      info.varint(3, messageId);
      info.varint(4, BigInt(timestamp || 0));
      info.varint(5, 0);
      info.varint(6, BigInt(messageSequence || 0));
    });
    w.message(5, (st) => {
      st.bool(1, false);
      st.bool(2, false);
    });
    w.bool(6, false);
  });
  await client.sendRawSso("trpc.msg.msg_svc.MsgService.SsoC2CRecallMsg", payload);
}

module.exports = {
  PushMsgType,
  decodePushMsg,
  encodeNtElementsToPb,
  sendGroupMessage,
  sendFriendMessage,
  recallGroupMessage,
  recallFriendMessage,
};
