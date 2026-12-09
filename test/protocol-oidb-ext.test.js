"use strict";

const { describe, test } = require("node:test");
const assert = require("node:assert/strict");

const { encodePb, decodePb } = require("../src/protocol/pb");
const oidbExt = require("../src/protocol/oidb-ext");

function createMockClient(handler) {
  const calls = [];
  const client = {
    calls,
    async callOidb(command, service, bodyBuf, opts) {
      calls.push({ command, service, bodyBuf, opts });
      return handler ? handler(command, service, bodyBuf, opts) : Buffer.alloc(0);
    },
  };
  return client;
}

describe("protocol/oidb-ext: message reactions (0x9082)", () => {
  test("0x9082_1 adds QQ face reaction with inferred emojiType=1", async () => {
    const client = createMockClient();
    await oidbExt.setGroupMessageReaction(client, 123456789, 98765, "66");

    assert.equal(client.calls.length, 1);
    const call = client.calls[0];
    assert.equal(call.command, 0x9082);
    assert.equal(call.service, 1);

    const req = decodePb(call.bodyBuf);
    assert.equal(req.varint(2), 123456789n);
    assert.equal(req.varint(3), 98765n);
    assert.equal(req.string(4), "66");
    assert.equal(req.int32(5), 1);
    assert.equal(req.has(6), true);
    assert.equal(req.int32(6), 0);
    assert.equal(req.has(7), true);
    assert.equal(req.int32(7), 0);
  });

  test("0x9082_1 adds Unicode emoji reaction with inferred emojiType=2", async () => {
    const client = createMockClient();
    await oidbExt.setGroupMessageReaction(client, "555666777", 42, "128077");

    assert.equal(client.calls.length, 1);
    const call = client.calls[0];
    assert.equal(call.command, 0x9082);
    assert.equal(call.service, 1);

    const req = decodePb(call.bodyBuf);
    assert.equal(req.varint(2), 555666777n);
    assert.equal(req.varint(3), 42n);
    assert.equal(req.string(4), "128077");
    assert.equal(req.int32(5), 2);
  });

  test("0x9082_2 removes reaction and respects explicit emojiType override", async () => {
    const client = createMockClient();
    await oidbExt.setGroupMessageReaction(client, 999888, 1001, "66", {
      isAdd: false,
      emojiType: 2,
    });

    assert.equal(client.calls.length, 1);
    const call = client.calls[0];
    assert.equal(call.command, 0x9082);
    assert.equal(call.service, 2);

    const req = decodePb(call.bodyBuf);
    assert.equal(req.varint(2), 999888n);
    assert.equal(req.varint(3), 1001n);
    assert.equal(req.string(4), "66");
    assert.equal(req.int32(5), 2);
    assert.equal(req.int32(6), 0);
    assert.equal(req.int32(7), 0);
  });
});

describe("protocol/oidb-ext: group essence (0xeac)", () => {
  test("0xeac_1 sets group essence and decodes wording", async () => {
    const client = createMockClient(() => encodePb((w) => {
      w.string(1, "已设为精华消息");
    }));

    const res = await oidbExt.setGroupEssence(client, 100200300, 777, 1234567890);
    assert.deepEqual(res, { wording: "已设为精华消息" });

    assert.equal(client.calls.length, 1);
    const call = client.calls[0];
    assert.equal(call.command, 0xeac);
    assert.equal(call.service, 1);

    const req = decodePb(call.bodyBuf);
    assert.equal(req.varint(1), 100200300n);
    assert.equal(req.varint(2), 777n);
    assert.equal(req.varint(3), 1234567890n);
  });

  test("0xeac_2 removes group essence with default empty wording", async () => {
    const client = createMockClient(() => Buffer.alloc(0));

    const res = await oidbExt.setGroupEssence(client, 100200300, 777, 0, false);
    assert.deepEqual(res, { wording: "" });

    assert.equal(client.calls.length, 1);
    const call = client.calls[0];
    assert.equal(call.command, 0xeac);
    assert.equal(call.service, 2);

    const req = decodePb(call.bodyBuf);
    assert.equal(req.varint(1), 100200300n);
    assert.equal(req.varint(2), 777n);
    assert.equal(req.varint(3), 0n);
  });
});

