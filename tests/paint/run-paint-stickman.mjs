#!/usr/bin/env node
// Live Microsoft Paint stick-man test for FastWinCUA:
// Opens Paint on the agent monitor without taking focus, screenshots the blank canvas, draws a stick man
// (head circle, torso, arms, legs, eyes, smile) in ONE batched `win_act` call using `drag_bg`
// with `coord_space:"screenshot"`, captures an after screenshot, verifies pixels actually changed,
// and reports exact timing + screenshot path.
// Usage: node tests/paint/run-paint-stickman.mjs [--keep-open]

import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { repeatGate } from "../../scripts/lib/repeat-timing.mjs";

// --repeat N / --timing (no-op without them). Cases are the four phase lines; after_shot is ok only if pixels changed.
await repeatGate(import.meta.url, {
  caseLine: (line) => {
    const m = line.match(/^(win_open|before_shot|draw|after_shot): (\{.*\})$/);
    if (!m) return null;
    let j = {};
    try { j = JSON.parse(m[2]); } catch {}
    return { name: m[1], ok: j.ok !== false && (m[1] !== "after_shot" || j.pixels_changed === true) };
  },
});

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.resolve(__dirname, "..", "..", "native", "fastwincua-mcp.mjs");
const BEFORE_PNG = path.join(os.tmpdir(), "fwc-paint-before.png");
const AFTER_PNG = path.join(os.tmpdir(), "fwc-paint-stickman.png");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const srv = spawn(process.execPath, [SERVER], { stdio: ["pipe", "pipe", "inherit"], windowsHide: true });
const pend = new Map();
let seq = 0;
createInterface({ input: srv.stdout }).on("line", (l) => {
  try {
    const m = JSON.parse(l);
    pend.get(m.id)?.(m);
    pend.delete(m.id);
  } catch {}
});
const rpc = (method, params) =>
  new Promise((r) => {
    const id = ++seq;
    pend.set(id, r);
    srv.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  });
const call = async (name, args) => {
  const t0 = performance.now();
  const m = await rpc("tools/call", { name, arguments: args });
  const text = m.result?.content?.[0]?.text || "{}";
  const res = JSON.parse(text);
  res._wall_ms = Math.round(performance.now() - t0);
  return res;
};

await rpc("initialize", { protocolVersion: "2024-11-05" });
const t0 = performance.now();

// 1. Open Paint in the background on the agent monitor
const open = await call("win_open", { app: "mspaint", reuse_existing: false, wait_ms: 8000, watch_ms: 4000, max_elements: 40 });
console.log("win_open:", JSON.stringify({
  ok: open.ok,
  ms: open.elapsed_ms,
  hwnd: open.hwnd,
  pid: open.pid,
  title: open.title,
  placement_ok: open.placement_ok,
  focus_changed: open.focus_changed,
  focus_restored: open.focus_restored,
  error: open.error,
}));
if (!open.ok || !open.hwnd) {
  srv.stdin.end();
  process.exit(1);
}

await sleep(400); // let Win11 Paint finish initial canvas layout

// 2. Capture baseline screenshot
const beforeShot = await call("win_screenshot", { hwnd: open.hwnd, max_dim: 1024, out_file: BEFORE_PNG });
console.log("before_shot:", JSON.stringify(beforeShot));

// Compute stick-man geometry centered inside Paint's white canvas area (middle of the window, below ribbon)
const W = beforeShot.width;
const H = beforeShot.height;
const cx = Math.round(W * 0.48);
const cy = Math.round(H * 0.50);
const r = Math.max(24, Math.round(Math.min(W, H) * 0.065));

// Head: 18-point closed circle
const headPts = [];
for (let i = 0; i <= 18; i++) {
  const a = (i / 18) * Math.PI * 2;
  headPts.push([Math.round(cx + Math.cos(a) * r), Math.round(cy - r * 2.1 + Math.sin(a) * r)]);
}
const neckY = Math.round(cy - r * 1.1);
const shoulderY = Math.round(cy - r * 0.6);
const hipY = Math.round(cy + r * 1.2);
const footY = Math.round(cy + r * 2.7);
const armSpan = Math.round(r * 1.7);
const legSpan = Math.round(r * 1.2);

// Smile arc (7 points)
const smilePts = [];
for (let i = 0; i <= 6; i++) {
  const a = Math.PI * 0.2 + (i / 6) * Math.PI * 0.6;
  smilePts.push([Math.round(cx + Math.cos(a) * (r * 0.45)), Math.round(cy - r * 2.05 + Math.sin(a) * (r * 0.45))]);
}

