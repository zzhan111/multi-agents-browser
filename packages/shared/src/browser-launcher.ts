/**
 * Managed-browser launcher.
 *
 * Locates a Chromium-based browser and launches it with a remote-debugging
 * port so the daemon can attach via CDP. Shared by:
 *   - the CLI orchestrator (cli/cdp-discovery), which pre-launches Chrome
 *     before spawning the daemon; and
 *   - the daemon itself (daemon/index), so a daemon spawned by the tray app
 *     — which, unlike the CLI, does NOT pre-launch Chrome — can still bring
 *     up its own browser instead of dying when no CDP endpoint is reachable.
 *
 * The managed browser runs under a DEDICATED, persistent profile, separate
 * from the user's real profile, so it coexists with the user's normal browser
 * without ever closing or disturbing it. Agent logins accumulate in this
 * managed profile and persist across runs.
 */

import { execSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { clearCrashedExitType, seedNewProfileLocalState } from "./chrome-local-state.mjs";
import { DAEMON_DIR, isProcessAlive } from "./daemon-client.js";
import { shellArg } from "./errors.js";
import { ensureGraphicalSession } from "./graphical-session.js";
import {
  readPersistedBrowserMode,
  resolveInitialBrowserMode,
  type BrowserDisplayMode,
} from "./windows-stealth.js";

/** Default CDP debugging port (odd chain start). */
// MA_BROWSER_MANAGED_PORT gives a test its own port: a test daemon whose stand-in browser is
// gone then starts another stand-in there, instead of taking the user's browser on 19825.
export const DEFAULT_CDP_PORT = Number(process.env.MA_BROWSER_MANAGED_PORT) || 19825;

/**
 * Fixed debugging port of the orange tier's login browser. Port 0 (and a pipe,
 * --enable-automation or headless) makes Chromium set navigator.webdriver=true,
 * which sign-in pages such as Google refuse; a fixed non-zero port does not.
 * Odd, so a taken port falls back along 19903, 19905 ...; below Linux's
 * ephemeral range (32768+) and above the 19825-19865 range that discovery scans.
 */
// MA_BROWSER_ORANGE_PORT gives a test its own port, so it never probes the real orange browser.
export const ORANGE_CDP_PORT = Number(process.env.MA_BROWSER_ORANGE_PORT) || 19901;

/** Directory holding managed-browser bookkeeping. */
export const MANAGED_BROWSER_DIR = path.join(DAEMON_DIR, "browser");

/** File recording the port of the managed browser, if any. */
export const MANAGED_PORT_FILE = path.join(MANAGED_BROWSER_DIR, "cdp-port");

/** File recording the PID of the managed browser process, if any. */
export const MANAGED_PID_FILE = path.join(MANAGED_BROWSER_DIR, "browser-pid");

/**
 * Dedicated, persistent profile for the managed debug browser. A distinct
 * `--user-data-dir` gives the managed instance its own single-instance scope,
 * so it runs alongside the user's normal browser without our needing to close
 * theirs. Logins made here persist across runs.
 */
export const MANAGED_USER_DATA_DIR = path.join(MANAGED_BROWSER_DIR, "profile");

/**
 * Window classes (Linux) that name the browser tier, so the compositor can
 * draw each one's border: orange is ma's dedicated login browser (this managed
 * profile), gray a disposable isolated instance.
 */
export const ORANGE_WINDOW_CLASS = "ma-browser-orange";
export const GRAY_WINDOW_CLASS = "ma-browser-gray";

/**
 * Marker file that makes the managed browser the daemon's only default
 * browser (the orange tier): the daemon never adopts another debuggable
 * browser as its default, and launches the managed one on ORANGE_CDP_PORT. A file rather than an environment variable, so a daemon started by
 * systemd, the CLI or an MCP client behaves the same.
 */
export function orangeTierEnabled(): boolean {
  return existsSync(path.join(currentManagedBrowserDir(), "orange"));
}

export function currentManagedBrowserDir(): string {
  const home = process.env.BB_BROWSER_HOME || DAEMON_DIR;
  // Absolute, so owner files and comparisons agree whatever the cwd.
  return path.resolve(home, "browser");
}

export function readManagedPort(): number | null {
  try {
    const raw = readFileSync(path.join(currentManagedBrowserDir(), "cdp-port"), "utf8").trim();
    const port = parseInt(raw, 10);
    return Number.isInteger(port) && port > 0 ? port : null;
  } catch {
    return null;
  }
}

export function readManagedPid(): number | null {
  try {
    const raw = readFileSync(path.join(currentManagedBrowserDir(), "browser-pid"), "utf8").trim();
    const pid = parseInt(raw, 10);
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

/**
 * Hosts to probe for a CDP endpoint. Some browsers may bind the debug port on
 * IPv6 (`::1`) rather than IPv4 loopback, so we try both to ensure broad
 * compatibility.
 */
export const PROBE_HOSTS = ["127.0.0.1", "[::1]"];

/**
 * Probe a CDP endpoint on `port` across IPv4 and IPv6 in parallel. Returns
 * the host (e.g. `127.0.0.1` or `[::1]`) that answered `/json/version`, or
 * null. Parallel probing halves worst-case latency vs. serial.
 */
export async function probeCdp(port: number): Promise<string | null> {
  const results = await Promise.all(
    PROBE_HOSTS.map(async (host): Promise<string | null> => {
      try {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 1200);
        try {
          const response = await fetch(`http://${host}:${port}/json/version`, {
            signal: controller.signal,
          });
          return response.ok ? host : null;
        } finally {
          clearTimeout(timeout);
        }
      } catch {
        return null;
      }
    }),
  );
  return results.find((h) => h !== null) ?? null;
}

/** Locate a Chromium-based browser executable for the current platform. */
export function findBrowserExecutable(): string | null {
  // An explicit binary (tests, CI, unusual installs) wins over the search below.
  const explicit = process.env.MA_BROWSER_EXECUTABLE?.trim();
  if (explicit) return existsSync(explicit) ? explicit : null;
  if (process.platform === "darwin") {
    const candidates = [
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Google Chrome Dev.app/Contents/MacOS/Google Chrome Dev",
      "/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary",
      "/Applications/Google Chrome Beta.app/Contents/MacOS/Google Chrome Beta",
      "/Applications/Arc.app/Contents/MacOS/Arc",
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
      "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
    ];
    return candidates.find((candidate) => existsSync(candidate)) ?? null;
  }

  if (process.platform === "linux") {
    const candidates = ["google-chrome", "google-chrome-stable", "chromium-browser", "chromium"];
    for (const candidate of candidates) {
      try {
        const resolved = execSync(`which ${candidate}`, {
          encoding: "utf8",
          stdio: ["ignore", "pipe", "ignore"],
        }).trim();
        if (resolved) {
          return resolved;
        }
      } catch {
        // not found — try next
      }
    }
    return null;
  }

  if (process.platform === "win32") {
    const localAppData = process.env.LOCALAPPDATA ?? "";
    const candidates = [
      // Google Chrome
      "C:/Program Files/Google/Chrome/Application/chrome.exe",
      "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
      ...(localAppData
        ? [
            `${localAppData}/Google/Chrome Dev/Application/chrome.exe`,
            `${localAppData}/Google/Chrome SxS/Application/chrome.exe`,
            `${localAppData}/Google/Chrome Beta/Application/chrome.exe`,
          ]
        : []),
      "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
      "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
      "C:/Program Files/BraveSoftware/Brave-Browser/Application/brave.exe",
    ];
    return candidates.find((candidate) => existsSync(candidate)) ?? null;
  }

  return null;
}

/** Only the browser socket announced by a managed child identifies its launch.
 * Legacy PID/port files remain discovery hints. Neither grants ownership. */
export function isManagedDebugger(host: string, port: number, debuggerUrl: string | null): boolean {
  if (!debuggerUrl || !PROBE_HOSTS.includes(host)) return false;
  try {
    const url = new URL(debuggerUrl);
    if (url.origin !== `ws://${host}:${port}` || !/^\/devtools\/browser\/[\w-]+$/.test(url.pathname)) return false;
    return readFileSync(path.join(currentManagedBrowserDir(), "debugger-url"), "utf8").trim() === debuggerUrl;
  } catch { return false; }
}

/**
 * Return true if no process holds `port` on any interface. Binds `0.0.0.0`
 * to match Chrome's own all-interfaces bind — a port held by a wildcard or
 * IPv6-only listener is invisible to a `127.0.0.1`-only probe.
 */
function isPortFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const srv = createServer();
    srv.listen(port, "0.0.0.0", () => {
      srv.close(() => resolve(true));
    });
    srv.on("error", () => resolve(false));
  });
}

