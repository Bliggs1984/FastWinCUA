#!/usr/bin/env node
// Effect check vs a slow app (plan step 5b's guard): clicks tests/fixtures/late-repaint.exe, which changes
// only after a delay, and records what win_act's effect says. A wait-knob change must not add a false
// "no_change" here. Opens windows on the agent monitor (no focus taken). Run by hand.
// Usage: node tests/effect/late-repaint.mjs [path/to/fastwincua-mcp.mjs] [--reps 3]
// Build the fixture first: powershell -File tests/fixtures/build.ps1

import path from "node:path";
import { fileURLToPath } from "node:url";
import { startMcp } from "../../scripts/lib/mcp-client.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const repsAt = argv.indexOf("--reps");
const reps = repsAt >= 0 ? Number(argv[repsAt + 1]) : 3;
const serverArg = argv.find((a, i) => !a.startsWith("--") && argv[i - 1] !== "--reps");
const server = path.resolve(serverArg || path.join(here, "..", "..", "native", "fastwincua-mcp.mjs"));
const fixture = path.resolve(here, "..", "fixtures", "late-repaint.exe");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const CASES = [
  [0, "pixels"], [300, "pixels"], [450, "pixels"], [600, "pixels"],
  [0, "uia"], [300, "uia"], [450, "uia"], [600, "uia"],
  [0, "none"], // control: a true no-op must get no late_effect note
];

const srv = startMcp(server, { cwd: path.resolve(path.dirname(server), "..") });
const rows = [];
try {
  const init = await srv.rpcTimed("initialize", { protocolVersion: "2024-11-05" }, 30000);
  if (init.m.error) throw new Error("initialize failed");
  for (const [delay, mode] of CASES) {
    const open = await srv.call("win_open", { app: fixture, args: [String(delay), mode], wait_ms: 8000, max_rows: 1, reuse_existing: false });
    const hwnd = open.res.hwnd;
    if (!hwnd) { rows.push({ delay, mode, error: open.res.error || "no hwnd" }); continue; }
    await sleep(400); // let the first paint finish
    const effects = [];
    for (let i = 0; i < reps; i++) {
      const a = await srv.call("win_act", { hwnd, steps: [{ action: "click_bg", x: 300, y: 260 }], observe_diff: false });
      const r = a.res.results?.[0] || {};
      // Option C: after a no_change, the next call on the window should carry late_effect (the background
      // check runs ~700 ms after the step returns). Wait past that, then make a cheap call and look.
      await sleep(1300);
      const t = await srv.call("win_tree", { hwnd, max_elements: 1 });
      const late = t.res.late_effect || null;
      effects.push({ effect: r.effect, evidence: r.effect_evidence, effect_ms: r.effect_ms, call_ms: Math.round(a.ms),
        late: late ? late.evidence : null, tree_ms: Math.round(t.ms) });
    }
    await srv.call("win_act", { hwnd, steps: [{ action: "close" }], observe_diff: false });
    const changed = effects.filter((e) => e.effect === "changed").length;
    const noChange = effects.filter((e) => e.effect === "no_change");
    rows.push({ delay, mode, changed: `${changed}/${reps}`, false_no_change: noChange.length,
      late_caught: `${noChange.filter((e) => e.late).length}/${noChange.length}`,
      late_on_changed: effects.filter((e) => e.effect === "changed" && e.late).length, effects });
  }
} finally {
  await srv.stop();
}
const out = { server, reps, rows };
console.log(JSON.stringify(out, null, 1));
