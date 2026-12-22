#!/usr/bin/env node
/**
 * FastWinCUA Cua Driver companion (Track A) — Hardened, zero-focus-steal MCP stdio proxy for cua-driver.exe.
 *
 * Key upgrades over v2 (addresses every Council Round 2 finding):
 * - Background launch: launches Edge directly to URL via native/fastwincua-win.exe
 *   (`CreateProcess` + `SW_SHOWNOACTIVATE`) — no `about:blank`, no foreground `Return`.
 *   Foreground HWND is sampled before/after and reported as `focus_changed`.
 * - Owned-window tracking: claims a new Edge window only when exactly ONE new candidate
 *   appears AND its address bar shows the random `:~:fwc=` marker added to the launch URL;
 *   never hijacks user windows or minimized windows (`x=-32000`).
 * - Verified navigation & fresh non-monotonic polling: rejects driver `isError`, tracks
 *   latest valid text (never monotonic max), fails loudly if launch fails. Never moves windows.
 * - Zero-cost default: uses <1 ms local triage & chunk ranking (free); TypeSafe Jev is
 *   strictly opt-in (`use_jev: true`) with full-payload privacy blocklisting.
 * - Adds `fast_app_open`: 1-call background launch/find (window not moved) + lean UIA tree
 *   for ANY Windows desktop app (Notepad, Calculator, Settings, Resolve, Electron, etc.).
 * - Protocol hygiene: serialized composite mutex, `notifications/cancelled` AbortController,
 *   drops late internal `__cua_proxy_*` replies, strips `progressToken` from forwarded `_meta`,
 *   guards bidirectional JSON-RPC `method` checks, compact single-copy response payloads.
 */

import { spawn } from "node:child_process";
import { WinWorker } from "./lib/win-worker.mjs";
import { randomBytes } from "node:crypto";
import { createInterface } from "node:readline";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  HOST_PLAYBOOK_INSTRUCTIONS,
  TOTAL_BUDGET_BYTES,
  curateTools,
} from "./lib/schema-curate.mjs";
import { initPick, step as pickStep, provenPidOf, createdByCall, timeoutRestoreAllowed } from "./lib/launch-pick.mjs";

// The proxy never moves windows and makes no monitor assumptions: windows open where Windows places them. An agent
// that wants a window on a given screen calls set_window_frame itself.
import {
  isBlankOrNtp,
  isBrowserErrorPage,
  localRankItems,
  localTriagePage,
  splitCandidateChunks,
} from "./lib/triage-local.mjs";
import { isValidHttpUrl, pickElement, rankItems, triagePage } from "./lib/reflex-jev.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const TARGET_EXE =
  process.env.CUA_DRIVER_EXE ||
  path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local"), "Programs", "Cua", "cua-driver", "bin", "cua-driver.exe");
const EDGE_EXE =
  process.env.CUA_EDGE_EXE ||
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";
// The profile folder fast_web_open works in: the user's own. Tests set CUA_EDGE_USER_DATA to a throwaway folder, so
// they never touch the user's browser.
const EDGE_USER_DATA_OVERRIDE = process.env.CUA_EDGE_USER_DATA || "";
const EDGE_USER_DATA =
  EDGE_USER_DATA_OVERRIDE ||
  path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local"), "Microsoft", "Edge", "User Data");
const NATIVE_WIN_EXE = path.join(__dirname, "native", "fastwincua-win.exe");
const PROFILE = (process.env.CUA_PROXY_PROFILE || "compact").toLowerCase();
const PERF_LOG_PATH = path.join(__dirname, "logs", "perf.jsonl");
const MAX_LOG_BYTES = 512 * 1024;
const INTERNAL_ID_PREFIX = "__cua_proxy_";

const COMPOSITE_NAMES = new Set(["fast_web_open", "fast_app_open", "fast_reflex"]);

function clampInt(val, min, max, fallback) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

function logPerf(entry) {
  try {
    fs.mkdirSync(path.dirname(PERF_LOG_PATH), { recursive: true });
    if (fs.existsSync(PERF_LOG_PATH) && fs.statSync(PERF_LOG_PATH).size > MAX_LOG_BYTES) {
      fs.renameSync(PERF_LOG_PATH, PERF_LOG_PATH + ".1");
    }
    fs.appendFileSync(PERF_LOG_PATH, JSON.stringify({ ts: new Date().toISOString(), ...entry }) + "\n");
  } catch {
    // Logging is best-effort.
  }
}

// The machine-readable code of a failed tool result, for the perf log. Only the code: driver messages can quote what
// was on the screen, and that must not be written to disk.
function failureCode(result) {
  if (!result?.isError) return {};
  let code = result.structuredContent?.code;
  if (!code) try { const r = JSON.parse(result.content?.[0]?.text || "{}"); code = r.code || r.page_state; } catch {}
  return { code: typeof code === "string" && /^[\w.-]{1,60}$/.test(code) ? code : "uncoded" };
}

// Allow-list `_meta` keys forwarded to internal driver calls (strip `progressToken`!).
function sanitizeForwardMeta(meta) {
  if (!meta || typeof meta !== "object") return undefined;
  const out = {};
  let hasKeys = false;
  for (const [k, v] of Object.entries(meta)) {
    if (k === "progressToken") continue;
    out[k] = v;
    hasKeys = true;
  }
  return hasKeys ? out : undefined;
}

// Async FIFO mutex to serialize window-owning composite operations.
let compositeQueue = Promise.resolve();
function withCompositeLock(fn) {
  const run = compositeQueue.then(fn, fn);
  compositeQueue = run.catch(() => {});
  return run;
}

// Track ONLY windows created by this proxy session so we never hijack user windows.
const ownedEdgeWindows = new Map(); // window_id -> { pid }
const inFlightComposite = new Map(); // String(clientId) -> AbortController
// Origins observed directly from Edge's address bar via fast_web_open in this session.
const verifiedWebOrigins = new Set();
const MAX_VERIFIED_ORIGINS = 200;

function recordVerifiedWebOrigin(url) {
  if (!isValidHttpUrl(url)) return;
  try {
    const origin = new URL(url).origin;
    if (verifiedWebOrigins.size >= MAX_VERIFIED_ORIGINS && !verifiedWebOrigins.has(origin)) {
      const oldest = verifiedWebOrigins.values().next().value;
      if (oldest) verifiedWebOrigins.delete(oldest);
    }
    verifiedWebOrigins.add(origin);
  } catch {
    // Ignore unparseable URLs.
  }
}

// Spawn underlying cua-driver.exe mcp.
const childArgs = ["mcp", "--cursor-reduced-motion", "on", ...process.argv.slice(2)];
const child = spawn(TARGET_EXE, childArgs, {
  stdio: ["pipe", "pipe", "inherit"],
  windowsHide: true,
});

const clientReqMeta = new Map();
const internalPending = new Map();
let internalSeq = 0;

function sendToClient(obj) {
  process.stdout.write(JSON.stringify(obj) + "\n");
}

function throwIfAborted(signal) {
  if (signal?.aborted) {
    const err = new Error("Request cancelled by client");
    err.cancelled = true;
    throw err;
  }
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      const err = new Error("Request cancelled by client");
      err.cancelled = true;
      reject(err);
      return;
    }
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      const err = new Error("Request cancelled by client");
      err.cancelled = true;
      reject(err);
    };
    if (signal) signal.addEventListener("abort", onAbort, { once: true });
  });
}

