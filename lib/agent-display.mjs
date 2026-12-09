/**
 * Agent display setting: which monitor (if any) agent windows go to, shared by every engine
 * (FastWinCUA native + web engines, and the cua-driver proxy).
 *
 * Default (nothing configured): NO second-screen assumptions. Windows open where Windows puts them
 * (still launched without activation), nothing is moved, and real-mouse `burst` input is allowed on
 * whichever single monitor holds the target window (it is still gated on user idle + unoccluded).
 *
 * Opt in per machine with either:
 *   - env FASTWINCUA_AGENT_DISPLAY=DISPLAY5            (monitor device name; "none" disables)
 *   - env FASTWINCUA_PARK_FRAME=-1100,0,1050,1500      (x,y,width,height in physical/virtual-screen px; "none" disables)
 *   (To simulate a single-screen PC: FASTWINCUA_AGENT_DISPLAY=none FASTWINCUA_PARK_FRAME=none.)
 *   - file %USERPROFILE%\.fastwincua\config.json:
 *       { "agent_display": "DISPLAY5", "park_frame": { "x": -1100, "y": 0, "width": 1050, "height": 1500 } }
 * Env wins over the file.
 *
 * agent_display: burst input / BitBlt capture are restricted to this monitor; native win_open parks
 *                windows there (in park_frame, else the monitor's work area).
 * park_frame:    exact frame for parked windows. The isolated browser and the cua-driver proxy park ONLY
 *                when this is set. Setting it without agent_display enables parking only.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const CONFIG_PATH = path.join(os.homedir(), ".fastwincua", "config.json");

function normaliseDevice(name) {
  if (name == null) return null;
  const s = String(name).trim();
  if (!s || /^(none|off|false|0)$/i.test(s)) return null;
  const bare = s.replace(/^\\\\\.\\/, "").toUpperCase();
  if (!/^DISPLAY\d+$/.test(bare)) return null;
  return bare; // e.g. "DISPLAY5" (callers needing the Win32 form use `\\.\${device}`)
}

function parseFrame(v) {
  if (v == null) return null;
  let o = v;
  if (typeof v === "string") {
    const parts = v.split(",").map((n) => Number(n.trim()));
    if (parts.length !== 4) return null;
    o = { x: parts[0], y: parts[1], width: parts[2], height: parts[3] };
  }
  const f = { x: Number(o.x), y: Number(o.y), width: Number(o.width), height: Number(o.height) };
  if (![f.x, f.y, f.width, f.height].every(Number.isFinite) || f.width < 200 || f.height < 200) return null;
  return { x: Math.round(f.x), y: Math.round(f.y), width: Math.round(f.width), height: Math.round(f.height) };
}

let cached = null;

/** @returns {{ device: string|null, frame: {x:number,y:number,width:number,height:number}|null, park: boolean, source: string, warnings: string[] }} */
export function loadAgentDisplay({ reload = false } = {}) {
  if (cached && !reload) return cached;
  const warnings = [];
  let file = {};
  try {
    if (fs.existsSync(CONFIG_PATH)) file = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8")) || {};
  } catch (e) {
    warnings.push(`Ignoring unreadable ${CONFIG_PATH}: ${e.message}`);
  }
  const envDev = process.env.FASTWINCUA_AGENT_DISPLAY;
  const envFrame = process.env.FASTWINCUA_PARK_FRAME;
  const rawDev = envDev !== undefined ? envDev : file.agent_display;
  const rawFrame = envFrame !== undefined ? envFrame : file.park_frame;
  const device = normaliseDevice(rawDev);
  if (rawDev != null && String(rawDev).trim() && !/^(none|off|false|0)$/i.test(String(rawDev).trim()) && !device)
    warnings.push(`agent_display '${rawDev}' is not a DISPLAYn name; ignoring it`);
  const frameOff = typeof rawFrame === "string" && /^(none|off|false|0|)$/i.test(rawFrame.trim());
  const frame = frameOff ? null : parseFrame(rawFrame);
  if (rawFrame != null && !frameOff && !frame) warnings.push(`park_frame '${JSON.stringify(rawFrame)}' is invalid; ignoring it`);
  const source = envDev !== undefined || envFrame !== undefined ? "env" : Object.keys(file).length ? "file" : "default";
  cached = { device, frame, park: Boolean(device || frame), source, warnings };
  return cached;
}

/** Env vars to pass to child processes (e.g. the native worker) so they see the same setting. */
export function agentDisplayEnv() {
  const a = loadAgentDisplay();
  return {
    FASTWINCUA_AGENT_DISPLAY: a.device || "none",
    ...(a.frame ? { FASTWINCUA_PARK_FRAME: `${a.frame.x},${a.frame.y},${a.frame.width},${a.frame.height}` } : {}),
  };
}

/** One line for tool instructions / descriptions. */
export function agentDisplaySummary() {
  const a = loadAgentDisplay();
  if (!a.park) return "Windows open where Windows places them (no monitor is assumed); nothing is moved unless you call set_frame.";
  const where = a.device ? `monitor ${a.device}` : "the configured frame";
  const fr = a.frame ? ` at x=${a.frame.x}, y=${a.frame.y}, w=${a.frame.width}, h=${a.frame.height}` : "";
  const browser = a.frame ? "" : " Browser windows are not parked (no park_frame).";
  return `Agent windows are parked on ${where}${fr} (machine setting).${browser}`;
}
