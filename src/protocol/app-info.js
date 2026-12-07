"use strict";

/**
 * NTQQ Linux client AppInfo presets and normalization helpers.
 *
 * Compatible with both Lagrange/Acidify AppInfo JSON (PtVersion) and
 * ntqq-sign-server /api/sign/appinfo JSON (PTVersion + legacy AppClientVersion).
 */

const DEFAULT_LINUX_APP_INFO = Object.freeze({
  os: "Linux",
  kernel: "Linux",
  vendorOs: "linux",
  currentVersion: "3.2.36-55123",
  miscBitmap: 32764,
  ptVersion: "2.0.0",
  ssoVersion: 19,
  packageName: "com.tencent.qq",
  wtLoginSdk: "nt.wtlogin.0.0.1",
  appId: 1600001615,
  subAppId: 537404659,
  appClientVersion: 55123,
  mainSigMap: 169742560,
  subSigMap: 0,
  ntLoginType: 1,
});

function extractBuildNumber(version) {
  const m = String(version || "").match(/-(\d+)$/);
  return m ? parseInt(m[1], 10) : 0;
}

function normalizeAppInfo(raw = {}, base = DEFAULT_LINUX_APP_INFO) {
  if (!raw || typeof raw !== "object") return { ...base };
  const pick = (...keys) => {
    for (const k of keys) {
      if (raw[k] !== undefined && raw[k] !== null && raw[k] !== "") return raw[k];
    }
    return undefined;
  };

  const currentVersion = String(pick("currentVersion", "CurrentVersion", "version") ?? base.currentVersion);
  const rawClientVer = Number(pick("appClientVersion", "AppClientVersion"));
  const buildNum = extractBuildNumber(currentVersion);
  // ntqq-sign-server /appinfo historically shipped placeholder 13172; prefer the actual build suffix when present.
  const appClientVersion =
    Number.isFinite(rawClientVer) && rawClientVer > 0 && !(rawClientVer === 13172 && buildNum > 13172)
      ? rawClientVer
      : (buildNum || base.appClientVersion);

  return {
    os: String(pick("os", "Os", "platform") ?? base.os),
    kernel: String(pick("kernel", "Kernel") ?? base.kernel),
    vendorOs: String(pick("vendorOs", "VendorOs") ?? base.vendorOs),
    currentVersion,
    miscBitmap: Number(pick("miscBitmap", "MiscBitmap") ?? base.miscBitmap),
    ptVersion: String(pick("ptVersion", "PtVersion", "PTVersion") ?? base.ptVersion),
    ssoVersion: Number(pick("ssoVersion", "SsoVersion") ?? base.ssoVersion),
    packageName: String(pick("packageName", "PackageName") ?? base.packageName),
    wtLoginSdk: String(pick("wtLoginSdk", "WtLoginSdk") ?? base.wtLoginSdk),
    appId: Number(pick("appId", "AppId") ?? base.appId),
    subAppId: Number(pick("subAppId", "SubAppId") ?? base.subAppId),
    appClientVersion,
    mainSigMap: Number(pick("mainSigMap", "MainSigMap") ?? base.mainSigMap),
    subSigMap: Number(pick("subSigMap", "SubSigMap") ?? base.subSigMap),
    ntLoginType: Number(pick("ntLoginType", "NTLoginType") ?? base.ntLoginType),
  };
}

function buildQua(appInfo) {
  const osLower = String(appInfo.os || "Linux").toLowerCase();
  let tag = "LNX";
  if (osLower === "windows") tag = "WIN";
  else if (osLower === "mac" || osLower === "macos") tag = "MAC";
  return `V1_${tag}_NQ_${String(appInfo.currentVersion).replace(/-/g, "_")}_GW_B`;
}

function getNtLoginPlatform(appInfo) {
  const osLower = String(appInfo.os || "Linux").toLowerCase();
  if (osLower === "windows") return 4;
  if (osLower === "mac" || osLower === "macos") return 5;
  if (osLower === "linux") return 7;
  return 0;
}

function getOsVer(appInfo) {
  const osLower = String(appInfo.os || "Linux").toLowerCase();
  if (osLower === "windows") return "Windows 10.0.19042";
  if (osLower === "mac" || osLower === "macos") return "macOS 14.4.1";
  if (osLower === "linux") return "Ubuntu 22.04.4 LTS";
  return "";
}

module.exports = {
  DEFAULT_LINUX_APP_INFO,
  normalizeAppInfo,
  buildQua,
  getNtLoginPlatform,
  getOsVer,
};
