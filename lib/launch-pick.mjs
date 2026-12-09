// Launch ownership (deepen-perf plan step 1, 1a/1a'/1b). Pure: no I/O, no timers, no globals.
//
// Used by BOTH the native server (native/fastwincua-mcp.mjs handleWinOpen) and the proxy
// (cua-driver-mcp-proxy.mjs fast_app_open). Callers do the polling; this module only decides.
//
// Ownership proof (`ownedByLaunch`) = a NEW hwnd (not in beforeIds) whose resolved pid is a process
// this call demonstrably created (CreateProcess pid, or an activation pid with created_by_call), AND
// exactly one distinct new hwnd was seen in that pid through the full confirm interval.
// Exe-name substring, title and the uwp flag select windows but are NEVER proof.
// Restoring focus, registering as owned, watching and auto park/move all require the proof.

// The pid this launch demonstrably created, or null.
//   CreateProcess: the returned pid is ours by construction.
//   Activation: only when the worker reports created_by_call (pid absent from the pre-call process
//   snapshot AND process creation time >= call start, same FILETIME clock).
export function provenPidOf(launchResult) {
  const lr = launchResult;
  if (!lr || !Number.isInteger(lr.pid) || lr.pid <= 0) return null;
  if (lr.method === "activate") return lr.created_by_call === true ? lr.pid : null;
  return lr.pid; // "create_process" (or a pre-step-1 worker that reports no method: CreateProcess too)
}

// Proof (a)+(b) computed JS-side (the proxy launches through cua-driver, not our worker).
export function createdByCall({ pid, prePids, createdFtMs, callStartFtMs }) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (!(prePids instanceof Set) || prePids.has(pid)) return false;
  if (typeof createdFtMs !== "number" || typeof callStartFtMs !== "number") return false;
  return createdFtMs >= callStartFtMs;
}

export function ownershipLabel(launchResult) {
  return launchResult?.method === "activate" ? "created_by_activation" : "created_by_process";
}

// cfg:
//   beforeIds            Set of hwnds that existed before the launch (visible AND minimized)
//   beforeMinimizedIds   Set (proxy only): pre-existing minimized windows; one that turns visible is "restored"
//   provenPid            pid this call created (provenPidOf/createdByCall) or null
//   launchedPid          raw pid the launch returned (selection hint even when unproven, e.g. warm activation)
//   allowSoleNewWindow   select a sole new eligible window without proof (MCP: second Notepad). Never owned.
//   soleEligible(w)      which sole windows qualify (MCP: uwp or exe match, never title-only)
//   confirmDelayMs       100 (MCP) / 150 (proxy)
//   pollMs               delay between reads while searching
//   restoredReads        proxy: 3 identical reads before returning a restored-from-minimized window (0 = off)
//   deadline             absolute time (same clock as obs.now) after which the search gives up
//   ownership            label for a proven window ("created_by_process" | "created_by_activation")
export function initPick(cfg) {
  return {
    cfg: {
      beforeIds: cfg.beforeIds instanceof Set ? cfg.beforeIds : new Set(cfg.beforeIds || []),
      beforeMinimizedIds: cfg.beforeMinimizedIds instanceof Set ? cfg.beforeMinimizedIds : new Set(cfg.beforeMinimizedIds || []),
      provenPid: Number.isInteger(cfg.provenPid) && cfg.provenPid > 0 ? cfg.provenPid : null,
      launchedPid: Number.isInteger(cfg.launchedPid) && cfg.launchedPid > 0 ? cfg.launchedPid : null,
      allowSoleNewWindow: Boolean(cfg.allowSoleNewWindow),
      soleEligible: typeof cfg.soleEligible === "function" ? cfg.soleEligible : () => true,
      confirmDelayMs: Math.max(0, Number(cfg.confirmDelayMs ?? 100)),
      pollMs: Math.max(1, Number(cfg.pollMs ?? 20)),
      restoredReads: Math.max(0, Number(cfg.restoredReads ?? 0)),
      deadline: Number(cfg.deadline ?? Infinity),
      ownership: cfg.ownership || "created_by_process",
    },
    confirm: null, // { kind: "proof" | "sole", hwnd, since }
    seenInPid: new Set(), // every distinct new hwnd ever seen in provenPid
    lastAmbiguous: null,
    lastUnproven: null,
    lastRestored: null,
    restoredCount: 0,
    lastNew: [],
  };
}

