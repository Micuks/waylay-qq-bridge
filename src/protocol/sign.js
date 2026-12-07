"use strict";

const { normalizeAppInfo } = require("./app-info");

/**
 * SSO commands that require signature attachment on Linux NTQQ.
 */
const LINUX_SIGN_COMMANDS = new Set([
  "trpc.o3.ecdh_access.EcdhAccess.SsoEstablishShareKey",
  "trpc.o3.ecdh_access.EcdhAccess.SsoSecureAccess",
  "trpc.o3.report.Report.SsoReport",
  "trpc.o3.ecdh_access.EcdhAccess.SsoSecureA2Access",
  "trpc.o3.ecdh_access.EcdhAccess.SsoSecureA2Establish",
  "MessageSvc.PbSendMsg",
  "trpc.group.long_msg_interface.MsgService.SsoRecvLongMsg",
  "trpc.group.long_msg_interface.MsgService.SsoSendLongMsg",
  "trpc.msg.msg_svc.MsgService.SsoReadedReport",
  "trpc.msg.msg_svc.MsgService.SsoC2CRecallMsg",
  "wtlogin.trans_emp",
  "wtlogin.login",
  "trpc.login.ecdh.EcdhService.SsoKeyExchange",
  "trpc.login.ecdh.EcdhService.SsoNTLoginPasswordLogin",
  "trpc.login.ecdh.EcdhService.SsoNTLoginEasyLogin",
  "trpc.login.ecdh.EcdhService.SsoNTLoginPasswordLoginNewDevice",
  "trpc.login.ecdh.EcdhService.SsoNTLoginEasyLoginUnusualDevice",
  "trpc.login.ecdh.EcdhService.SsoNTLoginPasswordLoginUnusualDevice",
  "trpc.login.ecdh.EcdhService.SsoNTLoginAuthLogin",
  "trpc.login.ecdh.EcdhService.SsoNTLoginAuthCodeLogin",
  "trpc.qqhb.qqhb_proxy.Handler.sso_handle",
  "QQConnectLogin.auth",
  "QQConnectLogin.pre_auth",
  "OidbSvcTrpcTcp.0x11ec_1",
  "OidbSvcTrpcTcp.0x758_1",
  "OidbSvcTrpcTcp.0x7c2_5",
  "OidbSvcTrpcTcp.0x10db_1",
  "OidbSvcTrpcTcp.0x8a1_7",
  "OidbSvcTrpcTcp.0x89a_0",
  "OidbSvcTrpcTcp.0x89a_15",
  "OidbSvcTrpcTcp.0x88d_0",
  "OidbSvcTrpcTcp.0x88d_14",
  "OidbSvcTrpcTcp.0x112a_1",
  "OidbSvcTrpcTcp.0x112a_2",
  "OidbSvcTrpcTcp.0x587_74",
  "OidbSvcTrpcTcp.0x1100_1",
  "OidbSvcTrpcTcp.0x1102_1",
  "OidbSvcTrpcTcp.0x1103_1",
  "OidbSvcTrpcTcp.0x1107_1",
  "OidbSvcTrpcTcp.0x1105_1",
  "OidbSvcTrpcTcp.0xf88_1",
  "OidbSvcTrpcTcp.0xf89_1",
  "OidbSvcTrpcTcp.0xf57_1",
  "OidbSvcTrpcTcp.0xf57_106",
  "OidbSvcTrpcTcp.0xf57_9",
  "OidbSvcTrpcTcp.0xf55_1",
  "OidbSvcTrpcTcp.0xf67_1",
  "OidbSvcTrpcTcp.0xf67_5",
  "OidbSvcTrpcTcp.0x6d9_4",
  "trpc.login.ecdh.EcdhService.SsoQRLoginGenQr",
  "ConnAuthSvr.fast_qq_login",
  "ConnAuthSvr.sdk_auth_api",
  "ConnAuthSvr.sdk_auth_api_emp",
  "MsgProxy.SendMsg",
  "OidbSvcTrpcTcp.0x101e_1",
  "OidbSvcTrpcTcp.0x101e_2",
  "OidbSvcTrpcTcp.0xf65_1",
  "OidbSvcTrpcTcp.0xf65_10",
  "OidbSvcTrpcTcp.0xf6e_1",
  "OidbSvcTrpcTcp.0xfa5_1",
  "trpc.group_pro.msgproxy.sendmsg",
  "trpc.passwd.manager.PasswdManager.SetPasswd",
  "trpc.passwd.manager.PasswdManager.VerifyPasswd",
  "wtlogin_device.login",
  "wtlogin_device.tran_sim_emp",
  "trpc.login.ecdh.EcdhService.SsoNTLoginTGTExchangeFastLogin",
  "trpc.ecom.api_gateway.ApiGateway.SsoForward",
  "OidbSvcTrpcTcp.0x917b_1",
  "OidbSvcTcp.0x102a",
  "OidbSvcTrpcTcp.0x102a_0",
  "OidbSvcTrpcTcp.0x102a_1",
  "OidbSvc.0xcd5",
  "OidbSvcTrpcTcp.0xcd5",
  "OidbSvcTrpcTcp.0xcd5_0",
  "OidbSvc.0xdc2_34",
  "OidbSvcTrpcTcp.0xdc2_58",
  "OidbSvcTrpcTcp.0xdc2_59",
  "OidbSvcTrpcTcp.0x10c8_2",
  "OidbSvcTrpcTcp.0x93d7_1",
  "OidbSvc.0xb77_9",
  "OidbSvcTrpcTcp.0x112e_1",
  "OidbSvcTrpcTcp.0x10c8_1",
  "OidbSvcTrpcTcp.0x962a_1",
  "OidbSvcTrpcTcp.0x9409_7",
  "OidbSvcTrpcTcp.0x9409_10",
  "OidbSvcTrpcTcp.0x9409_11",
  "OidbSvcTrpcTcp.0x9409_12",
  "OidbSvcTrpcTcp.0x9409_13",
  "OidbSvcTrpcTcp.0x9409_14",
  "OidbSvcTrpcTcp.0x9409_15",
  "OidbSvcTrpcTcp.0x9409_16",
  "OidbSvcTrpcTcp.0x9409_18",
  "OidbSvcTrpcTcp.0x101b_1",
  "trpc.login.ecdh.EcdhService.SsoNTLoginRefreshTicket",
]);

