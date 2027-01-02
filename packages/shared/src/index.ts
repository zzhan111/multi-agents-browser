/**
 * @ma-browser/shared
 * 共享类型和工具函数
 */

export {
  type ActionType,
  type BrowserInfo,
  type BrowserModeInfo,
  type BrowserWindowModeInfo,
  type ConsoleMessageInfo,
  type DaemonStatus,
  type JSErrorInfo,
  type NetworkRequestInfo,
  type PageViewport,
  type RefInfo,
  type Request,
  type Response,
  type ResponseData,
  type SnapshotData,
  type TabInfo,
  type TraceEvent,
  type TraceStatus,
  generateId,
} from "./protocol.js";

export {
  COMMAND_TIMEOUT,
  DAEMON_HOST,
  DAEMON_PORT,
  SSE_HEARTBEAT_INTERVAL,
  SSE_MAX_RECONNECT_ATTEMPTS,
  SSE_RECONNECT_DELAY,
} from "./constants.js";

export {
  ACTION_TIMEOUTS,
  CLIENT_TIMEOUT_GRACE_MS,
  MAX_COMMAND_TIMEOUT_MS,
  MIN_COMMAND_TIMEOUT_MS,
  type CommandTimeoutInfo,
  type CommandTimeoutKind,
  actionTimeoutEnvName,
  clientCommandTimeoutMs,
  commandTimeoutMs,
} from "./command-timeouts.js";

export {
  type ErrorInfo,
  browserDownRecovery,
  ERROR_ADVICE,
  errorInfoOf,
  errorInfoProblems,
  errorResponse,
  daemonStartRecovery,
  explainError,
  hintProblem,
  hintedError,
  responseError,
  shellArg,
  withErrorInfo,
} from "./errors.js";

export {
  type CommandDef,
  COMMANDS,
  findCommand,
  getCommandsByCategory,
  ACTIVE_TAB_CLICK_NOTE,
  COVERED_WINDOW_NOTE,
} from "./commands.js";

export {
  type DaemonInfo,
  DAEMON_DIR,
  DAEMON_JSON,
  readDaemonJson,
  isProcessAlive,
  httpJson,
  DaemonResponseDroppedError,
  DaemonTimeoutError,
  describeDaemonTimeout,
  sessionHeaders,
  defaultSessionId,
  isWsl,
  parseDefaultGatewayHex,
  parseNameserver,
} from "./daemon-client.js";

export {
  type RemoteConfig,
  RemoteError,
  REMOTE_UPLOAD_MAX_BYTES,
  DEFAULT_DOWNLOAD_DIR,
  inlineUploadFiles,
  saveDownload,
  listRemotes,
  loadRemote,
  remotesFile,
  saveRemote,
  quoteValue,
  validRemoteName,
  selectedRemote,
  selectedRemoteName,
  setRemote,
} from "./remote.js";

export {
  DEFAULT_CDP_PORT,
  ORANGE_CDP_PORT,
  MANAGED_BROWSER_DIR,
  MANAGED_PID_FILE,
  MANAGED_PORT_FILE,
  MANAGED_USER_DATA_DIR,
  type LaunchManagedBrowserOptions,
  type ManagedLaunchProblem,
  currentManagedBrowserDir,
  findBrowserExecutable,
  isManagedDebugger,
  launchManagedBrowser,
  managedLaunchProblem,
  noteManagedBrowserCloseRequested,
  probeCdp,
  readManagedPid,
  readManagedPort,
  GRAY_WINDOW_CLASS,
  ISOLATED_DIR_PREFIX,
  ORANGE_WINDOW_CLASS,
  type IsolatedBrowser,
  launchIsolatedBrowser,
  orangeTierEnabled,
  stopIsolatedBrowser,
  sweepIsolatedBrowsers,
} from "./browser-launcher.js";