function callDriverTool(name, args = {}, { timeoutMs = 15000, meta = undefined, signal = undefined } = {}) {
  throwIfAborted(signal);
  const id = `${INTERNAL_ID_PREFIX}${++internalSeq}`;
  const params = { name, arguments: args };
  const fwdMeta = sanitizeForwardMeta(meta);
  if (fwdMeta !== undefined) params._meta = fwdMeta;
  const req = { jsonrpc: "2.0", id, method: "tools/call", params };

  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      internalPending.delete(id);
      if (!child.stdin.destroyed) {
        child.stdin.write(
          JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: id } }) + "\n"
        );
      }
      const err = new Error("Request cancelled by client");
      err.cancelled = true;
      reject(err);
    };
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener("abort", onAbort);
      internalPending.delete(id);
      reject(new Error(`Internal cua-driver call ${name} timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    if (signal) signal.addEventListener("abort", onAbort, { once: true });
    internalPending.set(id, {
      resolve: (v) => {
        if (signal) signal.removeEventListener("abort", onAbort);
        resolve(v);
      },
      reject: (e) => {
        if (signal) signal.removeEventListener("abort", onAbort);
        reject(e);
      },
      timer,
    });

    if (child.stdin.destroyed) {
      clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", onAbort);
      internalPending.delete(id);
      reject(new Error("cua-driver stdin closed"));
      return;
    }
    child.stdin.write(JSON.stringify(req) + "\n");
  });
}

// One persistent native helper (plan step 4, lib/win-worker.mjs) instead of a process spawn per probe. This
// instance only answers foreground, restore_foreground, launch_bg and process_* (never UIA reads), so its queue
// stays short. Lazy start; probes are soft (null on timeout) and never restart it.
const nativeWorker = new WinWorker({ exe: NATIVE_WIN_EXE });

// Foreground HWND (raw GetForegroundWindow), or null when unmeasurable.
async function getForegroundHwnd(timeoutMs = 300) {
  if (!fs.existsSync(NATIVE_WIN_EXE)) return null;
  const f = await nativeWorker.foreground(timeoutMs);
  return f ? f.hwnd : null;
}

// A few worker commands, answered in order. Returns the results (null entries for unanswered ones), or null
// when the helper is missing.
async function nativeOneShot(cmds, timeoutMs = 1500) {
  if (!fs.existsSync(NATIVE_WIN_EXE)) return null;
  return Promise.all(cmds.map((c) => nativeWorker.probe(c.cmd, c.params || {}, timeoutMs)));
}

// Foreground hwnd plus its pid (UWP frames resolved to the hosted app), or null when unmeasurable.
async function getForegroundInfo() {
  if (!fs.existsSync(NATIVE_WIN_EXE)) return null;
  const f = await nativeWorker.foreground();
  return f ? { hwnd: f.hwnd, pid: f.pid } : null;
}

// If a window this tool just opened took keyboard focus, hand focus back to the user's previous window.
// Only acts when the CURRENT foreground window is exactly `ourHwnd`, so it never fights the user's own switching.
async function giveFocusBack(prevHwnd, ourHwnd) {
  if (!prevHwnd || !ourHwnd || prevHwnd === ourHwnd || !fs.existsSync(NATIVE_WIN_EXE)) return false;
  if ((await getForegroundHwnd()) !== ourHwnd) return false;
  // `expected`: the helper restores only if ourHwnd is STILL the foreground at that instant.
  const r = await nativeWorker.restoreForeground(prevHwnd, ourHwnd).catch(() => null);
  return Boolean(r?.restored);
}

function focusChanged(before, after) {
  if (before === null || after === null) return null; // Unmeasured.
  return before !== after;
}

// Launch an exe directly with Win32 CreateProcess + SW_SHOWNOACTIVATE (background launch).
// A hang kills the helper and rejects; the launch is never retried (it may have happened).
async function launchWin32Bg(exePath, args = []) {
  if (!fs.existsSync(NATIVE_WIN_EXE)) throw new Error(`Missing native helper ${NATIVE_WIN_EXE}; run native/build.ps1`);
  let parsed;
  try { parsed = await nativeWorker.launchBg(exePath, args, 5000); }
  catch (e) { throw new Error(`launchWin32Bg failed: ${e.message}`); }
  if (!parsed?.ok) throw new Error(parsed?.error || "launchWin32Bg returned ok:false");
  return parsed;
}

function extractTextFromMcpResult(res) {
  if (!res) return "";
  if (typeof res.structuredContent?.text === "string") return res.structuredContent.text;
  if (Array.isArray(res.content)) {
    return res.content
      .filter((c) => c && c.type === "text" && typeof c.text === "string")
      .map((c) => c.text)
      .join("\n");
  }
  return "";
}

function extractWindows(res) {
  if (res?.isError) return [];
  const topPid = typeof res?.structuredContent?.pid === "number" ? res.structuredContent.pid : null;
  if (Array.isArray(res?.structuredContent?.windows)) {
    return res.structuredContent.windows.map((w) => ({
      ...w,
      pid: typeof w.pid === "number" ? w.pid : topPid,
    }));
  }
  const txt = extractTextFromMcpResult(res);
  const out = [];
  for (const line of txt.split(/\r?\n/)) {
    const pidM = line.match(/\bpid[\s=:]+(\d+)/i);
    const widM = line.match(/\b(?:window_id|hwnd)[\s=:]+(\d+)/i);
    if (pidM && widM) {
      const titleM = line.match(/"([^"]+)"/);
      out.push({ pid: Number(pidM[1]), window_id: Number(widM[1]), title: titleM ? titleM[1] : "" });
    }
  }
  return out;
}

function isBrowserPopup(win) {
  const b = win?.bounds || win?.frame;
  if (b) {
    const w = b.width ?? ((b.right ?? 0) - (b.left ?? 0));
    const h = b.height ?? ((b.bottom ?? 0) - (b.top ?? 0));
    if (w > 0 && h > 0 && (w < 500 || h < 400)) return true;
  }
  if (/^translate\b/i.test(String(win?.title || ""))) return true;
  return false;
}

function isMinimizedOrOffscreen(win) {
  if (!win) return true;
  if (win.minimized === true || win.is_minimized === true) return true;
  const b = win.bounds || win.frame;
  if (b) {
    const x = b.x ?? b.left ?? 0;
    const y = b.y ?? b.top ?? 0;
    if (x <= -10000 || y <= -10000) return true;
  }
  return false;
}

// Ownership marker for fast_web_open. It rides in the URL's *fragment directive* (`:~:`), which
// Chromium/Edge keep in the address bar but strip from the page's own `location`, so the page,
// its hash router and its server never see it; an unknown directive like `fwc=` is ignored.
// No fragment -> `#:~:fwc=<m>`; fragment without a directive -> `<frag>:~:fwc=<m>`;
// fragment that already has a directive -> `&fwc=<m>`.
function addOwnershipMarker(url, marker) {
  const hashAt = url.indexOf("#");
  if (hashAt < 0) return `${url}#:~:${marker}`;
  return url.slice(hashAt + 1).includes(":~:") ? `${url}&${marker}` : `${url}:~:${marker}`;
}

function stripOwnershipMarker(url, marker) {
  let out = url.replace(`:~:${marker}`, ":~:").replace(`&${marker}`, "");
  out = out.replace(/:~:$/, "");
  return out.endsWith("#") ? out.slice(0, -1) : out;
}

// Read Edge's address bar for one window (narrow UIA query, no screenshot).
// Returns { text, url } where text is the raw tree text (null if the read failed) and url is the
// address bar value when it is a full http(s) URL (null otherwise).
const ADDRESS_BAR_QUERY = "Address and search bar";
async function readAddressBar(pid, windowId, callOpts, session) {
  const res = await callDriverTool(
    "get_window_state",
    { pid, window_id: windowId, include_screenshot: false, query: ADDRESS_BAR_QUERY, max_elements: 80, max_depth: 18, ...(session ? { session } : {}) },
    { ...callOpts, timeoutMs: 4000 }
  ).catch(() => null);
  if (!res || res.isError) return { text: null, url: null };
  const text = extractTextFromMcpResult(res);
  let url = null;
  for (const line of text.split(/\r?\n/)) {
    if (!/address/i.test(line)) continue;
    const m = line.match(/\bvalue="(https?:\/\/[^"\s]+)"/i);
    if (m) {
      url = m[1];
      break;
    }
  }
  return { text, url };
}

function findTokenByPattern(uiaRes, regex) {
  if (!uiaRes || uiaRes.isError) return null;
  const txt = extractTextFromMcpResult(uiaRes);
  const snapM = txt.match(/\bsnapshot_id=([a-zA-Z0-9_-]+)/);
  if (!snapM) return null;
  const snapId = snapM[1];
  for (const line of txt.split(/\r?\n/)) {
    if (regex.test(line)) {
      const idxM = line.match(/\[(\d+)\]/);
      if (idxM) return `${snapId}:${idxM[1]}`;
    }
  }
  return null;
}

// Tabs in a browser window, or null when they cannot be counted for certain.
async function countTabs(windowId) {
  const r = await nativeWorker.probe("browser_tabs", { hwnd: windowId }, 2500);
  return r?.ok && Number.isInteger(r.tabs) ? r.tabs : null;
}

// The windows of the Edge running on the user's profile. Other Edge processes (FastWinCUA's isolated browser) have
// their own pid. Returns { pid, windows }: pid 0 = that Edge is not running, null = unknown.
async function userEdge(allEdgeWindows) {
  const r = await nativeWorker.probe("browser_pid", { user_data_dir: EDGE_USER_DATA }, 1500);
  const pid = r?.ok ? r.pid : null;
  return { pid, windows: pid ? allEdgeWindows.filter((w) => w.pid === pid && !isBrowserPopup(w)) : [] };
}

// Close a proxy-owned window and verify it is gone. Returns true only when verified closed.
// Closing a window closes every tab in it, so it must hold exactly one: the user may have moved tabs into it, and
// Edge can restore or open the user's tabs there. More tabs, or a count we cannot be sure of = left open.
// First re-checks that this exact window_id still exists under the SAME pid it was claimed with
// (an HWND can be reused by another process); if not, it does nothing and returns false.
async function closeWindowBg(pid, windowId, callOpts, session, verifyMs = 1000) {
  const pre = await callDriverTool("list_windows", { pid, ...(session ? { session } : {}) }, callOpts).catch(() => null);
  if (!pre || pre.isError) return false;
  const still = extractWindows(pre).find((w) => w.window_id === windowId);
  if (!still || still.pid !== pid) return false;
  if ((await countTabs(windowId)) !== 1) return false;
  const st = await callDriverTool(
    "get_window_state",
    { pid, window_id: windowId, include_screenshot: false, query: "Close", max_elements: 20, max_depth: 5, ...(session ? { session } : {}) },
    callOpts
  ).catch(() => null);
  const closeTok = findTokenByPattern(st, /Button\s+"Close"/i);
  if (!closeTok) return false;
  const res = await callDriverTool(
    "click",
    { pid, window_id: windowId, element_token: closeTok, action: "invoke", delivery_mode: "background", ...(session ? { session } : {}) },
    callOpts
  ).catch(() => null);
  if (!res || res.isError) return false;
  return waitWindowGone(pid, windowId, callOpts, session, verifyMs);
}

// True only when list_windows succeeds AND no longer lists the window (unknown = not gone).
async function waitWindowGone(pid, windowId, callOpts, session, verifyMs = 1000) {
  const deadline = performance.now() + verifyMs;
  for (;;) {
    const lr = await callDriverTool("list_windows", { pid, ...(session ? { session } : {}) }, callOpts).catch(() => null);
    if (lr && !lr.isError && !extractWindows(lr).some((w) => w.window_id === windowId)) return true;
    if (performance.now() >= deadline) return false;
    await sleep(100, callOpts?.signal).catch(() => {});
    if (callOpts?.signal?.aborted) return false;
  }
}

async function handleFastWebOpen(args, meta, signal) {
  return withCompositeLock(async () => {
    const t0 = performance.now();
    const phases = {};
    const callOpts = { meta, signal };
    const {
      url,
      extract_query,
      filter_goal,
      triage = true,
      use_jev = false,
      close_previous = true,
      session,
    } = args || {};

    const maxWaitMs = clampInt(args?.max_wait_ms, 500, 15000, 6000);
    const minChars = clampInt(args?.min_chars, 50, 5000, 350);
    const maxChars = clampInt(args?.max_chars, 500, 24000, 12000);

    if (!url || typeof url !== "string" || !/^https?:\/\//i.test(url)) {
      return {
        isError: true,
        content: [{ type: "text", text: JSON.stringify({ ok: false, error: "fast_web_open requires a valid http(s) url." }) }],
      };
    }

    // 1. Snapshot existing Edge windows (strictly read-only; never touch user-owned windows).
    const tList0 = performance.now();
    const [beforeRes, fgBefore] = await Promise.all([
      callDriverTool("list_windows", { app: "msedge", ...(session ? { session } : {}) }, callOpts),
      getForegroundHwnd(),
    ]);
    if (beforeRes?.isError) {
      return {
        isError: true,
        content: [{ type: "text", text: JSON.stringify({ ok: false, error: `list_windows failed before launch: ${extractTextFromMcpResult(beforeRes)}` }) }],
      };
    }
    const existingWins = extractWindows(beforeRes);
    const beforeIds = new Set(existingWins.map((w) => w.window_id));
    // Starting Edge with no window open brings the user's last tabs back into the window it opens, so there would be
    // no window of our own to read or close. This tool is for a browser the user already has open.
    const edge = await userEdge(existingWins);
    if (edge.windows.length === 0) {
      const error = edge.pid === null
        ? "Could not check whether the user's Edge is open, so nothing was launched."
        : "The user's Edge has no open window. Nothing was launched: starting it would bring back their previous tabs in the same window.";
      return {
        isError: true,
        content: [{ type: "text", text: JSON.stringify({
          ok: false,
          code: edge.pid === null ? "edge_unknown" : "edge_not_open",
          error,
          next: "Ask the user to open Edge, then retry. If the page needs no login, use the fastwincua web_open tool instead.",
        }) }],
      };
    }
    phases.list_before_ms = Math.round(performance.now() - tList0);

    // Forget owned ids that no longer exist, or now belong to another pid (HWNDs can be reused).
    for (const [wid, info] of [...ownedEdgeWindows.entries()]) {
      const live = existingWins.find((w) => w.window_id === wid);
      if (!live || live.pid !== info.pid) ownedEdgeWindows.delete(wid);
    }

    // Track prior proxy-owned Edge windows (same id AND same pid) to close after the new window opens.
    const prevOwnedToClose = close_previous
      ? existingWins.filter((w) => ownedEdgeWindows.get(w.window_id)?.pid === w.pid)
      : [];

    // Unique ownership marker, proven later by reading the new window's address bar.
    const marker = `fwc=${randomBytes(6).toString("hex")}`;
    const launchUrl = addOwnershipMarker(url, marker);

    // 2. Launch Edge directly to target URL via Win32 SW_SHOWNOACTIVATE (background launch).
    const tLaunch0 = performance.now();
    try {
      await launchWin32Bg(EDGE_EXE, [
        ...(EDGE_USER_DATA_OVERRIDE ? [`--user-data-dir=${EDGE_USER_DATA_OVERRIDE}`] : []),
        "--new-window",
        "--disable-features=Translate",
        "--mute-audio",
        launchUrl,
      ]);
    } catch (err) {
      return {
        isError: true,
        content: [{ type: "text", text: JSON.stringify({ ok: false, error: err.message, phases_ms: phases }) }],
      };
    }
    phases.launch_ms = Math.round(performance.now() - tLaunch0);

    // 3. Poll briefly (every 100ms, max 4000ms) for the newly created Edge HWND.
    // Claim ONLY when exactly one new candidate exists, confirmed by a second read; if the user
    // opens an Edge window meanwhile (>1 candidate) claim nothing so we never touch theirs.
    const tFind0 = performance.now();
    let pid = null;
    let windowId = null;
    let winTitle = "";
    let ambiguous = null;
    const listNewCandidates = async () => {
      const afterRes = await callDriverTool("list_windows", { app: "msedge", ...(session ? { session } : {}) }, callOpts);
      if (afterRes?.isError) return null;
      return extractWindows(afterRes).filter(
        (w) => !beforeIds.has(w.window_id) && !isMinimizedOrOffscreen(w) && !isBrowserPopup(w)
      );
    };
    const findDeadline = tFind0 + 4000;
    while (!windowId && !ambiguous && performance.now() < findDeadline) {
      await sleep(100, signal);
      const cands = await listNewCandidates();
      if (!cands || cands.length === 0) continue;
      if (cands.length > 1) {
        ambiguous = cands;
        break;
      }
      // Confirm: a user window opening just before/after ours would show up here as a 2nd candidate.
      await sleep(150, signal);
      const confirm = await listNewCandidates();
      if (!confirm) continue;
      if (confirm.length > 1) {
        ambiguous = confirm;
        break;
      }
      if (confirm.length === 1 && confirm[0].window_id === cands[0].window_id) {
        const added = confirm[0];
        pid = added.pid;
        windowId = added.window_id;
        winTitle = added.title || "";
      }
    }
    phases.find_window_ms = Math.round(performance.now() - tFind0);

    if (ambiguous) {
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: JSON.stringify({
              ok: false,
              error:
                `${ambiguous.length} new Edge windows appeared during launch (the user may have opened one), so none was claimed. ` +
                "No window was moved, read or closed; the proxy's new window may remain open. Retry fast_web_open.",
              candidate_window_ids: ambiguous.map((w) => w.window_id),
              phases_ms: phases,
            }),
          },
        ],
      };
    }

    if (!pid || !windowId) {
      // Edge can open the page as a tab in a window the user already had. That window is theirs: say where it went.
      let tabIn = null;
      for (const w of edge.windows) {
        const ab = await readAddressBar(w.pid, w.window_id, callOpts, session);
        if (ab.text?.includes(marker)) { tabIn = w.window_id; break; }
      }
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: JSON.stringify({
              ok: false,
              ...(tabIn
                ? { code: "opened_as_tab", user_window_id: tabIn, error: "Edge opened the page as a tab in the user's own window instead of a new one. That window was not read, moved or closed; the new tab is still there." }
                : { code: "no_new_window", error: "New Edge window did not appear within 4s after launch. The page may have opened as a tab in one of the user's windows." }),
              phases_ms: phases,
            }),
          },
        ],
      };
    }
    // 3b. Prove ownership: the candidate's address bar must show our random marker. A user's own new
    // Edge window cannot carry it. Polls briefly because the omnibox can be empty for a moment.
    const tProof0 = performance.now();
    let markerSeen = false;
    let addressReadOk = false;
    let focusRestored = false;
    let tabs = null; // the window is ours only while our page is its one tab
    const proofDeadline = tProof0 + 2500;
    while (performance.now() < proofDeadline) {
      const ab = await readAddressBar(pid, windowId, callOpts, session);
      if (ab.text !== null) addressReadOk = true;
      if (ab.text !== null && ab.text.includes(marker)) {
        // Our launch opened this window. The user's running Edge activates new windows: give focus straight back.
        if (!markerSeen) focusRestored = await giveFocusBack(fgBefore, windowId);
        markerSeen = true;
        tabs = await countTabs(windowId);
        if (tabs !== null) break;
      }
      await sleep(150, signal);
    }
    phases.ownership_proof_ms = Math.round(performance.now() - tProof0);
    if (!markerSeen) {
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: JSON.stringify({
              ok: false,
              error:
                `New Edge window ${windowId} could not be proven to be the proxy's own: its address bar ` +
                (addressReadOk ? "never showed the launch marker" : "could not be read") +
                ". It was NOT claimed, moved, read or closed (it may be the user's window). Retry, or use the fastwincua web_open tool.",
              candidate_window_id: windowId,
              requested_url: url,
              phases_ms: phases,
            }),
          },
        ],
      };
    }

    if (tabs !== 1) {
      return {
        isError: true,
        content: [{ type: "text", text: JSON.stringify({
          ok: false,
          code: "shared_window",
          error: (tabs === null
            ? `The tabs of new Edge window ${windowId} could not be counted`
            : `New Edge window ${windowId} holds ${tabs} tabs, so some are the user's`) + ". It was NOT claimed, read or closed.",
          candidate_window_id: windowId,
          requested_url: url,
          phases_ms: phases,
        }) }],
      };
    }

    ownedEdgeWindows.set(windowId, { pid });
    focusRestored = (await giveFocusBack(fgBefore, windowId)) || focusRestored; // it can also activate a moment later

    // Sample foreground after the window appeared (resolved later; does not block).
    const fgAfterP = getForegroundHwnd();

    // Close prior proxy-owned Edge window cleanly in background (never touches user windows).
    // Ownership is dropped only once list_windows confirms the window is gone.
    const closePrevFailed = [];
    if (prevOwnedToClose.length > 0) {
      const tClose0 = performance.now();
      for (const oldWin of prevOwnedToClose) {
        const closed = await closeWindowBg(oldWin.pid, oldWin.window_id, callOpts, session);
        if (closed) ownedEdgeWindows.delete(oldWin.window_id);
        else closePrevFailed.push(oldWin.window_id);
      }
      phases.close_prev_ms = Math.round(performance.now() - tClose0);
    }

    // 5. Adaptive render polling via `page({ action: "get_text" })` (latest valid text, never error text).
    // Title is refreshed each poll (in parallel). Settles when long text is stable for 2 polls, or
    // when 3 consecutive polls return identical non-blank text at ANY length (short pages, error pages).
    const tRender0 = performance.now();
    const renderDeadline = tRender0 + maxWaitMs;
    let pageText = "";
    let pollCount = 0;
    let lastLen = 0;
    let stablePolls = 0;
    let prevTxt = null;
    let identicalPolls = 0;
    let settled = "timeout";

    while (performance.now() < renderDeadline) {
      pollCount++;
      const [pageRes, winRes] = await Promise.all([
        callDriverTool(
          "page",
          { action: "get_text", pid, window_id: windowId, ...(session ? { session } : {}) },
          { timeoutMs: 4000, meta, signal }
        ).catch(() => null),
        callDriverTool("list_windows", { pid, ...(session ? { session } : {}) }, callOpts).catch(() => null),
      ]);
      const match = extractWindows(winRes).find((w) => w.window_id === windowId);
      if (match?.title) winTitle = match.title;

      if (pageRes && !pageRes.isError) {
        const txt = extractTextFromMcpResult(pageRes).trim();
        if (!isBlankOrNtp(txt, winTitle)) {
          pageText = txt; // Always keep latest valid text (never monotonic max).
          identicalPolls = txt === prevTxt ? identicalPolls + 1 : 1;
          prevTxt = txt;
          if (identicalPolls >= 3) {
            settled = "identical_3_polls";
            break;
          }
          if (txt.length >= minChars) {
            if (Math.abs(txt.length - lastLen) < 100) {
              stablePolls++;
              if (stablePolls >= 2) {
                settled = "stable_length";
                break;
              }
            } else {
              stablePolls = 0;
            }
            lastLen = txt.length;
          }
        } else {
          prevTxt = null;
          identicalPolls = 0;
        }
      }
      await sleep(250, signal);
    }
    phases.render_extract_ms = Math.round(performance.now() - tRender0);
    phases.render_polls = pollCount;

    // Final URL after redirects, from the address bar (marker removed).
    // When Jev is requested (`use_jev: true`), perform an atomic bracketed capture:
    //   (addressBarBefore -> fresh page(get_text) + list_windows -> addressBarAfter)
    // and require addressBarBefore === addressBarAfter (both valid http(s) URLs) so a mid-read
    // redirect can never pair retained content from one origin with another origin's privacy check.
    const normalizeBoundUrl = (raw) => {
      if (!raw) return null;
      const stripped = stripOwnershipMarker(raw, marker);
      return isValidHttpUrl(stripped) ? stripped : null;
    };

    const tFinal0 = performance.now();
    const abBefore = await readAddressBar(pid, windowId, callOpts, session);
    const urlBefore = normalizeBoundUrl(abBefore.url);
    let finalUrl = urlBefore;
    let jevBound = false;
    let jevRefused = null;

    if (use_jev && (triage || filter_goal)) {
      const tBind0 = performance.now();
      if (!urlBefore) {
        jevRefused =
          "Jev not called: the address bar URL could not be read as a valid http(s) URL before content capture, so origin binding cannot be verified. Local (free) result only.";
      } else {
        const [boundPageRes, boundWinRes] = await Promise.all([
          callDriverTool(
            "page",
            { action: "get_text", pid, window_id: windowId, ...(session ? { session } : {}) },
            { timeoutMs: 4000, meta, signal }
          ).catch(() => null),
          callDriverTool("list_windows", { pid, ...(session ? { session } : {}) }, callOpts).catch(() => null),
        ]);
        const abAfter = await readAddressBar(pid, windowId, callOpts, session);
        const urlAfter = normalizeBoundUrl(abAfter.url);
        const boundMatch = extractWindows(boundWinRes).find((w) => w.window_id === windowId);
        if (boundMatch?.title) winTitle = boundMatch.title;
        // Reflect latest observed URL (null if navigated to non-http(s) or unreadable).
        finalUrl = urlAfter;

        if (!urlAfter) {
          jevRefused =
            "Jev not called: the address bar URL could not be verified as a valid http(s) URL after content capture, so origin stability could not be verified. Local (free) result only.";
        } else if (urlBefore !== urlAfter) {
          jevRefused =
            "Jev not called: the address bar URL changed mid-read (possible redirect during content capture), so origin stability could not be verified. Local (free) result only.";
        } else if (!boundPageRes || boundPageRes.isError) {
          jevRefused =
            "Jev not called: fresh page text capture failed during bracketed origin check (retained poll text is not sent). Local (free) result only.";
        } else {
          const boundTxt = extractTextFromMcpResult(boundPageRes).trim();
          if (isBlankOrNtp(boundTxt, winTitle)) {
            jevRefused =
              "Jev not called: bound page text capture returned blank/NTP content. Local (free) result only.";
          } else {
            pageText = boundTxt;
            jevBound = true;
          }
        }
      }
      phases.origin_bind_ms = Math.round(performance.now() - tBind0);
    }
    phases.final_url_ms = Math.round(performance.now() - tFinal0);
    // The text came from the window's active tab. With a second tab it may be the user's page: do not return it.
    // Checked after every read whose text is returned (here, and after the extract_query read below).
    const refuseIfShared = async () => {
      if ((await countTabs(windowId)) === 1) return null;
      ownedEdgeWindows.delete(windowId);
      return {
        isError: true,
        content: [{ type: "text", text: JSON.stringify({
          ok: false,
          code: "shared_window",
          error: `Edge window ${windowId} gained another tab (or closed) while the page loaded, so its text may be the user's. Nothing was returned and the window was left as it is.`,
          window_id: windowId,
          requested_url: url,
          phases_ms: phases,
        }) }],
      };
    };
    const shared = await refuseIfShared();
    if (shared) return shared;
    if (finalUrl) recordVerifiedWebOrigin(finalUrl);

    const fgAfter = await fgAfterP;
    const focus_changed = focusChanged(fgBefore, fgAfter);

    if (isBlankOrNtp(pageText, winTitle)) {
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: JSON.stringify({
              ok: false,
              error: `Navigation to ${url} did not render page content within ${maxWaitMs}ms (window title: "${winTitle}").`,
              pid,
              window_id: windowId,
              title: winTitle,
              requested_url: url,
              ...(finalUrl ? { final_url: finalUrl } : {}),
              focus_changed,
              phases_ms: phases,
            }),
          },
        ],
      };
    }

    // Browser network/navigation error page (ERR_*, "can't reach this page", DNS_PROBE, ...): navigation failed.
    if (isBrowserErrorPage(pageText, winTitle)) {
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: JSON.stringify({
              ok: false,
              error: `Navigation to ${url} failed: the browser showed an error page.`,
              page_state: "error_page",
              pid,
              window_id: windowId,
              title: winTitle,
              requested_url: url,
              ...(finalUrl ? { final_url: finalUrl } : {}),
              focus_changed,
              phases_ms: phases,
              text: pageText.slice(0, 800),
            }),
          },
        ],
      };
    }

    // 6. Optional focused UIA extract (no screenshot!).
    let uiaTree = null;
    if (extract_query) {
      const tUia0 = performance.now();
      const uiaRes = await callDriverTool(
        "get_window_state",
        {
          pid,
          window_id: windowId,
          include_screenshot: false,
          max_elements: 100,
          max_depth: 12,
          query: extract_query,
          ...(session ? { session } : {}),
        },
        callOpts
      ).catch(() => null);
      if (uiaRes && !uiaRes.isError) {
        uiaTree = extractTextFromMcpResult(uiaRes).slice(0, 6000);
      }
      phases.uia_extract_ms = Math.round(performance.now() - tUia0);
      const sharedSince = await refuseIfShared();
      if (sharedSince) return sharedSince;
    }

    // 7. Page triage & optional ranking: FREE <1ms local by default; Jev strictly opt-in (`use_jev: true`).
    let triageResult = null;
    let matchesResult = null;
    let jevCostUsd = 0;
    // Jev's privacy/origin check requires atomically bound (addressBarBefore === addressBarAfter)
    // valid http(s) URL + fresh content. Otherwise refuse Jev and fall back to local (free).
    if (use_jev && (triage || filter_goal) && !jevRefused && (!jevBound || !finalUrl)) {
      jevRefused =
        "Jev not called: origin and content could not be atomically verified against a valid http(s) address bar URL. Local (free) result only.";
    }

    if (triage || filter_goal) {
      const tTriage0 = performance.now();
      if (!use_jev || jevRefused) {
        // Track A cannot read document.readyState; text that settled (stable/identical polls) is
        // treated as "complete" so short-but-final pages are not labelled still-loading.
        if (triage) {
          triageResult = localTriagePage({
            url: finalUrl || url,
            title: winTitle,
            text: pageText,
            ...(settled !== "timeout" ? { ready_state: "complete" } : {}),
          });
        }
        if (filter_goal) {
          const chunks = splitCandidateChunks(pageText);
          matchesResult = localRankItems({ goal: filter_goal, items: chunks });
        }
        phases.local_triage_ms = Number((performance.now() - tTriage0).toFixed(2));
      } else {
        const tasks = [];
        if (triage) {
          tasks.push(
            triagePage({ url: finalUrl, title: winTitle, text: pageText, signal })
              .then((r) => {
                triageResult = r;
                if (r?.estCostUsd) jevCostUsd += r.estCostUsd;
              })
              .catch((e) => {
                triageResult = { ok: false, error: e.message };
              })
          );
        }
        if (filter_goal) {
          const chunks = splitCandidateChunks(pageText);
          tasks.push(
            rankItems({ goal: filter_goal, items: chunks, url: finalUrl, title: winTitle, signal })
              .then((r) => {
                matchesResult = r;
                if (r?.estCostUsd) jevCostUsd += r.estCostUsd;
              })
              .catch((e) => {
                matchesResult = { ok: false, error: e.message };
              })
          );
        }
        await Promise.all(tasks);
        phases.jev_ms = Math.round(performance.now() - tTriage0);
      }
    }

    const trimmedText = pageText.length > maxChars ? pageText.slice(0, maxChars) + "\n…[truncated]" : pageText;
    const payload = {
      ok: true,
      elapsed_ms: Math.round(performance.now() - t0),
      phases_ms: phases,
      pid,
      window_id: windowId,
      title: winTitle,
      requested_url: url,
      ...(finalUrl ? { final_url: finalUrl } : {}),
      settled,
      focus_changed,
      ...(focusRestored ? { focus_restored: true } : {}),
      ...(closePrevFailed.length > 0 ? { close_prev_failed: closePrevFailed } : {}),
      text_chars: pageText.length,
      text: trimmedText,
      ...(uiaTree ? { uia_tree: uiaTree } : {}),
      ...(triageResult ? { triage: triageResult } : {}),
      ...(matchesResult ? { matches: matchesResult } : {}),
      ...(jevCostUsd > 0 ? { jev_cost_usd: Number(jevCostUsd.toFixed(6)) } : {}),
      ...(jevRefused ? { jev_refused: jevRefused } : {}),
    };

    return { content: [{ type: "text", text: JSON.stringify(payload) }] };
  });
}