describe("protocol/oidb-ext: group file queries (0x6d8)", () => {
  test("0x6d8_1 fetches and parses both folders and files", async () => {
    const shaBuf = Buffer.from("0123456789abcdef0123456789abcdef01234567", "hex");
    const md5Buf = Buffer.from("fedcba9876543210fedcba9876543210", "hex");

    const client = createMockClient(() => encodePb((w) => {
      w.message(2, (inner) => {
        inner.varint(1, 0);
        inner.bool(4, true);
        // Folder entry (type = 2)
        inner.message(5, (item) => {
          item.varint(1, 2);
          item.message(2, (folder) => {
            folder.string(1, "/folder-1");
            folder.string(2, "/");
            folder.string(3, "Docs");
            folder.varint(4, 1700000001);
            folder.varint(5, 1700000099);
            folder.varint(6, 10001);
            folder.string(7, "Alice");
            folder.varint(8, 5);
          });
        });
        // File entry (type = 1)
        inner.message(5, (item) => {
          item.varint(1, 1);
          item.message(3, (file) => {
            file.string(1, "/file-uuid-1");
            file.string(2, "notes.pdf");
            file.varint(3, 204800);
            file.varint(4, 102);
            file.varint(5, 204800);
            file.varint(6, 1700001000);
            file.varint(7, 1700999999);
            file.varint(8, 1700001100);
            file.varint(9, 12);
            file.bytes(10, shaBuf);
            file.bytes(12, md5Buf);
            file.varint(14, 20002);
            file.string(15, "Bob");
            file.string(16, "/folder-1");
          });
        });
      });
    }));

    const res = await oidbExt.fetchGroupFileList(client, 888999, {
      folderId: "/folder-1",
      startIndex: 10,
      fileCount: 25,
    });

    assert.equal(client.calls.length, 1);
    const call = client.calls[0];
    assert.equal(call.command, 0x6d8);
    assert.equal(call.service, 1);

    const reqOuter = decodePb(call.bodyBuf);
    const req = reqOuter.message(2);
    assert.ok(req);
    assert.equal(req.varint(1), 888999n);
    assert.equal(req.int32(2), 3);
    assert.equal(req.string(3), "/folder-1");
    assert.equal(req.int32(5), 25);
    assert.equal(req.int32(13), 10);

    assert.equal(res.isEnd, true);
    assert.equal(res.folders.length, 1);
    assert.deepEqual(res.folders[0], {
      folderId: "/folder-1",
      parentFolderId: "/",
      folderName: "Docs",
      createTime: 1700000001,
      modifyTime: 1700000099,
      creatorUin: "10001",
      creatorName: "Alice",
      totalFileCount: 5,
    });

    assert.equal(res.files.length, 1);
    assert.deepEqual(res.files[0], {
      fileId: "/file-uuid-1",
      fileName: "notes.pdf",
      fileSize: 204800,
      busId: 102,
      uploadedSize: 204800,
      uploadTime: 1700001000,
      deadTime: 1700999999,
      modifyTime: 1700001100,
      downloadTimes: 12,
      sha: shaBuf.toString("hex"),
      md5: md5Buf.toString("hex"),
      uploaderUin: "20002",
      uploaderName: "Bob",
      parentFolderId: "/folder-1",
    });
  });

  test("0x6d8_1 throws on non-zero retCode with retMsg or clientWording", async () => {
    const client = createMockClient(() => encodePb((w) => {
      w.message(2, (inner) => {
        inner.varint(1, -10001);
        inner.string(3, "Folder not found");
      });
    }));

    await assert.rejects(
      () => oidbExt.fetchGroupFileList(client, 888999),
      (err) => {
        assert.match(err.message, /Folder not found/);
        assert.equal(err.retCode, -10001);
        return true;
      },
    );
  });

  test("0x6d8_2 fetches group file count", async () => {
    const client = createMockClient(() => encodePb((w) => {
      w.message(3, (inner) => {
        inner.varint(1, 0);
        inner.varint(4, 37);
        inner.varint(6, 5000);
        inner.bool(7, false);
      });
    }));

    const res = await oidbExt.fetchGroupFileCount(client, 777666);
    assert.deepEqual(res, { fileCount: 37, limitCount: 5000, isFull: false });

    const call = client.calls[0];
    assert.equal(call.command, 0x6d8);
    assert.equal(call.service, 2);
    const req = decodePb(call.bodyBuf).message(3);
    assert.equal(req.varint(1), 777666n);
    assert.equal(req.int32(2), 3);
  });

  test("0x6d8_3 fetches group file storage space", async () => {
    const client = createMockClient(() => encodePb((w) => {
      w.message(4, (inner) => {
        inner.varint(1, 0);
        inner.varint(4, 10737418240n);
        inner.varint(5, 123456789n);
      });
    }));

    const res = await oidbExt.fetchGroupFileSpace(client, 777666);
    assert.deepEqual(res, { totalSpace: 10737418240, usedSpace: 123456789 });

    const call = client.calls[0];
    assert.equal(call.command, 0x6d8);
    assert.equal(call.service, 3);
    const req = decodePb(call.bodyBuf).message(4);
    assert.equal(req.varint(1), 777666n);
    assert.equal(req.int32(2), 3);
  });
});

