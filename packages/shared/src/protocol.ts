import { randomUUID } from "node:crypto";
import type { CommandTimeoutInfo } from "./command-timeouts.js";
import type { TabSnapshotReport } from "./tab-snapshot.js";
import type { ViewportSettings, ViewportSpec } from "./viewport.js";

/**
 * ma-browser 通信协议 — CLI/MCP ↔ Daemon ↔ Chrome CDP
 */

/** 支持的操作类型 */
export type ActionType =
  | "open"
  | "snapshot"
  | "click"
  | "hover"
  | "fill"
  | "type"
  | "check"
  | "uncheck"
  | "select"
  | "upload"
  | "download"
  | "get"
  | "screenshot"
  | "viewport"
  | "close"
  | "wait"
  | "press"
  | "scroll"
  | "back"
  | "forward"
  | "refresh"
  | "eval"
  | "tab_list"
  | "tab_new"
  | "tab_select"
  | "tab_close"
  | "tab_claim"
  | "tab_release"
  | "tab_snapshot"
  | "task_update"
  | "resume"
  | "frame"
  | "frame_main"
  | "dialog"
  | "network"
  | "console"
  | "errors"
  | "trace"
  | "history"
  | "site_list"
  | "site_search"
  | "site_info"
  | "site_run"
  | "site_update"
  | "cdp_list"
  | "cdp_attach"
  | "cdp_detach"
  | "isolated_start"
  | "isolated_stop"
  | "browser_mode";

