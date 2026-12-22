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

function badName(name: string, whole: string, isModifier: boolean): KeyPressError {
  const lower = name.toLowerCase();
  const fixed = isModifier
    ? MODIFIER_NAMES.find((m) => m.toLowerCase() === lower) ?? (ALIASES[lower] && (MODIFIER_NAMES as readonly string[]).includes(ALIASES[lower]) ? ALIASES[lower] : undefined)
    : [...KEYS.keys()].find((k) => k.length > 1 && k.toLowerCase() === lower) ?? ALIASES[lower];
  if (fixed) {
    const correct = whole.split(name).join(fixed);
    const why = fixed.toLowerCase() === lower ? "键名区分大小写，" : "";
    return { error: `Unknown key name: ${name}`, hint: `${why}“${name}”应写成“${fixed}”。`, action: `ma-browser press ${correct}` };
  }
  return isModifier
    ? { error: `Unknown modifier: ${name}`, hint: `修饰键只能写 Control、Alt、Shift、Meta，例如 Control+a、Shift+Tab。`, action: "ma-browser --help" }
    : { error: `Unknown key name: ${name}`, hint: COMMON, action: "ma-browser --help" };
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
  if (!keyString) return { error: "Missing argument: key", hint: COMMON, action: "ma-browser press Enter" };
  const { key, modifiers } = parseKeyCombo(keyString);
  const plan = keyPressPlan(key, modifiers, keyString);
  return Array.isArray(plan) ? null : plan;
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
export function keyPressPlan(key: string, modifiers: string[] = [], whole = [...modifiers, key].join("+")): KeyEvent[] | KeyPressError {
  if (!key) return { error: "Missing argument: key", hint: COMMON, action: "ma-browser press Enter" };
  for (const m of modifiers) if (!(MODIFIER_NAMES as readonly string[]).includes(m)) return badName(m, whole, true);
  let def = KEYS.get(key);
  // Any other single character (such as 中 or é) is typed as text.
  if (!def && [...key].length === 1) def = { key, code: "", keyCode: 0, text: key };
  if (!def) return badName(key, whole, false);

  const mods = modifiers as ModifierName[];
  let bits = 0;
  const events: KeyEvent[] = [];
  const event = (type: KeyEvent["type"], d: KeyDef, extra: Partial<KeyEvent> = {}): KeyEvent => ({
    type, key: d.key, code: d.code, windowsVirtualKeyCode: d.keyCode, nativeVirtualKeyCode: d.keyCode, modifiers: bits,
    ...(d.location ? { location: d.location } : {}), ...extra,
  });
  for (const m of mods) {
    bits |= MODIFIER_BIT[m];
    events.push(event("rawKeyDown", KEYS.get(m)!));
  }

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
  events.push(event("keyUp", shifted));
  for (const m of [...mods].reverse()) {
    bits &= ~MODIFIER_BIT[m];
    events.push(event("keyUp", KEYS.get(m)!));
  }
  return events;
}
