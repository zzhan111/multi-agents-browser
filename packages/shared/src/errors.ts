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

/**
 * How to start a daemon that is not running. A connect-only MCP must not start
 * its own: the tray (Windows) or the systemd unit (elsewhere) owns it.
 */
export function daemonStartRecovery(
  connectOnly = ["1", "true"].includes(process.env.MA_BROWSER_CONNECT_ONLY ?? ""),
  platform: NodeJS.Platform = process.platform,
): { hint: string; action: string } {
  if (platform === "win32") {
    return connectOnly
      ? { hint: "这个 MCP 只连接、不自己启动 daemon。在托盘里启动 daemon 后再重试。", action: "" }
      : { hint: "daemon 没有运行。等托盘启动它，或运行下面的命令启动。", action: "ma-browser daemon start" };
  }
  return connectOnly
    ? { hint: "这个 MCP 只连接、不自己启动 daemon。用下面的命令启动 daemon 后再重试。", action: "systemctl --user start ma-browser-daemon" }
    : { hint: "daemon 没有运行。运行下面的命令启动它，再重试。", action: "ma-browser daemon start" };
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
      ? "连不上 ma-browser daemon（没有启动、正在重启，或由托盘管理）。先用下面的命令查看状态，再按状态里的提示启动它。"
      : "连不上 ma-browser daemon（没有启动或正在重启）。先用下面的命令查看状态，再按状态里的提示启动它。",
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
  // A value the user gave, quoted in the error, is not advice.
  const advice = error.replace(/"(?:[^"\\]|\\.)*"/g, '""').match(ERROR_ADVICE);
  if (advice) problems.push(`error gives advice ("${advice[0]}"): ${error}`);
  if (hint) {
    const p = hintProblem(hint);
    if (p) problems.push(`hint ${p}: ${hint}`);
    if (error.includes(hint)) problems.push(`hint repeated in the error: ${error}`);
  }
  if (action && !isOneCommand(action)) problems.push(`action is not one runnable command: ${action}`);
  return problems;
}

/**
 * Advice that belongs in hint or action, not in error: labels such as "Try:",
 * phrases such as "make sure", and an imperative verb opening a clause
 * ("Start Chrome with", "; stop the daemon instead", "(use --force ...)").
 */
export const ERROR_ADVICE = new RegExp(
  [
    String.raw`(?:^|[.;(—]\s*)(?:try|run|hint|usage|example|fix|report|suggestions?|did you mean|next|see)\s*:`,
    String.raw`\b(?:make sure|ensure|manual fix|please|instead|then retry|retry in|and retry|you (?:can|may|should|must|need))\b`,
    String.raw`(?:^|[;(—]|[.:,] |\b(?:or|then) )\s*(?:try|run|re-?run|use|start|stop|restart|claim|add|upload|update|target|set|pass|check|open|install|reinstall|wait|reload|retry|remove|close|select|specify|provide|log ?in|sign in|call|enable|disable|kill|launch|relaunch|reconnect|attach|detach|create|delete|rename|choose|pick|switch|ask|contact|refer|consult|fetch|pull|rebuild|upgrade|give|dismiss|release|take|wrap|quote|escape|lower|raise|increase|reduce)(?= )(?! *[:=(]| \S+(?: \S+)? (?:was|were|is|are|failed)\b| (?:of|failed|is|are|was|were|has|had|error|errors|timed|returned|did|does|not)\b)`,
  ].join("|"),
  "i",
);

/**
 * A value as one POSIX shell word that pastes as is: plain when it has only
 * characters no shell treats specially, else in single quotes (a ' inside
 * becomes '\''). Every value interpolated into an action goes through this.
 */
