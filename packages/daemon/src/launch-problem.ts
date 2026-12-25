/** Why the managed browser did not start, in words for daemon.log and for the caller of a command. */

import { hintedError, type ErrorInfo, type ManagedLaunchProblem } from "@ma-browser/shared";

/** The browser's last words, which usually name the real cause. */
const stderrTail = (lines: string[]): string => (lines.length ? `; last stderr lines:\n  ${lines.join("\n  ")}` : "; it wrote nothing to stderr");

/** What went wrong (technical, English), how to get out of it, and a command that helps. */
export function launchProblemError(problem: ManagedLaunchProblem): Error & ErrorInfo {
  const failed = (error: string, hint: string) => hintedError("cdp_unreachable", error, hint, "ma-browser status");
  switch (problem.kind) {
    case "no_display":
      return failed(
        "the graphical session is not up: neither WAYLAND_DISPLAY nor DISPLAY is set, here or in the systemd user manager",
        "图形会话还没起来，浏览器窗口没有地方显示。登录桌面后 daemon 会自己启动浏览器，不用重启；本机没有桌面就设置 `MA_BROWSER_HEADLESS=1` 再重启 daemon。",
      );
    case "exited":
      return failed(
        `the browser ended before it opened its debugging port (${problem.exit})${stderrTail(problem.stderr)}`,
        "浏览器启动后马上退出了，原因看它最后输出的几行，daemon 日志里也有。daemon 会继续重试。",
      );
    case "handed_over":
      return failed(
        `the browser handed over to one already running on ma-browser's profile, which has no debugging port${stderrTail(problem.stderr)}`,
        "已经有一个浏览器在用 ma-browser 的配置目录，但它没有开调试端口。关掉那个浏览器窗口，daemon 会自己重新启动它。",
      );
    case "starting":
      return failed(
        "the browser was started but has not opened its debugging port yet",
        "浏览器已经启动，调试端口还没打开。daemon 会继续等，过几秒再试。",
      );
    case "no_executable":
      return failed(
        "no Chrome, Chromium, Edge or Brave executable was found",
        "本机没找到 Chrome 或 Chromium。装好 Chromium，或设置 `MA_BROWSER_EXECUTABLE` 后重启 daemon。",
      );
    case "disabled":
      return failed(
        "ma-browser's own browser is not running and MA_BROWSER_NO_LAUNCH=1 forbids starting it",
        "ma 自己的浏览器没有运行，而 `MA_BROWSER_NO_LAUNCH=1` 不允许 daemon 启动它。去掉这个环境变量后重启 daemon。",
      );
  }
}