async function handleFastAppOpen(args, meta, signal) {
  return withCompositeLock(async () => {
    const t0 = performance.now();
    const phases = {};
    const callOpts = { meta, signal };
    const {
      app,
      path: exePath,
      aumid,
      args: cliArgs = [],
      reuse_existing = true,
      query,
      session,
    } = args || {};

    const maxElements = clampInt(args?.max_elements, 10, 400, 150);
    const maxDepth = clampInt(args?.max_depth, 2, 20, 12);
    const waitMs = clampInt(args?.wait_ms, 500, 10000, 3500);

    if (!app || typeof app !== "string") {
      return {
        isError: true,
        content: [{ type: "text", text: JSON.stringify({ ok: false, error: "fast_app_open requires an `app` string." }) }],
      };
    }

    // Pre-launch process snapshot (launch ownership proof for cua-driver launches); runs alongside step 1.
    const preSnapP = nativeOneShot([{ cmd: "process_snapshot" }])
      .then((r) => (r?.[0]?.ok ? { pids: new Set(r[0].pids), now_ft_ms: r[0].now_ft_ms } : null))
      .catch(() => null);

    // 1. Check for existing non-minimized window matching `app`.
    const tList0 = performance.now();
    const [beforeRes, fgBefore] = await Promise.all([
      callDriverTool("list_windows", { app, ...(session ? { session } : {}) }, callOpts),
      getForegroundHwnd(),
    ]);
    phases.list_ms = Math.round(performance.now() - tList0);
    if (!beforeRes || beforeRes.isError) {
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: JSON.stringify({
              ok: false,
              error: `list_windows failed before launch: ${beforeRes ? extractTextFromMcpResult(beforeRes) : "no response"}`,
              phases_ms: phases,
            }),
          },
        ],
      };
    }
    const existing = extractWindows(beforeRes);
    const beforeIds = new Set(existing.map((w) => w.window_id));
    // Only windows that were minimized before launch may be "the" app window when no new HWND
    // appears (single-instance apps restore their existing window instead of creating one).
    // Restored windows are NEVER claimed as newly created owned.
    const beforeMinimizedIds = new Set(existing.filter((w) => isMinimizedOrOffscreen(w)).map((w) => w.window_id));

    let target = reuse_existing ? existing.find((w) => !isMinimizedOrOffscreen(w)) : null;
    let launched = false;
    let ownershipProven = null; // "created_by_process" | "created_by_activation" | null (lib/launch-pick.mjs)
    let ownedByLaunch = false;
    let windowCreated = false;
    let launchedPid = null;
    let provenPid = null;
    let launchKind = "created_by_process";

    // 2. Launch hidden if not already running (or reuse_existing: false).
    if (!target) {
      launched = true;
      const tLaunch0 = performance.now();
      let launchWins = [];
      if (exePath && fs.existsSync(exePath) && fs.existsSync(NATIVE_WIN_EXE)) {
        // Our own CreateProcess: its pid is proof-capable by construction.
        const lb = await launchWin32Bg(exePath, Array.isArray(cliArgs) ? cliArgs : []);
        if (typeof lb?.pid === "number" && lb.pid > 0) launchedPid = lb.pid;
        provenPid = provenPidOf(lb);
      } else {
        const launchArgs = {
          ...(aumid ? { aumid } : exePath ? { path: exePath } : { name: app }),
          ...(Array.isArray(cliArgs) && cliArgs.length > 0 ? { additional_arguments: cliArgs } : {}),
          ...(session ? { session } : {}),
        };
        const lr = await callDriverTool("launch_app", launchArgs, callOpts);
        if (lr?.isError) {
          return {
            isError: true,
            content: [{ type: "text", text: JSON.stringify({ ok: false, error: extractTextFromMcpResult(lr), phases_ms: phases }) }],
          };
        }
        const sp = lr?.structuredContent?.pid;
        if (typeof sp === "number" && sp > 0) launchedPid = sp;
        else {
          const m = extractTextFromMcpResult(lr).match(/\bpid[\s=:"]+(\d+)/i);
          if (m) launchedPid = Number(m[1]);
        }
        launchWins = extractWindows(lr);
        if (lr?.structuredContent?.bundle_id) launchKind = "created_by_activation"; // cua-driver sets it for packaged activations
        // cua-driver's pid (ShellExecuteEx or packaged activation) is proof only when this call created it:
        // absent from the pre-launch process snapshot AND created at/after that snapshot (one FILETIME clock).
        const snap = await preSnapP;
        if (launchedPid && snap) {
          const info = await nativeOneShot([{ cmd: "process_info", params: { pid: launchedPid } }]);
          const created = createdByCall({
            pid: launchedPid,
            prePids: snap.pids,
            createdFtMs: info?.[0]?.created_ft_ms,
            callStartFtMs: snap.now_ft_ms,
          });
          if (created) provenPid = launchedPid;
        }
      }
      phases.launch_ms = Math.round(performance.now() - tLaunch0);

      // Find the launched window (lib/launch-pick.mjs, proxy policy):
      // - `newCands`: genuinely new visible HWNDs; `restored`: pre-existing minimized windows that became visible.
      // - Proof: exactly one new hwnd in a pid this call created, held through a 150 ms confirm -> owned.
      // - A new hwnd in the launched-but-unproven pid is returned with owned:false.
      // - allowSoleNewWindow:false: a sole new window in another pid (second Notepad hand-off) is refused.
      // - Three identical reads of a restored-from-minimized window return it, never owned.
      // TODO(deepen-perf 1c): each poll is a cua-driver list_windows round trip, not a worker call. Measure its
      // p50 first, then set the poll to max(20 ms, 2 x p50). Until then the old 120 ms interval stays.
      const toObs = (wins) => wins.map((w) => ({ ...w, hwnd: w.window_id, minimized: isMinimizedOrOffscreen(w) }));
      const tFind0 = performance.now();
      let pick = initPick({
        beforeIds,
        beforeMinimizedIds,
        provenPid,
        launchedPid,
        allowSoleNewWindow: false,
        confirmDelayMs: 150,
        pollMs: 120,
        restoredReads: 3,
        deadline: tFind0 + waitMs,
        ownership: launchKind,
      });
      // First read: the windows launch_app already returned (free). Then poll.
      let res = launchWins.length ? pickStep(pick, { now: performance.now(), windows: toObs(launchWins) }) : null;
      if (res) pick = res.state;
      let delay = res ? res.nextDelayMs : 120;
      while (!res || res.verdict === "pending") {
        await sleep(delay ?? 120, signal);
        const afterRes = await callDriverTool("list_windows", { app, ...(session ? { session } : {}) }, callOpts);
        const wins = afterRes && !afterRes.isError ? toObs(extractWindows(afterRes)) : null;
        res = pickStep(pick, { now: performance.now(), windows: wins });
        pick = res.state;
        delay = res.nextDelayMs;
      }
      phases.find_window_ms = Math.round(performance.now() - tFind0);

      if (res.verdict !== "target") {
        // 1a timeout/refusal: hand focus back only when the foreground window is new and its (UWP-resolved)
        // pid is the process this call created. Otherwise report the measured focus, unrestored.
        const fg = await getForegroundInfo();
        let restored = false;
        if (timeoutRestoreAllowed({ fg, fgBefore, beforeIds, provenPid, seenInPidCount: pick.seenInPid.size })) {
          restored = await giveFocusBack(fgBefore, fg.hwnd);
        }
        const fgNow = restored ? await getForegroundHwnd() : fg ? fg.hwnd : null;
        const changed = focusChanged(fgBefore, fgNow);
        const focusFields = {
          owned: false,
          focus_changed: changed,
          ...(restored ? { focus_restored: true } : changed ? { focus_note: "unrestored: launch ownership unproven" } : {}),
        };
        let body;
        if (res.verdict === "ambiguous") {
          const amb = pick.lastAmbiguous;
          body = {
            ok: false,
            error:
              `${amb.length} new "${app}" windows appeared and none was proven to come from this launch${launchedPid ? ` (pid ${launchedPid})` : " (launch returned no pid)"}, ` +
              "so none was claimed (one may be the user's). No window was moved or read.",
            ownership_proven: null,
            launched_pid: launchedPid,
            candidates: amb.map((w) => ({ pid: w.pid, window_id: w.window_id, title: w.title || "" })),
          };
        } else if (pick.lastUnproven) {
          const u = pick.lastUnproven;
          body = {
            ok: false,
            error:
              `A new "${app}" window (hwnd=${u.window_id}, pid=${u.pid}) appeared outside the launched process` +
              `${launchedPid ? ` (pid ${launchedPid})` : " (no pid returned)"}, so it may be the user's (or a hand-off to an already-running app). ` +
              "Ownership could not be proven, so it was NOT claimed, moved, or read.",
            ownership_proven: null,
            launched_pid: launchedPid,
            candidate: { pid: u.pid, window_id: u.window_id, title: u.title || "" },
          };
        } else {
          body = { ok: false, error: `Window for "${app}" did not appear within ${waitMs}ms.` };
        }
        return { isError: true, content: [{ type: "text", text: JSON.stringify({ ...body, ...focusFields, phases_ms: phases }) }] };
      }
      target = res.target;
      ownedByLaunch = res.owned;
      ownershipProven = res.owned ? res.ownership : null;
      windowCreated = res.reason !== "restored_minimized";
    }

    // 2b. If this call launched an app and the window stole foreground focus (e.g. Win11 Notepad),
    // immediately hand focus back to the user's prior foreground window. Only with launch ownership proof.
    let focusRestored = false;
    if (ownedByLaunch && target?.window_id) {
      focusRestored = await giveFocusBack(fgBefore, target.window_id);
    }

    // Re-check foreground; if the launched window stole focus late,
    // restore focus once more before recording final `focus_changed`.
    let fgAfter = await getForegroundHwnd();
    if (ownedByLaunch && target?.window_id && fgAfter === target.window_id && fgBefore && fgBefore !== target.window_id) {
      const restoredLate = await giveFocusBack(fgBefore, target.window_id);
      if (restoredLate) {
        focusRestored = true;
        fgAfter = await getForegroundHwnd();
      }
    }
    const focus_changed = focusChanged(fgBefore, fgAfter);

    // 4. Lean UIA tree read (no screenshot!).
    const tTree0 = performance.now();
    const treeRes = await callDriverTool(
      "get_window_state",
      {
        pid: target.pid,
        window_id: target.window_id,
        include_screenshot: false,
        max_elements: maxElements,
        max_depth: maxDepth,
        ...(query ? { query } : {}),
        ...(session ? { session } : {}),
      },
      callOpts
    );
    phases.uia_read_ms = Math.round(performance.now() - tTree0);

    if (treeRes?.isError) {
      return {
        isError: true,
        content: [{ type: "text", text: JSON.stringify({ ok: false, error: extractTextFromMcpResult(treeRes), pid: target.pid, window_id: target.window_id, phases_ms: phases }) }],
      };
    }

    const payload = {
      ok: true,
      elapsed_ms: Math.round(performance.now() - t0),
      launched,
      window_created: windowCreated,
      ...(launched ? { ownership_proven: ownershipProven, owned: ownedByLaunch } : {}),
      ...(launched && !ownedByLaunch && focus_changed ? { focus_note: "unrestored: launch ownership unproven" } : {}),
      focus_changed,
      focus_restored: focusRestored,
      phases_ms: phases,
      pid: target.pid,
      window_id: target.window_id,
      title: target.title || "",
      tree: extractTextFromMcpResult(treeRes).slice(0, 12000),
    };

    return { content: [{ type: "text", text: JSON.stringify(payload) }] };
  });
}

