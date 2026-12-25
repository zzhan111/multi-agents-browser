/**
 * Phone viewport emulation: the device presets and the one place that turns
 * what a caller asked for (CLI flags, MCP arguments) into settings the daemon
 * applies to a tab. Clients send the raw spec; the daemon resolves it, so both
 * surfaces accept the same values and give the same errors.
 */

import { hintedError } from "./errors.js";

/** What a caller asked for: a preset, or a size with its options. */
export interface ViewportSpec {
  /** "WIDTHxHEIGHT" in CSS pixels, e.g. "390x844". */
  size?: string;
  /** Preset name, e.g. "iphone-15"; excludes the other fields. */
  device?: string;
  /** Device pixel ratio (default 1). */
  dpr?: number;
  /** Render as a mobile browser: honour <meta name=viewport>, overlay scrollbars. */
  mobile?: boolean;
  /** Report a touch screen (navigator.maxTouchPoints, pointer: coarse). */
  touch?: boolean;
}

/** User-agent client hints, for presets whose real browser sends them (Android Chrome). */
export interface UserAgentMetadata {
  platform: string;
  platformVersion: string;
  architecture: string;
  model: string;
  mobile: boolean;
  brands: Array<{ brand: string; version: string }>;
}

/** Emulation settings of one tab, as applied through CDP. */
export interface ViewportSettings {
  width: number;
  height: number;
  dpr: number;
  mobile: boolean;
  touch: boolean;
  /** Preset the settings came from. */
  device?: string;
  /** Presets replace the browser's user agent; plain sizes keep it. */
  userAgent?: string;
  /** navigator.platform that goes with the user agent. */
  platform?: string;
  userAgentMetadata?: UserAgentMetadata;
}

export interface DevicePreset extends ViewportSettings {
  device: string;
  label: string;
  userAgent: string;
  platform: string;
}

/** Touch points a preset or --touch reports, as real phones do. */
export const VIEWPORT_TOUCH_POINTS = 5;

const IOS = "18_5";
const SAFARI = "18.5";
const CHROME = "143";

const iphone = (device: string, label: string, width: number, height: number, dpr: number): DevicePreset => ({
  device, label, width, height, dpr, mobile: true, touch: true,
  userAgent: `Mozilla/5.0 (iPhone; CPU iPhone OS ${IOS} like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/${SAFARI} Mobile/15E148 Safari/604.1`,
  platform: "iPhone",
});
const ipad = (device: string, label: string, width: number, height: number, dpr: number): DevicePreset => ({
  device, label, width, height, dpr, mobile: true, touch: true,
  userAgent: `Mozilla/5.0 (iPad; CPU OS ${IOS} like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/${SAFARI} Mobile/15E148 Safari/604.1`,
  platform: "iPad",
});
const android = (device: string, label: string, model: string, androidVersion: string, width: number, height: number, dpr: number): DevicePreset => ({
  device, label, width, height, dpr, mobile: true, touch: true,
  userAgent: `Mozilla/5.0 (Linux; Android ${androidVersion}; ${model}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${CHROME}.0.0.0 Mobile Safari/537.36`,
  platform: "Linux armv8l",
  userAgentMetadata: {
    platform: "Android", platformVersion: `${androidVersion}.0.0`, architecture: "", model, mobile: true,
    brands: [{ brand: "Chromium", version: CHROME }, { brand: "Google Chrome", version: CHROME }, { brand: "Not A(Brand", version: "24" }],
  },
});

/** Presets by name. Sizes are the CSS viewport of the screen, portrait. */
export const DEVICE_PRESETS: Readonly<Record<string, DevicePreset>> = Object.fromEntries([
  iphone("iphone-se", "iPhone SE", 375, 667, 2),
  iphone("iphone-14", "iPhone 14", 390, 844, 3),
  iphone("iphone-15", "iPhone 15", 393, 852, 3),
  iphone("iphone-15-pro-max", "iPhone 15 Pro Max", 430, 932, 3),
  android("pixel-8", "Pixel 8", "Pixel 8", "14", 412, 915, 2.625),
  android("galaxy-s24", "Galaxy S24", "SM-S921B", "14", 360, 780, 3),
  ipad("ipad-mini", "iPad mini", 768, 1024, 2),
  ipad("ipad-pro-11", "iPad Pro 11", 834, 1194, 2),
].map((p) => [p.device, p]));

