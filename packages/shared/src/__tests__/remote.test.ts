import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { errorInfoProblems } from "../errors.js";
import { listRemotes, loadRemote, saveRemote, sshArgs, type RemoteConfig } from "../remote.js";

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

test("saveRemote refuses unsafe names and values, writes nothing, and words the error by the rule", () => {
  const dir = mkdtempSync(join(tmpdir(), "ma-remote-test-"));
  const saved = process.env.BB_BROWSER_HOME;
  process.env.BB_BROWSER_HOME = dir;
  try {
    const bad: Array<[string, { ssh: string; port?: number | string; remoteDaemonJson?: string }]> = [
      ["../evil", { ssh: "h" }], ["a/b", { ssh: "h" }], ["a b", { ssh: "h" }], ["__proto__", { ssh: "h" }], ["中文", { ssh: "h" }],
      ["_x", { ssh: "h" }], ["x".repeat(33), { ssh: "h" }],
      ["win", { ssh: "" }], ["win", { ssh: "a b" }], ["win", { ssh: "h\nx" }], ["win", { ssh: "-oProxyCommand=x" }], ["win", { ssh: "主机" }],
      ["win", { ssh: "h", port: 0 }], ["win", { ssh: "h", port: 65536 }], ["win", { ssh: "h", port: "70000" }], ["win", { ssh: "h", port: "abc" }], ["win", { ssh: "h", port: "1.5" }],
      ["win", { ssh: "h", remoteDaemonJson: "" }], ["win", { ssh: "h", remoteDaemonJson: "-x" }],
    ];
    for (const [name, entry] of bad) {
      assert.throws(() => saveRemote(name, entry), (e: Error & { code?: string }) => {
        assert.equal(e.code, "bad_request", `${name} ${JSON.stringify(entry)}`);
        assert.deepEqual(errorInfoProblems(e as never), [], `${name} ${JSON.stringify(entry)}: ${e.message}`);
        return true;
      });
    }
    assert.equal(existsSync(join(dir, "remotes.json")), false, "nothing was written");
    saveRemote("w-2_b", { ssh: "user@host", port: "65535" });
    assert.equal(loadRemote("w-2_b").port, 65535, "the port is stored as a number");

    // A hand-edited file: only own entries with a name that could have been added count.
    writeFileSync(join(dir, "remotes.json"), '{"remotes":{"win":{"ssh":"h"},"../evil":{"ssh":"h"},"__proto__":{"ssh":"h"}}}');
    assert.deepEqual(listRemotes().map((r) => r.name), ["win"]);
    for (const name of ["../evil", "__proto__", "constructor", "toString"]) {
      assert.throws(() => loadRemote(name), (e: Error & { code?: string }) => e.code === "remote_not_configured", name);
    }
  } finally {
    if (saved === undefined) delete process.env.BB_BROWSER_HOME; else process.env.BB_BROWSER_HOME = saved;
    rmSync(dir, { recursive: true, force: true });
  }
});
