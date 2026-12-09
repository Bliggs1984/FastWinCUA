#!/usr/bin/env node
// Live smoke test for FastWinCUA (Track B). Opens real windows on the agent monitor, so run it by hand only.
// Usage: node scripts/live-smoke.mjs [--no-notepad]
// Starts two fresh fastwincua MCP server processes (sessions A and B) and checks the council R3 fixes.

import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { repeatGate } from "./lib/repeat-timing.mjs";

await repeatGate(import.meta.url); // --repeat N / --timing (no-op without them)

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.resolve(__dirname, "..", "native", "fastwincua-mcp.mjs");
const PROFILE = path.resolve(__dirname, "..", ".fastwincua-profile");
const results = [];

function startServer(label) {
  const proc = spawn(process.execPath, [SERVER], { stdio: ["pipe", "pipe", "inherit"], windowsHide: true });
  const pending = new Map();
  let seq = 0;
  createInterface({ input: proc.stdout }).on("line", (line) => {
    let m;
    try { m = JSON.parse(line); } catch { return; }
    if (pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
  });
  const rpc = (method, params) =>
    new Promise((resolve) => {
      const id = ++seq;
      pending.set(id, resolve);
      proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  const callRaw = async (name, args) => {
    const t0 = performance.now();
    const m = await rpc("tools/call", { name, arguments: args });
    const content = m.result?.content || [];
    const text = content[0]?.text || "{}";
    let res;
    try { res = JSON.parse(text); } catch { res = { raw: text }; }
    res._wall_ms = Math.round(performance.now() - t0);
    res._images = content.filter((c) => c.type === "image");
    return res;
  };
  const call = (name, args) => callRaw(name, args);
  const stop = () => new Promise((r) => { proc.on("exit", r); proc.stdin.end(); setTimeout(r, 5000); });
  return { label, rpc, call, stop };
}

// Read-only foreground probe through a private copy of the worker (never closes or moves anything).
const WORKER = path.resolve(__dirname, "..", "native", "fastwincua-win.exe");
const fgProc = spawn(WORKER, [], { stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
const fgPending = new Map();
let fgSeq = 0;
createInterface({ input: fgProc.stdout }).on("line", (line) => {
  try { const m = JSON.parse(line); fgPending.get(m.id)?.(m); fgPending.delete(m.id); } catch {}
});
const foreground = () => new Promise((resolve) => {
  const id = ++fgSeq;
  fgPending.set(id, (m) => resolve(m?.result?.hwnd ?? m?.hwnd ?? null));
  fgProc.stdin.write(JSON.stringify({ id, cmd: "foreground" }) + "\n");
  setTimeout(() => { if (fgPending.delete(id)) resolve(null); }, 2000);
});
const sleepMs = (ms) => new Promise((res) => setTimeout(res, ms));
// Which program owns a window (for failure details).
const windowExe = (hwnd) => new Promise((resolve) => {
  const id = ++fgSeq;
  fgPending.set(id, (m) => { const v = (m?.result?.windows || []).find((x) => x.hwnd === hwnd); resolve(v ? `${v.exe}: ${String(v.title || "").slice(0, 40)}` : null); });
  fgProc.stdin.write(JSON.stringify({ id, cmd: "list_windows", params: { include_minimized: true } }) + "\n");
  setTimeout(() => { if (fgPending.delete(id)) resolve(null); }, 3000);
});

function check(name, pass, detail) {
  results.push({ test: name, pass: Boolean(pass), ...detail });
  console.log(`${pass ? "PASS" : "FAIL"}  ${name}  ${JSON.stringify(detail)}`);
}

function signedIn() {
  try {
    const ls = JSON.parse(fs.readFileSync(path.join(PROFILE, "Local State"), "utf8"));
    if ((ls?.profiles?.edge_implicitly_signed_in || []).length) return true;
    return Object.values(ls?.profile?.info_cache || {}).some((i) => i?.user_name || i?.gaia_id || i?.edge_account_cid);
  } catch { return false; }
}

const A = startServer("A");
const B = startServer("B");
await A.rpc("initialize", { protocolVersion: "2024-11-05" });
await B.rpc("initialize", { protocolVersion: "2024-11-05" });

// 1. Cold open + focus + placement
let r = await A.call("web_open", { url: "https://example.com/" });
check("web_open cold example.com", r.ok && /example/i.test(r.title || r.text), { ms: r.elapsed_ms, cold: r.cold_browser_start, url: r.url, focus_changed: r.focus_changed, warning: r.warning, settle_ms: r.phases_ms?.extract_ms });
check("isolated profile signed out", !signedIn(), {});

// 2. Short page settles fast when warm
r = await A.call("web_open", { url: "https://example.org/" });
check("web_open warm short page settles", r.ok && r.phases_ms?.extract_ms < 2000, { ms: r.elapsed_ms, extract_ms: r.phases_ms?.extract_ms, focus_changed: r.focus_changed });

// 3. Unreachable site -> ok:false
r = await A.call("web_open", { url: "https://fwc-does-not-exist.invalid/" });
check("unreachable site returns ok:false", r.ok === false, { error: r.error, ms: r._wall_ms });

// 4. Second session attaches to the same browser with its own tab
const [ra, rb] = await Promise.all([
  A.call("web_open", { url: "https://example.com/" }),
  B.call("web_open", { url: "https://www.iana.org/help/example-domains" }),
]);
check("two sessions in parallel", ra.ok && rb.ok && ra.tab_id !== rb.tab_id, { a_ms: ra.elapsed_ms, b_ms: rb.elapsed_ms, b_cold: rb.cold_browser_start, b_err: rb.error });

// 5. Foreign / stale tab id rejected
r = await A.call("web_read", { tab_id: rb.tab_id || "nope" });
check("other session's tab_id rejected", r.ok === false, { error: r.error });

// 6. Type + Enter submits a real form (DuckDuckGo HTML)
r = await A.call("web_open", { url: "https://html.duckduckgo.com/html/" });
const t0 = performance.now();
r = await A.call("web_act", {
  steps: [
    { action: "type", selector: "input[name=q]", text: "example domain iana" },
    { action: "press", key: "Enter" },
    { action: "wait_for", text_match: "iana", timeout_ms: 6000 },
  ],
});
// DuckDuckGo HTML submits by POST to the same URL, so check for a results list instead of the URL.
const after = await A.call("web_eval", { expression: "document.querySelectorAll('.result, .results_links').length" });
check("type + Enter submits form", r.ok && after.value > 0, { ms: Math.round(performance.now() - t0), results: after.value, error: r.error });

// 7. Missing selector errors instead of typing elsewhere
r = await A.call("web_act", { steps: [{ action: "type", selector: "#no-such-field", text: "x" }] });
check("type into missing selector fails", r.ok === false, { error: r.error });

// 8. Unknown key errors (Ctrl+S is now a valid chord, so use a truly unknown key)
r = await A.call("web_act", { steps: [{ action: "press", key: "NotARealKey" }] });
check("unknown web key fails", r.ok === false, { error: r.error?.slice(0, 60) });

// 8a. Early errors still report measured focus (plan step 6: before/after samples taken around every call)
r = await A.call("web_act", { steps: "not-an-array" });
check("early error: focus measured and unchanged", r.ok === false && r.focus_changed === false && !("fg_before" in r), { focus_changed: r.focus_changed, error: r.error });

// 8b. v2 Web capabilities: JS dialog (zero deadlock), Shadow DOM, select, inline screenshot block
await A.call("web_open", { url: "https://example.com/", include_elements: true });
await A.call("web_eval", {
  expression: `(() => {
    const host = document.createElement('div');
    host.id = 'fwc-shadow';
    const sr = host.attachShadow({ mode: 'open' });
    sr.innerHTML = '<button id="sbtn" onclick="window.__sClicked=true">Shadow Go</button>';
    document.body.appendChild(host);
    document.body.insertAdjacentHTML('beforeend',
      '<select id="fwcsel"><option value="a">Alpha</option><option value="b">Beta</option></select>' +
      '<button id="fwcalert" onclick="window.__dlgRes = confirm(\\'Proceed?\\')">Ask Confirm</button>');
    return true;
  })()`,
});
const rdShadow = await A.call("web_read", { include_screenshot: true });
const shadowBtn = (rdShadow.elements || []).find((e) => /Shadow Go/i.test(e.label || ""));
check("web_read pierces open Shadow DOM + returns inline JPEG image", rdShadow.ok && Boolean(shadowBtn?.ref) && rdShadow._images.length === 1, {
  ref: shadowBtn?.ref,
  images: rdShadow._images.length,
  mime: rdShadow._images[0]?.mimeType,
  ms: rdShadow.elapsed_ms,
});
const actV2 = await A.call("web_act", {
  steps: [
    { action: "click", ref: shadowBtn?.ref },
    { action: "select", selector: "#fwcsel", label: "Beta" },
  ],
});
const v2State = await A.call("web_eval", { expression: `({ s: Boolean(window.__sClicked), sel: document.querySelector('#fwcsel').value })` });
check("v2 Shadow DOM ref click + native select + observed state", actV2.ok && v2State.value?.s === true && v2State.value?.sel === "b" && Boolean(actV2.observed?.url), {
  ms: actV2.elapsed_ms,
  state: v2State.value,
  observed_url: actV2.observed?.url,
});
const dlgOpen = await A.call("web_act", { steps: [{ action: "click", selector: "#fwcalert" }] });
const dlgResolve = await A.call("web_act", { steps: [{ action: "dialog", decision: "accept" }] });
const dlgVal = await A.call("web_eval", { expression: "window.__dlgRes" });
check("v2 JS confirm dialog handled without deadlock", Boolean(dlgOpen.dialog?.type === "confirm") && dlgResolve.ok && dlgVal.value === true, {
  open_ms: dlgOpen.elapsed_ms,
  dialog: dlgOpen.dialog?.type,
  res: dlgVal.value,
});

// 9. web_read index -> click by index
r = await A.call("web_open", { url: "https://example.com/" });
const rd = await A.call("web_read", {});
const link = (rd.elements || []).find((e) => e.tag === "a");
r = link ? await A.call("web_act", { steps: [{ action: "click", index: link.index }] }) : { ok: false, error: "no link" };
let href = {};
for (let i = 0; i < 25; i++) {
  href = await A.call("web_eval", { expression: "location.href" });
  if (typeof href.value === "string" && href.value && !/^https:\/\/example\.com\/?$/.test(href.value)) break;
  await sleepMs(150);
}
check("click by web_read index navigates", r.ok && typeof href.value === "string" && href.value.startsWith("http") && !/^https:\/\/example\.com\/?$/.test(href.value), { url: href.value, error: r.error });

// 9b. Covered element: click refused unless force:true
await A.call("web_open", { url: "https://example.com/" });
await A.call("web_eval", { expression: `document.body.insertAdjacentHTML('beforeend','<button id="fwcbtn">Hidden button</button><div id="fwccover" style="position:fixed;inset:0;background:rgba(0,0,0,.05);z-index:99999"></div>'); true` });
r = await A.call("web_act", { steps: [{ action: "click", selector: "#fwcbtn" }] });
check("click on covered element refused", r.ok === false && /covered/i.test(r.error || ""), { error: r.error });
r = await A.call("web_act", { steps: [{ action: "click", selector: "#fwcbtn", force: true }] });
check("covered click allowed with force:true", r.ok === true && /force/.test(r.results?.[0]?.warning || ""), { warning: r.results?.[0]?.warning, error: r.error });

// 9c. target=_blank link: new tab adopted as ours, made active, no focus change
await A.call("web_eval", { expression: `document.getElementById('fwccover').remove(); document.body.insertAdjacentHTML('beforeend','<p><a id="fwcpop" href="https://example.org/" target="_blank">Open in new tab</a></p>'); true` });
const fgPop0 = await foreground();
const before9c = await A.call("web_eval", { expression: "1" });
r = await A.call("web_act", { steps: [{ action: "click", selector: "#fwcpop" }] });
let popUrl = "";
for (let i = 0; r.opened_tab && i < 20; i++) {
  popUrl = (await A.call("web_eval", { expression: "location.href" })).value || "";
  if (/example\.org/.test(popUrl)) break;
  await sleepMs(150);
}
const fgPop1 = await foreground();
check("target=_blank tab adopted and active", r.ok && r.opened_tab && r.opened_tab.tab_id !== before9c.tab_id && /example\.org/.test(popUrl), { opened: r.opened_tab, url: popUrl, error: r.error });
check("new tab did not take focus", fgPop0 !== null && fgPop0 === fgPop1, { before: fgPop0, after: fgPop1 });
r = await A.call("web_read", { tab_id: before9c.tab_id, include_elements: false });
check("original tab still reachable by tab_id", r.ok && /example\.com/.test(r.url || ""), { url: r.url, error: r.error });

// 9d. Batched navigate to an unreachable site fails the batch
r = await A.call("web_act", { steps: [{ action: "navigate", url: "https://fwc-does-not-exist.invalid/" }] });
check("web_act navigate to dead site fails", r.ok === false, { error: r.error });

// 9e. Late popup (opens 300 ms after the click, after web_act may have returned): focus stays with the user
// and the next call reports the tab under new_tabs. A fresh tab: earlier steps leave the old one with spent
// user activation, and the browser then blocks the delayed window.open.
await A.call("web_open", { url: "https://example.com/", new_tab: true });
await A.call("web_eval", { expression: `document.body.insertAdjacentHTML('beforeend','<button id="fwclate" onclick="setTimeout(()=>{window.__w=window.open(\\'https://example.org/\\')},300)">Late popup</button>'); true` });
const fgLate0 = await foreground();
r = await A.call("web_act", { steps: [{ action: "click", selector: "#fwclate" }], settle_ms: 0 });
await sleepMs(1500);
const fgLate1 = await foreground();
const lateNext = await A.call("web_act", { steps: [{ action: "scroll", direction: "down", amount: 1 }] });
const lateSeen = Boolean(r.opened_tab) || (lateNext.new_tabs || []).length > 0;
const lateOpened = r.opened_tab ? true : (await A.call("web_eval", { tab_id: r.tab_id, expression: "Boolean(window.__w)" })).value;
check("late popup: reported, focus kept", r.ok && lateSeen && fgLate0 !== null && fgLate0 === fgLate1 && lateNext.focus_changed === false, {
  opened_in_call: Boolean(r.opened_tab), page_opened: lateOpened, before_exe: await windowExe(fgLate0), after_exe: await windowExe(fgLate1), new_tabs: (lateNext.new_tabs || []).length, before: fgLate0, after: fgLate1, focus_changed: r.focus_changed, next_focus_changed: lateNext.focus_changed,
});

// 10. Notepad: type into the edit control, verify, undo, close (works on a temp file, never on the user's tabs)
if (!process.argv.includes("--no-notepad")) {
  const tmp = path.join(os.tmpdir(), `fwc-smoke-${Date.now()}.txt`);
  fs.writeFileSync(tmp, "");
  const fgNp0 = await foreground();
  const open = await A.call("win_open", { app: "notepad", args: [tmp], reuse_existing: false });
  // Notepad sets the file name in its title a moment after the window appears.
  let title = String(open.title || "");
  for (let i = 0; open.ok && i < 20 && !title.includes(path.basename(tmp, ".txt")); i++) {
    await new Promise((res) => setTimeout(res, 150));
    const wl = await A.call("win_list", { pid: open.pid });
    title = String((wl.windows || []).find((x) => x.hwnd === open.hwnd)?.title || "");
  }
  if (!open.ok || !title.includes(path.basename(tmp, ".txt"))) {
    check("notepad opened temp file", false, { title, error: open.error });
  } else {
    const fgNp1 = await foreground();
    check("notepad win_open keeps focus", open.focus_changed === false && fgNp0 === fgNp1, { ms: open.elapsed_ms, focus_changed: open.focus_changed, focus_restored: open.focus_restored, placement_ok: open.placement_ok, probe_same: fgNp0 === fgNp1 });
    const word = "fwcsmoke";
    const act = await A.call("win_act", { hwnd: open.hwnd, steps: [{ action: "type_bg", text: word, delay_ms: 300 }], observe_diff: false });
    const tree = await A.call("win_tree", { hwnd: open.hwnd, query: word });
    check("notepad type_bg lands in the editor", act.ok && String(tree.markdown || "").includes(word), { target: act.results?.[0]?.target_hwnd, tree_hit: String(tree.markdown || "").includes(word) });
    const bad = await A.call("win_act", { hwnd: open.hwnd, steps: [{ action: "key_bg", key: "ctrl+s" }], observe_diff: false });
    check("unknown desktop key fails", bad.ok === false, { error: bad.error?.slice(0, 50) });
    // Enter must give exactly one new line (it used to post two).
    const second = "fwctwo";
    await A.call("win_act", { hwnd: open.hwnd, steps: [{ action: "key_bg", key: "Enter" }, { action: "type_bg", text: second, delay_ms: 300 }], observe_diff: false });
    const t2 = await A.call("win_tree", { hwnd: open.hwnd, query: second });
    const md = String(t2.markdown || "");
    // The tree shows each \r or \n in a value as one space: one Enter in a RichEdit = one space, two Enters = two.
    const single = md.includes(`${word} ${second}`);
    check("key_bg Enter adds exactly one line", single, { snippet: md.slice(Math.max(0, md.indexOf(word) - 10), md.indexOf(word) + 40) });
    const bs = Array.from({ length: word.length + 1 + second.length }, () => ({ action: "key_bg", key: "Backspace" }));
    // Test run_batch $0.hwnd piping + inline screenshot image block + UIA CacheRequest fast tree/diff on Notepad
    const shotBatch = await A.call("run_batch", {
      calls: [
        { tool: "win_screenshot", args: { hwnd: open.hwnd, max_dim: 640 } },
        { tool: "win_tree", args: { hwnd: open.hwnd, max_elements: 60 } },
        { tool: "win_tree", args: { hwnd: open.hwnd, since: "latest", max_elements: 60 } },
      ],
    });
    const shotRes = shotBatch.results?.[0]?.result || {};
    const treeA = shotBatch.results?.[1]?.result || {};
    const treeB = shotBatch.results?.[2]?.result || {};
    check("run_batch inline screenshot image block + UIA CacheRequest fast tree", shotBatch.ok && shotBatch._images.length === 1 && !shotRes.base64 && typeof shotRes.scale === "number" && /^no change since/.test(String(treeB.markdown || "")), {
      ms: shotBatch.elapsed_ms,
      images: shotBatch._images.length,
      scale: shotRes.scale,
      capture_method: shotRes.capture_method,
      tree_ms: treeA.ms,
      diff_ms: treeB.ms,
      diff: String(treeB.markdown || "").slice(0, 40),
    });
    await A.call("win_act", { hwnd: open.hwnd, steps: [...bs, { action: "close", delay_ms: 0 }], observe_diff: false });
  }
  setTimeout(() => { try { fs.unlinkSync(tmp); } catch {} }, 2000);

  // 10b. UWP Calculator test (only on an interactive desktop where ApplicationFrameHost windows are visible).
  const fgCalc0 = await foreground();
  const interactiveDesktop = Boolean(fgCalc0 && fgCalc0 !== 0);
  if (interactiveDesktop && !process.argv.includes("--no-uwp")) {
    const batchCalc = await A.call("run_batch", {
      calls: [
        { tool: "win_open", args: { app: "calc", reuse_existing: false, max_elements: 40 } },
        { tool: "win_screenshot", args: { hwnd: "$0.hwnd", max_dim: 640 } },
      ],
    });
    const calc = batchCalc.results?.[0]?.result || {};
    const shot = batchCalc.results?.[1]?.result || {};
    check("run_batch $0.hwnd piping + UWP Calculator", batchCalc.ok && calc.ok && /calculator/i.test(calc.title || "") && batchCalc._images.length === 1 && !shot.base64, {
      ms: batchCalc.elapsed_ms, title: calc.title, focus_changed: calc.focus_changed, focus_restored: calc.focus_restored, tree_ms: calc.phases_ms?.tree_ms, error: batchCalc.error || calc.error,
    });
    await sleepMs(3500); // UWP apps activate themselves after their window appears; the server's guard hands focus back
    const fgCalc1 = await foreground();
    const fgWin = fgCalc0 === fgCalc1 ? null : ((await A.call("win_list", {})).windows || []).find((w) => w.hwnd === fgCalc1);
    check("Calculator open keeps focus (3.5s later)", calc.ok && fgCalc0 !== null && fgCalc0 === fgCalc1, { before: fgCalc0, after: fgCalc1, calc_hwnd: calc.hwnd, reported: calc.focus_changed, now_focused: fgWin ? `${fgWin.exe}: ${fgWin.title}` : undefined });
    if (calc.ok && calc.hwnd) {
      const cl = await A.call("win_act", { hwnd: calc.hwnd, steps: [{ action: "close" }], observe_diff: false });
      let gone = false;
      for (let i = 0; i < 15 && !gone; i++) {
        await sleepMs(150);
        const wl = await A.call("win_list", { app: "calc" });
        gone = wl.ok && !(wl.windows || []).some((w) => w.hwnd === calc.hwnd);
      }
      check("owned Calculator closes", cl.ok && gone, { error: cl.error });
    }
  } else {
    console.log("SKIP  UWP Calculator checks (non-interactive desktop / --no-uwp)");
  }
}

// 11. Cleanup: last session out closes the shared browser
await B.stop();
await A.stop();
await new Promise((res) => setTimeout(res, 1500));
const port = (() => { try { return Number(fs.readFileSync(path.join(PROFILE, "DevToolsActivePort"), "utf8").split(/\r?\n/)[0]); } catch { return 0; } })();
let alive = false;
if (port) { try { alive = (await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(800) })).ok; } catch {} }
check("browser closed after both sessions exit", !alive, { port });

fgProc.stdin.end();
const failed = results.filter((x) => !x.pass).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
