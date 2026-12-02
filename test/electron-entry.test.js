"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const vm = require("node:vm");
const { createRequire } = require("node:module");
const { resolveMode } = require("../src/mode");

async function launch(t, args, manifest) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "waylay-entry-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "entry.js");
  const launcher = path.join(dir, "launcher.js");
  fs.writeFileSync(file, fs.readFileSync(require.resolve("../src/electron-entry")));
  fs.writeFileSync(launcher, "");
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify(manifest));
  const env = { WAYLAY_DIR: path.relative(process.cwd(), dir), WAYLAY_MODE: "standalone" };
  const events = [];
  const errors = [];
  const local = createRequire(file);
  const app = {
    disableHardwareAcceleration() {},
    async whenReady() { events.push("ready"); },
    exit(code) { events.push("exit " + code); },
  };
  function load(id) {
    if (id === "electron") return { app };
    if (id === launcher) {
      env.WAYLAY_MODE = "standalone";
      env.QQ_APP_DIR = path.join(dir, "another-qq");
      return events.push("original");
    }
    if (id === path.join(dir, "src/mode.js")) return { resolveMode };
    if (id === path.join(dir, "src/index.js")) {
      return { start(boot) {
        if (boot.mode === "official") assert.equal(boot.qqResourceAppDir, dir);
        events.push("bridge " + boot.mode);
      } };
    }
    return local(id);
  }
  load.resolve = local.resolve;
  vm.runInNewContext(fs.readFileSync(file, "utf8"), {
    process: { argv: args, env }, __dirname: dir, __filename: file, require: load,
    console: { error: (...items) => errors.push(items.join(" ")) },
  }, { filename: file });
  await new Promise(setImmediate);
  return { events, errors };
}

test("official QQ's original main loads before Electron ready and the bridge starts once", async (t) => {
  const { events, errors } = await launch(t, ["--mode=standalone", "--mode=OFFICIAL"], { _originalMain: "./launcher.js" });
  assert.deepEqual(errors, []);
  assert.deepEqual(events, ["original", "ready", "bridge official"]);
});

test("standalone skips the original main and invalid official configuration fails visibly", async (t) => {
  assert.deepEqual((await launch(t, [], {})).events, ["ready", "bridge standalone"]);
  for (const manifest of [{}, { _originalMain: "./entry.js" }, { _originalMain: "./missing.js" }]) {
    const { events, errors } = await launch(t, ["--mode=official"], manifest);
    assert.deepEqual(events, ["exit 1"]);
    assert.match(errors[0], /startup failed/);
  }
});

test("Electron and the bridge use one normalized mode with final CLI override", () => {
  assert.equal(resolveMode([], {}), "standalone");
  assert.equal(resolveMode([], { WAYLAY_MODE: " Official " }), "official");
  assert.equal(resolveMode(["--mode=official", "--mode=other"], { WAYLAY_MODE: "official" }), "standalone");
});
