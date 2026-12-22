#!/usr/bin/env node
// native/win-open.mjs against a fake worker and a fake clock: pins win_open's launch-ownership behaviour
// (refactor plan 2026-12-10 step 1). No windows, no real time. Run by scripts/verify-proxy.mjs.
// Usage: node tests/worker/win-open.test.mjs
import assert from "node:assert/strict";
import { createFakeWorker } from "../../lib/win-worker.mjs";
import { createWinOpen } from "../../native/win-open.mjs";

const USER = 100; // the user's foreground window
const OLD = 200; // a pre-existing Notepad window (another session's)
// win_list monitors: the primary screen and a portrait one on the left (work areas in physical px).
const MONITORS = [
  { device: "DISPLAY1", primary: true, bounds: { x: 0, y: 0, width: 1920, height: 1080 }, work_area: { x: 0, y: 0, width: 1920, height: 1040 } },
  { device: "DISPLAY2", primary: false, bounds: { x: -1280, y: 0, width: 1050, height: 1540 }, work_area: { x: -1280, y: 0, width: 1050, height: 1500 } },
];
const TOP = { x: -1280, y: 0, width: 1050, height: 750 }; // DISPLAY2 slot 1 of 2 (A1, A3, ...)
const BOTTOM = { x: -1280, y: 750, width: 1050, height: 750 }; // DISPLAY2 slot 2 of 2 (A2, ..., and no label)
const rect = (p) => ({ x: p.x, y: p.y, width: p.width, height: p.height });

// One scenario: the fake clock only moves when win_open sleeps, so every timeout runs instantly.
function setup({ fg, launch, listsAfter = [], restored = true, agent = { label: "A1", park_slots: 2 }, beforeApp = [{ hwnd: OLD, pid: 50, match: "exe" }], scopeWindows, tree = null }) {
  let t = 0;
  const clockNow = () => t;
  const sleep = async (ms) => { t += ms; };
  let fgNow = fg;
  let afterReads = 0;
  const w = createFakeWorker({
    foreground: () => ({ ok: true, ...fgNow() }),
    list_windows: (p) => {
      if (p.pid) return { ok: true, windows: [] }; // watchLaunch: nothing late
      if (!p.app) return { ok: true, windows: [{ hwnd: USER, pid: 1 }, { hwnd: OLD, pid: 50 }], ...(p.include_monitors ? { monitors: MONITORS } : {}) }; // beforeAll
      if (afterReads === 0 && !launchedYet) return { ok: true, windows: beforeApp }; // before
      const r = listsAfter[Math.min(afterReads++, listsAfter.length - 1)] || [];
      return { ok: true, windows: r };
    },
    launch_bg: () => { launchedYet = true; return launch; },
    process_info: () => ({ ok: true, exists: false }),
    restore_foreground: () => { if (restored) fgNow = () => ({ hwnd: USER, pid: 1 }); return { ok: true, restored }; },
    set_frame: (p) => ({ ok: true, matched: true, bounds: rect(p), monitor: "DISPLAY2" }),
    get_tree: tree || ((p) => ({ ok: true, title: "Notepad", snapshot_id: "s1", markdown: `[0] Window ${p.hwnd}` })),
  });
  let launchedYet = false;
  const ownedHwnds = new Map();
  const api = createWinOpen({ worker: w, ownedHwnds, getAgent: () => agent, sleep, clockNow, scopeWindows });
  return { w, api, ownedHwnds, setFg: (f) => { fgNow = f; }, cmds: () => w.calls.map((c) => c.cmd) };
}

const out = [];
async function run(name, fn) {
  try { await fn(); out.push({ name, ok: true }); } catch (e) { out.push({ name, ok: false, error: e.message }); }
}

