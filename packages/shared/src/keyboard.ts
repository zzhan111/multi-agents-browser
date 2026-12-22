/**
 * Keys for `press`: parse "Shift+Tab" / "Control+a", check every name, and turn
 * the press into the CDP Input.dispatchKeyEvent sequence a real US keyboard
 * produces (key, code, windowsVirtualKeyCode, text, modifiers), so the browser's
 * own editing and default actions run: Backspace deletes, Enter submits a form or
 * adds a newline, Escape closes a dialog, arrows move the caret.
 */

export const MODIFIER_NAMES = ["Alt", "Control", "Meta", "Shift"] as const;
export type ModifierName = (typeof MODIFIER_NAMES)[number];

/** CDP modifier bits. */
const MODIFIER_BIT: Record<ModifierName, number> = { Alt: 1, Control: 2, Meta: 4, Shift: 8 };

interface KeyDef {
  key: string;
  code: string;
  keyCode: number;
  /** Text the key types; absent for keys that type nothing. */
  text?: string;
  /** key and text with Shift held, for printable keys. */
  shiftKey?: string;
  location?: number;
}

const NAMED: KeyDef[] = [
  { key: "Enter", code: "Enter", keyCode: 13, text: "\r" },
  { key: "Tab", code: "Tab", keyCode: 9 },
  { key: "Backspace", code: "Backspace", keyCode: 8 },
  { key: "Delete", code: "Delete", keyCode: 46 },
  { key: "Escape", code: "Escape", keyCode: 27 },
  { key: "ArrowUp", code: "ArrowUp", keyCode: 38 },
  { key: "ArrowDown", code: "ArrowDown", keyCode: 40 },
  { key: "ArrowLeft", code: "ArrowLeft", keyCode: 37 },
  { key: "ArrowRight", code: "ArrowRight", keyCode: 39 },
  { key: "Home", code: "Home", keyCode: 36 },
  { key: "End", code: "End", keyCode: 35 },
  { key: "PageUp", code: "PageUp", keyCode: 33 },
  { key: "PageDown", code: "PageDown", keyCode: 34 },
  { key: "Insert", code: "Insert", keyCode: 45 },
  { key: "Shift", code: "ShiftLeft", keyCode: 16, location: 1 },
  { key: "Control", code: "ControlLeft", keyCode: 17, location: 1 },
  { key: "Alt", code: "AltLeft", keyCode: 18, location: 1 },
  { key: "Meta", code: "MetaLeft", keyCode: 91, location: 1 },
  ...Array.from({ length: 12 }, (_, i) => ({ key: `F${i + 1}`, code: `F${i + 1}`, keyCode: 112 + i })),
];

/** Printable keys of a US layout: [unshifted, shifted, code, keyCode]. */
const PRINTABLE: [string, string, string, number][] = [
  [" ", " ", "Space", 32],
  ["`", "~", "Backquote", 192], ["-", "_", "Minus", 189], ["=", "+", "Equal", 187],
  ["[", "{", "BracketLeft", 219], ["]", "}", "BracketRight", 221], ["\\", "|", "Backslash", 220],
  [";", ":", "Semicolon", 186], ["'", "\"", "Quote", 222], [",", "<", "Comma", 188], [".", ">", "Period", 190], ["/", "?", "Slash", 191],
  ...[..."1234567890"].map((d, i): [string, string, string, number] => [d, "!@#$%^&*()"[i], `Digit${d}`, d.charCodeAt(0)]),
  ...[..."abcdefghijklmnopqrstuvwxyz"].map((c): [string, string, string, number] => [c, c.toUpperCase(), `Key${c.toUpperCase()}`, c.toUpperCase().charCodeAt(0)]),
];

const KEYS = new Map<string, KeyDef>();
for (const def of NAMED) KEYS.set(def.key, def);
for (const [plain, shifted, code, keyCode] of PRINTABLE) {
  KEYS.set(plain, { key: plain, code, keyCode, text: plain, shiftKey: shifted });
  // The shifted character names the same physical key, typed as itself.
  if (!KEYS.has(shifted)) KEYS.set(shifted, { key: shifted, code, keyCode, text: shifted });
}
KEYS.set("Space", KEYS.get(" ")!);

