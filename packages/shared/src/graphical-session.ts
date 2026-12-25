/**
 * The display a headed browser needs on Linux. A daemon started by systemd at
 * login can be running before the compositor has set WAYLAND_DISPLAY/DISPLAY,
 * and a process never sees variables imported into the user manager later. So
 * every launch looks again: the daemon's own environment first, then the user
 * manager's (`systemctl --user show-environment`).
 */

import { execFile } from "node:child_process";

/** Session variables worth copying from the user manager; only the first two are required. */
const DISPLAY_VARS = ["WAYLAND_DISPLAY", "DISPLAY"];
const SESSION_VARS = [...DISPLAY_VARS, "XAUTHORITY", "XDG_CURRENT_DESKTOP", "XDG_SESSION_TYPE", "HYPRLAND_INSTANCE_SIGNATURE", "SWAYSOCK"];

/** Variables this process took from the user manager; re-read each time, since a new session has new values. */
const imported = new Set<string>();

/** One `NAME=value` line; systemd writes values with special characters as $'...' with C escapes. */
function parseEnvLine(line: string): [string, string] | null {
  const m = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line);
  if (!m) return null;
  const quoted = /^\$'(.*)'$/.exec(m[2]);
  if (!quoted) return [m[1], m[2]];
  const escapes: Record<string, string> = { n: "\n", t: "\t", r: "\r" };
  return [m[1], quoted[1].replace(/\\(x[0-9a-fA-F]{2}|.)/g, (_all, c: string) =>
    /^x[0-9a-fA-F]{2}$/.test(c) ? String.fromCharCode(parseInt(c.slice(1), 16)) : escapes[c] ?? c)];
}

export function parseSystemdEnvironment(text: string): Record<string, string> {
  const vars: Record<string, string> = {};
  for (const line of text.split("\n")) {
    const pair = parseEnvLine(line);
    if (pair) vars[pair[0]] = pair[1];
  }
  return vars;
}

function userManagerEnvironment(): Promise<Record<string, string>> {
  // MA_BROWSER_SYSTEMCTL: same override as scripts/install-linux.sh, for tests.
  const [systemctl, ...prefix] = (process.env.MA_BROWSER_SYSTEMCTL || "systemctl").trim().split(/\s+/);
  return new Promise((resolve) => {
    execFile(systemctl, [...prefix, "--user", "show-environment"], { timeout: 3000 }, (_err, stdout) => resolve(parseSystemdEnvironment(String(stdout ?? ""))));
  });
}

/**
 * Whether a headed browser has a display to open on, filling the process
 * environment from the user manager when it has none of its own. Always true
 * off Linux. A display set for this process is left alone (a test or a
 * second X server wants exactly that one).
 */
export async function ensureGraphicalSession(platform: NodeJS.Platform = process.platform): Promise<boolean> {
  if (platform !== "linux") return true;
  for (const name of imported) delete process.env[name];
  imported.clear();
  if (DISPLAY_VARS.some((name) => process.env[name])) return true;
  const vars = await userManagerEnvironment();
  if (!DISPLAY_VARS.some((name) => vars[name])) return false;
  for (const name of SESSION_VARS) {
    if (!vars[name] || process.env[name]) continue;
    process.env[name] = vars[name];
    imported.add(name);
  }
  return true;
}
