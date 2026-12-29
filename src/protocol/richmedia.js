"use strict";

const crypto = require("node:crypto");
const zlib = require("node:zlib");
const { encodePb, decodePb } = require("./pb");
const { md5 } = require("./crypto");

const ImageFormat = Object.freeze({
  JPEG: { ext: "jpg", picFormat: 1000 },
  PNG: { ext: "png", picFormat: 1001 },
  WEBP: { ext: "webp", picFormat: 1002 },
  BMP: { ext: "bmp", picFormat: 1005 },
  GIF: { ext: "gif", picFormat: 2000 },
});

/**
 * Pure-JS image metadata detector (format, dimensions, md5, sha1) for PNG/JPEG/GIF/WebP/BMP.
 */
function detectImageMeta(buf) {
  const data = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  const md5Buf = md5(data);
  const sha1Buf = crypto.createHash("sha1").update(data).digest();
  let format = ImageFormat.JPEG;
  let width = 0;
  let height = 0;

  if (data.length >= 24 && data[0] === 0x89 && data[1] === 0x50 && data[2] === 0x4e && data[3] === 0x47) {
    format = ImageFormat.PNG;
    width = data.readUInt32BE(16);
    height = data.readUInt32BE(20);
  } else if (data.length >= 10 && data[0] === 0x47 && data[1] === 0x49 && data[2] === 0x46) {
    format = ImageFormat.GIF;
    width = data.readUInt16LE(6);
    height = data.readUInt16LE(8);
  } else if (data.length >= 26 && data[0] === 0x42 && data[1] === 0x4d) {
    format = ImageFormat.BMP;
    width = Math.abs(data.readInt32LE(18));
    height = Math.abs(data.readInt32LE(22));
  } else if (
    data.length >= 30 &&
    data.subarray(0, 4).toString("ascii") === "RIFF" &&
    data.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    format = ImageFormat.WEBP;
    const chunk = data.subarray(12, 16).toString("ascii");
    if (chunk === "VP8X" && data.length >= 30) {
      width = 1 + (data[24] | (data[25] << 8) | (data[26] << 16));
      height = 1 + (data[27] | (data[28] << 8) | (data[29] << 16));
    } else if (chunk === "VP8 " && data.length >= 30) {
      width = data.readUInt16LE(26) & 0x3fff;
      height = data.readUInt16LE(28) & 0x3fff;
    } else if (chunk === "VP8L" && data.length >= 25) {
      const bits = data.readUInt32LE(21);
      width = (bits & 0x3fff) + 1;
      height = ((bits >>> 14) & 0x3fff) + 1;
    }
  } else if (data.length >= 4 && data[0] === 0xff && data[1] === 0xd8) {
    format = ImageFormat.JPEG;
    let i = 2;
    while (i + 9 < data.length) {
      if (data[i] !== 0xff) { i++; continue; }
      const marker = data[i + 1];
      if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
        height = data.readUInt16BE(i + 5);
        width = data.readUInt16BE(i + 7);
        break;
      }
      if (marker === 0xd9 || marker === 0xda) break;
      const segLen = data.readUInt16BE(i + 2);
      if (segLen < 2) break;
      i += 2 + segLen;
    }
  }

  return {
    ext: format.ext,
    picFormat: format.picFormat,
    width,
    height,
    size: data.length,
    md5Buf,
    md5Hex: md5Buf.toString("hex"),
    sha1Buf,
    sha1Hex: sha1Buf.toString("hex"),
  };
}

function writeImageInfo(fi, meta) {
  fi.varint(1, meta.size);
  fi.string(2, meta.md5Hex);
  fi.string(3, meta.sha1Hex);
  fi.string(4, `${meta.md5Hex.toUpperCase()}.${meta.ext}`);
  fi.message(5, (ft) => {
    ft.varint(1, 1);
    ft.varint(2, meta.picFormat);
  });
  fi.varint(6, meta.width);
  fi.varint(7, meta.height);
  fi.varint(9, 1); // original
}

