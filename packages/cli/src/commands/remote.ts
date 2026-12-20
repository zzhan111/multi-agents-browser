/**
 * remote 命令 - 登记和查看远程 daemon（经 SSH 按需连接，见 shared/remote.ts）
 * 用法：
 *   ma-browser remote add <name> --ssh <host> [--port <n>] [--daemon-json <path>]
 *   ma-browser remote list
 * 之后：ma-browser --remote <name> <command>，MCP 用 --remote <name> 或 MA_BROWSER_REMOTE=<name>
 */

import { hintedError, listRemotes, quoteValue, saveRemote } from "@ma-browser/shared";

/**
 * The value of `remote add`'s option `name`: undefined when absent. A missing
 * value (end of the line, or another option next) and the `--name=value` form
 * are refused, so nothing is silently dropped or swallowed.
 */
function optionValue(name: string): string | undefined {
  const argv = process.argv.slice(2);
  if (argv.some((a) => a.startsWith(`${name}=`))) {
    throw hintedError("bad_request", `remote add: ${name}=<value> form is not accepted`, `选项和值之间用空格分开，例如 ${name} <值>。没有写入任何配置。`, "ma-browser remote list");
  }
  const i = argv.indexOf(name);
  if (i < 0) return undefined;
  const value = argv[i + 1];
  if (value === undefined || value.startsWith("-")) {
    throw hintedError("bad_request", `remote add: ${name} has no value${value === undefined ? "" : ` (followed by ${quoteValue(value)})`}`, `${name} 后面要紧跟它的值，不能省略，也不能是另一个选项。没有写入任何配置。`, "ma-browser remote list");
  }
  return value;
}

export function remoteCommand(sub: string | undefined, name: string | undefined, options: { json?: boolean }): void {
  if (sub === "add") {
    const ssh = optionValue("--ssh");
    const port = optionValue("--port");
    const remoteDaemonJson = optionValue("--daemon-json");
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
    const remotes = listRemotes().map(({ name: n, ssh, port, tokenFile, remoteDaemonJson }) => ({ name: n, ssh, port, tokenFile, remoteDaemonJson }));
    if (options.json) console.log(JSON.stringify({ success: true, remotes }));
    else if (remotes.length === 0) console.log("还没有登记远程 daemon。💡 登记：ma-browser remote add win --ssh <host>");
    else for (const r of remotes) console.log(`${r.name.padEnd(8)} ssh ${r.ssh}  daemon 127.0.0.1:${r.port}  token ${r.tokenFile}`);
    return;
  }
  throw hintedError("bad_request", `unknown remote subcommand: ${quoteValue(sub)}`, "用法：ma-browser remote [list|add <name> --ssh <host>]", "ma-browser remote list");
}