const copyState = (s) => ({ ...s, seenInPid: new Set(s.seenInPid) });

function out(state, verdict, extra = {}) {
  return { state, verdict, nextDelayMs: null, owned: false, target: null, ownership: null, reason: null, ...extra };
}
const pending = (state, delay) => out(state, "pending", { nextDelayMs: Math.max(0, Math.round(delay)) });
const chosen = (state, w, owned, reason) =>
  out(state, "target", { target: w, owned, ownership: owned ? state.cfg.ownership : null, reason });

function atDeadline(s, now) {
  const c = s.cfg;
  if (now < c.deadline) return pending(s, c.pollMs);
  if (s.lastAmbiguous) return out(s, "ambiguous", { reason: "several_new_windows" });
  if (s.lastUnproven) return out(s, "none", { reason: "unproven_window" });
  if (s.lastRestored) return chosen(s, s.lastRestored, false, "restored_minimized");
  return out(s, "none", { reason: "timeout" });
}

// A confirm may run past the deadline by at most one confirm interval (a flapping window cannot extend it).
function confirmPending(s, now, remaining) {
  if (now >= s.cfg.deadline + s.cfg.confirmDelayMs) {
    s.confirm = null;
    return atDeadline(s, now);
  }
  return pending(s, remaining);
}

// obs: { now, windows } where windows = [{ hwnd, pid, minimized, match, uwp, title }] or null (failed read).
// Returns { state, verdict: "target"|"pending"|"ambiguous"|"none", nextDelayMs, owned, target, ownership, reason }.
export function step(prev, obs) {
  const s = copyState(prev);
  const c = s.cfg;
  const now = Number(obs?.now ?? 0);
  if (!Array.isArray(obs?.windows)) return s.confirm ? confirmPending(s, now, c.pollMs) : atDeadline(s, now);

  const newCands = obs.windows.filter((w) => w && !w.minimized && !c.beforeIds.has(w.hwnd));
  const restored = obs.windows.filter((w) => w && !w.minimized && c.beforeMinimizedIds.has(w.hwnd));
  // childOfProven: the caller checked that the window's process was created by provenPid after the call
  // started (an activation stub such as Notepad's that hands its window to a child it spawned).
  const ours = c.provenPid ? newCands.filter((w) => w.pid === c.provenPid || w.childOfProven === true) : [];
  for (const w of ours) s.seenInPid.add(w.hwnd);
  s.lastNew = newCands;

  // A. A window in the process this call created.
  if (ours.length) {
    s.lastRestored = null;
    s.restoredCount = 0;
    if (s.seenInPid.size > 1) {
      // Two distinct new hwnds in our pid: still ours to return, but not provably the one we launched.
      const keep = ours.find((w) => s.confirm && w.hwnd === s.confirm.hwnd) || ours[0];
      s.confirm = null;
      return chosen(s, keep, false, "second_hwnd_in_pid");
    }
    const w = ours[0];
    if (!s.confirm || s.confirm.kind !== "proof" || s.confirm.hwnd !== w.hwnd) s.confirm = { kind: "proof", hwnd: w.hwnd, since: now };
    const held = now - s.confirm.since;
    if (held >= c.confirmDelayMs) return chosen(s, w, true, "proven");
    return confirmPending(s, now, c.confirmDelayMs - held);
  }
  // The proof window vanished before the confirm ended: the interval restarts if it comes back.
  if (s.confirm?.kind === "proof") s.confirm = null;

  // B. The launch's own pid, but unproven (warm activation hand-off, activation pid not created by us).
  const byPid = c.launchedPid && c.launchedPid !== c.provenPid ? newCands.filter((w) => w.pid === c.launchedPid) : [];
  if (byPid.length) {
    s.confirm = null;
    return chosen(s, byPid[0], false, "pid_unproven");
  }

  // C. Several new windows: keep polling (a proven one may still appear), ambiguous at the deadline.
  if (newCands.length > 1) {
    s.lastAmbiguous = newCands;
    s.confirm = null;
    s.lastRestored = null;
    s.restoredCount = 0;
    return atDeadline(s, now);
  }

  // D. Exactly one new window outside our pid.
  if (newCands.length === 1) {
    s.lastRestored = null;
    s.restoredCount = 0;
    const w = newCands[0];
    if (!c.allowSoleNewWindow || !c.soleEligible(w)) {
      s.lastUnproven = w;
      s.confirm = null;
      return atDeadline(s, now);
    }
    if (!s.confirm || s.confirm.kind !== "sole" || s.confirm.hwnd !== w.hwnd) s.confirm = { kind: "sole", hwnd: w.hwnd, since: now };
    const held = now - s.confirm.since;
    if (held >= c.confirmDelayMs) return chosen(s, w, false, "sole_new_window");
    return confirmPending(s, now, c.confirmDelayMs - held);
  }

  // E. No new window. Proxy: a pre-existing minimized window that came back (single-instance app).
  s.confirm = null;
  if (c.restoredReads > 0 && restored.length === 1) {
    if (s.lastRestored && s.lastRestored.hwnd === restored[0].hwnd) s.restoredCount++;
    else { s.lastRestored = restored[0]; s.restoredCount = 1; }
    if (s.restoredCount >= c.restoredReads) return chosen(s, restored[0], false, "restored_minimized");
  } else {
    s.lastRestored = null;
    s.restoredCount = 0;
  }
  return atDeadline(s, now);
}

