"use strict";

const { encodePb, decodePb } = require("./pb");

const GROUP_FILE_APP_ID = 3;

function checkGroupFileRetCode(inner, opName) {
  if (!inner) return;
  const retCode = inner.int32(1);
  if (retCode !== 0) {
    const detail = inner.string(2) || inner.string(3) || `retCode=${retCode}`;
    const err = new Error(`${opName} failed (${retCode}): ${detail}`);
    err.retCode = retCode;
    throw err;
  }
}

/**
 * Add or remove an emoji reaction on a group message (OidbSvcTrpcTcp.0x9082_1 / 0x9082_2).
 *
 * @param {object} client
 * @param {number|string|bigint} groupUin
 * @param {number|string|bigint} sequence
 * @param {string|number} code QQ face ID (1-999) or Unicode codepoint decimal string
 * @param {{ isAdd?: boolean, emojiType?: number }} [opts]
 */
async function setGroupMessageReaction(client, groupUin, sequence, code, { isAdd = true, emojiType } = {}) {
  const numCode = Number(code);
  const resolvedType = emojiType != null
    ? Number(emojiType)
    : (numCode > 0 && numCode <= 999 ? 1 : 2);

  const body = encodePb((w) => {
    w.varint(2, BigInt(groupUin));
    w.varint(3, BigInt(sequence));
    w.string(4, String(code));
    w.varint(5, Number(resolvedType));
    w.varint(6, 0);
    w.varint(7, 0);
  });

  await client.callOidb(0x9082, isAdd ? 1 : 2, body);
}

/**
 * Set or remove a group essence message (OidbSvcTrpcTcp.0xeac_1 / 0xeac_2).
 *
 * @param {object} client
 * @param {number|string|bigint} groupUin
 * @param {number|string|bigint} sequence
 * @param {number|string|bigint} random
 * @param {boolean} [isSet=true]
 * @returns {Promise<{ wording: string }>}
 */
async function setGroupEssence(client, groupUin, sequence, random, isSet = true) {
  const body = encodePb((w) => {
    w.varint(1, BigInt(groupUin));
    w.varint(2, BigInt(sequence));
    w.varint(3, BigInt(random || 0));
  });

  const raw = await client.callOidb(0xeac, isSet ? 1 : 2, body);
  const resp = decodePb(raw);
  return { wording: resp.string(1) || "" };
}

/**
 * Fetch files and folders inside a group directory (OidbSvcTrpcTcp.0x6d8_1).
 *
 * @param {object} client
 * @param {number|string|bigint} groupUin
 * @param {{ folderId?: string, startIndex?: number, fileCount?: number }} [opts]
 * @returns {Promise<{ files: Array<object>, folders: Array<object>, isEnd: boolean }>}
 */
async function fetchGroupFileList(client, groupUin, { folderId = "/", startIndex = 0, fileCount = 100 } = {}) {
  const body = encodePb((w) => {
    w.message(2, (req) => {
      req.varint(1, BigInt(groupUin));
      req.varint(2, GROUP_FILE_APP_ID);
      req.string(3, folderId || "/");
      req.varint(5, Number(fileCount));
      req.varint(13, Number(startIndex));
    });
  });

  const resp = decodePb(await client.callOidb(0x6d8, 1, body));
  const inner = resp.message(2);
  checkGroupFileRetCode(inner, "fetchGroupFileList");

  const files = [];
  const folders = [];
  const isEnd = inner ? inner.bool(4) : false;

  if (inner) {
    for (const item of inner.messages(5)) {
      const type = item.int32(1);
      if (type === 2 || item.has(2)) {
        const f = item.message(2);
        if (f) {
          folders.push({
            folderId: f.string(1),
            parentFolderId: f.string(2),
            folderName: f.string(3),
            createTime: Number(f.varint(4) || 0n),
            modifyTime: Number(f.varint(5) || 0n),
            creatorUin: String(f.varint(6) || 0n),
            creatorName: f.string(7),
            totalFileCount: Number(f.varint(8) || 0n),
          });
        }
      } else if (type === 1 || item.has(3)) {
        const f = item.message(3);
        if (f) {
          files.push({
            fileId: f.string(1),
            fileName: f.string(2),
            fileSize: Number(f.varint(3) || 0n),
            busId: f.int32(4),
            uploadedSize: Number(f.varint(5) || 0n),
            uploadTime: Number(f.varint(6) || 0n),
            deadTime: Number(f.varint(7) || 0n),
            modifyTime: Number(f.varint(8) || 0n),
            downloadTimes: Number(f.varint(9) || 0n),
            sha: f.bytes(10)?.toString("hex") || "",
            md5: f.bytes(12)?.toString("hex") || "",
            uploaderUin: String(f.varint(14) || 0n),
            uploaderName: f.string(15),
            parentFolderId: f.string(16),
          });
        }
      }
    }
  }

  return { files, folders, isEnd };
}

