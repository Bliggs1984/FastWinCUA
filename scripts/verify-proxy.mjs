#!/usr/bin/env node
/**
 * Unified verification suite for FastWinCUA (Track A proxy + Track B FastWinCUA).
 * Exits non-zero on ANY failed assertion.
 */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import { compactSchemaNode, measureTool, TOTAL_BUDGET_BYTES } from "../lib/schema-curate.mjs";
import { checkPrivacyBlocklist } from "../lib/reflex-jev.mjs";
import { localRankItems, localTriagePage } from "../lib/triage-local.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const proxyPath = path.resolve(__dirname, "..", "cua-driver-mcp-proxy.mjs");
const fastWinPath = path.resolve(__dirname, "..", "native", "fastwincua-mcp.mjs");

function probeMcpServer(scriptPath, envOverrides = {}) {
  return new Promise((resolve, reject) => {
    const t0 = performance.now();
    const child = spawn(process.execPath, [scriptPath], {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      env: { ...process.env, ...envOverrides },
    });

    const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
    let initRes = null;
    let initMs = null;
    let stderr = "";
    child.stderr.on("data", (d) => (stderr += d.toString()));

    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`MCP probe timed out for ${scriptPath}. stderr=${stderr}`));
    }, 10000);

    rl.on("line", (line) => {
      if (!line.trim()) return;
      let msg;
      try { msg = JSON.parse(line); } catch { return; }
      if (msg.id === 1) {
        initRes = msg.result;
        initMs = performance.now() - t0;
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", params: {} }) + "\n");
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }) + "\n");
      } else if (msg.id === 2) {
        clearTimeout(timer);
        const listMs = performance.now() - t0;
        child.stdin.end();
        resolve({
          initRes,
          tools: msg.result?.tools ?? [],
          rawListBytes: Buffer.byteLength(line, "utf8"),
          initMs: Math.round(initMs),
          listMs: Math.round(listMs),
        });
      }
    });

    child.on("error", (err) => { clearTimeout(timer); reject(err); });
    child.stdin.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "verify", version: "3.0" } },
      }) + "\n"
    );
  });
}

// 1. Unit test: compactSchemaNode preserves literal `description` prop & `default`/`examples`.
{
  const tricky = {
    type: "object",
    description: "Top doc",
    properties: {
      description: {
        type: "string",
        description: "Trimmed annotation",
        default: { description: "KEEP" },
        examples: [{ description: "KEEP_EX" }],
      },
    },
    required: ["description"],
  };
  const out = compactSchemaNode(tricky, 0);
  assert.ok(out.properties.description);
  assert.deepEqual(out.properties.description.default, { description: "KEEP" });
  assert.deepEqual(out.properties.description.examples, [{ description: "KEEP_EX" }]);
}

// 2. Unit test: full-payload privacy blocklist catches EVERY Round 2 council case (including past char 600!).
{
  const blockedCases = [
    { url: "https://go.xero.com/Dashboard" },
    { url: "https://mail.google.com/mail/u/0/" },
    { url: "https://outlook.live.com/mail/" },
    { url: "https://www.bankwest.com.au/" },
    { url: "https://www.stgeorge.com.au/" },
    { url: "https://www.interactivebrokers.com.au/" },
    { title: "NetBank - Home" },
    { title: "Gmail - Inbox" },
    { url: "http://172.16.0.5:8080/" },
    { url: "http://100.64.1.2/" },
    { url: "http://[::1]:3000/" },
    { url: "http://nas.local/" },
    { url: "file:///C:/Users/someone/secrets.txt" },
    { url: "https://example.com/a?access_token=abc123" },
    { url: "https://public.example.com/", payloadText: "x".repeat(900) + " my tax return details" },
  ];
  for (const c of blockedCases) {
    assert.equal(checkPrivacyBlocklist(c).allowed, false, `Expected blocked: ${JSON.stringify(c)}`);
  }
  assert.equal(
    checkPrivacyBlocklist({
      url: "https://www.linkedin.com/jobs/search/?keywords=AI%20fluency&location=Sydney",
      title: "AI fluency Jobs in Sydney | LinkedIn",
      payloadText: "Senior AI Product Lead - Sydney NSW - A$180,000 - requires AI fluency",
    }).allowed,
    true
  );
  // The user's own private words (FASTWINCUA_PRIVACY_BLOCK / config privacy_block) block origin and payload.
  const { spawnSync } = await import("node:child_process");
  const jevUrl = pathToFileURL(path.resolve(__dirname, "..", "lib", "reflex-jev.mjs")).href;
  const probe = `const { checkPrivacyBlocklist: c } = await import(${JSON.stringify(jevUrl)});
    const u = "https://example.com/";
    console.log(JSON.stringify([c({ url: u, title: "MyProj board" }).allowed, c({ url: u, payloadText: "notes on myproj" }).allowed, c({ url: u, payloadText: "plain" }).allowed]));`;
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", probe], {
    encoding: "utf8", windowsHide: true,
    env: { ...process.env, FASTWINCUA_PRIVACY_BLOCK: "myproj; other.word", USERPROFILE: path.join(os.tmpdir(), "fwc-no-config") },
  });
  assert.equal(r.stdout.trim(), "[false,false,true]", `privacy_block env words not enforced: ${r.stdout}${r.stderr}`);
}

// 3. Unit test: <1ms local triage & ranking.
{
  assert.equal(localTriagePage({ url: "https://x.com", text: "Please verify you are human - Cloudflare Turnstile" }).decision, "stop_for_human");
  assert.equal(localTriagePage({ url: "https://www.linkedin.com/login", text: "Sign in to continue" }).decision, "stop_for_human");
  assert.equal(localTriagePage({ url: "https://www.linkedin.com/jobs", title: "New tab", text: "Top sites" }).page_state, "loading_skeleton");
  const ready = localTriagePage({ url: "https://www.linkedin.com/jobs", title: "Jobs", text: "AI Product Lead Sydney A$180k ".repeat(30) });
  assert.equal(ready.page_state, "content_ready");
  assert.equal(ready.cost_usd, 0);

  const ranked = localRankItems({
    goal: "Sydney job paying A$150k requiring AI fluency",
    items: [
      "Junior barista Melbourne $60k",
      "Head of AI Product Sydney NSW A$180,000 - strong AI fluency required",
    ],
  });
  assert.equal(ranked.matches[0]?.index, 1);
}

