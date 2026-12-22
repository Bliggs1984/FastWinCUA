#!/usr/bin/env node
// Live smoke test for Track A (cua-driver proxy). Opens windows on the second monitor, so run it by hand only.
// fast_web_open runs against a throwaway Edge profile that stands in for the user's (CUA_EDGE_USER_DATA): this test
// must never open, read or close the user's own browser. Calculator is closed with its own Close button (by the
// pid/window it was given).

import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import { createInterface } from "node:readline";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { repeatGate } from "./lib/repeat-timing.mjs";
import { WinWorker } from "../lib/win-worker.mjs";
import { pickTestMonitor } from "../lib/agent-display.mjs";

await repeatGate(import.meta.url); // --repeat N / --timing (no-op without them)

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROXY = path.resolve(__dirname, "..", "cua-driver-mcp-proxy.mjs");
const results = [];
const EDGE = process.env.CUA_EDGE_EXE || "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "fwc-edge-test-"));
const worker = new WinWorker({ exe: path.resolve(__dirname, "..", "native", "fastwincua-win.exe") });
const edgePid = async () => (await worker.call("browser_pid", { user_data_dir: profile })).pid;
const edgeWindows = async () => { const pid = await edgePid(); return pid ? (await worker.call("list_windows", { pid, include_monitors: false })).windows : []; };
const sleep = (ms) => new Promise((res) => setTimeout(res, ms));
const proc = spawn(process.execPath, [PROXY], { stdio: ["pipe", "pipe", "inherit"], windowsHide: true, env: { ...process.env, CUA_EDGE_USER_DATA: profile } });
const pending = new Map();
let seq = 0;
createInterface({ input: proc.stdout }).on("line", (line) => {
  let m;
  try { m = JSON.parse(line); } catch { return; }
  if (pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
});
const rpc = (method, params) => new Promise((r) => { const id = ++seq; pending.set(id, r); proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n"); });
const call = async (name, args) => {
  const m = await rpc("tools/call", { name, arguments: args });
  const text = (m.result?.content || []).filter((c) => c.type === "text").map((c) => c.text).join("\n") || "{}";
  try { return JSON.parse(text); } catch { return { raw: text.slice(0, 300), isError: m.result?.isError }; }
};
// Read-only: is this exact window_id still listed by the proxy's list_windows? true/false, null = unknown.
const windowListed = async (windowId) => {
  const m = await rpc("tools/call", { name: "list_windows", arguments: {} });
  if (!m.result || m.result.isError) return null;
  const wins = m.result.structuredContent?.windows;
  if (Array.isArray(wins)) return wins.some((w) => w?.window_id === windowId);
  const text = (m.result.content || []).filter((c) => c.type === "text").map((c) => c.text).join("\n");
  return new RegExp(`\\b(?:window_id|hwnd)[\\s=:"]+${windowId}\\b`).test(text);
};
const check = (name, pass, detail) => { results.push(pass); console.log(`${pass ? "PASS" : "FAIL"}  ${name}  ${JSON.stringify(detail)}`); };

await rpc("initialize", { protocolVersion: "2024-11-05" });

// 1. No Edge window open: refused, and Edge is not started (that would bring the user's last tabs back).
let r = await call("fast_web_open", { url: "https://example.com/" });
check("fast_web_open refuses when the user's Edge is not open", r.ok === false && r.code === "edge_not_open" && (await edgePid()) === 0, { code: r.code, err: r.error });

// The "user's" Edge: one window with two tabs, on the test monitor.
const { monitors } = await worker.call("list_windows", { app: "\u0000none", include_monitors: true });
const name = pickTestMonitor(monitors);
const area = (monitors.find((m) => m.device === name) || monitors.find((m) => m.primary)).work_area;
const userFg = (await worker.foreground())?.hwnd;
await worker.launchBg(EDGE, [`--user-data-dir=${profile}`, "--no-first-run", "--no-default-browser-check", "--mute-audio",
  `--window-position=${area.x + 50},${area.y + 50}`, "--window-size=1000,800", "https://example.org/a", "https://example.org/b"]);
let userWindow = null;
for (let i = 0; i < 50 && !userWindow; i++) {
  await sleep(200);
  for (const w of await edgeWindows()) if ((await worker.call("browser_tabs", { hwnd: w.hwnd })).tabs === 2) userWindow = w.hwnd;
}
// A cold Edge activates itself, sometimes seconds later: give focus back until that is over, so the checks below
// measure fast_web_open and not this window.
for (let i = 0; i < 15; i++) {
  if (userFg && (await worker.foreground())?.hwnd === userWindow) await worker.restoreForeground(userFg, userWindow).catch(() => {});
  await sleep(200);
}
check("stand-in Edge is open with two tabs", Boolean(userWindow), { userWindow });

// 2. Several opens in a row: each gets its own window, and the one before it is closed.
let last = null;
for (let i = 1; i <= 3; i++) {
  r = await call("fast_web_open", { url: `https://example.com/?n=${i}`, ...(i === 3 ? { extract_query: "Learn more" } : {}) });
  check(`fast_web_open #${i} reads the page, keeps focus`, r.ok && r.settled !== "timeout" && r.focus_changed !== true && /documentation examples/.test(r.text || "") && (i !== 3 || /Learn more/.test(r.uia_tree || "")) && r.final_url === `https://example.com/?n=${i}`, { ms: r.elapsed_ms, settled: r.settled, focus_changed: r.focus_changed, focus_restored: r.focus_restored, close_prev_failed: r.close_prev_failed, err: r.error, phases: r.phases_ms });
  if (r.ok) last = r.window_id;
}

r = await call("fast_web_open", { url: "https://fwc-does-not-exist.invalid/" });
check("fast_web_open error page -> ok:false", r.ok === false && r.page_state === "error_page", { ms: r.elapsed_ms, err: String(r.error || r.raw || "").slice(0, 90) });

r = await call("fast_app_open", { app: "Calculator", aumid: "Microsoft.WindowsCalculator_8wekyb3d8bbwe!App", query: "Close Calculator" });
check("fast_app_open Calculator", r.ok && Number.isInteger(r.pid), { ms: r.elapsed_ms, created: r.window_created, parked: r.parked, focus_changed: r.focus_changed, focus_restored: r.focus_restored, err: r.error });
if (r.ok && Number.isInteger(r.pid) && Number.isInteger(r.window_id) && /Calculator/i.test(r.title || "")) {
  const c = await call("run_script", {
    script: `const app = await cua.getApp({pid:${r.pid}, windowId:${r.window_id}}); const c = await app.query({name:"Close Calculator"}); if (c[0]) await app.click({element_token: c[0].element_token}); return {closed: !!c[0]};`,
    timeout_ms: 8000,
  });
  const clicked = /closed\\?":\s*true/.test(JSON.stringify(c));
  // The click only proves the button was found; confirm the window is really gone (poll up to 2 s).
  let gone = false;
  const until = Date.now() + 2000;
  while (clicked && Date.now() < until) {
    if ((await windowListed(r.window_id)) === false) { gone = true; break; }
    await new Promise((res) => setTimeout(res, 200));
  }
  check("calculator closed by its own Close button (window gone from list_windows)", clicked && gone, { clicked, gone, reply: JSON.stringify(c).slice(0, 120) });
}

// 3. A window of ours that gained a tab is no longer only ours: exit must leave it, and the user's window, open.
r = await call("fast_web_open", { url: "https://example.com/?mine" });
const mine = r.window_id;
if (mine) {
  const tree = await worker.call("get_tree", { hwnd: mine, query: "New Tab", max_elements: 20 });
  const row = /\[(\d+)\] Button "New Tab"/i.exec(tree.markdown || "");
  if (row) await worker.call("act", { hwnd: mine, action: "invoke", token: `${tree.snapshot_id}:${row[1]}`, verify: false });
  await sleep(800);
}
const withTabs = [];
for (const w of await edgeWindows()) withTabs.push([w.hwnd, (await worker.call("browser_tabs", { hwnd: w.hwnd })).tabs ?? null]);
proc.stdin.end(); // proxy closes its own single-tab Edge window on exit
await new Promise((res) => { proc.on("exit", res); setTimeout(res, 6000); });
await sleep(300);
const open = new Set((await edgeWindows()).map((w) => w.hwnd));
const multi = withTabs.filter(([, tabs]) => tabs > 1).map(([hwnd]) => hwnd);
check("exit never closes a window with more than one tab", multi.includes(mine) && open.has(mine) && open.has(userWindow), { before: withTabs, still_open: [...open], mine });

// The throwaway browser and its folder (never the user's: the pid comes from this profile path).
const pid = await edgePid(); // 0 when it is not running
if (pid) try { execFileSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true }); } catch {}
await worker.shutdown();
await sleep(500);
try { fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }); } catch (e) { console.log(`note: could not remove ${profile}: ${e.message}`); }
const failed = results.filter((x) => !x).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
