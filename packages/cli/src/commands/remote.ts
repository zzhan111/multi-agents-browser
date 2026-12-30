/**
 * remote 命令 - 登记和查看远程 daemon（经 SSH 按需连接，见 shared/remote.ts）
 * 用法：
 *   ma-browser remote add <name> --ssh <host> [--port <n>] [--daemon-json <path>]
 *   ma-browser remote list
 * 之后：ma-browser --remote <name> <command>，MCP 用 --remote <name> 或 MA_BROWSER_REMOTE=<name>
 */

import { hintedError, listRemotes, quoteValue, saveRemote } from "@ma-browser/shared";

const ADD_OPTIONS = ["--ssh", "--port", "--daemon-json"] as const;

/**
 * The arguments after `remote add`, read strictly: one name, each of --ssh,
 * --port and --daemon-json at most once and always with a value, and --json.
 * Anything else (a repeated, unknown or valueless option, the --opt=value
 * form, an extra argument) is refused, so no value is silently dropped.
 */
function parseAdd(argv: string[]): { name?: string; values: Partial<Record<(typeof ADD_OPTIONS)[number], string>> } {
  const at = argv.findIndex((a, i) => a === "remote" && argv[i + 1] === "add");
  const tokens = at < 0 ? [] : argv.slice(at + 2);
  const values: Partial<Record<(typeof ADD_OPTIONS)[number], string>> = {};
  let name: string | undefined;
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (token === "--json") continue;
    const option = ADD_OPTIONS.find((o) => token === o || token.startsWith(`${o}=`));
    if (option && token !== option) {
      throw hintedError("bad_request", `remote add: ${option}=<value> form is not accepted`, `选项和值之间用空格分开，例如 ${option} <值>。没有写入任何配置。`, "ma-browser remote list");
    }
    if (option) {
      if (values[option] !== undefined) throw hintedError("bad_request", `remote add: ${option} given more than once`, `${option} 只能写一次。没有写入任何配置。`, "ma-browser remote list");
      const value = tokens[i + 1];
      if (value === undefined || value.startsWith("-")) {
        throw hintedError("bad_request", `remote add: ${option} has no value${value === undefined ? "" : ` (followed by ${quoteValue(value)})`}`, `${option} 后面要紧跟它的值，不能省略，也不能是另一个选项。没有写入任何配置。`, "ma-browser remote list");
      }
      values[option] = value;
      i++;
    } else if (token.startsWith("-")) {
      throw hintedError("bad_request", `remote add: unknown option ${quoteValue(token)}`, "remote add 只认 --ssh、--port、--daemon-json 和 --json 这几个选项。没有写入任何配置。", "ma-browser remote list");
    } else if (name !== undefined) {
      throw hintedError("bad_request", `remote add: unexpected argument ${quoteValue(token)}`, "remote add 只接受一个远程名，多出来的参数不认。没有写入任何配置。", "ma-browser remote list");
    } else {
      name = token;
    }
  }
  return { name, values };
}

export function remoteCommand(sub: string | undefined, extra: string | undefined, options: { json?: boolean }): void {
  if (sub === "add") {
    const { name, values } = parseAdd(process.argv.slice(2));
    const ssh = values["--ssh"];
    const port = values["--port"];
    const remoteDaemonJson = values["--daemon-json"];
    if (!name || ssh === undefined) throw hintedError("bad_request", "remote add: missing <name> or --ssh <host>", "用法：ma-browser remote add <name> --ssh <host> [--port <n>] [--daemon-json <path>]", "ma-browser remote list");
    const file = saveRemote(name, {
      ssh,
      ...(port !== undefined ? { port } : {}),
      ...(remoteDaemonJson !== undefined ? { remoteDaemonJson } : {}),
    });
    if (options.json) console.log(JSON.stringify({ success: true, name, file }));
    else {
      console.log(`已登记远程 ${name}（ssh ${ssh}）→ ${file}`);
      console.log(`💡 试一下：ma-browser --remote ${name} tab list`);
    }
    return;
  }
  if (sub === undefined || sub === "list") {
    if (extra !== undefined) throw hintedError("bad_request", `remote list: unexpected argument ${quoteValue(extra)}`, "remote list 不接受参数，多出来的参数不认。", "ma-browser remote list");
    const { remotes: found, skipped } = listRemotes();
    const remotes = found.map(({ name: n, ssh, port, tokenFile, remoteDaemonJson }) => ({ name: n, ssh, port, tokenFile, remoteDaemonJson }));
    if (options.json) console.log(JSON.stringify({ success: true, remotes, skipped }));
    else {
      if (remotes.length === 0) console.log("还没有登记远程 daemon。💡 登记：ma-browser remote add win --ssh <host>");
      for (const r of remotes) console.log(`${r.name.padEnd(8)} ssh ${r.ssh}  daemon 127.0.0.1:${r.port}  token ${r.tokenFile}`);
      for (const s of skipped) console.log(`⚠️ 已跳过配置有误的远程 ${s.name}：${s.error}`);
    }
    return;
  }
  throw hintedError("bad_request", `unknown remote subcommand: ${quoteValue(sub)}`, "用法：ma-browser remote [list|add <name> --ssh <host>]", "ma-browser remote list");
}