// 3b. Unit test: FastWinCUA pure helpers, imported without starting the server (import.meta.main guard).
{
  const handlesBefore = process.getActiveResourcesInfo().length;
  const fwc = await import(pathToFileURL(fastWinPath).href);
  // Importing must not start the stdio loop, the worker or the browser.
  assert.ok(process.getActiveResourcesInfo().length <= handlesBefore, "importing fastwincua-mcp.mjs started something");
  const { resolveBatchValue, lookupPath, extractImages } = fwc;

  assert.equal(lookupPath({ a: { b: { c: 7 } } }, "a.b.c"), 7);
  assert.equal(lookupPath({ a: null }, "a.b"), undefined);
  assert.equal(lookupPath({ a: 1 }, "a.b"), undefined);

  const results = [
    { tool: "win_open", result: { ok: true, hwnd: 1234, snapshot_id: "s3", nested: { pid: 99 } } },
    { tool: "web_open", result: { ok: true, tab_id: "T1" } },
  ];
  // Exact "$N.field" pipes the raw value (keeps the number type).
  assert.equal(resolveBatchValue("$0.hwnd", results), 1234);
  assert.equal(resolveBatchValue("$0.nested.pid", results), 99);
  // Substring interpolation inside non-free-text fields.
  assert.equal(resolveBatchValue("$0.snapshot_id:12", results, "token"), "s3:12");
  // Free-text fields are never rewritten ("$0.00" stays a price, JS stays JS).
  assert.equal(resolveBatchValue("costs $0.00 total", results, "text"), "costs $0.00 total");
  assert.equal(resolveBatchValue("x = $0.hwnd + 1", results, "expression"), "x = $0.hwnd + 1");
  // ...but an exact reference still pipes even in a free-text field.
  assert.equal(resolveBatchValue("$1.tab_id", results, "text"), "T1");
  // Unknown index or field leaves the reference untouched.
  assert.equal(resolveBatchValue("$5.hwnd", results), "$5.hwnd");
  assert.equal(resolveBatchValue("$0.missing", results), "$0.missing");
  // Recurses through arrays and objects, using each key for the free-text rule.
  assert.deepEqual(
    resolveBatchValue({ hwnd: "$0.hwnd", steps: [{ token: "$0.snapshot_id:4", text: "$0.snapshot_id:4" }] }, results),
    { hwnd: 1234, steps: [{ token: "s3:4", text: "$0.snapshot_id:4" }] }
  );

  // Images are lifted out of results into MCP image blocks, including inside run_batch.
  const shot = extractImages("win_screenshot", { ok: true, base64: "AAAA", width: 10 });
  assert.deepEqual(shot.cleaned, { ok: true, width: 10 });
  assert.deepEqual(shot.images, [{ type: "image", data: "AAAA", mimeType: "image/png" }]);
  const page = extractImages("web_read", { ok: true, screenshot_base64: "BBBB", screenshot_mime: "image/jpeg", text: "hi" });
  assert.deepEqual(page.cleaned, { ok: true, text: "hi" });
  assert.equal(page.images[0].mimeType, "image/jpeg");
  const failed = extractImages("win_screenshot", { ok: false, base64: "AAAA" });
  assert.equal(failed.images.length, 0, "failed results keep their payload untouched");
  // win_act's after picture: a JPEG block, lifted out of stopped calls (ok:false) and run_batch results too.
  for (const ok of [true, false]) {
    const after = extractImages("win_act", { ok, image: { width: 8, scale: 0.5, base64: "DDDD" }, results: [] });
    assert.deepEqual(after.cleaned, { ok, image: { width: 8, scale: 0.5 }, results: [] });
    assert.deepEqual(after.images, [{ type: "image", data: "DDDD", mimeType: "image/jpeg" }]);
  }
  const stopped = extractImages("run_batch", { ok: false, results: [{ tool: "win_act", result: { ok: false, image: { base64: "EEEE" } } }] });
  assert.equal(stopped.images.length, 1);
  assert.ok(!JSON.stringify(stopped.cleaned).includes("EEEE"), "base64 must not reach the JSON text");

  // When win_act sends that picture.
  {
    const { wantsAfterImage } = fwc;
    const seen = (effect, effect_evidence) => ({ ok: true, effect, effect_evidence });
    const uia = [{ action: "invoke", token: "s1:4" }];
    const draw = [{ action: "drag_bg", x: 1, y: 1, to_x: 9, to_y: 9, coord_space: "screenshot" }];
    const want = (o) => wantsAfterImage(o);
    assert.equal(want({ steps: uia, results: [seen("changed", "uia")] }), false, "a change the UI tree shows needs no picture");
    assert.equal(want({ steps: uia, results: [seen("changed", "pixels")] }), true, "a change seen only in pixels does");
    assert.equal(want({ steps: uia, results: [seen("no_change", "uia+pixels")] }), true, "a suspected no-op does");
    assert.equal(want({ steps: draw, results: [seen("changed", "uia")] }), true, "Paint reports strokes as uia changes");
    assert.equal(want({ steps: [{ action: "click_bg", x: 5, y: 5 }], results: [{ ok: true }] }), true, "a coordinate click is visual even unverified");
    assert.equal(want({ steps: [{ action: "click_bg", token: "s1:4" }], results: [seen("changed", "uia")] }), false);
    assert.equal(want({ steps: [{ action: "click_bg", token: "s1:4", x: 5, y: 5 }], results: [{ ok: true }] }), true, "x and y win over the token");
    assert.equal(want({ observe_image: false, steps: draw, results: [seen("changed", "pixels")] }), false);
    assert.equal(want({ observe_image: true, steps: uia, results: [seen("changed", "uia")] }), true);
    assert.equal(want({ steps: draw, results: [{ ok: false, code: "user_active", error: "x" }] }), false, "a gate refusal changed nothing");
    assert.equal(want({ steps: draw, results: [{ ok: false, code: "user_interrupted", partial_input: true }] }), true);
    assert.equal(want({ steps: draw, results: [{ ok: false, error: "Window moved/resized since the last win_screenshot" }] }), true, "a stale picture is answered with a fresh one");
    assert.equal(want({ steps: [...draw, { action: "close" }], results: [seen("changed", "uia"), { ok: true }] }), false);
    assert.equal(want({ observe_image: true, steps: [{ action: "close" }], results: [{ ok: true }] }), true, "asked for: a save prompt may keep the window open");
    assert.equal(want({ steps: uia, results: [seen("changed", "uia")], carried: true }), true, "run_batch: the last call shows an earlier call's strokes");
    assert.equal(want({ observe_image: true, steps: draw, results: [] }), false, "nothing ran, nothing to show");
  }
  const batch = extractImages("run_batch", {
    ok: true,
    results: [
      { tool: "win_screenshot", result: { ok: true, base64: "CCCC" } },
      { tool: "win_list", result: { ok: true, windows: [] } },
    ],
  });
  assert.equal(batch.images.length, 1);
  assert.deepEqual(batch.cleaned.results[0].result, { ok: true });
  assert.deepEqual(batch.cleaned.results[1].result, { ok: true, windows: [] });

  // Phase timing: the worker's hidden `_t` moves to a non-enumerable `__t` (never in agent JSON).
  const { takeTiming, collectTiming } = fwc;
  const tr = takeTiming({ ok: true, hwnd: 5, _t: { worker: 1.5, act: 1.2 } }, 4.256);
  assert.equal(JSON.stringify(tr), JSON.stringify({ ok: true, hwnd: 5 }), "timing must not reach agent JSON");
  assert.deepEqual(tr.__t, { worker: 1.5, act: 1.2, rt: 4.26, queue: 2.76 });
  assert.deepEqual(takeTiming({ ok: true }, 2).__t, { rt: 2 }, "no worker stamp -> no queue figure");
  assert.equal(takeTiming(null, 1), null);
  const act = Object.defineProperty({ ok: true }, "__timing", { value: [{ a: "invoke", rt: 3 }], enumerable: false });
  assert.deepEqual(collectTiming("win_act", act), [{ a: "invoke", rt: 3 }]);
  assert.deepEqual(collectTiming("run_batch", { ok: true, results: [{ tool: "win_open", result: { ok: true } }, { tool: "win_act", result: act }] }),
    [{ call: 1, tool: "win_act", steps: [{ a: "invoke", rt: 3 }] }]);
  assert.equal(collectTiming("run_batch", { ok: true, results: [] }), undefined);

  // Swarm plan step 2: every worker call binds the checked hwnd + expect_pid AFTER the step, so a hostile step
  // field cannot retarget it; only the two waits skip the scope check.
  const { winStepCall, isMutatingStep } = fwc;
  const hostile = { hwnd: 999, expect_pid: 1, x: 5, y: 6 };
  assert.deepEqual(winStepCall({ action: "click_bg", ...hostile }, 100, 77, true),
    ["act", { action: "click_bg", hwnd: 100, expect_pid: 77, x: 5, y: 6, verify: true }]);
  assert.deepEqual(winStepCall({ action: "set_frame", ...hostile, width: 800 }, 100, 77, true),
    ["set_frame", { action: "set_frame", hwnd: 100, expect_pid: 77, x: 5, y: 6, width: 800 }]);
  assert.deepEqual(winStepCall({ action: "close", ...hostile }, 100, 77, true), ["close_window", { hwnd: 100, expect_pid: 77 }]);
  assert.equal(JSON.parse(JSON.stringify(winStepCall({ action: "wait_for", expect_pid: 1 }, 100, undefined, true)[1])).expect_pid, undefined,
    "a step's own expect_pid never survives");
  assert.equal(winStepCall({ action: "invoke", verify: false }, 100, 77, true)[1].verify, false);
  assert.deepEqual(["invoke", "close", "set_frame", "wait_for", "WAIT_STABLE"].map((a) => isMutatingStep({ action: a })), [true, true, true, false, false]);
}

