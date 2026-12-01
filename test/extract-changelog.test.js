"use strict";

const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { extractChangelogSection } = require("../scripts/extract-changelog");

const SAMPLE = `# 变更日志

## [0.4.7] - 2026-12-01

### 修复

- 修复项 A
- 修复项 B

## [0.4.6] - 2026-12-01

### 变更

- 变更项 C

---

## [0.4.5] - 2026-11-30

### 修复

- 修复项 D
`;

describe("extractChangelogSection", () => {
  test("extracts section with v-prefixed tag", () => {
    const out = extractChangelogSection(SAMPLE, "v0.4.7");
    assert.equal(out, "### 修复\n\n- 修复项 A\n- 修复项 B");
  });

  test("strips trailing horizontal rule separator", () => {
    const out = extractChangelogSection(SAMPLE, "0.4.6");
    assert.equal(out, "### 变更\n\n- 变更项 C");
  });

  test("extracts final section at EOF", () => {
    const out = extractChangelogSection(SAMPLE, "v0.4.5");
    assert.equal(out, "### 修复\n\n- 修复项 D");
  });

  test("returns null for missing version", () => {
    assert.equal(extractChangelogSection(SAMPLE, "v9.9.9"), null);
  });

  test("extracts current package.json version from real CHANGELOG.md", () => {
    const root = path.join(__dirname, "..");
    const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf-8"));
    const md = fs.readFileSync(path.join(root, "CHANGELOG.md"), "utf-8");
    const out = extractChangelogSection(md, `v${pkg.version}`);
    assert.ok(out && out.length > 0, `Expected CHANGELOG.md to contain section for ${pkg.version}`);
  });
});
