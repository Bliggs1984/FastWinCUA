/**
 * Agent registry (swarm plan 2026-12-10, steps 1-2). Every FastWinCUA MCP server is one agent with a label
 * (A1, A2, ...) claimed by its worker as a named kernel mutex. Each agent publishes the windows it owns in
 * %USERPROFILE%\.fastwincua\agents\A{n}.json = { label, color, windows: [{ hwnd, pid }] } (pid = resolved pid).
 *
 * - Writes are temp-then-rename, so a reader never sees half a file.
 * - Readers never delete a record. A record whose label is not live (its mutex is gone) is ignored; a new owner of
 *   the label overwrites it. An unreadable record of a live label fails closed: every window counts as that agent's.
 * - Liveness comes from the worker's `scope` command (Mutex.TryOpenExisting); this module only reads files.
 *
 * scopeDecision() is the win_act precedence rule, pure so verify-proxy can table-test it:
 *   1. the hwnd, or its root owner (a dialog of our app), is a window this agent owns -> allowed
 *   2. it is in a live other agent's record (or that record is unreadable) -> owned_by_agent (allow_user_window
 *      does not override this)
 *   3. its owner links, nearest first: a window of ours in the same process -> allowed; another agent's -> owned_by_agent
 *   4. anything else is the user's window (including one that only shares a pid with ours) -> not_owned unless
 *      allow_user_window
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const AGENTS_DIR = path.join(os.homedir(), ".fastwincua", "agents");
export const AGENT_COLORS = ["#E5484D", "#3E63DD", "#30A46C", "#F76B15", "#8E4EC6", "#12A594"];
const LABEL_RE = /^A([1-9][0-9]?)$/;

export function labelNumber(label) {
  const m = LABEL_RE.exec(String(label || ""));
  return m ? Number(m[1]) : null;
}

export function agentColor(label) {
  const n = labelNumber(label);
  return n ? AGENT_COLORS[(n - 1) % AGENT_COLORS.length] : null;
}

// ownedHwnds: Map<hwnd, pid>. Written temp-then-rename (~1 ms); only on win_open, late registration and close.
export function writeRecord({ dir = AGENTS_DIR, label, ownedHwnds }) {
  if (!labelNumber(label)) return false;
  const rec = { label, color: agentColor(label), windows: [...ownedHwnds].map(([hwnd, pid]) => ({ hwnd, pid })) };
  const file = path.join(dir, `${label}.json`);
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify(rec));
    fs.renameSync(tmp, file);
    return true;
  } catch {
    try { fs.unlinkSync(tmp); } catch {}
    return false;
  }
}

// Every A{n}.json except `exclude` (this agent). Never deletes. Unreadable -> { label, unreadable: true }.
export function readRecords({ dir = AGENTS_DIR, exclude = null } = {}) {
  let names;
  try { names = fs.readdirSync(dir); } catch { return []; }
  const out = [];
  for (const name of names) {
    const m = /^(A\d+)\.json$/.exec(name);
    if (!m || !labelNumber(m[1]) || m[1] === exclude) continue;
    const label = m[1];
    try {
      const rec = JSON.parse(fs.readFileSync(path.join(dir, name), "utf8"));
      if (!rec || rec.label !== label || !Array.isArray(rec.windows)) throw new Error("bad record");
      out.push({ label, windows: rec.windows.filter((w) => Number.isInteger(w?.hwnd)).map((w) => ({ hwnd: w.hwnd, pid: Number.isInteger(w.pid) ? w.pid : null })) });
    } catch {
      out.push({ label, windows: [], unreadable: true });
    }
  }
  return out;
}

// Which live other agent owns this window (matched by hwnd and, when both are known, pid)? Label or null.
// live: Set of labels whose mutex exists (worker `scope` command).
export function agentOwning(hwnd, pid, records, live) {
  for (const r of records) {
    if (!live.has(r.label)) continue; // dead record: ignored, never deleted
    if (r.unreadable) return r.label; // fail closed
    if (r.windows.some((w) => w.hwnd === hwnd && (w.pid == null || !pid || w.pid === pid))) return r.label;
  }
  return null;
}

/**
 * info: one entry of the worker's `scope` reply { hwnd, exists, pid, root, root_pid, owners }. `owners` [{ hwnd, pid }],
 * nearest first, covers dialogs whose `root` is themselves, such as every Windows Forms one: any owner can refuse (another
 * agent's), but only one in the dialog's own process can make it ours.
 * Returns { allowed, verdict: "self"|"dialog"|"agent"|"user"|"gone", pid, code?, agent?, register? }.
 */
export function scopeDecision({ info, ownedHwnds, records, live, allowUserWindow = false }) {
  const { hwnd, pid } = info;
  if (!info.exists) return { allowed: false, verdict: "gone", code: "window_gone", pid: 0 };
  if (ownedHwnds.has(hwnd) && ownedHwnds.get(hwnd) === pid) return { allowed: true, verdict: "self", pid };
  if (info.root && info.root !== hwnd && ownedHwnds.has(info.root) && ownedHwnds.get(info.root) === info.root_pid) {
    return { allowed: true, verdict: "dialog", pid, register: true };
  }
  const agent = agentOwning(hwnd, pid, records, live) || (info.root && info.root !== hwnd ? agentOwning(info.root, info.root_pid, records, live) : null);
  if (agent) return { allowed: false, verdict: "agent", code: "owned_by_agent", agent, pid };
  for (const owner of info.owners || []) {
    if (owner.pid === pid && ownedHwnds.has(owner.hwnd) && ownedHwnds.get(owner.hwnd) === pid) return { allowed: true, verdict: "dialog", pid, register: true };
    const other = agentOwning(owner.hwnd, owner.pid, records, live);
    if (other) return { allowed: false, verdict: "agent", code: "owned_by_agent", agent: other, pid };
  }
  if (allowUserWindow) return { allowed: true, verdict: "user", pid };
  return { allowed: false, verdict: "user", code: "not_owned", pid };
}

// Agent-readable refusal for a scopeDecision that was not allowed.
export function scopeRefusal(d, hwnd) {
  if (d.code === "owned_by_agent") {
    return {
      code: d.code,
      agent: d.agent,
      error: `owned_by_agent: window ${hwnd} belongs to agent ${d.agent}. Agents act only on their own windows; allow_user_window does not override this. Nothing was sent.`,
      next: "Open your own window with win_open.",
    };
  }
  if (d.code === "window_gone") {
    return { code: d.code, error: `window_gone: window ${hwnd} no longer exists. Nothing was sent.`, next: "Re-open it with win_open, or find it again with win_list." };
  }
  return {
    code: d.code,
    error: `not_owned: window ${hwnd} was not opened by this agent (it is the user's window). Nothing was sent.`,
    next: "Pass allow_user_window:true only if the user asked you to act on this window; otherwise open your own with win_open.",
  };
}

// A Map<hwnd, pid> that calls onChange() after every real change (win_open, late watchLaunch registration,
// dialog registration, close), so the registry record follows ownership without each caller remembering to.
export class OwnedWindows extends Map {
  constructor(onChange) {
    super();
    this.onChange = onChange;
  }
  set(k, v) {
    const changed = !super.has(k) || super.get(k) !== v;
    super.set(k, v);
    if (changed) this.onChange?.();
    return this;
  }
  delete(k) {
    const had = super.delete(k);
    if (had) this.onChange?.();
    return had;
  }
}