function buildNtv2UploadReq({
  requestId,
  oidbService,
  requestType,
  businessType,
  isGroup,
  groupUin,
  targetUid,
  fileInfoBuilder,
  thumbnail,
  compatQMsgSceneType,
  extBizInfoBuilder,
}) {
  return encodePb((w) => {
    w.message(1, (head) => {
      head.message(1, (c) => {
        c.varint(1, requestId);
        c.varint(2, oidbService);
      });
      head.message(2, (scene) => {
        scene.varint(101, requestType);
        scene.varint(102, businessType);
        scene.varint(200, isGroup ? 2 : 1);
        if (isGroup) {
          scene.message(202, (g) => g.varint(1, BigInt(groupUin || 0)));
        } else {
          scene.message(201, (c2c) => {
            c2c.varint(1, 2);
            c2c.string(2, String(targetUid || ""));
          });
        }
      });
      head.message(3, (cli) => cli.varint(1, 2));
    });
    w.message(2, (up) => {
      up.message(1, (info) => {
        info.message(1, fileInfoBuilder);
        info.varint(2, 0);
      });
      if (thumbnail) {
        up.message(1, (info) => {
          info.message(1, (fi) => writeImageInfo(fi, thumbnail));
          info.varint(2, 100);
        });
      }
      up.bool(2, true); // tryFastUploadCompleted
      up.bool(3, false); // srvSendMsg
      up.varint(4, crypto.randomBytes(8).readBigUInt64BE(0) & 0x7fffffffffffffffn);
      up.varint(5, compatQMsgSceneType);
      up.message(6, extBizInfoBuilder);
      up.bool(8, false); // noNeedCompatMsg
    });
  });
}

function parseNtv2UploadResp(payloadBuf) {
  const resp = decodePb(payloadBuf);
  const head = resp.message(1);
  const retCode = head?.int32(2) || 0;
  if (retCode !== 0) {
    throw new Error(`NTV2RichMedia upload rejected (retCode=${retCode}): ${head?.string(3) || ""}`);
  }
  const up = resp.message(2);
  if (!up) throw new Error("NTV2RichMedia response missing upload body");
  const thumbnail = up.messages(10).find((sub) => sub.int32(1) === 100);
  const parseIp = (v) => ({
    outIP: v.uint32(1), outPort: v.uint32(2),
    inIP: v.uint32(3), inPort: v.uint32(4),
  });
  const upload = {
    uKey: up.string(1),
    uKeyTtlSecond: up.int32(2),
    ipv4s: up.messages(3).map(parseIp),
    msgSeq: Number(up.varint(5) || 0n),
    msgInfoBuf: up.bytes(6),
    compatQMsg: up.bytes(8),
  };
  if (thumbnail) upload.thumbnail = { uKey: thumbnail.string(2), ipv4s: thumbnail.messages(4).map(parseIp) };
  return upload;
}

/**
 * Upload an image (group or friend) via NTV2RichMedia Oidb + Highway BDH and return
 * the outgoing Protobuf Elem buffers (`[compatElem, commonElem(48)]`).
 */
async function uploadImageAndBuildElems({ client, highway, data, isGroup, groupUin = 0, subType = 0, summary = "" }) {
  const meta = detectImageMeta(data);
  const oidbCmd = isGroup ? 0x11c4 : 0x11c5;
  const req = buildNtv2UploadReq({
    requestId: 1,
    oidbService: 100,
    requestType: 2,
    businessType: 1,
    isGroup,
    groupUin,
    targetUid: client.session.uid,
    compatQMsgSceneType: isGroup ? 2 : 1,
    fileInfoBuilder: (fi) => writeImageInfo(fi, meta),
    extBizInfoBuilder: (ext) => {
      ext.message(1, (pic) => {
        pic.varint(1, subType);
        pic.string(2, summary || (subType === 1 ? "[动画表情]" : "[图片]"));
        if (isGroup) {
          pic.message(12, (r) => r.varint(1, subType));
        } else {
          pic.message(11, (r) => r.varint(1, subType));
        }
      });
    },
  });

  const uploadResp = parseNtv2UploadResp(await client.callOidb(oidbCmd, 100, req, { reserved: true }));
  if (uploadResp.uKey) {
    await highway.uploadImage({
      data,
      md5Buf: meta.md5Buf,
      sha1Buf: meta.sha1Buf,
      uploadResp,
      isGroup,
    });
  }

  return { elems: mediaElems(uploadResp, isGroup ? 20 : 10, isGroup ? 8 : 4), meta, uploadResp };
}

