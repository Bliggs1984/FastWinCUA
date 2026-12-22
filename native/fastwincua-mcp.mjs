#!/usr/bin/env node
/**
 * FastWinCUA (Track B) — Custom lean Windows-native MCP server (~11 KB total schema).
 *
 * Zero external dependencies, zero proxy needed, zero login tasks, $0 API cost.
 * Combines:
 * - Persistent native C# Win32 + UIAutomation worker (`fastwincua-win.exe`, ~10-40ms/call)
 *   for ANY Windows desktop app (Notepad, Calculator, Settings, DaVinci Resolve, Explorer, Electron).
 * - Dedicated isolated background Edge/Chrome CDP engine (`cdp-client.mjs`) (true zero focus steal, ~15-40ms DOM
 *   reads/actions, never touches personal Edge cookies).
 * - No monitor is assumed: windows open where Windows places them unless a call passes `monitor` (win_open/web_open).
 * - Unified `run_batch` tool chaining desktop apps + browser tabs in ONE call with `$0.field` piping.
 */

import { createInterface } from "node:readline";
import { WinWorker } from "../lib/win-worker.mjs";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { IsolatedBrowser } from "./cdp-client.mjs";
import { workerSourceHash } from "./build-stamp.mjs";
import { loadAgentDisplay, agentDisplayEnv, PLACEMENT_HINT, agentPark, setAgentLabel, monitorSlice } from "../lib/agent-display.mjs";
import { createWinOpen } from "./win-open.mjs";
import { OwnedWindows, writeRecord, readRecords, scopeDecision, scopeRefusal } from "../lib/agent-registry.mjs";
// import.meta.main is Node 22.18+/24.2+; on older Node compare the entry script path instead.
const IS_MAIN = import.meta.main ?? (Boolean(process.argv[1]) && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url));
if (IS_MAIN) for (const w of loadAgentDisplay().warnings || []) console.error(`[fastwincua] agent display config: ${w}`);

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WORKER_EXE = path.join(__dirname, "fastwincua-win.exe");
const PERF_LOG_PATH = path.resolve(__dirname, "..", "logs", "fastwincua-perf.jsonl");
const MAX_PERF_LOG_BYTES = 2 * 1024 * 1024;

const SERVER_INSTRUCTIONS = [
  "FastWinCUA: DEFAULT fast computer use on this PC. Background Windows UIA + an isolated, signed-out browser over CDP. $0.",
  `- ${PLACEMENT_HINT} Results report focus_changed; it should be false.`,
  "- DESKTOP APP: `win_open({app:'notepad'})` returns hwnd + stable UIA rows `[N]`. Act with `win_act({hwnd, steps:[{action:'invoke', token:'s3:12'}]})` (supports invoke, set_value, toggle, select, expand, collapse, set_range, click_bg, double_click_bg, right_click_bg, type_bg, key_bg, scroll_bg, menu, wait_for, wait_stable, set_frame, close). For visual apps use `win_screenshot` once, then steps with `coord_space:'screenshot'`: `win_act` replies with an after picture whenever steps used picture coordinates or the UI tree can't show the result. Take the next coordinates from that picture; don't call `win_screenshot` again.",
  "- Every input step reports `effect` (changed/no_change/unknown); `suspected_noop:true` means a step showed no visible change (app still loading? wrong spot?): look before repeating it. Refusals carry `code`, `covering` windows and `next` fixes (a clear `set_frame` rect, `raise:true`). A burst left-click hands focus back, which can close a menu/dropdown it opened: open those with invoke/expand/menu. `delay_ms` is a maximum: after a step that visibly worked it ends once the window is still. To wait for something slower (a load, a server), use `wait_for`.",
  "- WEB PAGE: `web_open({url, include_elements:true})` opens & returns text + interactive elements (`ref:'w1:3'`) in ONE call. Act with `web_act({steps:[{action:'type', ref:'w1:3', text:'x'}, {action:'press', key:'Enter'}]})` (returns compact `observed` state by default; supports click, double_click, right_click, hover, drag, type, press with Ctrl/Shift/Alt chords, select, upload, scroll, dialog, wait_for, navigate, back, forward, reload). Use `web_read({include_screenshot:true})` for visual/canvas pages.",
  "- The isolated browser is NOT logged in to anything. If the user says to use their open/logged-in browser, use cua-driver `fast_web_open` instead.",
  "- MULTI-STEP: `run_batch({calls:[{tool:'win_open', args:{app:'calc'}}, {tool:'win_act', args:{hwnd:'$0.hwnd', steps:[...]}}]})` chains win_*/web_* tools in ONE call with `$0.field` piping.",
].join("\n");

const WIN_STEP = {
  type: "object",
  required: ["action"],
  properties: {
    action: {
      type: "string",
      enum: [
        "invoke", "set_value", "toggle", "select", "expand", "collapse", "set_range",
        "click_bg", "double_click_bg", "right_click_bg", "drag_bg", "type_bg", "key_bg", "scroll_bg",
        "menu", "wait_for", "wait_stable", "set_frame", "close",
      ],
    },
    token: { type: "string", description: "Row 's3:12' from win_tree/win_open (or bare '12')" },
    value: { type: "string", description: "set_value/set_range value" },
    text: { type: "string", description: "type_bg text" },
    key: { type: "string", description: "key_bg: Enter, Esc, Tab, Backspace, Delete, Space, arrows, Home/End, PageUp/Down, F1-F12, a-z, 0-9" },
    x: { type: "integer" },
    y: { type: "integer" },
    width: { type: "integer", description: "set_frame needs x/y/width/height" },
    height: { type: "integer" },
    to_x: { type: "integer", description: "drag_bg end x" },
    to_y: { type: "integer", description: "drag_bg end y" },
    points: { type: "array", items: { type: "array", items: { type: "integer" } }, description: "drag_bg polyline [[x,y],...]" },
    steps: { type: "integer", description: "drag_bg steps per segment" },
    burst: { type: "boolean", description: "click/drag: real mouse for Start/taskbar, WinUI3/GPU canvases (unoccluded, one monitor); restores cursor+focus; drag_bg default auto, false=bg only" },
    raise: { type: "boolean", description: "burst: lift above normal windows, no activation; z-order restored" },
    coord_space: { type: "string", enum: ["window", "screenshot"], description: "'screenshot' = pixels of this window's latest picture" },
    direction: { type: "string", enum: ["up", "down"] },
    amount: { type: "integer" },
    menu_path: { type: "array", items: { type: "string" }, description: "Menu path (any app), e.g. ['File','Save']" },
    query: { type: "string", description: "wait_for UIA substring (`a|b`)" },
    timeout_ms: { type: "integer", description: "wait_for/wait_stable ms (max 8000)" },
    delay_ms: { type: "integer", description: "Max pause, ends once still" },
  },
};

