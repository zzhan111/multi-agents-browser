/** Options shared by `open`, `tab new` and `viewport`, read from the raw command line. */

import { defaultGroupName, hintedError, type Request, type ResponseData, type ViewportSpec } from "@ma-browser/shared";

/** Options that take a value; the argument parser must not read the value as a positional. */
export const VALUE_OPTIONS = ["--viewport", "--device", "--dpr", "--group"];

/** Value of `--name value` or `--name=value`; undefined when the option is not there. */
export function optionValue(name: string, argv: string[] = process.argv): string | undefined {
  const at = argv.findIndex((a) => a === name || a.startsWith(`${name}=`));
  if (at < 0) return undefined;
  if (argv[at] !== name) return argv[at].slice(name.length + 1);
  const value = argv[at + 1];
  if (value === undefined || value.startsWith("--")) {
    throw hintedError("bad_request", `Option ${name} has no value`, `\`${name}\` 后面要跟一个值，看一下命令用法。`, "ma-browser --help");
  }
  return value;
}

/** `--device`, `--dpr`, `--mobile` and `--touch`, plus the size; the daemon checks the values. */
export function viewportSpec(size: string | undefined, argv: string[] = process.argv): ViewportSpec {
  const device = optionValue("--device", argv);
  const dpr = optionValue("--dpr", argv);
  return {
    ...(size !== undefined ? { size } : {}),
    ...(device !== undefined ? { device } : {}),
    // Not a number: sent as written, so that the error can quote it.
    ...(dpr !== undefined ? { dpr: dpr.trim() === "" || Number.isNaN(Number(dpr)) ? (dpr as unknown as number) : Number(dpr) } : {}),
    ...(argv.includes("--mobile") ? { mobile: true } : {}),
    ...(argv.includes("--touch") ? { touch: true } : {}),
  };
}

/** What `open` and `tab new` say about the tab itself: viewport, tab group, foreground. */
export function newTabOptions(argv: string[] = process.argv): Pick<Request, "viewport" | "group" | "groupIsDefault" | "front"> {
  const viewport = viewportSpec(optionValue("--viewport", argv), argv);
  const group = optionValue("--group", argv);
  const noGroup = argv.includes("--no-group");
  if (group !== undefined && noGroup) {
    throw hintedError("bad_request", "--group and --no-group contradict each other", "`--group` 和 `--no-group` 只能写一个。", "ma-browser --help");
  }
  // --no-group: the tab goes into no group, as when reopening the user's own ungrouped tabs.
  const defaultGroup = group === undefined && !noGroup ? defaultGroupName() : undefined;
  return {
    ...(Object.keys(viewport).length ? { viewport } : {}),
    ...(group !== undefined ? { group } : defaultGroup ? { group: defaultGroup, groupIsDefault: true } : {}),
    ...(argv.includes("--front") ? { front: true } : {}),
  };
}

/** The new tab's short ID, the one `--json`, `tab list` and `--tab` use. */
export function tabIdLines(data: ResponseData | undefined): string[] {
  return data?.tab ? [`Tab ID: ${data.tab}`] : [];
}

/** Lines about tabs the page opened by itself, which stay in the background. */
export function openedTabLines(data: ResponseData | undefined): string[] {
  return (data?.openedTabs ?? []).map((t) => `页面开了新标签（留在后台）: ${t.tab} ${t.url}`);
}

/** Why a tab named with --group is in no group, if so. */
export function groupLines(data: ResponseData | undefined): string[] {
  if (data?.group) return [`标签组: ${data.group}`];
  return data?.groupWarning ? [`注意: ${data.groupWarning}`] : [];
}