// 3. Draw the entire stick man in ONE batched win_act call!
// Uses `burst: true` (strictly gated SendInput stroke that saves & immediately restores
// the user's cursor + focus) because Win11 Paint's WinUI 3 canvas ignores PostMessage(WM_LBUTTONDOWN).
const draw = await call("win_act", {
  hwnd: open.hwnd,
  observe_diff: false,
  steps: [
    // Head circle
    { action: "drag_bg", points: headPts, steps: 3, burst: true, coord_space: "screenshot", delay_ms: 30 },
    // Left eye + right eye
    { action: "drag_bg", x: cx - Math.round(r * 0.35), y: Math.round(cy - r * 2.3), to_x: cx - Math.round(r * 0.35) + 4, to_y: Math.round(cy - r * 2.3) + 4, steps: 4, burst: true, coord_space: "screenshot", delay_ms: 20 },
    { action: "drag_bg", x: cx + Math.round(r * 0.35), y: Math.round(cy - r * 2.3), to_x: cx + Math.round(r * 0.35) + 4, to_y: Math.round(cy - r * 2.3) + 4, steps: 4, burst: true, coord_space: "screenshot", delay_ms: 20 },
    // Smile
    { action: "drag_bg", points: smilePts, steps: 3, burst: true, coord_space: "screenshot", delay_ms: 25 },
    // Torso
    { action: "drag_bg", x: cx, y: neckY, to_x: cx, to_y: hipY, steps: 12, burst: true, coord_space: "screenshot", delay_ms: 25 },
    // Arms (outstretched + waving right arm up)
    { action: "drag_bg", points: [[cx - armSpan, shoulderY + Math.round(r * 0.5)], [cx, shoulderY], [cx + armSpan, shoulderY - Math.round(r * 0.7)]], steps: 10, burst: true, coord_space: "screenshot", delay_ms: 25 },
    // Legs (inverted V)
    { action: "drag_bg", points: [[cx - legSpan, footY], [cx, hipY], [cx + legSpan, footY]], steps: 10, burst: true, coord_space: "screenshot", delay_ms: 30 },
  ],
});
console.log("draw:", JSON.stringify({
  ok: draw.ok,
  ms: draw.elapsed_ms,
  strokes: draw.results?.length,
  targets: [...new Set((draw.results || []).map((x) => x.target_hwnd))],
  points_total: (draw.results || []).reduce((a, x) => a + (x.points_sent || 0), 0),
  effects: (draw.results || []).map((x) => `${x.effect}/${x.effect_evidence}/${x.effect_ms}ms`),
  suspected_noop: draw.suspected_noop,
  error: draw.error,
}));

await sleep(250);
const afterShot = await call("win_screenshot", { hwnd: open.hwnd, max_dim: 1024, out_file: AFTER_PNG });
const beforeBytes = fs.existsSync(BEFORE_PNG) ? fs.readFileSync(BEFORE_PNG) : Buffer.alloc(0);
const afterBytes = fs.existsSync(AFTER_PNG) ? fs.readFileSync(AFTER_PNG) : Buffer.alloc(0);
const changed = beforeBytes.length > 0 && afterBytes.length > 0 && !beforeBytes.equals(afterBytes);

console.log("after_shot:", JSON.stringify({
  ok: afterShot.ok,
  file: AFTER_PNG,
  before_bytes: beforeBytes.length,
  after_bytes: afterBytes.length,
  pixels_changed: changed,
  total_ms: Math.round(performance.now() - t0),
}));

if (!process.argv.includes("--keep-open")) {
  // Close Paint cleanly (dismiss "Don't save" if prompted)
  await call("win_act", { hwnd: open.hwnd, steps: [{ action: "close" }], observe_diff: false });
  await sleep(300);
  const dlg = await call("win_tree", { hwnd: open.hwnd, query: "Don't save" });
  const m = String(dlg.markdown || "").match(/\[(\d+)\]\s+Button\s+"Don't save"/i);
  if (m) {
    await call("win_act", { hwnd: open.hwnd, steps: [{ action: "invoke", token: `${dlg.snapshot_id}:${m[1]}` }], observe_diff: false });
  }
}

srv.stdin.end();
setTimeout(() => process.exit(draw.ok && changed ? 0 : 1), 600);
