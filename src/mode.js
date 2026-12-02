"use strict";

function resolveMode(argv = process.argv, env = process.env) {
  let mode = env.WAYLAY_MODE || "standalone";
  for (const arg of argv) {
    if (arg.startsWith("--mode=")) mode = arg.slice("--mode=".length);
  }
  return mode.trim().toLowerCase() === "official" ? "official" : "standalone";
}

module.exports = { resolveMode };