describe("protocol/oidb-ext: group file actions (0x6d6)", () => {
  test("0x6d6_2 builds download URL with domain, hex token, and encoded fname", async () => {
    const urlToken = Buffer.from([0xde, 0xad, 0xbe, 0xef, 0x01, 0x23]);
    const client = createMockClient(() => encodePb((w) => {
      w.message(3, (inner) => {
        inner.varint(1, 0);
        inner.string(4, "1.2.3.4");
        inner.string(5, "gzc-download.ftn.qq.com");
        inner.bytes(6, urlToken);
        inner.string(11, "FTN5K=abcdef");
      });
    }));

    const res = await oidbExt.fetchGroupFileDownloadUrl(client, 654321, "/fid-99", {
      busId: 104,
      fileName: "hello world.txt",
    });

    const call = client.calls[0];
    assert.equal(call.command, 0x6d6);
    assert.equal(call.service, 2);
    const req = decodePb(call.bodyBuf).message(3);
    assert.equal(req.varint(1), 654321n);
    assert.equal(req.int32(2), 3);
    assert.equal(req.int32(3), 104);
    assert.equal(req.string(4), "/fid-99");

    assert.deepEqual(res, {
      url: "https://gzc-download.ftn.qq.com/ftn_handler/deadbeef0123/?fname=hello%20world.txt",
      domain: "gzc-download.ftn.qq.com",
      ip: "1.2.3.4",
      cookie: "FTN5K=abcdef",
    });
  });

  test("0x6d6_2 falls back to IP without fname and throws on non-zero retCode", async () => {
    const urlToken = Buffer.from([0xaa, 0xbb]);
    const okClient = createMockClient(() => encodePb((w) => {
      w.message(3, (inner) => {
        inner.varint(1, 0);
        inner.string(4, "10.0.0.1");
        inner.bytes(6, urlToken);
      });
    }));

    const res = await oidbExt.fetchGroupFileDownloadUrl(okClient, 654321, "/fid-1");
    assert.equal(res.url, "https://10.0.0.1/ftn_handler/aabb/");
    assert.equal(res.domain, "");
    assert.equal(res.ip, "10.0.0.1");

    const errClient = createMockClient(() => encodePb((w) => {
      w.message(3, (inner) => {
        inner.varint(1, -2);
        inner.string(2, "File expired");
      });
    }));
    await assert.rejects(
      () => oidbExt.fetchGroupFileDownloadUrl(errClient, 654321, "/fid-1"),
      /File expired/,
    );
  });

  test("0x6d6_3 deletes group file and checks retCode", async () => {
    const client = createMockClient(() => encodePb((w) => {
      w.message(4, (inner) => {
        inner.varint(1, 0);
      });
    }));

    await oidbExt.deleteGroupFile(client, 111222, "/fid-del", {
      busId: 102,
      parentFolderId: "/sub",
    });

    const call = client.calls[0];
    assert.equal(call.command, 0x6d6);
    assert.equal(call.service, 3);
    const req = decodePb(call.bodyBuf).message(4);
    assert.equal(req.varint(1), 111222n);
    assert.equal(req.int32(2), 3);
    assert.equal(req.int32(3), 102);
    assert.equal(req.string(4), "/sub");
    assert.equal(req.string(5), "/fid-del");

    const failClient = createMockClient(() => encodePb((w) => {
      w.message(4, (inner) => {
        inner.varint(1, -403);
        inner.string(2, "Permission denied");
      });
    }));
    await assert.rejects(
      () => oidbExt.deleteGroupFile(failClient, 111222, "/fid-del"),
      /Permission denied/,
    );
  });

  test("0x6d6_5 moves group file and checks retCode", async () => {
    const client = createMockClient(() => encodePb((w) => {
      w.message(6, (inner) => {
        inner.varint(1, 0);
      });
    }));

    await oidbExt.moveGroupFile(client, 333444, "/fid-move", "/dest", {
      busId: 105,
      parentFolderId: "/src",
    });

    const call = client.calls[0];
    assert.equal(call.command, 0x6d6);
    assert.equal(call.service, 5);
    const req = decodePb(call.bodyBuf).message(6);
    assert.equal(req.varint(1), 333444n);
    assert.equal(req.int32(2), 3);
    assert.equal(req.int32(3), 105);
    assert.equal(req.string(4), "/fid-move");
    assert.equal(req.string(5), "/src");
    assert.equal(req.string(6), "/dest");

    const failClient = createMockClient(() => encodePb((w) => {
      w.message(6, (inner) => {
        inner.varint(1, -500);
        inner.string(3, "Move failed");
      });
    }));
    await assert.rejects(
      () => oidbExt.moveGroupFile(failClient, 333444, "/fid-move", "/dest"),
      /Move failed/,
    );
  });
});

