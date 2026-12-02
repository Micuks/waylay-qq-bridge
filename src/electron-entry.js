"use strict";

// Installed as QQ's package main. Load its recorded original launcher before
// Electron emits ready so official QQ can install its own startup handlers.
const fs = require("fs");
const path = require("path");
const { app } = require("electron");
const bridgeDir = path.resolve(process.env.WAYLAY_DIR || "/app/qq-bridge");

async function boot() {
  const { resolveMode } = require(path.join(bridgeDir, "src/mode.js"));
  const mode = resolveMode(process.argv, process.env);
  process.env.WAYLAY_MODE = mode;
  app.disableHardwareAcceleration();
  if (mode === "official") {
    const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, "package.json"), "utf8"));
    if (typeof pkg._originalMain !== "string" || !pkg._originalMain.trim()) {
      throw new Error("Official QQ launcher is missing from package.json (_originalMain)");
    }
    const main = require.resolve(path.resolve(__dirname, pkg._originalMain));
    if (main === __filename) throw new Error("Official QQ launcher points back to the bridge entry");
    require(main);
  }
  await app.whenReady();
  // The official singleton belongs to the QQ package whose launcher ran.
  const boot = mode === "official" ? { mode, qqResourceAppDir: __dirname } : { mode };
  await require(path.join(bridgeDir, "src/index.js")).start(boot);
}

boot().catch((error) => {
  console.error("[entry] QQ bridge startup failed:", error);
  app.exit(1);
});
