/**
 * Remote daemon over an on-demand SSH channel (`--remote <name>`).
 *
 * The CLI and MCP reach a daemon on another machine (e.g. the Windows box)
 * without any forwarded port: each HTTP request runs over its own
 * `ssh -W 127.0.0.1:<port>` stdio stream, so nothing listens on this machine.
 * The streams share one SSH master connection that exits on its own after
 * `controlPersist` idle seconds (ControlMaster/ControlPersist), so the first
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

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, extname, join } from "node:path";
import { Duplex } from "node:stream";
import { DAEMON_PORT } from "./constants.js";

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

/** The selected remote's name: `--remote`, else MA_BROWSER_REMOTE. */
export function selectedRemoteName(): string | undefined {
  return selected ?? (process.env.MA_BROWSER_REMOTE?.trim() || undefined);
}

export class RemoteError extends Error {
  constructor(message: string, readonly hint: string, readonly action: string, readonly code = "remote_unavailable") {
    super(message);
    this.name = "RemoteError";
  }
}

function readRemotes(): Record<string, Partial<RemoteConfig>> {
  let raw: string;
  try {
    raw = readFileSync(remotesFile(), "utf8");
  } catch {
    return {};
  }
  const parsed = JSON.parse(raw) as { remotes?: Record<string, Partial<RemoteConfig>> };
  return parsed.remotes ?? {};
}

/** The named remote's config with defaults filled in; throws a RemoteError when it is not configured. */
export function loadRemote(name: string): RemoteConfig {
  const entry = readRemotes()[name];
  if (!entry || typeof entry.ssh !== "string" || !entry.ssh) {
    throw new RemoteError(
      `remote_not_configured: no remote "${name}" in ${remotesFile()}`,
      `先登记远程 daemon：ma-browser remote add ${name} --ssh <ssh 主机别名>`,
      `ma-browser remote add ${name} --ssh <host>`,
      "remote_not_configured",
    );
  }
  const stateDir = join(home(), "remotes");
  return {
    name,
    ssh: entry.ssh,
    port: typeof entry.port === "number" ? entry.port : DAEMON_PORT,
    tokenFile: typeof entry.tokenFile === "string" ? entry.tokenFile : join(stateDir, `${name}.token`),
    remoteDaemonJson: typeof entry.remoteDaemonJson === "string" ? entry.remoteDaemonJson : ".bb-browser/daemon.json",
    sshOptions: Array.isArray(entry.sshOptions) ? entry.sshOptions.map(String) : [],
    controlPersist: typeof entry.controlPersist === "number" ? entry.controlPersist : 60,
    stateDir,
  };
}

/** The selected remote's config, or undefined when commands go to the local daemon. */
export function selectedRemote(): RemoteConfig | undefined {
  const name = selectedRemoteName();
  return name ? loadRemote(name) : undefined;
}

/** Add or replace one remote in remotes.json; returns the file path. */
export function saveRemote(name: string, entry: { ssh: string; port?: number; remoteDaemonJson?: string }): string {
  const file = remotesFile();
  let doc: { remotes?: Record<string, unknown> } = {};
  try { doc = JSON.parse(readFileSync(file, "utf8")); } catch { /* new file */ }
  doc.remotes = { ...(doc.remotes ?? {}), [name]: { ...entry } };
  mkdirSync(home(), { recursive: true });
  writeFileSync(file, JSON.stringify(doc, null, 2) + "\n", { mode: 0o600 });
  return file;
}

export function listRemotes(): RemoteConfig[] {
  return Object.keys(readRemotes()).map((name) => loadRemote(name));
}

// ---------------------------------------------------------------------------
// SSH
// ---------------------------------------------------------------------------