/** Scan odd-numbered ports starting from `start` and return the first free one. */
async function findFreeOddPort(start: number): Promise<number> {
  let port = start % 2 === 0 ? start + 1 : start;
  while (port <= 65533) {
    if (await isPortFree(port)) return port;
    port += 2;
  }
  return start;
}

// Track the most-recently launched managed browser so we can avoid killing it
// during its startup window (Chrome can take > 25 s to bind on slow machines).
let _managedLaunchMs = 0;
let _managedLaunchPort = 0;
/** How long to wait for a freshly-launched browser before giving up and killing it. */
const LAUNCH_GRACE_MS = 60_000;

/**
 * Why launchManagedBrowser() last returned null, for the daemon's log and its
 * retry loop. Null after a success.
 */
export type ManagedLaunchProblem =
  /** MA_BROWSER_NO_LAUNCH=1. */
  | { kind: "disabled" }
  | { kind: "no_executable" }
  /** A headed browser, and neither this process nor the user manager has WAYLAND_DISPLAY or DISPLAY. */
  | { kind: "no_display" }
  /** The process ended before it opened its debugging port. */
  | { kind: "exited"; exit: string; stderr: string[] }
  /** The process handed its command line to a browser already running on the profile. */
  | { kind: "handed_over"; stderr: string[] }
  /** Started, still running, no debugging port yet. */
  | { kind: "starting" };

