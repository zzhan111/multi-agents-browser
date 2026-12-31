#!/usr/bin/env node
// ma-guard: test-only — test or measurement tooling: it ends only the throwaway browsers, daemons and helpers it started itself (restart-guard.mjs)
// Experiment E1 (docs/audits/batch6-audit.md): which change gets the orange
// browser up when the daemon starts before the desktop: the unit's ordering (U),
// the daemon's display import (C), both (B), or neither (N, control).
// Test daemons only, each with its own BB_BROWSER_HOME and a fake systemctl; the
// browser wraps Chromium with --headless=new, so nothing opens on a screen.
// Usage: CHROMIUM=<chrome> node docs/audits/e1-boot-order.mjs [dist] > raw.tsv
import { spawn } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { freePort, sleep } from "../../scripts/lib/e2e-sessions-harness.mjs";

const dist = resolve(process.argv[2] ?? "dist");
const CHROMIUM = process.env.CHROMIUM ?? "/usr/lib/chromium/chromium";
const LIMIT_MS = 60_000;
const DISPLAY_ENV = { WAYLAND_DISPLAY: "wayland-e1", DISPLAY: ":e1" };
const VARIANTS = { N: { unit: false, code: false }, U: { unit: true, code: false }, C: { unit: false, code: true }, B: { unit: true, code: true } };
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

async function run(variant, path, desktopDelayMs) {
  const { unit, code } = VARIANTS[variant];
  const home = mkdtempSync(join(tmpdir(), "ma-e1-"));
  mkdirSync(join(home, "browser"), { recursive: true });
  writeFileSync(join(home, "browser", "orange"), "");
  const script = (file, text) => { writeFileSync(join(home, file), `#!/bin/sh\n${text}\n`); chmodSync(join(home, file), 0o755); return join(home, file); };
  const managerEnv = join(home, "manager-env");
  const desktopUp = join(home, "desktop-up");
  writeFileSync(managerEnv, "LANG=C.UTF-8\n");
  const bringDesktopUp = () => {
    writeFileSync(desktopUp, "");
    // Without the import the fake user manager never hands the variables out.
    if (code) writeFileSync(managerEnv, `LANG=C.UTF-8\nWAYLAND_DISPLAY=${DISPLAY_ENV.WAYLAND_DISPLAY}\nDISPLAY=${DISPLAY_ENV.DISPLAY}\n`);
  };
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) =>
    !["WAYLAND_DISPLAY", "DISPLAY", "HYPRLAND_INSTANCE_SIGNATURE", "MA_BROWSER_NO_LAUNCH", "MA_BROWSER_HEADLESS", "MA_BROWSER_DEFAULT_MODE", "BB_BROWSER_CDP_URL", "BB_BROWSER_CDP_URLS", "BB_SESSION_ID"].includes(k)));
  Object.assign(env, {
    BB_BROWSER_HOME: home,
    // What Chromium does without a display, unless the desktop is up and the browser got one.
    MA_BROWSER_EXECUTABLE: script("browser.sh", `if [ ! -e ${desktopUp} ] || [ -z "$DISPLAY$WAYLAND_DISPLAY" ]; then echo "[ERROR:ozone_platform_x11.cc(256)] Missing X server or \\$DISPLAY" >&2; exit 1; fi\nexec ${CHROMIUM} --headless=new "$@"`),
    MA_BROWSER_SYSTEMCTL: script("systemctl", `cat ${managerEnv}`),
  });
  const port = await freePort();
  const t0 = Date.now();
  let proc;
  const startDaemon = (withDisplay) => {
    proc = spawn(process.execPath, [join(dist, "daemon.js"), "--port", String(port)], { env: withDisplay ? { ...env, ...DISPLAY_ENV } : env, stdio: "ignore" });
  };
  // S2: the desktop is already up; a display-less shell starts the daemon, so the unit plays no part.
  if (path === "S2") { bringDesktopUp(); startDaemon(false); }
  else {
    // S1: with the unit, systemd starts the daemon only once the session is up, with its variables.
    if (!unit) startDaemon(false);
    setTimeout(() => { bringDesktopUp(); if (unit) startDaemon(true); }, desktopDelayMs);
  }
  let readyMs = null;
  try {
    while (Date.now() - t0 < LIMIT_MS) {
      await sleep(250);
      if (!proc) continue;
      try {
        const { token } = JSON.parse(readFileSync(join(home, "daemon.json"), "utf8"));
        const s = await (await fetch(`http://127.0.0.1:${port}/status`, { headers: { authorization: `Bearer ${token}` } })).json();
        if (s.cdpConnected) { readyMs = Date.now() - t0; break; }
      } catch { /* not up yet */ }
    }
    let log = "";
    try { log = readFileSync(join(home, "logs", "daemon.log"), "utf8"); } catch { /* none */ }
    return { readyMs, noDisplayLogged: /图形会话还没起来/.test(log), missingX: /Missing X server/.test(log) };
  } finally {
    const pidFile = join(home, "browser", "browser-pid");
    let pid = 0;
    try { pid = Number(readFileSync(pidFile, "utf8")); } catch { /* none */ }
    if (proc) { proc.kill(); await new Promise((r) => (proc.exitCode !== null || proc.signalCode !== null ? r() : proc.once("exit", r))); }
    if (pid && alive(pid)) {
      try { process.kill(-pid, "SIGTERM"); } catch { try { process.kill(pid, "SIGTERM"); } catch { /* gone */ } }
      for (let i = 0; i < 50 && alive(pid); i++) await sleep(100);
      try { process.kill(-pid, "SIGKILL"); } catch { /* gone */ }
    }
    await sleep(200);
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
}

console.log(["variant", "path", "run", "desktop_after_ms", "success", "ready_ms", "logged_no_display", "browser_missing_x"].join("\t"));
const only = process.env.E1_VARIANTS?.split(",") ?? Object.keys(VARIANTS);
for (const variant of only) {
  for (const path of ["S1", "S2"]) {
    for (let i = 0; i < 5; i++) {
      const delay = path === "S1" ? (i + 2) * 1000 : 0;
      const r = await run(variant, path, delay);
      console.log([variant, path, i + 1, delay, r.readyMs !== null, r.readyMs ?? "", r.noDisplayLogged, r.missingX].join("\t"));
    }
  }
}