/**
 * Fetch total file count and limit for a group (OidbSvcTrpcTcp.0x6d8_2).
 *
 * @param {object} client
 * @param {number|string|bigint} groupUin
 * @returns {Promise<{ fileCount: number, limitCount: number, isFull: boolean }>}
 */
async function fetchGroupFileCount(client, groupUin) {
  const body = encodePb((w) => {
    w.message(3, (req) => {
      req.varint(1, BigInt(groupUin));
      req.varint(2, GROUP_FILE_APP_ID);
    });
  });

  const resp = decodePb(await client.callOidb(0x6d8, 2, body));
  const inner = resp.message(3);
  checkGroupFileRetCode(inner, "fetchGroupFileCount");

  return {
    fileCount: Number(inner?.varint(4) || 0n),
    limitCount: Number(inner?.varint(6) || 0n),
    isFull: Boolean(inner?.bool(7)),
  };
}

/**
 * Fetch group file storage quota and usage (OidbSvcTrpcTcp.0x6d8_3).
 *
 * @param {object} client
 * @param {number|string|bigint} groupUin
 * @returns {Promise<{ totalSpace: number, usedSpace: number }>}
 */
async function fetchGroupFileSpace(client, groupUin) {
  const body = encodePb((w) => {
    w.message(4, (req) => {
      req.varint(1, BigInt(groupUin));
      req.varint(2, GROUP_FILE_APP_ID);
    });
  });

  const resp = decodePb(await client.callOidb(0x6d8, 3, body));
  const inner = resp.message(4);
  checkGroupFileRetCode(inner, "fetchGroupFileSpace");

  return {
    totalSpace: Number(inner?.varint(4) || 0n),
    usedSpace: Number(inner?.varint(5) || 0n),
  };
}

/**
 * Fetch a download URL for a group file (OidbSvcTrpcTcp.0x6d6_2).
 *
 * @param {object} client
 * @param {number|string|bigint} groupUin
 * @param {string} fileId
 * @param {{ busId?: number, fileName?: string }} [opts]
 * @returns {Promise<{ url: string, domain: string, ip: string, cookie: string }>}
 */
async function fetchGroupFileDownloadUrl(client, groupUin, fileId, { busId = 102, fileName = "" } = {}) {
  const body = encodePb((w) => {
    w.message(3, (req) => {
      req.varint(1, BigInt(groupUin));
      req.varint(2, GROUP_FILE_APP_ID);
      req.varint(3, Number(busId) || 102);
      req.string(4, String(fileId));
    });
  });

  const resp = decodePb(await client.callOidb(0x6d6, 2, body));
  const inner = resp.message(3);
  checkGroupFileRetCode(inner, "fetchGroupFileDownloadUrl");

  const downloadIp = inner?.string(4) || "";
  const downloadDomain = inner?.string(5) || "";
  const downloadUrlBytes = inner?.bytes(6);
  const cookieVal = inner?.string(11) || "";

  const host = downloadDomain || downloadIp;
  const url = downloadUrlBytes?.length && host
    ? `https://${host}/ftn_handler/${downloadUrlBytes.toString("hex")}/${fileName ? `?fname=${encodeURIComponent(fileName)}` : ""}`
    : "";

  return {
    url,
    domain: downloadDomain,
    ip: downloadIp,
    cookie: cookieVal,
  };
}

/**
 * Delete a file in a group (OidbSvcTrpcTcp.0x6d6_3).
 *
 * @param {object} client
 * @param {number|string|bigint} groupUin
 * @param {string} fileId
 * @param {{ busId?: number, parentFolderId?: string }} [opts]
 */
