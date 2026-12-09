// --repeat N / --timing for the live scripts.
// Call `await repeatGate(import.meta.url)` right after a script's imports. With neither flag (or inside a repeat
// child) it returns at once and the script runs exactly as before. Otherwise this process becomes a runner: it
// runs the script N times as a child process (fresh servers per repeat, same as a normal run), passes its output
// through unchanged, and times each case at the caller: a case's ms is the time from the previous case line (or
// the child's start, for the first case) to the arrival of its own result line. So the first case also carries
// server start-up and any script set-up before it.
// --timing prints after each repeat:  {"repeat":k,"cases":[{"name":...,"ok":bool,"ms":number}]}
// and at the end:                     {"summary":{...},"cases":[{"name","n","ok","median","p95","min","max"}]}
// Exit code: 0 if every repeat exited 0, else the first non-zero exit code.

import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const CHILD_ENV = "FWC_REPEAT_CHILD";

// Default case-line parser: `PASS  name  {json}` / `FAIL  name  {json}` (the check() format of the live scripts).
export function passFailLine(line) {
  const m = line.match(/^(PASS|FAIL) {2}(.*?)(?: {2}(\{.*\}|\[.*\]))?$/);
  return m ? { name: m[2], ok: m[1] === "PASS" } : null;
}

function stats(vals) {
  const v = [...vals].sort((a, b) => a - b);
  if (!v.length) return { median: null, p95: null, min: null, max: null };
  const mid = v.length >> 1;
  const median = v.length % 2 ? v[mid] : (v[mid - 1] + v[mid]) / 2;
  const p95 = v[Math.max(0, Math.min(v.length - 1, Math.ceil(0.95 * v.length) - 1))];
  return { median: Math.round(median), p95, min: v[0], max: v[v.length - 1] };
}

function parseFlags(argv) {
  let repeat = null;
  let timing = false;
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--timing") timing = true;
    else if (a === "--repeat") repeat = argv[++i];
    else if (a.startsWith("--repeat=")) repeat = a.slice(9);
    else rest.push(a);
  }
  return { repeat, timing, rest };
}

export async function repeatGate(scriptUrl, { caseLine = passFailLine } = {}) {
  if (process.env[CHILD_ENV] === "1") return;
  const { repeat, timing, rest } = parseFlags(process.argv.slice(2));
  if (repeat === null && !timing) return;
  const n = repeat === null ? 1 : Number(repeat);
  if (!Number.isInteger(n) || n < 1) {
    console.error(`--repeat needs a positive integer (got '${repeat}')`);
    process.exit(2);
  }
  const script = fileURLToPath(scriptUrl);
  const all = new Map(); // name -> { ms: [], ok: 0, n: 0 }
  const exitCodes = [];

  for (let k = 1; k <= n; k++) {
    if (n > 1) console.log(`# repeat ${k}/${n}`);
    const cases = [];
    const seen = new Map();
    const t0 = performance.now();
    let last = t0;
    const child = spawn(process.execPath, [...process.execArgv, script, ...rest], {
      stdio: ["inherit", "pipe", "inherit"],
      env: { ...process.env, [CHILD_ENV]: "1" },
    });
    const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
    rl.on("line", (line) => {
      const now = performance.now();
      process.stdout.write(line + "\n");
      const c = caseLine(line);
      if (!c) return;
      const count = (seen.get(c.name) || 0) + 1;
      seen.set(c.name, count);
      const name = count > 1 ? `${c.name} #${count}` : c.name;
      cases.push({ name, ok: Boolean(c.ok), ms: Math.round(now - last) });
      last = now;
    });
    const [code] = await Promise.all([
      new Promise((r) => child.on("exit", (c, sig) => r(c ?? (sig ? 1 : 0)))),
      new Promise((r) => rl.on("close", r)),
    ]);
    exitCodes.push(code);
    for (const c of cases) {
      const e = all.get(c.name) || { ms: [], ok: 0, n: 0 };
      e.ms.push(c.ms);
      e.n++;
      if (c.ok) e.ok++;
      all.set(c.name, e);
    }
    if (timing) console.log(JSON.stringify({ repeat: k, exit_code: code, total_ms: Math.round(performance.now() - t0), cases }));
  }

  if (timing) {
    const cases = [...all.entries()].map(([name, e]) => ({ name, n: e.n, ok: e.ok, ...stats(e.ms) }));
    console.log(JSON.stringify({ summary: { repeats: n, exit_codes: exitCodes }, cases }));
  }
  process.exit(exitCodes.find((c) => c !== 0) ?? 0);
}
