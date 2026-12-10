// Keys for web_act `press` (split out of cdp-client.mjs, refactor plan 2026-12-10 step 3).

export const given = (v) => v !== undefined && v !== null && v !== "";


// ---------------------------------------------------------------------------------------------
// Keys for web_act `press`: CDP needs a code, virtual key and (for printable keys) text to fire native behaviour.
// ---------------------------------------------------------------------------------------------

export const KEY_MAP = {
  enter: { key: "Enter", code: "Enter", vk: 13, text: "\r" },
  return: { key: "Enter", code: "Enter", vk: 13, text: "\r" },
  tab: { key: "Tab", code: "Tab", vk: 9 },
  escape: { key: "Escape", code: "Escape", vk: 27 },
  esc: { key: "Escape", code: "Escape", vk: 27 },
  backspace: { key: "Backspace", code: "Backspace", vk: 8 },
  delete: { key: "Delete", code: "Delete", vk: 46 },
  del: { key: "Delete", code: "Delete", vk: 46 },
  insert: { key: "Insert", code: "Insert", vk: 45 },
  space: { key: " ", code: "Space", vk: 32, text: " " },
  arrowup: { key: "ArrowUp", code: "ArrowUp", vk: 38 },
  up: { key: "ArrowUp", code: "ArrowUp", vk: 38 },
  arrowdown: { key: "ArrowDown", code: "ArrowDown", vk: 40 },
  down: { key: "ArrowDown", code: "ArrowDown", vk: 40 },
  arrowleft: { key: "ArrowLeft", code: "ArrowLeft", vk: 37 },
  left: { key: "ArrowLeft", code: "ArrowLeft", vk: 37 },
  arrowright: { key: "ArrowRight", code: "ArrowRight", vk: 39 },
  right: { key: "ArrowRight", code: "ArrowRight", vk: 39 },
  pageup: { key: "PageUp", code: "PageUp", vk: 33 },
  pagedown: { key: "PageDown", code: "PageDown", vk: 34 },
  home: { key: "Home", code: "Home", vk: 36 },
  end: { key: "End", code: "End", vk: 35 },
};

export const PUNCT_KEYS = {
  "-": { code: "Minus", vk: 189 },
  "=": { code: "Equal", vk: 187 },
  ",": { code: "Comma", vk: 188 },
  ".": { code: "Period", vk: 190 },
  "/": { code: "Slash", vk: 191 },
  ";": { code: "Semicolon", vk: 186 },
  "'": { code: "Quote", vk: 222 },
  "[": { code: "BracketLeft", vk: 219 },
  "]": { code: "BracketRight", vk: 221 },
  "\\": { code: "Backslash", vk: 220 },
  "`": { code: "Backquote", vk: 192 },
};

// CDP `modifiers` bitmask.
export const MOD_ALT = 1;
export const MOD_CTRL = 2;
export const MOD_META = 4;
export const MOD_SHIFT = 8;
export const MOD_BITS = { alt: MOD_ALT, option: MOD_ALT, ctrl: MOD_CTRL, control: MOD_CTRL, meta: MOD_META, cmd: MOD_META, command: MOD_META, win: MOD_META, super: MOD_META, shift: MOD_SHIFT };
export const MOD_NAMES = [[MOD_CTRL, "Ctrl"], [MOD_ALT, "Alt"], [MOD_SHIFT, "Shift"], [MOD_META, "Meta"]];
export const MOUSE_BUTTONS = { left: 1, right: 2, middle: 4 };
export const SUPPORTED_KEYS =
  "Enter, Tab, Escape, Backspace, Delete, Insert, Space, arrows, PageUp/Down, Home, End, F1-F12, a-z, 0-9, punctuation, with Ctrl/Alt/Shift/Meta chords like Ctrl+A or Shift+Tab";

export function parseModifiers(value) {
  if (!given(value)) return { mods: 0 };
  const parts = Array.isArray(value) ? value : String(value).split("+");
  let mods = 0;
  for (const p of parts) {
    const bit = MOD_BITS[String(p).trim().toLowerCase()];
    if (!bit) return { error: `unknown modifier '${p}' (use Ctrl, Alt, Shift, Meta)` };
    mods |= bit;
  }
  return { mods };
}

// "Enter", "Ctrl+A", "Ctrl+Shift+Z", "Shift+Tab", "F5", "a", "7" -> { mods, k, label } or { error }.
export function parseKeyChord(name) {
  const raw = String(name ?? "").trim();
  const unsupported = { error: `Unsupported key '${raw}'. Supported: ${SUPPORTED_KEYS}` };
  if (!raw) return unsupported;
  let parts;
  if (raw === "+") parts = ["+"];
  else if (raw.endsWith("++")) parts = [...raw.slice(0, -2).split("+"), "+"];
  else parts = raw.split("+");
  parts = parts.map((p) => p.trim());
  const keyName = parts.pop();
  if (!keyName) return unsupported;
  let mods = 0;
  for (const p of parts) {
    const bit = MOD_BITS[p.toLowerCase()];
    if (!bit) return unsupported;
    mods |= bit;
  }

  const lower = keyName.toLowerCase();
  let k = KEY_MAP[lower] || null;
  let fn;
  if (!k && (fn = /^f(\d{1,2})$/.exec(lower)) && Number(fn[1]) >= 1 && Number(fn[1]) <= 12) {
    k = { key: `F${Number(fn[1])}`, code: `F${Number(fn[1])}`, vk: 111 + Number(fn[1]) };
  }
  if (!k && /^[a-z]$/.test(lower)) {
    const ch = mods & MOD_SHIFT ? lower.toUpperCase() : lower;
    k = { key: ch, code: `Key${lower.toUpperCase()}`, vk: lower.toUpperCase().charCodeAt(0), text: ch };
  }
  if (!k && /^[0-9]$/.test(lower)) {
    k = { key: lower, code: `Digit${lower}`, vk: 48 + Number(lower), ...(mods & MOD_SHIFT ? {} : { text: lower }) };
  }
  if (!k && keyName === "+") k = { key: "+", code: "Equal", vk: 187, text: "+" };
  if (!k && PUNCT_KEYS[keyName]) k = { key: keyName, ...PUNCT_KEYS[keyName], ...(mods & MOD_SHIFT ? {} : { text: keyName }) };
  if (!k) return unsupported;

  const pretty = k.key === " " ? "Space" : k.key.length === 1 ? k.key.toUpperCase() : k.key;
  const label = mods ? [...MOD_NAMES.filter(([bit]) => mods & bit).map(([, n]) => n), pretty].join("+") : k.key === " " ? "Space" : k.key;
  return { mods, k, label, lower };
}

// Ctrl+C / Ctrl+X / Ctrl+V (and the Insert/Delete variants) go through the user's real system clipboard.
export function isClipboardChord({ mods, lower }) {
  if (mods & MOD_CTRL && !(mods & MOD_ALT) && ["c", "x", "v"].includes(lower)) return true;
  if (lower === "insert" && mods & (MOD_CTRL | MOD_SHIFT)) return true;
  return lower === "delete" && mods === MOD_SHIFT;
}
