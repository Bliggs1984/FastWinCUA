#!/usr/bin/env node
// win_act's early-ending pause and the perf log's failure reasons (native/fastwincua-mcp.mjs), without a screen.
// Usage: node tests/pause-and-log.test.mjs
import assert from "node:assert/strict";
import { pauseAfter, failureReason } from "../native/fastwincua-mcp.mjs";
import { createFakeWorker } from "../lib/win-worker.mjs";

// Fake clock: `settle` takes settleMs, a sleep takes what it is asked to.
async function pause({ delayMs, effect = "changed", settle = { quiet: true }, settleMs = 180, caps }) {
  let t = 0;
  const asked = [];
  const worker = createFakeWorker({ settle: async (p) => { asked.push(p.max_ms); t += settleMs; if (settle instanceof Error) throw settle; return { ok: true, ...settle }; } }, caps ? { capabilities: caps } : {});
  const r = await pauseAfter({ worker, sleep: async (ms) => { t += ms; }, hwnd: 7, result: { ok: true, effect }, delayMs, now: () => t });
  return { waited: r.delay, asked: r.delay_asked, settles: asked.length };
}
assert.deepEqual(await pause({ delayMs: 600 }), { waited: 180, asked: 600, settles: 1 }, "ends once the window is still");
assert.deepEqual(await pause({ delayMs: 600, settle: { quiet: false }, settleMs: 600 }), { waited: 600, asked: 600, settles: 1 }, "a window that keeps moving gets the whole pause, not more");
assert.deepEqual(await pause({ delayMs: 600, settle: { quiet: false, watched: false }, settleMs: 20 }), { waited: 600, asked: 600, settles: 1 }, "a window that cannot be watched: the rest is slept");
assert.deepEqual(await pause({ delayMs: 600, settle: new Error("timed out"), settleMs: 50 }), { waited: 600, asked: 600, settles: 1 });
for (const effect of ["no_change", "unknown", undefined]) assert.deepEqual(await pause({ delayMs: 600, effect: effect ?? null }), { waited: 600, asked: 600, settles: 0 }, `effect ${effect}: full pause`);
assert.deepEqual(await pause({ delayMs: 150 }), { waited: 150, asked: 150, settles: 0 }, "too short to gain anything");
assert.deepEqual(await pause({ delayMs: 600, caps: [] }), { waited: 600, asked: 600, settles: 0 }, "an older worker");
assert.deepEqual(await pause({ delayMs: 9000, effect: "unknown" }), { waited: 2000, asked: 2000, settles: 0 }, "capped");

assert.deepEqual(failureReason({ ok: true }), {});
assert.deepEqual(failureReason(null), {});
assert.deepEqual(failureReason({ ok: false, code: "not_owned", error: "not_owned: window 5 was not opened by this agent" }), { code: "not_owned", error: "not_owned: window 5 was not opened by this agent" });
assert.deepEqual(failureReason({ ok: false, error: "wait_for timed out for query: my bank balance", failed_step: 2, results: [{ ok: true }, { ok: false, action: "wait_for" }] }),
  { error: "wait_for timed out for query: …", failed_step: 2, action: "wait_for" });
assert.deepEqual(failureReason({ ok: false, error: "win_act failed", results: [{ tool: "win_open", result: { ok: true } }, { tool: "win_act", result: { ok: false, code: "occluded", error: "covered" } }] }),
  { error: "covered", failed_tool: "win_act", code: "occluded" }, "run_batch logs the call that failed");
const kept = JSON.stringify(["click target not found: text_match \"Pay Jane $500\"", "upload refused: C:\\Users\\me\\Documents\\tax.pdf is outside", "Navigation failed: https://example.com/?token=abc", "`secret`", "Window closed while waiting for query: diary"].map((error) => failureReason({ ok: false, error }).error));
for (const leak of ["Jane", "tax.pdf", "token", "secret", "diary"]) assert.ok(!kept.includes(leak), `the log must not keep "${leak}": ${kept}`);
console.log("pause and log: pass");
process.exit(0);