async function handleFastReflex(args, signal) {
  const { mode, goal, url = "", title = "", text = "", elements = [], items = [] } = args || {};
  if (mode !== "triage_page" && mode !== "pick_element" && mode !== "rank_items") {
    return {
      isError: true,
      content: [{ type: "text", text: JSON.stringify({ ok: false, error: `Unknown fast_reflex mode: ${mode}` }) }],
    };
  }

  const cleanUrl = String(url || "").trim();
  let res;

  // Jev requires a valid full http(s) origin URL (the privacy host blocklist needs one).
  if (!cleanUrl) {
    const note =
      "No verified http(s) origin `url` given, so Jev was not called (free). Result is local-only; pass a full http(s) page url to allow the paid Jev path.";
    if (mode === "triage_page") {
      res = { ...localTriagePage({ url: "", title, text }), local_only: true, origin_provenance: "none", note };
    } else if (mode === "rank_items") {
      res = { ...localRankItems({ goal, items: Array.isArray(items) ? items : [] }), local_only: true, origin_provenance: "none", note };
    } else {
      res = { ok: false, skipped: true, local_only: true, origin_provenance: "none", reason: `${note} pick_element has no local fallback.` };
    }
    return { isError: false, content: [{ type: "text", text: JSON.stringify(res) }] };
  }

  if (!isValidHttpUrl(cleanUrl)) {
    res = {
      ok: false,
      blocked: true,
      local_only: true,
      origin_provenance: "invalid",
      reason: `Jev refused: fast_reflex requires a valid full http(s) origin \`url\` (got "${cleanUrl.slice(0, 60)}"). No data was sent to Jev.`,
    };
    return { isError: false, content: [{ type: "text", text: JSON.stringify(res) }] };
  }

  const originSeen = verifiedWebOrigins.has(new URL(cleanUrl).origin);
  const originProvenance = originSeen ? "caller_supplied_seen_origin" : "caller_asserted";

  if (mode === "triage_page") {
    res = await triagePage({ url: cleanUrl, title, text, signal });
  } else if (mode === "pick_element") {
    res = await pickElement({ goal, elements, url: cleanUrl, title, signal });
  } else {
    res = await rankItems({ goal, items, url: cleanUrl, title, signal });
  }

  const out = {
    ...res,
    origin_provenance: originProvenance,
    provenance_note: originSeen
      ? "fast_reflex received caller-supplied payload with an origin previously seen by the proxy; full-payload privacy blocklist was enforced. Use fast_web_open({ use_jev: true }) to capture page text directly from the browser."
      : "fast_reflex received caller-asserted http(s) `url` and payload without a proxy-seen browser origin; full-payload privacy blocklist was enforced. Use fast_web_open({ use_jev: true }) to capture page text directly from the browser.",
  };
  return {
    isError: !out.ok && !out.skipped && !out.blocked && !out.cancelled,
    content: [{ type: "text", text: JSON.stringify(out) }],
  };
}