await run("second Notepad (already running): returned owned:false, no restore, not moved", async () => {
  // Launch hands off to the running process: the new window belongs to pid 50, not the launched stub 77.
  const s = setup({
    fg: () => ({ hwnd: USER, pid: 1 }),
    launch: { ok: true, pid: 77, method: "create_process" },
    listsAfter: [[{ hwnd: OLD, pid: 50, match: "exe" }, { hwnd: 300, pid: 50, match: "exe", monitor: "DISPLAY1", bounds: { x: 0, y: 0, width: 800, height: 600 } }]],
  });
  const r = await s.api.handleWinOpen({ app: "notepad", watch_ms: 0 });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.hwnd, 300);
  assert.equal(r.owned, false);
  assert.equal(r.focus_changed, false);
  assert.ok(!s.cmds().includes("restore_foreground"), "restored focus for an unowned window");
  assert.ok(!s.cmds().includes("set_frame"), "moved an unowned window");
  assert.equal(s.ownedHwnds.size, 0);
});

await run("timeout with pid proof: focus handed back", async () => {
  // The created process (pid 77) takes the foreground with a window list_windows never reports (untitled splash).
  const s = setup({
    fg: () => ({ hwnd: USER, pid: 1 }),
    launch: { ok: true, pid: 77, method: "create_process" },
    listsAfter: [[]],
  });
  const p = s.api.handleWinOpen({ app: "slowapp", wait_ms: 1000, watch_ms: 0 });
  s.setFg(() => ({ hwnd: 400, pid: 77 })); // fgBefore was already read synchronously as USER
  const r = await p;
  assert.equal(r.ok, false);
  assert.match(r.error, /did not appear/);
  assert.equal(r.owned, false);
  assert.equal(r.focus_restored, true, JSON.stringify(r));
  assert.equal(r.focus_changed, false);
  const rest = s.w.calls.find((c) => c.cmd === "restore_foreground");
  assert.deepEqual([rest.params.hwnd, rest.params.expected], [USER, 400]);
});

await run("timeout without proof: no restore, focus_note", async () => {
  // Foreground moved to a window of some OTHER process: not ours to touch.
  let n = 0;
  const s = setup({
    fg: () => (n++ === 0 ? { hwnd: USER, pid: 1 } : { hwnd: 500, pid: 999 }),
    launch: { ok: true, pid: 77, method: "create_process" },
    listsAfter: [[]],
  });
  const r = await s.api.handleWinOpen({ app: "slowapp", wait_ms: 1000, watch_ms: 0 });
  assert.equal(r.ok, false);
  assert.equal(r.focus_changed, true);
  assert.equal(r.focus_note, "unrestored: launch ownership unproven");
  assert.ok(!s.cmds().includes("restore_foreground"));
});

await run("our own window that is still closing is not handed back: a fresh one is launched", async () => {
  const dying = { hwnd: 700, pid: 70, match: "exe" };
  const s = setup({
    fg: () => ({ hwnd: USER, pid: 1 }),
    launch: { ok: true, pid: 77, method: "create_process" },
    beforeApp: [dying],
    listsAfter: [[{ hwnd: 600, pid: 77, match: "exe" }]],
    tree: (p) => (p.hwnd === 700 ? { ok: false, error: "Window closed during UIA tree read" } : { ok: true, title: "Notepad", snapshot_id: "s1", markdown: "" }),
  });
  s.ownedHwnds.set(700, 70);
  const r = await s.api.handleWinOpen({ app: "notepad", watch_ms: 0 });
  assert.deepEqual([r.ok, r.hwnd, r.launched, r.owned], [true, 600, true, true], JSON.stringify(r));
  assert.deepEqual([...s.ownedHwnds.keys()], [600]);
  assert.equal(s.cmds().filter((c) => c === "launch_bg").length, 1);
});

const ownedLaunch = (agent) => setup({
  fg: () => ({ hwnd: USER, pid: 1 }),
  launch: { ok: true, pid: 77, method: "create_process" },
  agent,
  listsAfter: [[{ hwnd: OLD, pid: 50, match: "exe" }, { hwnd: 600, pid: 77, match: "exe", monitor: "DISPLAY1", bounds: { x: 0, y: 0, width: 800, height: 600 } }]],
});

