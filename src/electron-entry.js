"use strict";

/**
 * Entry point for Waylay inside QQ's Electron runtime.
 *
 * Modes (WAYLAY_MODE env var or --mode= CLI flag):
 *   - standalone (default): Loads wrapper.node directly with minimal RAM.
 *   - official: Boots the unmodified official Linux QQ app (_originalMain)
 *     inside Xvfb so QQ itself manages the engine, session, RDelivery, and
 *     background lifecycle, then attaches Waylay to the live wrapper.node
 *     singletons for maximum long-running stability.
 */

const fs = require("fs");
const path = require("path");

module.paths.push("/app/qq-bridge/node_modules");

function resolveMode() {
  for (const arg of process.argv) {
    if (arg.startsWith("--mode=")) {
      return arg.split("=")[1].trim().toLowerCase();
    }
  }
  return (process.env.WAYLAY_MODE || "standalone").trim().toLowerCase();
}

const mode = resolveMode() === "official" ? "official" : "standalone";
process.env.WAYLAY_MODE = mode;

const { app } = require("electron");
app.disableHardwareAcceleration();

if (mode === "official") {
  console.log("[hook] Starting bridge in official client mode...");
  let originalMain = "./application.asar/app_launcher/index.js";
  try {
    const pkgPath = path.join(__dirname, "package.json");
    const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf-8"));
    if (pkg._originalMain) originalMain = pkg._originalMain;
  } catch (e) {
    console.warn("[hook] Failed to read _originalMain from package.json, using default:", e.message);
  }
  const resolvedOriginal = path.resolve(__dirname, originalMain);
  require(resolvedOriginal);

  app.whenReady().then(() => {
    console.log("[hook] Official QQ app ready, attaching waylay bridge...");
    require("/app/qq-bridge/src/index.js");
  });
} else {
  console.log("[hook] Starting bridge in standalone mode...");
  app.whenReady().then(() => {
    console.log("[hook] App ready, loading bridge...");
    require("/app/qq-bridge/src/index.js");
  });
}
