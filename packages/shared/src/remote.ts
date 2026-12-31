/**
 * Remote daemon over an on-demand SSH channel (`--remote <name>`).
 *
 * The CLI and MCP reach a daemon on another machine (e.g. the Windows box)
 * without any forwarded port: each HTTP request runs over its own
 * `ssh -W 127.0.0.1:<port>` stdio stream, so nothing listens on this machine.
 * The streams share one SSH master connection that exits on its own after
 * `controlPersist` idle seconds (default 300; ControlMaster/ControlPersist), so the first
 * call pays the SSH handshake and later ones do not. The remote daemon keeps
 * listening on its own loopback only; from its side the request comes from
 * 127.0.0.1, and it never sees an Origin header.
 *
 * Config: <BB_BROWSER_HOME>/remotes.json
 *   { "remotes": { "win": { "ssh": "zzhan111-work", "port": 19824 } } }
 * Token: fetched over SSH from the remote daemon.json (the daemon rotates it on
 * every restart) into <BB_BROWSER_HOME>/remotes/<name>.token, mode 600, and
 * refetched once whenever the daemon answers 401.
 */

import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, readlinkSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, extname, join } from "node:path";
import { Duplex } from "node:stream";
import { DAEMON_PORT } from "./constants.js";
import { hintedError, shellArg } from "./errors.js";

/** Idle seconds before the shared SSH connection closes itself (the contract allows up to 10 minutes). */
export const DEFAULT_CONTROL_PERSIST_S = 300;

/**
 * Keepalives on the shared connection: when the network goes away, the master
 * exits after about ServerAliveInterval x ServerAliveCountMax seconds instead
 * of hanging, so the next call builds a fresh connection.
 */
const KEEPALIVE = ["-o", "ServerAliveInterval=3", "-o", "ServerAliveCountMax=3"];

export interface RemoteConfig {
  name: string;
  /** SSH destination: a Host alias from ~/.ssh/config, or user@host. */
  ssh: string;
  /** The remote daemon's port on the remote machine's loopback. */
  port: number;
  /** Local file holding the remote daemon's token (mode 600). */
  tokenFile: string;
  /** Path of the remote daemon.json, as the remote login shell sees it (relative = remote home). */
  remoteDaemonJson: string;
  /** Extra ssh options, e.g. ["-p", "2222", "-i", "/path/key"]. */
  sshOptions: string[];
  /** Seconds the shared SSH master connection stays up after the last request. */
  controlPersist: number;
  /** Local directory for the SSH control socket (mode 700). */
  stateDir: string;
}

function home(): string {
  return process.env.BB_BROWSER_HOME || join(process.env.HOME || process.env.USERPROFILE || ".", ".bb-browser");
}

export function remotesFile(): string {
  return join(home(), "remotes.json");
}

let selected: string | undefined;

/** Select a remote for this process (CLI `--remote <name>`, MCP `--remote <name>`). */
export function setRemote(name: string | undefined): void {
  selected = name || undefined;
}

/**
 * The selected remote's name: `--remote`, else MA_BROWSER_REMOTE, exactly as
 * given. Only an unset or empty variable means "no remote"; any other value,
 * blanks included, is checked as a name and never trimmed into another one.
 */
export function selectedRemoteName(): string | undefined {
  return selected ?? (process.env.MA_BROWSER_REMOTE || undefined);
}

export class RemoteError extends Error {
  constructor(message: string, readonly hint: string, readonly action: string, readonly code = "remote_unavailable") {
    super(message);
    this.name = "RemoteError";
  }
}

function readRemotes(): Record<string, unknown> {
  let raw: string;
  try {
    raw = readFileSync(remotesFile(), "utf8");
  } catch {
    return {};
  }
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch (e) {
    throw new RemoteError(
      `remote_config_invalid: ${remotesFile()} is not valid JSON (${(e as Error).message})`,
      "远程配置文件 remotes.json 不是合法的 JSON，所有远程都读不出来。修好或删掉这个文件后重新登记。",
      "ma-browser remote list",
      "remote_config_invalid",
    );
  }
  const remotes = (parsed as { remotes?: unknown } | null)?.remotes;
  return remotes && typeof remotes === "object" && !Array.isArray(remotes) ? remotes as Record<string, unknown> : {};
}

