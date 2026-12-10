/**
 * Shared window-placement settings for every engine (FastWinCUA native + web engines, and the cua-driver proxy).
 *
 * No monitor is configured anywhere. Windows open where Windows puts them (still launched without activation) and
 * nothing is moved. A caller that wants a window on a given screen passes `monitor` per call (win_open / web_open):
 * a device name from win_list `monitors` (e.g. "DISPLAY2") or "primary". The preference lives in the user's own
 * agent skills / AGENTS.md, not in code. Old `agent_display` / `park_frame` keys (env or config file) are ignored.
 *
 * Settings still read (env wins over %USERPROFILE%\.fastwincua\config.json):
 * park_slots:     (env FASTWINCUA_PARK_SLOTS, default 2, 1-8) swarm plan step 4: the requested monitor's work area is
 *                 cut into this many horizontal bands. Agent A{n} always lands in band (n-1) % park_slots; a process
 *                 with no agent label (benches, helpers) in the last band. 1 = the whole work area.
 * cursor_overlay: (env FASTWINCUA_CURSOR_OVERLAY, default true) swarm plan step 5: each agent worker draws a labelled,
 *                 click-through, capture-excluded marker at its act points. false/0/off for benchmarks.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const CONFIG_PATH = path.join(os.homedir(), ".fastwincua", "config.json");

/** The one line tool descriptions and server instructions use (static: no machine setting). */
export const PLACEMENT_HINT =
  "Windows open where Windows places them; pass monitor:'DISPLAYn' (see win_list monitors) to open on a given screen.";

/** cursor_overlay (swarm plan step 5): env FASTWINCUA_CURSOR_OVERLAY wins over the file; default on. */
export function parseCursorOverlay(envValue, fileValue) {
  const raw = envValue !== undefined && String(envValue).trim() !== "" ? envValue : fileValue;
  if (raw == null) return true;
  if (raw === false) return false;
  return !/^(0|false|off|no|none)$/i.test(String(raw).trim());
}

let cached = null;

/** @returns {{ park_slots: number, cursor_overlay: boolean, source: string, warnings: string[] }} */
export function loadAgentDisplay({ reload = false } = {}) {
  if (cached && !reload) return cached;
  const warnings = [];
  let file = {};
  try {
    if (fs.existsSync(CONFIG_PATH)) file = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8")) || {};
  } catch (e) {
    warnings.push(`Ignoring unreadable ${CONFIG_PATH}: ${e.message}`);
  }
  const envSlots = process.env.FASTWINCUA_PARK_SLOTS;
  const rawSlots = envSlots !== undefined ? envSlots : file.park_slots;
  const slotsNum = rawSlots == null || String(rawSlots).trim() === "" ? 2 : Number(rawSlots);
  const park_slots = Number.isInteger(slotsNum) && slotsNum >= 1 && slotsNum <= 8 ? slotsNum : 2;
  if (park_slots !== slotsNum) warnings.push(`park_slots '${rawSlots}' is not an integer 1-8; using 2`);
  const cursor_overlay = parseCursorOverlay(process.env.FASTWINCUA_CURSOR_OVERLAY, file.cursor_overlay);
  const source = envSlots !== undefined ? "env" : Object.keys(file).length ? "file" : "default";
  cached = { park_slots, cursor_overlay, source, warnings };
  return cached;
}

/** Env vars to pass to child processes (e.g. the native worker) so they see the same setting. */
export function agentDisplayEnv() {
  const a = loadAgentDisplay();
  return { FASTWINCUA_CURSOR_OVERLAY: a.cursor_overlay ? "1" : "0" };
}

// --- Park slots (swarm plan step 4): one band of the requested monitor's work area per agent label. ---

const labelNum = (label) => {
  const m = /^A([1-9][0-9]?)$/.exec(String(label ?? ""));
  return m ? Number(m[1]) : 0;
};

/** Slots actually used: capped so each band is at least 200 px tall. */
export function effectiveSlots(frame, slots) {
  if (!frame) return 1;
  return Math.max(1, Math.min(slots, Math.floor(frame.height / 200)));
}

/** 0-based slot for an agent label; no label (not an agent) = the last slot. */
export function parkSlotOf(label, slots) {
  if (slots <= 1) return 0;
  const n = labelNum(label);
  return n > 0 ? (n - 1) % slots : slots - 1;
}

/** Band `slot` of `slots` horizontal bands of `frame` (the last band takes the rounding remainder). */
export function sliceFrame(frame, slot, slots) {
  if (!frame || slots <= 1) return frame;
  const band = Math.floor(frame.height / slots);
  const y = frame.y + slot * band;
  return { x: frame.x, y, width: frame.width, height: slot === slots - 1 ? frame.y + frame.height - y : band };
}

// This process's agent label, as its worker reported it in the startup ping (fastwincua-mcp only).
let reportedLabel = null;

/** Record the worker's ping label (null = not an agent worker). */
export function setAgentLabel(label = null) {
  reportedLabel = label || null;
}

/** This process's park setting: its label (the worker's report unless one is passed) and park_slots. */
export function agentPark({ label } = {}) {
  const a = loadAgentDisplay();
  return { ...a, label: label !== undefined ? label : reportedLabel };
}

/** "DISPLAY2" / "\\.\display2" / "primary" -> normalised, or null when it is not a monitor name. */
export function normaliseMonitor(name) {
  const s = String(name ?? "").trim();
  if (/^primary$/i.test(s)) return "primary";
  const bare = s.replace(/^\\\\\.\\/, "").toUpperCase();
  return /^DISPLAY\d+$/.test(bare) ? bare : null;
}

const rectOf = (r) => (r ? { x: r.x, y: r.y, width: r.width, height: r.height } : null);

/**
 * This agent's slice of `name`'s work area. `monitors` is win_list's `monitors` ([{device, work_area, primary}]).
 * -> { ok:true, device, frame, slot, slots, label, shared } or { ok:false, code:"unknown_monitor", error }.
 * `shared`: a label number above the slot count shares its band with a lower label (park_slot_shared warning).
 */
export function monitorSlice(monitors, name, { label = null, park_slots = 2 } = {}) {
  const list = Array.isArray(monitors) ? monitors : [];
  const want = normaliseMonitor(name);
  const mon = want === "primary" ? list.find((m) => m.primary) : want ? list.find((m) => String(m.device).toUpperCase() === want) : null;
  const work = rectOf(mon?.work_area || mon?.bounds);
  if (!mon || !work) {
    const names = list.map((m) => `${m.device}${m.primary ? " (primary)" : ""}`).join(", ") || "none reported";
    return { ok: false, code: "unknown_monitor", error: `Monitor '${name}' is not connected. Monitors: ${names}. Pass one of these or 'primary', or omit monitor.` };
  }
  const slots = effectiveSlots(work, park_slots);
  const slot = parkSlotOf(label, slots);
  return { ok: true, device: mon.device, frame: sliceFrame(work, slot, slots), slot, slots, label, shared: slots > 1 && labelNum(label) > slots };
}

/** The park_slot_shared warning text, or null. */
export function parkSlotSharedWarning(p) {
  if (!p?.shared) return null;
  return `park_slot_shared: agent ${p.label} shares park slot ${p.slot + 1} of ${p.slots} with a lower-numbered agent; a burst on a covered window is refused as occluded unless you pass raise:true.`;
}

/** First non-primary monitor's device, else "primary" (live tests and benches pick their monitor this way). */
export function pickTestMonitor(monitors) {
  const list = Array.isArray(monitors) ? monitors : [];
  return list.find((m) => !m.primary)?.device || "primary";
}