// 3b2. Worker effect rules on synthetic frames (plan step 5a): large change at once, small change must settle,
// spinner and masked caret never count, resize always counts.
{
  const exe = path.resolve(__dirname, "..", "native", "fastwincua-win.exe");
  const { spawnSync } = await import("node:child_process");
  const r = spawnSync(exe, ["--selftest"], { encoding: "utf8", windowsHide: true, timeout: 10000 });
  const out = JSON.parse(String(r.stdout || "{}").trim() || "{}");
  assert.equal(out.ok, true, `worker --selftest failed: ${r.stdout}`);
  assert.ok(out.cases.length >= 7, "worker --selftest ran too few cases");
}

// 3b3. Shared worker client lifecycle (plan step 4): lazy start + stamp, soft vs hard timeout, no launch replay,
// respawn on rebuild, bounded shutdown. Runs a private copy of the exe; no windows, nothing launched.
{
  const { spawnSync } = await import("node:child_process");
  const r = spawnSync(process.execPath, [path.resolve(__dirname, "..", "tests", "worker", "win-worker.test.mjs")], { encoding: "utf8", windowsHide: true, timeout: 60000 });
  assert.equal(r.status, 0, `win-worker.test.mjs failed: ${r.stdout}${r.stderr}`);
}

// 3b4. win_open launch ownership against a fake worker + fake clock (refactor plan 2026-12-10 step 1).
{
  const { spawnSync } = await import("node:child_process");
  const r = spawnSync(process.execPath, [path.resolve(__dirname, "..", "tests", "worker", "win-open.test.mjs")], { encoding: "utf8", windowsHide: true, timeout: 30000 });
  assert.equal(r.status, 0, `win-open.test.mjs failed: ${r.stdout}${r.stderr}`);
}

// 3b5. The upload guard (what a web page could talk an agent into uploading), and win_act's early-ending pause with
// the perf log's failure reasons.
{
  const { spawnSync } = await import("node:child_process");
  for (const name of ["upload-guard.test.mjs", "pause-and-log.test.mjs"]) {
    const r = spawnSync(process.execPath, [path.resolve(__dirname, "..", "tests", name)], { encoding: "utf8", windowsHide: true, timeout: 30000 });
    assert.equal(r.status, 0, `${name} failed: ${r.stdout}${r.stderr}`);
  }
}

// 3c. Worker contract (no windows touched): every reply carries the worker's own `_t.worker` stamp.
{
  const exe = path.resolve(__dirname, "..", "native", "fastwincua-win.exe");
  const child = spawn(exe, ["--warm-aumid"], { stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
  const lines = createInterface({ input: child.stdout });
  const replies = new Map();
  // Read-only commands only: nothing is launched or activated.
  const cmds = [
    ["ping", {}],
    ["foreground", {}],
    ["resolve_aumid", { app: "calc", wait_ms: 8000 }],
    ["resolve_aumid", { app: "notepad" }],
    ["resolve_aumid", { app: "mspaint" }],
    ["resolve_aumid", { app: "Paint" }],
    ["resolve_aumid", { app: "C:/Windows/System32/notepad.exe" }],
    ["process_snapshot", {}],
    ["process_info", { pid: child.pid }],
  ];
  const done = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("worker contract: no reply in 12s")), 12000);
    lines.on("line", (l) => {
      const m = JSON.parse(l);
      replies.set(m.id, m.result);
      if (replies.size === cmds.length) { clearTimeout(timer); resolve(); }
    });
  });
  cmds.forEach(([cmd, params], i) => child.stdin.write(JSON.stringify({ id: i + 1, cmd, params }) + "\n"));
  await done;
  child.stdin.end();
  for (const [id, r] of replies) {
    assert.equal(r.ok, true, `worker reply ${id} not ok`);
    assert.equal(typeof r._t?.worker, "number", `worker reply ${id} lacks _t.worker (rebuild native/build.ps1?)`);
  }
  // foreground carries a (UWP-resolved) pid for the launch-ownership timeout rule.
  const fg = replies.get(2);
  assert.ok(Number.isInteger(fg.pid), "foreground reply lacks pid (rebuild native/build.ps1?)");
  if (fg.hwnd !== 0) assert.ok(fg.pid > 0, "foreground pid should be > 0 when a window is foreground");
  // AUMID cache (shell:AppsFolder + App Execution Aliases): the three Win11 inbox packaged apps resolve.
  assert.equal(replies.get(3).ready, true, "AUMID cache not built within 8 s");
  // Windows Server (CI runners) ships none of these apps, so there a missing app may resolve to null.
  const inbox = (id, re, msg) => {
    const a = replies.get(id).aumid;
    if (a === null && process.env.CI) return;
    assert.match(String(a), re, msg);
  };
  inbox(3, /^Microsoft\.WindowsCalculator_\w+!App$/, "calc -> Calculator AUMID");
  inbox(4, /^Microsoft\.WindowsNotepad_\w+!App$/, "notepad -> Notepad AUMID");
  inbox(5, /^Microsoft\.Paint_\w+!App$/, "mspaint -> Paint AUMID");
  inbox(6, /^Microsoft\.Paint_\w+!App$/, "Paint (display name) -> Paint AUMID");
  assert.equal(replies.get(7).aumid, null, "an explicit exe path never resolves to an AUMID");
  assert.equal(replies.get(7).why, "path");
  // Build stamp (plan step 3): the exe's baked source hash must match native/fastwincua-win.cs (stale exe = fail).
  const ping = replies.get(1);
  const { workerSourceHash } = await import(pathToFileURL(path.resolve(__dirname, "..", "native", "build-stamp.mjs")).href);
  const want = workerSourceHash(path.resolve(__dirname, "..", "native", "fastwincua-win.cs"));
  assert.equal(ping.source_hash, want, `stale worker exe: built from ${ping.source_hash}, source is ${want} (run native/build.ps1)`);
  assert.ok(Array.isArray(ping.capabilities) && ping.capabilities.includes("ping") && ping.capabilities.includes("act"), "ping lacks capabilities");
  globalThis.__workerCaps = ping.capabilities;
  // Swarm plan step 1: a worker started without --agent (proxy, benches, helpers) claims no label.
  assert.equal(ping.agent, null, "a worker without --agent must not claim an agent label");
  // Process snapshot + creation time share one FILETIME clock (ms since 1601).
  const snap = replies.get(8);
  assert.ok(Array.isArray(snap.pids) && snap.pids.includes(child.pid), "process_snapshot must include the worker itself");
  const info = replies.get(9);
  assert.equal(info.exists, true);
  assert.ok(info.created_ft_ms <= snap.now_ft_ms, "worker created before its own snapshot");
}