async function deleteGroupFile(client, groupUin, fileId, { busId = 102, parentFolderId = "/" } = {}) {
  const body = encodePb((w) => {
    w.message(4, (req) => {
      req.varint(1, BigInt(groupUin));
      req.varint(2, GROUP_FILE_APP_ID);
      req.varint(3, Number(busId) || 102);
      req.string(4, parentFolderId || "/");
      req.string(5, String(fileId));
    });
  });

  const resp = decodePb(await client.callOidb(0x6d6, 3, body));
  checkGroupFileRetCode(resp.message(4), "deleteGroupFile");
}

/**
 * Move a group file to another folder (OidbSvcTrpcTcp.0x6d6_5).
 *
 * @param {object} client
 * @param {number|string|bigint} groupUin
 * @param {string} fileId
 * @param {string} targetFolderId
 * @param {{ busId?: number, parentFolderId?: string }} [opts]
 */
async function moveGroupFile(client, groupUin, fileId, targetFolderId, { busId = 102, parentFolderId = "/" } = {}) {
  const body = encodePb((w) => {
    w.message(6, (req) => {
      req.varint(1, BigInt(groupUin));
      req.varint(2, GROUP_FILE_APP_ID);
      req.varint(3, Number(busId) || 102);
      req.string(4, String(fileId));
      req.string(5, parentFolderId || "/");
      req.string(6, targetFolderId || "/");
    });
  });

  const resp = decodePb(await client.callOidb(0x6d6, 5, body));
  checkGroupFileRetCode(resp.message(6), "moveGroupFile");
}

/**
 * Create a folder in a group file system (OidbSvcTrpcTcp.0x6d7_0).
 *
 * @param {object} client
 * @param {number|string|bigint} groupUin
 * @param {string} folderName
 * @param {{ parentFolderId?: string }} [opts]
 * @returns {Promise<{ folderId: string, folderName: string }>}
 */
async function createGroupFolder(client, groupUin, folderName, { parentFolderId = "/" } = {}) {
  const body = encodePb((w) => {
    w.message(1, (req) => {
      req.varint(1, BigInt(groupUin));
      req.varint(2, GROUP_FILE_APP_ID);
      req.string(3, parentFolderId || "/");
      req.string(4, String(folderName));
    });
  });

  const resp = decodePb(await client.callOidb(0x6d7, 0, body));
  const inner = resp.message(1);
  checkGroupFileRetCode(inner, "createGroupFolder");

  const folderInfo = inner?.message(4);
  return {
    folderId: folderInfo?.string(1) || "",
    folderName: folderInfo?.string(3) || String(folderName),
  };
}

/**
 * Delete a folder in a group file system (OidbSvcTrpcTcp.0x6d7_1).
 *
 * @param {object} client
 * @param {number|string|bigint} groupUin
 * @param {string} folderId
 */
async function deleteGroupFolder(client, groupUin, folderId) {
  const body = encodePb((w) => {
    w.message(2, (req) => {
      req.varint(1, BigInt(groupUin));
      req.varint(2, GROUP_FILE_APP_ID);
      req.string(3, String(folderId));
    });
  });

  const resp = decodePb(await client.callOidb(0x6d7, 1, body));
  checkGroupFileRetCode(resp.message(2), "deleteGroupFolder");
}

/**
 * Rename a folder in a group file system (OidbSvcTrpcTcp.0x6d7_2).
 *
 * @param {object} client
 * @param {number|string|bigint} groupUin
 * @param {string} folderId
 * @param {string} newName
 */
async function renameGroupFolder(client, groupUin, folderId, newName) {
  const body = encodePb((w) => {
    w.message(3, (req) => {
      req.varint(1, BigInt(groupUin));
      req.varint(2, GROUP_FILE_APP_ID);
      req.string(3, String(folderId));
      req.string(4, String(newName));
    });
  });

  const resp = decodePb(await client.callOidb(0x6d7, 2, body));
  checkGroupFileRetCode(resp.message(3), "renameGroupFolder");
}

module.exports = {
  setGroupMessageReaction,
  setGroupEssence,
  fetchGroupFileList,
  fetchGroupFileCount,
  fetchGroupFileSpace,
  fetchGroupFileDownloadUrl,
  deleteGroupFile,
  moveGroupFile,
  createGroupFolder,
  deleteGroupFolder,
  renameGroupFolder,
};
