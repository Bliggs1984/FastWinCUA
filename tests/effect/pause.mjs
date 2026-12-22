#!/usr/bin/env node
// win_act's `delay_ms` on real windows: it ends early once the window is still, and is kept in full when the step
// showed no change or the window never stops moving. Opens windows, takes no focus.
// Usage: node tests/effect/pause.mjs [--monitor DISPLAY2]
// Build the fixtures first: powershell -File tests/fixtures/build.ps1
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startMcp } from "../../scripts/lib/mcp-client.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const app = (n) => path.resolve(here, "..", "fixtures", n);
const monAt = process.argv.indexOf("--monitor");
const place = monAt >= 0 ? { monitor: process.argv[monAt + 1] } : {};
const PAUSE = 1500;
const S = startMcp(path.resolve(here, "..", "..", "native", "fastwincua-mcp.mjs"));
let failed = 0;
try {
  await S.rpc("initialize", { protocolVersion: "2024-11-05" });
  for (const [name, exe, args, ok] of [
    ["changed, then still: ends early", "late-repaint.exe", ["0", "pixels"], (ms) => ms < 1000],
    ["no visible change: full pause", "late-repaint.exe", ["0", "none"], (ms) => ms >= PAUSE],
    ["never still: full pause", "canvas-target.exe", ["animate"], (ms) => ms >= PAUSE],
  ]) {
    const o = (await S.call("win_open", { app: app(exe), args, reuse_existing: false, wait_ms: 8000, max_rows: 1, ...place })).res;
    if (!o.hwnd) throw new Error(`fixture did not open: ${o.error}`);
    try {
      await new Promise((r) => setTimeout(r, 400));
      const step = { action: "click_bg", x: 300, y: 260 };
      const run = (extra) => S.call("win_act", { hwnd: o.hwnd, steps: [{ ...step, ...extra }], observe_diff: false, observe_image: false });
      const plain = await run({});
      const r = await run({ delay_ms: PAUSE });
      const paused = Math.round(r.ms - plain.ms); // both calls pay the same click and effect check
      const pass = r.res.ok === true && ok(paused + 60) && o.focus_changed !== true; // 60 ms: call-to-call noise
      if (!pass) failed++;
      console.log(`${pass ? "PASS" : "FAIL"}  ${name}  ${JSON.stringify({ asked: PAUSE, paused, effect: r.res.results?.[0]?.effect, focus_changed: o.focus_changed, first: plain.res.error, error: r.res.error })}`);
    } finally {
      await S.call("win_act", { hwnd: o.hwnd, steps: [{ action: "close" }], observe_diff: false });
    }
  }
} catch (e) { failed++; console.log(`FAIL  ${e.message}`); }
await S.stop();
console.log(failed ? `${failed} FAILED` : "ALL PASS");
process.exit(failed ? 1 : 0);
