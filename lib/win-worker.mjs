// One client for native/fastwincua-win.exe's JSON-lines mode (plan step 4), used by the FastWinCUA MCP server
// and by the cua-driver proxy. Lifecycle:
// - Start: lazy, on the first call. A ping is queued first (tiny) to read the build stamp and capabilities;
//   `onStamp(info)` lets the owner compare the source hash.
// - Probes: `soft` calls give up on timeout (reject, or resolve null via `probe()`) and leave the worker alone.
// - Hard timeout: kills the worker and rejects every pending call. Nothing is ever replayed: a launch that was
//   sent but not acknowledged may have happened, so the caller sees an error, never a silent second launch.
// - Rebuild: when the exe's mtime changes (native/build.ps1 swaps it), the next call with nothing in flight
//   respawns on the new image.
// - Exit: the child is unref'd (never keeps node alive), killed on process exit, and exits by itself on stdin
//   EOF; shutdown() ends its stdin and kills it after a bounded wait.
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import fs from "node:fs";

const live = new Set();
let exitHooked = false;
function hookExit() {
  if (exitHooked) return;
  exitHooked = true;
  // Only "exit": signal handlers here would pre-empt the owner's own shutdown. If the parent dies any other
  // way, the worker sees EOF on stdin and exits by itself.
  process.on("exit", () => { for (const w of live) w._kill(); });
}

export class WinWorker {
  // exe: path to fastwincua-win.exe. args: worker args (e.g. ["--warm-aumid"]). env: child env (default: ours).
  // takeResult(result, rtMs): optional post-processing of every reply (the MCP server strips timing here).
  constructor({ exe, args = [], env, takeResult, onStamp } = {}) {
    this.exe = exe;
    this.args = args;
    this.env = env;
    this.takeResult = takeResult || ((r) => r);
    this.onStamp = onStamp;
    this.proc = null;
    this.mtimeMs = null;
    this.seq = 0;
    this.pending = new Map();
    this.info = null; // { source_hash, capabilities, agent } once the ping answers
    this.starts = 0;
  }

  // Fallbacks key on this: a worker that does not list a capability (an older exe) keeps the old path.
  has(cap) {
    return Boolean(this.info?.capabilities?.includes(cap));
  }

  _exeMtime() {
    try { return fs.statSync(this.exe).mtimeMs; } catch { return null; }
  }

  ensureStarted() {
    if (this.proc && !this.proc.killed) {
      // Rebuilt exe: respawn, but only between calls (never under a pending one).
      if (this.pending.size === 0) {
        const m = this._exeMtime();
        if (m !== null && this.mtimeMs !== null && m !== this.mtimeMs) this._retire();
        else return;
      } else return;
    }
    if (!fs.existsSync(this.exe)) throw new Error(`Missing ${this.exe}; run native/build.ps1 first.`);
    hookExit();
    const env = typeof this.env === "function" ? this.env() : this.env; // a function is read at each spawn
    const proc = spawn(this.exe, this.args, { stdio: ["pipe", "pipe", "inherit"], windowsHide: true, ...(env ? { env } : {}) });
    this.proc = proc;
    this.mtimeMs = this._exeMtime();
    this.starts++;
    live.add(this);
    proc.unref();
    proc.stdout.unref?.();
    proc.stdin.unref?.();

    const broken = (err) => {
      if (this.proc !== proc) return;
      this.proc = null;
      this.failAll(err || new Error("fastwincua-win.exe exited"));
    };
    proc.on("error", (err) => broken(new Error(`fastwincua-win.exe spawn error: ${err.message}`)));
    proc.stdin.on("error", (err) => broken(new Error(`fastwincua-win.exe stdin error: ${err.message}`)));
    proc.on("exit", () => broken(new Error("fastwincua-win.exe exited")));

    const rl = createInterface({ input: proc.stdout, crlfDelay: Infinity });
    rl.on("line", (line) => {
      if (!line.trim()) return;
      let msg;
      try { msg = JSON.parse(line); } catch { return; }
      const entry = msg.id !== undefined ? this.pending.get(msg.id) : undefined;
      if (!entry || entry.proc !== proc) return;
      this.pending.delete(msg.id);
      clearTimeout(entry.timer);
      entry.resolve(this.takeResult(msg.result, performance.now() - entry.t0));
    });

    this.info = null;
    this._ready = this.call("ping", {}, 5000, { soft: true }).then((r) => {
      if (this.proc !== proc) return this.info;
      // agent: the label an `--agent` worker claimed (swarm plan step 1), null for every other worker.
      // park: this worker's park slice { slot, slots, frame } (swarm plan step 4), null with no park frame.
      this.info = { source_hash: r?.source_hash ?? null, capabilities: Array.isArray(r?.capabilities) ? r.capabilities : [], agent: r?.agent ?? null, park: r?.park ?? null };
      try { this.onStamp?.(this.info); } catch {}
      return this.info;
    }).catch(() => null);
  }

  // Resolves (never rejects) once the startup ping has answered, after onStamp ran: the info, or null. Starts the
  // worker if needed. Already answered = an immediately resolved promise.
  ready() {
    try { this.ensureStarted(); } catch { return Promise.resolve(null); }
    return this._ready;
  }