function mediaElems(upload, businessType, compatField) {
  const elems = [];
  if (compatField && upload.compatQMsg.length) {
    elems.push(encodePb((w) => w.bytes(compatField, upload.compatQMsg)));
  }
  elems.push(encodePb((w) => w.message(53, (ce) => {
    ce.varint(1, 48);
    ce.bytes(2, upload.msgInfoBuf);
    ce.varint(3, businessType);
  })));
  return elems;
}

async function uploadVideoAndBuildElems({ client, highway, data, thumbnail, durationSec, isGroup, groupUin, peerUid }) {
  if (!data.length || !thumbnail.length) throw new Error("Empty video or thumbnail");
  const md5Buf = md5(data);
  const sha1Buf = crypto.createHash("sha1").update(data).digest();
  const cover = detectImageMeta(thumbnail);
  const req = buildNtv2UploadReq({
    requestId: 3,
    oidbService: 100,
    requestType: 2,
    businessType: 2,
    isGroup,
    groupUin,
    targetUid: peerUid,
    compatQMsgSceneType: 2,
    fileInfoBuilder: (fi) => {
      fi.varint(1, data.length);
      fi.string(2, md5Buf.toString("hex"));
      fi.string(3, sha1Buf.toString("hex"));
      fi.string(4, "video.mp4");
      fi.message(5, (ft) => ft.varint(1, 2));
      fi.varint(8, durationSec);
    },
    thumbnail: cover,
    extBizInfoBuilder: (ext) => ext.message(2, (v) => v.bytes(3, [0x80, 0x01, 0x00])),
  });

  const upload = parseNtv2UploadResp(await client.callOidb(isGroup ? 0x11ea : 0x11e9, 100, req, { reserved: true }));
  const bodies = decodePb(upload.msgInfoBuf).messages(1);
  if (!bodies[0]?.message(1)?.string(2) || !bodies[1]?.message(1)?.string(2)) {
    throw new Error("Video upload response missing video or thumbnail ID");
  }
  // QQ can deduplicate the video and its cover independently.
  if (upload.uKey) {
    await highway.uploadVideo({ data, md5Buf, sha1Buf, uploadResp: upload, isGroup });
  }
  if (upload.thumbnail?.uKey) {
    await highway.uploadVideo({
      data: thumbnail,
      md5Buf: cover.md5Buf,
      sha1Buf: cover.sha1Buf,
      uploadResp: { ...upload.thumbnail, msgInfoBuf: upload.msgInfoBuf },
      isGroup,
      isThumbnail: true,
    });
  }
  return mediaElems(upload, isGroup ? 21 : 11, 19);
}

/**
 * Upload a SILK/AMR voice record via NTV2RichMedia Oidb + Highway BDH and return
 * the outgoing Protobuf Elem buffer (`[commonElem(48)]`).
 */
