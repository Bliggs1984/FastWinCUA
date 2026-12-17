#!/usr/bin/env node
// win_act's after picture, on a real painted window (tests/fixtures/canvas-target.exe): an agent must be able to act,
// see the result in that same reply, and land its next click from that picture, without calling win_screenshot.
// Opens windows but takes no focus and never moves the real mouse.
// Usage: node tests/effect/after-image.mjs [--monitor DISPLAY2]
// Build the fixtures first: powershell -File tests/fixtures/build.ps1

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startMcp } from "../../scripts/lib/mcp-client.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const fixture = path.resolve(here, "..", "fixtures", "canvas-target.exe");
const monAt = process.argv.indexOf("--monitor");
const monitor = monAt >= 0 ? process.argv[monAt + 1] : undefined;
const tmp = path.join(os.tmpdir(), `fwc-after-${process.pid}.img`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
const check = (name, pass, detail = {}) => { if (!pass) failed++; console.log(`${pass ? "PASS" : "FAIL"}  ${name}  ${JSON.stringify(detail)}`); };

// Where the magenta target is in a reply's picture (its own pixels), as an agent would read it.
const picture = (r) => r.content.find((c) => c.type === "image");
function findTarget(r) {
  const img = picture(r);
  if (!img) return null;
  fs.writeFileSync(tmp, Buffer.from(img.data, "base64"));
  const m = /^(\d+) (\d+) (\d+)/.exec(execFileSync(fixture, ["--find", tmp], { encoding: "utf8" }));
  return m ? { x: +m[1], y: +m[2], n: +m[3] } : null;
}
const score = async (S, hwnd) => {
  const w = (await S.call("win_list", { app: "FWC Canvas" })).res.windows?.find((x) => x.hwnd === hwnd);
  return (/hits=(\d+) misses=(\d+)/.exec(w?.title || "") || []).slice(1).map(Number);
};
const click = (p, extra = {}) => ({ action: "click_bg", x: p.x, y: p.y, coord_space: "screenshot", ...extra });

const S = startMcp(path.resolve(here, "..", "..", "native", "fastwincua-mcp.mjs"));
const opened = [];
async function open(mode) {
  const r = (await S.call("win_open", { app: fixture, args: [mode], reuse_existing: false, wait_ms: 8000, ...(monitor ? { monitor } : {}) })).res;
  if (!r.hwnd) throw new Error(`fixture did not open: ${r.error}`);
  opened.push(r.hwnd);
  await sleep(400);
  return r;
}

try {
  await S.rpc("initialize", { protocolVersion: "2024-11-05" });
  const o = await open("still");
  const hwnd = o.hwnd;

  // 1. Act, see, click from the picture: every click after the first uses only the previous reply's picture.
  let r = await S.call("win_act", { hwnd, steps: [{ action: "click_bg", x: 5, y: 5 }] });
  check("a coordinate click returns one JPEG with its scale", r.images === 1 && picture(r).mimeType === "image/jpeg" && r.res.image?.width === 768 && !r.res.image.base64, { image: r.res.image });
  for (let i = 1; i <= 4; i++) {
    const t = findTarget(r);
    r = t ? await S.call("win_act", { hwnd, steps: [click(t)] }) : r;
    const [hits, misses] = await score(S, hwnd);
    check(`click ${i} picked from the after picture hits the 26 px target`, hits === i && misses === 1, { target: t, hits, misses });
  }

  // 2. Saving the result to a file must not change what the picture's coordinates mean.
  r = await S.call("run_batch", { calls: [{ tool: "win_act", args: { hwnd, steps: [click({ x: 400, y: 10 })] } }, { tool: "win_screenshot", args: { hwnd, out_file: tmp + ".png" } }] });
  const t2 = findTarget(r);
  if (t2) await S.call("win_act", { hwnd, steps: [click(t2)] });
  check("after a screenshot saved to a file, a click from the picture still hits", r.res.ok && r.images === 1 && (await score(S, hwnd))[0] === 5, { target: t2 });
  fs.rmSync(tmp + ".png", { force: true });

  // 3. After a win_screenshot the pictures keep that size, so coordinates from either one stay right.
  const shot = await S.call("win_screenshot", { hwnd, max_dim: 1000 });
  const old = findTarget(shot);
  r = await S.call("win_act", { hwnd, steps: [click({ x: 500, y: 20 })] });
  check("the after picture keeps the last win_screenshot's scale", Math.abs(r.res.image?.scale - shot.res.scale) < 0.001 && r.res.image.width === shot.res.width && !r.res.image.scale_changed, { shot: shot.res.scale, after: r.res.image?.scale });
  r = await S.call("win_act", { hwnd, steps: [click(old)] });
  check("coordinates from the older win_screenshot still hit", (await score(S, hwnd))[0] === 6, { target: old });

  // 4. A moved window refuses old coordinates and answers with a fresh picture to click from.
  await S.call("win_act", { hwnd, steps: [{ action: "set_frame", x: o.bounds?.x ?? (await S.call("win_list", { app: "FWC Canvas" })).res.windows[0].bounds.x, y: (await S.call("win_list", { app: "FWC Canvas" })).res.windows[0].bounds.y + 30, width: 900, height: 700 }], observe_image: false });
  r = await S.call("win_act", { hwnd, steps: [click({ x: 10, y: 300 })] });
  check("stale coordinates are refused with a fresh picture", r.isError && r.images === 1 && /moved\/resized/.test(r.res.error) && Boolean(r.res.image.scale_changed), { error: r.res.error, image: r.res.image });
  const t3 = findTarget(r);
  r = await S.call("win_act", { hwnd, steps: [click(t3 || { x: 1, y: 1 })] });
  check("a click from that fresh picture hits", (await score(S, hwnd))[0] === 7, { target: t3 });

  // 5. On request / off / batches.
  r = await S.call("win_act", { hwnd, steps: [click({ x: 300, y: 300 })], observe_image: false });
  check("observe_image:false sends none", r.images === 0 && !r.res.image);
  r = await S.call("win_act", { hwnd, steps: [{ action: "wait_stable" }], observe_image: true, observe_diff: false });
  check("observe_image:true works on a step that changes nothing, without the UIA diff", r.res.ok && r.images === 1, { image: r.res.image });
  r = await S.call("run_batch", { calls: [1, 2, 3].map(() => ({ tool: "win_act", args: { hwnd, steps: [click({ x: 300, y: 300 })] } })) });
  check("run_batch sends one picture, from its last look at the window", r.res.ok && r.images === 1 && Boolean(r.res.results[2].result.image) && !r.res.results[0].result.image, { images: r.images });

  // 6. A modal dialog is its own window: the picture shows it, and its coordinates click into it.
  r = await S.call("win_act", { hwnd, steps: [{ action: "right_click_bg", x: 300, y: 300, coord_space: "screenshot" }] });
  const d = r.res.image;
  check("a modal dialog is pictured instead of its disabled parent", d?.dialog_hwnd > 0 && d.title === "FWC Canvas Dialog" && (findTarget(r)?.n || 0) > 10000, { image: d });
  if (d?.dialog_hwnd) {
    const c = await S.call("win_act", { hwnd: d.dialog_hwnd, steps: [click({ x: 100, y: 100 }), { action: "close" }] });
    check("the dialog accepts coordinates from that picture", c.res.results?.[0]?.ok === true && c.res.ok, { error: c.res.error });
  }

  // 7. A window that never stops repainting still answers, promptly.
  // (Closed first: win_open reuses a window this agent already has open.)
  await S.call("win_act", { hwnd, steps: [{ action: "close" }] });
  await sleep(500);
  const a = await open("animate");
  r = await S.call("win_act", { hwnd: a.hwnd, steps: [{ action: "click_bg", x: 5, y: 5 }] });
  const ta = findTarget(r);
  check("a nonstop animation still returns a picture", r.images === 1 && ta, { still_changing: r.res.image?.still_changing, ms: Math.round(r.ms) });
  r = await S.call("win_act", { hwnd: a.hwnd, steps: [click(ta || { x: 1, y: 1 })] });
  const sa = await score(S, a.hwnd);
  check("and a click from it hits", sa[0] === 1, { target: ta, score: sa, error: r.res.error });
  check("opening took no focus", o.focus_changed === false && a.focus_changed === false);
} finally {
  for (const hwnd of opened) await S.call("win_act", { hwnd, steps: [{ action: "close" }] });
  await S.stop();
  fs.rmSync(tmp, { force: true });
}
console.log(failed ? `${failed} FAILED` : "ALL PASS");
process.exit(failed ? 1 : 0);