// --- Client -> Proxy -> Driver ---
const inRl = createInterface({ input: process.stdin, crlfDelay: Infinity });
inRl.on("line", async (line) => {
  if (!line.trim()) return;
  let msg = null;
  try {
    msg = JSON.parse(line);
  } catch {
    if (!child.stdin.destroyed) child.stdin.write(line + "\n");
    return;
  }

  // Intercept client cancellation notifications for in-flight composite calls.
  if (msg.method === "notifications/cancelled" && msg.params?.requestId !== undefined) {
    const reqKey = String(msg.params.requestId);
    const ac = inFlightComposite.get(reqKey);
    if (ac) {
      ac.abort();
      inFlightComposite.delete(reqKey);
      return;
    }
  }

  // Handle proxy-owned composite tools directly.
  if (msg.method === "tools/call" && COMPOSITE_NAMES.has(msg.params?.name)) {
    const t0 = performance.now();
    const reqBytes = Buffer.byteLength(line, "utf8");
    const reqKey = String(msg.id);
    const ac = new AbortController();
    inFlightComposite.set(reqKey, ac);
    try {
      let result;
      if (msg.params.name === "fast_web_open") {
        result = await handleFastWebOpen(msg.params.arguments, msg.params._meta, ac.signal);
      } else if (msg.params.name === "fast_app_open") {
        result = await handleFastAppOpen(msg.params.arguments, msg.params._meta, ac.signal);
      } else {
        result = await handleFastReflex(msg.params.arguments, ac.signal);
      }
      if (!ac.signal.aborted) {
        const outObj = { jsonrpc: "2.0", id: msg.id, result };
        const resBytes = Buffer.byteLength(JSON.stringify(outObj), "utf8");
        logPerf({ tool: msg.params.name, ok: !result.isError, ms: Math.round(performance.now() - t0), reqBytes, resBytes, ...failureCode(result) });
        sendToClient(outObj);
      }
    } catch (err) {
      if (!err?.cancelled && !ac.signal.aborted) {
        logPerf({ tool: msg.params.name, ok: false, ms: Math.round(performance.now() - t0), reqBytes, error: err.message });
        sendToClient({
          jsonrpc: "2.0",
          id: msg.id,
          result: { isError: true, content: [{ type: "text", text: JSON.stringify({ ok: false, error: `${msg.params.name} failed: ${err.message}` }) }] },
        });
      }
    } finally {
      inFlightComposite.delete(reqKey);
    }
    return;
  }

  // Only track client-to-server JSON-RPC requests (must have both `id` and `method`).
  if (msg.id !== undefined && msg.method !== undefined) {
    clientReqMeta.set(String(msg.id), {
      method: msg.method,
      tool: msg.method === "tools/call" ? msg.params?.name : null,
      t0: performance.now(),
      reqBytes: Buffer.byteLength(line, "utf8"),
    });
  }

  if (!child.stdin.destroyed) {
    child.stdin.write(line + "\n");
  }
});