await run("owned launch without monitor: registered, focus kept, nothing moved", async () => {
  const s = ownedLaunch();
  const r = await s.api.handleWinOpen({ app: "notepad", watch_ms: 0 });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.owned, true);
  assert.equal(r.placement_ok, null);
  assert.equal(r.focus_changed, false);
  assert.equal(s.ownedHwnds.get(600), 77);
  assert.ok(!s.cmds().includes("set_frame"), "a window was moved without monitor");
  const all = s.w.calls.find((c) => c.cmd === "list_windows" && !c.params.app && !c.params.pid);
  assert.equal(all.params.include_monitors, false, "no monitor list is read without monitor");
});

await run("owned launch with monitor: a labelled agent lands in its slot, an unlabelled process in the last one", async () => {
  for (const [agent, slice] of [[{ label: "A1", park_slots: 2 }, TOP], [{ label: "A2", park_slots: 2 }, BOTTOM], [{ label: null, park_slots: 2 }, BOTTOM]]) {
    const s = ownedLaunch(agent);
    const r = await s.api.handleWinOpen({ app: "notepad", monitor: "display2", watch_ms: 0 });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.placement_ok, true, JSON.stringify(r));
    const frames = s.w.calls.filter((c) => c.cmd === "set_frame");
    assert.deepEqual(frames.map((c) => [c.params.hwnd, rect(c.params), c.params.expect_pid]), [[600, slice, 77]], `label ${agent.label}`);
  }
  // "primary" names the primary monitor's work area: a window already inside its slot there is not moved.
  const p = ownedLaunch({ label: "A1", park_slots: 1 });
  const rp = await p.api.handleWinOpen({ app: "notepad", monitor: "primary", watch_ms: 0 });
  assert.deepEqual([rp.placement_ok, p.cmds().includes("set_frame")], [true, false]);
});

await run("unknown monitor: refused before launching, naming the monitors that exist", async () => {
  const s = ownedLaunch();
  const r = await s.api.handleWinOpen({ app: "notepad", monitor: "DISPLAY9", watch_ms: 0 });
  assert.equal(r.ok, false);
  assert.equal(r.code, "unknown_monitor");
  assert.match(r.error, /DISPLAY9.*DISPLAY1 \(primary\), DISPLAY2/);
  assert.ok(!s.cmds().includes("launch_bg") && !s.cmds().includes("set_frame"), "launched or moved after a refusal");
});

await run("watchLaunch (bounded): hands a bound window's focus back once, with the idle gate", async () => {
  const s = setup({ fg: () => ({ hwnd: 600, pid: 77 }), launch: null });
  await s.api.watchLaunch({ fgBefore: USER, pid: 77, boundHwnd: 600, beforeIds: new Set(), ms: 1000 });
  const rest = s.w.calls.filter((c) => c.cmd === "restore_foreground");
  assert.equal(rest.length, 1);
  assert.deepEqual([rest[0].params.hwnd, rest[0].params.expected, rest[0].params.min_idle_ms], [USER, 600, 200]);
});

await run("watchLaunch (late window): on the requested monitor but outside this agent's slice is moved in", async () => {
  // Swarm plan step 4: the late window opened in the other agent's slot (top half); this agent's is the bottom half.
  let t = 0;
  const w = createFakeWorker({
    list_windows: () => ({ ok: true, windows: [{ hwnd: 900, pid: 77, monitor: "DISPLAY2", bounds: { x: -1280, y: 0, width: 1050, height: 750 } }] }),
    set_frame: () => ({ ok: true }),
    foreground: () => ({ ok: true, hwnd: USER, pid: 1 }),
  });
  const api = createWinOpen({ worker: w, ownedHwnds: new Map(), getAgent: () => null, sleep: async (ms) => { t += ms; }, clockNow: () => t });
  await api.watchLaunch({ fgBefore: USER, pid: 77, boundHwnd: null, beforeIds: new Set(), ms: 1000, parkFrame: BOTTOM });
  const frames = w.calls.filter((c) => c.cmd === "set_frame");
  assert.deepEqual(frames.map((c) => [c.params.hwnd, rect(c.params)]), [[900, BOTTOM]], "the late window was not moved into the slice");
});