/** Common wrong spellings and the name to write instead. */
const ALIASES: Record<string, string> = {
  esc: "Escape", return: "Enter", del: "Delete", ctrl: "Control", control: "Control", cmd: "Meta", command: "Meta",
  win: "Meta", super: "Meta", option: "Alt", opt: "Alt", up: "ArrowUp", down: "ArrowDown", left: "ArrowLeft",
  right: "ArrowRight", pgup: "PageUp", pgdn: "PageDown", pagedown: "PageDown", pageup: "PageUp", ins: "Insert",
  back: "Backspace", bksp: "Backspace", spacebar: "Space",
};

/**
 * Editing commands sent with a Control (or Meta) shortcut: on some platforms the
 * modifiers alone do not run them (on Linux they do). Only idempotent ones, so a
 * platform that runs both does not paste or undo twice.
 */
const EDIT_COMMANDS: Record<string, string> = { a: "selectAll" };

export interface KeyPressError { error: string; hint: string; action: string }

const COMMON = "常用键名：Enter、Tab、Backspace、Delete、Escape、ArrowUp、ArrowDown、ArrowLeft、ArrowRight、Home、End、PageUp、PageDown、Space、F1 到 F12，或单个字符；组合键写成 Control+a、Shift+Tab。";

const MISSING: KeyPressError = { error: "Missing argument: key", hint: `缺少键名。${COMMON}`, action: "ma-browser --help" };
const isModifier = (name: string) => (MODIFIER_NAMES as readonly string[]).includes(name);

/** The right spelling of a modifier or key name written in the wrong case or as a common alias. */
function fixName(name: string, modifier: boolean): string | undefined {
  const lower = name.toLowerCase();
  const fixed = modifier
    ? MODIFIER_NAMES.find((m) => m.toLowerCase() === lower) ?? ALIASES[lower]
    : [...KEYS.keys()].find((k) => k.length > 1 && k.toLowerCase() === lower) ?? ALIASES[lower];
  return fixed && (!modifier || isModifier(fixed)) ? fixed : undefined;
}

/**
 * A key combination as one shell argument that can be pasted as is: the space
 * key is written Space, and a combination with a shell character such as ; & |
 * or a quote is quoted (single quotes, or double quotes around a single quote).
 */
function shellArg(combo: string): string {
  const named = combo === " " ? "Space" : combo.endsWith("+ ") ? `${combo.slice(0, -1)}Space` : combo;
  if (/^[\w+.,:=@%^/-]+$/.test(named)) return named;
  return named.includes("'") ? `"${named}"` : `'${named}'`;
}

/** Whether text has a control character (U+0000-U+001F or U+007F). */
export function hasControlChar(text: string): boolean {
  return [...text].some((c) => c.charCodeAt(0) < 0x20 || c.charCodeAt(0) === 0x7f);
}

/**
 * Check every name in the combination at once, so the action is the fully
 * correct spelling (Ctrl+enter -> Control+Enter, Control+Control+a -> Control+a).
 */
function comboProblem(key: string, modifiers: string[]): KeyPressError | null {
  // A control character (newline, tab, NUL...) is no key name and cannot go into a one-line action.
  const control = [...modifiers, key].find(hasControlChar);
  if (control !== undefined) return { error: `Unknown key name: ${JSON.stringify(control).replace(/\u007f/g, "\\u007f")}`, hint: COMMON, action: "ma-browser --help" };
  const known = (k: string) => KEYS.has(k) || [...k].length === 1;
  const fixes: [string, string][] = [];
  const mods: string[] = [];
  for (const m of modifiers) {
    const fixed = isModifier(m) ? m : fixName(m, true);
    if (!fixed) return { error: `Unknown modifier: ${m}`, hint: "修饰键只能写 Control、Alt、Shift、Meta，例如 Control+a、Shift+Tab。", action: "ma-browser --help" };
    // Each correction once, however often the same misspelling repeats.
    if (fixed !== m && !fixes.some(([from]) => from === m)) fixes.push([m, fixed]);
    mods.push(fixed);
  }
  const mainKey = known(key) ? key : fixName(key, false);
  if (!mainKey) return { error: `Unknown key name: ${key}`, hint: COMMON, action: "ma-browser --help" };
  if (mainKey !== key && !fixes.some(([from]) => from === key)) fixes.push([key, mainKey]);
  // Modifiers written twice, also as the main key (Control+Control), each named once.
  const dups = [...new Set(mods.filter((m, i) => mods.indexOf(m) !== i || m === mainKey))];
  if (!fixes.length && !dups.length) return null;
  const correct = [...new Set(mods)].filter((m) => m !== mainKey).concat(mainKey).join("+");
  const caseOnly = fixes.some(([from, to]) => from.toLowerCase() === to.toLowerCase());
  const sentences = fixes.map(([from, to]) => `“${from}”应写成“${to}”`);
  if (dups.length) sentences.push(`修饰键${dups.map((d) => `“${d}”`).join("")}${dups.length > 1 ? "各" : ""}写了两次，每个只写一次`);
  return {
    error: fixes.length ? `Unknown key name: ${fixes[0][0]}` : `Duplicate modifier: ${dups[0]}`,
    hint: `键名写法不对${caseOnly ? "（区分大小写）" : ""}：${sentences.join("，")}。`,
    action: `ma-browser press ${shellArg(correct)}`,
  };
}