async function uploadRecordAndBuildElems({ client, highway, data, isGroup, groupUin = 0, durationSec = 1 }) {
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
  const md5Buf = md5(buf);
  const sha1Buf = crypto.createHash("sha1").update(buf).digest();
  const md5Hex = md5Buf.toString("hex");
  const sha1Hex = sha1Buf.toString("hex");
  const oidbCmd = isGroup ? 0x126e : 0x126d;

  const req = buildNtv2UploadReq({
    requestId: isGroup ? 1 : 4,
    oidbService: 100,
    requestType: 2,
    businessType: 3,
    isGroup,
    groupUin,
    targetUid: client.session.uid,
    compatQMsgSceneType: isGroup ? 2 : 1,
    fileInfoBuilder: (fi) => {
      fi.varint(1, buf.length);
      fi.string(2, md5Hex);
      fi.string(3, sha1Hex);
      fi.string(4, `${md5Hex}.amr`);
      fi.message(5, (ft) => {
        ft.varint(1, 3);
        ft.varint(4, 1);
      });
      fi.varint(8, Math.max(1, Number(durationSec) || 1));
    },
    extBizInfoBuilder: (ext) => {
      ext.message(3, (ptt) => {
        ptt.varint(1, BigInt(client.session.uin));
        ptt.varint(2, isGroup ? 2 : 1);
        ptt.varint(3, 1);
        ptt.bytes(12, Buffer.from([0x08, 0x00, 0x38, 0x00]));
      });
    },
  });

  const uploadResp = parseNtv2UploadResp(await client.callOidb(oidbCmd, 100, req, { reserved: true }));
  if (uploadResp.uKey) {
    await highway.uploadRecord({
      data: buf,
      md5Buf,
      sha1Buf,
      uploadResp,
      isGroup,
    });
  }

  return { elems: mediaElems(uploadResp, isGroup ? 22 : 12), uploadResp };
}

/**
 * Request a fresh rkey-signed HTTPS download URL for an NTV2 IndexNode.
 */
async function getRichMediaDownloadUrl(client, indexNodeBuf, { isGroup = true, kind = "image" } = {}) {
  let oidbCmd;
  let requestType;
  let businessType;
  if (kind === "record") {
    oidbCmd = isGroup ? 0x126e : 0x126d;
    requestType = 1;
    businessType = 3;
  } else if (kind === "video") {
    oidbCmd = isGroup ? 0x11ea : 0x11e9;
    requestType = 2;
    businessType = 2;
  } else {
    oidbCmd = isGroup ? 0x11c4 : 0x11c5;
    requestType = 2;
    businessType = 1;
  }

  const req = encodePb((w) => {
    w.message(1, (head) => {
      head.message(1, (c) => {
        c.varint(1, 1);
        c.varint(2, 200);
      });
      head.message(2, (scene) => {
        scene.varint(101, requestType);
        scene.varint(102, businessType);
        scene.varint(200, isGroup ? 2 : 1);
        if (!isGroup) {
          scene.message(201, (c2c) => {
            c2c.varint(1, 2);
            c2c.string(2, String(client.session.uid || ""));
          });
        }
      });
      head.message(3, (cli) => cli.varint(1, 2));
    });
    w.message(3, (dl) => {
      dl.bytes(1, indexNodeBuf);
    });
  });

  const resp = decodePb(await client.callOidb(oidbCmd, 200, req));
  const dl = resp.message(3);
  const info = dl?.message(3);
  const domain = info?.string(1) || "";
  const urlPath = info?.string(2) || "";
  const rKeyParam = dl?.string(1) || "";
  if (!domain || !urlPath) throw new Error("NTV2RichMedia download returned empty URL");
  return `https://${domain}${urlPath}${rKeyParam}`;
}

/**
 * Parse an incoming CommonElem(serviceType=48) MsgInfo protobuf.
 */
function parseMsgInfoElem(msgInfoBuf) {
  const msgInfo = decodePb(msgInfoBuf);
  const body = msgInfo.messages(1)[0];
  if (!body) return null;
  const indexNodeBuf = body.bytes(1);
  const index = body.message(1);
  const fileInfo = index?.message(1);
  const fileType = fileInfo?.message(5);
  const pic = body.message(2);
  const extBiz = msgInfo.message(2);
  const picExt = extBiz?.message(1);

  const fileUuid = index?.string(2) || "";
  const md5Hex = (fileInfo?.string(2) || "").toLowerCase();
  const fileName = fileInfo?.string(4) || (md5Hex ? `${md5Hex}.jpg` : "");
  const typeNum = fileType?.int32(1) || 1;
  const domain = pic?.string(3) || "multimedia.nt.qq.com.cn";
  const urlPath = pic?.string(1) || "";

  return {
    type: typeNum, // 1=image, 2=video, 3=record
    indexNodeBuf,
    fileUuid,
    md5Hex,
    fileName,
    fileSize: Number(fileInfo?.varint(1) || 0n),
    width: fileInfo?.int32(6) || 0,
    height: fileInfo?.int32(7) || 0,
    duration: fileInfo?.int32(8) || 0,
    domain,
    urlPath,
    summary: picExt?.string(2) || "",
    subType: picExt?.int32(1) || 0,
  };
}