function joinUrl(base, suffix) {
  const cleanBase = String(base || "").replace(/\/+$/, "");
  const cleanSuffix = String(suffix || "").replace(/^\/+/, "");
  return cleanSuffix ? `${cleanBase}/${cleanSuffix}` : cleanBase;
}

function hexOrEmpty(str) {
  return typeof str === "string" && str.length > 0 ? Buffer.from(str, "hex") : Buffer.alloc(0);
}

/**
 * HTTP client for ntqq-sign-server / Lagrange V2 sec-sign API.
 */
class SignClient {
  constructor({ url, token = "", timeoutMs = 10000, fetchImpl = globalThis.fetch } = {}) {
    if (!url) throw new Error("SIGN_API_URL is required in protocol mode");
    this.baseUrl = String(url).replace(/\/+$/, "");
    this.token = token || "";
    this.timeoutMs = timeoutMs;
    this._fetch = fetchImpl;
  }

  _headers() {
    const headers = { "Content-Type": "application/json" };
    if (this.token) headers.Authorization = `Bearer ${this.token}`;
    return headers;
  }

  shouldSign(cmd) {
    return LINUX_SIGN_COMMANDS.has(cmd);
  }

  async sign(cmd, seq, src, { uin = 0, guid = "", qua = "" } = {}) {
    if (!this.shouldSign(cmd)) return null;
    const bodyHex = Buffer.isBuffer(src) ? src.toString("hex") : Buffer.from(src || []).toString("hex");
    // Support both base URL (http://host:port) and explicit endpoint URL (http://host:port/api/sign/sec-sign)
    const isExplicitEndpoint = /\/(sec-sign|sign)$/i.test(this.baseUrl);
    const endpoint = isExplicitEndpoint ? this.baseUrl : joinUrl(this.baseUrl, "api/sign/sec-sign");

    const res = await this._fetch(endpoint, {
      method: "POST",
      headers: this._headers(),
      signal: AbortSignal.timeout(this.timeoutMs),
      body: JSON.stringify({
        command: cmd,
        cmd,
        seq,
        body: bodyHex,
        src: bodyHex,
        uin,
        guid,
        qua,
      }),
    });
    if (!res.ok) {
      throw new Error(`Sign server HTTP ${res.status} for ${cmd}`);
    }
    const json = await res.json();
    if (typeof json.code === "number" && json.code !== 0) {
      throw new Error(`Sign server error ${json.code}: ${json.message || ""}`);
    }
    const val = json.value || json;
    const signHex = val.sec_sign ?? val.sign;
    if (typeof signHex !== "string" || !signHex.length) {
      throw new Error(`Sign server returned empty signature for ${cmd}`);
    }
    return {
      sign: hexOrEmpty(signHex),
      token: hexOrEmpty(val.sec_token ?? val.token ?? ""),
      extra: hexOrEmpty(val.sec_extra ?? val.extra ?? ""),
    };
  }

  async fetchAppInfo() {
    const base = this.baseUrl.replace(/\/api\/sign\/sec-sign$/i, "").replace(/\/sign$/i, "");
    for (const suffix of ["api/sign/appinfo", "appinfo"]) {
      try {
        const res = await this._fetch(joinUrl(base, suffix), {
          method: "GET",
          headers: this.token ? { Authorization: `Bearer ${this.token}` } : {},
          signal: AbortSignal.timeout(5000),
        });
        if (res.ok) {
          const json = await res.json();
          if (json && typeof json === "object") return normalizeAppInfo(json);
        }
      } catch {
        // try next endpoint
      }
    }
    return null;
  }

  async checkHealth() {
    const base = this.baseUrl.replace(/\/api\/sign\/sec-sign$/i, "").replace(/\/sign$/i, "");
    try {
      const res = await this._fetch(joinUrl(base, "health"), {
        method: "GET",
        signal: AbortSignal.timeout(4000),
      });
      if (!res.ok) return { ok: false, status: res.status };
      const json = await res.json();
      return { ok: json?.status === "ok", ...json };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  }
}

module.exports = {
  LINUX_SIGN_COMMANDS,
  SignClient,
};