// Best-effort close of still-owned windows on shutdown, bounded to ~1.5 s total.
const SHUTDOWN_CLOSE_BUDGET_MS = 1500;
let shuttingDown = false;
async function closeOwnedWindowsBounded() {
  if (ownedEdgeWindows.size === 0 || child.stdin.destroyed) return;
  for (const ac of inFlightComposite.values()) ac.abort();
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), SHUTDOWN_CLOSE_BUDGET_MS);
  const work = withCompositeLock(() =>
    Promise.all(
      [...ownedEdgeWindows.entries()].map(([wid, info]) =>
        closeWindowBg(info.pid, wid, { signal: ac.signal, timeoutMs: SHUTDOWN_CLOSE_BUDGET_MS }, undefined, 600)
          .then((closed) => {
            if (closed) ownedEdgeWindows.delete(wid);
          })
          .catch(() => {})
      )
    )
  );
  try {
    await Promise.race([work, new Promise((r) => setTimeout(r, SHUTDOWN_CLOSE_BUDGET_MS + 100))]);
  } finally {
    clearTimeout(timer);
  }
}

async function shutdown(sig) {
  if (shuttingDown) {
    if (sig && !child.killed) child.kill(sig); // Second signal: stop waiting on cleanup.
    return;
  }
  shuttingDown = true;
  await closeOwnedWindowsBounded().catch(() => {});
  if (sig) {
    if (!child.killed) child.kill(sig);
  } else if (!child.stdin.destroyed) {
    child.stdin.end();
  }
}