// 1a timeout rule: hand focus back only when the CURRENT foreground window is new (not in beforeIds)
// and its (UWP-resolved) pid is the process this call created, and no second new window was seen in it.
// Covers untitled splashes and name mismatches that list_windows never returns.
export function timeoutRestoreAllowed({ fg, fgBefore, beforeIds, provenPid, seenInPidCount = 0 }) {
  if (!fg || !fg.hwnd || !Number.isInteger(provenPid) || provenPid <= 0) return false;
  if (fg.hwnd === fgBefore) return false;
  if (beforeIds instanceof Set && beforeIds.has(fg.hwnd)) return false;
  if (seenInPidCount > 1) return false;
  return fg.pid === provenPid;
}

// Late-window binder for watchLaunch (1a "Late windows"). Watches ONE created pid.
//   - exactly one distinct new hwnd must exist in that pid for the full confirm interval -> "bind" (once)
//   - a second distinct hwnd during the confirm -> "abandon": both left untouched
//   - after binding, only the bound hwnd is ever acted on ("bound"); later hwnds are never touched
// Start already bound (boundHwnd) when the open itself proved ownership.
// seenHwnds: new hwnds of that pid the open already saw (one that vanished still counts as distinct).
export function initLateBind({ beforeIds, confirmDelayMs = 100, boundHwnd = null, seenHwnds = [] }) {
  return {
    beforeIds: beforeIds instanceof Set ? beforeIds : new Set(beforeIds || []),
    confirmDelayMs: Math.max(0, Number(confirmDelayMs)),
    phase: boundHwnd ? "bound" : "watch", // watch | confirm | bound | abandoned
    hwnd: boundHwnd || null,
    since: null,
    seen: new Set([...(boundHwnd ? [boundHwnd] : []), ...seenHwnds]),
  };
}

// obs: { now, windows } = windows listed for the created pid (null = failed read).
// Returns { state, action: "wait"|"bind"|"bound"|"abandon", hwnd }.
export function lateBindStep(prev, obs) {
  const s = { ...prev, seen: new Set(prev.seen) };
  if (s.phase === "bound") return { state: s, action: "bound", hwnd: s.hwnd };
  if (s.phase === "abandoned") return { state: s, action: "abandon", hwnd: null };
  if (!Array.isArray(obs?.windows)) return { state: s, action: "wait", hwnd: null };
  const now = Number(obs.now ?? 0);
  const fresh = obs.windows.filter((w) => w && !w.minimized && !s.beforeIds.has(w.hwnd));
  for (const w of fresh) s.seen.add(w.hwnd);
  if (s.seen.size > 1) {
    s.phase = "abandoned";
    s.hwnd = null;
    return { state: s, action: "abandon", hwnd: null };
  }
  if (fresh.length === 0) {
    // Gone before the confirm ended: the interval restarts if the same hwnd comes back.
    if (s.phase === "confirm") { s.phase = "watch"; s.since = null; }
    return { state: s, action: "wait", hwnd: null };
  }
  const w = fresh[0];
  if (s.phase === "watch") {
    s.phase = "confirm";
    s.hwnd = w.hwnd;
    s.since = now;
  }
  if (now - s.since >= s.confirmDelayMs) {
    s.phase = "bound";
    return { state: s, action: "bind", hwnd: s.hwnd };
  }
  return { state: s, action: "wait", hwnd: null };
}