const WEB_STEP = {
  type: "object",
  required: ["action"],
  properties: {
    action: {
      type: "string",
      enum: [
        "click", "double_click", "right_click", "hover", "drag", "type", "press",
        "select", "upload", "scroll", "dialog", "wait_for", "navigate", "back", "forward", "reload",
      ],
    },
    ref: { type: "string", description: "Snapshot ref from web_read/web_open, e.g. 'w2:14'" },
    index: { type: "integer", description: "Element index from latest web_read" },
    text_match: { type: "string", description: "Visible label/placeholder text (or wait_for text)" },
    selector: { type: "string", description: "CSS selector" },
    x: { type: "number" },
    y: { type: "number" },
    to_ref: { type: "string", description: "drag target ref" },
    to_index: { type: "integer", description: "drag target index" },
    to_selector: { type: "string", description: "drag target selector" },
    to_text_match: { type: "string", description: "drag target text" },
    to_x: { type: "number" },
    to_y: { type: "number" },
    button: { type: "string", enum: ["left", "right", "middle"] },
    click_count: { type: "integer" },
    modifiers: { type: "array", items: { type: "string" } },
    text: { type: "string", description: "type text" },
    clear: { type: "boolean", description: "type: clear field first (React/Vue safe)" },
    force: { type: "boolean", description: "click: bypass covered check" },
    key: { type: "string", description: "press key or chord (e.g. 'Enter', 'Ctrl+A', 'Shift+Tab')" },
    allow_clipboard: { type: "boolean", description: "press: allow Ctrl+C/X/V clipboard chords" },
    value: { type: "string", description: "select option value" },
    label: { type: "string", description: "select option visible text" },
    add: { type: "boolean", description: "select: keep existing multi-select options" },
    files: { type: "array", items: { type: "string" }, description: "upload absolute file paths" },
    decision: { type: "string", enum: ["accept", "dismiss"], description: "dialog action" },
    prompt_text: { type: "string", description: "dialog prompt text" },
    delta_x: { type: "number" },
    delta_y: { type: "number", description: "scroll pixels (default 600)" },
    url: { type: "string", description: "navigate full http(s) URL" },
    hard: { type: "boolean", description: "reload: bypass cache" },
    timeout_ms: { type: "integer" },
    delay_ms: { type: "integer" },
  },
};

