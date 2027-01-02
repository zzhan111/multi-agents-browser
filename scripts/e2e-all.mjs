#!/usr/bin/env node
// Runs every end-to-end suite: scripts/e2e.mjs, then each scripts/e2e-*.mjs
// (one file per fixed item, so parallel branches don't edit the same file),
// then the batch-1 drive-by check. Exits non-zero if any suite fails.
// E2E_HEADED=1 runs only the suites about browsers with a window, with one
// (`pnpm test:e2e:headed` does so on a private X server).
// Usage: CHROMIUM=<chrome> node scripts/e2e-all.mjs [dist]
import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { useOwnTmpdir } from "./lib/e2e-sessions-harness.mjs";
import { useOwnNamespaces } from "./lib/own-namespaces.mjs";

await useOwnNamespaces();

const here = dirname(fileURLToPath(import.meta.url));
// Every suite, and every browser it starts, keeps its temporary files in this run's own directory.
useOwnTmpdir();
const all = [
  "e2e.mjs",
  ...readdirSync(here).filter((f) => /^e2e-.+\.mjs$/.test(f) && f !== "e2e-all.mjs").sort(),
  "driveby-check.mjs",
];
// Item 17 is about starting without a display, so it brings its own environment.
const suites = process.env.E2E_HEADED === "1" ? all.filter((f) => /^e2e-(23|b3-15|b4-(?!17)|b8-last-tab)/.test(f)) : all;
const failed = [];
for (const suite of suites) {
  console.log(`\n=== ${suite}`);
  const t = Date.now();
  const { status } = spawnSync(process.execPath, [join(here, suite), ...process.argv.slice(2)], { stdio: "inherit", timeout: 15 * 60_000 });
  console.log(`=== ${suite}: ${status === 0 ? "ok" : `FAILED (exit ${status})`} in ${Math.round((Date.now() - t) / 1000)}s`);
  if (status !== 0) failed.push(suite);
}
if (failed.length) {
  console.error(`\nFailed suites: ${failed.join(", ")}`);
  process.exitCode = 1;
}