  failAll(err) {
    for (const [, e] of this.pending) {
      clearTimeout(e.timer);
      e.reject(err);
    }
    this.pending.clear();
  }

  // The worker handles requests one at a time, so a quick call can wait behind a long UIA read.
  // `soft`: give up on timeout without touching the worker. Otherwise a timeout kills it (it is hung) and
  // rejects everything pending; the next call starts a fresh one.
  call(cmd, params = {}, timeoutMs = 15000, { soft = false } = {}) {
    try { this.ensureStarted(); } catch (err) { return Promise.reject(err); }
    const proc = this.proc;
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        if (soft) { reject(new Error(`winWorker ${cmd} timed out after ${timeoutMs}ms`)); return; }
        if (this.proc === proc) this.proc = null;
        this.failAll(new Error(`winWorker restarted after ${cmd} hung`));
        try { proc.kill(); } catch {}
        reject(new Error(`winWorker ${cmd} timed out after ${timeoutMs}ms (worker restarted)`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer, t0: performance.now(), proc });
      try {
        proc.stdin.write(JSON.stringify({ id, cmd, params }) + "\n");
      } catch (err) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(err);
      }
    });
  }

  // Fire-and-forget line with no id and no reply (swarm plan step 5: overlay_point). Never starts the worker, never
  // waits; dropped when the worker is down or does not list `cmd` as a capability.
  notify(cmd, params = {}) {
    const proc = this.proc;
    if (!proc || proc.killed || !this.has(cmd)) return false;
    try {
      proc.stdin.write(JSON.stringify({ cmd, params }) + "\n");
      return true;
    } catch {
      return false;
    }
  }

  // Soft read-only probe: the result, or null on timeout/error (capped at 300 ms by default).
  probe(cmd, params = {}, timeoutMs = 300) {
    return this.call(cmd, params, timeoutMs, { soft: true }).catch(() => null);
  }

  // ---- typed methods ----
  // Foreground hwnd + (UWP-resolved) pid, or null when unmeasurable.
  async foreground(timeoutMs = 300) {
    const r = await this.probe("foreground", {}, timeoutMs);
    if (!r?.ok || typeof r.hwnd !== "number" || r.hwnd === 0) return null;
    return { hwnd: r.hwnd, pid: Number.isInteger(r.pid) && r.pid > 0 ? r.pid : null, idle_ms: r.idle_ms ?? null };
  }

  // Hand focus to `hwnd` only if `expected` is still the foreground at that instant (never fights the user).
  // The worker waits for the shared pointer lock at most lock_wait_ms (swarm plan step 3), below this call's cap.
  restoreForeground(hwnd, expected, extra = {}, timeoutMs = 1500) {
    if (!expected) return Promise.reject(new Error("restoreForeground requires expected"));
    const lockWait = Math.max(0, Math.min(1200, timeoutMs - 300));
    return this.call("restore_foreground", { hwnd, expected, lock_wait_ms: lockWait, ...extra }, timeoutMs, { soft: true });
  }

  // CreateProcess + SW_SHOWNOACTIVATE. Hard call: a hang kills the worker; never retried here.
  launchBg(exe, args = [], timeoutMs = 5000) {
    return this.call("launch_bg", { exe, args }, timeoutMs);
  }

  _kill() {
    const p = this.proc;
    this.proc = null;
    live.delete(this);
    try { p?.kill(); } catch {}
  }

  _retire() {
    const p = this.proc;
    this.proc = null;
    try { p?.stdin?.end(); } catch {}
    if (p) setTimeout(() => { try { p.kill(); } catch {} }, 1000).unref();
  }

  // End stdin (the worker exits on EOF); kill it if it is still there after `waitMs`.
  shutdown(waitMs = 500) {
    const p = this.proc;
    this.proc = null;
    live.delete(this);
    this.failAll(new Error("winWorker shut down"));
    if (!p) return Promise.resolve();
    try { p.stdin.end(); } catch {}
    return new Promise((resolve) => {
      // Not unref'd: an awaited shutdown must hold the event loop for its (bounded) wait.
      const t = setTimeout(() => { try { p.kill(); } catch {} resolve(); }, waitMs);
      p.once("exit", () => { clearTimeout(t); resolve(); });
    });
  }
}

// Test double with the same surface: handlers[cmd](params) -> result (or a Promise). Unknown cmds reject.
export function createFakeWorker(handlers = {}, { capabilities = Object.keys(handlers) } = {}) {
  const calls = [];
  const fake = {
    calls,
    info: { source_hash: "fake", capabilities },
    has: (cap) => capabilities.includes(cap),
    async call(cmd, params = {}) {
      calls.push({ cmd, params });
      const h = handlers[cmd];
      if (!h) throw new Error(`fake worker: no handler for ${cmd}`);
      return h(params);
    },
    probe(cmd, params, _t) { return fake.call(cmd, params).catch(() => null); },
    foreground: WinWorker.prototype.foreground,
    restoreForeground: WinWorker.prototype.restoreForeground,
    launchBg: WinWorker.prototype.launchBg,
    shutdown: async () => {},
  };
  return fake;
}
