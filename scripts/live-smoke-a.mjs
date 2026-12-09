#!/usr/bin/env node
// Live smoke test for Track A (cua-driver proxy). Opens a window in the user's own Edge and Calculator
// on the agent monitor, so run it by hand only. Closes only what it opened: the proxy-owned Edge window (on exit)
// and Calculator via its own Close button (by the pid/window it was given).

import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { repeatGate } from "./lib/repeat-timing.mjs";

await repeatGate(import.meta.url); // --repeat N / --timing (no-op without them)

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROXY = path.resolve(__dirname, "..", "cua-driver-mcp-proxy.mjs");
const results = [];
const proc = spawn(process.execPath, [PROXY], { stdio: ["pipe", "pipe", "inherit"], windowsHide: true });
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

let r = await call("fast_web_open", { url: "https://example.com/" });
check("fast_web_open short page settles, keeps focus", r.ok && r.settled !== "timeout" && r.focus_changed !== true, { ms: r.elapsed_ms, settled: r.settled, state: r.triage?.page_state, focus_changed: r.focus_changed, focus_restored: r.focus_restored, err: r.error });

r = await call("fast_web_open", { url: "https://fwc-does-not-exist.invalid/" });
check("fast_web_open error page -> ok:false", r.ok === false, { ms: r.elapsed_ms, err: String(r.error || r.raw || "").slice(0, 90), close_prev_failed: r.close_prev_failed });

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

proc.stdin.end(); // proxy closes its own Edge window on exit
await new Promise((res) => { proc.on("exit", res); setTimeout(res, 6000); });
const failed = results.filter((x) => !x).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
