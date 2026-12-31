/**
 * Is the running ma-browser behind origin/main? `status` compares the commit
 * the daemon runs with origin/main as of the last fetch in the checkout this
 * CLI was built in (no fetch here: status must stay fast and offline).
 */

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { BUILD_COMMIT, shellArg } from "@ma-browser/shared";

export const UPSTREAM = "origin/main";
export const SYSTEMD_UNIT = "ma-browser-daemon";

export interface DeployCheck {
  /** Commit the daemon runs ("unknown" for a build without one). */
  running: string;
  /** Commit of this CLI's build. */
  cli: string;
  repo?: string;
  upstream?: string;
  upstreamCommit?: string;
  /** When origin/main was last fetched (FETCH_HEAD mtime). */
  fetchedAt?: string;
  behind?: number;
  ahead?: number;
  /** Why no comparison was made. */
  unknown?: string;
  /** Set when the deployment is behind, or the daemon runs another build than the CLI. */
  warning?: string;
  action?: string;
}

function git(repo: string, args: string[]): string {
  return execFileSync("git", ["-C", repo, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
    timeout: 5000,
    windowsHide: true,
  }).trim();
}

const short = (sha: string) => sha.slice(0, 7);

/** git is not installed or not on PATH. */
const NO_GIT = "no-git";

/** The ma-browser git checkout this CLI was built in, undefined (npm install, no git checkout), or NO_GIT. */
export function sourceRepo(from = dirname(fileURLToPath(import.meta.url))): string | undefined {
  try {
    const top = git(from, ["rev-parse", "--show-toplevel"]);
    const pkg = JSON.parse(readFileSync(join(top, "package.json"), "utf8")) as { name?: string };
    return pkg.name === "ma-browser" ? top : undefined;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? NO_GIT : undefined;
  }
}

/** How to restart the daemon so it runs the new build. */
export function restartCommand(platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env): string {
  if (platform === "linux") {
    const unit = join(env.XDG_CONFIG_HOME || join(homedir(), ".config"), "systemd", "user", `${SYSTEMD_UNIT}.service`);
    // ma-guard: allow — suggests restarting the daemon only; the managed browser runs on in its own process
    if (existsSync(unit)) return `systemctl --user restart ${SYSTEMD_UNIT}`;
  }
  return "ma-browser daemon shutdown";
}

/** Quote a path for the shell the update command runs in (POSIX sh, or PowerShell on Windows). */
export function shellQuote(value: string, platform: NodeJS.Platform = process.platform): string {
  if (platform !== "win32") return shellArg(value);
  return /^[\w@%+=:,./\\-]+$/.test(value) ? value : `'${value.replace(/'/g, "''")}'`;
}

export function updateCommand(repo: string, platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env): string {
  // An install-linux.sh install (it wrote the unit) deploys with its script, which refuses local changes.
  if (restartCommand(platform, env).startsWith("systemctl")) return shellQuote(join(repo, "scripts", "deploy-linux.sh"), platform);
  const r = shellQuote(repo, platform);
  const steps = [`git -C ${r} pull --ff-only`, `pnpm -C ${r} install --frozen-lockfile`, `pnpm -C ${r} build`];
  // Windows PowerShell 5 has no &&; the tray restarts the daemon there.
  if (platform === "win32") return steps.join("; ");
  return [...steps, restartCommand(platform, env)].join(" && ");
}

function fetchedAt(repo: string): string | undefined {
  try {
    const path = git(repo, ["rev-parse", "--git-path", "FETCH_HEAD"]);
    return statSync(isAbsolute(path) ? path : join(repo, path)).mtime.toISOString();
  } catch {
    return undefined;
  }
}

export function checkDeploy(
  daemonCommit: string | undefined,
  { repo = sourceRepo(), cli = BUILD_COMMIT, platform = process.platform, env = process.env }:
    { repo?: string; cli?: string; platform?: NodeJS.Platform; env?: NodeJS.ProcessEnv } = {},
): DeployCheck {
  const running = daemonCommit || "unknown";
  const base: DeployCheck = { running, cli };
  if (repo === NO_GIT) return { ...base, unknown: "找不到 git 命令（没装，或不在 PATH 上），没法和 origin/main 比较" };
  if (!repo) return { ...base, unknown: "这份 ma-browser 不是从 git 仓库构建的，没法和 origin/main 比较" };
  if (running === "unknown") return { ...base, repo, unknown: "daemon 没有报告它运行的提交（旧版本，或不是用 pnpm build 构建的）" };
  let upstreamCommit: string;
  try {
    upstreamCommit = git(repo, ["rev-parse", "--verify", `${UPSTREAM}^{commit}`]);
  } catch {
    return { ...base, repo, unknown: `仓库里没有 ${UPSTREAM}，先运行 git -C ${shellQuote(repo, platform)} fetch origin` };
  }
  const known: DeployCheck = { ...base, repo, upstream: UPSTREAM, upstreamCommit, fetchedAt: fetchedAt(repo) };
  let ahead: number;
  let behind: number;
  try {
    [ahead, behind] = git(repo, ["rev-list", "--left-right", "--count", `${running}...${upstreamCommit}`]).split(/\s+/).map(Number);
  } catch {
    return { ...known, unknown: `仓库里找不到运行中的提交 ${short(running)}，先运行 git -C ${shellQuote(repo, platform)} fetch origin` };
  }
  const result: DeployCheck = { ...known, behind, ahead };
  if (behind > 0) {
    const fetched = result.fetchedAt ? `，以 ${result.fetchedAt} 那次 fetch 为准` : "";
    const diverged = ahead > 0 ? `；另有 ${ahead} 个提交不在 ${UPSTREAM} 上` : "";
    result.warning = `部署落后 ${behind} 个提交：运行中 ${short(running)}，${UPSTREAM} 是 ${short(upstreamCommit)}${fetched}${diverged}。` +
      (platform === "win32" ? "更新后从托盘重启 daemon。" : "");
    result.action = updateCommand(repo, platform, env);
  } else if (cli !== "unknown" && cli !== running) {
    result.warning = `daemon 运行的是 ${short(running)}，CLI 是 ${short(cli)}：新构建要重启 daemon 才会生效` +
      (platform === "win32" ? "，从托盘重启 daemon。" : "。");
    result.action = platform === "win32" ? "" : restartCommand(platform, env);
  }
  return result;
}
