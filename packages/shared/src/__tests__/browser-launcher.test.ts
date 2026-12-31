import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

import { findBrowserExecutable, launchIsolatedBrowser, launchManagedBrowser, managedBrowserArgs, managedLaunchProblem, ORANGE_CDP_PORT } from "../browser-launcher.js";

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

/** Flags that make Chromium set navigator.webdriver=true (Chromium's runtime_features.cc), which sign-in pages refuse. */
function automationFlags(argv: string[]): string[] {
  return argv.filter((a) => a === "--remote-debugging-port=0" || a.startsWith("--remote-debugging-pipe") || a === "--enable-automation" || a.startsWith("--headless"));
}

/** A CDP-looking endpoint, so a launch attempt resolves to it instead of spawning a browser. */
async function withFakeCdp<T>(fn: (port: number) => Promise<T>): Promise<T> {
  const server = createServer((req, res) => {
    res.writeHead(req.url === "/json/version" ? 200 : 404, { "Content-Type": "application/json" });
    res.end("{}");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    return await fn((server.address() as AddressInfo).port);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test("MA_BROWSER_NO_LAUNCH=1 makes launchManagedBrowser a no-op", async (t) => {
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const saved = { MA_BROWSER_NO_LAUNCH: process.env.MA_BROWSER_NO_LAUNCH, BB_BROWSER_HOME: process.env.BB_BROWSER_HOME };
  // Never the real ~/.bb-browser: with its orange marker a launch would go to the user's own profile.
  const home = mkdtempSync(join(tmpdir(), "ma-no-launch-"));
  process.env.BB_BROWSER_HOME = home;
  t.after(() => {
    for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    rmSync(home, { recursive: true, force: true });
  });

  await withFakeCdp(async (port) => {
    process.env.MA_BROWSER_NO_LAUNCH = "1";
    assert.equal(await launchManagedBrowser(port), null);

    // Without the opt-out the same call adopts the reachable endpoint, which
    // proves the null above came from the opt-out. Needs an installed browser
    // to get past the executable check; nothing is spawned either way.
    if (findBrowserExecutable()) {
      delete process.env.MA_BROWSER_NO_LAUNCH;
      assert.deepEqual(await launchManagedBrowser(port), { host: "127.0.0.1", port });
    }
  });
});

test("sweepIsolatedBrowsers removes only dead leftovers of its own home, never another run's directories", async () => {
  const { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync } = await import("node:fs");
  const { spawnSync } = await import("node:child_process");
  const { join } = await import("node:path");
  const os = await import("node:os");
  const { sweepIsolatedBrowsers } = await import("../browser-launcher.js");

  const root = mkdtempSync(join(os.tmpdir(), "ma-sweep-test-"));
  // os.tmpdir() reads TMPDIR on POSIX and TEMP, then TMP, on Windows: point all three at the test dir.
  const saved = { TMPDIR: process.env.TMPDIR, TEMP: process.env.TEMP, TMP: process.env.TMP, BB_BROWSER_HOME: process.env.BB_BROWSER_HOME };
  const tmp = join(root, "tmp");
  process.env.TMPDIR = process.env.TEMP = process.env.TMP = tmp;
  process.env.BB_BROWSER_HOME = join(root, "home-a");
  mkdirSync(tmp);
  // A PID that certainly belongs to no running process any more.
  const deadPid = spawnSync(process.execPath, ["-e", "0"]).pid!;
  const ownHome = join(root, "home-a", "browser");
  const make = (name: string, owner?: object) => {
    const dir = join(tmp, name);
    mkdirSync(join(dir, "profile"), { recursive: true });
    if (owner) writeFileSync(join(dir, "owner.json"), JSON.stringify(owner));
    return dir;
  };
  try {
    assert.equal(os.tmpdir(), tmp, "the sweep scans the test's temp dir, not the system one");
    const mineDead = make("ma-browser-gray-mine", { daemonPid: deadPid, home: ownHome });
    const otherHome = make("ma-browser-gray-other", { daemonPid: deadPid, home: join(root, "home-b", "browser") });
    const liveDaemon = make("ma-browser-gray-live", { daemonPid: process.ppid, home: ownHome });
    const unclaimed = make("ma-browser-gray-launching");
    const harness = make("ma-e2e-s-someone", { daemonPid: deadPid, home: ownHome });

    assert.deepEqual(sweepIsolatedBrowsers(), [mineDead]);
    assert.equal(existsSync(mineDead), false);
    for (const dir of [otherHome, liveDaemon, unclaimed, harness]) assert.equal(existsSync(dir), true, dir);
  } finally {
    for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    rmSync(root, { recursive: true, force: true });
  }
});

test("a browser that ends before its port opens leaves its exit code and last stderr lines, and the next attempt starts a new one", { skip: process.platform === "win32" }, async (t) => {
  const { mkdtempSync, readFileSync, rmSync, writeFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const root = mkdtempSync(join(tmpdir(), "ma-launch-problem-"));
  const names = ["BB_BROWSER_HOME", "MA_BROWSER_EXECUTABLE", "MA_BROWSER_NO_LAUNCH", "MA_BROWSER_SYSTEMCTL", "MA_BROWSER_HEADLESS", "WAYLAND_DISPLAY", "DISPLAY"];
  const saved = Object.fromEntries(names.map((n) => [n, process.env[n]]));
  t.after(() => {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    rmSync(root, { recursive: true, force: true });
  });
  for (const name of names) delete process.env[name];
  const starts = join(root, "starts");
  const browser = join(root, "browser.sh");
  const fake = (body: string) => writeFileSync(browser, `#!/bin/sh\necho start >> '${starts}'\n${body}\n`, { mode: 0o755 });
  const started = () => { try { return readFileSync(starts, "utf8").trim().split("\n").length; } catch { return 0; } };
  process.env.BB_BROWSER_HOME = join(root, "home");
  process.env.MA_BROWSER_EXECUTABLE = browser;
  process.env.MA_BROWSER_SYSTEMCTL = join(root, "no-systemctl");
  // A free port, so the launcher's probe finds nothing and every attempt starts the fake.
  const port = await freePort();

  fake("i=1; while [ $i -le 30 ]; do echo \"line $i\" >&2; i=$((i+1)); done; printf 'Missing X server or $DISPLAY' >&2; exit 21");
  for (const attempt of [1, 2]) {
    assert.equal(await launchManagedBrowser(port, { mode: "headless" }), null);
    const problem = managedLaunchProblem();
    assert.equal(problem?.kind, "exited");
    assert.ok(problem.kind === "exited");
    assert.equal(problem.exit, "exit code 21");
    assert.equal(problem.stderr.length, 10, "only the last lines");
    assert.equal(problem.stderr.at(-1), "Missing X server or $DISPLAY", "an unterminated last line counts");
    assert.equal(problem.stderr.at(-2), "line 30");
    assert.equal(started(), attempt, "each attempt starts a process");
  }

  fake("kill -SEGV $$");
  assert.equal(await launchManagedBrowser(port, { mode: "headless" }), null);
  assert.deepEqual(managedLaunchProblem(), { kind: "exited", exit: "signal SIGSEGV", stderr: [] });

  // Exit code 0: a browser already running on the profile took over. Not started again at once.
  fake("echo 'Opening in existing browser session.' >&2; exit 0");
  const before = started();
  for (let i = 0; i < 2; i++) {
    assert.equal(await launchManagedBrowser(port, { mode: "headless" }), null);
    assert.deepEqual(managedLaunchProblem(), { kind: "handed_over", stderr: ["Opening in existing browser session."] });
  }
  assert.equal(started(), before + 1, "every further start would open one more tab over there");

  if (process.platform === "linux") {
    assert.equal(await launchManagedBrowser(port, { mode: "headed", bypassGrace: true }), null);
    assert.deepEqual(managedLaunchProblem(), { kind: "no_display" });
    assert.equal(started(), before + 1, "nothing is started without a display");
  }

  process.env.MA_BROWSER_EXECUTABLE = join(root, "missing");
  assert.equal(await launchManagedBrowser(port, { mode: "headless" }), null);
  assert.deepEqual(managedLaunchProblem(), { kind: "no_executable" });
});

// Every platform: the argument list is built without spawning anything, so Linux CI
// also covers the Windows stealth arguments and the WIN run covers the Linux ones.
test("the managed browser's command line has a fixed port and no automation flags, on Linux and in each Windows mode", () => {
  for (const platform of ["linux", "win32", "darwin"] as const) {
    for (const mode of ["headed", "headless"] as const) {
      for (const restoreSession of [false, true]) {
        const args = managedBrowserArgs({ platform, mode, nativeHeadless: false, restoreSession, port: ORANGE_CDP_PORT, profileDir: "/p" });
        const what = `${platform} ${mode} restore=${restoreSession}: ${args.join(" ")}`;
        assert.deepEqual(automationFlags(args), [], what);
        assert.ok(args.includes(`--remote-debugging-port=${ORANGE_CDP_PORT}`), what);
        assert.equal(args.includes("--window-position=-32000,-32000"), platform === "win32" && mode === "headless", `the stealth window: ${what}`);
      }
    }
    // Native headless only when asked for (mode headless --native, or Linux headless): then exactly that one flag.
    const native = managedBrowserArgs({ platform, mode: "headless", nativeHeadless: true, restoreSession: false, port: 19825, profileDir: "/p" });
    assert.deepEqual(automationFlags(native), ["--headless=new"], native.join(" "));
  }
});

// POSIX only: the stand-in browser is a shell script, which Windows cannot spawn
// as an executable. The argument list itself is checked on every platform above.
test("the orange and the default managed browser start without automation flags; only the gray tier may use port 0 and headless", { skip: process.platform === "win32" }, async (t) => {
  const { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const root = mkdtempSync(join(tmpdir(), "ma-launch-flags-"));
  const names = ["BB_BROWSER_HOME", "MA_BROWSER_EXECUTABLE", "MA_BROWSER_NO_LAUNCH", "MA_BROWSER_SYSTEMCTL", "TMPDIR", "WAYLAND_DISPLAY", "DISPLAY"];
  const saved = Object.fromEntries(names.map((n) => [n, process.env[n]]));
  t.after(() => {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    rmSync(root, { recursive: true, force: true });
  });
  for (const name of names) delete process.env[name];
  // Records its arguments, then exits without opening a port: nothing real starts.
  const argvFile = join(root, "argv");
  writeFileSync(join(root, "browser.sh"), `#!/bin/sh\nprintf '%s\\n' "$@" > '${argvFile}'\nexit 3\n`, { mode: 0o755 });
  process.env.MA_BROWSER_EXECUTABLE = join(root, "browser.sh");
  process.env.MA_BROWSER_SYSTEMCTL = join(root, "no-systemctl");
  process.env.TMPDIR = join(root, "tmp");
  mkdirSync(process.env.TMPDIR);
  process.env.DISPLAY = ":999"; // headed, as the orange browser runs; the stand-in never connects
  const argv = () => readFileSync(argvFile, "utf8").trim().split("\n");
  const debugPort = (args: string[]) => Number(args.find((a) => a.startsWith("--remote-debugging-port="))?.split("=")[1]);

  // Orange tier, even when a caller asks for port 0: a fixed non-zero port (ORANGE_CDP_PORT, or the next free odd one).
  process.env.BB_BROWSER_HOME = join(root, "orange");
  mkdirSync(join(root, "orange", "browser"), { recursive: true });
  writeFileSync(join(root, "orange", "browser", "orange"), "");
  assert.equal(await launchManagedBrowser(0, { mode: "headed", bypassGrace: true }), null);
  const orange = argv();
  assert.deepEqual(automationFlags(orange), [], orange.join(" "));
  const port = debugPort(orange);
  assert.ok(port >= ORANGE_CDP_PORT && port % 2 === 1, `orange port ${port}`);
  assert.equal(readFileSync(join(root, "orange", "browser", "cdp-port"), "utf8"), String(port));
  assert.ok(orange.includes("--restore-last-session"), "the orange tier restores its tabs after a restart");

  // The default managed browser (the WIN tray's, on 19825 there) keeps the port it is given.
  process.env.BB_BROWSER_HOME = join(root, "default");
  const free = await freePort();
  assert.equal(await launchManagedBrowser(free, { mode: "headed", bypassGrace: true }), null);
  assert.deepEqual(automationFlags(argv()), [], argv().join(" "));
  assert.equal(debugPort(argv()), free);
  await assert.rejects(launchManagedBrowser(0, { mode: "headed", bypassGrace: true }), RangeError);

  // Gray tier, exempt: a throwaway profile nobody signs in to. Port 0 gives each
  // instance its own free port; headless keeps it off the user's screen.
  await assert.rejects(launchIsolatedBrowser());
  assert.deepEqual(automationFlags(argv()), ["--headless=new", "--remote-debugging-port=0"]);
  assert.ok(!existsSync(join(root, "default", "browser", "orange")));
});