await run("win_open: a window in the other agent's slot is parked; a shared slot carries park_slot_shared", async () => {
  const s = setup({
    fg: () => ({ hwnd: USER, pid: 1 }),
    launch: { ok: true, pid: 77, method: "create_process" },
    agent: { label: "A3", park_slots: 2 },
    listsAfter: [[{ hwnd: OLD, pid: 50, match: "exe" }, { hwnd: 600, pid: 77, match: "exe", monitor: "DISPLAY2", bounds: { x: -1280, y: 750, width: 1050, height: 750 } }]],
  });
  const r = await s.api.handleWinOpen({ app: "notepad", monitor: "DISPLAY2", watch_ms: 0 });
  assert.deepEqual(rect(s.w.calls.find((c) => c.cmd === "set_frame")?.params || {}), TOP, "a window outside the slice was not moved in");
  assert.match(r.park_slot_shared || "", /^park_slot_shared: agent A3 shares park slot 1 of 2/);
});

await run("reuse_existing + park_existing skip another agent's window; the user's window comes with a next note", async () => {
  // 700 is agent A1's Notepad, 800 the user's. Nothing is launched.
  const s = setup({
    fg: () => ({ hwnd: USER, pid: 1 }),
    launch: null,
    beforeApp: [
      { hwnd: 700, pid: 70, match: "exe", monitor: "DISPLAY1", bounds: { x: 0, y: 0, width: 800, height: 600 } },
      { hwnd: 800, pid: 80, match: "exe", monitor: "DISPLAY1", bounds: { x: 0, y: 0, width: 800, height: 600 } },
    ],
    scopeWindows: async (wins) => new Map(wins.map((w) => [w.hwnd, { verdict: w.hwnd === 700 ? "agent" : "user" }])),
  });
  const r = await s.api.handleWinOpen({ app: "notepad", reuse_existing: true, park_existing: true, monitor: "DISPLAY2", watch_ms: 0 });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.hwnd, 800);
  assert.equal(r.launched, false);
  assert.match(r.next, /allow_user_window:true/);
  const frames = s.w.calls.filter((c) => c.cmd === "set_frame");
  assert.deepEqual(frames.map((c) => [c.params.hwnd, c.params.expect_pid]), [[800, 80]], "only the user's window was parked");
  assert.equal(s.ownedHwnds.size, 0, "a reused user window is never registered as ours");
  // All candidates are other agents' (or the check failed): nothing is reused, a fresh window is launched.
  const s2 = setup({
    fg: () => ({ hwnd: USER, pid: 1 }),
    launch: { ok: true, pid: 77, method: "create_process" },
    beforeApp: [{ hwnd: 700, pid: 70, match: "exe" }],
    listsAfter: [[{ hwnd: 700, pid: 70, match: "exe" }, { hwnd: 600, pid: 77, match: "exe", monitor: "DISPLAY2" }]],
    scopeWindows: async () => null,
  });
  const r2 = await s2.api.handleWinOpen({ app: "notepad", reuse_existing: true, watch_ms: 0 });
  assert.deepEqual([r2.hwnd, r2.launched, r2.owned, r2.next], [600, true, true, undefined]);
});

const failed = out.filter((x) => !x.ok);
console.log(JSON.stringify({ ok: failed.length === 0, cases: out }, null, 1));
process.exit(failed.length ? 1 : 0);