// 3c2. Agent identity (swarm plan step 1): --agent workers claim distinct labels by named mutex, the wanted label
// (FASTWINCUA_AGENT) when free, and a label stops being live when its worker exits. No windows touched.
{
  const exe = path.resolve(__dirname, "..", "native", "fastwincua-win.exe");
  const startWorker = (args, env = {}) => {
    const child = spawn(exe, args, { stdio: ["pipe", "pipe", "ignore"], windowsHide: true, env: { ...process.env, ...env } });
    const pend = new Map();
    let seq = 0;
    createInterface({ input: child.stdout }).on("line", (l) => { const m = JSON.parse(l); pend.get(m.id)?.(m.result); });
    const call = (cmd, params = {}) => new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`agent worker ${cmd}: no reply`)), 5000);
      pend.set(++seq, (r) => { clearTimeout(t); resolve(r); });
      child.stdin.write(JSON.stringify({ id: seq, cmd, params }) + "\n");
    });
    return { child, call };
  };
  // Swarm plan step 4: the label picks this agent's slot of a per-call `monitor` (lib/agent-display.mjs monitorSlice).
  // No monitor/frame is configured anywhere: the old agent_display / park_frame env vars reach nothing.
  const ad = await import(pathToFileURL(path.resolve(__dirname, "..", "lib", "agent-display.mjs")).href);
  const oldEnv = { FASTWINCUA_AGENT_DISPLAY: "DISPLAY2", FASTWINCUA_PARK_FRAME: "-1280,0,1050,1500" };
  const a = startWorker(["--agent"], { FASTWINCUA_AGENT: "A97", ...oldEnv });
  const c = startWorker([], oldEnv);
  const pa = await a.call("ping"); // a holds A97 before b starts (starting both at once races for the label)
  const b = startWorker(["--agent"], { FASTWINCUA_AGENT: "A97" });
  const pb = await b.call("ping");
  const pc = await c.call("ping");
  const lc = await c.call("list_windows", { app: "\u0000none", include_monitors: true });
  c.child.stdin.end();
  const la = pa.agent;
  const lb = pb.agent;
  assert.equal(la, "A97", "the wanted label is claimed when free");
  assert.ok(/^A\d+$/.test(lb) && lb !== la, `a taken wanted label falls back to a free one (got ${lb})`);
  assert.deepEqual([pa.park, pc.agent], [undefined, null], "the worker reports no park frame (none is configured)");
  assert.ok(lc.ok && Array.isArray(lc.monitors) && lc.monitors.length > 0 && lc.agent_display === undefined && lc.monitors.every((m) => m.agent === undefined),
    "list_windows monitors carry no configured agent monitor");
  {
    const savedOld = Object.fromEntries(Object.keys(oldEnv).map((k) => [k, process.env[k]]));
    try {
      Object.assign(process.env, oldEnv);
      const cfg = ad.loadAgentDisplay({ reload: true });
      assert.deepEqual([cfg.device, cfg.frame, Object.keys(ad.agentDisplayEnv())], [undefined, undefined, ["FASTWINCUA_CURSOR_OVERLAY"]], "agent_display / park_frame are ignored");
    } finally {
      for (const [k, v] of Object.entries(savedOld)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
      ad.loadAgentDisplay({ reload: true });
    }
  }
  // Slot math on a requested monitor's work area: labelled agents by (n-1) % slots, no label -> the last band.
  const work = { x: -1280, y: 0, width: 1050, height: 1500 };
  const mons = [
    { device: "DISPLAY1", primary: true, work_area: { x: 0, y: 0, width: 1920, height: 1040 } },
    { device: "DISPLAY2", primary: false, work_area: work },
  ];
  const top = { x: -1280, y: 0, width: 1050, height: 750 }, bottom = { x: -1280, y: 750, width: 1050, height: 750 };
  const sl = (label, park_slots = 2, name = "DISPLAY2") => ad.monitorSlice(mons, name, { label, park_slots });
  assert.deepEqual([sl("A97").frame, sl("A2").frame, sl(null).frame], [top, bottom, bottom], "A97 -> top, A2 -> bottom, no label -> last band");
  assert.deepEqual([sl("A1", 2, "\\\\.\\display2").device, sl("A1", 1, "primary").frame], ["DISPLAY2", mons[0].work_area], "device names normalise; 'primary' works");
  const unknown = sl("A1", 2, "DISPLAY9");
  assert.equal(unknown.ok, false);
  assert.equal(unknown.code, "unknown_monitor");
  assert.match(unknown.error, /'DISPLAY9' is not connected\. Monitors: DISPLAY1 \(primary\), DISPLAY2/);
  assert.deepEqual([1, 2, 3, 4].map((n) => ad.parkSlotOf(`A${n}`, 3)), [0, 1, 2, 0], "A{n} -> (n-1) % slots");
  assert.deepEqual(ad.sliceFrame({ x: 0, y: 0, width: 500, height: 1001 }, 1, 2), { x: 0, y: 500, width: 500, height: 501 }, "last band takes the remainder");
  assert.equal(ad.effectiveSlots(work, 8), 7, "bands are at least 200 px tall");
  const p3 = sl("A3");
  assert.deepEqual([p3.slot, p3.frame.y, p3.shared, sl("A2").shared, ad.parkSlotSharedWarning(sl("A2"))], [0, 0, true, false, null], "A3 of 2 shares slot 1");
  assert.match(ad.parkSlotSharedWarning(p3), /^park_slot_shared: agent A3 shares park slot 1 of 2/);
  assert.deepEqual([sl("A3", 1).frame, sl("A3", 1).shared], [work, false], "park_slots 1 = the whole work area");
  assert.deepEqual([ad.pickTestMonitor(mons), ad.pickTestMonitor([mons[0]])], ["DISPLAY2", "primary"]);
  // Swarm plan step 5: cursor_overlay config (env wins over the file; default on) reaches the worker env.
  assert.deepEqual([ad.parseCursorOverlay(undefined, undefined), ad.parseCursorOverlay(undefined, false), ad.parseCursorOverlay("0", true),
    ad.parseCursorOverlay("off", undefined), ad.parseCursorOverlay("1", false), ad.parseCursorOverlay("", false)], [true, false, false, false, true, false]);
  {
    const savedOv = process.env.FASTWINCUA_CURSOR_OVERLAY;
    try {
      process.env.FASTWINCUA_CURSOR_OVERLAY = "false";
      ad.loadAgentDisplay({ reload: true });
      assert.equal(ad.agentDisplayEnv().FASTWINCUA_CURSOR_OVERLAY, "0", "cursor_overlay off is passed to the worker");
    } finally {
      if (savedOv === undefined) delete process.env.FASTWINCUA_CURSOR_OVERLAY; else process.env.FASTWINCUA_CURSOR_OVERLAY = savedOv;
      ad.loadAgentDisplay({ reload: true });
    }
  }
  // Web overlay point math: window position + viewport offset + viewport point -> screen px.
  {
    const cc = await import(pathToFileURL(path.resolve(__dirname, "..", "native", "cdp-client.mjs")).href);
    const g = cc.overlayGeom({ sx: -1280, sy: 750, ow: 1050, oh: 750, iw: 1050, ih: 662 });
    assert.deepEqual(g, { left: -1280, top: 750, offX: 0, offY: 88, zoom: 1 });
    assert.deepEqual(cc.webScreenPoint(g, 100.4, 20.6), { x: -1180, y: 859 }, "viewport point -> screen");
    const framed = cc.overlayGeom({ sx: 10, sy: 20, ow: 816, oh: 600, iw: 800, ih: 500 });
    assert.deepEqual(cc.webScreenPoint(framed, 0, 0), { x: 18, y: 112 }, "side frame splits evenly; bottom frame matches it");
    assert.equal(cc.overlayGeom({ sx: 0 }), null, "incomplete geometry -> no point");
    assert.equal(cc.webScreenPoint(g, NaN, 1), null);
  }
  assert.deepEqual((await b.call("scope", { labels: ["A97", lb, "A98", "bogus"] })).live, ["A97", lb], "liveness = mutex exists");
  a.child.stdin.end();
  await new Promise((r) => a.child.once("exit", r));
  assert.deepEqual((await b.call("scope", { labels: ["A97"] })).live, [], "an exited agent's label is not live");
  b.child.stdin.end();
}