function controlPath(remote: RemoteConfig): string {
  // Unix socket paths are limited to ~104 bytes: hash long ones.
  const plain = join(remote.stateDir, `${remote.name}.ctl`);
  return plain.length < 100 ? plain : join(remote.stateDir, `${createHash("sha256").update(plain).digest("hex").slice(0, 12)}.ctl`);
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
    // Never let a config file add a forwarded port to our connection.
    "-o", "ClearAllForwardings=yes",
    ...mux,
    ...extra,
    remote.ssh,
  ];
}

function sshFailure(remote: RemoteConfig, stderr: string, code: number | null): RemoteError {
  const detail = stderr.trim().split("\n").filter((l) => !/post-quantum|store now|server may need/i.test(l)).slice(-2).join(" ") || `ssh exited with ${code}`;
  return new RemoteError(
    `remote_unreachable: ssh ${remote.ssh} failed: ${detail}`,
    `连不上远程主机 ${remote.ssh}。确认本机能免密登录（ssh ${remote.ssh}），远程主机开着机。`,
    `ssh ${remote.ssh} exit`,
    "remote_unreachable",
  );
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
    const timer = setTimeout(() => child.kill(), timeoutMs);
    child.on("error", (e) => { clearTimeout(timer); reject(sshFailure(remote, e.message, null)); });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(Buffer.concat(out).toString("utf8"));
      else reject(sshFailure(remote, Buffer.concat(err).toString("utf8"), code));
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
      `chmod 600 ${remote.tokenFile}`,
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
  const raw = await sshRun(remote, ["cat", shellWord(remote.remoteDaemonJson)]);
  let token: unknown;
  try {
    token = (JSON.parse(raw) as { token?: unknown }).token;
  } catch {
    token = undefined;
  }
  if (typeof token !== "string" || !token) {
    throw new RemoteError(
      `remote_daemon_not_running: no daemon.json with a token at ${remote.ssh}:${remote.remoteDaemonJson}`,
      `远程主机 ${remote.ssh} 上的 ma-browser daemon 没在运行（Windows 上看托盘图标）。不要从这台机器去启动它。`,
      "",
      "remote_daemon_not_running",
    );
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
  child.stderr.on("data", (c: Buffer) => stderr.push(c));
  const stream = Duplex.from({ readable: child.stdout, writable: child.stdin }) as Duplex & Record<string, unknown>;
  let gotData = false;
  child.stdout.once("data", () => { gotData = true; });
  child.on("error", (e) => stream.destroy(sshFailure(remote, e.message, null)));
  child.on("close", (code) => {
    // ssh failing before any byte arrived is a connection failure, not an HTTP one.
    if (code !== 0 && !gotData) {
      const text = Buffer.concat(stderr).toString("utf8");
      const refused = /refused|open failed/i.test(text);
      const error = refused
        ? Object.assign(new RemoteError(
            `remote_daemon_not_running: ${remote.ssh} refused 127.0.0.1:${remote.port}`,
            `远程主机 ${remote.ssh} 上的 ma-browser daemon 没在运行（Windows 上看托盘图标）。不要从这台机器去启动它。`,
            "",
            "remote_daemon_not_running",
          ), { code: "ECONNREFUSED" })
        : sshFailure(remote, text, code);
      stream.destroy(error);
    }
  });
  stream.once("close", () => { if (child.exitCode === null) child.kill(); });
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
  const name = basename(download.name.replace(/[\\/]/g, "_")) || "download";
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
  let total = 0;
  const fileData = request.files.map((file) => {
    const bytes = readFileSync(file);
    total += bytes.length;
    return { name: basename(file), data: bytes.toString("base64") };
  });
  if (total > REMOTE_UPLOAD_MAX_BYTES) {
    throw new RemoteError(
      `upload_too_large: ${total} bytes exceed the ${REMOTE_UPLOAD_MAX_BYTES}-byte limit for a remote upload`,
      "经远程通道一次最多上传 5 MB。请分批上传，或先把文件放到远程主机上再用它那边的路径上传。",
      "",
      "upload_too_large",
    );
  }
  const { files: _files, ...rest } = request;
  return { ...rest, fileData } as T;
}