let launchProblem: ManagedLaunchProblem | null = null;

/** When the daemon last asked its managed browser to close, so the exit log can say who ended it. */
let closeRequestedAt = 0;
const CLOSE_WINDOW_MS = 15_000;

/** Call right before the daemon sends Browser.close to the managed browser. */
export function noteManagedBrowserCloseRequested(): void {
  closeRequestedAt = Date.now();
}

export function managedLaunchProblem(): ManagedLaunchProblem | null {
  return launchProblem;
}

function launchFailed(problem: ManagedLaunchProblem): null {
  launchProblem = problem;
  return null;
}

/**
 * Command line of the managed browser (orange tier, or the WIN tray's on 19825).
 * Pure, with the platform as a parameter, so one test covers the Linux and the
 * Windows stealth arguments on any machine. Never port 0, a pipe,
 * --enable-automation or headless unless `nativeHeadless` asks for it: each makes
 * Chromium set navigator.webdriver=true.
 */
export function managedBrowserArgs(o: {
  platform: NodeJS.Platform;
  mode: BrowserDisplayMode;
  nativeHeadless: boolean;
  restoreSession: boolean;
  port: number;
  profileDir: string;
}): string[] {
  const { platform, mode, nativeHeadless, restoreSession, port, profileDir } = o;
  const useWinStealth = platform === "win32" && !nativeHeadless;
  const disabledFeatures = useWinStealth
    ? "Translate,MediaRouter,CalculateNativeWinOcclusion"
    : "Translate,MediaRouter";

  return [
    ...(nativeHeadless ? ["--headless=new"] : []),
    ...(useWinStealth && mode === "headless"
      ? ["--window-position=-32000,-32000", "--window-size=1280,850"]
      : []),
    ...(restoreSession ? ["--restore-last-session"] : []),
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${profileDir}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-sync",
    "--disable-background-networking",
    "--disable-component-update",
    `--disable-features=${disabledFeatures}`,
    ...(useWinStealth
      ? [
          "--disable-backgrounding-occluded-windows",
          "--disable-renderer-backgrounding",
          "--disable-background-timer-throttling",
        ]
      : []),
    "--disable-session-crashed-bubble",
    "--hide-crash-restore-bubble",
    "--use-mock-keychain",
    ...(platform === "linux" && !nativeHeadless ? [`--class=${ORANGE_WINDOW_CLASS}`] : []),
    ...(restoreSession ? [] : ["about:blank"]),
  ];
}

