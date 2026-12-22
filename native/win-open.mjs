// win_open: launch or reuse a desktop app window, prove it is ours, park it, hand focus back, read its UIA tree.
// Moved out of fastwincua-mcp.mjs (refactor plan 2026-12-10 step 1) so it can be tested with a fake worker and a
// fake clock. Every dependency is injected; building it starts nothing.
//   createWinOpen({ worker, ownedHwnds, getAgent, sleep, clockNow }) -> { handleWinOpen, watchLaunch, foregroundInfo }
//   worker     lib/win-worker.mjs client (or createFakeWorker): .call(cmd, params, timeoutMs?, opts?)
//   ownedHwnds Map<hwnd, pid> of windows this session launched (shared with win_act's close check)
//   getAgent   () => { label, park_slots } (may be async), read per win_open call (lib/agent-display.mjs agentPark).
//              With `monitor` given, the window goes into this label's slot of that monitor's work area (swarm plan
//              step 4, monitorSlice). Without it nothing is moved.
//   sleep      (ms) => Promise
//   clockNow   () => ms, the only clock used here (performance.now in production)
//   scopeWindows (windows) => Promise<Map<hwnd, {verdict}>|null>, optional (swarm plan step 2): reuse_existing and
//              park_existing skip windows another live agent owns; null (check failed) reuses nothing.
import path from "node:path";
import { initPick, step as pickStep, provenPidOf, ownershipLabel, timeoutRestoreAllowed, initLateBind, lateBindStep } from "../lib/launch-pick.mjs";
import { parkSlotSharedWarning, monitorSlice } from "../lib/agent-display.mjs";

// Inside the requested slice (8 px slack for invisible borders), not just on its monitor.
const inFrame = (b, fr) => Boolean(b && fr && b.x >= fr.x - 8 && b.y >= fr.y - 8 &&
  b.x + b.width <= fr.x + fr.width + 8 && b.y + b.height <= fr.y + fr.height + 8);

// The set_frame rect for `area`: big windows fill it; small ones (dialogs, splash; keepSize) keep their size,
// centred, a third of the way down.
export function placeRect(area, bounds, keepSize) {
  if (!keepSize || !bounds) return { x: area.x, y: area.y, width: area.width, height: area.height };
  const width = Math.min(area.width, Math.max(1, bounds.width));
  const height = Math.min(area.height, Math.max(1, bounds.height));
  return { x: area.x + Math.max(0, Math.floor((area.width - width) / 2)), y: area.y + Math.max(0, Math.floor((area.height - height) / 3)), width, height };
}

const USER_WINDOW_NEXT ="This is the user's window (no agent opened it): win_act on it needs allow_user_window:true, only if the user asked. For your own window, call win_open without reuse_existing.";