const TOOLS = [
  {
    name: "win_list",
    description: "List visible windows (hwnd, pid, exe, title, monitor, responding, bounds) + `monitors` [{device, bounds, work_area, scale, primary}] (~10ms).",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        app: { type: "string", description: "Optional exe or title substring filter" },
        pid: { type: "integer", description: "Optional process ID filter" },
        include_minimized: { type: "boolean", description: "Include minimized windows (default false)" },
      },
    },
  },
  {
    name: "win_open",
    description: "1-call find or background-launch any desktop app and return its lean UIA tree `[N]`. Reports focus_changed and placement_ok.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["app"],
      properties: {
        app: { type: "string", description: "Exe name, e.g. 'notepad' or 'calc' (Calculator)" },
        exe: { type: "string", description: "Full .exe path when not on PATH (e.g. Resolve)" },
        args: { type: "array", items: { type: "string" }, description: "Optional CLI arguments" },
        monitor: { type: "string", description: "win_list monitors device ('DISPLAY2') or 'primary': open in this agent's slot there (default: not moved)" },
        park_existing: { type: "boolean", description: "Also move a reused window to monitor (default false)" },
        reuse_existing: { type: "boolean", description: "Reuse a USER's window too (default false); win_act on it needs allow_user_window" },
        query: { type: "string", description: "Optional UIA substring filter (`a|b`)" },
        max_elements: { type: "integer", minimum: 10, maximum: 400, description: "Max UIA elements (default 150)" },
        max_depth: { type: "integer", minimum: 2, maximum: 20, description: "Max UIA depth (default 12)" },
        wait_ms: { type: "integer", minimum: 1000, maximum: 60000, description: "Max wait for first window (default 4000; raise for slow apps)" },
        watch_ms: { type: "integer", minimum: 0, maximum: 120000, description: "Guard focus/park late windows of this launch (default 3000)" },
      },
    },
  },
  {
    name: "win_tree",
    description: "Read an app's UIA tree as compact Markdown with stable `[N]` row IDs (`s1:N`, no screenshot). Use `query` (`a|b`) and `since:'latest'` for tiny diffs.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["hwnd"],
      properties: {
        hwnd: { type: "integer", description: "Window handle from win_list/win_open" },
        query: { type: "string", description: "Case-insensitive substring (`a|b`)" },
        since: { type: "string", description: "'latest' or prior snapshot_id for diff-only output" },
        max_elements: { type: "integer", minimum: 10, maximum: 500, description: "Cap elements (default 150)" },
        max_depth: { type: "integer", minimum: 2, maximum: 25, description: "Cap depth (default 12)" },
      },
    },
  },
  {
    name: "win_act",
    description: "Batch background desktop actions in ONE call; stops at first failure. Input steps report `effect`; adds `suspected_noop`, UIA diff and, for visual steps, an after picture.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["hwnd", "steps"],
      properties: {
        hwnd: { type: "integer", description: "Target window handle" },
        steps: { type: "array", description: "Ordered steps", items: WIN_STEP },
        allow_user_window: { type: "boolean", description: "Act on a window no agent opened (user asked)" },
        observe_diff: { type: "boolean", description: "UIA diff after last step (default true)" },
        observe_query: { type: "string", description: "Query filter for the diff" },
        observe_image: { type: "boolean", description: "After picture (default: if visual)" },
        verify: { type: "boolean", description: "Effect check per input step (default true)" },
      },
    },
  },
  {
    name: "win_screenshot",
    description: "Background PNG screenshot of any window (no focus steal), for steps with `coord_space:'screenshot'`. Not needed after a win_act with a picture.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["hwnd"],
      properties: {
        hwnd: { type: "integer", description: "Target window handle" },
        max_dim: { type: "integer", minimum: 256, maximum: 2048, description: "Max side px (default: as last time, or 1024)" },
        out_file: { type: "string", description: "Optional path to save PNG instead of inline image" },
      },
    },
  },
  {
    name: "web_open",
    description: "1-call open a URL in the isolated, signed-out background browser and return its text (<1ms local $0 triage). Pass `include_elements:true` to act immediately without a separate `web_read`.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["url"],
      properties: {
        url: { type: "string", description: "Full http(s) URL (deep-link filters in query params)" },
        tab_id: { type: "string", description: "Tab id returned by an earlier call (default: current tab)" },
        new_tab: { type: "boolean", description: "Open in a fresh tab (default false)" },
        max_wait_ms: { type: "integer", minimum: 500, maximum: 15000, description: "Max render settle ms (default 6000)" },
        min_chars: { type: "integer", minimum: 0, maximum: 5000, description: "Settle early threshold (default 250)" },
        max_chars: { type: "integer", minimum: 500, maximum: 24000, description: "Max text chars (default 12000)" },
        include_links: { type: "boolean", description: "Also return up to 40 structured {text, href} links" },
        include_elements: { type: "boolean", description: "Also return interactive elements + snapshot_id (default false)" },
        filter_goal: { type: "string", description: "Optional goal for <1ms local $0 chunk ranking" },
        monitor: { type: "string", description: "As win_open monitor" },
      },
    },
  },
  {
    name: "web_read",
    description: "Read the current isolated tab (pierces open Shadow DOM + same-origin iframes): text, optional links, interactive elements with snapshot `ref` (`w2:5`), and optional inline JPEG screenshot.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        tab_id: { type: "string", description: "Optional CDP tab id (defaults to active)" },
        max_chars: { type: "integer", minimum: 500, maximum: 24000, description: "Max text chars (default 12000)" },
        include_links: { type: "boolean", description: "Include structured links (default false)" },
        include_elements: { type: "boolean", description: "Include interactive elements (default true)" },
        include_screenshot: { type: "boolean", description: "Also capture inline JPEG screenshot at CSS-pixel scale (default false)" },
      },
    },
  },
  {
    name: "web_act",
    description: "Batch page actions in ONE call (click/double_click/right_click/hover/drag/type/press/select/upload/scroll/dialog/wait_for/navigate/back/forward/reload); stops on first failure. Returns compact `observed` state by default.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["steps"],
      properties: {
        tab_id: { type: "string", description: "Tab id (default: current tab)" },
        steps: { type: "array", description: "Ordered steps", items: WEB_STEP },
        observe: { type: "boolean", description: "Return compact post-action state (URL, title, text preview, top elements; default true)" },
        settle_ms: { type: "integer", description: "Optional settle wait before observed read" },
      },
    },
  },
  {
    name: "web_eval",
    description: "Run a JS expression inside the isolated CDP tab and return JSON (~15ms, background).",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["expression"],
      properties: {
        tab_id: { type: "string", description: "Optional CDP tab id" },
        expression: { type: "string", description: "JS expression returning JSON-serializable value" },
        timeout_ms: { type: "integer", description: "Eval timeout ms (default 10000)" },
      },
    },
  },
  {
    name: "run_batch",
    description: "Chain ANY mix of `win_*` and `web_*` tools in ONE call; stops on first error. Supports `$0.hwnd`, `$0.tab_id`, `$1.value` result piping between calls.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["calls"],
      properties: {
        calls: {
          type: "array",
          description: "Ordered calls [{tool, args}] (supports all win_* and web_* tools)",
          items: { type: "object" },
        },
      },
    },
  },
];

// Phase timing: the worker stamps its own timings under `_t`. Move them (plus the JS round trip and the
// time spent queued behind earlier worker calls) onto a non-enumerable `__t`, so they reach the perf log
// but never the JSON an agent reads. FASTWINCUA_TIMING=1 also puts per-step timing into win_act results.
const TIMING_IN_RESULTS = process.env.FASTWINCUA_TIMING === "1";
const r2 = (n) => Math.round(n * 100) / 100;
export function takeTiming(result, rtMs) {
  if (!result || typeof result !== "object") return result;
  const t = result._t && typeof result._t === "object" ? result._t : {};
  delete result._t;
  const rt = r2(rtMs);
  const timing = { ...t, rt, ...(typeof t.worker === "number" ? { queue: r2(Math.max(0, rt - t.worker)) } : {}) };
  Object.defineProperty(result, "__t", { value: timing, enumerable: false, configurable: true });
  return result;
}

// --- Persistent native C# Win32 + UIA worker (shared client: lib/win-worker.mjs) ---
// Build stamp check (plan step 3), off the critical path: the client queues a tiny ping first. A worker built
// from other source than native/fastwincua-win.cs logs stale_worker (verify-proxy makes it a hard fail).
function onWorkerStamp(info) {
  // Agent label (swarm plan step 1): the worker claimed it at start. A changed label (the old one was taken in a
  // restart gap) or a first start rewrites this agent's registry record, which also overwrites a dead owner's.
  if (info.agent) {
    agentLabel = info.agent;
    syncAgentRecord();
  }
  // Swarm plan step 4: the label picks this agent's slot of a requested monitor (win_open / web_open `monitor`).
  setAgentLabel(info.agent);
  const want = workerSourceHash(path.join(__dirname, "fastwincua-win.cs"));
  if (!want || info.source_hash === want) return;
  logPerf({ event: "stale_worker", exe_source_hash: info.source_hash, source_hash: want });
  process.stderr.write(`fastwincua: stale worker exe (built from ${info.source_hash || "unstamped source"}, source is ${want}); run native/build.ps1\n`);
}

