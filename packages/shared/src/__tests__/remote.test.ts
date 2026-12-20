import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { sshArgs, type RemoteConfig } from "../remote.js";

const remote = (stateDir: string): RemoteConfig => ({
  name: "win", ssh: "work-pc", port: 19824, tokenFile: join(stateDir, "win.token"),
  remoteDaemonJson: ".bb-browser/daemon.json", sshOptions: ["-p", "2222"], controlPersist: 300, stateDir,
});

/** Run fn with process.platform reported as `platform`. */
function asPlatform<T>(platform: NodeJS.Platform, fn: () => T): T {
  const original = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { value: platform });
  try { return fn(); } finally { Object.defineProperty(process, "platform", original); }
}

test("sshArgs shares one connection on Linux and macOS, and opens its own on Windows (no ControlMaster there)", () => {
  const dir = mkdtempSync(join(tmpdir(), "ma-remote-test-"));
  try {
    const forward = ["-W", "127.0.0.1:19824"];
    for (const platform of ["linux", "darwin"] as const) {
      const args = asPlatform(platform, () => sshArgs(remote(dir), forward));
      assert.ok(args.includes("ControlMaster=auto"), `${platform}: ${args.join(" ")}`);
      assert.ok(args.includes("ControlPersist=300"), `${platform}: ${args.join(" ")}`);
      assert.ok(args.some((a) => a.startsWith("ControlPath=")), `${platform}: ${args.join(" ")}`);
    }
    const win = asPlatform("win32", () => sshArgs(remote(dir), forward));
    assert.deepEqual(win.filter((a) => /^Control/.test(a)), [], `win32 passes no multiplexing option: ${win.join(" ")}`);
    // Everything else stays: batch mode, keepalives, no forwardings, the forward itself, the host last.
    for (const a of ["BatchMode=yes", "ServerAliveInterval=3", "ClearAllForwardings=yes", "-W", "127.0.0.1:19824"]) assert.ok(win.includes(a), `win32 keeps ${a}`);
    assert.deepEqual(win.slice(0, 2), ["-p", "2222"], "the remote's own ssh options come first");
    assert.equal(win.at(-1), "work-pc");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
