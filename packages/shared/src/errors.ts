/**
 * One error shape for every surface (daemon /command, CLI --json, MCP):
 *
 *   { success: false, error, hint, action, code? }
 *
 *   error  — technical cause, for the agent to decide whether it can fix it
 *   hint   — human-readable explanation, relayed verbatim when it cannot
 *   action — a runnable fix command, or "" when there is none
 *   code   — stable machine tag (e.g. "cdp_disconnected", "stale_ref", "outcome_unknown")
 *
 * New errors: `return errorResponse(request.id, "stale_ref", "Ref @5 is stale", "页面已变化，先重新 snapshot", "ma-browser snapshot -i")`.
 * Older errors without hint/action get one from {@link explainError} at the
 * daemon's HTTP boundary and in the clients, so no surface returns a bare string.
 */

import type { Response } from "./protocol.js";

export interface ErrorInfo {
  error: string;
  hint: string;
  action: string;
  code?: string;
}

/** A failed Response carrying error, hint, action and code. */
export function errorResponse(id: string, code: string, error: string, hint: string, action = ""): Response {
  return { id, success: false, error, hint, action, code };
}

/**
 * The one way to throw an error that carries its own recovery: an Error whose
 * message is the English cause, plus hint, action and code. Every surface turns
 * it into the error shape through {@link explainError}, which keeps these fields.
 */
export function hintedError(code: string, error: string, hint: string, action = ""): Error & ErrorInfo {
  return Object.assign(new Error(error), { error, hint, action, code });
}

/** Rethrow a failed daemon response without losing its hint, action and code. */
export function responseError(resp: { error?: string; hint?: string; action?: string; code?: string }, fallback: string): Error {
  return Object.assign(new Error(resp.error || fallback), { hint: resp.hint, action: resp.action, code: resp.code });
}

/** Error shape for anything thrown: hinted errors keep their fields, the rest get a matching rule's. */
export function errorInfoOf(err: unknown): ErrorInfo {
  const message = err instanceof Error ? err.message : String(err);
  return explainError(message, (err && typeof err === "object" ? err : {}) as Partial<ErrorInfo>);
}

/** How to bring a lost browser connection back, without naming tools this platform does not have. */
export function browserDownRecovery(platform: NodeJS.Platform = process.platform): { hint: string; action: string } {
  if (platform === "win32") {
    return {
      hint: "浏览器的 CDP 连接已断开（浏览器关闭或崩溃）。在托盘里重启受管浏览器，或运行下面的命令重启 daemon，再重试。",
      action: "ma-browser daemon shutdown && ma-browser tab list",
    };
  }
  return {
    hint: "浏览器的 CDP 连接已断开（浏览器关闭或崩溃）。重新启动浏览器，或运行下面的命令重启 daemon 让它重新连接，再重试。",
    action: "ma-browser daemon shutdown && ma-browser tab list",
  };
}

const RULES: Array<{ test: RegExp; code: string; hint: string; action: string }> = [
  {
    test: /Chrome not connected|CDP not connected|CDP WebSocket closed|is disconnected|CDP connection timed out|ECONNREFUSED .*:\d+\/json/i,
    code: "cdp_disconnected",
    ...browserDownRecovery(),
  },
  {
    test: /Cannot reach the daemon|No daemon\.json|daemon is unresponsive|ECONNREFUSED|socket hang up/i,
    code: "daemon_unreachable",
    hint: process.platform === "win32"
      ? "连不上 ma-browser daemon（没有启动、正在重启，或由托盘管理）。运行下面的命令启动并查看状态。"
      : "连不上 ma-browser daemon（没有启动或正在重启）。运行下面的命令启动并查看状态。",
    action: "ma-browser status",
  },
  {
    test: /stale_ref|Stale ref/i,
    code: "stale_ref",
    hint: "页面已跳转或重新渲染，旧 ref 已失效，没有执行任何操作。先重新 snapshot，用新的 ref。",
    action: "ma-browser snapshot -i",
  },
  {
    test: /unknown_ref|Unknown ref|Run snapshot first/i,
    code: "unknown_ref",
    hint: "这个 ref 不在你最近一次 snapshot 里（还没 snapshot，或用了别的会话的 ref）。先重新 snapshot，用新的 ref。",
    action: "ma-browser snapshot -i",
  },
  {
    test: /No element matches selector|Invalid selector/i,
    code: "not_found",
    hint: "选择器在当前页面上没有匹配的元素（或写法不对）。先 snapshot 看看页面上有什么，再换 ref 或选择器。",
    action: "ma-browser snapshot -i",
  },
  {
    test: /Browser not attached/i,
    code: "browser_not_attached",
    hint: "daemon 没有接入这个浏览器（ID 写错，或还没 attach）。先列出可用的浏览器，用列表里的 ID，需要时先 attach。",
    action: "ma-browser cdp list",
  },
  {
    test: /Tab not found|No page target|Unknown tab/i,
    code: "tab_not_found",
    hint: "找不到这个标签页（可能已关闭，或 ID 拼错）。先列出标签页，用列表里的短 ID。",
    action: "ma-browser tab list",
  },
  {
    test: /exclusively held/i,
    code: "lease_conflict",
    hint: "这个标签页被另一个会话独占。换一个标签页，或等对方释放。",
    action: "ma-browser tab list",
  },
  {
    test: /timed out|timeout/i,
    code: "timeout",
    hint: "命令超时。先看 daemon 健康状态，再决定是否重试；有副作用的命令（click、fill）重试前先确认页面状态。",
    action: "ma-browser status --json",
  },
  {
    test: /requires eval permission|not allowed in read-only scope/i,
    code: "permission",
    hint: "当前会话没有这个权限。需要时请用户调整会话 scope（BB_SESSION_SCOPE）。",
    action: "",
  },
  {
    test: /not supported/i,
    code: "unsupported",
    hint: "daemon 不支持这个命令。",
    action: "ma-browser --help",
  },
  {
    test: /^Missing |Invalid |无效|缺少|用法/i,
    code: "bad_request",
    hint: "参数不对。看一下命令用法再重试。",
    action: "ma-browser --help",
  },
];