// 3c3. Agent registry (lib/agent-registry.mjs): temp-then-rename writes, readers ignore dead records and never
// delete them, an unreadable record of a live label fails closed. Private temp dir.
{
  const reg = await import(pathToFileURL(path.resolve(__dirname, "..", "lib", "agent-registry.mjs")).href);
  const os = await import("node:os");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fwc-agents-"));
  try {
    const owned = new Map([[111, 7], [222, 8]]);
    assert.equal(reg.writeRecord({ dir, label: "A1", ownedHwnds: owned }), true);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, "A1.json"), "utf8")),
      { label: "A1", color: reg.agentColor("A1"), windows: [{ hwnd: 111, pid: 7 }, { hwnd: 222, pid: 8 }] });
    assert.deepEqual(fs.readdirSync(dir), ["A1.json"], "no temp file left behind");
    assert.equal(reg.agentColor("A7"), reg.agentColor("A1"), "6-colour cycle by label number");
    assert.equal(reg.writeRecord({ dir, label: "bogus", ownedHwnds: owned }), false);
    reg.writeRecord({ dir, label: "A2", ownedHwnds: new Map([[333, 9]]) });
    fs.writeFileSync(path.join(dir, "A3.json"), "{not json");
    const recs = reg.readRecords({ dir, exclude: "A2" });
    assert.deepEqual(recs.map((r) => [r.label, Boolean(r.unreadable)]).sort(), [["A1", false], ["A3", true]], "self excluded, unreadable flagged");
    // A1 live: owns 111 (pid must match when known). A1 dead: ignored, file kept. A3 live + unreadable: fails closed.
    assert.equal(reg.agentOwning(111, 7, recs, new Set(["A1"])), "A1");
    assert.equal(reg.agentOwning(111, 99, recs, new Set(["A1"])), null, "recycled hwnd (other pid) is not that agent's");
    assert.equal(reg.agentOwning(111, 7, recs, new Set()), null, "dead record ignored");
    assert.ok(fs.existsSync(path.join(dir, "A1.json")), "readers never delete a record");
    assert.equal(reg.agentOwning(555, 5, recs, new Set(["A3"])), "A3", "unreadable live record fails closed");
    // Scope precedence (swarm plan step 2). Ours: 10 (pid 7). Agent A1 (live): 111/222. Unreadable A3 (dead here).
    const mine = new Map([[10, 7]]);
    const live = new Set(["A1"]);
    const decide = (info, allowUserWindow = false, o = {}) => {
      const d = reg.scopeDecision({ info: { exists: true, root: info.hwnd, root_pid: info.pid, ...info }, ownedHwnds: o.owned || mine, records: recs, live: o.live || live, allowUserWindow });
      return [d.allowed, d.code || d.verdict, d.agent || null];
    };
    assert.deepEqual(decide({ hwnd: 10, pid: 7 }), [true, "self", null], "self");
    assert.deepEqual(decide({ hwnd: 12, pid: 7, root: 10, root_pid: 7 }), [true, "dialog", null], "dialog of self");
    assert.equal(reg.scopeDecision({ info: { exists: true, hwnd: 12, pid: 7, root: 10, root_pid: 7 }, ownedHwnds: mine, records: recs, live }).register, true, "dialog gets registered");
    assert.deepEqual(decide({ hwnd: 13, pid: 7 }), [false, "not_owned", null], "same pid, not ours (Win11 Notepad) = user window");
    assert.deepEqual(decide({ hwnd: 111, pid: 7 }), [false, "owned_by_agent", "A1"], "other live agent");
    assert.deepEqual(decide({ hwnd: 111, pid: 7 }, true), [false, "owned_by_agent", "A1"], "allow_user_window does not override another agent");
    assert.deepEqual(decide({ hwnd: 112, pid: 7, root: 111, root_pid: 7 }), [false, "owned_by_agent", "A1"], "dialog of another agent's window");
    // Windows Forms dialogs are their own root: the owner links decide, past an unregistered hidden owner (90) too.
    assert.deepEqual(decide({ hwnd: 12, pid: 7, owners: [{ hwnd: 90, pid: 7 }, { hwnd: 10, pid: 7 }] }), [true, "dialog", null], "owner-linked dialog of self");
    assert.deepEqual(decide({ hwnd: 112, pid: 7, owners: [{ hwnd: 90, pid: 7 }, { hwnd: 111, pid: 7 }] }, true), [false, "owned_by_agent", "A1"], "owner-linked dialog of another agent");
    assert.deepEqual(decide({ hwnd: 111, pid: 7, owners: [{ hwnd: 10, pid: 7 }] }), [false, "owned_by_agent", "A1"], "another agent's own window, even if ours owns it");
    assert.deepEqual(decide({ hwnd: 112, pid: 8, owners: [{ hwnd: 111, pid: 7 }] }, true), [false, "owned_by_agent", "A1"], "another agent's window owns it from another process");
    assert.deepEqual(decide({ hwnd: 12, pid: 8, owners: [{ hwnd: 10, pid: 7 }] }), [false, "not_owned", null], "ours owns it from another process: not ours");
    assert.deepEqual(decide({ hwnd: 111, pid: 7 }, false, { live: new Set() }), [false, "not_owned", null], "dead agent's window = user window");
    assert.deepEqual(decide({ hwnd: 500, pid: 50 }), [false, "not_owned", null], "user window");
    assert.deepEqual(decide({ hwnd: 500, pid: 50 }, true), [true, "user", null], "user window with allow_user_window");
    // A window win_open(reuse_existing) returned: never registered as ours, so it is the user's window.
    assert.deepEqual(decide({ hwnd: 300, pid: 50 }, false, { owned: new Map([[10, 7]]) }), [false, "not_owned", null], "reused user window needs allow_user_window");
    assert.deepEqual(decide({ hwnd: 500, pid: 50 }, true, { live: new Set(["A1", "A3"]) }), [false, "owned_by_agent", "A3"], "unreadable live record fails closed");
    assert.deepEqual(reg.scopeDecision({ info: { exists: false, hwnd: 10, pid: 0 }, ownedHwnds: mine, records: recs, live }).code, "window_gone");
    assert.equal(reg.scopeRefusal({ code: "not_owned" }, 5).next.includes("allow_user_window:true"), true);
    // Ownership changes rewrite the record (only on a real change).
    let writes = 0;
    const ow = new reg.OwnedWindows(() => writes++);
    ow.set(1, 10); ow.set(1, 10); ow.set(1, 11); ow.delete(2); ow.delete(1);
    assert.equal(writes, 3);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// 3d. Launch ownership (lib/launch-pick.mjs): pure table tests of the reducer, the proofs and the late binder.
{
  const { initPick, step, provenPidOf, createdByCall, ownershipLabel, timeoutRestoreAllowed, initLateBind, lateBindStep } =
    await import(pathToFileURL(path.resolve(__dirname, "..", "lib", "launch-pick.mjs")).href);
  const W = (hwnd, pid, extra = {}) => ({ hwnd, pid, minimized: false, match: "exe", uwp: false, title: "App", ...extra });
  const before = () => new Set([1, 2]);
  // MCP policy (native/fastwincua-mcp.mjs) and proxy policy (cua-driver-mcp-proxy.mjs fast_app_open).
  const MCP = (o = {}) => ({ beforeIds: before(), allowSoleNewWindow: true, soleEligible: (w) => Boolean(w.uwp || w.match === "exe"), confirmDelayMs: 100, pollMs: 20, deadline: 4000, ...o });
  const PROXY = (o = {}) => ({ beforeIds: before(), allowSoleNewWindow: false, confirmDelayMs: 150, pollMs: 120, restoredReads: 3, deadline: 3500, ...o });
  // Feed frames [t, windows] until a non-pending verdict; return the last result.
  const run = (cfg, frames) => {
    let st = initPick(cfg);
    let r = null;
    for (const [now, windows] of frames) {
      r = step(st, { now, windows });
      st = r.state;
      if (r.verdict !== "pending") break;
    }
    return r;
  };
  // Polls every `every` ms from 0 to `until` with the same windows.
  const poll = (until, every, windows) => Array.from({ length: Math.floor(until / every) + 1 }, (_, i) => [i * every, typeof windows === "function" ? windows(i * every) : windows]);

  // Proof sources.
  assert.equal(provenPidOf({ ok: true, pid: 500, method: "create_process" }), 500, "CreateProcess pid is proof-capable");
  assert.equal(provenPidOf({ ok: true, pid: 500 }), 500, "pre-step-1 worker result = CreateProcess");
  assert.equal(provenPidOf({ ok: true, pid: 700, method: "activate", created_by_call: true }), 700, "cold activation");
  assert.equal(provenPidOf({ ok: true, pid: 700, method: "activate", created_by_call: false }), null, "warm activation is not proof");
  assert.equal(provenPidOf({ ok: false, code: "activation_timeout" }), null, "timed-out activation is never proof");
  assert.equal(ownershipLabel({ method: "activate" }), "created_by_activation");
  assert.equal(createdByCall({ pid: 700, prePids: new Set([1, 2]), createdFtMs: 1000, callStartFtMs: 1000 }), true);
  assert.equal(createdByCall({ pid: 700, prePids: new Set([700]), createdFtMs: 1001, callStartFtMs: 1000 }), false, "(a) pid already existed");
  assert.equal(createdByCall({ pid: 700, prePids: new Set(), createdFtMs: 999, callStartFtMs: 1000 }), false, "(b) created before the call");
  assert.equal(createdByCall({ pid: 700, prePids: new Set(), createdFtMs: undefined, callStartFtMs: 1000 }), false, "process gone");

  // First poll is immediate and the search polls every 20 ms (1c).
  let r = step(initPick(MCP({ provenPid: 500 })), { now: 0, windows: [] });
  assert.equal(r.verdict, "pending");
  assert.equal(r.nextDelayMs, 20);

  // PID match: one new hwnd in the created pid through the 100 ms confirm -> owned.
  r = run(MCP({ provenPid: 500, launchedPid: 500 }), [[0, [W(10, 500)]], [60, [W(10, 500)]], [100, [W(10, 500)]]]);
  assert.deepEqual([r.verdict, r.target.hwnd, r.owned, r.ownership], ["target", 10, true, "created_by_process"]);
  r = step(initPick(MCP({ provenPid: 500 })), { now: 0, windows: [W(10, 500)] });
  assert.deepEqual([r.verdict, r.nextDelayMs], ["pending", 100], "confirm waits the full interval");

  // UWP / activation, cold: created_by_call pid, window resolved through the frame -> owned by activation.
  r = run(MCP({ provenPid: 700, launchedPid: 700, ownership: "created_by_activation" }), [[0, [W(11, 700, { uwp: true })]], [100, [W(11, 700, { uwp: true })]]]);
  assert.deepEqual([r.verdict, r.owned, r.ownership], ["target", true, "created_by_activation"]);
  // Proxy: same proof with its 150 ms confirm.
  r = run(PROXY({ provenPid: 700, launchedPid: 700 }), [[0, [W(11, 700)]], [100, [W(11, 700)]], [150, [W(11, 700)]]]);
  assert.deepEqual([r.verdict, r.owned, r.target.hwnd], ["target", true, 11]);
  r = run(PROXY({ provenPid: 700 }), [[0, [W(11, 700)]], [100, [W(11, 700)]]]);
  assert.equal(r.verdict, "pending", "proxy confirm is 150 ms");

  // Notepad cold activation: the stub (700) spawns the window's process (701); the caller marks it childOfProven.
  r = run(MCP({ provenPid: 700, launchedPid: 700, ownership: "created_by_activation" }), [[0, [W(12, 701, { childOfProven: true })]], [100, [W(12, 701, { childOfProven: true })]]]);
  assert.deepEqual([r.verdict, r.owned, r.target.pid], ["target", true, 701]);
  // Without the child mark the same window is not proof.
  r = run(MCP({ provenPid: 700, launchedPid: 700 }), [[0, [W(12, 701)]], [100, [W(12, 701)]]]);
  assert.equal(r.owned, false, "a window in another pid is never proof by itself");

  // Warm activation (already running): window in the returned pid is returned, owned:false.
  r = run(MCP({ provenPid: null, launchedPid: 700 }), [[0, [W(11, 700, { uwp: true })]]]);
  assert.deepEqual([r.verdict, r.owned, r.reason], ["target", false, "pid_unproven"]);
  r = run(PROXY({ provenPid: null, launchedPid: 700 }), [[0, [W(11, 700)]]]);
  assert.deepEqual([r.verdict, r.owned], ["target", false]);

  // Second Notepad: the launched stub hands off to the running Notepad (pid 333). MCP returns it owned:false; proxy refuses.
  r = run(MCP({ provenPid: 900, launchedPid: 900 }), poll(4000, 20, [W(12, 333)]));
  assert.deepEqual([r.verdict, r.target.hwnd, r.owned, r.reason], ["target", 12, false, "sole_new_window"]);
  r = run(PROXY({ provenPid: 900, launchedPid: 900 }), poll(3600, 120, [W(12, 333)]));
  assert.deepEqual([r.verdict, r.state.lastUnproven?.hwnd], ["none", 12]);

  // Two simultaneous new windows outside the created pid: ambiguous at the deadline (both policies).
  r = run(MCP({ provenPid: 900 }), poll(4000, 20, [W(12, 333), W(13, 333)]));
  assert.equal(r.verdict, "ambiguous");
  r = run(PROXY({ provenPid: 900 }), poll(3600, 120, [W(12, 333), W(13, 333)]));
  assert.equal(r.verdict, "ambiguous");
  // Two simultaneous new windows IN the created pid: returned, but not provably the one launched.
  r = run(MCP({ provenPid: 500 }), [[0, [W(10, 500), W(11, 500)]]]);
  assert.deepEqual([r.verdict, r.owned, r.reason], ["target", false, "second_hwnd_in_pid"]);

  // Unrelated window during a stalled launch, including a title-match decoy: never selected, never restored.
  r = run(MCP({ provenPid: 900 }), poll(4000, 20, [W(14, 444, { match: "title" })]));
  assert.deepEqual([r.verdict, r.reason], ["none", "unproven_window"]);
  assert.equal(timeoutRestoreAllowed({ fg: { hwnd: 14, pid: 444 }, fgBefore: 1, beforeIds: before(), provenPid: 900 }), false, "decoy keeps focus");

  // Lone user-opened same-app window during a stalled launch: MCP may return it but owned:false (keeps focus,
  // no park, no registration); proxy refuses; the timeout rule never hands focus away from it.
  r = run(MCP({ provenPid: 900 }), poll(4000, 20, [W(15, 555)]));
  assert.deepEqual([r.verdict, r.owned], ["target", false]);
  r = run(PROXY({ provenPid: 900 }), poll(3600, 120, [W(15, 555)]));
  assert.equal(r.verdict, "none");
  assert.equal(timeoutRestoreAllowed({ fg: { hwnd: 15, pid: 555 }, fgBefore: 1, beforeIds: before(), provenPid: 900 }), false);

  // UWP title match: the uwp flag and the title select, they never prove.
  r = run(MCP({ provenPid: 900 }), poll(4000, 20, [W(16, 600, { uwp: true, match: "title" })]));
  assert.deepEqual([r.verdict, r.owned], ["target", false]);
  r = run(MCP({ provenPid: 600, ownership: "created_by_activation" }), poll(200, 20, [W(16, 600, { uwp: true, match: "title" })]));
  assert.deepEqual([r.verdict, r.owned], ["target", true], "the created pid is the proof, not the flag");

  // Untitled splash at timeout (list_windows never returns it): restored through the foreground pid.
  r = run(MCP({ provenPid: 900 }), poll(4000, 20, []));
  assert.equal(r.verdict, "none");
  assert.equal(timeoutRestoreAllowed({ fg: { hwnd: 20, pid: 900 }, fgBefore: 1, beforeIds: before(), provenPid: 900, seenInPidCount: 0 }), true);
  assert.equal(timeoutRestoreAllowed({ fg: { hwnd: 2, pid: 900 }, fgBefore: 1, beforeIds: before(), provenPid: 900 }), false, "pre-existing window");
  assert.equal(timeoutRestoreAllowed({ fg: { hwnd: 20, pid: 900 }, fgBefore: 1, beforeIds: before(), provenPid: null }), false, "no proof");
  assert.equal(timeoutRestoreAllowed({ fg: { hwnd: 20, pid: 900 }, fgBefore: 1, beforeIds: before(), provenPid: 900, seenInPidCount: 2 }), false, "two hwnds seen");

  // Decoy queued before the launch inside the activation pid (app already running): created_by_call false -> owned:false.
  r = run(MCP({ provenPid: provenPidOf({ ok: true, pid: 700, method: "activate", created_by_call: false }), launchedPid: 700 }), poll(300, 20, [W(17, 700, { uwp: true })]));
  assert.deepEqual([r.verdict, r.owned], ["target", false]);
  // Late activation after a 5 s activation timeout: no proven pid, so whatever window shows up is owned:false.
  r = run(MCP({ provenPid: provenPidOf({ ok: false, code: "activation_timeout" }) }), poll(400, 20, [W(18, 700, { uwp: true })]));
  assert.deepEqual([r.verdict, r.owned], ["target", false]);

  // A second hwnd in the created pid during the confirm: both stay unproven (owned:false).
  r = run(MCP({ provenPid: 500 }), [[0, [W(10, 500)]], [50, [W(10, 500), W(11, 500)]]]);
  assert.deepEqual([r.verdict, r.target.hwnd, r.owned], ["target", 10, false]);
  // ...and a swap (first vanishes, a different one appears) is a second distinct hwnd too.
  r = run(MCP({ provenPid: 500 }), [[0, [W(10, 500)]], [40, []], [60, [W(11, 500)]]]);
  assert.deepEqual([r.verdict, r.owned], ["target", false]);
  // The proof window vanishing and coming back restarts the full interval.
  r = run(MCP({ provenPid: 500 }), [[0, [W(10, 500)]], [40, []], [60, [W(10, 500)]], [120, [W(10, 500)]], [160, [W(10, 500)]]]);
  assert.deepEqual([r.verdict, r.owned, r.state.confirm?.since], ["target", true, 60]);

  // Unowned minimized (proxy): a pre-existing minimized window restored by the launch needs 3 identical reads, never owned.
  r = run(PROXY({ beforeMinimizedIds: new Set([2]) }), [[0, [W(2, 333)]], [120, [W(2, 333)]]]);
  assert.equal(r.verdict, "pending");
  r = run(PROXY({ beforeMinimizedIds: new Set([2]) }), [[0, [W(2, 333)]], [120, [W(2, 333)]], [240, [W(2, 333)]]]);
  assert.deepEqual([r.verdict, r.owned, r.reason], ["target", false, "restored_minimized"]);

  // A flapping sole window cannot hold the search open past deadline + one confirm interval.
  r = run(MCP({ deadline: 200 }), poll(1000, 20, (t) => [W(100 + t, 333)]));
  assert.ok(r.verdict !== "pending" && r.state.cfg.deadline === 200);

  // Late-window binder (watchLaunch after a timeout, created pid only).
  const lb = (frames, o = {}) => {
    let st = initLateBind({ beforeIds: before(), confirmDelayMs: 100, ...o });
    return frames.map(([now, windows]) => { const x = lateBindStep(st, { now, windows }); st = x.state; return [x.action, x.hwnd]; });
  };
  // Late pid-owned window: bound after the confirm; a second hwnd after binding is never touched.
  assert.deepEqual(lb([[0, []], [200, [W(30, 900)]], [260, [W(30, 900)]], [300, [W(30, 900)]], [500, [W(30, 900), W(31, 900)]]]),
    [["wait", null], ["wait", null], ["wait", null], ["bind", 30], ["bound", 30]]);
  // Second hwnd during the confirm: both untouched, for good.
  assert.deepEqual(lb([[0, [W(30, 900)]], [50, [W(30, 900), W(31, 900)]], [400, [W(30, 900)]]]),
    [["wait", null], ["abandon", null], ["abandon", null]]);
  assert.deepEqual(lb([[0, [W(30, 900)]], [50, []], [70, [W(31, 900)]]]), [["wait", null], ["wait", null], ["abandon", null]], "swap = two hwnds");
  // A hwnd the open already saw (then lost) counts: a different one later is a second distinct hwnd.
  assert.deepEqual(lb([[0, [W(31, 900)]]], { seenHwnds: [30] }), [["abandon", null]]);
  assert.deepEqual(lb([[0, [W(30, 900)]], [100, [W(30, 900)]]], { seenHwnds: [30] }), [["wait", null], ["bind", 30]]);
  // Pre-existing windows of the pid are ignored.
  assert.deepEqual(lb([[0, [W(2, 900)]], [500, [W(2, 900)]]]), [["wait", null], ["wait", null]]);
  // Success path: the watcher starts bound to the proven hwnd and never adopts later windows.
  assert.deepEqual(lb([[0, [W(30, 900), W(31, 900)]]], { boundHwnd: 30 }), [["bound", 30]]);
}

