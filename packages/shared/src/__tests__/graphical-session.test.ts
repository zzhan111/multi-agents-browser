// Batch 4 item 17: a daemon that systemd started before the desktop was up
// takes the display from the user manager once it is there.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureGraphicalSession, parseSystemdEnvironment } from "../graphical-session.js";

test("parseSystemdEnvironment reads plain and quoted values", () => {
  assert.deepEqual(parseSystemdEnvironment([
    "WAYLAND_DISPLAY=wayland-1",
    "DISPLAY=:0",
    "EMPTY=",
    "WITH_EQUALS=a=b",
    String.raw`QUOTED=$'it\'s\ta\\b\x21'`,
    "not a variable",
    "1BAD=x",
    "",
  ].join("\n")), { WAYLAND_DISPLAY: "wayland-1", DISPLAY: ":0", EMPTY: "", WITH_EQUALS: "a=b", QUOTED: "it's\ta\\b!" });
});

test("only Linux needs a display variable", async () => {
  assert.equal(await ensureGraphicalSession("win32"), true);
  assert.equal(await ensureGraphicalSession("darwin"), true);
});

test("without a display the user manager is asked again on every launch, and its values never outlive it", { skip: process.platform === "win32" }, async (t) => {
  const NAMES = ["WAYLAND_DISPLAY", "DISPLAY", "XAUTHORITY", "XDG_CURRENT_DESKTOP", "XDG_SESSION_TYPE", "HYPRLAND_INSTANCE_SIGNATURE", "SWAYSOCK", "MA_BROWSER_SYSTEMCTL"];
  const saved = Object.fromEntries(NAMES.map((n) => [n, process.env[n]]));
  const dir = mkdtempSync(join(tmpdir(), "ma-graphical-session-"));
  t.after(() => {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    rmSync(dir, { recursive: true, force: true });
  });
  for (const name of NAMES) delete process.env[name];

  // Stands in for `systemctl --user show-environment`: prints the file, and only for that call.
  const vars = join(dir, "vars");
  const script = join(dir, "systemctl.mjs");
  writeFileSync(script, `import { readFileSync } from "node:fs";
    if (process.argv.slice(2).join(" ") !== "--user show-environment") process.exit(1);
    process.stdout.write(readFileSync(${JSON.stringify(vars)}, "utf8"));`);
  process.env.MA_BROWSER_SYSTEMCTL = `${process.execPath} ${script}`;

  writeFileSync(vars, "PATH=/usr/bin\nXDG_CURRENT_DESKTOP=Hyprland\n");
  assert.equal(await ensureGraphicalSession("linux"), false, "the desktop is not up yet");
  assert.equal(process.env.XDG_CURRENT_DESKTOP, undefined, "nothing is taken over without a display");

  writeFileSync(vars, "PATH=/nowhere\nWAYLAND_DISPLAY=wayland-1\nHYPRLAND_INSTANCE_SIGNATURE=one\n");
  const path = process.env.PATH;
  assert.equal(await ensureGraphicalSession("linux"), true);
  assert.equal(process.env.WAYLAND_DISPLAY, "wayland-1");
  assert.equal(process.env.HYPRLAND_INSTANCE_SIGNATURE, "one");
  assert.equal(process.env.PATH, path, "only session variables are taken over");

  // The user logged out and in again: the old session's values are gone.
  writeFileSync(vars, "WAYLAND_DISPLAY=wayland-2\n");
  assert.equal(await ensureGraphicalSession("linux"), true);
  assert.equal(process.env.WAYLAND_DISPLAY, "wayland-2");
  assert.equal(process.env.HYPRLAND_INSTANCE_SIGNATURE, undefined);
  writeFileSync(vars, "");
  assert.equal(await ensureGraphicalSession("linux"), false);
  assert.equal(process.env.WAYLAND_DISPLAY, undefined);

  // A display of the daemon's own wins, and the user manager is not even asked.
  process.env.DISPLAY = ":77";
  process.env.MA_BROWSER_SYSTEMCTL = join(dir, "missing");
  assert.equal(await ensureGraphicalSession("linux"), true);
  assert.equal(process.env.DISPLAY, ":77");
  delete process.env.DISPLAY;
  assert.equal(await ensureGraphicalSession("linux"), false, "no systemctl means no display");
});
