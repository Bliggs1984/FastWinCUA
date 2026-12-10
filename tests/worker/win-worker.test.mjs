#!/usr/bin/env node
// lib/win-worker.mjs lifecycle against the real exe (no windows opened, nothing launched for real).
// Usage: node tests/worker/win-worker.test.mjs
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { WinWorker, createFakeWorker } from "../../lib/win-worker.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const REAL_EXE = path.resolve(here, "..", "..", "native", "fastwincua-win.exe");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// A private copy, so the rebuild check can touch its mtime without touching the live exe.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fwc-worker-test-"));
const EXE = path.join(dir, "fastwincua-win.exe");
fs.copyFileSync(REAL_EXE, EXE);

const out = [];
async function run(name, fn) {
  try { await fn(); out.push({ name, ok: true }); } catch (e) { out.push({ name, ok: false, error: e.message }); }
}

const w = new WinWorker({ exe: EXE });
// A read-only call that reliably takes ~300 ms, used so a 0 ms timer on the call queued behind it always fires
// first. A tree read alone was not reliable: on some desktops every window reads in ~1 ms and loses the race.
// wait_for on a query no window matches sends no input and runs to its timeout.
let slowHwnd = null;
const slowRead = (t) => w.call("act", { hwnd: slowHwnd, action: "wait_for", query: "fwc-never-matches-7f3a", timeout_ms: 300 }, t);
await run("lazy start + build stamp", async () => {
  assert.equal(w.proc, null, "no process before the first call");
  const fg = await w.foreground();
  assert.ok(fg === null || Number.isInteger(fg.hwnd));
  for (let i = 0; i < 20 && !w.info; i++) await sleep(25);
  assert.ok(w.info && /^[0-9a-f]{16}$/.test(w.info.source_hash), "ping stamp missing");
  assert.ok(w.has("foreground") && w.has("act.click_bg"), "capabilities missing");
  assert.equal(w.starts, 1);
  const wl = await w.call("list_windows", {}, 5000);
  // The first listed window can read in ~1 ms (depends on the desktop), which loses the race. Time a few and
  // keep the slowest.
  let best = -1;
  for (const h of (wl.windows || []).map((x) => x.hwnd).filter(Boolean).slice(0, 12)) {
    const t0 = performance.now();
    try { await w.call("get_tree", { hwnd: h, max_elements: 400 }, 5000); } catch { continue; }
    const ms = performance.now() - t0;
    if (ms > best) { best = ms; slowHwnd = h; }
  }
  assert.ok(slowHwnd, "no window to read");
});

await run("soft probe timeout leaves the worker running", async () => {
  const pid = w.proc.pid;
  // Queued behind a slower read, the probe cannot be answered before its 0 ms timer.
  const ahead = slowRead(5000);
  const r = await w.probe("process_snapshot", {}, 0);
  await ahead;
  assert.equal(r, null);
  await sleep(100); // the late reply arrives and is ignored
  assert.equal(w.proc?.pid, pid, "worker was replaced by a soft timeout");
  assert.ok(await w.foreground() !== undefined);
});

await run("restoreForeground refuses without expected", async () => {
  await assert.rejects(() => w.restoreForeground(123, 0), /requires expected/);
});

await run("hard timeout during a launch: worker killed, all pending rejected, launch not replayed", async () => {
  const before = w.starts;
  const sent = [];
  const origCall = w.call.bind(w);
  w.call = (cmd, params, t, o) => { sent.push(cmd); return origCall(cmd, params, t, o); };
  // Queued behind a slower read so its 0 ms timer always fires first. A path that does not exist: even if the
  // worker gets to it, nothing starts.
  const other = slowRead(5000);
  const launch = w.launchBg(path.join(dir, "no-such-app.exe"), [], 0);
  await assert.rejects(launch, /timed out .*worker restarted/);
  await assert.rejects(other, /restarted after launch_bg hung/);
  assert.equal(w.pending.size, 0);
  const fg = await w.foreground(1000); // next call starts a fresh worker
  assert.ok(fg === null || Number.isInteger(fg.hwnd));
  assert.equal(w.starts, before + 1, "expected exactly one respawn");
  w.call = origCall;
  assert.equal(sent.filter((c) => c === "launch_bg").length, 1, "launch_bg was sent more than once");
});

await run("rebuilt exe (mtime change) respawns between calls", async () => {
  const before = w.starts;
  const oldPid = w.proc.pid;
  const t = new Date(Date.now() + 5000);
  try { fs.utimesSync(EXE, t, t); } catch (e) { throw new Error(`cannot touch exe mtime: ${e.code}`); }
  await w.foreground(1000);
  assert.equal(w.starts, before + 1);
  assert.notEqual(w.proc.pid, oldPid);
});

await run("shutdown ends the worker within the bounded wait", async () => {
  const p = w.proc;
  const t0 = Date.now();
  await w.shutdown(500);
  assert.ok(Date.now() - t0 < 1500);
  assert.equal(w.proc, null);
  assert.ok(p.exitCode !== null || p.killed || p.signalCode !== null, "process still running");
});

await run("fake worker: same surface", async () => {
  const fake = createFakeWorker({ foreground: () => ({ ok: true, hwnd: 42, pid: 7 }), restore_foreground: (p) => ({ ok: true, restored: p.expected === 42 }) });
  assert.deepEqual(await fake.foreground(), { hwnd: 42, pid: 7, idle_ms: null });
  assert.equal((await fake.restoreForeground(1, 42)).restored, true);
  assert.ok(fake.has("foreground") && !fake.has("act"));
});

await sleep(300);
try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
const ok = out.every((r) => r.ok);
console.log(JSON.stringify({ ok, cases: out }, null, 1));
process.exit(ok ? 0 : 1);