/** 请求类型 */
export interface Request {
  /** 请求唯一标识 */
  id: string;
  /** 操作类型 */
  action: ActionType;
  /** 目标 URL（open 操作时必填） */
  url?: string;
  /** 元素引用（click, fill, get 操作时使用） */
  ref?: string;
  /** 输入文本（fill 操作时使用） */
  text?: string;
  /** 获取属性类型（get 操作时使用） */
  attribute?: string;
  /** 截图保存路径（screenshot 操作时使用） */
  path?: string;
  /** 是否只输出可交互元素（snapshot 命令使用） */
  interactive?: boolean;
  /** 移除空结构节点（snapshot 命令使用） */
  compact?: boolean;
  /** 限制树深度（snapshot 命令使用） */
  maxDepth?: number;
  /** 快照文本的字符上限，超出时按行截断并注明（snapshot 命令使用） */
  maxChars?: number;
  /** 在页面上画出可见的 ref 编号框（snapshot 命令使用，供人对照反馈；默认关闭） */
  highlight?: boolean;
  /** JavaScript 代码（eval 命令使用） */
  script?: string;
  /** 选项值（select 命令使用） */
  value?: string;
  /** 标签页索引（tab_select, tab_close 命令使用） */
  index?: number;
  /** 标签页 ID（tab_select, tab_close 命令使用，优先于 index） */
  tabId?: number | string;
  /** CSS 选择器（frame 命令使用，定位 iframe） */
  selector?: string;
  /** dialog 响应类型（dialog 命令使用） */
  dialogResponse?: "accept" | "dismiss";
  /** prompt 对话框的输入文本（dialog accept 时可选） */
  promptText?: string;
  /** network 子命令：requests, route, unroute, clear */
  networkCommand?: "requests" | "route" | "unroute" | "clear";
  /** network route 选项 */
  routeOptions?: {
    abort?: boolean;
    body?: string;
    status?: number;
    headers?: Record<string, string>;
  };
  /** 过滤字符串（network requests, console 使用） */
  filter?: string;
  /** network requests 是否包含 body/headers */
  withBody?: boolean;
  /** console 子命令：get, clear */
  consoleCommand?: "get" | "clear";
  /** errors 子命令：get, clear */
  errorsCommand?: "get" | "clear";
  /** trace 子命令：start, stop, status, events */
  traceCommand?: "start" | "stop" | "status" | "events";
  /** history 子命令：search, domains */
  historyCommand?: "search" | "domains";
  /** 按键名（press 命令使用） */
  key?: string;
  /** 修饰键列表（press 命令使用） */
  modifiers?: string[];
  /** 滚动方向（scroll 命令使用） */
  direction?: string;
  /** 滚动距离（scroll 命令使用） */
  pixels?: number;
  /** 等待类型（wait 命令使用） */
  waitType?: string;
  /** 等待毫秒数（wait 命令使用） */
  ms?: number;
  /** 命令执行预算（毫秒）。客户端按 action 计算后传入，daemon 优先采用（见 command-timeouts.ts） */
  timeoutMs?: number;
  /** 增量查询起点（observation 命令使用，支持 seq 数值或 "last_action"） */
  since?: number | "last_action";
  /** HTTP 方法过滤（network requests 使用） */
  method?: string;
  /** HTTP 状态码过滤（network requests 使用，支持 "4xx"/"5xx" 或具体数字） */
  status?: string;
  /** 返回条数限制（observation 命令使用） */
  limit?: number;
  /** 租约模式（tab_claim 命令使用） */
  leaseMode?: "shared" | "exclusive";
  /** 任务意图描述（tab_claim 命令使用，持久化到 bindings.json） */
  intent?: string;
  /** 任务进度备注（task_update 命令使用） */
  progress?: string;
  /** 是否在响应中附带 base64 data URL（screenshot 命令使用） */
  includeBase64?: boolean;
  /** 本地文件绝对路径（upload 命令使用） */
  files?: string[];
  /** upload 经远程通道时由客户端带上的文件内容（base64），daemon 写到自己机器上再设置 */
  fileData?: Array<{ name: string; data: string }>;
  /** upload：跳过 accept 校验；tab_release：释放别的会话持有的独占 */
  force?: boolean;
  /** 站点 adapter 名称（site_info / site_run 使用） */
  name?: string;
  /** 站点 adapter 位置参数（site_run 使用） */
  args?: string[];
  /** 站点 adapter 命名参数（site_run 使用，等价 CLI 的 --key value） */
  namedArgs?: Record<string, string>;
  /** 搜索关键词（site_search 使用） */
  query?: string;
  /** 域名过滤（site_search 使用） */
  domain?: string;
  /** 目标浏览器：端口、host:port、URL 或 "all"（tab_list/tab_new/open/site_run 路由，cdp_attach/cdp_detach/browser_mode 目标） */
  browser?: string;
  /** cdp_attach：接管全部已发现的本机 CDP */
  all?: boolean;
  /** cdp_attach：允许非 loopback 主机 */
  allowRemote?: boolean;
  /** click/press：放行页面自己开的 window.open（跳过后台拦截，保留真实的 window.opener 和 postMessage；可能抢前台） */
  allowOpener?: boolean;
  /** isolated_start：开有头窗口（默认无头） */
  headed?: boolean;
  /** tab_snapshot：save 拍下浏览器现在的标签（默认），restore 按快照文件 path 复原，compare 比对 files 里的两个快照 */
  snapshotCommand?: "save" | "restore" | "compare";
  /** browser_mode：查询或切换受管浏览器模式 */
  modeAction?: "status" | "headed" | "headless" | "restart";
  /** browser_mode：切换/确保有头模式时将窗口置于前台 */
  focus?: boolean;
  /** 手机视口：viewport 命令要设置的值；open/tab_new 带上时在页面第一次加载前生效 */
  viewport?: ViewportSpec;
  /** viewport 子命令：set（默认）、status、reset、devices（列出预设） */
  viewportCommand?: "set" | "status" | "reset" | "devices";
  /** open/tab_new：把标签放进这个名字的标签组（同名复用）。客户端没有写 --group 时填当前项目名 */
  group?: string;
  /** group 是客户端按当前目录填的默认值，不是用户写的：放不进组时不提醒 */
  groupIsDefault?: boolean;
  /** open/tab_new：打开时把标签切到前台一次 */
  front?: boolean;
  /** browser_mode：强制使用 Chromium 原生 --headless=new 热切换（默认在 Windows 下使用零重启窗口隐身） */
  nativeHeadless?: boolean;
}