function workerEnv() {
  const cleanEnv = { ...process.env };
  delete cleanEnv.ELECTRON_RUN_AS_NODE;
  // The label to ask for: ours from before a worker restart, else the FASTWINCUA_AGENT override (else lowest free).
  if (agentLabel) cleanEnv.FASTWINCUA_AGENT = agentLabel;
  return Object.assign(cleanEnv, agentDisplayEnv());
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// --warm-aumid: the long-lived worker builds its packaged-app AUMID cache and activation manager in the background.
// --agent: only this server's worker claims an agent label (the proxy, benches and one-shot helpers never do).
const winWorker = new WinWorker({ exe: WORKER_EXE, args: ["--warm-aumid", "--agent"], env: workerEnv, takeResult: takeTiming, onStamp: onWorkerStamp });
// This agent's label + park_slots. Waits for the worker's startup ping (immediate once it has answered), so a window
// is never put in another agent's slot (swarm plan step 4).
const getAgentPark = async () => { await winWorker.ready(); return agentPark(); };
// web_open `monitor`: this agent's slice of that monitor's work area ({ ok, frame } or a refusal).
async function monitorSliceFor(monitor) {
  const [agent, wl] = await Promise.all([getAgentPark(), winWorker.call("list_windows", { app: "\u0000none", include_monitors: true }, 5000, { soft: true })]);
  if (!wl?.ok) return { ok: false, code: "monitors_unavailable", error: `Could not list monitors: ${wl?.error || "worker unavailable"}` };
  return monitorSlice(wl.monitors, monitor, { label: agent.label, park_slots: agent.park_slots });
}
const browser = new IsolatedBrowser({
  winWorkerCall: (cmd, p) => winWorker.call(cmd, p, 5000, { soft: true }),
  // Swarm plan step 5: web pointer steps mark this agent's cursor overlay (fire-and-forget, no reply).
  winWorkerNotify: loadAgentDisplay().cursor_overlay ? (cmd, p) => winWorker.notify(cmd, p) : null,
  monitorSlice: monitorSliceFor,
});

// This agent's label (A1, A2, ...) once the worker's startup ping reports it; null until then.
let agentLabel = null;
// Map<hwnd, pid> for windows this session launched (reused by default; closable without allow_user_window).
// Every change rewrites this agent's registry record (%USERPROFILE%\.fastwincua\agents\A{n}.json).
const ownedHwnds = new OwnedWindows(() => syncAgentRecord());
function syncAgentRecord() {
  if (agentLabel) writeRecord({ label: agentLabel, ownedHwnds });
}

// Scope facts (swarm plan step 2): the other agents' records plus ONE worker `scope` call (sub-ms, no UIA) for
// the windows' root owners, resolved pids and which labels are live. { windows, records, live } or { error }.
async function scopeInfo(hwnds) {
  const records = readRecords({ exclude: agentLabel });
  const sc = await winWorker.call("scope", { hwnds, labels: records.map((r) => r.label) }, 3000, { soft: true })
    .catch((e) => ({ ok: false, error: e.message }));
  if (!sc?.ok || !Array.isArray(sc.windows)) return { error: sc?.error || "scope check unavailable" };
  return { windows: sc.windows, records: sc.self ? records.filter((r) => r.label !== sc.self) : records, live: new Set(sc.live || []), t: sc.__t };
}

// win_open's reuse_existing: hwnd -> scopeDecision (user windows allowed, so `verdict` tells them apart), or null
// when the check failed (win_open then reuses nothing: fail closed).
async function scopeWindows(wins) {
  const s = await scopeInfo(wins.map((w) => w.hwnd));
  if (s.error) return null;
  return new Map(s.windows.map((info) => [info.hwnd, scopeDecision({ info, ownedHwnds, records: s.records, live: s.live, allowUserWindow: true })]));
}

const winOpen = createWinOpen({ worker: winWorker, ownedHwnds, getAgent: getAgentPark, sleep, clockNow: () => performance.now(), scopeWindows });

// Cancelled MCP request IDs (skip queued mutations & abort between batch steps).
const cancelledIds = new Set();
function markCancelled(id) {
  if (id === undefined || id === null) return;
  cancelledIds.add(id);
  if (cancelledIds.size > 200) {
    const oldest = cancelledIds.values().next().value;
    cancelledIds.delete(oldest);
  }
}

function logPerf(entry) {
  try {
    fs.mkdirSync(path.dirname(PERF_LOG_PATH), { recursive: true });
    try {
      const st = fs.statSync(PERF_LOG_PATH);
      if (st.size > MAX_PERF_LOG_BYTES) {
        const oldPath = `${PERF_LOG_PATH}.old`;
        try { fs.unlinkSync(oldPath); } catch {}
        fs.renameSync(PERF_LOG_PATH, oldPath);
      }
    } catch {}
    fs.appendFileSync(PERF_LOG_PATH, JSON.stringify({ ts: new Date().toISOString(), ...entry }) + "\n");
  } catch {}
}

// Every step changes something except the two waits (swarm plan step 2: those need no scope check).
export function isMutatingStep(s) {
  const a = String(s?.action || "").toLowerCase();
  return a !== "wait_for" && a !== "wait_stable";
}

// The worker call for one win_act step. The checked values are spread LAST, so no step field can retarget the
// call (a step's own `hwnd` or `expect_pid` is overwritten; an undefined expect_pid is dropped from the JSON).
export function winStepCall(s, hwnd, expectPid, verify) {
  const action = String(s?.action || "").toLowerCase();
  if (action === "set_frame") return ["set_frame", { ...s, hwnd, expect_pid: expectPid }];
  if (action === "close") return ["close_window", { hwnd, expect_pid: expectPid }];
  return ["act", { ...s, hwnd, expect_pid: expectPid, verify: verify !== false && s?.verify !== false }];
}

// Pointer steps aimed at a point rather than a UIA row (x and y win over a token): the agent is working by sight.
const COORD_ACTIONS = new Set(["click_bg", "double_click_bg", "right_click_bg", "scroll_bg"]);
export function isVisualStep(s) {
  const a = String(s?.action || "").toLowerCase();
  if (a === "drag_bg" || s?.coord_space === "screenshot") return true;
  return COORD_ACTIONS.has(a) && (s.x ?? null) !== null && (s.y ?? null) !== null;
}

// Should this win_act reply carry an after picture? observe_image decides when given. Otherwise only when the text
// in the reply cannot show the result: visual steps ran, a change was seen only in pixels, or an input did nothing.
// `carried`: an earlier win_act of the same run_batch left its picture to this call. A call whose first step was
// refused by a safety gate (those carry a `code`) changed nothing, so the agent's last picture is still right.
export function wantsAfterImage({ observe_image, steps = [], results = [], carried = false }) {
  const ran = steps.slice(0, results.length);
  if (!ran.length) return false;
  if (typeof observe_image === "boolean") return observe_image;
  if (ran.some((s) => String(s?.action || "").toLowerCase() === "close")) return false;
  if (carried) return true;
  const [first] = results;
  if (results.length === 1 && first?.ok === false && first.code && !first.partial_input && !(first.clicks_delivered > 0)) return false;
  return ran.some(isVisualStep) || results.some((r) => r?.effect === "no_change" || (r?.effect === "changed" && r.effect_evidence === "pixels"));
}

// A step's delay_ms is a maximum. After a step that visibly worked, the worker's `settle` watches the window and ends
// the pause once nothing moves. In every other case (nothing seen to change, no check, a window that cannot be
// watched, an older worker) the full pause runs, as asked. Returns { delay, delay_asked } in ms for the perf log.
const SETTLE_MIN_MS = 200; // below this a quiet spell (150 ms) saves nothing
export async function pauseAfter({ worker, sleep: wait, hwnd, result, delayMs, now = () => performance.now() }) {
  const asked = Math.min(2000, Math.max(0, Number(delayMs) || 0));
  const t0 = now();
  let quiet = false;
  if (asked > SETTLE_MIN_MS && result?.effect === "changed" && worker.has("settle")) {
    const s = await worker.call("settle", { hwnd, max_ms: asked }, asked + 3000, { soft: true }).catch(() => null);
    quiet = s?.quiet === true;
  }
  const left = asked - (now() - t0);
  if (!quiet && left > 0) await wait(left);
  return { delay: r2(now() - t0), delay_asked: asked };
}

// Why a call failed, for the perf log: fixed wording only, so nothing an agent typed or read is written to disk.
// Messages carry their variable part (queries, labels, page text, paths, links) after the first colon, quote or
// bracket, so the message is cut there; LOG_PHRASES are the constant parts worth keeping from beyond the cut.
// web_eval errors are whatever the page's script threw: only the error type is kept.
const LOG_PHRASES = /still changing|did not appear within|was not found on PATH|is not connected|browser error page|page shows an error|same document|file not found|not a file|not an absolute path|outside the upload folders|moved focus elsewhere|did not focus it|disappeared when it was clicked|not responding|is not the window you opened|was not opened by this agent/;
const logWord = (s) => (typeof s === "string" && /^[a-z][a-z0-9_]{0,39}$/i.test(s) ? s : undefined);
export function failureReason(res, tool) {
  if (!res || res.ok !== false) return {};
  const inner = Array.isArray(res.results) ? res.results.at(-1) : null;
  const code = logWord(res.code);
  if (inner?.result?.ok === false) { // run_batch: the call that failed
    return { ...(code ? { code } : {}), failed_tool: logWord(inner.tool), ...failureReason(inner.result, inner.tool) };
  }
  const full = String(res.error || "");
  let error;
  if (tool === "web_eval") error = /^(?:Type|Reference|Syntax|Range|URI|Eval|Aggregate)?Error\b/.exec(full)?.[0] || "script error";
  else {
    const head = full.split(/[:"'`([{<\r\n]|covered by/, 1)[0].trim().slice(0, 120);
    const phrase = LOG_PHRASES.exec(full.slice(head.length))?.[0];
    error = [head, phrase].filter(Boolean).join(" … ");
  }
  const step = inner?.ok === false ? logWord(inner.action) : undefined;
  return {
    ...(code ? { code } : {}),
    ...(error ? { error } : {}),
    ...(Number.isInteger(res.failed_step) ? { failed_step: res.failed_step } : {}),
    ...(step ? { action: step } : {}),
  };
}

async function handleWinAct(args, ctx = {}) {
  const t0 = performance.now();
  const { steps = [], observe_diff = true, observe_query = "", allow_user_window = false, verify = true, observe_image } = args || {};
  const hwnd = Number(args?.hwnd) || 0;
  if (!hwnd) return { ok: false, error: "win_act requires hwnd" };
  const results = [];
  const elapsed = () => Math.round(performance.now() - t0);
  // Per-step phase timing for the perf log (hidden from agents unless FASTWINCUA_TIMING=1).
  const timing = [];
  const withTiming = (o) => {
    const obj = lateEffect ? { late_effect: lateEffect, ...o } : o;
    Object.defineProperty(obj, "__timing", { value: timing, enumerable: false, configurable: true });
    if (TIMING_IN_RESULTS) obj.timing = timing;
    return obj;
  };
  // Refusals carry a machine-readable code plus the covering windows and suggested fixes: surface them.
  // Top-level effect from the per-step checks only: "changed" if any input step changed something, "no_change"
  // if every checked step did nothing, else "unknown". suspected_noop flags ANY input step that showed no change.
  const effectSummary = () => {
    const checked = results.map((r, i) => ({ i, e: r?.effect })).filter((x) => x.e);
    if (!checked.length) return {};
    const noop = checked.filter((x) => x.e === "no_change").map((x) => x.i + 1);
    const effect = checked.some((x) => x.e === "changed") ? "changed" : noop.length === checked.length ? "no_change" : "unknown";
    return { effect, ...(noop.length ? { suspected_noop: true, noop_steps: noop } : {}) };
  };
  // On a stop, the last step is unverified (it may have half-run, e.g. one click of a double-click), so an
  // all-"no_change" history must not be reported as no_change for the whole call.
  // A late-effect note (an earlier call's no_change step changed the window after it returned) rides on
  // whichever worker reply first saw it; lift it to the top so the agent reads it before the step results.
  let lateEffect = null;
  const takeLate = (r) => {
    if (r && r.late_effect) { lateEffect = lateEffect || r.late_effect; delete r.late_effect; }
  };
  const stoppedSummary = () => {
    const e = effectSummary();
    if (!e.effect) return results.some((r) => r?.clicks_delivered > 0 || r?.partial_input) ? { effect: "unknown" } : {};
    return e.effect === "no_change" ? { ...e, effect: "unknown" } : e;
  };
  // The after picture (see wantsAfterImage). A run_batch call leaves its picture to the next call when that one
  // looks at the same window. Never fails the act: a picture that could not be taken is reported as image.error.
  const imageWanted = () => {
    if (!wantsAfterImage({ observe_image, steps, results, carried: ctx.carriedImages?.has(hwnd) })) return false;
    const failed = results.some((r) => r?.ok === false || r?.pending);
    if (observe_image === undefined && !failed && ctx.seenNext?.(hwnd)) { ctx.carriedImages?.add(hwnd); return false; }
    return true;
  };
  const imageField = (img) => {
    if (!img) return {};
    if (img.ok) ctx.carriedImages?.delete(hwnd);
    const { ok, ...rest } = img;
    return { image: ok ? rest : { error: img.error, ...(img.code ? { code: img.code } : {}) } };
  };
  const stopImage = async () => {
    if (!imageWanted() || results.some((r) => r?.code === "window_gone" || r?.code === "app_not_responding")) return {};
    const img = await winWorker.call("after_image", { hwnd, expect_pid: expectPid }, 5000, { soft: true }).catch((e) => ({ ok: false, error: e.message }));
    timing.push({ a: "after_image", ...(img?.__t || {}) });
    return imageField(img);
  };
  const failure = (r, image, extra = {}) => withTiming({
    ok: false,
    ...stoppedSummary(),
    error: r.error,
    ...(r.code ? { code: r.code } : {}),
    ...(r.covering ? { covering: r.covering } : {}),
    ...(r.next ? { next: r.next } : {}),
    ...extra,
    ...image,
    results,
    elapsed_ms: elapsed(),
  });

  // Scope (swarm plan step 2), once per call, before the first step. Owned window (hot path): no extra call, the
  // stored pid becomes expect_pid. Otherwise, when any step changes something: one worker `scope` call decides
  // self / dialog of ours / another agent's (never allowed) / the user's (only with allow_user_window).
  // The worker then refuses `window_gone` if the hwnd's resolved pid is no longer expect_pid.
  let expectPid = ownedHwnds.get(hwnd);
  if (expectPid === undefined && steps.some(isMutatingStep)) {
    const sc = await scopeInfo([hwnd]);
    timing.push({ a: "scope", ...(sc.t || {}) });
    if (sc.error) return withTiming({ ok: false, code: "scope_unavailable", error: `Scope check failed (${sc.error}); nothing was sent.`, results, elapsed_ms: elapsed() });
    const d = scopeDecision({ info: sc.windows[0], ownedHwnds, records: sc.records, live: sc.live, allowUserWindow: allow_user_window === true });
    if (!d.allowed) return withTiming({ ok: false, ...scopeRefusal(d, hwnd), results, elapsed_ms: elapsed() });
    if (d.register) ownedHwnds.set(hwnd, d.pid); // a dialog of our own app becomes ours
    expectPid = d.pid;
  }

  for (let i = 0; i < steps.length; i++) {
    if (ctx.isCancelled?.()) {
      return withTiming({ ok: false, cancelled: true, ...effectSummary(), error: `Cancelled before step ${i + 1}`, results, elapsed_ms: elapsed() });
    }
    const s = steps[i];
    const action = String(s?.action || "").toLowerCase();
    const [cmd, params] = winStepCall(s, hwnd, expectPid, verify);
    const r = await winWorker.call(cmd, params);
    if (r?.code === "window_gone") ownedHwnds.delete(hwnd);
    // WM_CLOSE is only a request: a "Save changes?" prompt can keep the window alive, and that prompt (rooted
    // at this window) must stay ours. Drop ownership only when the window is already gone; a dead hwnd left in
    // the map is harmless (every act carries expect_pid, so a reused hwnd is refused as window_gone).
    if (cmd === "close_window" && r?.ok && r.already_closed) ownedHwnds.delete(hwnd);
    takeLate(r);
    results.push(r);
    const stepTiming = { a: action, ...(r?.__t || {}) };
    timing.push(stepTiming);
    if (!r.ok) return failure(r, await stopImage(), { failed_step: i + 1 });
    if (r.pending) {
      const image = await stopImage();
      return withTiming({
        ok: false,
        ...stoppedSummary(),
        error: `Step ${i + 1} (${action}) is still running (often a dialog opened). Stopped before the remaining ${steps.length - i - 1} step(s); re-read with win_tree.`,
        ...image,
        results,
        elapsed_ms: elapsed(),
      });
    }
    if (s.delay_ms) Object.assign(stepTiming, await pauseAfter({ worker: winWorker, sleep, hwnd, result: r, delayMs: s.delay_ms }));
  }

  // With a picture wanted, the worker takes it while it reads the tree, so it adds little to the call.
  const wantImage = imageWanted();
  let diff = null;
  let image = null;
  if (observe_diff && !steps.some((s) => String(s?.action || "").toLowerCase() === "close")) {
    diff = await winWorker.call("get_tree", { hwnd, since: "latest", query: observe_query, ...(wantImage ? { after_image: true, expect_pid: expectPid } : {}) });
    takeLate(diff);
    image = diff?.image;
    timing.push({ a: "observe_diff", ...(diff?.__t || {}) });
  } else if (wantImage) {
    image = await winWorker.call("after_image", { hwnd, expect_pid: expectPid }, 5000, { soft: true }).catch((e) => ({ ok: false, error: e.message }));
    timing.push({ a: "after_image", ...(image?.__t || {}) });
  }
  const changed = diff?.ok && diff.diff === true && !/^no change since/.test(String(diff.markdown || ""));
  return withTiming({
    ok: true,
    elapsed_ms: elapsed(),
    results,
    ...effectSummary(),
    ...(diff ? { snapshot_id: diff.snapshot_id, diff: diff.markdown, observed_change: Boolean(changed) } : {}),
    ...imageField(image),
  });
}

// Collect hidden per-step timing from a tool result (win_act directly, or win_act calls inside run_batch).
export function collectTiming(name, res) {
  if (!res || typeof res !== "object") return undefined;
  if (name === "run_batch" && Array.isArray(res.results)) {
    const out = [];
    res.results.forEach((e, i) => { if (e?.result?.__timing) out.push({ call: i, tool: e.tool, steps: e.result.__timing }); });
    return out.length ? out : undefined;
  }
  return res.__timing;
}

async function handleWebOpen(args) {
  // Sampled and guarded inside browser.open, as for web_act.
  const res = await browser.open(args);
  if (!res || typeof res !== "object") return res;
  const { fg_before: fgBefore = null, fg_after: fgAfter = null, ...rest } = res;
  return {
    ...rest,
    focus_changed: fgBefore === null || fgAfter === null ? null : fgBefore !== fgAfter,
    ...(res.focus_restored ? { focus_restored: true, focus_stolen_briefly: true } : {}),
  };
}

async function handleWebAct(args, ctx = {}) {
  // Focus is sampled and guarded inside browser.act (plan step 6): one before-sample, one after-sample taken
  // after its own hand-back. A missing sample makes focus_changed null (unknown), never a guess.
  const res = await browser.act({ ...args, isCancelled: ctx.isCancelled });
  if (!res || typeof res !== "object") return res;
  const { fg_before: fgBefore = null, fg_after: fgAfter = null, ...rest } = res;
  return {
    ...rest,
    focus_changed: fgBefore === null || fgAfter === null ? null : fgBefore !== fgAfter,
    ...(res.focus_restored ? { focus_restored: true, focus_stolen_briefly: true } : {}),
  };
}

// Resolve `$0.hwnd`, `$1.tab_id`, `$0.snapshot_id:12` references in run_batch arguments.
// Skip free-text fields (`expression`, `text`, `value`, `prompt_text`) for substring interpolation so
// literal "$0.00" or JS code is never rewritten; exact `"$0.field"` values still pipe everywhere.
const FREE_TEXT_KEYS = new Set(["expression", "text", "value", "prompt_text", "query", "filter_goal"]);
export function lookupPath(obj, propPath) {
  let cur = obj;
  for (const part of propPath.split(".")) {
    if (cur === null || cur === undefined || typeof cur !== "object") return undefined;
    cur = cur[part];
  }
  return cur;
}

export function resolveBatchValue(val, results, keyName = "") {
  if (typeof val === "string") {
    const exact = val.match(/^\$(\d+)\.([A-Za-z0-9_.]+)$/);
    if (exact) {
      const idx = Number(exact[1]);
      const resolved = idx < results.length ? lookupPath(results[idx].result, exact[2]) : undefined;
      return resolved !== undefined ? resolved : val;
    }
    if (val.includes("$") && !FREE_TEXT_KEYS.has(keyName)) {
      return val.replace(/\$(\d+)\.([A-Za-z0-9_.]+)/g, (match, iStr, propPath) => {
        const idx = Number(iStr);
        const resolved = idx < results.length ? lookupPath(results[idx].result, propPath) : undefined;
        return resolved !== undefined ? String(resolved) : match;
      });
    }
    return val;
  }
  if (Array.isArray(val)) return val.map((v) => resolveBatchValue(v, results, keyName));
  if (val && typeof val === "object") {
    const out = {};
    for (const [k, v] of Object.entries(val)) out[k] = resolveBatchValue(v, results, k);
    return out;
  }
  return val;
}

async function dispatchTool(name, args = {}, ctx = {}) {
  switch (name) {
    case "win_list":
      return winWorker.call("list_windows", { include_minimized: false, ...args });
    case "win_open":
      return winOpen.handleWinOpen(args);
    case "win_tree":
      return winWorker.call("get_tree", args);
    case "win_act":
      return handleWinAct(args, ctx);
    case "win_screenshot":
      return winWorker.call("screenshot", args);
    case "web_open":
      return handleWebOpen(args);
    case "web_read":
      return browser.read(args);
    case "web_act":
      return handleWebAct(args, ctx);
    case "web_eval":
      return browser.evalJs(args);
    case "run_batch": {
      const t0 = performance.now();
      const out = [];
      const calls = args.calls || [];
      const carriedImages = new Set();
      for (let i = 0; i < calls.length; i++) {
        if (ctx.isCancelled?.()) {
          return { ok: false, cancelled: true, error: `Batch cancelled before call ${i + 1}`, elapsed_ms: Math.round(performance.now() - t0), results: out };
        }
        const item = calls[i];
        if (!item?.tool || item.tool === "run_batch") {
          return { ok: false, error: `Invalid batch tool: ${item?.tool}`, results: out };
        }
        const resolvedArgs = resolveBatchValue(item.args || {}, out);
        // win_act leaves its automatic after picture to the next call when that is a win_act that will show the window.
        const next = calls[i + 1]?.tool === "win_act" ? resolveBatchValue(calls[i + 1].args || {}, out) : {};
        const nextShows = Array.isArray(next.steps) && wantsAfterImage({ ...next, results: next.steps, carried: true });
        const seenNext = (hwnd) => nextShows && Number(next.hwnd) === hwnd;
        const r = await dispatchTool(item.tool, resolvedArgs, { ...ctx, carriedImages, seenNext });
        out.push({ tool: item.tool, result: r });
        if (r?.ok === false) {
          return { ok: false, error: r.error || `${item.tool} failed`, elapsed_ms: Math.round(performance.now() - t0), results: out };
        }
      }
      return { ok: true, elapsed_ms: Math.round(performance.now() - t0), results: out };
    }
    default:
      return { ok: false, error: `Unknown tool: ${name}` };
  }
}

// Extract inline base64 images from a tool response (including nested run_batch results) so MCP image
// content blocks are emitted instead of 100k-token base64 strings inside JSON text.
export function extractImages(name, res) {
  const images = [];
  const stripOne = (toolName, obj) => {
    if (!obj || typeof obj !== "object") return obj;
    // A stopped win_act (ok:false) carries its after picture too.
    if (toolName === "win_act" && typeof obj.image?.base64 === "string") {
      const { base64, ...image } = obj.image;
      images.push({ type: "image", data: base64, mimeType: "image/jpeg" });
      return { ...obj, image };
    }
    if (!obj.ok) return obj;
    if (toolName === "win_screenshot" && typeof obj.base64 === "string") {
      const { base64, ...meta } = obj;
      images.push({ type: "image", data: base64, mimeType: "image/png" });
      return meta;
    }
    if (toolName === "web_read" && typeof obj.screenshot_base64 === "string") {
      const { screenshot_base64, screenshot_mime, ...meta } = obj;
      images.push({ type: "image", data: screenshot_base64, mimeType: screenshot_mime || "image/jpeg" });
      return meta;
    }
    return obj;
  };

  if (name === "run_batch" && Array.isArray(res?.results)) {
    const cleanResults = res.results.map((entry) => ({
      ...entry,
      result: stripOne(entry.tool, entry.result),
    }));
    return { cleaned: { ...res, results: cleanResults }, images };
  }
  return { cleaned: stripOne(name, res), images };
}

// --- MCP stdio JSON-RPC loop ---
function send(obj) {
  process.stdout.write(JSON.stringify(obj) + "\n");
}

// Start the stdio server only when run directly (`node native/fastwincua-mcp.mjs`), so tests can
// import the pure helpers above without starting the loop, the worker or the browser.
if (IS_MAIN) startServer();

function startServer() {
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", async (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }

  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: msg.params?.protocolVersion || "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "fastwincua", version: "2.0.0" },
        instructions: SERVER_INSTRUCTIONS,
      },
    });
    // Start the worker now (no window, no focus) so its ~0.4 s AUMID cache is ready by the first win_open;
    // otherwise the session's first packaged-app launch falls back to CreateProcess without ownership proof.
    try { winWorker.ensureStarted(); } catch {}
    return;
  }

  if (msg.method === "notifications/initialized") {
    return;
  }

  if (msg.method === "notifications/cancelled") {
    markCancelled(msg.params?.requestId);
    return;
  }

  if (msg.method === "tools/list") {
    send({ jsonrpc: "2.0", id: msg.id, result: { tools: TOOLS } });
    return;
  }

  if (msg.method === "ping") {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
    return;
  }

  if (msg.method === "tools/call") {
    callQueue = callQueue.then(() => handleToolCall(msg)).catch(() => {});
    return;
  }

  if (msg.id !== undefined) {
    send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: `Method not found: ${msg.method}` } });
  }
});