export function shellArg(value: string): string {
  if (/^[\w@%+=:,./-]+$/.test(value)) return value;
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** A command segment: optional POSIX VAR=value assignments, then a known program, then its arguments. */
const KNOWN_COMMAND = /^(?:[A-Za-z_][A-Za-z0-9_]*=\S* +)*(?:ma-browser|ma-browser-mcp|git|pnpm|npm|node|systemctl|journalctl|mise|cd|bash|sh|powershell|schtasks|ssh|chmod|ls)(?: |$)/;
const MCP_TOOL = /^(?:browser|site)_[a-z_]+$/;
const WORD = "\uE000";
const isControl = (ch: string) => ch.charCodeAt(0) < 0x20 || ch.charCodeAt(0) === 0x7f;

/**
 * One MCP tool name, or one command line that pastes into a shell as is (the
 * final rules of review R21e; anything they do not cover is left for batch 4):
 *   1. Outside quotes a backslash escapes the next character; a trailing one is
 *      an error. In double quotes it escapes only " \ $ and `; single quotes
 *      have no escapes and end at the next '. Quotes pair up and close.
 *   2. Outside quotes only printable ASCII, and nothing the shell would run,
 *      expand or redirect: no ; | & ` $ ( ) < > ~ * ! #.
 *   3. At most one non-ASCII character in the whole command, inside quotes; no
 *      control character anywhere; no `, unescaped $ or ! in double quotes.
 *   4. "&&" with any spaces joins commands; each part, trimmed, is non-empty and
 *      starts with a known program.
 */
function isOneCommand(action: string): boolean {
  if (MCP_TOOL.test(action)) return true;
  const chars = [...action];
  if (chars.some(isControl)) return false;
  let nonAscii = 0;
  // Each part as the shell sees its words: quoted text and an escaped character stand in as
  // WORD, a character no input has here (non-ASCII is refused outside quotes) and no
  // variable name or program name contains, so a quote or escape never makes a name.
  const parts: string[] = [];
  let part = "";
  for (let i = 0; i < chars.length; ) {
    const c = chars[i];
    const next = chars[i + 1];
    if (c === "\\") {
      // An escaped character is a literal one, but never a command separator.
      if (next === undefined || next.codePointAt(0)! > 0x7e || ";|&`".includes(next)) return false;
      part += WORD;
      i += 2;
    } else if (c === "'") {
      const end = chars.indexOf("'", i + 1);
      if (end < 0) return false;
      nonAscii += chars.slice(i + 1, end).filter((ch) => ch.codePointAt(0)! > 0x7e).length;
      part += WORD;
      i = end + 1;
    } else if (c === '"') {
      let j = i + 1;
      for (; j < chars.length && chars[j] !== '"'; j++) {
        if (chars[j] === "\\" && j + 1 < chars.length && '"\\$`'.includes(chars[j + 1])) j++;
        else if (chars[j] === "`" || chars[j] === "$" || chars[j] === "!") return false;
        else if (chars[j].codePointAt(0)! > 0x7e) nonAscii++;
      }
      if (j >= chars.length) return false;
      part += WORD;
      i = j + 1;
    } else if (c === "&" && next === "&") {
      parts.push(part);
      part = "";
      i += 2;
    } else {
      if (c.codePointAt(0)! > 0x7e || ";|&`$()<>~*!#".includes(c)) return false;
      part += c;
      i += 1;
    }
  }
  parts.push(part);
  return nonAscii <= 1 && parts.every((p) => KNOWN_COMMAND.test(p.trim()));
}

const COMMAND = String.raw`(?:ma-browser(?:-mcp)?|git|pnpm|npm|systemctl|journalctl|node|mise)`;
/** A command line: the program, up to two subcommand words, then only flags, flag values and non-word arguments. */
const COMMAND_LINE = new RegExp(
  String.raw`\b${COMMAND}(?: [a-z][a-z-]*){0,2}(?: (?:--?[\w-]+(?:=[^\s，。；、）]+)?(?: (?!-)[^\s，。；、）]+)?|[^\s，。；、）]*[^\sA-Za-z，。；、）][^\s，。；、）]*))*`,
  "g",
);

/** Why a hint is not plain Chinese said once: no Chinese, English prose, or a sentence twice. */
export function hintProblem(hint: string): string | null {
  if (!/\p{Script=Han}/u.test(hint)) return "has no Chinese";
  const prose = hint
    .replace(/(?:https?|chrome|file):\/\/\S+/g, " ")
    // `name` or `a command` is quoted code; `several English words` is still prose.
    .replace(/`([^`]*)`/g, (quoted, inner: string) => (/\s/.test(inner) && inner.replace(COMMAND_LINE, "").trim() ? inner : " "))
    .replace(COMMAND_LINE, " ");
  const english = prose.match(/[A-Za-z][\w.'-]*(?:[ ,;:]+[A-Za-z][\w.'-]*){2,}/);
  if (english) return `has English prose "${english[0]}"`;
  const sentences = hint.split(/[。；！？，：\n]/).map((s) => s.trim()).filter((s) => s.length > 3);
  const repeated = sentences.find((s, i) => sentences.indexOf(s) !== i);
  return repeated ? `repeats "${repeated}"` : null;
}