/** 单个浏览器的窗口显隐与可控状态（browser_mode 多浏览器详情） */
export interface BrowserWindowModeInfo {
  id: string;
  host: string;
  port: number;
  managed: boolean;
  label: string;
  tabs: number;
  connected: boolean;
  default: boolean;
  origin: "auto" | "attached";
  mode: "headed" | "headless" | null;
  backend: "stealth" | "native" | null;
  canStealth: boolean;
  canToggle: boolean;
  readonlyReason?: string;
  /** 见 BrowserInfo.offline / nextRetryAt（#65） */
  offline?: boolean;
  nextRetryAt?: string;
  userDataDir?: string;
  pid?: number;
  changed?: boolean;
  restarted?: boolean;
  windowFocused?: boolean;
}

/** 受管浏览器有头/无头模式状态（browser_mode 返回） */
export interface BrowserModeInfo {
  mode: "headed" | "headless" | null;
  /** stealth = 零重启窗口隐身（Windows 默认）；native = Chromium --headless=new 进程级模式 */
  backend?: "stealth" | "native" | null;
  connected: boolean;
  trayRunning: boolean;
  changed?: boolean;
  restarted?: boolean;
  windowFocused?: boolean;
  /** 重启时：重启前拍的标签快照文件（拍不出就不重启） */
  snapshotBefore?: string;
  /** 重启时：重启并按快照复原后拍的快照文件 */
  snapshotAfter?: string;
  /** 重启时：前后快照的比对 */
  restartReport?: TabSnapshotReport;
  /** 浏览器连着但命令持续超时：此时 connected 为 false，reason/hint/action 说明怎么恢复 */
  health?: "degraded" | "stalled";
  /** 查不到模式时的原因（后台没在监听、后台不回应） */
  reason?: string;
  /** 查不到模式时给人看的说明 */
  hint?: string;
  /** 查不到模式时的下一步命令，可为空 */
  action?: string;
}

/** 一个可控浏览器（cdp_list / status 返回） */
export interface BrowserInfo {
  /** 浏览器 ID：loopback 为端口号，否则 host:port；用于 --browser */
  id: string;
  host: string;
  port: number;
  /** /json/version 的 Browser 字段（cdp_list） */
  browser?: string;
  /** 是否为 ma-browser 受管浏览器（专用 profile） */
  managed?: boolean;
  userDataDir?: string;
  pid?: number;
  /** 页面标签页数 */
  tabs?: number;
  /** 是否已被本 daemon 接管 */
  attached?: boolean;
  connected: boolean;
  /** 未指定 tab/browser 时命令落到的浏览器 */
  default: boolean;
  /** auto：daemon 自动选择/启动的默认浏览器；attached：cdp_attach 接管；isolated：isolated start 起的一次性实例 */
  origin?: "auto" | "attached" | "isolated";
  chromeVersion?: string;
  lastError?: string;
  /** 用户接管过、现在连不上的浏览器：daemon 在后台按退避重试，直到连上或 detach（#65） */
  offline?: boolean;
  /** 下次重试的时间（ISO） */
  nextRetryAt?: string;
}

/** 元素引用信息 */
export interface RefInfo {
  /** CDP backendDOMNodeId（主定位方式） */
  backendDOMNodeId?: number;
  /** 元素的 XPath（向后兼容） */
  xpath?: string;
  /** 可访问性角色 */
  role: string;
  /** 可访问名称 */
  name?: string;
  /** 标签名 */
  tagName?: string;
}

/** 页面里实际读到的视口（viewport 命令返回） */
export interface PageViewport {
  innerWidth: number;
  innerHeight: number;
  devicePixelRatio: number;
  maxTouchPoints: number;
  userAgent: string;
}

