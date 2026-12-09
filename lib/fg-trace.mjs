// Focus tracer client: spawns `fastwincua-win.exe --fg-trace` and checks foreground-change sequences.
// Events (JSON lines from the exe):
//   {ev:'ready', tick, sw, fg, pid, self}
//   {ev:'fg', src:'hook'|'poll', tick, sw, hwnd, pid, exe, title}
//   {ev:'mark', label, tick, sw}
//   {ev:'stopped', sw}
// `sw` is the tracer's Stopwatch in ms (0.01 resolution): use it for ordering and durations.
// `tick` is GetTickCount (hook dwmsEventTime), only ~10-16 ms resolution.

import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const FG_TRACE_EXE = path.join(HERE, '..', 'native', 'fastwincua-win.exe');

export function startFgTrace({ exe = FG_TRACE_EXE, readyTimeoutMs = 5000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(exe, ['--fg-trace'], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    const events = [];
    let ready = false;
    let stderr = '';
    let stopResolve = null;
    const closed = new Promise((res) => child.on('close', (code) => res(code)));

    const timer = setTimeout(() => {
      if (!ready) { child.kill(); reject(new Error('fg-trace: no ready within ' + readyTimeoutMs + ' ms')); }
    }, readyTimeoutMs);

    child.on('error', (err) => { clearTimeout(timer); if (!ready) reject(err); });
    child.stderr.on('data', (d) => { stderr += d; });
    closed.then((code) => {
      clearTimeout(timer);
      if (!ready) reject(new Error('fg-trace exited (' + code + ') before ready: ' + stderr.trim()));
    });

    const rl = createInterface({ input: child.stdout });
    rl.on('line', (line) => {
      line = line.trim();
      if (!line) return;
      let ev;
      try { ev = JSON.parse(line); } catch { ev = { ev: 'bad_line', line }; }
      events.push(ev);
      if (ev.ev === 'error' && !ready) { clearTimeout(timer); child.kill(); reject(new Error('fg-trace: ' + ev.error)); }
      if (ev.ev === 'ready' && !ready) {
        ready = true;
        clearTimeout(timer);
        resolve(handle);
      }
    });

    const handle = {
      events,
      child,
      mark(label) {
        const clean = String(label).replace(/[\r\n]+/g, ' ');
        child.stdin.write('mark ' + clean + '\n');
      },
      // Wait until a mark with this label has come back (marks are stamped when the tracer reads stdin).
      async markAck(label, timeoutMs = 2000) {
        this.mark(label);
        const t0 = Date.now();
        while (Date.now() - t0 < timeoutMs) {
          if (events.some((e) => e.ev === 'mark' && e.label === label)) return;
          await new Promise((r) => setTimeout(r, 2));
        }
        throw new Error('fg-trace: mark not acknowledged: ' + label);
      },
      async stop(timeoutMs = 3000) {
        if (child.exitCode === null && !child.stdin.destroyed) {
          child.stdin.write('stop\n');
          child.stdin.end();
        }
        const killer = setTimeout(() => child.kill(), timeoutMs);
        await closed;
        clearTimeout(killer);
        return events;
      },
    };
  });
}

const fgEvents = (events) => events.filter((e) => e.ev === 'fg').slice().sort((a, b) => a.sw - b.sw);

function toSet(x) {
  if (!x) return new Set();
  return new Set([...x].map(Number));
}

// Foreground transitions (consecutive duplicate hwnds collapsed), between two marks.
function windowTransitions(events, fromSw, toSw, startHwnd) {
  const out = [];
  let cur = startHwnd;
  for (const e of fgEvents(events)) {
    if (e.sw <= fromSw || e.sw > toSw) continue;
    if (Number(e.hwnd) === cur) continue;
    cur = Number(e.hwnd);
    out.push(e);
  }
  return out;
}

function findMark(events, label, afterSw = -Infinity) {
  return events.find((e) => e.ev === 'mark' && e.label === label && e.sw > afterSw);
}