// 4. Live probe Track A: compact proxy + full escape hatch. Skipped when Cua Driver is not installed (it is optional).
const cuaExe = process.env.CUA_DRIVER_EXE ||
  path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local"), "Programs", "Cua", "cua-driver", "bin", "cua-driver.exe");
const haveA = fs.existsSync(cuaExe);
let compactA = { tools: [] }, fullA = { tools: [] }, sumA = 0, maxA = 0, maxToolA = "";
if (haveA) {
  compactA = await probeMcpServer(proxyPath, { CUA_PROXY_PROFILE: "compact" });
  const byNameA = new Map(compactA.tools.map((t) => [t.name, t]));
  for (const tool of compactA.tools) {
    assert.equal(tool.outputSchema, undefined, `outputSchema should be stripped in compact mode: ${tool.name}`);
    const b = measureTool(tool);
    sumA += b;
    if (b > maxA) { maxA = b; maxToolA = tool.name; }
  }
  assert.ok(sumA <= TOTAL_BUDGET_BYTES, `Track A compact bytes ${sumA} > ${TOTAL_BUDGET_BYTES}`);
  for (const req of [
    "fast_web_open", "fast_app_open", "fast_reflex", "run_script", "run_steps",
    "get_window_state", "get_browser_state", "browser_prepare", "launch_app",
    "set_window_frame", "list_windows", "click", "type_text", "page", "verify_state",
  ]) {
    assert.ok(byNameA.has(req), `Track A missing core tool: ${req}`);
  }
  assert.ok(compactA.initRes?.instructions?.includes("Window placement: windows open where Windows places them")); // no monitor assumed
  assert.ok(compactA.initRes?.instructions?.includes("fast_app_open"));
  fullA = await probeMcpServer(proxyPath, { CUA_PROXY_PROFILE: "full" });
  assert.ok(fullA.tools.length >= 66, `Track A full profile expected >=66 tools, got ${fullA.tools.length}`);
}