rl.on("close", cleanExit);
process.on("SIGINT", cleanExit);
process.on("SIGTERM", cleanExit);
}

let callQueue = Promise.resolve();

async function handleToolCall(msg) {
  const t0 = performance.now();
  const name = msg.params?.name;

  if (msg.id !== undefined && cancelledIds.has(msg.id)) {
    cancelledIds.delete(msg.id);
    logPerf({ tool: name, ok: false, cancelled: true, ms: 0 });
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: { isError: true, content: [{ type: "text", text: JSON.stringify({ ok: false, cancelled: true, error: "Request cancelled before execution" }) }] },
    });
    return;
  }

  const ctx = { isCancelled: () => msg.id !== undefined && cancelledIds.has(msg.id) };
  try {
    const res = await dispatchTool(name, msg.params?.arguments || {}, ctx);
    if (msg.id !== undefined) cancelledIds.delete(msg.id);
    const isErr = res?.ok === false;
    const { cleaned, images } = extractImages(name, res);
    const text = JSON.stringify(cleaned);
    const steps = collectTiming(name, res);
    logPerf({ tool: name, ok: !isErr, ms: Math.round(performance.now() - t0), resBytes: Buffer.byteLength(text, "utf8"), images: images.length || undefined, ...failureReason(res, name), ...(steps ? { steps } : {}) });

    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        isError: isErr,
        content: [{ type: "text", text }, ...images],
      },
    });
  } catch (err) {
    if (msg.id !== undefined) cancelledIds.delete(msg.id);
    logPerf({ tool: name, ms: Math.round(performance.now() - t0), ok: false, ...failureReason({ ok: false, error: err.message }, name) });
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: { isError: true, content: [{ type: "text", text: JSON.stringify({ ok: false, error: err.message }) }] },
    });
  }
}

let exiting = false;
async function cleanExit() {
  if (exiting) return;
  exiting = true;
  const hardStop = setTimeout(() => process.exit(0), 3000);
  await browser.shutdown().catch(() => {});
  winWorker.shutdown();
  clearTimeout(hardStop);
  process.exit(0);
}