/** Explain an error string: the given hint/action win, otherwise a matching rule supplies them. */
export function explainError(error: string, given: Partial<ErrorInfo> = {}): ErrorInfo {
  const rule = RULES.find((r) => r.test.test(error));
  return {
    error,
    hint: given.hint || rule?.hint || "命令失败，原因见 error。先查看 daemon 和浏览器状态。",
    action: given.action ?? rule?.action ?? "ma-browser status",
    code: given.code ?? rule?.code ?? "error",
  };
}

/** Fill hint/action/code on a failed response that lacks them; successes pass through. */
export function withErrorInfo<T extends { success?: boolean; error?: string; hint?: string; action?: string; code?: string }>(resp: T): T & Partial<ErrorInfo> {
  if (resp.success === true || (resp.success === undefined && !resp.error)) return resp;
  return { ...resp, ...explainError(resp.error || "Unknown error", resp) };
}

/**
 * The wording rule for every error (batch 3 item 16):
 *   error  — English technical cause only: no Chinese, no advice ("Try:", "make sure", ...)
 *   hint   — Chinese only, each sentence once, not repeated in the error; commands,
 *            URLs, environment variables and `quoted` names may appear in it
 *   action — one runnable command, or ""
 * Returns what breaks the rule, or [] when nothing does.
 */
export function errorInfoProblems(info: { error?: string; hint?: string; action?: string }): string[] {
  const problems: string[] = [];
  const { error = "", hint = "", action = "" } = info;
  if (/\p{Script=Han}/u.test(error)) problems.push(`error has Chinese: ${error}`);
  const advice = error.match(ERROR_ADVICE);
  if (advice) problems.push(`error gives advice ("${advice[0]}"): ${error}`);
  if (hint) {
    const p = hintProblem(hint);
    if (p) problems.push(`hint ${p}: ${hint}`);
    if (error.includes(hint)) problems.push(`hint repeated in the error: ${error}`);
  }
  if (/\p{Script=Han}/u.test(action)) problems.push(`action is not a command: ${action}`);
  return problems;
}

/** Advice that belongs in hint or action, not in error. */
export const ERROR_ADVICE = /\b(?:Try|Run|Hint|Usage|Example|Fix|Report|Suggestions|Did you mean)\s*:|\b(?:make sure|manual fix|please|then retry|retry in|and retry)\b/;

/** Why a hint is not plain Chinese said once: no Chinese, English prose, or a sentence twice. */
export function hintProblem(hint: string): string | null {
  if (!/\p{Script=Han}/u.test(hint)) return "has no Chinese";
  const prose = hint
    .replace(/`[^`]*`/g, " ")
    .replace(/(?:https?|chrome):\/\/\S+/g, " ")
    .replace(/(?:ma-browser|git|pnpm|systemctl|node)(?: [-\w<>@:./=~$]+)*/g, " ");
  const english = prose.match(/[A-Za-z][\w.-]*(?:[ ,;:]+[A-Za-z][\w.-]*){2,}/);
  if (english) return `has English prose "${english[0]}"`;
  const sentences = hint.split(/[。；！？\n]/).map((s) => s.trim()).filter(Boolean);
  const repeated = sentences.find((s, i) => sentences.indexOf(s) !== i);
  return repeated ? `repeats "${repeated}"` : null;
}