// 5. Live probe Track B: FastWinCUA native engine.
const trackB = await probeMcpServer(fastWinPath);
const byNameB = new Map(trackB.tools.map((t) => [t.name, t]));
let sumB = 0;
for (const tool of trackB.tools) sumB += measureTool(tool);
assert.equal(trackB.tools.length, 10, `Track B expected 10 tools, got ${trackB.tools.length}`);
assert.ok(sumB <= 12000, `Track B schema bytes ${sumB} > 12000`);
for (const req of ["win_list", "win_open", "win_tree", "win_act", "win_screenshot", "web_open", "web_read", "web_act", "web_eval", "run_batch"]) {
  assert.ok(byNameB.has(req), `Track B missing tool: ${req}`);
}
// Parity (plan step 3): every win_act step the schema offers is a worker capability (close and set_frame are
// routed by the JS server), and every web_act step has a CDP step method. Catches a schema enum added without
// the handler, or a handler dropped from the switch.
{
  const winEnum = byNameB.get("win_act").inputSchema.properties.steps.items.properties.action.enum;
  const jsRouted = new Set(["close", "set_frame"]);
  const caps = new Set(globalThis.__workerCaps || []);
  const missingWin = winEnum.filter((a) => !jsRouted.has(a) && !caps.has(`act.${a}`));
  assert.deepEqual(missingWin, [], `win_act steps without a worker handler: ${missingWin.join(", ")}`);
  const webEnum = byNameB.get("web_act").inputSchema.properties.steps.items.properties.action.enum;
  const { STEP_METHODS } = await import(pathToFileURL(path.resolve(__dirname, "..", "native", "cdp-client.mjs")).href);
  const missingWeb = webEnum.filter((a) => !STEP_METHODS[a]);
  const extraWeb = Object.keys(STEP_METHODS).filter((a) => !webEnum.includes(a));
  assert.deepEqual([missingWeb, extraWeb], [[], []], `web_act parity: no method for [${missingWeb}], not in schema [${extraWeb}]`);
}

