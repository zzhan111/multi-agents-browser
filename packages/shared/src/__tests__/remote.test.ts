import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { errorInfoProblems } from "../errors.js";
import { listRemotes, loadRemote, saveRemote, selectedRemoteName, setRemote, sshArgs, validRemoteName, type RemoteConfig } from "../remote.js";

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
      // Review R3e: prototype and Windows device names, a blank or control-character daemon.json path.
      ["constructor", { ssh: "h" }], ["toString", { ssh: "h" }], ["hasOwnProperty", { ssh: "h" }], ["valueOf", { ssh: "h" }],
      ["CON", { ssh: "h" }], ["prn", { ssh: "h" }], ["Aux", { ssh: "h" }], ["nul", { ssh: "h" }], ["COM1", { ssh: "h" }], ["lpt9", { ssh: "h" }],
      ["win", { ssh: "h", remoteDaemonJson: "   " }], ["win", { ssh: "h", remoteDaemonJson: "a\u0001b" }], ["win", { ssh: "h", remoteDaemonJson: "a\u007fb" }],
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

    // An existing file in the wrong shape is never rewritten (review R3f: "abc" was spread into "0","1","2").
    for (const content of ['{"remotes":"abc"}', "[]", '{"remotes":[1]}', '{"remotes":null}', "not json", '"x"']) {
      writeFileSync(join(dir, "remotes.json"), content);
      assert.throws(() => saveRemote("win", { ssh: "h" }), (e: Error & { code?: string }) => e.code === "remote_config_invalid", content);
      assert.equal(readFileSync(join(dir, "remotes.json"), "utf8"), content, `${content} is left unchanged`);
    }
    rmSync(join(dir, "remotes.json"));
    assert.equal(validRemoteName("COM10"), true, "only COM1 to COM9 are devices");
    saveRemote("lead0", { ssh: "h", port: "010" });
    assert.equal(loadRemote("lead0").port, 10, "a leading zero is read as a number");

    // A hand-edited file: entries are read by the same rules; a bad one is reported, the rest still work.
    writeFileSync(join(dir, "remotes.json"), JSON.stringify({ remotes: {
      win: { ssh: "h", tokenFile: "/tmp/elsewhere.token" }, "../evil": { ssh: "h" }, CON: { ssh: "h" }, num: { ssh: 123 }, str: "host",
      spaced: { ssh: "a b" }, badport: { ssh: "h", port: 70000 }, blankjson: { ssh: "h", remoteDaemonJson: "  " },
      badopts: { ssh: "h", sshOptions: "-oProxyCommand=x" }, badpersist: { ssh: "h", controlPersist: -1 },
    } }).replace(/}}$/, ',"__proto__":{"ssh":"h"}}}'));
    const { remotes, skipped } = listRemotes();
    assert.deepEqual(remotes.map((r) => r.name), ["win"], "one bad entry does not hide the good one");
    assert.deepEqual(skipped.map((x) => x.name).sort(), ["../evil", "CON", "__proto__", "badopts", "badpersist", "badport", "blankjson", "num", "spaced", "str"].sort());
    assert.equal(remotes[0].tokenFile, join(dir, "remotes", "win.token"), "a tokenFile in the config is not trusted");
    for (const name of ["../evil", "__proto__", "constructor", "toString", "CON", "a b c"]) {
      assert.throws(() => loadRemote(name), (e: Error & { code?: string; hint?: string; action?: string }) => {
        assert.equal(e.code, "remote_not_configured", name);
        assert.deepEqual(errorInfoProblems({ error: e.message, hint: e.hint, action: e.action }), [], `${name}: ${e.hint}`);
        return true;
      });
    }
    for (const name of ["num", "str", "spaced", "badport", "blankjson", "badopts", "badpersist"]) {
      assert.throws(() => loadRemote(name), (e: Error & { code?: string; hint?: string; action?: string }) => {
        assert.equal(e.code, "remote_config_invalid", `${name}: ${e.message}`);
        assert.ok(!e.hint!.includes(name), `the hint does not repeat the name: ${e.hint}`);
        assert.deepEqual(errorInfoProblems({ error: e.message, hint: e.hint, action: e.action }), [], `${name}: ${e.message}`);
        return true;
      });
    }
  } finally {
    if (saved === undefined) delete process.env.BB_BROWSER_HOME; else process.env.BB_BROWSER_HOME = saved;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("selectedRemoteName takes MA_BROWSER_REMOTE exactly as given; only unset or empty means no remote (review R3h)", () => {
  const saved = process.env.MA_BROWSER_REMOTE;
  setRemote(undefined);
  try {
    for (const value of ["   ", "\n", "win\n", " win ", "win"]) {
      process.env.MA_BROWSER_REMOTE = value;
      assert.equal(selectedRemoteName(), value, `${JSON.stringify(value)} is returned untrimmed`);
    }
    process.env.MA_BROWSER_REMOTE = "";
    assert.equal(selectedRemoteName(), undefined, "an empty variable means no remote");
    delete process.env.MA_BROWSER_REMOTE;
    assert.equal(selectedRemoteName(), undefined, "an unset variable means no remote");
  } finally {
    if (saved === undefined) delete process.env.MA_BROWSER_REMOTE; else process.env.MA_BROWSER_REMOTE = saved;
  }
});