/** Split "Control+Shift+Tab" into modifiers and the main key ("Control++" presses "+"). */
export function parseKeyCombo(keyString: string): { key: string; modifiers: string[] } {
  const modifiers: string[] = [];
  let rest = keyString;
  for (;;) {
    const i = rest.indexOf("+");
    if (i <= 0 || i === rest.length - 1) break;
    modifiers.push(rest.slice(0, i));
    rest = rest.slice(i + 1);
  }
  return { key: rest, modifiers };
}

/** Check a key string; returns why it is wrong and the correct spelling, or null. */
export function keyComboProblem(keyString: string): KeyPressError | null {
  if (!keyString) return MISSING;
  const { key, modifiers } = parseKeyCombo(keyString);
  return comboProblem(key, modifiers);
}

export interface KeyEvent {
  type: "keyDown" | "rawKeyDown" | "keyUp";
  key: string;
  code: string;
  windowsVirtualKeyCode: number;
  nativeVirtualKeyCode: number;
  modifiers: number;
  location?: number;
  text?: string;
  unmodifiedText?: string;
  commands?: string[];
}

/**
 * The Input.dispatchKeyEvent params for one press: modifiers down in order, the
 * key down and up, modifiers up in reverse; or what is wrong with the names.
 */
export function keyPressPlan(key: string, modifiers: string[] = []): KeyEvent[] | KeyPressError {
  if (!key) return MISSING;
  const problem = comboProblem(key, modifiers);
  if (problem) return problem;
  // Any other single character (such as 中 or é) is typed as text.
  const def = KEYS.get(key) ?? { key, code: "", keyCode: 0, text: key };

  const mods = modifiers as ModifierName[];
  let bits = 0;
  const events: KeyEvent[] = [];
  const event = (type: KeyEvent["type"], d: KeyDef, extra: Partial<KeyEvent> = {}): KeyEvent => ({
    type, key: d.key, code: d.code, windowsVirtualKeyCode: d.keyCode, nativeVirtualKeyCode: d.keyCode, modifiers: bits,
    ...(d.location ? { location: d.location } : {}), ...extra,
  });
  // Like a real keyboard: a modifier's keydown already carries its own bit, its keyup no longer does.
  for (const m of mods) {
    bits |= MODIFIER_BIT[m];
    events.push(event("rawKeyDown", KEYS.get(m)!));
  }
  const ownBit = isModifier(def.key) ? MODIFIER_BIT[def.key as ModifierName] : 0;
  bits |= ownBit;

  const shifted = mods.includes("Shift") && def.shiftKey ? { ...def, key: def.shiftKey, text: def.text && def.shiftKey } : def;
  const shortcut = mods.includes("Control") || mods.includes("Meta") || mods.includes("Alt");
  const text = shortcut ? undefined : shifted.text;
  const command = mods.includes("Control") || mods.includes("Meta") ? EDIT_COMMANDS[def.key.toLowerCase()] : undefined;
  // A key that types text sends keyDown with it (the browser fires keypress/input);
  // other keys send rawKeyDown, which runs the default action (delete, submit, move).
  events.push(event(text ? "keyDown" : "rawKeyDown", shifted, {
    ...(text ? { text, unmodifiedText: text } : {}),
    ...(command && !mods.includes("Shift") && !mods.includes("Alt") ? { commands: [command] } : {}),
  }));
  bits &= ~ownBit;
  events.push(event("keyUp", shifted));
  for (const m of [...mods].reverse()) {
    bits &= ~MODIFIER_BIT[m];
    events.push(event("keyUp", KEYS.get(m)!));
  }
  return events;
}
