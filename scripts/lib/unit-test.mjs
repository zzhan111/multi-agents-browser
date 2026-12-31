// A package's unit tests (`pnpm test` in packages/*): tsx's test runner with the
// home guard of test-home.mjs, and TEMP, TMP and TMPDIR pointed at a directory of
// this run that is removed afterwards. Without it every run leaves directories in
// the real temporary folder: PowerShell Add-Type compiles in %TEMP% on Windows, and
// tsx keeps its cache there (WIN had hundreds of them).
// Usage, from a package directory: node ../../scripts/lib/unit-test.mjs <test files or globs>
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const dir = mkdtempSync(join(tmpdir(), "ma-unit-"));
const tsx = createRequire(join(process.cwd(), "package.json")).resolve("tsx/cli");
const home = pathToFileURL(fileURLToPath(new URL("./test-home.mjs", import.meta.url))).href;
const run = spawnSync(process.execPath, [tsx, "--import", home, "--test", ...process.argv.slice(2)], {
  stdio: "inherit",
  env: { ...process.env, TEMP: dir, TMP: dir, TMPDIR: dir },
});
try {
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
} catch (err) {
  console.error(`unit-test: could not remove ${dir}: ${err instanceof Error ? err.message : String(err)}`);
}
if (run.error) console.error(`unit-test: ${run.error.message}`);
process.exit(run.status ?? 1);
