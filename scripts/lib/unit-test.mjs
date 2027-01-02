// A package's unit tests (`pnpm test` in packages/*): tsx's test runner with the
// home guard of test-home.mjs, and TEMP, TMP and TMPDIR pointed at a directory of
// this run that is removed afterwards. Without it every run leaves directories in
// the real temporary folder: PowerShell Add-Type compiles in %TEMP% on Windows, and
// tsx keeps its cache there (WIN had hundreds of them).
// On SIGINT, SIGTERM, SIGHUP or SIGBREAK (Ctrl+Break on Windows) the signal goes on to the
// test run, and the directory is removed once it has ended. SIGKILL cannot be caught, nor can
// Windows' TerminateProcess (taskkill /F, Stop-Process, process.kill from another process):
// a run ended that way leaves its ma-unit-* directory behind.
// Usage, from a package directory: node ../../scripts/lib/unit-test.mjs <test files or globs>
import { spawn } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { constants, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { useOwnNamespaces } from "./own-namespaces.mjs";

await useOwnNamespaces();

const dir = mkdtempSync(join(tmpdir(), "ma-unit-"));
const tsx = createRequire(join(process.cwd(), "package.json")).resolve("tsx/cli");
const home = pathToFileURL(fileURLToPath(new URL("./test-home.mjs", import.meta.url))).href;
const env = { ...process.env, TEMP: dir, TMP: dir, TMPDIR: dir };
if (process.platform !== "win32") {
  // No unit test reaches the real `systemctl --user`: MA_BROWSER_SYSTEMCTL is /bin/false unless a
  // test sets its own, a `systemctl` first on PATH fails for code that falls back to the name, and
  // without XDG_RUNTIME_DIR and DBUS_SESSION_BUS_ADDRESS the real one would find no user manager.
  const bin = join(dir, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "systemctl"), "#!/bin/sh\necho 'unit-test: a unit test ran systemctl' \"$*\" >&2\nexit 1\n");
  chmodSync(join(bin, "systemctl"), 0o755);
  env.PATH = `${bin}:${env.PATH ?? ""}`;
  env.MA_BROWSER_SYSTEMCTL = "/bin/false";
  delete env.XDG_RUNTIME_DIR;
  delete env.DBUS_SESSION_BUS_ADDRESS;
}
const child = spawn(process.execPath, [tsx, "--import", home, "--test", ...process.argv.slice(2)], {
  stdio: "inherit",
  env,
});

function cleanup() {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  } catch (err) {
    console.error(`unit-test: could not remove ${dir}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

let received = null;
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP", "SIGBREAK"]) {
  process.on(signal, () => {
    received ??= signal;
    child.kill(signal);
  });
}
child.on("error", (err) => {
  console.error(`unit-test: ${err.message}`);
  cleanup();
  process.exit(1);
});
child.on("close", (code, signal) => {
  cleanup();
  const by = received ?? signal;
  process.exit(by ? 128 + (constants.signals[by] ?? 0) : (code ?? 1));
});
