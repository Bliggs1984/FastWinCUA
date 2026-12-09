#!/usr/bin/env node
/**
 * FastWinCUA (Track B) — Custom lean Windows-native MCP server (~11 KB total schema).
 *
 * Zero external dependencies, zero proxy needed, zero login tasks, $0 API cost.
 * Combines:
 * - Persistent native C# Win32 + UIAutomation worker (`fastwincua-win.exe`, ~10-40ms/call)
 *   for ANY Windows desktop app (Notepad, Calculator, Settings, DaVinci Resolve, Explorer, Electron).
 * - Dedicated isolated background Edge/Chrome CDP engine (`cdp-client.mjs`), parked on the agent monitor
 *   when one is configured (true zero focus steal, ~15-40ms DOM reads/actions, never touches personal Edge cookies).
 * - Monitor placement comes from lib/agent-display.mjs (machine setting); with nothing configured no monitor is assumed.
 * - Unified `run_batch` tool chaining desktop apps + browser tabs in ONE call with `$0.field` piping.
 */

import { createInterface } from "node:readline";
import { WinWorker } from "../lib/win-worker.mjs";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { IsolatedBrowser } from "./cdp-client.mjs";
import { workerSourceHash } from "./build-stamp.mjs";
import { loadAgentDisplay, agentDisplayEnv, agentDisplaySummary } from "../lib/agent-display.mjs";
import { initPick, step as pickStep, provenPidOf, ownershipLabel, timeoutRestoreAllowed, initLateBind, lateBindStep } from "../lib/launch-pick.mjs";
// import.meta.main is Node 22.18+/24.2+; on older Node compare the entry script path instead.
const IS_MAIN = import.meta.main ?? (Boolean(process.argv[1]) && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url));
if (IS_MAIN) for (const w of loadAgentDisplay().warnings || []) console.error(`[fastwincua] agent display config: ${w}`);

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WORKER_EXE = path.join(__dirname, "fastwincua-win.exe");
const PERF_LOG_PATH = path.resolve(__dirname, "..", "logs", "fastwincua-perf.jsonl");
const MAX_PERF_LOG_BYTES = 2 * 1024 * 1024;