// Swarm plan step 3: with another agent's burst target in front, the cdp focus guard stores the worker's
// baseline_hwnd as the user's window (userFg), never the raw foreground, from one foreground read.
{
  const { IsolatedBrowser } = await import(pathToFileURL(path.resolve(__dirname, "..", "native", "cdp-client.mjs")).href);
  const OTHER_TARGET = 0xa1, USER = 0xb2, OLD = 0xc3;
  let fgReads = 0;
  const b = new IsolatedBrowser({
    winWorkerCall: async (cmd) => {
      if (cmd === "foreground") { fgReads++; return { ok: true, hwnd: OTHER_TARGET, baseline_hwnd: USER, idle_ms: 5000 }; }
      if (cmd === "list_windows") return { ok: true, windows: [{ hwnd: 0x99 }] }; // the browser's own windows
      return { ok: false };
    },
  });
  b._browserProcPid = { port: b.port, pid: 4242 };
  assert.equal(await b.guardFocus(), false);
  assert.equal(b.userFg, USER, "guardFocus (no prev) must store baseline_hwnd");
  b.userFg = OLD;
  assert.equal(await b.guardFocus(), false);
  assert.equal(b.userFg, USER, "guardFocus (adopt branch) must store baseline_hwnd, not the raw foreground");
  assert.equal(fgReads, 2, "one foreground read per guardFocus");
  assert.equal(await b.baselineHwnd(), USER);
}

// Page-side code runs inside the browser (stringified), so a Node-side name there only fails at runtime
// (refactor plan 2026-12-10 step 3). cdp-page.mjs: no imports, no Node-only names, and only the expected
// top-level bindings; no serialized page function mentions the Node-side cache/builder.
{
  const pagePath = path.resolve(__dirname, "..", "native", "cdp-page.mjs");
  const checkPageSource = (src) => {
    const problems = [];
    if (/^\s*import\b/m.test(src)) problems.push("has an import");
    for (const g of ["process", "Buffer", "require", "__dirname", "import.meta"]) {
      if (new RegExp(`(^|[^.\\w])${g.replace(".", "\\.")}\\b`).test(src.replace(/^\s*\/\/.*$/gm, ""))) problems.push(`uses ${g}`);
    }
    const allowed = /^(page[A-Z]\w*|pageHelpers|HELPERS_SRC|pageFnSrc|pageExpr)$/;
    for (const m of src.matchAll(/^(?:export )?(?:async function|function|const|let|var|class) (\w+)/gm)) {
      if (!allowed.test(m[1])) problems.push(`top-level ${m[1]}`);
    }
    return problems;
  };
  assert.deepEqual(checkPageSource(fs.readFileSync(pagePath, "utf8")), [], "cdp-page.mjs guard");
  // Negative tests: the guard must catch a Node global and a stray helper binding.
  assert.ok(checkPageSource("function pageX() { return process.env.X; }").length > 0, "guard misses process");
  assert.ok(checkPageSource('import fs from "node:fs";\nfunction pageX() {}').length > 0, "guard misses an import");
  assert.ok(checkPageSource("const clamp = (v) => v;\nfunction pageX() { return clamp(1); }").length > 0, "guard misses a stray helper");
  const page = await import(pathToFileURL(pagePath).href);
  for (const [name, fn] of Object.entries(page)) {
    if (typeof fn !== "function" || name === "pageExpr") continue;
    assert.ok(!/\bpageFnSrc\b|\bpageExpr\b/.test(fn.toString()), `${name} mentions the Node-side page cache`);
  }
  assert.ok(!/\bpageFnSrc\b|\bpageExpr\b/.test(page.HELPERS_SRC), "HELPERS_SRC mentions the Node-side page cache");

  // parseKeyChord tables (cdp-keys.mjs).
  const { parseKeyChord, isClipboardChord, MOD_CTRL, MOD_SHIFT, MOD_ALT } = await import(pathToFileURL(path.resolve(__dirname, "..", "native", "cdp-keys.mjs")).href);
  const enter = parseKeyChord("Enter");
  assert.ok(!enter.error && enter.mods === 0 && enter.k.key === "Enter", "parseKeyChord Enter");
  const ctrlA = parseKeyChord("Ctrl+A");
  assert.ok(!ctrlA.error && ctrlA.mods === MOD_CTRL && ctrlA.lower === "a", "parseKeyChord Ctrl+A");
  const csT = parseKeyChord("ctrl+shift+t");
  assert.ok(!csT.error && csT.mods === (MOD_CTRL | MOD_SHIFT), "parseKeyChord ctrl+shift+t");
  assert.ok(parseKeyChord("Ctrl+NoSuchKey").error, "parseKeyChord unknown key");
  assert.equal(isClipboardChord(parseKeyChord("Ctrl+V")), true, "Ctrl+V is a clipboard chord");
  assert.equal(isClipboardChord(parseKeyChord("Ctrl+Alt+V")), false, "Ctrl+Alt+V is not");
  assert.equal(MOD_ALT, 1);
}

// Verify combined Track A + Track B stay safely under Antigravity's ~55 KB aggregate cap!
assert.ok(sumA + sumB <= 46000, `Combined Track A + Track B bytes (${sumA + sumB}) too close to 55 KB Antigravity cap`);

console.log(
  JSON.stringify(
    {
      status: "PASS",
      trackA_cua_proxy: !haveA ? `skipped (Cua Driver not found at ${cuaExe}; optional)` : {
        compactTools: compactA.tools.length,
        compactBytes: sumA,
        wireListBytes: compactA.rawListBytes,
        maxTool: maxToolA,
        maxBytes: maxA,
        fullTools: fullA.tools.length,
        initMs: compactA.initMs,
        listMs: compactA.listMs,
      },
      trackB_fastwincua: {
        tools: trackB.tools.length,
        schemaBytes: sumB,
        wireListBytes: trackB.rawListBytes,
        initMs: trackB.initMs,
        listMs: trackB.listMs,
      },
      combinedSchemaBytes: sumA + sumB,
    },
    null,
    2
  )
);