/** 标签页信息 */
export interface TabInfo {
  /** 标签页在窗口中的索引（0-based） */
  index: number;
  /** 标签页 URL */
  url: string;
  /** 标签页标题 */
  title: string;
  /** 是否是当前活动标签页 */
  active: boolean;
  /** 标签页 ID（CDP targetId 或 extension tabId） */
  tabId: number | string;
  /** 短标签页 ID（daemon 模式） */
  tab?: string;
  /** 所属浏览器 ID */
  browser?: string;
  /** 渲染进程已崩溃 */
  crashed?: boolean;
  /** 渲染进程无响应（例如附着或执行命令超时） */
  unresponsive?: boolean;
  /** 无响应原因 */
  unresponsiveReason?: string;
}

/** Snapshot 命令返回的数据 */
export interface SnapshotData {
  /** 文本格式的可访问性树 */
  snapshot: string;
  /** 元素引用映射，key 为 ref ID */
  refs: Record<string, RefInfo>;
  /** 文本超过 maxChars 被截断时为 true */
  truncated?: boolean;
}

/** 网络请求信息 */
export interface NetworkRequestInfo {
  requestId: string;
  url: string;
  method: string;
  type: string;
  timestamp: number;
  status?: number;
  statusText?: string;
  failed?: boolean;
  failureReason?: string;
  requestHeaders?: Record<string, string>;
  requestBody?: string;
  requestBodyTruncated?: boolean;
  responseHeaders?: Record<string, string>;
  responseBody?: string;
  responseBodyBase64?: boolean;
  responseBodyTruncated?: boolean;
  mimeType?: string;
  bodyError?: string;
}

/** 控制台消息 */
export interface ConsoleMessageInfo {
  type: 'log' | 'info' | 'warn' | 'error' | 'debug';
  text: string;
  timestamp: number;
  url?: string;
  lineNumber?: number;
}

/** JS 错误信息 */
export interface JSErrorInfo {
  message: string;
  url?: string;
  lineNumber?: number;
  columnNumber?: number;
  stackTrace?: string;
  timestamp: number;
}

/** Trace 事件类型 - 录制用户操作 */
export interface TraceEvent {
  /** 事件类型 */
  type: 'click' | 'fill' | 'select' | 'check' | 'press' | 'scroll' | 'navigation';
  /** 时间戳 */
  timestamp: number;
  /** 事件发生时的页面 URL */
  url: string;
  
  /** 元素引用 - highlightIndex，可直接用于 @ref */
  ref?: number;
  /** 备用定位 - XPath */
  xpath?: string;
  /** CSS 选择器 */
  cssSelector?: string;
  
  /** 操作参数 - fill/select 的值 */
  value?: string;
  /** 操作参数 - press 的按键 */
  key?: string;
  /** 操作参数 - scroll 方向 */
  direction?: 'up' | 'down' | 'left' | 'right';
  /** 操作参数 - scroll 距离 */
  pixels?: number;
  /** 操作参数 - check/uncheck 状态 */
  checked?: boolean;
  
  /** 语义信息 - 元素角色 */
  elementRole?: string;
  /** 语义信息 - 元素名称 */
  elementName?: string;
  /** 语义信息 - 元素标签 */
  elementTag?: string;
}

/** Trace 录制状态 */
export interface TraceStatus {
  /** 是否正在录制 */
  recording: boolean;
  /** 已录制事件数量 */
  eventCount: number;
  /** 录制的标签页 ID */
  tabId?: number;
}