const SERVER_INSTRUCTIONS = [
  "FastWinCUA: DEFAULT fast computer use on this PC. Background Windows UIA + an isolated, signed-out browser over CDP. $0.",
  `- ${agentDisplaySummary()} Results report focus_changed; it should be false.`,
  "- DESKTOP APP: `win_open({app:'notepad'})` returns hwnd + stable UIA rows `[N]`. Act with `win_act({hwnd, steps:[{action:'invoke', token:'s3:12'}]})` (supports invoke, set_value, toggle, select, expand, collapse, set_range, click_bg, double_click_bg, right_click_bg, type_bg, key_bg, scroll_bg, menu, wait_for, wait_stable, set_frame, close). For visual apps use `win_screenshot` then `click_bg` with `coord_space:'screenshot'`.",
  "- Every input step reports `effect` (changed/no_change/unknown); `suspected_noop:true` means a step showed no visible change (app still loading? wrong spot?): look before repeating it. Refusals carry `code`, `covering` windows and `next` fixes (a clear `set_frame` rect, `raise:true`). A burst left-click hands focus back, which can close a menu/dropdown it opened: open those with invoke/expand/menu.",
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
    width: { type: "integer", description: "set_frame (no x/y/width/height = park frame)" },
    height: { type: "integer" },
    to_x: { type: "integer", description: "drag_bg end x" },
    to_y: { type: "integer", description: "drag_bg end y" },
    points: { type: "array", items: { type: "array", items: { type: "integer" } }, description: "drag_bg polyline [[x,y],...]" },
    steps: { type: "integer", description: "drag_bg steps per segment" },
    burst: { type: "boolean", description: "click/drag: real mouse for Start/taskbar, WinUI3/GPU canvases (unoccluded, one monitor); restores cursor+focus; drag_bg default auto, false=bg only" },
    raise: { type: "boolean", description: "burst: lift above normal windows, no activation; z-order restored" },
    coord_space: { type: "string", enum: ["window", "screenshot"], description: "'screenshot' = pixels from win_screenshot" },
    direction: { type: "string", enum: ["up", "down"] },
    amount: { type: "integer" },
    menu_path: { type: "array", items: { type: "string" }, description: "Classic menu path, e.g. ['File','Save']" },
    query: { type: "string", description: "wait_for UIA substring (`a|b`)" },
    timeout_ms: { type: "integer", description: "wait_for/wait_stable ms (max 8000)" },
    delay_ms: { type: "integer", description: "Pause after step (max 2000)" },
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
    description: "1-call find or background-launch (SW_SHOWNOACTIVATE) any desktop app, park it if this machine configures parking, and return its lean UIA tree `[N]`. Reports focus_changed and placement_ok.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["app"],
      properties: {
        app: { type: "string", description: "Exe name, e.g. 'notepad' or 'calc' (Calculator)" },
        exe: { type: "string", description: "Full .exe path when not on PATH (e.g. Resolve)" },
        args: { type: "array", items: { type: "string" }, description: "Optional CLI arguments" },
        park: { type: "boolean", description: "Park a launched window per machine setting (default true; no-op if none)" },
        park_existing: { type: "boolean", description: "Also park a reused window (default false)" },
        reuse_existing: { type: "boolean", description: "Also reuse a window the USER opened (default false: only this session's)" },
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
    description: "Batch background desktop actions in ONE call; stops at first failure. Input steps report `effect`; result adds `suspected_noop` + UIA diff. Hung apps: `app_not_responding`.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["hwnd", "steps"],
      properties: {
        hwnd: { type: "integer", description: "Target window handle" },
        steps: { type: "array", description: "Ordered steps", items: WIN_STEP },
        allow_user_window: { type: "boolean", description: "Allow `close` of a window this session did not open (user asked)" },
        observe_diff: { type: "boolean", description: "Return UIA diff after last step (default true)" },
        observe_query: { type: "string", description: "Query filter for the diff" },
        verify: { type: "boolean", description: "Effect check per input step (default true)" },
      },
    },
  },
  {
    name: "win_screenshot",
    description: "Background PNG screenshot of any window (PrintWindow, occlusion-checked BitBlt fallback, no focus steal). Returns scale/offset for `click_bg(coord_space:'screenshot')`; re-capture after moves.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["hwnd"],
      properties: {
        hwnd: { type: "integer", description: "Target window handle" },
        max_dim: { type: "integer", minimum: 256, maximum: 2048, description: "Max width/height px (default 1024)" },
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
  const want = workerSourceHash(path.join(__dirname, "fastwincua-win.cs"));
  if (!want || info.source_hash === want) return;
  logPerf({ event: "stale_worker", exe_source_hash: info.source_hash, source_hash: want });
  process.stderr.write(`fastwincua: stale worker exe (built from ${info.source_hash || "unstamped source"}, source is ${want}); run native/build.ps1\n`);
}

function workerEnv() {
  const cleanEnv = { ...process.env };
  delete cleanEnv.ELECTRON_RUN_AS_NODE;
  // The worker sees exactly the agent-display setting this server resolved (env > config file > none).
  delete cleanEnv.FASTWINCUA_AGENT_DISPLAY;
  delete cleanEnv.FASTWINCUA_PARK_FRAME;
  return Object.assign(cleanEnv, agentDisplayEnv());
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// --warm-aumid: the long-lived worker builds its packaged-app AUMID cache and activation manager in the background.
const winWorker = new WinWorker({ exe: WORKER_EXE, args: ["--warm-aumid"], env: workerEnv, takeResult: takeTiming, onStamp: onWorkerStamp });
const browser = new IsolatedBrowser({ winWorkerCall: (cmd, p) => winWorker.call(cmd, p, 5000, { soft: true }) });

// Map<hwnd, pid> for windows this session launched (reused by default; closable without allow_user_window).
const ownedHwnds = new Map();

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

async function isOwnedWindowLive(hwnd) {
  const expectedPid = ownedHwnds.get(hwnd);
  if (expectedPid === undefined) return false;
  const wl = await winWorker.call("list_windows", { pid: expectedPid, include_minimized: true, include_monitors: false }, 5000, { soft: true }).catch(() => null);
  const stillSame = Boolean(wl?.ok && (wl.windows || []).some((w) => w.hwnd === hwnd && w.pid === expectedPid));
  if (!stillSame) ownedHwnds.delete(hwnd);
  return stillSame;
}

async function foregroundInfo() {
  try {
    const r = await winWorker.call("foreground", {}, 5000, { soft: true });
    // pid is resolved through ApplicationFrameHost to the hosted app for UWP frames (launch ownership proof).
    return r?.ok ? { hwnd: r.hwnd, pid: Number.isInteger(r.pid) && r.pid > 0 ? r.pid : null, idle_ms: r.idle_ms ?? null } : null;
  } catch {
    return null;
  }
}

async function foregroundHwnd() {
  const info = await foregroundInfo();
  return info ? info.hwnd : null;
}

async function handleWinOpen(args) {
  const t0 = performance.now();
  const phases = {};
  const {
    app,
    exe,
    args: cliArgs = [],
    park: parkArg,
    park_existing = false,
    reuse_existing = false,
    query = "",
    max_elements = 150,
    max_depth = 12,
    wait_ms = 4000,
    watch_ms = 3000,
  } = args || {};
  const waitMs = Math.min(60000, Math.max(1000, Number(wait_ms) || 4000));
  const watchMs = Math.min(120000, Math.max(0, Number(watch_ms ?? 3000)));
  // Parking only happens when this machine configures it (lib/agent-display.mjs); `park:false` opts out.
  const agent = loadAgentDisplay();
  const parkWanted = (parkArg ?? true) !== false;
  const parkOn = parkWanted && agent.park;

  if (!app) return { ok: false, error: "win_open requires `app`" };
  const fgBefore = await foregroundHwnd();
  // list_windows matches `app` as a substring of the exe name or title, so a full path ("C:/x/app.exe") would
  // never match its own window: search by the file name instead.
  const listApp = /[\\/]/.test(app) ? path.basename(app.replace(/\\/g, "/")) : app;

  const tList0 = performance.now();
  const [before, beforeAll] = await Promise.all([
    winWorker.call("list_windows", { app: listApp, include_minimized: false, include_monitors: false }),
    winWorker.call("list_windows", { include_minimized: true, include_monitors: false }),
  ]);
  if (!beforeAll?.ok) {
    return { ok: false, error: beforeAll?.error || "Failed to list windows before launch", phases_ms: phases };
  }
  const beforeIds = new Set((beforeAll.windows || []).map((w) => w.hwnd));
  phases.list_ms = Math.round(performance.now() - tList0);

  // Default: reuse only a window THIS session opened (matching both hwnd and pid).
  const exeMatches = (before.windows || []).filter((w) => w.match === "exe");
  let target =
    exeMatches.find((w) => ownedHwnds.has(w.hwnd) && ownedHwnds.get(w.hwnd) === w.pid) ||
    (reuse_existing ? exeMatches[0] : null) ||
    null;
  let launched = false;

  const giveFocusBack = async (ourHwnd, minIdleMs = 0) => {
    const now = await foregroundHwnd();
    if (!fgBefore || !now || now === fgBefore || now !== ourHwnd) return false;
    const rr = await winWorker
      .call("restore_foreground", { hwnd: fgBefore, expected: ourHwnd, ...(minIdleMs > 0 ? { min_idle_ms: minIdleMs } : {}) })
      .catch(() => null);
    return Boolean(rr?.restored);
  };

  // Launch ownership (lib/launch-pick.mjs): restoring focus, registering in ownedHwnds, watching and auto
  // park all need proof that the window came from a process THIS call created. Unproven windows are still
  // returned (second Notepad hand-off, warm activation), with owned:false and measured focus.
  let ownedByLaunch = false;
  let ownership = null;
  let launchMethod = null;
  const unprovenNote = "unrestored: launch ownership unproven";
  if (!target) {
    launched = true;
    const tLaunch0 = performance.now();
    const launchExe = exe || (/\.exe$/i.test(app) ? app : `${app}.exe`);
    // `app` lets the worker activate packaged apps by AUMID; an explicit `exe` always skips activation.
    const lr = await winWorker.call("launch_bg", { exe: launchExe, args: cliArgs, ...(exe ? {} : { app }) });
    phases.launch_ms = Math.round(performance.now() - tLaunch0);
    if (!lr.ok) {
      const notFound = /error 2\b/.test(String(lr.error || ""));
      if (lr.code === "activation_timeout") {
        // Never replayed. Whatever window the late activation opens is not ours to touch.
        const fgNow = await foregroundHwnd();
        const changed = fgBefore === null || fgNow === null ? null : fgBefore !== fgNow;
        return { ok: false, error: lr.error, code: lr.code, owned: false, focus_changed: changed, ...(changed ? { focus_note: unprovenNote } : {}), phases_ms: phases };
      }
      return {
        ok: false,
        error: notFound ? `"${launchExe}" was not found on PATH: pass exe with the app's full .exe path.` : lr.error,
        phases_ms: phases,
      };
    }
    launchMethod = lr.method || "create_process";
    const provenPid = provenPidOf(lr);

    // First read immediately, then every 20 ms (a list_windows read costs ~0.4 ms in the worker).
    const tFind0 = performance.now();
    let pick = initPick({
      beforeIds,
      provenPid,
      launchedPid: lr.pid,
      allowSoleNewWindow: true, // second Notepad: a sole new exe/UWP window is returned, never owned
      soleEligible: (w) => Boolean(w.uwp || w.match === "exe"),
      confirmDelayMs: 100,
      pollMs: 20,
      deadline: tFind0 + waitMs,
      ownership: ownershipLabel(lr),
    });
    let res;
    let delay = 0;
    let reads = 0;
    // pid -> true when that process was created by provenPid at/after the call start (one process_info each).
    const childProven = new Map();
    const markChildren = async (wins) => {
      if (!provenPid || !Number.isFinite(lr.call_start_ft_ms)) return wins;
      for (const w of wins) {
        if (beforeIds.has(w.hwnd) || w.pid === provenPid || !Number.isInteger(w.pid)) continue;
        if (!childProven.has(w.pid)) {
          const pi = await winWorker.call("process_info", { pid: w.pid }, 3000, { soft: true }).catch(() => null);
          childProven.set(w.pid, Boolean(pi?.exists && pi.parent_pid === provenPid && pi.created_ft_ms >= lr.call_start_ft_ms));
        }
      }
      return wins.map((w) => (childProven.get(w.pid) ? { ...w, childOfProven: true } : w));
    };
    for (;;) {
      if (delay > 0) await sleep(delay);
      const after = await winWorker.call("list_windows", { app: listApp, include_minimized: false, include_monitors: false });
      reads++;
      const wins = after?.ok ? await markChildren(after.windows || []) : null;
      res = pickStep(pick, { now: performance.now(), windows: wins });
      pick = res.state;
      if (res.verdict !== "pending") break;
      delay = res.nextDelayMs;
    }
    phases.find_ms = Math.round(performance.now() - tFind0);
    phases.find_reads = reads;

    if (res.verdict !== "target") {
      // 1a: restore only when the foreground window is new and its (UWP-resolved) pid is the process we created.
      // This also covers untitled splashes and name mismatches that list_windows never returns.
      const fg = await foregroundInfo();
      let focusRestored = false;
      if (timeoutRestoreAllowed({ fg, fgBefore, beforeIds, provenPid, seenInPidCount: pick.seenInPid.size })) {
        const rr = await winWorker.call("restore_foreground", { hwnd: fgBefore, expected: fg.hwnd }).catch(() => null);
        focusRestored = Boolean(rr?.restored);
      }
      const fgAfter = focusRestored ? await foregroundHwnd() : fg ? fg.hwnd : null;
      const changed = fgBefore === null || fgAfter === null ? null : fgBefore !== fgAfter;
      // Late windows: watch only a process this call demonstrably created, bound to ONE confirmed hwnd.
      if (provenPid && pick.seenInPid.size <= 1) {
        watchLaunch({ fgBefore, pid: provenPid, boundHwnd: null, seenHwnds: [...pick.seenInPid], beforeIds, ms: watchMs, park: parkOn, agentDevice: agent.device });
      }
      const cands = pick.lastAmbiguous || pick.lastNew || [];
      return {
        ok: false,
        error: res.verdict === "ambiguous"
          ? `Several new "${app}" windows appeared; not guessing which is ours.`
          : `Window for "${app}" did not appear within ${Math.round(waitMs / 1000)}s (slow app? pass wait_ms)`,
        candidates: cands.map((w) => ({ hwnd: w.hwnd, title: w.title, exe: w.exe })),
        owned: false,
        focus_changed: changed,
        ...(focusRestored ? { focus_restored: true, focus_stolen_briefly: true } : changed ? { focus_note: unprovenNote } : {}),
        phases_ms: phases,
      };
    }
    target = res.target;
    ownedByLaunch = res.owned;
    ownership = res.ownership && target.childOfProven ? `${res.ownership}_child` : res.ownership;
    if (ownedByLaunch) ownedHwnds.set(target.hwnd, target.pid);
  }

  let focusRestored = false;
  if (ownedByLaunch) {
    focusRestored = await giveFocusBack(target.hwnd);
    // Bound to this one hwnd: guards its focus for watch_ms; later windows of the pid are never touched.
    watchLaunch({ fgBefore, pid: target.pid, boundHwnd: target.hwnd, beforeIds, ms: watchMs, park: parkOn, agentDevice: agent.device });
  }

  // placement_ok: null when parking is off/not configured (the window stays where Windows put it).
  // With a park frame, "placed" means inside that frame (8px slack for invisible borders), not just on its monitor.
  const inFrame = (b, fr) => Boolean(b && fr && b.x >= fr.x - 8 && b.y >= fr.y - 8 &&
    b.x + b.width <= fr.x + fr.width + 8 && b.y + b.height <= fr.y + fr.height + 8);
  const onAgent = agent.frame ? inFrame(target.bounds, agent.frame) : agent.device ? target.monitor === agent.device : null;
  let placement = { parked: false, ok: parkOn ? onAgent : null };
  if (parkOn && (ownedByLaunch || park_existing) && onAgent !== true) {
    const tPark0 = performance.now();
    const fr = await winWorker.call("set_frame", { hwnd: target.hwnd, park: true });
    phases.park_ms = Math.round(performance.now() - tPark0);
    placement = { parked: true, ok: Boolean(fr.ok) && (agent.frame ? fr.matched !== false || inFrame(fr.bounds, agent.frame) : true), bounds: fr.bounds, monitor: fr.monitor, error: fr.ok ? undefined : fr.error };
  }

  const tTree0 = performance.now();
  const tree = await winWorker.call("get_tree", {
    hwnd: target.hwnd,
    query,
    max_elements,
    max_depth,
  });
  phases.tree_ms = Math.round(performance.now() - tTree0);
  if (ownedByLaunch) focusRestored = (await giveFocusBack(target.hwnd)) || focusRestored;
  const fgAfter = await foregroundHwnd();
  const focusChanged = fgBefore === null || fgAfter === null ? null : fgBefore !== fgAfter;

  return {
    ok: Boolean(tree.ok),
    ...(tree.ok ? {} : { error: tree.error }),
    elapsed_ms: Math.round(performance.now() - t0),
    launched,
    ...(launched ? { owned: ownedByLaunch, ...(ownership ? { ownership } : {}), launch_method: launchMethod } : {}),
    ...(launched && !ownedByLaunch && focusChanged ? { focus_note: unprovenNote } : {}),
    phases_ms: phases,
    placement_ok: placement.ok,
    ...(placement.parked && !placement.ok
      ? { warning: `Window did not land in the park area${agent.device ? ` on ${agent.device}` : ""}${placement.error ? `: ${placement.error}` : ""}`, bounds: placement.bounds }
      : {}),
    focus_changed: focusChanged,
    ...(focusRestored ? { focus_restored: true, focus_stolen_briefly: true } : {}),
    hwnd: target.hwnd,
    pid: target.pid,
    title: tree.title || target.title,
    snapshot_id: tree.snapshot_id,
    walked: tree.walked,
    returned: tree.returned,
    truncated: tree.truncated,
    markdown: tree.markdown,
  };
}

async function handleWinAct(args, ctx = {}) {
  const t0 = performance.now();
  const { hwnd, steps = [], observe_diff = true, observe_query = "", allow_user_window = false, verify = true } = args || {};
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
  const failure = (r, extra = {}) => withTiming({
    ok: false,
    ...stoppedSummary(),
    error: r.error,
    ...(r.code ? { code: r.code } : {}),
    ...(r.covering ? { covering: r.covering } : {}),
    ...(r.next ? { next: r.next } : {}),
    ...extra,
    results,
    elapsed_ms: elapsed(),
  });

  for (let i = 0; i < steps.length; i++) {
    if (ctx.isCancelled?.()) {
      return withTiming({ ok: false, cancelled: true, ...effectSummary(), error: `Cancelled before step ${i + 1}`, results, elapsed_ms: elapsed() });
    }
    const s = steps[i];
    const action = String(s?.action || "").toLowerCase();
    let r;
    if (action === "set_frame") {
      r = await winWorker.call("set_frame", { hwnd, ...s });
    } else if (action === "close") {
      const owned = await isOwnedWindowLive(hwnd);
      if (!owned && !allow_user_window) {
        return withTiming({
          ok: false,
          ...effectSummary(),
          error: "close refused: this window was not opened by this session (pass allow_user_window:true only if the user asked to close it).",
          results,
          elapsed_ms: elapsed(),
        });
      }
      r = await winWorker.call("close_window", { hwnd });
      if (r.ok) ownedHwnds.delete(hwnd);
    } else {
      r = await winWorker.call("act", { hwnd, ...s, verify: verify !== false && s.verify !== false });
    }
    takeLate(r);
    results.push(r);
    const stepTiming = { a: action, ...(r?.__t || {}) };
    timing.push(stepTiming);
    if (!r.ok) return failure(r, { failed_step: i + 1 });
    if (r.pending) {
      return withTiming({
        ok: false,
        ...stoppedSummary(),
        error: `Step ${i + 1} (${action}) is still running (often a dialog opened). Stopped before the remaining ${steps.length - i - 1} step(s); re-read with win_tree.`,
        results,
        elapsed_ms: elapsed(),
      });
    }
    if (s.delay_ms) {
      const d = Math.min(2000, Math.max(0, Number(s.delay_ms)));
      const td = performance.now();
      await sleep(d);
      stepTiming.delay = r2(performance.now() - td);
    }
  }

  let diff = null;
  if (observe_diff && !steps.some((s) => String(s?.action || "").toLowerCase() === "close")) {
    diff = await winWorker.call("get_tree", { hwnd, since: "latest", query: observe_query });
    takeLate(diff);
    timing.push({ a: "observe_diff", ...(diff?.__t || {}) });
  }
  const changed = diff?.ok && diff.diff === true && !/^no change since/.test(String(diff.markdown || ""));
  return withTiming({
    ok: true,
    elapsed_ms: elapsed(),
    results,
    ...effectSummary(),
    ...(diff ? { snapshot_id: diff.snapshot_id, diff: diff.markdown, observed_change: Boolean(changed) } : {}),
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

// Not awaited: for `ms` after a launch, guard ONE window of a process this call demonstrably created.
// - boundHwnd given (the open proved ownership): only that hwnd's focus is guarded.
// - boundHwnd null (win_open timed out): watch the created pid; exactly one distinct new hwnd must exist for
//   the full confirm interval before the first registration, park or restore (lib/launch-pick.mjs lateBindStep).
//   A second hwnd during the confirm leaves both untouched; an hwnd arriving after binding is never touched.
// Hands focus back at most once (never while the user is actively giving input).
function watchLaunch({ fgBefore, pid, boundHwnd, seenHwnds = [], beforeIds, ms, park, agentDevice, confirmDelayMs = 100 }) {
  if (!pid || ms <= 0) return;
  const end = performance.now() + ms;
  let bind = initLateBind({ beforeIds, confirmDelayMs, boundHwnd, seenHwnds });

  (async () => {
    while (performance.now() < end) {
      await sleep(bind.phase === "confirm" ? 50 : 200);
      let wl = null;
      if (bind.phase !== "bound") {
        wl = await winWorker.call("list_windows", { pid, include_minimized: false, include_monitors: false }, 5000, { soft: true }).catch(() => null);
      }
      const r = lateBindStep(bind, { now: performance.now(), windows: wl ? (wl.ok ? wl.windows || [] : null) : [] });
      bind = r.state;
      if (r.action === "abandon") return;
      if (r.action === "wait") continue;
      const hwnd = bind.hwnd;
      if (r.action === "bind") {
        const w = (wl?.windows || []).find((x) => x.hwnd === hwnd);
        ownedHwnds.set(hwnd, pid);
        if (park && w && !(agentDevice && w.monitor === agentDevice)) {
          // Big windows fill the park area; small ones (dialogs, splash) keep their size, centred in it.
          const big = w.bounds && w.bounds.width >= 800 && w.bounds.height >= 600;
          await winWorker.call("set_frame", { hwnd, park: true, keep_size: !big }, 5000, { soft: true }).catch(() => null);
        }
      }
      if (!fgBefore) continue;
      const now = await foregroundHwnd();
      if (now && now === hwnd && now !== fgBefore) {
        const rr = await winWorker
          .call("restore_foreground", { hwnd: fgBefore, expected: now, min_idle_ms: 200 }, 5000, { soft: true })
          .catch(() => null);
        if (rr?.restored) return; // handed back once: done
      }
    }
  })().catch(() => {});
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
      return handleWinOpen(args);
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
      for (let i = 0; i < calls.length; i++) {
        if (ctx.isCancelled?.()) {
          return { ok: false, cancelled: true, error: `Batch cancelled before call ${i + 1}`, elapsed_ms: Math.round(performance.now() - t0), results: out };
        }
        const item = calls[i];
        if (!item?.tool || item.tool === "run_batch") {
          return { ok: false, error: `Invalid batch tool: ${item?.tool}`, results: out };
        }
        const resolvedArgs = resolveBatchValue(item.args || {}, out);
        const r = await dispatchTool(item.tool, resolvedArgs, ctx);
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
    if (!obj || typeof obj !== "object" || !obj.ok) return obj;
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
    logPerf({ tool: name, ok: !isErr, ms: Math.round(performance.now() - t0), resBytes: Buffer.byteLength(text, "utf8"), images: images.length || undefined, ...(steps ? { steps } : {}) });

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
    logPerf({ tool: name, ok: false, ms: Math.round(performance.now() - t0), error: err.message });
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