inRl.on("close", () => {
  shutdown(null);
});

// --- Driver -> Proxy -> Client ---
const outRl = createInterface({ input: child.stdout, crlfDelay: Infinity });
outRl.on("line", (line) => {
  if (!line.trim()) return;
  let msg = null;
  try {
    msg = JSON.parse(line);
  } catch {
    process.stdout.write(line + "\n");
    return;
  }

  // Never leak internal proxy replies (including late replies after timeout) to the client.
  if (msg.id !== undefined && typeof msg.id === "string" && msg.id.startsWith(INTERNAL_ID_PREFIX)) {
    const entry = internalPending.get(msg.id);
    if (entry) {
      internalPending.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.error) entry.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
      else entry.resolve(msg.result);
    }
    return;
  }

  // Only match server-to-client responses (`id` present and `method` absent).
  const meta = msg.id !== undefined && msg.method === undefined ? clientReqMeta.get(String(msg.id)) : null;
  if (meta) {
    clientReqMeta.delete(String(msg.id));
    const ms = Math.round(performance.now() - meta.t0);
    if (meta.tool) {
      logPerf({
        tool: meta.tool,
        ok: !msg.error && !msg.result?.isError,
        ms,
        reqBytes: meta.reqBytes,
        resBytes: Buffer.byteLength(line, "utf8"),
        ...(msg.error ? { code: String(msg.error.code) } : failureCode(msg.result)),
      });
    }

    if (meta.method === "initialize" && msg.result) {
      const baseInstr = typeof msg.result.instructions === "string" ? msg.result.instructions : "";
      msg.result.instructions = baseInstr + HOST_PLAYBOOK_INSTRUCTIONS;
      sendToClient(msg);
      return;
    }

    if (meta.method === "tools/list" && msg.result && Array.isArray(msg.result.tools)) {
      msg.result.tools = curateTools(msg.result.tools, {
        profile: PROFILE,
        budgetBytes: TOTAL_BUDGET_BYTES,
      });
      sendToClient(msg);
      return;
    }
  }

  process.stdout.write(line + "\n");
});

child.on("error", (err) => {
  process.stderr.write(`cua-driver-mcp-proxy: failed to spawn ${TARGET_EXE}: ${err.message}\n`);
  process.exit(1);
});

child.on("exit", (code, signal) => {
  if (signal) process.kill(process.pid, signal);
  else process.exit(code ?? 0);
});

for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => {
    shutdown(sig);
  });
}