// --- LongMsg (Forward Messages) ---

function getLongMsgPlatform(osName) {
  const s = String(osName || "Linux").toLowerCase();
  if (s === "windows") return 3;
  if (s === "mac" || s === "macos") return 7;
  return 6; // Linux
}

async function sendLongMsg(client, { isGroup, peerUin = 0, peerUid = "", commonMsgBufs = [] }) {
  const transmit = encodePb((w) => {
    w.message(2, (item) => {
      item.string(1, "MultiMsg");
      item.message(2, (mm) => {
        for (const msgBuf of commonMsgBufs) mm.bytes(1, msgBuf);
      });
    });
  });
  const compressed = zlib.gzipSync(transmit);
  const req = encodePb((w) => {
    w.message(2, (sendReq) => {
      sendReq.varint(1, isGroup ? 3 : 1);
      sendReq.message(2, (p) => p.string(2, String(peerUid || "")));
      if (isGroup) sendReq.varint(3, BigInt(peerUin));
      sendReq.bytes(4, compressed);
    });
    w.message(15, (attr) => {
      attr.varint(1, 4);
      attr.varint(2, 1);
      attr.varint(3, getLongMsgPlatform(client.appInfo?.os));
      attr.varint(4, 0);
    });
  });

  const resp = decodePb(
    await client.sendRawSso("trpc.group.long_msg_interface.MsgService.SsoSendLongMsg", req)
  );
  const resId = resp.message(2)?.string(3) || "";
  if (!resId) throw new Error("SsoSendLongMsg returned empty resId");
  return resId;
}

async function recvLongMsg(client, resId, { isGroup = true } = {}) {
  const req = encodePb((w) => {
    w.message(1, (recvReq) => {
      recvReq.message(2, (p) => p.string(2, String(client.session.uid || "")));
      recvReq.string(2, String(resId));
      recvReq.varint(3, isGroup ? 1 : 3);
    });
    w.message(15, (attr) => {
      attr.varint(1, 2);
      attr.varint(2, 1);
      attr.varint(3, getLongMsgPlatform(client.appInfo?.os));
      attr.varint(4, 0);
    });
  });

  const resp = decodePb(
    await client.sendRawSso("trpc.group.long_msg_interface.MsgService.SsoRecvLongMsg", req)
  );
  const gz = resp.message(1)?.bytes(4);
  if (!gz || gz.length === 0) throw new Error("SsoRecvLongMsg returned empty payload");
  const transmit = decodePb(zlib.gunzipSync(gz));
  const multiItem = transmit.messages(2).find((it) => it.string(1) === "MultiMsg");
  if (multiItem) {
    return multiItem.message(2)?.bytesList(1) || [];
  }
  return transmit.bytesList(1);
}

function buildForwardArkJson(resId, previews = [], title = "群聊的聊天记录") {
  const news = (previews.length ? previews : ["[转发消息]"]).slice(0, 4).map((text) => ({ text }));
  return JSON.stringify({
    app: "com.tencent.multimsg",
    config: { autosize: 1, forward: 1, round: 1, type: "normal", width: 300 },
    desc: "[聊天记录]",
    meta: {
      detail: {
        news,
        resid: resId,
        source: title,
        summary: `查看${Math.max(1, previews.length)}条转发消息`,
        uniseq: crypto.randomUUID(),
      },
    },
    prompt: "[聊天记录]",
    ver: "0.0.0.5",
    view: "contact",
  });
}

module.exports = {
  ImageFormat,
  detectImageMeta,
  parseNtv2UploadResp,
  uploadImageAndBuildElems,
  uploadVideoAndBuildElems,
  uploadRecordAndBuildElems,
  getRichMediaDownloadUrl,
  parseMsgInfoElem,
  sendLongMsg,
  recvLongMsg,
  buildForwardArkJson,
};
