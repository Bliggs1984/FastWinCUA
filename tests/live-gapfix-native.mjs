#!/usr/bin/env node
// LIVE test for the native gap fixes (effect evidence, hung apps + wait_stable, useful refusals + raise,
// set_frame read-back, screenshot-coordinate guard, agent-display setting). Opens real windows, so run it by
// hand only. On a machine with an agent display configured (%USERPROFILE%\.fastwincua\config.json) the test
// windows go there; the single-screen check runs a second server with FASTWINCUA_AGENT_DISPLAY=none and
// never uses real-mouse burst input. Closes everything it opens. Window positions are this PC's left-monitor
// coordinates (x<0); on another layout, edit them first.
// Usage: node tests/live-gapfix-native.mjs

import { spawn, spawnSync } from "node:child_process";
import { createInterface } from "node:readline";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { repeatGate } from "../scripts/lib/repeat-timing.mjs";

await repeatGate(import.meta.url); // --repeat N / --timing (no-op without them)

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.resolve(__dirname, "..", "native", "fastwincua-mcp.mjs");
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "fwc-gapfix-"));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const cleanup = []; // async fns run at the end
const spawnedPids = new Set();

function check(name, pass, detail = {}) {
  results.push({ test: name, pass: Boolean(pass) });
  console.log(`${pass ? "PASS" : "FAIL"}  ${name}  ${JSON.stringify(detail)}`);
}