/** A user-supplied value quoted for an English error: non-ASCII is escaped, so the error stays English. */
export function quoteValue(value: string): string {
  return JSON.stringify(value).replace(/[^\x20-\x7e]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

/** A remote's name: it becomes a file name under remotes/, so no paths, spaces or prototype keys. */
const REMOTE_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/;
/** Windows device names: remotes/CON.token would open the console device. */
const WINDOWS_DEVICE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

export function validRemoteName(name: string): boolean {
  return REMOTE_NAME.test(name) && !WINDOWS_DEVICE.test(name) && !(name in Object.prototype);
}

type RemoteField = "name" | "ssh" | "port" | "daemonJson" | "sshOptions" | "controlPersist";

/**
 * The first field of a remote that breaks the rules, with an English detail,
 * or undefined. The same rules apply when a remote is added and when it is read.
 */
function remoteProblem(name: string, entry: Record<string, unknown>): { field: RemoteField; detail: string } | undefined {
  if (!validRemoteName(name)) return { field: "name", detail: `invalid remote name ${quoteValue(name)}` };
  const { ssh, port, remoteDaemonJson, sshOptions, controlPersist } = entry;
  if (typeof ssh !== "string" || !/^[\x21-\x7e]+$/.test(ssh) || ssh.startsWith("-")) {
    return { field: "ssh", detail: `invalid --ssh value ${typeof ssh === "string" ? quoteValue(ssh) : JSON.stringify(ssh ?? null)}` };
  }
  if (port !== undefined && !((typeof port === "number" || typeof port === "string") && /^\d{1,5}$/.test(String(port)) && Number(port) >= 1 && Number(port) <= 65535)) {
    return { field: "port", detail: `invalid --port value ${typeof port === "string" ? quoteValue(port) : JSON.stringify(port)}` };
  }
  if (remoteDaemonJson !== undefined && (typeof remoteDaemonJson !== "string" || !remoteDaemonJson.trim() || remoteDaemonJson.startsWith("-") || [...remoteDaemonJson].some((c) => c.charCodeAt(0) < 0x20 || c.charCodeAt(0) === 0x7f))) {
    return { field: "daemonJson", detail: `invalid --daemon-json value ${typeof remoteDaemonJson === "string" ? quoteValue(remoteDaemonJson) : JSON.stringify(remoteDaemonJson)}` };
  }
  if (sshOptions !== undefined && !(Array.isArray(sshOptions) && sshOptions.every((o) => typeof o === "string"))) {
    return { field: "sshOptions", detail: "sshOptions is not a list of strings" };
  }
  if (controlPersist !== undefined && !(Number.isInteger(controlPersist) && (controlPersist as number) >= 1 && (controlPersist as number) <= 86400)) {
    return { field: "controlPersist", detail: `invalid controlPersist value ${JSON.stringify(controlPersist)}` };
  }
  return undefined;
}

/**
 * Check a remote before it is written: a safe name, an ssh destination that
 * ssh cannot read as an option, a real port, a daemon.json path. Throws a
 * bad_request error naming the first bad field.
 */
export function validateRemote(name: string, entry: { ssh: string; port?: number | string; remoteDaemonJson?: string }): void {
  const problem = remoteProblem(name, entry);
  if (!problem) return;
  const action = "ma-browser remote list";
  switch (problem.field) {
    case "name":
      throw hintedError("bad_request", `remote add: ${problem.detail}`, "远程名只能用英文字母、数字、- 和 _，以字母或数字开头，最长 32 个字符，也不能用 CON、NUL 这类 Windows 设备名或 constructor 这类保留名。没有写入任何配置。", action);
    case "ssh":
      throw hintedError("bad_request", `remote add: ${problem.detail}`, "--ssh 要填一个 SSH 主机名（~/.ssh/config 里的 Host 或 user@host），只能用英文字符，不能为空、不能含空白，也不能以 - 开头。没有写入任何配置。", action);
    case "port":
      throw hintedError("bad_request", `remote add: ${problem.detail}`, "--port 要填 1 到 65535 之间的整数，默认是 19824。没有写入任何配置。", action);
    case "daemonJson":
      throw hintedError("bad_request", `remote add: ${problem.detail}`, "--daemon-json 要填远程主机上 daemon.json 的路径，不能为空，也不能以 - 开头。没有写入任何配置。", action);
    default:
      throw hintedError("bad_request", `remote add: ${problem.detail}`, "这个远程的配置不合规则。没有写入任何配置。", action);
  }
}

/** The named remote's config with defaults filled in; throws a RemoteError when it is not configured or breaks the rules. */
export function loadRemote(name: string): RemoteConfig {
  if (!validRemoteName(name)) {
    throw new RemoteError(
      `remote_not_configured: ${quoteValue(name)} is not a valid remote name`,
      "远程名只能用英文字母、数字、- 和 _，以字母或数字开头，所以不会有这个名字的远程。先查看已登记的远程。",
      "ma-browser remote list",
      "remote_not_configured",
    );
  }
  const remotes = readRemotes();
  const raw = Object.prototype.hasOwnProperty.call(remotes, name) ? remotes[name] : undefined;
  if (raw === undefined) {
    throw new RemoteError(
      `remote_not_configured: no remote ${quoteValue(name)} in ${remotesFile()}`,
      "这台机器还没有登记这个名字的远程 daemon。先查看已登记的远程，没有的话用 remote add 登记。",
      "ma-browser remote list",
      "remote_not_configured",
    );
  }
  const entry = raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : undefined;
  const problem = entry ? remoteProblem(name, entry) : { field: "ssh", detail: "the entry is not an object" };
  if (problem) {
    throw new RemoteError(
      `remote_config_invalid: remote ${quoteValue(name)} in ${remotesFile()}: ${problem.detail}`,
      "remotes.json 里这个远程的配置不合规则，没有使用它。用 remote add 重新登记这个远程。",
      "ma-browser remote list",
      "remote_config_invalid",
    );
  }
  const stateDir = join(home(), "remotes");
  return {
    name,
    ssh: entry!.ssh as string,
    port: entry!.port !== undefined ? Number(entry!.port) : DAEMON_PORT,
    // Always under remotes/: a tokenFile in the config is not trusted.
    tokenFile: join(stateDir, `${name}.token`),
    remoteDaemonJson: (entry!.remoteDaemonJson as string | undefined) ?? ".bb-browser/daemon.json",
    sshOptions: (entry!.sshOptions as string[] | undefined) ?? [],
    controlPersist: (entry!.controlPersist as number | undefined) ?? DEFAULT_CONTROL_PERSIST_S,
    stateDir,
  };
}

/** The selected remote's config, or undefined when commands go to the local daemon. */
export function selectedRemote(): RemoteConfig | undefined {
  const name = selectedRemoteName();
  return name ? loadRemote(name) : undefined;
}

/** Add or replace one remote in remotes.json; returns the file path. */
export function saveRemote(name: string, input: { ssh: string; port?: number | string; remoteDaemonJson?: string }): string {
  validateRemote(name, input);
  const entry = { ...input, ...(input.port !== undefined ? { port: Number(input.port) } : {}) };
  const file = remotesFile();
  let raw: string | undefined;
  try { raw = readFileSync(file, "utf8"); } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
  let doc: Record<string, unknown> = {};
  if (raw !== undefined) {
    let parsed: unknown;
    try { parsed = JSON.parse(raw); } catch { parsed = undefined; }
    const plain = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
    // A file we cannot read as { remotes: { ... } } is left exactly as it is.
    if (!plain(parsed) || (parsed.remotes !== undefined && !plain(parsed.remotes))) {
      throw new RemoteError(
        `remote_config_invalid: ${file} is not a JSON object with a "remotes" object; left unchanged`,
        "远程配置文件 remotes.json 的格式不对，这次没有改动它。修好或删掉这个文件后重新登记。",
        "ma-browser remote list",
        "remote_config_invalid",
      );
    }
    doc = parsed;
  }
  doc.remotes = { ...((doc.remotes as Record<string, unknown> | undefined) ?? {}), [name]: { ...entry } };
  mkdirSync(home(), { recursive: true });
  writeFileSync(file, JSON.stringify(doc, null, 2) + "\n", { mode: 0o600 });
  return file;
}

/**
 * Every usable remote, plus the entries that break the rules (skipped with the
 * reason), so one bad entry does not hide the good ones.
 */
export function listRemotes(): { remotes: RemoteConfig[]; skipped: Array<{ name: string; error: string }> } {
  const remotes: RemoteConfig[] = [];
  const skipped: Array<{ name: string; error: string }> = [];
  for (const name of Object.keys(readRemotes())) {
    try { remotes.push(loadRemote(name)); } catch (e) { skipped.push({ name: quoteValue(name).slice(1, -1), error: (e as Error).message }); }
  }
  return { remotes, skipped };
}

// ---------------------------------------------------------------------------
// SSH
// ---------------------------------------------------------------------------

/**
 * Unix socket paths are limited to 104-108 bytes, and ssh first binds a
 * temporary name 17 bytes longer. A long BB_BROWSER_HOME gets its socket in a
 * private (700, owned by us) directory under the system temp dir instead.
 */
function controlPath(remote: RemoteConfig): string {
  const plain = join(remote.stateDir, `${remote.name}.ctl`);
  if (Buffer.byteLength(plain) < 88) return plain;
  const dir = join(tmpdir(), `ma-browser-ssh-${process.getuid?.() ?? "u"}`);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = statSync(dir);
  if ((process.getuid && st.uid !== process.getuid()) || (st.mode & 0o077) !== 0) {
    throw new RemoteError(
      `remote_unreachable: ${dir} is not a private directory of this user`,
      "放 SSH 控制套接字的临时目录不归本人所有或权限过宽，为安全起见没有使用。",
      `ls -ld ${shellArg(dir)}`,
      "remote_unreachable",
    );
  }
  return join(dir, `${createHash("sha256").update(plain).digest("hex").slice(0, 16)}.ctl`);
}

function ensureStateDir(remote: RemoteConfig): void {
  mkdirSync(remote.stateDir, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") chmodSync(remote.stateDir, 0o700);
}

/** ssh argv (without the destination's command) for one call over the shared master. */
export function sshArgs(remote: RemoteConfig, extra: string[]): string[] {
  const mux = process.platform === "win32"
    ? [] // Windows OpenSSH has no ControlMaster: every call does its own handshake.
    : ["-o", "ControlMaster=auto", "-o", `ControlPath=${controlPath(remote)}`, "-o", `ControlPersist=${remote.controlPersist}`];
  return [
    ...remote.sshOptions,
    "-o", "BatchMode=yes",
    "-o", "LogLevel=ERROR",
    "-o", "ConnectTimeout=10",
    ...KEEPALIVE,
    // Never let a config file add a forwarded port to our connection.
    "-o", "ClearAllForwardings=yes",
    ...mux,
    ...extra,
    remote.ssh,
  ];
}

function sshDetail(stderr: string, code: number | null): string {
  return stderr.trim().split("\n").filter((l) => !/post-quantum|store now|server may need/i.test(l)).slice(-2).join(" ").trim() || `ssh exited with ${code}`;
}

function daemonNotRunning(remote: RemoteConfig, detail: string): RemoteError {
  return new RemoteError(
    `remote_daemon_not_running: ${detail}`,
    "远程主机上的 ma-browser daemon 没在运行（Windows 上看托盘图标）。不要从这台机器去启动它。",
    "",
    "remote_daemon_not_running",
  );
}

function sshFailure(remote: RemoteConfig, stderr: string, code: number | null): RemoteError {
  const detail = sshDetail(stderr, code);
  if (/timed out|Timeout, server/i.test(detail)) {
    return new RemoteError(
      `remote_timeout: SSH connection to ${quoteValue(remote.ssh)} timed out: ${detail}`,
      "连远程主机的 SSH 连接超时，多半是网络断了或很慢，命令没有发出去。网络恢复后重试即可，会自动建新连接。",
      `ssh ${shellArg(remote.ssh)} exit`,
      "remote_timeout",
    );
  }
  return new RemoteError(
    `remote_unreachable: ssh ${quoteValue(remote.ssh)} failed: ${detail}`,
    "连不上远程主机。确认本机能用 ssh 免密登录它，远程主机开着机。",
    `ssh ${shellArg(remote.ssh)} exit`,
    "remote_unreachable",
  );
}

/**
 * Close the shared SSH connection so the next call opens a new one. Used when
 * the connection broke or stopped answering; a no-op without one.
 */
export function dropMaster(remote: RemoteConfig): void {
  const pid = masterPid(remote);
  // The master may be stuck on a dead network: signal it rather than ask it.
  // ma-guard: allow — ends the ssh ControlMaster of a remote, not a browser
  if (pid) { try { process.kill(pid, "SIGTERM"); } catch { /* already gone */ } }
}

/** PID of the live shared SSH connection, or undefined (none, or Windows without multiplexing). */
function masterPid(remote: RemoteConfig): number | undefined {
  if (process.platform === "win32") return undefined;
  const check = spawnSync("ssh", [...remote.sshOptions, "-o", `ControlPath=${controlPath(remote)}`, "-O", "check", remote.ssh], { encoding: "utf8", timeout: 3000 });
  // A master that does not even answer on its own socket is hung: remove it.
  if (check.error || check.signal) {
    removeHungMaster(remote);
    return undefined;
  }
  return Number(/pid=(\d+)/.exec(`${check.stdout}${check.stderr}`)?.[1]) || undefined;
}

/**
 * Kill the process that listens on the control socket (Linux: found through
 * /proc, only among this user's processes) and delete the socket, so the next
 * call starts a new shared connection instead of waiting on a hung one.
 */
function removeHungMaster(remote: RemoteConfig, sparePid?: number): void {
  const path = controlPath(remote);
  if (process.platform === "linux") {
    try {
      // ssh binds under a temporary name and renames it; /proc keeps the bind name.
      const inodes = new Set(readFileSync("/proc/net/unix", "utf8").split("\n").map((l) => l.trim().split(/\s+/)).filter((c) => c[6] !== "0" && (c[7] === path || c[7]?.startsWith(`${path}.`))).map((c) => c[6]));
      // sparePid: the ssh that reported the hang; it may hold its own aborted bind under the same prefix.
      for (const pid of readdirSync("/proc").filter((d) => /^\d+$/.test(d) && Number(d) !== sparePid)) {
        let fds: string[];
        try { fds = readdirSync(`/proc/${pid}/fd`); } catch { continue; }
        if (fds.some((fd) => { try { return inodes.has(/^socket:\[(\d+)\]$/.exec(readlinkSync(`/proc/${pid}/fd/${fd}`))?.[1] ?? ""); } catch { return false; } })) {
          // ma-guard: allow — ends stale ssh mux processes holding the remote's control socket, not a browser
          try { process.kill(Number(pid), "SIGKILL"); } catch { /* gone */ }
        }
      }
    } catch { /* no /proc */ }
  }
  rmSync(path, { force: true });
}

function connectionLost(remote: RemoteConfig, detail: string): RemoteError {
  return new RemoteError(
    `remote_connection_lost: the SSH connection to ${quoteValue(remote.ssh)} broke during the call (${detail})`,
    "到远程主机的 SSH 连接中途断了，这条命令可能已经执行，也可能没有。下次调用会自动重建连接。请先 snapshot 查看页面现状，确认没生效再重试。",
    `ma-browser --remote ${remote.name} snapshot -i`,
    "remote_connection_lost",
  );
}

/** A timeout over SSH: the connection or the remote daemon stopped answering. */
export function remoteTimeout(remote: RemoteConfig, timeoutMs: number): RemoteError {
  dropMaster(remote);
  return new RemoteError(
    `remote_timeout: no response from ${quoteValue(remote.ssh)} over SSH within ${Math.round(timeoutMs / 1000)}s`,
    "经 SSH 连远程 daemon 超时了，多半是网络断了或很慢，命令也可能还在远程执行。连接已关掉，下次调用会重建。请先确认网络，再查看远程状态。",
    `ma-browser --remote ${remote.name} status`,
    "remote_timeout",
  );
}

/** Actions that have no side effects: resending one after a broken connection is harmless. */
const RESEND_SAFE_ACTIONS = new Set([
  "snapshot", "screenshot", "get", "network", "console", "errors", "tab_list", "cdp_list",
  "site_list", "site_search", "site_info", "wait",
]);

export function safeToResend(method: string, body: unknown): boolean {
  if (method === "GET") return true;
  const action = (body as { action?: unknown } | undefined)?.action;
  return typeof action === "string" && RESEND_SAFE_ACTIONS.has(action);
}

/** Run one command on the remote host and return its stdout. */
function sshRun(remote: RemoteConfig, command: string[], timeoutMs = 15_000): Promise<string> {
  ensureStateDir(remote);
  return new Promise((resolve, reject) => {
    const child = spawn("ssh", sshArgs(remote, []).concat(command), { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout.on("data", (c: Buffer) => out.push(c));
    child.stderr.on("data", (c: Buffer) => err.push(c));
    // ma-guard: allow — ends its own ssh child after its timeout
    const timer = setTimeout(() => child.kill(), timeoutMs);
    child.on("error", (e) => { clearTimeout(timer); reject(sshFailure(remote, e.message, null)); });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(Buffer.concat(out).toString("utf8"));
      else reject(Object.assign(sshFailure(remote, Buffer.concat(err).toString("utf8"), code), { exitCode: code }));
    });
  });
}

/** Quote one word for the remote POSIX shell only when it needs it. */
function shellWord(word: string): string {
  return /^[\w./:@%+=,-]+$/.test(word) ? word : `'${word.replace(/'/g, `'\\''`)}'`;
}

// ---------------------------------------------------------------------------
// Token
// ---------------------------------------------------------------------------

/** Read the token file; refuse it when group or others can read it. */
export function readRemoteToken(remote: RemoteConfig): string | null {
  let mode: number;
  try {
    mode = statSync(remote.tokenFile).mode;
  } catch {
    return null;
  }
  if (process.platform !== "win32" && (mode & 0o077) !== 0) {
    throw new RemoteError(
      `remote_token_insecure: ${remote.tokenFile} is readable by other users (mode ${(mode & 0o777).toString(8)})`,
      "远程 daemon 的 token 文件只能由本人读写。请把权限改成 600 后重试。",
      `chmod 600 ${shellArg(remote.tokenFile)}`,
      "remote_token_insecure",
    );
  }
  const token = readFileSync(remote.tokenFile, "utf8").trim();
  return token || null;
}

/**
 * Fetch the token from the remote daemon.json over SSH (it travels on ssh's
 * stdout, never on a command line) and store it in the mode-600 token file.
 */
export async function refreshRemoteToken(remote: RemoteConfig): Promise<string> {
  let raw: string;
  try {
    raw = await sshRun(remote, ["cat", shellWord(remote.remoteDaemonJson)]);
  } catch (error) {
    // ssh reports its own failures as 255; any other code is cat's: no daemon.json there.
    const exitCode = (error as { exitCode?: number | null }).exitCode;
    if (exitCode === 255 || exitCode === null || exitCode === undefined) throw error;
    throw daemonNotRunning(remote, `no daemon.json at ${quoteValue(`${remote.ssh}:${remote.remoteDaemonJson}`)}`);
  }
  let token: unknown;
  try {
    token = (JSON.parse(raw) as { token?: unknown }).token;
  } catch {
    token = undefined;
  }
  if (typeof token !== "string" || !token) {
    throw daemonNotRunning(remote, `no token in ${quoteValue(`${remote.ssh}:${remote.remoteDaemonJson}`)}`);
  }
  ensureStateDir(remote);
  writeFileSync(remote.tokenFile, token, { mode: 0o600 });
  if (process.platform !== "win32") chmodSync(remote.tokenFile, 0o600);
  return token;
}

/** The stored token, fetching it first when there is none. */
export async function remoteToken(remote: RemoteConfig): Promise<string> {
  return readRemoteToken(remote) ?? refreshRemoteToken(remote);
}

// ---------------------------------------------------------------------------
// Transport
// ---------------------------------------------------------------------------

/**
 * A socket-like Duplex over `ssh -W 127.0.0.1:<port>`, for http.request's
 * createConnection. The stream ends when the daemon closes the connection.
 */
export function remoteSocket(remote: RemoteConfig): Duplex {
  ensureStateDir(remote);
  const child = spawn("ssh", sshArgs(remote, ["-W", `127.0.0.1:${remote.port}`]), { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
  const stderr: Buffer[] = [];
  let hungCleared = false;
  child.stderr.on("data", (c: Buffer) => {
    stderr.push(c);
    // ssh gave up on a hung shared connection (after ConnectTimeout) and falls
    // back to its own. Clear the hung one now, before the reply arrives: a CLI
    // exits right after the reply, before ssh's own exit would be seen.
    if (!hungCleared && /master hello exchange failed|disabling multiplexing/i.test(Buffer.concat(stderr).toString("utf8"))) {
      hungCleared = true;
      removeHungMaster(remote, child.pid);
    }
  });
  child.stdin.on("error", () => { /* ssh exited; its close event reports why */ });
  let gotData = false;
  const stream = new Duplex({
    read() { child.stdout.resume(); },
    write(chunk, _encoding, callback) { child.stdin.write(chunk, () => callback()); },
    final(callback) { child.stdin.end(); callback(); },
    destroy(error, callback) {
      // ma-guard: allow — ends its own ssh child when the stream is destroyed
      if (child.exitCode === null && child.signalCode === null) child.kill();
      callback(error);
    },
  }) as Duplex & Record<string, unknown>;
  child.stdout.on("data", (c: Buffer) => {
    gotData = true;
    if (!stream.push(c)) child.stdout.pause();
  });
  child.on("error", (e) => stream.destroy(sshFailure(remote, e.message, null)));
  // End the readable side only once ssh has exited, so a channel that never
  // opened fails with ssh's reason instead of a bare "socket hang up".
  child.on("close", (code) => {
    if (code !== 0 && !gotData) {
      const text = Buffer.concat(stderr).toString("utf8");
      if (/open failed|Stdio forwarding request failed/i.test(text)) {
        stream.destroy(daemonNotRunning(remote, `${quoteValue(remote.ssh)} refused 127.0.0.1:${remote.port}`));
      } else if (/mux_client|master|Timeout, server|reset by peer|Broken pipe|Connection closed by|closed by remote/i.test(text) || !text.trim()) {
        // The shared connection died under us (network gone, server restarted).
        dropMaster(remote);
        stream.destroy(connectionLost(remote, sshDetail(text, code)));
      } else {
        // Could not connect at all: nothing was sent.
        stream.destroy(sshFailure(remote, text, code));
      }
    } else if (code === 0 && !gotData) {
      // ssh opened the channel but the far end closed it without a byte. With a
      // live shared connection (or none at all, as on Windows clients) that is
      // the remote port being closed: Windows OpenSSH confirms the channel and
      // then closes it instead of failing the open. Otherwise the shared
      // connection itself died under the call.
      const shared = process.platform !== "win32";
      if (!shared || masterPid(remote) !== undefined) {
        stream.destroy(daemonNotRunning(remote, `nothing answered on 127.0.0.1:${remote.port} at ${quoteValue(remote.ssh)}`));
      } else {
        stream.destroy(connectionLost(remote, "the shared connection closed"));
      }
    } else {
      stream.push(null);
    }
  });
  // http.ClientRequest calls these on a net.Socket.
  stream.setTimeout = (ms: number, cb?: () => void) => {
    if (cb) stream.once("timeout", cb);
    clearTimeout(stream.__timer as NodeJS.Timeout);
    if (ms > 0) stream.__timer = setTimeout(() => stream.emit("timeout"), ms);
    return stream;
  };
  stream.once("close", () => clearTimeout(stream.__timer as NodeJS.Timeout));
  stream.setNoDelay = () => stream;
  stream.setKeepAlive = () => stream;
  stream.ref = () => stream;
  stream.unref = () => stream;
  return stream;
}

// ---------------------------------------------------------------------------
// Files across machines
// ---------------------------------------------------------------------------

/** Where `download` saves files on the caller's machine unless told otherwise. */
export const DEFAULT_DOWNLOAD_DIR = join(homedir(), "Downloads", "ma-browser");

/**
 * Save a download's bytes (sent back by the daemon, possibly from another
 * machine) into `dir` without overwriting; returns the path. Throws when the
 * bytes do not match the sha256 the browser's machine computed.
 */
export function saveDownload(download: { name: string; sha256: string; data?: string }, dir: string): string {
  const bytes = Buffer.from(download.data ?? "", "base64");
  if (createHash("sha256").update(bytes).digest("hex") !== download.sha256) {
    throw new Error("download_corrupted: the received bytes do not match the browser's sha256");
  }
  mkdirSync(dir, { recursive: true });
  const cleaned = basename(download.name.replace(/[\\/]/g, "_"));
  const name = /^\.*$/.test(cleaned) ? "download" : cleaned;
  const ext = extname(name);
  let file = join(dir, name);
  for (let i = 1; existsSync(file); i++) file = join(dir, `${name.slice(0, name.length - ext.length)} (${i})${ext}`);
  writeFileSync(file, bytes);
  return file;
}

/** Most bytes one upload request may carry before base64 (the daemon caps bodies at 8 MB). */
export const REMOTE_UPLOAD_MAX_BYTES = 5 * 1024 * 1024;

/**
 * For a remote daemon, an upload's local paths mean nothing on the other
 * machine: send the files' bytes instead, which the daemon writes to its own
 * upload directory before setting them on the input.
 */
export function inlineUploadFiles<T extends { action: string; files?: string[]; fileData?: Array<{ name: string; data: string }> }>(request: T): T {
  if (request.action !== "upload" || !request.files?.length) return request;
  // Sizes first: a file over the limit is never read into memory.
  const total = request.files.reduce((sum, file) => sum + statSync(file).size, 0);
  if (total > REMOTE_UPLOAD_MAX_BYTES) {
    throw new RemoteError(
      `upload_too_large: ${total} bytes exceed the ${REMOTE_UPLOAD_MAX_BYTES}-byte limit for a remote upload`,
      "经远程通道一次最多上传 5 MB。请压缩文件或拆成几次上传，每次不超过 5 MB。",
      "",
      "upload_too_large",
    );
  }
  const fileData = request.files.map((file) => ({ name: basename(file), data: readFileSync(file).toString("base64") }));
  const { files: _files, ...rest } = request;
  return { ...rest, fileData } as T;
}