export {
  type CdpAddress,
  type CdpEndpoint,
  type ResolvedCdp,
  browserIdFor,
  cdpDiscoveryMode,
  defaultScanPorts,
  discoverCdpEndpoints,
  envCdpAddresses,
  explainCdpFailure,
  inspectCdp,
  isDefaultUserDataDir,
  isIsolatedUserDataDir,
  sameUserDataDir,
  isLoopbackHost,
  parseCdpAddress,
  processHints,
  resolveCdpEndpoint,
} from "./cdp-discovery.js";

export {
  type AdapterCatalog,
  type AdapterCatalogResult,
  type AdapterNotFound,
  type AdapterSource,
  type CatalogDiagnostic,
  type CatalogFs,
  type CatalogQuery,
  type CatalogSource,
  type CatalogStatus,
  type SiteAdapter,
  type SourceStatus,
  type UpdateResult,
  CATALOG_STATUSES,
  COMMUNITY_REPO,
  COMMUNITY_SITES_DIR,
  LOCAL_SITES_DIR,
  MAX_CATALOG_DIAGNOSTICS,
  SITE_UPDATE_ACTION,
  adapterNotFound,
  buildAdapterScript,
  catalogBaseStatus,
  filterAdapters,
  isAdapterCatalogResult,
  loadAdapterCatalog,
  loadAdapters,
  queryAdapterCatalog,
  matchTabOrigin,
  parseSiteMeta,
  scanSites,
  updateCommunityAdapters,
} from "./site-adapters.js";

export {
  browserMode,
  browserModeDetail,
  type BrowserModeDetail,
  type BrowserModeAction,
  type BrowserModeOptions,
  type BrowserModeStatus,
} from "./browser-mode.js";

export {
  WindowsWindowController,
  managedModeFilePath,
  readPersistedBrowserMode,
  resolveInitialBrowserMode,
  windowsStealth,
  writePersistedBrowserMode,
  type BrowserDisplayMode,
  type PersistedBrowserMode,
  type WindowModeApplyResult,
  type WindowModeDriver,
  type BrowserProcessMatch,
  type WindowModeStatusResult,
} from "./windows-stealth.js";

export {
  type Fetcher,
  type GenerateResult,
  type HealResult,
  type NewsManifest,
  type NewsScore,
  type OriginEvaluator,
  type ProbeTabs,
  BROWSER_PROBE_TIMEOUT_MS,
  NEWS_KNOWLEDGE,
  browserFetcher,
  createTabProbe,
  matchTabBase,
  generateNewsPackage,
  healNewsPackage,
  readNewsManifest,
  runAdapterSource,
} from "./news-generator.js";

export { UNTRUSTED_NOTICE, wrapUntrusted } from "./untrusted.js";

export { BUILD_COMMIT } from "./build-info.js";
export { BLANK_PASSWORD_CHECK_OFF, seedNewProfileLocalState } from "./chrome-local-state.mjs";
export { keyComboProblem, keyPressPlan, parseKeyCombo, type KeyEvent, type KeyPressError } from "./keyboard.js";
export {
  DEVICE_NAMES,
  DEVICE_PRESETS,
  VIEWPORT_TOUCH_POINTS,
  hasViewportSpec,
  resolveViewport,
  type DevicePreset,
  type UserAgentMetadata,
  type ViewportSettings,
  type ViewportSpec,
  viewportLabel,
} from "./viewport.js";
export { MAX_GROUP_NAME, defaultGroupName, projectNameFor } from "./project-name.js";
export {
  compareTabSnapshots,
  differencesFromBrowser,
  loadTabSnapshot,
  saveTabSnapshot,
  snapshotProblems,
  restorableUrl,
  pairedTargets,
  windowStateChanges,
  RESTORABLE_CHROME_PAGES,
  RESTORABLE_SCHEMES,
  type SnapshotGroup,
  type SnapshotTab,
  type SnapshotWindow,
  type TabSnapshot,
  type TabSnapshotReport,
} from "./tab-snapshot.js";
export { ensureGraphicalSession, parseSystemdEnvironment } from "./graphical-session.js";