describe("protocol/oidb-ext: group folder actions (0x6d7)", () => {
  test("0x6d7_0 creates group folder and parses folderInfo", async () => {
    const client = createMockClient(() => encodePb((w) => {
      w.message(1, (inner) => {
        inner.varint(1, 0);
        inner.message(4, (info) => {
          info.string(1, "/folder-new-id");
          info.string(2, "/");
          info.string(3, "Reports");
        });
      });
    }));

    const res = await oidbExt.createGroupFolder(client, 444555, "Reports", {
      parentFolderId: "/",
    });

    assert.deepEqual(res, { folderId: "/folder-new-id", folderName: "Reports" });

    const call = client.calls[0];
    assert.equal(call.command, 0x6d7);
    assert.equal(call.service, 0);
    const req = decodePb(call.bodyBuf).message(1);
    assert.equal(req.varint(1), 444555n);
    assert.equal(req.int32(2), 3);
    assert.equal(req.string(3), "/");
    assert.equal(req.string(4), "Reports");

    const failClient = createMockClient(() => encodePb((w) => {
      w.message(1, (inner) => {
        inner.varint(1, -102);
        inner.string(2, "Folder already exists");
      });
    }));
    await assert.rejects(
      () => oidbExt.createGroupFolder(failClient, 444555, "Reports"),
      /Folder already exists/,
    );
  });

  test("0x6d7_1 deletes group folder and checks retCode", async () => {
    const client = createMockClient(() => encodePb((w) => {
      w.message(2, (inner) => {
        inner.varint(1, 0);
      });
    }));

    await oidbExt.deleteGroupFolder(client, 444555, "/folder-old");

    const call = client.calls[0];
    assert.equal(call.command, 0x6d7);
    assert.equal(call.service, 1);
    const req = decodePb(call.bodyBuf).message(2);
    assert.equal(req.varint(1), 444555n);
    assert.equal(req.int32(2), 3);
    assert.equal(req.string(3), "/folder-old");

    const failClient = createMockClient(() => encodePb((w) => {
      w.message(2, (inner) => {
        inner.varint(1, -103);
        inner.string(2, "Cannot delete folder");
      });
    }));
    await assert.rejects(
      () => oidbExt.deleteGroupFolder(failClient, 444555, "/folder-old"),
      /Cannot delete folder/,
    );
  });

  test("0x6d7_2 renames group folder and checks retCode", async () => {
    const client = createMockClient(() => encodePb((w) => {
      w.message(3, (inner) => {
        inner.varint(1, 0);
      });
    }));

    await oidbExt.renameGroupFolder(client, 444555, "/folder-1", "Archive");

    const call = client.calls[0];
    assert.equal(call.command, 0x6d7);
    assert.equal(call.service, 2);
    const req = decodePb(call.bodyBuf).message(3);
    assert.equal(req.varint(1), 444555n);
    assert.equal(req.int32(2), 3);
    assert.equal(req.string(3), "/folder-1");
    assert.equal(req.string(4), "Archive");

    const failClient = createMockClient(() => encodePb((w) => {
      w.message(3, (inner) => {
        inner.varint(1, -104);
        inner.string(3, "Invalid folder name");
      });
    }));
    await assert.rejects(
      () => oidbExt.renameGroupFolder(failClient, 444555, "/folder-1", "Archive"),
      /Invalid folder name/,
    );
  });
});