/** 响应数据 */
export interface ResponseData {
  /** 页面内容来自网页、不可信（snapshot/get/eval 返回），见 UNTRUSTED_NOTICE */
  untrusted?: string;
  /** 页面标题 */
  title?: string;
  /** 当前 URL */
  url?: string;
  /** Tab ID */
  tabId?: number | string;
  /** 短标签页 ID（daemon 模式） */
  tab?: string;
  /** open 返回时页面的 document.readyState（加载完为 "complete"） */
  readyState?: string;
  /** wait 等元素时实际等了多少毫秒 */
  waitedMs?: number;
  /** 所属浏览器 ID（open/tab_new 返回；cdp_attach 返回目标浏览器） */
  browser?: string;
  /** viewport 命令：emulated 为 false 时标签用的是浏览器窗口自己的尺寸；page 是页面里实际读到的值 */
  viewport?: ({ emulated: true } & Omit<ViewportSettings, "userAgentMetadata"> | { emulated: false }) & { page?: PageViewport };
  /** viewport devices：全部设备预设 */
  devices?: Array<Omit<ViewportSettings, "userAgentMetadata"> & { label: string }>;
  /** open/tab_new：标签所在的标签组名 */
  group?: string;
  /** open/tab_new：写了 --group 但没能放进标签组的原因（页面已照常打开） */
  groupWarning?: string;
  /** tab_snapshot：快照文件（save 存下的；restore 前后各一个） */
  snapshotFile?: string;
  snapshotAfterFile?: string;
  /** tab_snapshot：快照里的窗口、标签、组数 */
  snapshotCounts?: { windows: number; tabs: number; groups: number };
  /** tab_snapshot restore/compare：比对报告 */
  snapshotReport?: TabSnapshotReport;
  /** tab_snapshot restore：复原时做了什么 */
  restored?: { created: number; closed: number; windowsCreated: number; grouped: number; ungrouped: number; moved: number };
  /** click/press：页面自己要开新标签，已改为在后台打开的标签 */
  openedTabs?: Array<{ tab: string; tabId: string; url: string }>;
  /** 租约模式（tab_claim 命令返回） */
  lease?: "shared" | "exclusive";
  /** 租约持有者 session ID（tab_claim 命令返回） */
  owner?: string;
  /** 是否已释放租约（tab_release 命令返回） */
  released?: boolean;
  /** 稳定 tab 句柄（tab_claim/task_update 命令返回，跨浏览器重启存活） */
  bbTabId?: string;
  /** 任务进度游标（task_update 命令返回） */
  progress?: string;
  /** 全局操作序号 */
  seq?: number;
  /** 观测查询游标（用于 since 增量查询） */
  cursor?: number;
  /** Snapshot 数据（snapshot 操作返回） */
  snapshotData?: SnapshotData;
  /** 获取的文本或属性值（get 操作返回） */
  value?: string;
  /** 元素可访问性角色（click/hover/fill/check/select 等交互命令返回） */
  role?: string;
  /** 元素可访问名称（click/hover/fill/check/select 等交互命令返回） */
  name?: string;
  /** select 命令选中的 value */
  selectedValue?: string;
  /** select 命令选中项的可见文本 */
  selectedLabel?: string;
  /** check 命令：元素之前是否已勾选 */
  wasAlreadyChecked?: boolean;
  /** uncheck 命令：元素之前是否已取消勾选 */
  wasAlreadyUnchecked?: boolean;
  /** upload 命令：实际设置的本地文件绝对路径 */
  files?: string[];
  /** upload 命令：input 当前持有的文件（自定义组件可能读完即清空，长度为 0） */
  uploadedFiles?: Array<{ name: string; size: number; type: string }>;
  /** upload 命令：页面是否收到 input/change 事件 */
  uploadEvents?: { input: boolean; change: boolean };
  /** download 命令：浏览器下载完成的文件；data 为 base64 内容，客户端写到自己机器上 */
  download?: { name: string; size: number; sha256: string; url: string; browserPath: string; data?: string };
  /** 截图路径（screenshot 操作返回，daemon 实际以 `path` 键返回） */
  path?: string;
  /** 截图 data URL（screenshot 操作返回） */
  dataUrl?: string;
  /** eval 执行结果 */
  result?: unknown;
  /** eval 没有返回值时为 true（脚本执行了，但结果是 undefined） */
  noReturnValue?: boolean;
  /** 标签页列表（tab_list 命令返回） */
  tabs?: TabInfo[];
  /** 当前活动标签页索引（tab_list 命令返回） */
  activeIndex?: number;
  /** 浏览器列表（cdp_list / cdp_attach / cdp_detach / isolated_start / isolated_stop 返回） */
  browsers?: BrowserInfo[];
  /** isolated_start：一次性实例的回环调试端口、是否有头、临时目录 */
  isolated?: { port: number; headed: boolean; dir: string };
  /** isolated_stop：已停止的实例 ID */
  stopped?: string;
  /** Frame 信息（frame 命令返回） */
  frameInfo?: {
    /** iframe 的 CSS 选择器 */
    selector?: string;
    /** iframe 的 name 属性 */
    name?: string;
    /** iframe 的 URL */
    url?: string;
    /** frame ID */
    frameId?: number;
  };
  /** dialog 信息（dialog 命令返回） */
  dialogInfo?: {
    /** 对话框类型：alert, confirm, prompt, beforeunload */
    type: string;
    /** 对话框消息 */
    message: string;
    /** 是否成功处理 */
    handled: boolean;
  };
  /** 网络请求列表（network requests 命令返回） */
  networkRequests?: NetworkRequestInfo[];
  /** 网络路由规则数量（network route/unroute 命令返回） */
  routeCount?: number;
  /** 控制台消息列表（console 命令返回） */
  consoleMessages?: ConsoleMessageInfo[];
  /** JS 错误列表（errors 命令返回） */
  jsErrors?: JSErrorInfo[];
  /** Trace 事件列表（trace stop 命令返回） */
  traceEvents?: TraceEvent[];
  /** Trace 录制状态（trace status 命令返回） */
  traceStatus?: TraceStatus;
  /** History 搜索结果 */
  historyItems?: Array<{
    url: string;
    title: string;
    visitCount: number;
    lastVisitTime: number;
  }>;
  /** History 域名聚合结果 */
  historyDomains?: Array<{
    domain: string;
    visits: number;
    titles: string[];
  }>;
  /** 受管浏览器有头/无头模式结果（browser_mode 命令返回） */
  browserMode?: BrowserModeInfo;
  /** 池内全部浏览器的窗口显隐状态列表（browser_mode 返回） */
  browserModes?: BrowserWindowModeInfo[];
}

