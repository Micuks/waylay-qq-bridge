#!/usr/bin/env node
"use strict";

const fs = require("fs");
const path = require("path");

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Extract the release notes section for `versionOrTag` (e.g. "v0.4.7" or "0.4.7")
 * from Keep-a-Changelog formatted markdown (`## [0.4.7] - YYYY-MM-DD`).
 * Returns null if the section is not found.
 */
function extractChangelogSection(markdown, versionOrTag) {
  const version = String(versionOrTag || "").replace(/^v/i, "").trim();
  if (!version) return null;

  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  const headerRe = new RegExp(`^##\\s+\\[${escapeRegExp(version)}\\](?:\\s|$)`);
  const nextSectionRe = /^##\s+\[/;

  let start = -1;
  for (let i = 0; i < lines.length; i++) {
    if (headerRe.test(lines[i])) {
      start = i + 1;
      break;
    }
  }
  if (start === -1) return null;

  const body = [];
  for (let i = start; i < lines.length; i++) {
    if (nextSectionRe.test(lines[i])) break;
    body.push(lines[i]);
  }

  // Trim leading/trailing blank lines and trailing horizontal rules (`---`)
  while (body.length && body[0].trim() === "") body.shift();
  while (body.length && (body[body.length - 1].trim() === "" || body[body.length - 1].trim() === "---")) {
    body.pop();
  }

  return body.length ? body.join("\n") : null;
}

module.exports = { extractChangelogSection };

if (require.main === module) {
  const args = process.argv.slice(2);
  const tag = args[0];
  const changelogPath = args[1] || path.join(__dirname, "..", "CHANGELOG.md");

  if (!tag) {
    console.error("Usage: node scripts/extract-changelog.js <tag-or-version> [changelog-path]");
    process.exit(2);
  }

  const md = fs.readFileSync(changelogPath, "utf-8");
  const section = extractChangelogSection(md, tag);
  if (!section) {
    console.error(`No CHANGELOG section found for version "${tag}" in ${changelogPath}`);
    process.exit(1);
  }
  process.stdout.write(section + "\n");
}