export interface LaunchManagedBrowserOptions {
  /** Target display mode (`headed` or `headless`). Defaults to `resolveInitialBrowserMode()`. */
  mode?: BrowserDisplayMode;
  /** Force Chromium `--headless=new` instead of Windows stealth window virtualization. */
  nativeHeadless?: boolean;
  /** Pass `--restore-last-session` instead of `about:blank`. */
  restoreSession?: boolean;
  /** Ignore the 60s launch grace window (for an intentional hot-swap restart). */
  bypassGrace?: boolean;
}

/**
 * Launch a managed Chromium browser on the given CDP port under a dedicated
 * profile and wait until it is reachable. Writes the resolved port to
 * MANAGED_PORT_FILE so other processes (and the daemon's own fallback) can find
 * it. Returns the reachable `{host, port}` (host may be IPv4 or IPv6), or null
 * if no browser executable is found or it never becomes reachable.
 *
 * Never closes the user's browser: the dedicated `--user-data-dir` gives the
 * managed instance its own single-instance scope, so it coexists with the
 * user's normal session.
 */
export async function launchManagedBrowser(
  port: number = DEFAULT_CDP_PORT,
  options: LaunchManagedBrowserOptions = {},
): Promise<{ host: string; port: number } | null> {
  // Opt-out for test suites and other sandboxes: never start a real browser.
  // Without this, a daemon under test that finds no CDP endpoint launches a
  // detached Chromium on the default port that outlives the test run.
  if (process.env.MA_BROWSER_NO_LAUNCH === "1") return launchFailed({ kind: "disabled" });
  const executable = findBrowserExecutable();
  if (!executable) return launchFailed({ kind: "no_executable" });

  // The orange tier always uses its fixed port, whatever the caller passed.
  const orange = orangeTierEnabled();
  if (orange) port = ORANGE_CDP_PORT;
  // Port 0 makes Chromium set navigator.webdriver=true; only the gray tier uses it.
  if (!Number.isInteger(port) || port <= 0 || port > 65535) throw new RangeError(`managed browser needs a fixed debugging port, got ${port}`);
  if (!options.bypassGrace) {
    // Already debuggable on this port? (Our managed instance from a prior run, or
    // a browser the user started with --remote-debugging-port.) Nothing to launch.
    // The orange tier never adopts another browser: one that is not its own only
    // makes the port taken.
    const existing = await probeCdp(port);
    const own = async (host: string) => isManagedDebugger(host, port, await fetch(`http://${host}:${port}/json/version`, { signal: AbortSignal.timeout(1200) })
      .then((r) => r.json() as Promise<{ webSocketDebuggerUrl?: string }>).then((v) => v.webSocketDebuggerUrl ?? null).catch(() => null));
    if (existing && (!orange || await own(existing))) {
      launchProblem = null;
      return { host: existing, port };
    }

    // If we launched a managed browser recently, give it more time instead of
    // killing it and starting over — prevents an infinite kill-restart cycle on
    // slow machines where Chrome takes longer than the 25s poll window to bind.
    const age = Date.now() - _managedLaunchMs;
    if (age < LAUNCH_GRACE_MS && _managedLaunchMs > 0) {
      // The launcher may have chosen a different port than `port` — probe it too.
      if (_managedLaunchPort > 0 && _managedLaunchPort !== port) {
        const h = await probeCdp(_managedLaunchPort);
        if (h) {
          launchProblem = null;
          return { host: h, port: _managedLaunchPort };
        }
      }
      console.error(
        `[browser-launcher] managed browser launched ${Math.round(age / 1000)}s ago; still starting up (${Math.round((LAUNCH_GRACE_MS - age) / 1000)}s grace remaining)`,
      );
      return launchFailed(launchProblem?.kind === "handed_over" ? launchProblem : { kind: "starting" });
    }
  }

  const initial = resolveInitialBrowserMode();
  const mode = options.mode ?? initial.mode;
  const nativeHeadless =
    options.nativeHeadless ??
    (mode === "headless" && (process.platform !== "win32" || process.env.MA_BROWSER_NATIVE_HEADLESS === "1"));
  // Checked before anything is started: Chromium without a display only exits,
  // and at login the compositor may still be on its way up.
  if (!nativeHeadless && !(await ensureGraphicalSession())) return launchFailed({ kind: "no_display" });

  // The port passed in was free when the Rust tray checked it, but may have been
  // taken by the time we reach here (TOCTOU, or Windows port-exclusion zones that
  // only reject a bind from Chrome's all-interfaces listener). Verify at the Node
  // level and fall back to the next free odd port to avoid Chrome entering a
  // restart loop unable to bind --remote-debugging-port.
  const launchPort = (await isPortFree(port)) ? port : await findFreeOddPort(port + 2);
  if (launchPort !== port) {
    const holder = await probeCdp(port);
    console.error(`[browser-launcher] port ${port} is occupied (${holder ? "by a debuggable browser that is not this managed browser" : "by another process"}); using ${launchPort} instead`);
  }

  const browserDir = currentManagedBrowserDir();
  const profileDir = path.join(browserDir, "profile");
  await mkdir(profileDir, { recursive: true, mode: 0o700 });
  // The profile holds the agents' logins: keep it private even if an older
  // version created it world-readable.
  try { chmodSync(profileDir, 0o700); } catch {}
  // A first launch on Windows would otherwise try a blank-password logon (see chrome-local-state.mjs).
  seedNewProfileLocalState(profileDir);
  // Otherwise one unclean end stops session saving for good (see clearCrashedExitType).
  if (clearCrashedExitType(profileDir)) console.error("[browser-launcher] the profile's last session ended uncleanly; marked it ended so Chromium saves this session");

  const useWinStealth = process.platform === "win32" && !nativeHeadless;
  const restoreSession =
    options.restoreSession ??
    (process.env.MA_BROWSER_RESTORE_SESSION === "1" ||
      // The orange tier is the user's login browser: its tabs come back after a restart.
      (process.env.MA_BROWSER_RESTORE_SESSION !== "0" && (orange || readPersistedBrowserMode() !== null)));

  const args = managedBrowserArgs({ platform: process.platform, mode, nativeHeadless, restoreSession, port: launchPort, profileDir });

  // Chromium on Linux puts "Crash Reports" under its default config directory
  // (~/.config/chromium, shared with the user's own browser), not the profile.
  const env = process.platform === "linux" ? { ...process.env, CHROME_CONFIG_HOME: path.join(browserDir, "chrome-config") } : process.env;
  let spawned: SpawnedBrowser;
  try {
    spawned = spawnAnnouncingBrowser(executable, args, { windowsHide: !useWinStealth, env });
  } catch (err) {
    return launchFailed({ kind: "exited", exit: err instanceof Error ? err.message : String(err), stderr: [] });
  }
  spawned.child.unref();
  const pid = spawned.child.pid;
  console.error(`[browser-launcher] started managed browser pid ${pid}: ${[executable, ...args].map(shellArg).join(" ")}`);

  // Record launch time/port before polling so the grace check works on re-entry.
  _managedLaunchMs = Date.now();
  _managedLaunchPort = launchPort;

  await mkdir(browserDir, { recursive: true });
  await writeFile(path.join(browserDir, "cdp-port"), String(launchPort), "utf8");
  if (spawned.child.pid !== undefined) {
    await writeFile(path.join(browserDir, "browser-pid"), String(spawned.child.pid), "utf8");
  }

  // Authenticate the listening endpoint against the child's announcement before
  // publishing its identity. Windows applies stealth on verified daemon connect.
  const publish = async (v: { host: string; port: number; debuggerUrl: string }) => {
    const file = path.join(browserDir, "debugger-url");
    const tmp = `${file}.${randomUUID()}.tmp`;
    await writeFile(tmp, v.debuggerUrl, { mode: 0o600 });
    await rename(tmp, file);
  };
  const verified = await spawned.verified(launchPort, 25_000);
  if (!verified) {
    // A slow cold start: keep watching for the rest of the grace window and
    // publish the browser once it answers, so the next bring-up attempt finds
    // it instead of starting a second Chromium on the same profile.
    if (!spawned.exited()) {
      void spawned.verified(launchPort, LAUNCH_GRACE_MS - 25_000).then((v) => (v ? publish(v) : undefined)).catch(() => {});
      return launchFailed({ kind: "starting" });
    }
    const { status, stderr } = await spawned.ending();
    // Exit code 0 without a port: a Chromium already running on this profile
    // took the command line and opened a tab. Starting again would open one
    // more each time, so that case keeps the grace period.
    if (status === "exit code 0") return launchFailed({ kind: "handed_over", stderr });
    // Anything else failed for good: let the next attempt start a new process.
    _managedLaunchMs = 0;
    return launchFailed({ kind: "exited", exit: status, stderr });
  }
  launchProblem = null;
  await publish(verified);
  const launchedAt = _managedLaunchMs;
  void spawned.ending().then(({ status, stderr }) => {
    // A browser that ran and ended is not "starting up": the next bring-up launches at once.
    if (_managedLaunchMs === launchedAt) _managedLaunchMs = 0;
    const byDaemon = closeRequestedAt > 0 && Date.now() - closeRequestedAt < CLOSE_WINDOW_MS;
    console.error(
      `[browser-launcher] managed browser pid ${pid} ended (${status}); ${byDaemon ? "closed by the daemon (Browser.close)" : "not closed by the daemon"}` +
        (byDaemon || !stderr.length ? "" : `; last stderr lines:\n  ${stderr.join("\n  ")}`),
    );
  });
  return { host: verified.host, port: verified.port };
}