export function createWinOpen({ worker, ownedHwnds, getAgent, sleep, clockNow, scopeWindows = null }) {
  async function foregroundInfo() {
    try {
      const r = await worker.call("foreground", {}, 5000, { soft: true });
      // pid is resolved through ApplicationFrameHost to the hosted app for UWP frames (launch ownership proof).
      // hwnd is the raw foreground (gates); baseline_hwnd reads another agent's burst target as that burst's
      // baseline (swarm plan step 3) and is what focus_changed compares, baseline with baseline.
      const baseline = Number.isInteger(r?.baseline_hwnd) && r.baseline_hwnd !== 0 ? r.baseline_hwnd : r?.hwnd;
      return r?.ok ? { hwnd: r.hwnd, baseline_hwnd: baseline, pid: Number.isInteger(r.pid) && r.pid > 0 ? r.pid : null, idle_ms: r.idle_ms ?? null } : null;
    } catch {
      return null;
    }
  }

  async function foregroundHwnd() {
    const info = await foregroundInfo();
    return info ? info.hwnd : null;
  }

  async function baselineHwnd() {
    const info = await foregroundInfo();
    return info ? info.baseline_hwnd : null;
  }

  async function handleWinOpen(args) {
    const t0 = clockNow();
    const phases = {};
    const {
      app,
      exe,
      args: cliArgs = [],
      monitor = null,
      park_existing = false,
      reuse_existing = false,
      query = "",
      max_elements = 150,
      max_depth = 12,
      wait_ms = 4000,
      watch_ms = 3000,
    } = args || {};
    const waitMs = Math.min(60000, Math.max(1000, Number(wait_ms) || 4000));
    const watchMs = Math.min(120000, Math.max(0, Number(watch_ms ?? 3000)));
    if (!app) return { ok: false, error: "win_open requires `app`" };
    const wantMonitor = monitor != null && String(monitor).trim() !== "";
    // The baseline is read at once; the agent's label waits for the worker's startup ping (swarm plan step 4).
    const [fgBefore, agentInfo] = await Promise.all([baselineHwnd(), getAgent()]);
    // list_windows matches `app` as a substring of the exe name or title, so a full path ("C:/x/app.exe") would
    // never match its own window: search by the file name instead.
    const listApp = /[\\/]/.test(app) ? path.basename(app.replace(/\\/g, "/")) : app;

    const tList0 = clockNow();
    // The monitor list rides on the full-list read the launch needs anyway (no extra round trip).
    const [before, beforeAll] = await Promise.all([
      worker.call("list_windows", { app: listApp, include_minimized: false, include_monitors: false }),
      worker.call("list_windows", { include_minimized: true, include_monitors: wantMonitor }),
    ]);
    if (!beforeAll?.ok) {
      return { ok: false, error: beforeAll?.error || "Failed to list windows before launch", phases_ms: phases };
    }
    const beforeIds = new Set((beforeAll.windows || []).map((w) => w.hwnd));
    phases.list_ms = Math.round(clockNow() - tList0);
    // Placement is per call only: `monitor` names the screen; this agent's slot of its work area is the target.
    // An unknown monitor is refused before anything is launched.
    let agent = { frame: null, shared: false };
    if (wantMonitor) {
      agent = monitorSlice(beforeAll.monitors, monitor, { label: agentInfo?.label ?? null, park_slots: agentInfo?.park_slots ?? 2 });
      if (!agent.ok) return { ok: false, code: agent.code, error: agent.error, phases_ms: phases };
    }
    const parkOn = Boolean(agent.frame);

    // Default: reuse only a window THIS session opened (matching both hwnd and pid).
    const exeMatches = (before.windows || []).filter((w) => w.match === "exe");
    let target = exeMatches.find((w) => ownedHwnds.has(w.hwnd) && ownedHwnds.get(w.hwnd) === w.pid) || null;
    // reuse_existing (and so park_existing) never takes another agent's window. Whatever it reuses that is not
    // ours is the user's window: the result says win_act on it needs allow_user_window.
    let userWindow = false;
    if (!target && reuse_existing && exeMatches.length) {
      const verdicts = scopeWindows ? await scopeWindows(exeMatches) : null;
      target = exeMatches.find((w) => {
        if (!scopeWindows) return true;
        const v = verdicts?.get(w.hwnd)?.verdict;
        return v === "self" || v === "dialog" || v === "user";
      }) || null;
      userWindow = Boolean(target) && (!scopeWindows || verdicts.get(target.hwnd).verdict === "user");
    }
    let launched = false;

    const giveFocusBack = async (ourHwnd, minIdleMs = 0) => {
      const now = await foregroundHwnd();
      if (!fgBefore || !now || now === fgBefore || now !== ourHwnd) return false;
      const rr = await worker
        .call("restore_foreground", { hwnd: fgBefore, expected: ourHwnd, ...(minIdleMs > 0 ? { min_idle_ms: minIdleMs } : {}) })
        .catch(() => null);
      return Boolean(rr?.restored);
    };

    // Launch ownership (lib/launch-pick.mjs): restoring focus, registering in ownedHwnds, watching and auto
    // park all need proof that the window came from a process THIS call created. Unproven windows are still
    // returned (second Notepad hand-off, warm activation), with owned:false and measured focus.
    let ownedByLaunch = false;
    let ownership = null;
    let launchMethod = null;
    const unprovenNote = "unrestored: launch ownership unproven";
    if (!target) {
      launched = true;
      const tLaunch0 = clockNow();
      const launchExe = exe || (/\.exe$/i.test(app) ? app : `${app}.exe`);
      // `app` lets the worker activate packaged apps by AUMID; an explicit `exe` always skips activation.
      const lr = await worker.call("launch_bg", { exe: launchExe, args: cliArgs, ...(exe ? {} : { app }) });
      phases.launch_ms = Math.round(clockNow() - tLaunch0);
      if (!lr.ok) {
        const notFound = /error 2\b/.test(String(lr.error || ""));
        if (lr.code === "activation_timeout") {
          // Never replayed. Whatever window the late activation opens is not ours to touch.
          const fgNow = await baselineHwnd();
          const changed = fgBefore === null || fgNow === null ? null : fgBefore !== fgNow;
          return { ok: false, error: lr.error, code: lr.code, owned: false, focus_changed: changed, ...(changed ? { focus_note: unprovenNote } : {}), phases_ms: phases };
        }
        return {
          ok: false,
          error: notFound ? `"${launchExe}" was not found on PATH: pass exe with the app's full .exe path.` : lr.error,
          phases_ms: phases,
        };
      }
      launchMethod = lr.method || "create_process";
      const provenPid = provenPidOf(lr);

      // First read immediately, then every 20 ms (a list_windows read costs ~0.4 ms in the worker).
      const tFind0 = clockNow();
      let pick = initPick({
        beforeIds,
        provenPid,
        launchedPid: lr.pid,
        allowSoleNewWindow: true, // second Notepad: a sole new exe/UWP window is returned, never owned
        soleEligible: (w) => Boolean(w.uwp || w.match === "exe"),
        confirmDelayMs: 100,
        pollMs: 20,
        deadline: tFind0 + waitMs,
        ownership: ownershipLabel(lr),
      });
      let res;
      let delay = 0;
      let reads = 0;
      // pid -> true when that process was created by provenPid at/after the call start (one process_info each).
      const childProven = new Map();
      const markChildren = async (wins) => {
        if (!provenPid || !Number.isFinite(lr.call_start_ft_ms)) return wins;
        for (const w of wins) {
          if (beforeIds.has(w.hwnd) || w.pid === provenPid || !Number.isInteger(w.pid)) continue;
          if (!childProven.has(w.pid)) {
            const pi = await worker.call("process_info", { pid: w.pid }, 3000, { soft: true }).catch(() => null);
            childProven.set(w.pid, Boolean(pi?.exists && pi.parent_pid === provenPid && pi.created_ft_ms >= lr.call_start_ft_ms));
          }
        }
        return wins.map((w) => (childProven.get(w.pid) ? { ...w, childOfProven: true } : w));
      };
      for (;;) {
        if (delay > 0) await sleep(delay);
        const after = await worker.call("list_windows", { app: listApp, include_minimized: false, include_monitors: false });
        reads++;
        const wins = after?.ok ? await markChildren(after.windows || []) : null;
        res = pickStep(pick, { now: clockNow(), windows: wins });
        pick = res.state;
        if (res.verdict !== "pending") break;
        delay = res.nextDelayMs;
      }
      phases.find_ms = Math.round(clockNow() - tFind0);
      phases.find_reads = reads;

      if (res.verdict !== "target") {
        // 1a: restore only when the foreground window is new and its (UWP-resolved) pid is the process we created.
        // This also covers untitled splashes and name mismatches that list_windows never returns.
        const fg = await foregroundInfo();
        let focusRestored = false;
        if (timeoutRestoreAllowed({ fg, fgBefore, beforeIds, provenPid, seenInPidCount: pick.seenInPid.size })) {
          const rr = await worker.call("restore_foreground", { hwnd: fgBefore, expected: fg.hwnd }).catch(() => null);
          focusRestored = Boolean(rr?.restored);
        }
        const fgAfter = focusRestored ? await baselineHwnd() : fg ? fg.baseline_hwnd : null;
        const changed = fgBefore === null || fgAfter === null ? null : fgBefore !== fgAfter;
        // Late windows: watch only a process this call demonstrably created, bound to ONE confirmed hwnd.
        if (provenPid && pick.seenInPid.size <= 1) {
          watchLaunch({ fgBefore, pid: provenPid, boundHwnd: null, seenHwnds: [...pick.seenInPid], beforeIds, ms: watchMs, parkFrame: agent.frame });
        }
        const cands = pick.lastAmbiguous || pick.lastNew || [];
        return {
          ok: false,
          error: res.verdict === "ambiguous"
            ? `Several new "${app}" windows appeared; not guessing which is ours.`
            : `Window for "${app}" did not appear within ${Math.round(waitMs / 1000)}s (slow app? pass wait_ms)`,
          candidates: cands.map((w) => ({ hwnd: w.hwnd, title: w.title, exe: w.exe })),
          owned: false,
          focus_changed: changed,
          ...(focusRestored ? { focus_restored: true, focus_stolen_briefly: true } : changed ? { focus_note: unprovenNote } : {}),
          phases_ms: phases,
        };
      }
      target = res.target;
      ownedByLaunch = res.owned;
      ownership = res.ownership && target.childOfProven ? `${res.ownership}_child` : res.ownership;
      if (ownedByLaunch) ownedHwnds.set(target.hwnd, target.pid);
    }

    let focusRestored = false;
    if (ownedByLaunch) {
      focusRestored = await giveFocusBack(target.hwnd);
      // Bound to this one hwnd: guards its focus for watch_ms; later windows of the pid are never touched.
      watchLaunch({ fgBefore, pid: target.pid, boundHwnd: target.hwnd, beforeIds, ms: watchMs, parkFrame: agent.frame });
    }

    // placement_ok: null without `monitor` (the window stays where Windows put it). With it, "placed" means inside
    // this agent's slice of that monitor's work area (swarm plan step 4), not just on the monitor.
    const inSlice = parkOn ? inFrame(target.bounds, agent.frame) : null;
    let placement = { parked: false, ok: inSlice };
    if (parkOn && (ownedByLaunch || park_existing) && !inSlice) {
      const tPark0 = clockNow();
      const fr = await worker.call("set_frame", { hwnd: target.hwnd, ...placeRect(agent.frame), expect_pid: target.pid });
      phases.park_ms = Math.round(clockNow() - tPark0);
      placement = { parked: true, ok: Boolean(fr.ok) && (fr.matched !== false || inFrame(fr.bounds, agent.frame)), bounds: fr.bounds, monitor: fr.monitor, error: fr.ok ? undefined : fr.error };
    }

    const tTree0 = clockNow();
    const tree = await worker.call("get_tree", {
      hwnd: target.hwnd,
      query,
      max_elements,
      max_depth,
    });
    phases.tree_ms = Math.round(clockNow() - tTree0);
    // Our own earlier window, still closing when it was picked (close, then open again at once): forget it and
    // launch. Each retry drops one owned window, so this ends.
    if (!launched && !tree.ok && /closed (hwnd|during)/i.test(tree.error || "") && ownedHwnds.delete(target.hwnd)) return handleWinOpen(args);
    if (ownedByLaunch) focusRestored = (await giveFocusBack(target.hwnd)) || focusRestored;
    const fgAfter = await baselineHwnd();
    const focusChanged = fgBefore === null || fgAfter === null ? null : fgBefore !== fgAfter;

    return {
      ok: Boolean(tree.ok),
      ...(tree.ok ? {} : { error: tree.error }),
      elapsed_ms: Math.round(clockNow() - t0),
      launched,
      ...(launched ? { owned: ownedByLaunch, ...(ownership ? { ownership } : {}), launch_method: launchMethod } : {}),
      ...(launched && !ownedByLaunch && focusChanged ? { focus_note: unprovenNote } : {}),
      phases_ms: phases,
      placement_ok: placement.ok,
      ...(placement.parked && !placement.ok
        ? { warning: `Window did not land in its slot on ${agent.device}${placement.error ? `: ${placement.error}` : ""}`, bounds: placement.bounds }
        : {}),
      ...(parkOn && agent.shared ? { park_slot_shared: parkSlotSharedWarning(agent) } : {}),
      focus_changed: focusChanged,
      ...(focusRestored ? { focus_restored: true, focus_stolen_briefly: true } : {}),
      ...(userWindow ? { next: USER_WINDOW_NEXT } : {}),
      hwnd: target.hwnd,
      pid: target.pid,
      title: tree.title || target.title,
      snapshot_id: tree.snapshot_id,
      walked: tree.walked,
      returned: tree.returned,
      truncated: tree.truncated,
      markdown: tree.markdown,
    };
  }

  // Fire-and-forget from handleWinOpen (the promise is returned for tests only): for `ms` after a launch, guard
  // ONE window of a process this call demonstrably created.
  // - boundHwnd given (the open proved ownership): only that hwnd's focus is guarded.
  // - boundHwnd null (win_open timed out): watch the created pid; exactly one distinct new hwnd must exist for
  //   the full confirm interval before the first registration, park or restore (lib/launch-pick.mjs lateBindStep).
  //   A second hwnd during the confirm leaves both untouched; an hwnd arriving after binding is never touched.
  // Hands focus back at most once (never while the user is actively giving input).
  // parkFrame: this agent's slice of the requested monitor (null: no monitor, nothing is moved); a late window outside
  // it is moved in even when it is already on that monitor (another agent's slot).
  function watchLaunch({ fgBefore, pid, boundHwnd, seenHwnds = [], beforeIds, ms, parkFrame = null, confirmDelayMs = 100 }) {
    if (!pid || ms <= 0) return Promise.resolve();
    const end = clockNow() + ms;
    let bind = initLateBind({ beforeIds, confirmDelayMs, boundHwnd, seenHwnds });

    return (async () => {
      while (clockNow() < end) {
        await sleep(bind.phase === "confirm" ? 50 : 200);
        let wl = null;
        if (bind.phase !== "bound") {
          wl = await worker.call("list_windows", { pid, include_minimized: false, include_monitors: false }, 5000, { soft: true }).catch(() => null);
        }
        const r = lateBindStep(bind, { now: clockNow(), windows: wl ? (wl.ok ? wl.windows || [] : null) : [] });
        bind = r.state;
        if (r.action === "abandon") return;
        if (r.action === "wait") continue;
        const hwnd = bind.hwnd;
        if (r.action === "bind") {
          const w = (wl?.windows || []).find((x) => x.hwnd === hwnd);
          ownedHwnds.set(hwnd, pid);
          if (parkFrame && w && !inFrame(w.bounds, parkFrame)) {
            // Big windows fill the slice; small ones (dialogs, splash) keep their size, centred in it.
            const big = w.bounds && w.bounds.width >= 800 && w.bounds.height >= 600;
            await worker.call("set_frame", { hwnd, ...placeRect(parkFrame, w.bounds, !big) }, 5000, { soft: true }).catch(() => null);
          }
        }
        if (!fgBefore) continue;
        const now = await foregroundHwnd();
        if (now && now === hwnd && now !== fgBefore) {
          const rr = await worker
            .call("restore_foreground", { hwnd: fgBefore, expected: now, min_idle_ms: 200 }, 5000, { soft: true })
            .catch(() => null);
          if (rr?.restored) return; // handed back once: done
        }
      }
    })().catch(() => {});
  }

  return { handleWinOpen, watchLaunch, foregroundInfo };
}