export const DEVICE_NAMES: readonly string[] = Object.keys(DEVICE_PRESETS);

/** Short text for listings and command output, e.g. "390x844 @3x mobile touch (iphone-14)". */
export function viewportLabel(v: Pick<ViewportSettings, "width" | "height" | "dpr" | "mobile" | "touch" | "device">): string {
  return `${v.width}x${v.height} @${v.dpr}x${v.mobile ? " mobile" : ""}${v.touch ? " touch" : ""}${v.device ? ` (${v.device})` : ""}`;
}

const MIN_SIDE = 50;
const MAX_SIDE = 10_000;
const MAX_DPR = 10;

const DEVICES_ACTION = "ma-browser viewport devices";
const quoted = (value: unknown): string => JSON.stringify(String(value).slice(0, 60));

/** Whether a spec asks for anything at all (every field missing means "leave the tab as it is"). */
export function hasViewportSpec(spec: ViewportSpec | undefined): spec is ViewportSpec {
  return !!spec && (Object.values(spec) as unknown[]).some((v) => v !== undefined && v !== false);
}

/** The settings a spec stands for. Throws a hinted bad_request when it is not usable. */
export function resolveViewport(spec: ViewportSpec): ViewportSettings {
  if (spec.device !== undefined) {
    const device = String(spec.device).trim().toLowerCase();
    if (!Object.hasOwn(DEVICE_PRESETS, device)) {
      throw hintedError(
        "unknown_device",
        `Unknown device preset ${quoted(spec.device)}; available: ${DEVICE_NAMES.join(", ")}`,
        `没有这个设备预设。可用的名字：${DEVICE_NAMES.map((n) => `\`${n}\``).join("、")}。`,
        DEVICES_ACTION,
      );
    }
    // Asking for mobile or touch on top is redundant, not a conflict.
    if (spec.size !== undefined || spec.dpr !== undefined || spec.mobile === false || spec.touch === false) {
      throw hintedError(
        "bad_request",
        `Device preset ${quoted(device)} was combined with a size or dpr, or with mobile or touch turned off`,
        "设备预设已经包含尺寸、像素比和触屏，不能再改其中一项。要自定义就去掉预设，直接写尺寸。",
        "ma-browser viewport 390x844 --dpr 3 --mobile --touch",
      );
    }
    // `label` is for listings only.
    const { label: _label, ...settings } = DEVICE_PRESETS[device];
    return settings;
  }
  if (spec.size === undefined) {
    throw hintedError(
      "bad_request",
      "Missing viewport size or device preset",
      "要写明尺寸（宽x高，单位是 CSS 像素）或设备预设。",
      "ma-browser viewport 390x844 --dpr 3 --mobile --touch",
    );
  }
  const match = /^\s*(\d{1,6})\s*[xX×]\s*(\d{1,6})\s*$/.exec(String(spec.size));
  const width = Number(match?.[1]);
  const height = Number(match?.[2]);
  if (!match || width < MIN_SIDE || height < MIN_SIDE || width > MAX_SIDE || height > MAX_SIDE) {
    throw hintedError(
      "bad_request",
      `Invalid viewport size ${quoted(spec.size)}: expected WIDTHxHEIGHT, each ${MIN_SIDE}-${MAX_SIDE}`,
      `尺寸要写成 宽x高，例如 390x844，宽和高都在 ${MIN_SIDE} 到 ${MAX_SIDE} 之间。`,
      "ma-browser viewport 390x844 --dpr 3 --mobile --touch",
    );
  }
  const dpr = spec.dpr ?? 1;
  if (typeof dpr !== "number" || !Number.isFinite(dpr) || dpr <= 0 || dpr > MAX_DPR) {
    throw hintedError(
      "bad_request",
      `Invalid device pixel ratio ${quoted(spec.dpr)}: expected a number above 0, at most ${MAX_DPR}`,
      `像素比要写大于 0、不超过 ${MAX_DPR} 的数字，例如 3。`,
      "ma-browser viewport 390x844 --dpr 3 --mobile --touch",
    );
  }
  return { width, height, dpr, mobile: spec.mobile === true, touch: spec.touch === true };
}
