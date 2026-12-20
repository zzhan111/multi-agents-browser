/**
 * remote 命令 - 登记和查看远程 daemon（经 SSH 按需连接，见 shared/remote.ts）
 * 用法：
 *   ma-browser remote add <name> --ssh <host> [--port <n>] [--daemon-json <path>]
 *   ma-browser remote list
 * 之后：ma-browser --remote <name> <command>，MCP 用 --remote <name> 或 MA_BROWSER_REMOTE=<name>
 */

import { hintedError, listRemotes, saveRemote } from "@ma-browser/shared";

function flagValue(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

export function remoteCommand(sub: string | undefined, name: string | undefined, options: { json?: boolean }): void {
  if (sub === "add") {
    const ssh = flagValue("--ssh");
    if (!name || !ssh) throw hintedError("bad_request", "remote add: missing <name> or --ssh <host>", "用法：ma-browser remote add <name> --ssh <host> [--port <n>] [--daemon-json <path>]", "ma-browser remote list");
    if (ssh.startsWith("-")) {
      throw hintedError("bad_request", `remote add: --ssh needs a host, got ${JSON.stringify(ssh)}`, "--ssh 后面要跟 SSH 主机名（~/.ssh/config 里的 Host），不能是另一个选项。没有写入任何配置。", "ma-browser remote list");
    }
    const port = flagValue("--port");
    if (port !== undefined && !/^\d{1,5}$/.test(port)) {
      throw hintedError("bad_request", `remote add: --port needs a number, got ${JSON.stringify(port)}`, "--port 后面要跟远程 daemon 的端口号，默认是 19824。没有写入任何配置。", `ma-browser remote add ${name} --ssh ${ssh}`);
    }
    const remoteDaemonJson = flagValue("--daemon-json");
    if (remoteDaemonJson?.startsWith("-")) {
      throw hintedError("bad_request", `remote add: --daemon-json needs a path, got ${JSON.stringify(remoteDaemonJson)}`, "--daemon-json 后面要跟远程主机上 daemon.json 的路径。没有写入任何配置。", `ma-browser remote add ${name} --ssh ${ssh}`);
    }
    const file = saveRemote(name, {
      ssh,
      ...(port ? { port: parseInt(port, 10) } : {}),
      ...(remoteDaemonJson ? { remoteDaemonJson } : {}),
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
  throw hintedError("bad_request", `unknown remote subcommand: ${JSON.stringify(sub)}`, "用法：ma-browser remote [list|add <name> --ssh <host>]", "ma-browser remote list");
}
