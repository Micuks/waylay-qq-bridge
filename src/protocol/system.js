"use strict";

const { encodePb, decodePb } = require("./pb");
const { getOsVer } = require("./app-info");
const { RequestType, EncryptType } = require("./sso");

function writeDeviceInfo(w, appInfo, session) {
  w.string(1, session.deviceName);
  w.string(2, appInfo.kernel);
  w.string(3, getOsVer(appInfo));
  w.string(5, appInfo.vendorOs);
}

const BotOnlineService = {
  cmd: "trpc.qq_new_tech.status_svc.StatusService.Register",
  requestType: RequestType.D2Auth,
  encryptType: EncryptType.WithD2Key,
  build(ctx) {
    return encodePb((w) => {
      w.string(1, ctx.session.guid.toString("hex"));
      w.string(3, ctx.appInfo.currentVersion);
      w.message(6, (dev) => writeDeviceInfo(dev, ctx.appInfo, ctx.session));
      w.message(10, (biz) => {
        biz.varint(1, 1);
        biz.varint(2, 1);
      });
    });
  },
  parse(_ctx, payload) {
    const msg = decodePb(payload).string(2);
    if (msg !== "register success") {
      throw new Error(`BotOnline register failed: ${msg || "empty response"}`);
    }
    return { message: msg };
  },
};

const BotOfflineService = {
  cmd: "trpc.qq_new_tech.status_svc.StatusService.UnRegister",
  requestType: RequestType.D2Auth,
  encryptType: EncryptType.WithD2Key,
  build(ctx) {
    return encodePb((w) => {
      w.message(2, (dev) => writeDeviceInfo(dev, ctx.appInfo, ctx.session));
    });
  },
  parse(_ctx, payload) {
    return { message: decodePb(payload).string(2) };
  },
};

const HeartbeatService = {
  cmd: "trpc.qq_new_tech.status_svc.StatusService.SsoHeartBeat",
  requestType: RequestType.D2Auth,
  encryptType: EncryptType.WithD2Key,
  build() {
    return encodePb((w) => w.varint(1, 1));
  },
  parse() {
    return { ok: true };
  },
};

const AliveService = {
  cmd: "Heartbeat.Alive",
  requestType: RequestType.Simple,
  encryptType: EncryptType.None,
  build() {
    return Buffer.from([0, 0, 0, 4]);
  },
  parse() {
    return { ok: true };
  },
};

function decodeKickNT(payload) {
  const pb = decodePb(payload);
  return {
    tip: pb.string(3),
    title: pb.string(4),
  };
}

function encodeOidb(command, service, bodyBuf = Buffer.alloc(0), reserved = false) {
  return encodePb((w) => {
    w.varint(1, command);
    w.varint(2, service);
    w.bytes(4, bodyBuf);
    if (reserved) w.bool(12, true);
  });
}

function decodeOidb(payload) {
  const pb = decodePb(payload);
  return {
    command: pb.uint32(1),
    service: pb.uint32(2),
    result: pb.int32(3),
    body: pb.bytes(4),
    message: pb.string(5),
  };
}

module.exports = {
  BotOnlineService,
  BotOfflineService,
  HeartbeatService,
  AliveService,
  decodeKickNT,
  encodeOidb,
  decodeOidb,
};