// spec: { from, to, userHwnd, agentHwnds, kind: 'background'|'launch'|'burst_left'|'burst_right',
//         maxMs, maxCycles = 2, graceMs = 0, allowUnrestored = false }
// Returns { ok, verdict: 'clean'|'restored'|'unrestored'|'violation', detail, transitions, episodes }.
export function checkSequence(events, spec) {
  const { from, to, kind } = spec;
  const userHwnd = Number(spec.userHwnd);
  const agents = toSet(spec.agentHwnds);
  const maxCycles = spec.maxCycles ?? 2;
  const graceMs = spec.graceMs ?? 0;
  const fromMark = findMark(events, from);
  if (!fromMark) return { ok: false, verdict: 'violation', detail: 'mark not found: ' + from, transitions: [], episodes: [] };
  const toMark = findMark(events, to, fromMark.sw);
  if (!toMark) return { ok: false, verdict: 'violation', detail: 'mark not found after ' + from + ': ' + to, transitions: [], episodes: [] };

  const transitions = windowTransitions(events, fromMark.sw, toMark.sw + graceMs, userHwnd);
  const label = (e) => e.hwnd + (agents.has(Number(e.hwnd)) ? '[agent]' : '') + ' ' + (e.exe || '?') + ' "' + (e.title || '') + '" @' + (e.sw - fromMark.sw).toFixed(2) + 'ms/' + e.src;

  // Away episodes: foreground leaves userHwnd, then (maybe) returns.
  const episodes = [];
  let open = null;
  for (const e of transitions) {
    if (Number(e.hwnd) !== userHwnd) {
      if (!open) open = { leaveSw: e.sw, to: [e], returnSw: null, ms: null };
      else open.to.push(e);
    } else if (open) {
      open.returnSw = e.sw;
      open.ms = +(e.sw - open.leaveSw).toFixed(2);
      episodes.push(open);
      open = null;
    }
  }
  if (open) episodes.push(open);
  const unrestored = episodes.some((ep) => ep.returnSw === null);
  const base = { transitions, episodes };

  if (transitions.length === 0) return { ok: true, verdict: 'clean', detail: 'no foreground change', ...base };

  if (kind === 'background') {
    const bad = transitions.filter((e) => Number(e.hwnd) !== userHwnd);
    return {
      ok: false, verdict: 'violation',
      detail: 'background action changed foreground: ' + bad.map(label).join('; '), ...base,
    };
  }

  const describe = episodes.map((ep, i) => '#' + (i + 1) + ' -> ' + ep.to.map(label).join(' -> ')
    + (ep.returnSw === null ? ' (never returned)' : ' back in ' + ep.ms + 'ms')).join('; ');

  if (kind === 'burst_right') {
    return { ok: true, verdict: unrestored ? 'unrestored' : 'restored', detail: 'reported: ' + describe, ...base };
  }

  if (kind === 'launch' || kind === 'burst_left') {
    if (episodes.length > maxCycles) {
      return { ok: false, verdict: 'violation', detail: episodes.length + ' hand-back cycles > ' + maxCycles + ': ' + describe, ...base };
    }
    if (unrestored) {
      return { ok: !!spec.allowUnrestored, verdict: 'unrestored', detail: describe, ...base };
    }
    const late = episodes.filter((ep) => spec.maxMs != null && ep.ms > spec.maxMs);
    if (late.length) {
      return { ok: false, verdict: 'violation', detail: 'restored too late (> ' + spec.maxMs + 'ms): ' + describe, ...base };
    }
    return { ok: true, verdict: 'restored', detail: describe, ...base };
  }

  return { ok: false, verdict: 'violation', detail: 'unknown kind: ' + kind, ...base };
}

export function summarize(events) {
  const ready = events.find((e) => e.ev === 'ready') || null;
  const stopped = events.find((e) => e.ev === 'stopped') || null;
  const fg = fgEvents(events);
  const startFg = ready ? ready.fg : null;
  const endFg = fg.length ? fg[fg.length - 1].hwnd : startFg;
  return {
    ready: !!ready,
    stopped: !!stopped,
    startFg,
    endFg,
    // The user's window never got the foreground back: the scoreboard's "unrestored" bucket.
    unrestored: startFg != null && endFg !== startFg,
    marks: events.filter((e) => e.ev === 'mark').map((e) => ({ label: e.label, sw: e.sw })),
    fgEvents: fg.length,
    hook: fg.filter((e) => e.src === 'hook').length,
    poll: fg.filter((e) => e.src === 'poll').length, // >0 means the hook missed a change
    durationMs: ready && stopped ? +(stopped.sw - ready.sw).toFixed(2) : null,
    changes: fg.map((e) => ({ sw: e.sw, src: e.src, hwnd: e.hwnd, exe: e.exe, title: e.title })),
    bad: events.filter((e) => e.ev === 'bad_line' || e.ev === 'error'),
  };
}
