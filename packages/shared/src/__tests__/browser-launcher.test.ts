import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

import { findBrowserExecutable, launchManagedBrowser, managedLaunchProblem } from "../browser-launcher.js";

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
  const previous = process.env.MA_BROWSER_NO_LAUNCH;
  t.after(() => {
    if (previous === undefined) delete process.env.MA_BROWSER_NO_LAUNCH;
    else process.env.MA_BROWSER_NO_LAUNCH = previous;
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

  fake("i=1; while [ $i -le 30 ]; do echo \"line $i\" >&2; i=$((i+1)); done; printf 'Missing X server or $DISPLAY' >&2; exit 21");
  for (const attempt of [1, 2]) {
    assert.equal(await launchManagedBrowser(0, { mode: "headless" }), null);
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
  assert.equal(await launchManagedBrowser(0, { mode: "headless" }), null);
  assert.deepEqual(managedLaunchProblem(), { kind: "exited", exit: "signal SIGSEGV", stderr: [] });

  // Exit code 0: a browser already running on the profile took over. Not started again at once.
  fake("echo 'Opening in existing browser session.' >&2; exit 0");
  const before = started();
  for (let i = 0; i < 2; i++) {
    assert.equal(await launchManagedBrowser(0, { mode: "headless" }), null);
    assert.deepEqual(managedLaunchProblem(), { kind: "handed_over", stderr: ["Opening in existing browser session."] });
  }
  assert.equal(started(), before + 1, "every further start would open one more tab over there");

  if (process.platform === "linux") {
    assert.equal(await launchManagedBrowser(0, { mode: "headed", bypassGrace: true }), null);
    assert.deepEqual(managedLaunchProblem(), { kind: "no_display" });
    assert.equal(started(), before + 1, "nothing is started without a display");
  }

  process.env.MA_BROWSER_EXECUTABLE = join(root, "missing");
  assert.equal(await launchManagedBrowser(0, { mode: "headless" }), null);
  assert.deepEqual(managedLaunchProblem(), { kind: "no_executable" });
});