/** 响应类型 */
export interface Response {
  /** 对应请求的 ID */
  id: string;
  /** 操作是否成功 */
  success: boolean;
  /** 成功时返回的数据 */
  data?: ResponseData;
  /** 失败时的错误信息 */
  error?: string;
  /** 超时诊断（命令超时时返回，区分 cdp_connect / queue / cdp / dispatch） */
  timeout?: CommandTimeoutInfo;
  /** 失败时的恢复说明（如 site adapter 未安装） */
  hint?: string;
  /** 失败时可直接执行的修复命令（如 "ma-browser site update"），没有时为 "" */
  action?: string;
  /** 失败的机器可读类别（如 cdp_disconnected、stale、timeout、outcome_unknown、wait_timeout、screenshot_timeout），见 errors.ts */
  code?: string;
}

/** Daemon 状态 */
export interface DaemonStatus {
  running: boolean;
  cdpConnected: boolean;
  uptime: number;
  currentSeq?: number;
  tabs?: Array<{
    shortId: string;
    targetId: string;
    networkRequests: number;
    consoleMessages: number;
    jsErrors: number;
    lastActionSeq: number;
    crashed?: boolean;
    unresponsive?: boolean;
    unresponsiveReason?: string;
  }>;
}

/**
 * 生成唯一请求 ID
 * @returns UUID v4 格式的字符串
 */
export function generateId(): string {
  return randomUUID();
}
