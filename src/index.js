"use strict";

const { Bridge } = require("./bridge");
const { resolveMode } = require("./mode");
const { setMusicSignConfig } = require("./music-sign");
const { VERSION } = require("./version");

// --- Parse CLI arguments and environment ---

function parseNonNegativeInt(raw, fallback) {
  if (raw == null || !/^\d+$/.test(String(raw).trim())) return fallback;
  const n = Number(raw);
  // Node converts overflowing timer intervals into one-millisecond intervals.
  return Number.isSafeInteger(n) && n <= 0x7fffffff ? n : fallback;
}

function parseConfig(argv = process.argv, env = process.env) {
  const config = {
    mode: resolveMode(argv, env),
    port: parseInt(env.BRIDGE_PORT || "13000"),
    host: env.BRIDGE_HOST || "0.0.0.0",
    quickLoginQQ: env.AUTO_LOGIN_QQ || "",
    // Auto re-login after being kicked offline (default on; set AUTO_RELOGIN=false to disable,
    // e.g. if it causes a tug-of-war with another PC-slot login). Security/risk kicks always
    // pause auto-relogin regardless of this flag.
    autoRelogin: String(env.AUTO_RELOGIN ?? "").trim().toLowerCase() !== "false",
    // Device name reported to QQ (login hostName + deviceInfo.devName). Defaults to os.hostname().
    deviceName: env.DEVICE_NAME || "",
    qqResourceAppDir: env.QQ_APP_DIR || "/opt/QQ/resources/app",

    // Active session liveness watchdog (local MSF / kernel status check; 0 disables)
    livenessCheckIntervalMs: parseNonNegativeInt(env.LIVENESS_CHECK_INTERVAL_MS, 30000),
    livenessFailThreshold: Math.max(1, parseNonNegativeInt(env.LIVENESS_FAIL_THRESHOLD, 2)),
    msfDisconnectGraceMs: parseNonNegativeInt(env.MSF_DISCONNECT_GRACE_MS, 60000),

    // Optional per-group outbound message pacing (0 disables)
    sendGroupMinIntervalMs: parseNonNegativeInt(env.SEND_GROUP_MIN_INTERVAL_MS, 0),
    sendGroupJitterMs: parseNonNegativeInt(env.SEND_GROUP_JITTER_MS, 0),

    // Pure-protocol mode config (WAYLAY_MODE=protocol)
    signApiUrl: env.SIGN_API_URL || "",
    signApiToken: env.SIGN_API_TOKEN || "",
    protocolDataDir: env.PROTOCOL_DATA_DIR || "",
    protocolAppInfoPath: env.PROTOCOL_APP_INFO || "",
    protocolMsgStoreMaxEntries: parseNonNegativeInt(env.PROTOCOL_MSG_STORE_MAX, 5000) || 5000,
    protocolMsgStoreRetainDays: parseNonNegativeInt(env.PROTOCOL_MSG_STORE_RETAIN_DAYS, 0),
    autoRenewSession: String(env.AUTO_RENEW_SESSION ?? "").trim().toLowerCase() !== "false",

    // OneBot v11 config
    onebotWsPort: parseInt(env.ONEBOT_WS_PORT || "0"),
    onebotWsHost: env.ONEBOT_WS_HOST || "0.0.0.0",
    onebotWsReverseUrls: parseJsonArray(env.ONEBOT_WS_REVERSE_URLS || ""),
    onebotToken: env.ONEBOT_TOKEN || "",
    musicSignUrl: env.MUSIC_SIGN_URL || "",
    musicSignToken: env.MUSIC_SIGN_TOKEN || "",

    // OneBot v12 config
    onebot12WsPort: parseInt(env.ONEBOT12_WS_PORT || "0"),
    onebot12WsHost: env.ONEBOT12_WS_HOST || env.ONEBOT_WS_HOST || "0.0.0.0",
    onebot12WsReverseUrls: parseJsonArray(env.ONEBOT12_WS_REVERSE_URLS || ""),
    onebot12Token: env.ONEBOT12_TOKEN || "",
    onebot12HttpPort: parseInt(env.ONEBOT12_HTTP_PORT || "0"),
    onebot12HttpHost: env.ONEBOT12_HTTP_HOST || "",
    onebot12HeartbeatIntervalMs: parseNonNegativeInt(env.ONEBOT12_HEARTBEAT_INTERVAL_MS, 30000),
    onebot12EventBufferSize: parseNonNegativeInt(env.ONEBOT12_EVENT_BUFFER_SIZE, 1000),

    // Milky protocol config
    milkyPort: parseInt(env.MILKY_HTTP_PORT || "0"),
    milkyHost: env.MILKY_HOST || "0.0.0.0",
    milkyToken: env.MILKY_TOKEN || "",
    milkyWebhookUrls: parseJsonArray(env.MILKY_WEBHOOK_URLS || ""),
  };

  for (const arg of argv) {
    if (arg.startsWith("--port=")) config.port = parseInt(arg.split("=")[1]);
    if (arg.startsWith("--host=")) config.host = arg.split("=")[1];
    if (arg.startsWith("--qq-app-dir=")) config.qqResourceAppDir = arg.split("=")[1];
    if (arg.startsWith("--quick-login=")) config.quickLoginQQ = arg.split("=")[1];
    if (arg.startsWith("--device-name=")) config.deviceName = arg.split("=").slice(1).join("=");
    if (arg.startsWith("--sign-api-url=")) config.signApiUrl = arg.split("=").slice(1).join("=");
    if (arg.startsWith("--sign-api-token=")) config.signApiToken = arg.split("=").slice(1).join("=");
    if (arg.startsWith("--protocol-data-dir=")) config.protocolDataDir = arg.split("=").slice(1).join("=");
    if (arg.startsWith("--protocol-app-info=")) config.protocolAppInfoPath = arg.split("=").slice(1).join("=");
    if (arg.startsWith("--onebot-ws-port=")) config.onebotWsPort = parseInt(arg.split("=")[1]);
    if (arg.startsWith("--onebot-ws-reverse=")) {
      config.onebotWsReverseUrls = parseJsonArray(arg.split("=").slice(1).join("="));
    }
    if (arg.startsWith("--onebot-token=")) config.onebotToken = arg.split("=")[1];
    if (arg.startsWith("--music-sign-url=")) config.musicSignUrl = arg.split("=").slice(1).join("=");
    if (arg.startsWith("--music-sign-token=")) config.musicSignToken = arg.split("=").slice(1).join("=");
    if (arg.startsWith("--onebot12-ws-port=")) config.onebot12WsPort = parseInt(arg.split("=")[1]);
    if (arg.startsWith("--onebot12-ws-host=")) config.onebot12WsHost = arg.split("=")[1];
    if (arg.startsWith("--onebot12-ws-reverse=")) {
      config.onebot12WsReverseUrls = parseJsonArray(arg.split("=").slice(1).join("="));
    }
    if (arg.startsWith("--onebot12-token=")) {
      // token 里可能含 '='（如 base64 尾部填充），不能按第一个 '=' 截断
      config.onebot12Token = arg.split("=").slice(1).join("=");
    }
    if (arg.startsWith("--onebot12-http-port=")) config.onebot12HttpPort = parseInt(arg.split("=")[1]);
    if (arg.startsWith("--onebot12-http-host=")) config.onebot12HttpHost = arg.split("=")[1];
    if (arg.startsWith("--milky-port=")) config.milkyPort = parseInt(arg.split("=")[1]);
    if (arg.startsWith("--milky-token=")) config.milkyToken = arg.split("=")[1];
    if (arg.startsWith("--milky-webhook=")) {
      config.milkyWebhookUrls = parseJsonArray(arg.split("=").slice(1).join("="));
    }
  }

  return config;
}

