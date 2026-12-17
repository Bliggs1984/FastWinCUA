// Minimal stdio MCP client for benches: spawn a FastWinCUA server, send JSON-RPC lines, time each call at the caller.
// Also a one-shot idle probe through a worker exe ({"cmd":"foreground"} -> idle_ms).

import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

// Start `node <serverPath>` and return { rpc, call, stop, proc }.
// call(name, args) -> { res, ms, bytes, isError, images, content } where ms is request-write -> response-line wall time.
export function startMcp(serverPath, { env = {}, cwd, stderr = "ignore" } = {}) {
  const proc = spawn(process.execPath, [serverPath], {
    stdio: ["pipe", "pipe", stderr],
    windowsHide: true,
    cwd,
    env: { ...process.env, ...env },
  });
  const pending = new Map();
  let seq = 0;
  let exited = false;
  const exitP = new Promise((r) => proc.on("exit", (code) => { exited = true; r(code); }));
  createInterface({ input: proc.stdout, crlfDelay: Infinity }).on("line", (line) => {
    const t1 = performance.now();
    let m;
    try { m = JSON.parse(line); } catch { return; }
    const p = pending.get(m.id);
    if (p) { pending.delete(m.id); p({ m, t1, bytes: Buffer.byteLength(line) }); }
  });
  exitP.then(() => { for (const [, p] of pending) p({ m: { error: { message: "server exited" } }, t1: performance.now(), bytes: 0 }); pending.clear(); });

  const rpcTimed = (method, params, timeoutMs = 120000) =>
    new Promise((resolve) => {
      const id = ++seq;
      const t0 = performance.now();
      const timer = setTimeout(() => {
        if (pending.delete(id)) resolve({ m: { error: { message: `timeout after ${timeoutMs}ms` } }, ms: timeoutMs, bytes: 0 });
      }, timeoutMs);
      pending.set(id, ({ m, t1, bytes }) => { clearTimeout(timer); resolve({ m, ms: t1 - t0, bytes }); });
      if (exited) { pending.delete(id); clearTimeout(timer); resolve({ m: { error: { message: "server exited" } }, ms: 0, bytes: 0 }); return; }
      proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });

  const rpc = async (method, params, timeoutMs) => (await rpcTimed(method, params, timeoutMs)).m;

  const call = async (name, args = {}, timeoutMs) => {
    const { m, ms, bytes } = await rpcTimed("tools/call", { name, arguments: args }, timeoutMs);
    const content = m.result?.content || [];
    const text = content.find((c) => c.type === "text")?.text ?? "{}";
    let res;
    try { res = JSON.parse(text); } catch { res = { raw: text }; }
    if (m.error) res = { ok: false, error: m.error.message || String(m.error) };
    return { res, ms, bytes, isError: Boolean(m.result?.isError || m.error), images: content.filter((c) => c.type === "image").length, content };
  };

  // Clean shutdown: close stdin, wait for exit (kill after timeoutMs).
  const stop = async (timeoutMs = 8000) => {
    if (exited) return true;
    try { proc.stdin.end(); } catch {}
    const t = new Promise((r) => setTimeout(() => r("timeout"), timeoutMs));
    const r = await Promise.race([exitP, t]);
    if (r === "timeout") { try { proc.kill(); } catch {} await Promise.race([exitP, new Promise((x) => setTimeout(x, 2000))]); return false; }
    return true;
  };

  return { proc, rpc, rpcTimed, call, stop };
}

// One-shot idle probe: spawn the worker exe, ask {"cmd":"foreground"}, return { hwnd, idle_ms } or null.
export function probeIdle(workerExe, timeoutMs = 4000) {
  return new Promise((resolve) => {
    let done = false;
    let p;
    const finish = (v) => {
      if (done) return;
      done = true;
      try { p.stdin.end(); } catch {}
      setTimeout(() => { try { p.kill(); } catch {} }, 500);
      resolve(v);
    };
    try {
      p = spawn(workerExe, [], { stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
    } catch { resolve(null); return; }
    p.on("error", () => finish(null));
    p.on("exit", () => finish(null));
    createInterface({ input: p.stdout }).on("line", (line) => {
      try {
        const m = JSON.parse(line);
        if (m.id !== 1) return;
        const r = m.result ?? m;
        finish({ hwnd: r.hwnd ?? null, idle_ms: typeof r.idle_ms === "number" ? r.idle_ms : null });
      } catch {}
    });
    p.stdin.write(JSON.stringify({ id: 1, cmd: "foreground" }) + "\n");
    setTimeout(() => finish(null), timeoutMs);
  });
}
