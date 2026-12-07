"use strict";

function resolveMode(argv = process.argv, env = process.env) {
  let mode = env.WAYLAY_MODE || "standalone";
  for (const arg of argv) {
    if (arg.startsWith("--mode=")) mode = arg.slice("--mode=".length);
  }
  const normalized = mode.trim().toLowerCase();
  if (normalized === "desktop") return "desktop";
  if (normalized === "protocol") return "protocol";
  return "standalone";
}

module.exports = { resolveMode };