function parseJsonArray(str) {
  if (!str) return [];
  try {
    const parsed = JSON.parse(str);
    return Array.isArray(parsed) ? parsed : [parsed];
  } catch {
    return str.split(",").map((s) => s.trim()).filter(Boolean);
  }
}

async function start(boot) {
  const { BridgeServer } = require("./server");
  const { OneBotAdapter } = require("./onebot/adapter");
  const { MilkyAdapter } = require("./milky/adapter");
  const config = { ...parseConfig(), ...boot };
  setMusicSignConfig({ url: config.musicSignUrl, token: config.musicSignToken });

  console.log(`=== waylay v${VERSION} ===`);
  console.log(`[main] Mode: ${config.mode}, bridge: ${config.host}:${config.port}`);

  const bridge = config.mode === "protocol"
    ? new (require("./protocol/bridge").ProtocolBridge)(config)
    : new Bridge(config);

  // Bridge server (for LLOneBot backward compat)
  const server = new BridgeServer(config.port, config.host, bridge);
  bridge.setServer(server);

  // OneBot v11 adapter (for Yunzai / other frameworks)
  const hasOneBot = config.onebotWsPort || config.onebotWsReverseUrls.length;
  let onebotAdapter = null;
  if (hasOneBot) {
    onebotAdapter = new OneBotAdapter(
      {
        wsPort: config.onebotWsPort,
        wsHost: config.onebotWsHost,
        wsReverseUrls: config.onebotWsReverseUrls,
        token: config.onebotToken,
      },
      bridge
    );
    bridge.setOneBotAdapter(onebotAdapter);
  }

  // OneBot v12 adapter
  const hasOneBot12 = config.onebot12WsPort || config.onebot12HttpPort || config.onebot12WsReverseUrls.length;
  let onebot12Adapter = null;
  if (hasOneBot12) {
    const { OneBot12Adapter } = require("./onebot12/adapter");
    onebot12Adapter = new OneBot12Adapter(
      {
        wsPort: config.onebot12WsPort,
        wsHost: config.onebot12WsHost,
        wsReverseUrls: config.onebot12WsReverseUrls,
        token: config.onebot12Token,
        httpPort: config.onebot12HttpPort,
        httpHost: config.onebot12HttpHost,
        heartbeatIntervalMs: config.onebot12HeartbeatIntervalMs,
        eventBufferSize: config.onebot12EventBufferSize,
      },
      bridge
    );
    bridge.setOneBot12Adapter(onebot12Adapter);
  }

  // Milky protocol adapter
  let milkyAdapter = null;
  if (config.milkyPort) {
    milkyAdapter = new MilkyAdapter(
      {
        port: config.milkyPort,
        host: config.milkyHost,
        token: config.milkyToken,
        webhookUrls: config.milkyWebhookUrls,
      },
      bridge
    );
    bridge.setMilkyAdapter(milkyAdapter);
  }

  // Start servers
  await server.start();
  if (onebotAdapter) await onebotAdapter.start();
  if (onebot12Adapter) await onebot12Adapter.start();
  if (milkyAdapter) await milkyAdapter.start();

  // Then initialize NTQQ
  await bridge.init();

  console.log("[main] Bridge is running. Waiting for QQ login...");
}

module.exports = { parseConfig, start };
if (require.main === module) {
  start().catch((e) => {
    console.error("[main] Fatal error:", e);
    process.exit(1);
  });
}
