#!/usr/bin/env node
// Point magpie's library at what scripts/install-linux.sh installs (batch 6 items 6 and 7):
//   - an MCP entry that starts ma-browser's server as `node <.../mcp.js or .../ma-browser-mcp>`
//     runs <wrapper> instead, keeping the arguments after the script (such as --remote win):
//     node would read the shell wrapper as JavaScript;
//   - the ma-browser skill comes from <skill-copy>, the read-only copy, not from a checkout,
//     so an agent that edits its skill cannot change the deployment directory.
// Writes library.json only when something changes, after copying it to library.json.bak-<stamp>.
// Prints one line per change; exit 0 also when there is nothing to do.
// Usage: node magpie-library.mjs <library.json> <wrapper> <skill-copy> [--dry-run]
import { copyFileSync, existsSync, lstatSync, readFileSync, readlinkSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

const [lib, wrapper, skillCopy, flag] = process.argv.slice(2);
if (!lib || !wrapper || !skillCopy) {
  console.error("usage: magpie-library.mjs <library.json> <wrapper> <skill-copy> [--dry-run]");
  process.exit(2);
}
const dry = flag === "--dry-run";
const data = JSON.parse(readFileSync(lib, "utf8"));
const changes = [];

for (const entry of Array.isArray(data.mcp) ? data.mcp : []) {
  const args = Array.isArray(entry.args) ? entry.args : [];
  if (!/(?:^|[\\/])node(?:\.exe)?$/.test(entry.command ?? "")) continue;
  const script = args.findIndex((a) => /(?:^|[\\/])(?:ma-browser-mcp|mcp\.js)$/.test(a) || /packages[\\/]mcp[\\/]dist[\\/]index\.js$/.test(a));
  if (script < 0) continue;
  const rest = args.slice(script + 1);
  changes.push(`mcp ${entry.name}: ${[entry.command, ...args].join(" ")} -> ${[wrapper, ...rest].join(" ")}`);
  entry.command = wrapper;
  if (rest.length) entry.args = rest;
  else delete entry.args;
}

// magpie keeps each skill as library/skills/<name>, a link to its source folder.
const skillLink = join(dirname(lib), "library", "skills", "ma-browser");
for (const skill of Array.isArray(data.skills) ? data.skills : []) {
  if (skill.name !== "ma-browser" || skill.source?.kind !== "folder" || skill.source.dir === skillCopy) continue;
  changes.push(`skill ma-browser: source ${skill.source.dir} -> ${skillCopy}`);
  skill.source.dir = skillCopy;
  for (const e of skill.home?.entries ?? []) if (e.link) e.link = skillCopy;
}

for (const line of changes) console.log(`${dry ? "would: " : ""}${line}`);
if (!dry && changes.length) {
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\..*/, "").replace("T", "-");
  copyFileSync(lib, `${lib}.bak-${stamp}`);
  const tmp = `${lib}.tmp.${process.pid}`;
  writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: lstatSync(lib).mode & 0o777 });
  renameSync(tmp, lib);
  console.log(`backup: ${basename(lib)}.bak-${stamp}`);
}
if (!dry && changes.some((c) => c.startsWith("skill ")) && existsSync(dirname(skillLink))) {
  let current = null;
  try { current = readlinkSync(skillLink); } catch { /* none, or not a link */ }
  if (current !== skillCopy) {
    if (current !== null) unlinkSync(skillLink);
    if (existsSync(skillLink)) console.log(`left as is: ${skillLink} is not a link`);
    else {
      symlinkSync(skillCopy, skillLink);
      console.log(`link: ${skillLink} -> ${skillCopy}`);
    }
  }
}