function startServer(env = {}) {
  const proc = spawn(process.execPath, [SERVER], { stdio: ["pipe", "pipe", "inherit"], windowsHide: true, env: { ...process.env, ...env } });
  const pending = new Map();
  let seq = 0;
  createInterface({ input: proc.stdout }).on("line", (line) => {
    let m;
    try { m = JSON.parse(line); } catch { return; }
    if (pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
  });
  const rpc = (method, params) => new Promise((resolve) => {
    const id = ++seq;
    pending.set(id, resolve);
    proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  });
  const call = async (name, args) => {
    const t0 = performance.now();
    const m = await rpc("tools/call", { name, arguments: args });
    let res;
    try { res = JSON.parse(m.result?.content?.[0]?.text || "{}"); } catch { res = {}; }
    res._wall_ms = Math.round(performance.now() - t0);
    return res;
  };
  const stop = () => new Promise((r) => { proc.on("exit", r); proc.stdin.end(); setTimeout(r, 5000); });
  return { rpc, call, stop };
}

const median = (a) => { const s = [...a].sort((x, y) => x - y); return s.length ? s[Math.floor(s.length / 2)] : null; };

// ---- Synthetic test app: a 48px loading spinner that ignores clicks; optional big animation / UI hang ----
const SPINNER_SRC = path.join(TMP, "fwc-spinner.cs");
const SPINNER_EXE = path.join(TMP, "fwc-spinner.exe");
fs.writeFileSync(SPINNER_SRC, String.raw`
using System; using System.Diagnostics; using System.Drawing; using System.Drawing.Drawing2D;
using System.Runtime.InteropServices; using System.Threading; using System.Windows.Forms;
class F : Form {
  [DllImport("user32.dll")] static extern void DisableProcessWindowsGhosting();
  protected override bool ShowWithoutActivation { get { return true; } }
  int angle; long bigMs = 0, hangAfter = -1, hangMs = 0; Stopwatch sw = Stopwatch.StartNew(); System.Windows.Forms.Timer t;
  F(string[] a) {
    for (int i = 0; i + 1 < a.Length; i += 2) {
      long v = long.Parse(a[i + 1]);
      if (a[i] == "--big-ms") bigMs = v; else if (a[i] == "--hang-after") hangAfter = v; else if (a[i] == "--hang-ms") hangMs = v;
    }
    Text = "FWC Spinner"; BackColor = Color.White; DoubleBuffered = true;
    StartPosition = FormStartPosition.Manual; Location = new Point(-1000, 1200); Size = new Size(600, 500);
    t = new System.Windows.Forms.Timer { Interval = 30 };
    t.Tick += (s, e) => {
      angle = (angle + 12) % 360;
      if (hangAfter >= 0 && sw.ElapsedMilliseconds >= hangAfter) { hangAfter = -1; Thread.Sleep((int)hangMs); }
      Invalidate();
    };
    t.Start();
  }
  protected override void OnPaint(PaintEventArgs e) {
    var g = e.Graphics; g.SmoothingMode = SmoothingMode.AntiAlias;
    int cx = ClientSize.Width / 2, cy = ClientSize.Height / 2;
    using (var pen = new Pen(Color.FromArgb(40, 90, 200), 6)) g.DrawArc(pen, cx - 24, cy - 24, 48, 48, angle, 270);
    g.DrawString("Loading...", Font, Brushes.Gray, cx - 30, cy + 34);
    if (sw.ElapsedMilliseconds < bigMs) {
      int pos = (int)((sw.ElapsedMilliseconds / 3) % Math.Max(1, ClientSize.Width - 300));
      g.FillRectangle(Brushes.OrangeRed, pos, 20, 300, 160);
    }
  }
  [STAThread] static void Main(string[] a) { DisableProcessWindowsGhosting(); Application.Run(new F(a)); }
}
`);
const csc = "C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe";
const build = spawnSync(csc, ["/nologo", "/target:winexe", `/out:${SPINNER_EXE}`, "/r:System.Windows.Forms.dll", "/r:System.Drawing.dll", SPINNER_SRC], { encoding: "utf8" });
if (build.status !== 0) { console.error("spinner build failed", build.stdout, build.stderr); process.exit(1); }

const S = startServer();
const init = await S.rpc("initialize", { protocolVersion: "2024-11-05" });
const instructions = String(init.result?.instructions || "");

async function openSpinner(args = []) {
  // park:false: the app places itself in the clear middle band of the left monitor (x=-1000, y=1200).
  const r = await S.call("win_open", { app: "fwc-spinner", exe: SPINNER_EXE, args, reuse_existing: false, wait_ms: 8000, max_elements: 20, park: false });
  if (r.pid) spawnedPids.add(r.pid);
  return r;
}

// Chars typed per Notepad hwnd: removed again before closing so Notepad's session restore keeps nothing.
const typedChars = new Map();
const closedNotepads = new Set();
async function closeNotepad(srv, hwnd) {
  const n = typedChars.get(hwnd) || 0;
  if (n > 0) {
    const bs = Array.from({ length: n }, () => ({ action: "key_bg", key: "Backspace" }));
    await srv.call("win_act", { hwnd, steps: [{ action: "key_bg", key: "End" }, ...bs], observe_diff: false, verify: false });
    await sleep(300);
  }
  await srv.call("win_act", { hwnd, steps: [{ action: "close" }], observe_diff: false, verify: false });
  for (let i = 0; i < 12; i++) {
    await sleep(250);
    const wl = await srv.call("win_list", { app: "notepad" });
    if (!(wl.windows || []).some((w) => w.hwnd === hwnd)) return true;
    const dlg = await srv.call("win_tree", { hwnd, query: "Don't save" });
    const m = String(dlg.markdown || "").match(/\[(\d+)\]\s+Button\s+"Don't save"/i);
    if (m) await srv.call("win_act", { hwnd, steps: [{ action: "invoke", token: `${dlg.snapshot_id}:${m[1]}` }], observe_diff: false, verify: false });
  }
  return false;
}

async function openNotepad(srv, tag) {
  const file = path.join(TMP, `fwc-${tag}.txt`);
  fs.writeFileSync(file, "");
  const r = await srv.call("win_open", { app: "notepad", args: [file], reuse_existing: false, max_elements: 60 });
  if (r.ok) cleanup.push(() => (closedNotepads.has(r.hwnd) ? true : closeNotepad(srv, r.hwnd)));
  // Notepad puts the file name in its title a moment after the window appears.
  for (let i = 0; r.ok && i < 20; i++) {
    const wl = await srv.call("win_list", { pid: r.pid });
    if (String((wl.windows || []).find((w) => w.hwnd === r.hwnd)?.title || "").includes(`fwc-${tag}`)) break;
    await sleep(150);
  }
  return r;
}

// Real-mouse burst needs the user idle for 200ms: retry a few times instead of failing on a keystroke.
async function burstAct(hwnd, steps) {
  let r;
  for (let i = 0; i < 12; i++) {
    r = await S.call("win_act", { hwnd, steps, observe_diff: false });
    if (r.code !== "user_active" && r.code !== "user_interrupted") return r;
    await sleep(600);
  }
  return r;
}

try {
  // 1. Monitors + real device names + responding flag
  const wl = await S.call("win_list", {});
  const devices = new Set((wl.monitors || []).map((m) => m.device));
  const namesOk = (wl.monitors || []).length > 0 && [...devices].every((d) => /^DISPLAY\d+$/.test(d)) &&
    (wl.monitors || []).every((m) => m.bounds && m.work_area && typeof m.scale === "number" && typeof m.primary === "boolean");
  const winMonOk = (wl.windows || []).every((w) => devices.has(w.monitor) && typeof w.responding === "boolean");
  check("win_list monitors + real device names + responding", namesOk && winMonOk, { monitors: (wl.monitors || []).map((m) => `${m.device}${m.primary ? "*" : ""} ${m.bounds.width}x${m.bounds.height}@${m.scale}`), agent: wl.agent_display, windows: (wl.windows || []).length });
  check("server instructions use the machine setting (no hard-coded monitor text)", /Agent windows are parked on monitor \S+/.test(instructions) || /no monitor is assumed/.test(instructions), { line: instructions.split("\n")[1] });

  // 2. Effect evidence on a real Notepad edit
  const np = await openNotepad(S, "edit");
  check("notepad opened (parked by machine setting)", np.ok, { hwnd: np.hwnd, placement_ok: np.placement_ok, focus_changed: np.focus_changed, error: np.error });
  if (np.ok) {
    typedChars.set(np.hwnd, 20); // "fwc effect" + 10 x "z" below
    const typed = await S.call("win_act", { hwnd: np.hwnd, steps: [{ action: "type_bg", text: "fwc effect" }], observe_diff: false });
    const st = typed.results?.[0] || {};
    check("type_bg into Notepad -> effect changed", typed.ok && st.effect === "changed" && typed.effect === "changed" && !typed.suspected_noop, { effect: st.effect, evidence: st.effect_evidence, effect_ms: st.effect_ms, top: typed.effect });

    // Overhead: same one-char edit with and without the check.
    const on = [], off = [], onEffect = [];
    for (let i = 0; i < 5; i++) {
      const a = await S.call("win_act", { hwnd: np.hwnd, steps: [{ action: "type_bg", text: "z" }], observe_diff: false });
      on.push(a.elapsed_ms); onEffect.push(a.results?.[0]?.effect_ms);
      const b = await S.call("win_act", { hwnd: np.hwnd, steps: [{ action: "type_bg", text: "z" }], observe_diff: false, verify: false });
      off.push(b.elapsed_ms);
    }
    console.log(`INFO  overhead (Notepad type_bg, changed via UIA): verify on median ${median(on)}ms, off ${median(off)}ms, effect_ms median ${median(onEffect)}ms  on=${on} off=${off}`);

    // A click on empty space that changes nothing: Notepad's status bar strip. The first mouse click into a
    // background Notepad really does change it (its XAML parts switch to focused styling), so prime once.
    const pre = await S.call("win_screenshot", { hwnd: np.hwnd, max_dim: 512 });
    const sbClick = { action: "click_bg", x: Math.round(pre.orig_width * 0.6 * pre.scale), y: Math.round((pre.orig_height - 18) * pre.scale), coord_space: "screenshot" };
    await S.call("win_act", { hwnd: np.hwnd, steps: [{ ...sbClick, verify: false }], observe_diff: false });
    await sleep(300);
    const noop = await S.call("win_act", { hwnd: np.hwnd, steps: [sbClick], observe_diff: false });
    const ns = noop.results?.[0] || {};
    check("click on empty Notepad status bar -> no_change + suspected_noop", noop.ok && ns.effect === "no_change" && noop.suspected_noop === true, { effect: ns.effect, evidence: ns.effect_evidence, effect_ms: ns.effect_ms, top: noop.effect, noop_steps: noop.noop_steps, error: noop.error });

    // 3. set_frame read-back (same monitor; a cross-DPI move would put a window on the user's main screen)
    const fr = await S.call("win_act", { hwnd: np.hwnd, steps: [{ action: "set_frame", x: -1000, y: 1180, width: 640, height: 600 }], observe_diff: false });
    const f = fr.results?.[0] || {};
    check("set_frame reports requested/bounds/visible_bounds/dpi_adjusted and matches", fr.ok && f.matched === true && f.requested?.width === 640 && f.bounds?.width === 640 && f.bounds?.height === 600 && typeof f.dpi_adjusted === "boolean" && f.visible_bounds && f.monitor, { requested: f.requested, bounds: f.bounds, visible: f.visible_bounds, dpi_adjusted: f.dpi_adjusted, monitor: f.monitor });

    // 4. Screenshot coordinates refuse after the window moves, work again after a new capture
    const shot = await S.call("win_screenshot", { hwnd: np.hwnd, max_dim: 512 });
    await S.call("win_act", { hwnd: np.hwnd, steps: [{ action: "set_frame", x: -960, y: 1200, width: 640, height: 600 }], observe_diff: false });
    const stale = await S.call("win_act", { hwnd: np.hwnd, steps: [{ action: "click_bg", x: 100, y: 200, coord_space: "screenshot", verify: false }], observe_diff: false });
    check("screenshot coords refused after the window moved", stale.ok === false && /moved\/resized since the last win_screenshot/.test(stale.error || ""), { error: stale.error });
    await S.call("win_screenshot", { hwnd: np.hwnd, max_dim: 512 });
    const fresh = await S.call("win_act", { hwnd: np.hwnd, steps: [{ action: "click_bg", x: 100, y: 200, coord_space: "screenshot", verify: false }], observe_diff: false });
    check("screenshot coords work again after a fresh capture", fresh.ok, { error: fresh.error, shot_ok: shot.ok });

    // 5. Occlusion refusal names the covering window; raise:true succeeds and restores z-order.
    // (A second Notepad would just be a tab of this one, so the cover is the spinner test app, opened later = above.)
    await S.call("win_act", { hwnd: np.hwnd, steps: [{ action: "set_frame", x: -1000, y: 1180, width: 650, height: 600 }], observe_diff: false });
    const cover = await openSpinner();
    if (cover.ok) {
      await S.call("win_act", { hwnd: cover.hwnd, steps: [{ action: "set_frame", x: -700, y: 1300, width: 600, height: 550 }], observe_diff: false });
      const order = async () => {
        const ids = ((await S.call("win_list", {})).windows || []).map((w) => w.hwnd); // EnumWindows: top first
        return { notepad: ids.indexOf(np.hwnd), cover: ids.indexOf(cover.hwnd) };
      };
      const z0 = await order();
      // Client point (500, 400) of the Notepad lies under the cover window.
      const refused = await burstAct(np.hwnd, [{ action: "click_bg", x: 500, y: 400, burst: true }]);
      const names = (refused.covering || []).map((c) => c.hwnd);
      const nextSet = (refused.next || []).find((n) => n.action === "set_frame");
      const nextRaise = (refused.next || []).some((n) => n.raise === true);
      check("burst refusal names the covering window + suggests set_frame and raise", z0.cover < z0.notepad && refused.ok === false && refused.code === "occluded" && names.includes(cover.hwnd) && /fwc-spinner\.exe 'FWC Spinner'/.test(refused.error || "") && Boolean(nextSet) && nextRaise,
        { z0, code: refused.code, error: String(refused.error || "").slice(0, 240), covering: (refused.covering || []).map((c) => `${c.exe} ${c.hwnd}${c.topmost ? " topmost" : ""}`), next: refused.next });
      const raised = await burstAct(np.hwnd, [{ action: "click_bg", x: 500, y: 400, burst: true, raise: true }]);
      const r0 = raised.results?.[0] || {};
      const z1 = await order();
      check("raise:true burst succeeds, restores z-order and keeps focus", raised.ok && r0.raised === true && r0.z_restored === true && z1.cover < z1.notepad && r0.focus_changed === false,
        { error: raised.error, code: raised.code, raised: r0.raised, z_restored: r0.z_restored, effect: r0.effect, focus_changed: r0.focus_changed, focus_restored: r0.focus_restored, focus_note: r0.focus_note, z0, z1 });
      // Follow the suggested set_frame: then the burst is allowed without raise.
      if (nextSet) {
        await S.call("win_act", { hwnd: np.hwnd, steps: [{ action: "set_frame", x: nextSet.x, y: nextSet.y, width: nextSet.width, height: nextSet.height }], observe_diff: false });
        const after = await burstAct(np.hwnd, [{ action: "click_bg", x: 60, y: 120, burst: true }]);
        const a0 = after.results?.[0] || {};
        check("suggested set_frame rect is clear (burst allowed, focus handed back)", after.ok && a0.focus_changed === false, { suggested: nextSet, error: after.error, code: after.code, focus_changed: a0.focus_changed, focus_restored: a0.focus_restored, focus_note: a0.focus_note });
      }
      await S.call("win_act", { hwnd: cover.hwnd, steps: [{ action: "close" }], observe_diff: false });
      await sleep(300);
    } else {
      check("cover window opened", false, { error: cover.error });
    }
    // Close Notepad now: the single-screen run below needs a fresh Notepad process, not a new tab in this one.
    typedChars.set(np.hwnd, 20);
    check("notepad closed cleanly", await closeNotepad(S, np.hwnd), {});
    closedNotepads.add(np.hwnd);
  }

  // 6. Loading spinner: input that lands nowhere is flagged, the spinner alone is not "change"
  const sp = await openSpinner();
  check("spinner test app opened", sp.ok, { hwnd: sp.hwnd, error: sp.error });
  if (sp.ok) {
    await S.call("win_act", { hwnd: sp.hwnd, steps: [{ action: "set_frame", x: -1000, y: 1200, width: 600, height: 500 }], observe_diff: false });
    const click = await S.call("win_act", { hwnd: sp.hwnd, steps: [{ action: "click_bg", x: 292, y: 230 }] });
    const c0 = click.results?.[0] || {};
    check("click on a loading spinner -> no_change + suspected_noop", click.ok && c0.effect === "no_change" && click.suspected_noop === true && click.effect === "no_change", { effect: c0.effect, evidence: c0.effect_evidence, effect_ms: c0.effect_ms, top: click.effect });
    const burst = await burstAct(sp.hwnd, [{ action: "click_bg", x: 292, y: 230, burst: true }]);
    const b0 = burst.results?.[0] || {};
    check("burst click on a loading spinner -> no_change + suspected_noop", burst.ok && b0.effect === "no_change" && burst.suspected_noop === true, { effect: b0.effect, evidence: b0.effect_evidence, effect_ms: b0.effect_ms, error: burst.error, code: burst.code });
    const ws = await S.call("win_act", { hwnd: sp.hwnd, steps: [{ action: "wait_stable", timeout_ms: 3000 }], observe_diff: false });
    check("wait_stable: a small spinner alone counts as stable", ws.ok && ws.results?.[0]?.stable === true, { elapsed_ms: ws.results?.[0]?.elapsed_ms, error: ws.error });
    await S.call("win_act", { hwnd: sp.hwnd, steps: [{ action: "close" }], observe_diff: false });
  }

  // 7. wait_stable waits out a large animation
  const big = await openSpinner(["--big-ms", "1800"]);
  if (big.ok) {
    const ws = await S.call("win_act", { hwnd: big.hwnd, steps: [{ action: "wait_stable", timeout_ms: 6000 }], observe_diff: false });
    const w0 = ws.results?.[0] || {};
    check("wait_stable waits for a large animation to end", ws.ok && w0.stable === true && w0.elapsed_ms >= 600, { elapsed_ms: w0.elapsed_ms, captures: w0.captures, error: ws.error });
    await S.call("win_act", { hwnd: big.hwnd, steps: [{ action: "close" }], observe_diff: false });
    await sleep(300);
    const busy = await openSpinner(["--big-ms", "60000"]);
    if (busy.ok && busy.hwnd !== big.hwnd) {
      const ns = await S.call("win_act", { hwnd: busy.hwnd, steps: [{ action: "wait_stable", timeout_ms: 1200 }], observe_diff: false });
      check("wait_stable times out (not_stable) while a large area keeps changing", ns.ok === false && ns.code === "not_stable", { code: ns.code, error: ns.error });
      await S.call("win_act", { hwnd: busy.hwnd, steps: [{ action: "close" }], observe_diff: false });
      await sleep(300);
    } else {
      check("busy spinner opened as a new window", false, { error: busy.error, hwnd: busy.hwnd });
    }
  } else {
    check("big-animation spinner opened", false, { error: big.error });
  }

  // 8. Hung app: refused with app_not_responding, listed as responding:false; wait_stable waits it out
  const hung = await openSpinner(["--hang-after", "1500", "--hang-ms", "7500"]);
  if (hung.ok) {
    let resp = true;
    const t0 = performance.now();
    while (resp && performance.now() - t0 < 9000) {
      await sleep(400);
      const l = await S.call("win_list", { pid: hung.pid });
      resp = (l.windows || []).find((w) => w.hwnd === hung.hwnd)?.responding !== false;
    }
    check("win_list reports responding:false for a hung app", !resp, { after_ms: Math.round(performance.now() - t0) });
    const act = await S.call("win_act", { hwnd: hung.hwnd, steps: [{ action: "click_bg", x: 100, y: 100 }], observe_diff: false });
    check("input to a hung app refused with app_not_responding", act.ok === false && act.code === "app_not_responding" && /app_not_responding/.test(act.error || ""), { code: act.code, error: String(act.error || "").slice(0, 160) });
    const ws = await S.call("win_act", { hwnd: hung.hwnd, steps: [{ action: "wait_stable", timeout_ms: 8000 }], observe_diff: false });
    check("wait_stable waits through the hang until the app settles", ws.ok && ws.results?.[0]?.stable === true, { elapsed_ms: ws.results?.[0]?.elapsed_ms ?? ws.elapsed_ms, code: ws.code, error: ws.error });
    await S.call("win_act", { hwnd: hung.hwnd, steps: [{ action: "close" }], observe_diff: false });
  } else {
    check("hang spinner opened", false, { error: hung.error });
  }

  // 9. Single-screen mode: no parking, no moves, no monitor assumptions (non-burst only)
  const S1 = startServer({ FASTWINCUA_AGENT_DISPLAY: "none", FASTWINCUA_PARK_FRAME: "none" });
  const init1 = await S1.rpc("initialize", { protocolVersion: "2024-11-05" });
  const instr1 = String(init1.result?.instructions || "");
  check("single-screen: instructions assume no monitor", /no monitor is assumed/.test(instr1) && !/parked on monitor/.test(instr1), { line: instr1.split("\n")[1] });
  const l1 = await S1.call("win_list", {});
  check("single-screen: worker reports no agent display", l1.ok && l1.agent_display === null && !(l1.monitors || []).some((m) => m.agent), { agent: l1.agent_display });
  const file1 = path.join(TMP, "fwc-single.txt");
  fs.writeFileSync(file1, "");
  const o1 = await S1.call("win_open", { app: "notepad", args: [file1], reuse_existing: false, max_elements: 40, watch_ms: 1500 });
  if (o1.ok) {
    const b0 = ((await S1.call("win_list", { pid: o1.pid })).windows || []).find((w) => w.hwnd === o1.hwnd)?.bounds;
    await sleep(1800); // past the launch watcher
    const b1 = ((await S1.call("win_list", { pid: o1.pid })).windows || []).find((w) => w.hwnd === o1.hwnd)?.bounds;
    check("single-screen: win_open does not park or move the window", o1.placement_ok === null && o1.phases_ms?.park_ms === undefined && JSON.stringify(b0) === JSON.stringify(b1),
      { placement_ok: o1.placement_ok, park_ms: o1.phases_ms?.park_ms, bounds: b1, focus_changed: o1.focus_changed });
    const sf = await S1.call("win_act", { hwnd: o1.hwnd, steps: [{ action: "set_frame" }], observe_diff: false });
    check("single-screen: set_frame without a frame asks for explicit values", sf.ok === false && /explicit x, y, width and height/.test(sf.error || ""), { error: sf.error });
    await closeNotepad(S1, o1.hwnd);
  } else {
    check("single-screen: notepad opened", false, { error: o1.error });
  }
  await S1.stop();
} catch (e) {
  check("test run threw", false, { error: e.stack || e.message });
} finally {
  for (const fn of cleanup.reverse()) { try { await fn(); } catch {} }
  for (const pid of spawnedPids) { try { process.kill(pid); } catch {} }
  await S.stop();
  setTimeout(() => { try { fs.rmSync(TMP, { recursive: true, force: true }); } catch {} }, 1500);
}

const failed = results.filter((r) => !r.pass).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
setTimeout(() => process.exit(failed ? 1 : 0), 1800);