interface SpawnedBrowser {
  child: ChildProcess;
  /** True once the process has exited (or failed to start). */
  exited(): boolean;
  /** Once the process has ended: how ("exit code 1", "signal SIGSEGV", a start error) and its last stderr lines. */
  ending(): Promise<{ status: string; stderr: string[] }>;
  /**
   * Wait until the child announces its DevTools socket on `port` (0: any port)
   * and that socket answers /json/version. Null on timeout or exit.
   */
  verified(port: number, timeoutMs: number): Promise<{ host: string; port: number; debuggerUrl: string } | null>;
}

/** How much of a failed browser's stderr is kept for the log. */
const STDERR_TAIL_LINES = 10;
const STDERR_LINE_MAX = 400;

/**
 * Start a browser detached and watch its stderr for "DevTools listening on".
 * Only the new child's own stderr can establish provenance: a listener racing
 * our bind, or a profile handoff to an existing Chromium, cannot.
 */
function spawnAnnouncingBrowser(executable: string, args: string[], options: { windowsHide: boolean; env?: NodeJS.ProcessEnv }): SpawnedBrowser {
  let announcedUrl = "";
  let childExited = false;
  // A .mjs MA_BROWSER_EXECUTABLE is a stand-in browser (scripts/lib/fake-browser.mjs): run it with
  // this node, which also works on Windows, and without a window. MA_BROWSER_STANDIN_NODE is a node
  // named like a browser (chrome, chromium), so the stand-in shows under that process name.
  const script = /\.m?js$/i.test(executable);
  const child = spawn(script ? process.env.MA_BROWSER_STANDIN_NODE || process.execPath : executable, script ? [executable, ...args] : args, {
    detached: true,
    stdio: ["ignore", "ignore", "pipe"],
    windowsHide: options.windowsHide || script,
    env: options.env,
  });
  let partial = "";
  let status = "";
  const tail: string[] = [];
  child.stderr!.setEncoding("utf8");
  child.stderr!.on("data", (chunk: string) => {
    const lines = (partial + chunk).split("\n");
    partial = (lines.pop() ?? "").slice(-2048);
    for (const line of lines) {
      const match = !announcedUrl && /^DevTools listening on (ws:\/\/\S+)\s*$/.exec(line);
      if (match) announcedUrl = match[1];
      if (line.trim()) tail.push(line.trim().slice(0, STDERR_LINE_MAX));
    }
    tail.splice(0, tail.length - STDERR_TAIL_LINES);
  });
  (child.stderr as typeof child.stderr & { unref?(): void }).unref?.();
  child.once("error", (err) => { status ||= err.message; childExited = true; });
  child.once("exit", (code, signal) => { status ||= signal ? `signal ${signal}` : `exit code ${code}`; childExited = true; });
  const ended = new Promise<void>((resolve) => { child.once("exit", () => resolve()); child.once("error", () => resolve()); });
  // "exit" can fire while the last stderr lines are still in the pipe.
  const drained = new Promise<void>((resolve) => { child.once("close", () => resolve()); child.once("error", () => resolve()); });

  return {
    child,
    exited: () => childExited,
    async ending() {
      await ended;
      // A helper process that outlives the browser can hold the pipe open: wait briefly.
      await Promise.race([drained, new Promise((resolve) => setTimeout(resolve, 500))]);
      return { status, stderr: [...tail, ...(partial.trim() ? [partial.trim().slice(0, STDERR_LINE_MAX)] : [])].slice(-STDERR_TAIL_LINES) };
    },
    async verified(port, timeoutMs) {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline && !childExited) {
        if (announcedUrl) {
          const url = new URL(announcedUrl);
          const announcedPort = Number(url.port);
          if (PROBE_HOSTS.includes(url.hostname) && (port === 0 ? announcedPort > 0 : announcedPort === port) &&
              /^\/devtools\/browser\/[\w-]+$/.test(url.pathname)) {
            const version = await fetch(`http://${url.host}/json/version`, {
              redirect: "error", signal: AbortSignal.timeout(1200),
            }).then(r => r.ok ? (r.json() as Promise<{ webSocketDebuggerUrl?: unknown }>) : null).catch(() => null);
            if (version?.webSocketDebuggerUrl === announcedUrl && !childExited) {
              return { host: url.hostname, port: announcedPort, debuggerUrl: announcedUrl };
            }
          }
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      return null;
    },
  };
}

// ---------------------------------------------------------------------------
// Isolated instances (gray tier)
// ---------------------------------------------------------------------------

/** Temp directories of isolated instances are named `<tmpdir>/ma-browser-gray-XXXXXX`. */
export const ISOLATED_DIR_PREFIX = "ma-browser-gray-";
const ISOLATED_OWNER_FILE = "owner.json";

export interface IsolatedBrowser {
  host: string;
  port: number;
  pid: number;
  /** Temp directory holding the profile; removed when the instance stops. */
  dir: string;
  headed: boolean;
  child: ChildProcess;
}

/**
 * Start a disposable browser: a fresh temp profile (no cookies, no logins) on a
 * random loopback debugging port, headless unless `headed`. The caller owns it
 * and must call stopIsolatedBrowser().
 */
export async function launchIsolatedBrowser(options: { headed?: boolean } = {}): Promise<IsolatedBrowser> {
  const executable = findBrowserExecutable();
  if (!executable) throw new Error("no Chrome/Chromium/Edge/Brave executable found");
  const headed = options.headed === true;
  if (headed && !(await ensureGraphicalSession())) throw new Error("no graphical session: neither WAYLAND_DISPLAY nor DISPLAY is set");
  const dir = await mkdtemp(path.join(os.tmpdir(), ISOLATED_DIR_PREFIX));
  // Claim the directory before anything else, so a concurrent sweep never takes it for an orphan.
  const owner = { daemonPid: process.pid, home: currentManagedBrowserDir() };
  await writeFile(path.join(dir, ISOLATED_OWNER_FILE), JSON.stringify(owner), { mode: 0o600 });
  const args = [
    ...(headed ? [] : ["--headless=new"]),
    "--remote-debugging-port=0",
    `--user-data-dir=${path.join(dir, "profile")}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-sync",
    "--disable-background-networking",
    "--disable-component-update",
    "--disable-features=Translate,MediaRouter",
    "--use-mock-keychain",
    "--password-store=basic",
    ...(headed && process.platform === "linux" ? [`--class=${GRAY_WINDOW_CLASS}`] : []),
    "about:blank",
  ];
  let spawned: SpawnedBrowser | null = null;
  try {
    // Before the first start, so Chromium never tries a blank-password logon (see chrome-local-state.mjs).
    seedNewProfileLocalState(path.join(dir, "profile"));
    spawned = spawnAnnouncingBrowser(executable, args, { windowsHide: !headed });
    const pid = spawned.child.pid;
    if (pid === undefined) throw new Error(`Could not start ${executable}`);
    await writeFile(path.join(dir, ISOLATED_OWNER_FILE), JSON.stringify({ ...owner, pid }), { mode: 0o600 });
    const verified = await spawned.verified(0, 25_000);
    if (!verified) {
      if (!spawned.exited()) throw new Error(`${executable} did not open a debugging port within 25s`);
      const { status, stderr } = await spawned.ending();
      throw new Error(`${executable} ended (${status}) before it opened a debugging port${stderr.length ? `; stderr: ${stderr.slice(-3).join(" | ")}` : ""}`);
    }
    return { host: verified.host, port: verified.port, pid, dir, headed, child: spawned.child };
  } catch (err) {
    if (spawned) await stopIsolatedBrowser({ pid: spawned.child.pid ?? 0, dir, child: spawned.child });
    else await rm(dir, { recursive: true, force: true });
    throw err;
  }
}

function killTree(pid: number, signal: NodeJS.Signals): void {
  if (pid <= 0) return;
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
    return;
  }
  // Detached children lead their own process group: take renderers and GPU along.
  try { process.kill(-pid, signal); } catch { try { process.kill(pid, signal); } catch {} }
}

/** Stop an isolated instance and delete its temp directory. */
export async function stopIsolatedBrowser(b: Pick<IsolatedBrowser, "pid" | "dir" | "child">): Promise<void> {
  const exited = b.child.exitCode !== null || b.child.signalCode !== null
    ? Promise.resolve()
    : new Promise<void>((resolve) => b.child.once("exit", () => resolve()));
  killTree(b.pid, "SIGTERM");
  const timedOut = await Promise.race([exited.then(() => false), new Promise<boolean>((r) => setTimeout(() => r(true), 5000))]);
  if (timedOut) {
    killTree(b.pid, "SIGKILL");
    await Promise.race([exited, new Promise((r) => setTimeout(r, 2000))]);
  }
  // Helpers in the group may still be flushing files for a moment.
  if (process.platform !== "win32") killTree(b.pid, "SIGKILL");
  await rm(b.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}

/** Whether `pid` is a browser started on `dir` (guards against PID reuse; Linux only). */
function runsOnDir(pid: number, dir: string): boolean {
  try {
    return readFileSync(`/proc/${pid}/cmdline`, "utf8").includes(`--user-data-dir=${path.join(dir, "profile")}`);
  } catch {
    return false;
  }
}

/**
 * Remove isolated instances left behind by a daemon of this BB_BROWSER_HOME
 * that died without stopping them: kill the browser if it still runs on its
 * temp profile, then delete the directory. A directory is only touched when
 * its owner file names this home and a daemon that is no longer alive; other
 * homes (parallel test runs, reviewers) and unclaimed directories are left
 * alone. Returns the directories removed.
 */
export function sweepIsolatedBrowsers(): string[] {
  const removed: string[] = [];
  let entries: string[] = [];
  try { entries = readdirSync(os.tmpdir()).filter((e) => e.startsWith(ISOLATED_DIR_PREFIX)); } catch { return removed; }
  for (const entry of entries) {
    const dir = path.join(os.tmpdir(), entry);
    let owner: { pid?: number; daemonPid?: number; home?: string } = {};
    try { owner = JSON.parse(readFileSync(path.join(dir, ISOLATED_OWNER_FILE), "utf8")); } catch { continue; }
    if (owner.home !== currentManagedBrowserDir() || !owner.daemonPid) continue;
    if (owner.daemonPid === process.pid || isProcessAlive(owner.daemonPid)) continue;
    if (owner.pid && isProcessAlive(owner.pid)) {
      if (!runsOnDir(owner.pid, dir)) continue; // cannot prove it is ours: leave it
      killTree(owner.pid, "SIGKILL");
    }
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
      removed.push(dir);
    } catch {}
  }
  return removed;
}
