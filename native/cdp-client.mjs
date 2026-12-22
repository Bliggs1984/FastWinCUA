/**
 * Zero-dependency Node 24 Chrome DevTools Protocol (CDP) client for FastWinCUA (web engine v2).
 *
 * Runs ONE isolated, signed-out Edge/Chrome profile (`.fastwincua-profile`), launched with our native
 * Win32 SW_SHOWNOACTIVATE launcher (`fastwincua-win.exe --launch-bg`). Its windows open where Windows puts them
 * (still without activation) and are never moved, unless web_open passes `monitor`: then the tab's window goes
 * into this agent's slot of that monitor's work area (lib/agent-display.mjs monitorSlice).
 * - Never uses the personal Edge profile. Refuses to run if Edge policy overrides the profile
 *   folder, or if Edge signs the isolated profile into a Microsoft account.
 * - Shared across MCP server processes: a second session attaches to the running browser via
 *   its DevToolsActivePort instead of racing a second launch. Each session works in its own tab,
 *   records a lease file, and takes a short directory lock around browser start and stop.
 * - Persistent CDP events: JS dialogs never wedge a tab, popups are adopted the moment they are
 *   created, file choosers and drags are intercepted so no OS dialog or OS drag ever starts.
 * - ~15-40 ms DOM reads, element actions, and JS extraction over localhost WebSocket.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { execFile, execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { isBlankOrNtp, isBrowserErrorUrl, localRankItems, localTriagePage, splitCandidateChunks } from "../lib/triage-local.mjs";
import { checkUploadPath } from "../lib/upload-guard.mjs";
import { given, KEY_MAP, MOD_ALT, MOD_CTRL, MOD_META, MOUSE_BUTTONS, parseModifiers, parseKeyChord, isClipboardChord } from "./cdp-keys.mjs";
import { pageSnapshot, pageState, pageLocate, pageFocus, pageEnsureCleared, pageSelect, pageFileInput, pageWait, pageScrollState, pageScrollBy, pageSuppressContextMenu, pageExpr } from "./cdp-page.mjs";
import { CdpSession } from "./cdp-session.mjs";

// A slice is {x, y, width, height} in virtual-screen px.
// A window counts as placed when it is not minimised and lies inside the slice (8 px slack). Containment, not
// centre: a window filling the whole frame has its centre on the slice boundary (swarm plan step 4).
const inFrame = (b, f) => Boolean(b && f && b.windowState !== "minimized" && b.left >= f.x - 8 && b.top >= f.y - 8 &&
  b.left + b.width <= f.x + f.width + 8 && b.top + b.height <= f.y + f.height + 8);

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const NATIVE_WIN_EXE = path.join(__dirname, "fastwincua-win.exe");
const DEFAULT_PROFILE_DIR = path.resolve(__dirname, "..", ".fastwincua-profile");
const EDGE_EXE = process.env.CUA_EDGE_EXE || "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";
const CHROME_EXE = "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
// Downloads from the isolated browser land here, never in the user's Downloads folder.
const DOWNLOAD_DIR = path.join(os.tmpdir(), "fastwincua-downloads");

const DIALOG_GRACE_MS = 150; // how long a CDP call may outlive a dialog opening before we stop waiting for it
const POPUP_YIELD_MS = 40; // micro-yield after a click/press so a popup or navigation start can be seen
const MOVE_ACK_MS = 300; // longest we wait for a pointer-move ack (a hidden tab acks only after 5 s)
const LOCK_STALE_MS = 10000;
const LOCK_BEAT_MS = 2000;
const MAX_ELEMENTS = 90;
const OBSERVE_ELEMENTS = 30;
const OBSERVE_TEXT_CHARS = 1200;
const OBSERVE_WAIT_MS = 2500;
const DIALOG_NOTE = "JavaScript dialog opened; resolve with web_act action:'dialog'";
const WEB_ACTIONS = "click, double_click, right_click, hover, drag, type, press, select, upload, scroll, dialog, wait_for, navigate, back, forward, reload";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// FASTWINCUA_FOCUS_DEBUG=1: the focus guard's decisions on stderr (never in results).
const focusDebug = process.env.FASTWINCUA_FOCUS_DEBUG === "1"
  ? (msg, data) => process.stderr.write(`[focus ${Math.round(performance.now())}] ${msg} ${JSON.stringify(data)}\n`)
  : () => {};
const sleepSync = (ms) => {
  try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } catch {}
};
const clamp = (v, lo, hi, dflt) => {
  const n = Number(v);
  return Math.min(hi, Math.max(lo, Number.isFinite(n) ? n : dflt));
};

function resolveBrowserExe() {
  if (fs.existsSync(EDGE_EXE)) return EDGE_EXE;
  if (fs.existsSync(CHROME_EXE)) return CHROME_EXE;
  throw new Error("Neither Microsoft Edge nor Google Chrome found in standard Program Files paths.");
}

function launchBg(exe, args) {
  return new Promise((resolve, reject) => {
    execFile(NATIVE_WIN_EXE, ["--launch-bg", exe, ...args], { windowsHide: true, timeout: 5000 }, (err, stdout, stderr) => {
      if (err) return reject(new Error(stderr || err.message));
      try {
        const res = JSON.parse(String(stdout || "").trim());
        if (!res.ok) reject(new Error(res.error || "launchBg failed"));
        else resolve(res);
      } catch {
        reject(new Error(`Invalid launchBg response: ${stdout}`));
      }
    });
  });
}

function killTree(pid) {
  if (!pid) return;
  try { execFileSync("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" }); } catch {}
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM"; // exists, but not ours to signal
  }
}

// Edge's UserDataDir policy silently overrides --user-data-dir, which would put automation in the personal profile.
let policyChecked = null;
function edgeProfilePolicyOverride() {
  if (policyChecked !== null) return policyChecked;
  policyChecked = "";
  for (const hive of ["HKLM", "HKCU"]) {
    try {
      const out = execFileSync("reg", ["query", `${hive}\\SOFTWARE\\Policies\\Microsoft\\Edge`, "/v", "UserDataDir"], {
        windowsHide: true,
        stdio: ["ignore", "pipe", "ignore"],
      }).toString();
      if (/UserDataDir/i.test(out)) policyChecked = `${hive} Edge policy UserDataDir`;
    } catch {}
  }
  return policyChecked;
}

// ---------------------------------------------------------------------------------------------
// Cross-process profile lock: an atomic mkdir, a heartbeat, and recovery from a dead or hung owner.
// ---------------------------------------------------------------------------------------------

function readLockOwner(lockDir) {
  try {
    const ownerFile = path.join(lockDir, "owner");
    const token = fs.readFileSync(ownerFile, "utf8");
    return { token, pid: Number(token.split(":")[0]), mtimeMs: Math.max(fs.statSync(ownerFile).mtimeMs, fs.statSync(lockDir).mtimeMs) };
  } catch {
    try { return { token: null, pid: null, mtimeMs: fs.statSync(lockDir).mtimeMs }; } catch { return null; }
  }
}

// Returns a release function, or null when the lock stayed busy for maxWaitMs.
async function acquireDirLock(lockDir, maxWaitMs) {
  const deadline = performance.now() + maxWaitMs;
  const token = `${process.pid}:${crypto.randomBytes(6).toString("hex")}`;
  for (;;) {
    try {
      fs.mkdirSync(lockDir);
      const ownerFile = path.join(lockDir, "owner");
      try { fs.writeFileSync(ownerFile, token); } catch {}
      // Heartbeat: a browser launch can hold the lock longer than the stale threshold.
      const beat = setInterval(() => { try { fs.writeFileSync(ownerFile, token); } catch {} }, LOCK_BEAT_MS);
      beat.unref();
      let released = false;
      return () => {
        if (released) return;
        released = true;
        clearInterval(beat);
        try {
          // Only remove a lock that is still ours (it may have been taken over as stale).
          if (readLockOwner(lockDir)?.token === token) fs.rmSync(lockDir, { recursive: true, force: true });
        } catch {}
      };
    } catch (err) {
      if (!["EEXIST", "EPERM", "EBUSY", "EACCES"].includes(err?.code)) throw err;
    }

    const owner = readLockOwner(lockDir);
    const dead = owner && owner.pid ? !pidAlive(owner.pid) : false;
    if (owner && (dead || Date.now() - owner.mtimeMs > LOCK_STALE_MS)) {
      // Take the stale lock away by renaming it (one winner), then check we did not grab a fresh one.
      const tomb = `${lockDir}.stale-${process.pid}-${crypto.randomBytes(3).toString("hex")}`;
      try {
        fs.renameSync(lockDir, tomb);
        const moved = readLockOwner(tomb);
        if (moved && moved.token !== owner.token) {
          try { fs.renameSync(tomb, lockDir); } catch { fs.rmSync(tomb, { recursive: true, force: true }); }
        } else {
          fs.rmSync(tomb, { recursive: true, force: true });
          continue; // retry mkdir straight away
        }
      } catch {}
    }
    if (performance.now() >= deadline) return null;
    await sleep(25);
  }
}
// Width/height of a JPEG from its SOF marker (to report the real screenshot scale).
function jpegSize(buf) {
  let i = 2;
  while (i + 9 < buf.length) {
    if (buf[i] !== 0xff) { i++; continue; }
    const marker = buf[i + 1];
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return { height: buf.readUInt16BE(i + 5), width: buf.readUInt16BE(i + 7) };
    }
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0xff) { i += marker === 0xff ? 1 : 2; continue; }
    i += 2 + buf.readUInt16BE(i + 2);
  }
  return null;
}

// --- Cursor overlay points (swarm plan step 5) ---
// One page read per tab (refreshed after a navigation, a frame resize or a park): the window's screen position and
// the viewport's offset inside it, in the browser's screen DIPs, sent as physical screen px (exact on a 100% agent
// monitor; the worker maps physical px into its own DPI space). Then every pointer step is pure math plus one
// fire-and-forget worker line.
export const OVERLAY_GEOM_EXPR = "({sx: screenX, sy: screenY, ow: outerWidth, oh: outerHeight, iw: innerWidth, ih: innerHeight})";

export function overlayGeom(m) {
  if (!m || ![m.sx, m.sy, m.ow, m.oh, m.iw, m.ih].every(Number.isFinite) || m.ow <= 0 || m.iw <= 0) return null;
  const side = Math.max(0, (m.ow - m.iw) / 2); // left/right frame (0 for a Win11 Chromium window)
  return { left: m.sx, top: m.sy, offX: side, offY: Math.max(0, m.oh - m.ih - side), zoom: 1 };
}

// A viewport CSS point -> screen px.
export function webScreenPoint(g, x, y) {
  if (!g || !Number.isFinite(x) || !Number.isFinite(y)) return null;
  return { x: Math.round(g.left + g.offX + x * g.zoom), y: Math.round(g.top + g.offY + y * g.zoom) };
}

// A CDP call could not finish (or must not start) because a JavaScript dialog holds the page.
class DialogOpenError extends Error {
  constructor(dialog, preexisting) {
    super(preexisting ? "Blocked by JS dialog" : "JavaScript dialog opened");
    this.dialog = dialog;
    this.preexisting = preexisting;
  }
}

export const STEP_METHODS = {
  click: "_stepClick",
  double_click: "_stepClick",
  right_click: "_stepClick",
  hover: "_stepHover",
  drag: "_stepDrag",
  type: "_stepType",
  press: "_stepPress",
  select: "_stepSelect",
  upload: "_stepUpload",
  scroll: "_stepScroll",
  dialog: "_stepDialog",
  wait_for: "_stepWaitFor",
  navigate: "_stepNavigate",
  back: "_stepHistory",
  forward: "_stepHistory",
  reload: "_stepHistory",
};
// Actions that can open a popup or start a navigation as their direct effect.
const POPUP_ACTIONS = new Set(["click", "double_click", "right_click", "press"]);

export class IsolatedBrowser {
  constructor({ profileDir = DEFAULT_PROFILE_DIR, winWorkerCall, winWorkerNotify = null, monitorSlice = null } = {}) {
    this.profileDir = profileDir;
    this.winWorkerCall = winWorkerCall; // optional persistent worker call (foreground checks)
    this.winWorkerNotify = winWorkerNotify; // optional fire-and-forget worker line (cursor overlay points)
    // (monitor) => { ok, frame } | { ok:false, code, error } (may be async): this agent's slice of a web_open
    // `monitor` (swarm plan step 4). fastwincua-mcp passes one that reads the worker's monitor list. Without it,
    // web_open refuses `monitor`.
    this.monitorSlice = monitorSlice;
    this.tabFrames = new Map(); // targetId -> the slice a web_open monitor put it in (its popups follow it there)
    this.sessionId = crypto.randomBytes(4).toString("hex"); // names this session's lease file
    this.port = null;
    this.browserPid = null;
    this.launchedByUs = false;
    this.ownTabs = new Set(); // CDP target ids this session created (never touch other sessions' tabs)
    this.tabs = new Map(); // tabId -> tab entry { id, session, pendingDialog, lastSnapshotId, ... }
    this.activeTabId = null;
    this.snapSeq = 0; // element snapshots are numbered w1, w2, ... across all of this session's tabs
    this.pendingPopups = []; // popups adopted from Target.targetCreated, not yet reported to the caller
    this.popupInfo = new Map(); // targetId -> the popup entry (its url is kept current)
    this.downloads = [];
    this._popupWaiters = new Set();
    this.userFg = null; // the user's foreground window, as last seen by the focus guard
    this.focusRestores = 0; // times the guard handed focus back
    this._focusWatch = null;
    this._browserProcPid = null;
    this._discovering = false; // Target.targetCreated events are flowing
    this._starting = null;
    this._browserSession = null;
    this._bsConnecting = null;
    this._signedIn = null; // { key: "<mtimeMs>:<size>", value }
  }

  get portFile() {
    return path.join(this.profileDir, "DevToolsActivePort");
  }

  get lockDir() {
    return path.join(this.profileDir, "fwc-lock");
  }

  get leaseDir() {
    return path.join(this.profileDir, "fwc-leases");
  }

  get leaseFile() {
    return path.join(this.leaseDir, `${process.pid}-${this.sessionId}.json`);
  }

  readPortFile() {
    try {
      const n = Number(fs.readFileSync(this.portFile, "utf8").trim().split(/\r?\n/)[0]);
      return Number.isInteger(n) && n > 0 ? n : null;
    } catch {
      return null;
    }
  }

  async probe(port) {
    if (!port) return false;
    try {
      const r = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(800) });
      return r.ok;
    } catch {
      return false;
    }
  }

  isAlive() {
    return this.probe(this.port);
  }

  // Signed-in check on the isolated profile's Local State (Edge implicitly signs new profiles into the Windows account).
  // A brand-new profile has no Local State yet (treated as signed out). A Local State we cannot read after three
  // tries is not trusted (fail closed). The answer is cached on the file's mtime + size, so the check that runs on
  // every entry point costs one stat.
  profileSignedIn() {
    const file = path.join(this.profileDir, "Local State");
    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt) sleepSync(25); // the browser rewrites this file: EBUSY / EACCES / a half-written read are transient
      let st;
      try {
        st = fs.statSync(file);
      } catch (err) {
        if (err?.code === "ENOENT") return false;
        continue;
      }
      const key = `${st.mtimeMs}:${st.size}`;
      if (this._signedIn?.key === key) return this._signedIn.value;
      try {
        const ls = JSON.parse(fs.readFileSync(file, "utf8"));
        const implicit = ls?.profiles?.edge_implicitly_signed_in;
        let value = Array.isArray(implicit) && implicit.length > 0;
        if (!value) {
          for (const info of Object.values(ls?.profile?.info_cache || {})) {
            if (info?.user_name || info?.gaia_id || info?.edge_account_cid) { value = true; break; }
          }
        }
        this._signedIn = { key, value };
        return value;
      } catch {}
    }
    return true;
  }

  assertSignedOut() {
    if (this.profileSignedIn()) {
      const msg =
        "Isolated browser profile is signed in to a Microsoft account, so it is no longer isolated. " +
        `Refusing to continue. Close it and delete ${this.profileDir}. For logged-in sites, use the user's own Edge (cua-driver fast_web_open) when the user asks for it.`;
      if (this.launchedByUs) this.shutdown({ force: true }).catch(() => {});
      throw new Error(msg);
    }
  }

  // --- Leases: which live sessions use this browser, and which tabs are theirs -------------------

  // Written to a temp file and renamed over the lease, so another session never reads half a JSON file.
  saveLease() {
    if (!this.port) return;
    const body = JSON.stringify({ pid: process.pid, port: this.port, ownTabs: [...this.ownTabs], updatedAt: Date.now() });
    const tmp = `${this.leaseFile}.tmp`;
    try {
      fs.mkdirSync(this.leaseDir, { recursive: true });
      fs.writeFileSync(tmp, body);
      for (let attempt = 0; ; attempt++) {
        try {
          fs.renameSync(tmp, this.leaseFile);
          break;
        } catch {
          // Windows refuses the swap while a scanner holds the old file. After two retries write in place: a
          // briefly partial lease still counts as a live session, a missing one would let our browser be closed.
          if (attempt >= 2) {
            fs.writeFileSync(this.leaseFile, body);
            try { fs.unlinkSync(tmp); } catch {}
            break;
          }
          sleepSync(5);
        }
      }
    } catch {}
  }

  dropLease() {
    try { fs.unlinkSync(this.leaseFile); } catch {}
    try { fs.unlinkSync(`${this.leaseFile}.tmp`); } catch {}
  }

  readLeases() {
    let names = [];
    try { names = fs.readdirSync(this.leaseDir); } catch {}
    const mine = path.basename(this.leaseFile);
    const out = [];
    for (const name of names) {
      const m = /^(\d+)-([0-9a-z]+)\.json$/i.exec(name);
      if (!m) continue;
      const file = path.join(this.leaseDir, name);
      let data = null;
      try { data = JSON.parse(fs.readFileSync(file, "utf8")); } catch {}
      const pid = Number(m[1]); // the file name carries the pid, so a half-written lease still counts
      out.push({
        file,
        pid,
        mine: name === mine,
        alive: pidAlive(pid),
        port: Number(data?.port) || null,
        ownTabs: Array.isArray(data?.ownTabs) ? data.ownTabs.map(String) : [],
      });
    }
    return out;
  }

  // Remove leases whose process is gone and close the tabs only they owned. Returns the closed tab ids.
  async reapDeadLeases(livePort) {
    const leases = this.readLeases();
    const liveTabs = new Set(this.ownTabs);
    for (const l of leases) if (l.alive) for (const id of l.ownTabs) liveTabs.add(id);
    const closed = [];
    for (const l of leases) {
      if (l.alive || l.mine) continue;
      if (livePort && l.port === livePort) {
        for (const id of l.ownTabs) if (!liveTabs.has(id)) closed.push(id);
      }
      try { fs.unlinkSync(l.file); } catch {}
    }
    // A session that died between writing and renaming its lease left only the temp file.
    try {
      for (const name of fs.readdirSync(this.leaseDir)) {
        const m = /^(\d+)-[0-9a-z]+\.json\.tmp$/i.exec(name);
        if (m && !pidAlive(Number(m[1]))) fs.unlinkSync(path.join(this.leaseDir, name));
      }
    } catch {}
    await Promise.all(closed.map((id) => fetch(`http://127.0.0.1:${livePort}/json/close/${id}`, { signal: AbortSignal.timeout(500) }).catch(() => {})));
    return closed;
  }

  ensureStarted() {
    if (!this._starting) this._starting = this._ensureStarted().finally(() => { this._starting = null; });
    return this._starting;
  }

  resetSessionState() {
    for (const [, entry] of this.tabs) entry.session.close();
    this.tabs.clear();
    this.ownTabs.clear();
    this.activeTabId = null;
    this.pendingPopups = [];
    this.popupInfo.clear();
    this._discovering = false;
    this._browserSession?.close();
    this._browserSession = null;
  }

  async _ensureStarted() {
    if (await this.isAlive()) return { started: false, port: this.port };
    if (this.port) this.resetSessionState(); // browser went away: our tabs went with it

    // Start, attach and stop are serialized across sessions: nobody closes the browser while we attach to it.
    fs.mkdirSync(this.profileDir, { recursive: true });
    const release = await acquireDirLock(this.lockDir, 20000);
    if (!release) {
      throw new Error("The isolated browser profile is locked by another session that is starting or closing the browser. Try again in a few seconds.");
    }
    try {
      return await this._startLocked();
    } finally {
      release();
    }
  }

  async _startLocked() {
    // Another MCP session may already run the isolated browser: attach instead of launching a second one.
    const existing = this.readPortFile();
    if (existing && (await this.probe(existing))) {
      this.port = existing;
      this.launchedByUs = false;
      this.assertSignedOut();
      this.saveLease(); // from here on, no other session's shutdown will close this browser
      await this.reapDeadLeases(existing).catch(() => {});
      return { started: false, attached: true, port: this.port };
    }

    const override = edgeProfilePolicyOverride();
    if (override) throw new Error(`Refusing to launch: ${override} would replace the isolated profile with another one.`);
    this.assertSignedOut(); // refuse before launching, not after

    const t0 = performance.now();
    const exe = resolveBrowserExe();
    const res = await launchBg(exe, [
      `--user-data-dir=${this.profileDir}`,
      "--remote-debugging-port=0",
      "--remote-debugging-address=127.0.0.1",
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-background-networking",
      "--disable-sync",
      "--disable-features=msImplicitSignin,msEdgeSignInPromo,Translate",
      "--disable-background-timer-throttling",
      "--disable-renderer-backgrounding",
      "--disable-backgrounding-occluded-windows",
      "--disable-smooth-scrolling", // wheel scrolls land at once, so the read after a scroll sees the final position
      "--mute-audio",
      "--disk-cache-size=52428800", // 50 MB: the profile lives in this folder and its page cache had grown to 250 MB
      // No startup window: a window shown at launch takes keyboard focus even with SW_SHOWNOACTIVATE or
      // minimized (measured). Each session instead opens its own window via CDP with background:true,
      // which measured zero focus change.
      "--no-startup-window",
    ]);
    this.browserPid = res.pid;

    // Wait until the port file names a port that actually answers (a stale file from a crashed run is ignored).
    const deadline = performance.now() + 7000;
    let port = null;
    while (performance.now() < deadline) {
      const p = this.readPortFile();
      if (p && (await this.probe(p))) {
        port = p;
        break;
      }
      await sleep(80);
    }
    if (!port) {
      killTree(this.browserPid);
      this.browserPid = null;
      throw new Error("Isolated browser did not publish a live DevTools port within 7s (launch cleaned up).");
    }
    this.port = port;
    this.launchedByUs = true;
    this.assertSignedOut();
    this.saveLease();
    await this.reapDeadLeases(null).catch(() => {}); // a fresh browser: dead sessions left only their lease files
    return { started: true, port: this.port, launch_ms: Math.round(performance.now() - t0) };
  }

  // --- Browser-level session: target discovery (popups) and downloads -----------------------------

  async browserSession() {
    if (this._browserSession?.ws?.readyState === WebSocket.OPEN) return this._browserSession;
    if (!this._bsConnecting) {
      this._bsConnecting = this._connectBrowserSession().finally(() => { this._bsConnecting = null; });
    }
    return this._bsConnecting;
  }

  async _connectBrowserSession() {
    const ver = await (await fetch(`http://127.0.0.1:${this.port}/json/version`)).json();
    const bs = new CdpSession(ver.webSocketDebuggerUrl);
    await bs.connect(3000);
    this._browserSession = bs;
    this._discovering = false;

    bs.on("Target.targetCreated", ({ targetInfo }) => this.adoptTarget(targetInfo));
    bs.on("Target.targetInfoChanged", ({ targetInfo }) => {
      if (!targetInfo) return;
      const known = this.popupInfo.get(targetInfo.targetId);
      if (known) known.url = targetInfo.url || known.url;
      else this.adoptTarget(targetInfo); // the opener can become known a moment after creation
    });
    bs.on("Target.targetDestroyed", ({ targetId }) => {
      this.popupInfo.delete(targetId);
      this.pendingPopups = this.pendingPopups.filter((p) => p.tab_id !== targetId);
    });
    bs.on("Browser.downloadWillBegin", (p) => {
      if (!this.ownTabs.has(p.frameId) && ![...this.tabs.values()].some((t) => t.frameId === p.frameId)) return; // another session's download
      this.downloads.push({ guid: p.guid, file: p.suggestedFilename || "", url: String(p.url || "").slice(0, 300), dir: DOWNLOAD_DIR, state: "inProgress" });
      if (this.downloads.length > 50) this.downloads.splice(0, this.downloads.length - 50);
    });
    bs.on("Browser.downloadProgress", (p) => {
      const d = this.downloads.find((x) => x.guid === p.guid);
      if (d) d.state = p.state;
    });

    await Promise.all([
      // Fires targetCreated for every existing target too, so popups opened before we connected are adopted.
      bs.send("Target.setDiscoverTargets", { discover: true }, 2000).then(() => { this._discovering = true; }).catch(() => {}),
      this.applyDownloadBehavior(bs),
    ]);
    return bs;
  }

  // The override belongs to the DevTools connection that set it and is dropped when any setter disconnects,
  // so it is re-sent (fire and forget) before work that could start a download.
  applyDownloadBehavior(bs = this._browserSession) {
    if (!bs || bs.ws?.readyState !== WebSocket.OPEN) return Promise.resolve();
    try { fs.mkdirSync(DOWNLOAD_DIR, { recursive: true }); } catch {}
    return bs.send("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: DOWNLOAD_DIR, eventsEnabled: true }, 2000).catch(() => {});
  }

  // Put a tab's window in `frame` through CDP (no activation) and report where it really is.
  // With no frame this does nothing and returns null: the window stays where Windows put it.
  async parkWindow(targetId, frame) {
    if (!frame) return null;
    this.tabFrames.set(targetId, frame);
    const bs = await this.browserSession();
    const { windowId, bounds } = await bs.send("Browser.getWindowForTarget", { targetId });
    if (inFrame(bounds, frame)) return { ok: true, bounds };
    if (bounds?.windowState && bounds.windowState !== "normal") {
      await bs.send("Browser.setWindowBounds", { windowId, bounds: { windowState: "normal" } });
    }
    await bs.send("Browser.setWindowBounds", {
      windowId,
      bounds: { left: frame.x, top: frame.y, width: frame.width, height: frame.height },
    });
    const moved = this.tabs.get(targetId);
    if (moved) moved.overlayGeom = null;
    const after = (await bs.send("Browser.getWindowBounds", { windowId })).bounds;
    return { ok: inFrame(after, frame), bounds: after };
  }

  // Every session tab gets its own background window (created in `frame` when web_open passed a monitor), so it is
  // always the visible tab of its window (input to a tab hidden behind another tab does not land) and opening
  // it never takes focus.
  async createOwnTab(frame = null) {
    const bs = await this.browserSession();
    const { targetId } = await bs.send("Target.createTarget", {
      url: "about:blank",
      newWindow: true,
      background: true,
      ...(frame ? { left: frame.x, top: frame.y, width: frame.width, height: frame.height } : {}),
    });
    this.ownTabs.add(targetId);
    this.saveLease();
    return targetId;
  }

  // Pages opened by one of our tabs (target=_blank, window.open) belong to this session too. Called from
  // Target.targetCreated the moment the page exists: it becomes ours, is moved into its opener's slice (when a
  // web_open monitor placed the opener) and queued for the caller.
  adoptTarget(info) {
    if (!info || info.type !== "page" || !info.openerId) return null;
    if (!this.ownTabs.has(info.openerId) || this.ownTabs.has(info.targetId)) return null;
    this.ownTabs.add(info.targetId);
    this.saveLease();
    const entry = { tab_id: info.targetId, url: info.url || "" };
    Object.defineProperty(entry, "parked", { value: this.parkWindow(info.targetId, this.tabFrames.get(info.openerId) || null).catch(() => {}), enumerable: false });
    // Which tab opened it: a batch only follows popups that descend from its own tab. Kept out of the JSON results.
    Object.defineProperty(entry, "openerId", { value: info.openerId || null, enumerable: false });
    this.popupInfo.set(info.targetId, entry);
    this.pendingPopups.push(entry);
    for (const wake of [...this._popupWaiters]) wake();
    this.watchFocus(); // a new foreground tab can make the browser activate its window
    return entry;
  }

  // --- Focus guard ----------------------------------------------------------------------------------
  // Measured: once the isolated browser has more than one window, Edge activates a window when a page opens a
  // new foreground tab in it (target=_blank, window.open). CDP cannot prevent that, so the guard hands keyboard
  // focus straight back to the window the user was in. It needs the native worker (winWorkerCall) and is a
  // no-op without it. Worker calls are capped: a busy worker must never stall a web action.

  async workerCall(cmd, params = {}, capMs = 800) {
    if (!this.winWorkerCall) return null;
    try {
      return await Promise.race([Promise.resolve(this.winWorkerCall(cmd, params)), sleep(capMs).then(() => null)]);
    } catch {
      return null;
    }
  }

  // Mark a pointer step's viewport point on this agent's cursor overlay. Never awaited, never throws: with no cached
  // geometry the point waits for one page read (started here, not awaited), and only the latest such point is sent.
  overlayPoint(tab, x, y) {
    try {
      if (!this.winWorkerNotify || !tab) return;
      if (tab.overlayGeom) {
        const p = webScreenPoint(tab.overlayGeom, x, y);
        if (p) this.winWorkerNotify("overlay_point", p);
        return;
      }
      tab.overlayPending = { x, y };
      if (tab.overlayGeomLoading) return;
      tab.overlayGeomLoading = true;
      this.tabSend(tab, "Runtime.evaluate", { expression: OVERLAY_GEOM_EXPR, returnByValue: true }, 1500)
        .then((r) => { tab.overlayGeom = overlayGeom(r?.result?.value); }, () => {})
        .finally(() => {
          tab.overlayGeomLoading = false;
          const p = tab.overlayPending;
          tab.overlayPending = null;
          if (p && tab.overlayGeom) this.overlayPoint(tab, p.x, p.y);
        });
    } catch {}
  }

  async foregroundHwnd() {
    const r = await this.workerCall("foreground");
    return r?.ok && r.hwnd ? r.hwnd : null;
  }

  // Swarm plan step 3: one foreground read with both fields. `hwnd` is the raw foreground (for "what is in front
  // now" comparisons); `baseline` reads another agent's burst target as that burst's baseline, so it is what
  // userFg, fg_before and fg_after store (focus is never "restored" to another agent's window).
  async foregroundPair() {
    const r = await this.workerCall("foreground");
    if (!r?.ok || !r.hwnd) return null;
    return { hwnd: r.hwnd, baseline: Number.isInteger(r.baseline_hwnd) && r.baseline_hwnd !== 0 ? r.baseline_hwnd : r.hwnd, idle_ms: r.idle_ms };
  }

  async baselineHwnd() {
    const f = await this.foregroundPair();
    return f ? f.baseline : null;
  }

  // The pid that owns the isolated browser's windows (also when another session launched it).
  async browserProcessId() {
    if (this._browserProcPid?.port === this.port) return this._browserProcPid.pid;
    const bs = await this.browserSession().catch(() => null);
    const r = bs ? await bs.send("SystemInfo.getProcessInfo", {}, 1500).catch(() => null) : null;
    const pid = (r?.processInfo || []).find((p) => p.type === "browser")?.id || (this.launchedByUs ? this.browserPid : null);
    if (pid) this._browserProcPid = { port: this.port, pid };
    return pid || null;
  }

  // Remember the user's foreground window; if one of OUR browser windows took the foreground since the last
  // look, give it back. Returns true when focus was handed back. Never touches a foreground the user chose:
  // restore_foreground only acts while the stealing window is still in front.
  // `prevArg`: the user's window to guard against (web_act passes its own before-sample, plan step 6); omitted,
  // the last one seen (userFg) is used, as the popup watcher between calls does.
  async guardFocus(prevArg) {
    if (!this.winWorkerCall) return false;
    const fg = await this.foregroundPair(); // the pre-restore sample
    const now = fg ? fg.hwnd : null;
    if (!now) return false;
    const prev = prevArg !== undefined ? prevArg : this.userFg;
    if (!prev || now === prev) {
      this.userFg = fg.baseline;
      this._userFgSeenAt = performance.now();
      return false;
    }
    const pid = await this.browserProcessId();
    const wl = pid ? await this.workerCall("list_windows", { pid, include_minimized: false }, 1500) : null;
    if (!Array.isArray(wl?.windows)) {
      // Cannot tell whether the new foreground is ours: keep the user's window (adopting `now` here would make
      // a browser window that stole focus "the user's", and it would never be handed back).
      focusDebug("guard: window list unavailable", { prev, now, pid, error: wl?.error });
      return false;
    }
    const ours = new Set(wl.windows.map((w) => w.hwnd));
    if (!ours.has(now) || ours.has(prev)) {
      focusDebug("guard: not ours, adopt", { prev, now, pid, ours: [...ours] });
      this.userFg = fg.baseline; // the user moved on by themselves (or is working inside the isolated browser)
      this._userFgSeenAt = performance.now();
      return false;
    }
    // min_idle_ms: with keyboard or mouse input in the last 200 ms the user may have clicked into the isolated
    // browser on purpose, so the worker leaves focus alone. userFg is kept, so a later look tries again.
    // lock_wait_ms: the worker waits for the shared pointer lock below this 1500 ms cap, else skips (swarm step 3).
    const r = await this.workerCall("restore_foreground", { hwnd: prev, expected: now, min_idle_ms: 200, lock_wait_ms: 1200 }, 1500);
    focusDebug("guard: restore", { prev, now, restored: r?.restored, reason: r?.reason || r?.error });
    if (r?.restored) return true;
    if (r && /live hwnd/.test(r.error || "")) this.userFg = null; // the user's window closed meanwhile
    return false;
  }

  // At the start of a web_open/web_act: the user's foreground, after handing back one our browser took between
  // calls. A foreground that changed between calls counts as the user's doing only if there was keyboard or
  // mouse input since we last saw the user's window in front; with none, the browser activated itself (seen
  // after a cold start: seconds later, outside any watch) and it is handed back here. Returns the
  // before-sample (null when unmeasurable).
  async startFocus() {
    if (!this.winWorkerCall) return null;
    const f = await this.foregroundPair();
    const now = f ? f.baseline : null;
    if (!now) return null;
    const sinceSeen = this._userFgSeenAt ? performance.now() - this._userFgSeenAt : null;
    if (this.userFg && now !== this.userFg && Number.isFinite(f.idle_ms) && sinceSeen !== null && f.idle_ms >= sinceSeen) {
      focusDebug("start: changed with no user input since", { userFg: this.userFg, now, idle_ms: f.idle_ms, since_seen_ms: Math.round(sinceSeen) });
      if (await this.guardFocus()) {
        this.focusRestores++;
        return (await this.baselineHwnd()) || this.userFg;
      }
    }
    this.userFg = now;
    this._userFgSeenAt = performance.now();
    return now;
  }

  // Not awaited: the browser can activate its window a while after the event that caused it (a popup target,
  // a navigation, and after a cold start up to seconds later), so look again for `ms`: often at first, then
  // every 150 ms. A second call extends a running watch instead of starting another. Each look is one
  // foreground probe (~0.2 ms); the browser's window list is read only when the foreground changed.
  watchFocus(ms = 1200) {
    if (!this.winWorkerCall) return;
    this._focusWatchUntil = Math.max(this._focusWatchUntil || 0, performance.now() + ms);
    if (this._focusWatch) return;
    this._focusWatch = (async () => {
      let wait = 0;
      while (performance.now() < this._focusWatchUntil) {
        if (wait) await sleep(wait);
        if (!this.port) return;
        if (await this.guardFocus()) this.focusRestores++;
        wait = wait ? Math.min(150, wait * 2) : 40;
      }
    })().catch(() => {}).finally(() => { this._focusWatch = null; });
  }

  // Fallback sweep with Target.getTargets, for when target events are not flowing (and once more on shutdown).
  // Returns the newly adopted ones; they are also queued like event-adopted popups.
  async adoptPopups() {
    if (!this.port || !this.ownTabs.size) return [];
    const adopted = [];
    const bs = await this.browserSession().catch(() => null);
    if (!bs) return adopted;
    for (let pass = 0; pass < 3; pass++) { // a popup can open its own popup
      const r = await bs.send("Target.getTargets", {}, 1000).catch(() => null);
      let added = false;
      for (const t of r?.targetInfos || []) {
        const entry = this.adoptTarget(t);
        if (entry) {
          adopted.push(entry);
          added = true;
        }
      }
      if (!added) break;
    }
    await Promise.all(adopted.map((p) => p.parked));
    return adopted;
  }

  // Popups adopted since the last call. `waitMs` is a micro-yield that ends as soon as one arrives.
  // With `accept`, only the popups it returns true for are taken (and waited for); the rest stay queued.
  async collectPopups({ waitMs = 0, accept = null } = {}) {
    const any = () => (accept ? this.pendingPopups.some(accept) : this.pendingPopups.length > 0);
    if (waitMs > 0) {
      const cap = performance.now() + waitMs;
      while (!any()) {
        const left = cap - performance.now();
        if (left <= 0) break;
        await new Promise((resolve) => {
          const done = () => {
            clearTimeout(timer);
            this._popupWaiters.delete(done);
            resolve();
          };
          const timer = setTimeout(done, left);
          this._popupWaiters.add(done);
        });
      }
    }
    if (!this._discovering && this.port && this.ownTabs.size) await this.adoptPopups().catch(() => {});
    if (!any()) return [];
    let got;
    if (accept) {
      got = [];
      const keep = [];
      for (const p of this.pendingPopups) (accept(p) ? got : keep).push(p);
      this.pendingPopups = keep;
    } else {
      got = this.pendingPopups.splice(0);
    }
    await Promise.all(got.map((p) => p.parked));
    return got.filter((p) => this.ownTabs.has(p.tab_id));
  }

  // --- Tab sessions ---------------------------------------------------------------------------------

  async getTabSession(tabId = null, opts = {}) {
    try {
      return await this._getTabSession(tabId, opts);
    } catch (err) {
      // The shared browser can close between our liveness check and use (another session exited last).
      // Retry once from a fresh start; a tab id from the dead browser cannot be recovered.
      if (tabId || (await this.isAlive())) throw err;
      return this._getTabSession(null, opts);
    }
  }

  async _getTabSession(tabId = null, { createNew = false, frame = null } = {}) {
    await this.ensureStarted();
    this.assertSignedOut(); // every entry point, not just web_open
    const list = await (await fetch(`http://127.0.0.1:${this.port}/json/list`)).json();
    const pages = new Map(list.filter((t) => t.type === "page" && t.webSocketDebuggerUrl).map((t) => [t.id, t]));
    let pruned = false;
    for (const id of [...this.ownTabs]) {
      if (!pages.has(id)) {
        this.ownTabs.delete(id);
        this.tabs.get(id)?.session.close();
        this.tabs.delete(id);
        this.popupInfo.delete(id);
        this.tabFrames.delete(id);
        pruned = true;
      }
    }
    if (pruned) {
      this.pendingPopups = this.pendingPopups.filter((p) => this.ownTabs.has(p.tab_id));
      // The active tab closed itself (a popup that finished): fall back to the tab used before it.
      if (this.activeTabId && !this.ownTabs.has(this.activeTabId)) {
        this.activeTabId = [...this.tabs.keys()].filter((id) => this.ownTabs.has(id)).at(-1) ?? null;
      }
      this.saveLease();
    }

    let id;
    if (tabId) {
      if (!this.ownTabs.has(tabId)) {
        throw new Error(`Unknown tab_id ${tabId}: it was closed or belongs to another session. Omit tab_id to use your current tab.`);
      }
      id = tabId;
    } else if (createNew || !this.activeTabId) {
      id = await this.createOwnTab(frame);
    } else {
      id = this.activeTabId;
    }

    const existing = this.tabs.get(id);
    if (existing?.session?.ws?.readyState === WebSocket.OPEN) {
      this.activeTabId = id;
      return existing;
    }

    let target = pages.get(id);
    if (!target) {
      const fresh = await (await fetch(`http://127.0.0.1:${this.port}/json/list`)).json();
      target = fresh.find((t) => t.id === id);
    }
    if (!target?.webSocketDebuggerUrl) throw new Error(`Tab ${id} has no debugger endpoint`);
    const session = new CdpSession(target.webSocketDebuggerUrl);
    await session.connect();
    const entry = {
      id,
      wsUrl: target.webSocketDebuggerUrl,
      session,
      frameId: id, // a page target's id is its main frame's id; corrected from Page.frameNavigated if it ever differs
      pendingDialog: null, // { type, message, defaultPrompt, url, openedAt } while a JS dialog is open
      dialogWatchers: new Set(),
      pendingFileChooser: null, // { backendNodeId, mode, openedAt } after an intercepted file chooser
      lastSnapshotId: null, // element refs are only valid for this snapshot
      loading: false,
      loadStarts: 0,
      navCount: 0,
      dragData: null,
      dragIntercept: false,
      fresh: false, // a popup we have not read yet
    };
    this.wireTab(entry);
    // No Runtime.enable: Runtime.evaluate works without it, and it is one less automation tell on the page.
    await Promise.all([
      session.send("Page.enable"),
      // Clicking an upload control raises Page.fileChooserOpened instead of an OS file dialog.
      session.send("Page.setInterceptFileChooserDialog", { enabled: true }).catch(() => {}),
    ]);
    this.tabs.set(id, entry);
    this.activeTabId = id;
    return entry;
  }

  // Persistent per-tab listeners: dialogs, file choosers, navigation state, intercepted drags.
  wireTab(tab) {
    const s = tab.session;
    s.on("Page.javascriptDialogOpening", (p) => {
      tab.pendingDialog = {
        type: p.type,
        message: String(p.message ?? "").slice(0, 500),
        defaultPrompt: p.defaultPrompt || "",
        url: p.url || "",
        openedAt: Date.now(),
      };
      for (const w of [...tab.dialogWatchers]) w();
    });
    s.on("Page.javascriptDialogClosed", () => { tab.pendingDialog = null; });
    s.on("Page.fileChooserOpened", (p) => {
      tab.pendingFileChooser = { backendNodeId: p.backendNodeId, mode: p.mode, openedAt: Date.now() };
    });
    s.on("Page.frameStartedLoading", (p) => {
      if (p.frameId === tab.frameId) {
        tab.loading = true;
        tab.loadStarts++;
      }
    });
    s.on("Page.frameStoppedLoading", (p) => { if (p.frameId === tab.frameId) tab.loading = false; });
    s.on("Page.loadEventFired", () => { tab.loading = false; });
    s.on("Page.frameNavigated", (p) => {
      if (!p.frame || p.frame.parentId) return;
      tab.frameId = p.frame.id;
      tab.navCount++;
      tab.lastSnapshotId = null; // a new document: every element ref from the old one is void
      tab.pendingFileChooser = null;
      tab.overlayGeom = null;
    });
    s.on("Page.frameResized", () => { tab.overlayGeom = null; });
    s.on("Page.navigatedWithinDocument", (p) => { if (p.frameId === tab.frameId) tab.navCount++; });
    s.on("Input.dragIntercepted", (p) => { tab.dragData = p.data; });
  }

  // Send a CDP command to a tab without ever sitting behind a JavaScript dialog.
  // - A dialog already open: the command is not sent at all (it would run later, after the dialog, by surprise).
  // - A dialog opens while we wait: give the call DIALOG_GRACE_MS to finish anyway, then stop waiting.
  // Either way a DialogOpenError carries the dialog. Page.handleJavaScriptDialog is the one call that bypasses this.
  tabSend(tab, method, params = {}, timeoutMs = 10000) {
    if (tab.pendingDialog) return Promise.reject(new DialogOpenError(tab.pendingDialog, true));
    const call = tab.session.send(method, params, timeoutMs);
    call.catch(() => {}); // if we stop waiting, its late result or timeout is nobody's problem
    return new Promise((resolve, reject) => {
      let timer = null;
      let settled = false;
      const finish = (fn, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        tab.dialogWatchers.delete(onDialog);
        fn(value);
      };
      const onDialog = () => {
        if (timer) return;
        timer = setTimeout(() => {
          timer = null;
          if (tab.pendingDialog) finish(reject, new DialogOpenError(tab.pendingDialog, false));
        }, DIALOG_GRACE_MS);
      };
      tab.dialogWatchers.add(onDialog);
      call.then((v) => finish(resolve, v), (e) => finish(reject, e));
    });
  }

  // Run one of the page* functions in the tab. Throws on a page-side exception or a blocking dialog.
  async pageCall(tab, fn, args = null, { timeoutMs = 10000, byValue = true } = {}) {
    const res = await this.tabSend(tab, "Runtime.evaluate", { expression: pageExpr(fn, args), returnByValue: byValue, awaitPromise: false }, timeoutMs);
    if (res?.exceptionDetails) {
      const d = res.exceptionDetails;
      throw new Error(String(d.exception?.description || d.text || "page script error").split("\n")[0]);
    }
    return byValue ? res?.result?.value : res?.result;
  }

  // Public entry points never throw for a dialog: they report it.
  async guard(fn) {
    try {
      return await fn();
    } catch (err) {
      if (err instanceof DialogOpenError) return { ok: false, error: "Blocked by JS dialog", dialog: err.dialog, note: DIALOG_NOTE };
      throw err;
    }
  }

  // Tabs that opened since the last call, outside any action that could report them (a delayed window.open).
  lateTabs(late) {
    return late?.length
      ? { new_tabs: late, new_tabs_note: "These tabs opened after your last call. They are not active: pass a tab_id to use one." }
      : {};
  }

  // Navigate and confirm the NEW document is the one being read: a marker set on the old document must be gone.
  async navigateConfirmed(tab, url, timeoutMs) {
    const mark = "fwc" + Math.random().toString(36).slice(2);
    try {
      await this.tabSend(tab, "Runtime.evaluate", { expression: `window.__fwcMark=${JSON.stringify(mark)};true` });
    } catch (err) {
      if (err instanceof DialogOpenError) throw err;
    }
    const loadPromise = tab.session.waitForEvent("Page.loadEventFired", timeoutMs);
    const nav = await this.tabSend(tab, "Page.navigate", { url });
    if (nav?.errorText) return { ok: false, error: `Navigation failed: ${nav.errorText}` };
    const sameDocument = !nav?.loaderId; // hash-only navigation keeps the document (and the marker)
    if (sameDocument) return { ok: true, mark: null, load_event: false }; // no load event will fire
    // A dialog raised while the page loads holds the load event back: stop waiting the moment it opens.
    const loaded = await new Promise((resolve) => {
      const onDialog = () => resolve(null);
      tab.dialogWatchers.add(onDialog);
      loadPromise.then((v) => {
        tab.dialogWatchers.delete(onDialog);
        resolve(v);
      });
    });
    return { ok: true, mark, load_event: Boolean(loaded) };
  }

  // Focus, as in act(): one sample before, one after any hand-back. Navigating an existing tab can make the
  // browser activate its window a moment AFTER the call returns (measured: 100-250 ms after a warm web_open,
  // and the window kept focus), so the popup watcher also runs after every open.
  async open(args = {}) {
    const restores0 = this.focusRestores;
    const fgBefore = await this.startFocus().catch(() => null);
    const res = await this.guard(() => this._open(args));
    if (fgBefore && (await this.guardFocus(fgBefore))) this.focusRestores++;
    const restored = this.focusRestores !== restores0;
    const fgAfter = await this.baselineHwnd().catch(() => null);
    this.watchFocus(res?.cold_browser_start ? 4000 : 1200); // a cold start activates later (seconds)
    if (res && typeof res === "object") Object.assign(res, { fg_before: fgBefore, fg_after: fgAfter }, restored ? { focus_restored: true } : {});
    return res;
  }

  async _open({ url, tab_id, new_tab = false, max_wait_ms = 6000, min_chars = 250, max_chars = 12000, include_links = false, include_elements = false, filter_goal, monitor = null } = {}) {
    const t0 = performance.now();
    const phases = {};
    max_wait_ms = Math.min(15000, Math.max(500, Number(max_wait_ms) || 6000));
    max_chars = Math.min(24000, Math.max(500, Number(max_chars) || 12000));
    if (!/^https?:\/\//i.test(String(url || ""))) return { ok: false, error: "web_open needs a full http(s) URL" };
    // `monitor`: this agent's slice of that monitor; an unknown monitor is refused before the browser starts.
    let slice = null;
    if (monitor != null && String(monitor).trim() !== "") {
      slice = this.monitorSlice ? await this.monitorSlice(monitor) : { ok: false, code: "monitors_unavailable", error: "monitor needs the native worker" };
      if (!slice?.ok) return { ok: false, code: slice?.code, error: slice?.error || "monitor could not be resolved" };
    }

    const startInfo = await this.ensureStarted();
    if (startInfo.started) phases.browser_launch_ms = startInfo.launch_ms;
    this.assertSignedOut();

    const late = await this.collectPopups();
    const tab = await this.getTabSession(tab_id, { createNew: new_tab, frame: slice?.frame || null });
    let placement = null;
    if (slice) {
      const tPark0 = performance.now();
      placement = await this.parkWindow(tab.id, slice.frame).catch((e) => ({ ok: false, error: e.message }));
      phases.park_ms = Math.round(performance.now() - tPark0);
    }
    this.applyDownloadBehavior(); // the URL may be a file
    const tNav0 = performance.now();
    const nav = await this.navigateConfirmed(tab, url, Math.min(max_wait_ms, 5000));
    if (!nav.ok) return { ok: false, error: nav.error, requested_url: url, tab_id: tab.id, phases_ms: phases };
    phases.navigate_ms = Math.round(performance.now() - tNav0);

    // Adaptive settle. A document whose load event fired and that reads "complete" with real text needs one
    // 60 ms confirmation poll. Anything else (still loading, or only min_chars so far) needs 2 stable polls at 120 ms.
    const tExtract0 = performance.now();
    const deadline = tExtract0 + Math.max(800, max_wait_ms - phases.navigate_ms);
    let snapshot = { url: "", title: "", text: "", links: [], stale: true, ready_state: "" };
    let lastLen = -1;
    let stable = 0;
    let polls = 0;
    while (performance.now() < deadline) {
      polls++;
      snapshot = await this.readDomSnapshot(tab, { max_chars, include_links, mark: nav.mark });
      if (snapshot.dialog) break;
      let fast = false;
      const complete = snapshot.ready_state === "complete";
      if (!snapshot.stale && !isBlankOrNtp(snapshot.text, snapshot.title) && (complete || snapshot.text.length >= min_chars)) {
        stable = Math.abs(snapshot.text.length - lastLen) < 80 ? stable + 1 : 0;
        lastLen = snapshot.text.length;
        fast = complete && (nav.load_event || !nav.mark);
        if (stable >= (fast ? 1 : 2)) break;
      }
      await sleep(fast ? 60 : 120);
    }
    phases.extract_ms = Math.round(performance.now() - tExtract0);
    phases.polls = polls;

    const base = { requested_url: url, tab_id: tab.id, phases_ms: phases, elapsed_ms: Math.round(performance.now() - t0), ...this.lateTabs(late) };
    if (snapshot.dialog) {
      return { ok: false, error: "Blocked by JS dialog", dialog: snapshot.dialog, note: DIALOG_NOTE, ...base };
    }
    if (snapshot.stale) {
      return { ok: false, error: "Navigation not confirmed: the tab still shows the previous document.", url: snapshot.url, ...base };
    }
    if (isBrowserErrorUrl(snapshot.url)) {
      return { ok: false, error: "Browser error page (site unreachable).", url: snapshot.url, title: snapshot.title, text: snapshot.text.slice(0, 500), ...base };
    }

    // The URL is the real document URL, so an https page that merely mentions ERR_... is content, not an error page.
    const triage = localTriagePage({ url: snapshot.url, title: snapshot.title, text: snapshot.text, ready_state: snapshot.ready_state, is_cdp: true });
    if (triage?.page_state === "error_page") {
      return { ok: false, error: "Page loaded but shows an error.", url: snapshot.url, title: snapshot.title, text: snapshot.text.slice(0, 500), triage, ...base };
    }

    if (include_elements) {
      // One more read on the settled page tags the elements, so the caller can act without a web_read turn.
      const full = await this.readDomSnapshot(tab, { max_chars, include_links, include_elements: true });
      if (!full.read_failed) snapshot = full;
      base.elapsed_ms = Math.round(performance.now() - t0);
    }
    const matches = filter_goal ? localRankItems({ goal: filter_goal, items: splitCandidateChunks(snapshot.text) }) : null;

    return {
      ok: true,
      cold_browser_start: Boolean(startInfo.started),
      ...base,
      url: snapshot.url,
      ready_state: snapshot.ready_state,
      title: snapshot.title,
      text_chars: snapshot.text_chars ?? snapshot.text.length,
      text: snapshot.text,
      ...(include_links ? { links: snapshot.links } : {}),
      ...(snapshot.elements ? { snapshot_id: snapshot.snapshot_id, element_count: snapshot.element_count, elements: snapshot.elements } : {}),
      triage,
      ...(matches ? { matches } : {}),
      ...(placement ? { placement_ok: placement.ok === true, ...(placement.ok ? {} : { warning: `Browser window did not land in its slot on ${slice.device}`, placement }) } : {}),
    };
  }

  // One evaluate: text, optional links, optional interactive elements (tagged with snapshot-scoped refs).
  // Never throws. A failed read is `{ read_failed: true, stale: true }`, with `dialog` when a JS dialog blocked it.
  async readDomSnapshot(tab, { max_chars = 12000, include_links = false, include_elements = false, mark = null, marker = true } = {}) {
    const snapId = include_elements ? `w${++this.snapSeq}` : null;
    const failed = { url: "", title: "", text: "", ready_state: "", stale: true, read_failed: true };
    try {
      const value = await this.pageCall(tab, pageSnapshot, {
        max_chars: Number(max_chars),
        include_links: Boolean(include_links),
        include_elements: Boolean(include_elements),
        mark,
        marker,
        snap_id: snapId,
        max_elements: MAX_ELEMENTS,
      });
      if (!value) return failed; // a failed read is never treated as a fresh page
      if (snapId && value.elements) tab.lastSnapshotId = snapId;
      return value;
    } catch (err) {
      if (err instanceof DialogOpenError) return { ...failed, dialog: err.dialog };
      return { ...failed, read_error: err.message };
    }
  }

  async read(args = {}) {
    return this.guard(() => this._read(args));
  }

  async _read({ tab_id, max_chars = 12000, include_links = false, include_elements = true, include_screenshot = false } = {}) {
    const t0 = performance.now();
    const late = await this.collectPopups();
    const tab = await this.getTabSession(tab_id);
    const snap = await this.readDomSnapshot(tab, { max_chars: Math.min(24000, Math.max(500, Number(max_chars) || 12000)), include_links, include_elements });
    if (snap.read_failed) {
      return {
        ok: false,
        error: snap.dialog ? "Blocked by JS dialog" : "Failed to read page DOM",
        dialog: snap.dialog || undefined,
        ...(snap.dialog ? { note: DIALOG_NOTE } : snap.read_error ? { detail: snap.read_error } : {}),
        elapsed_ms: Math.round(performance.now() - t0),
        tab_id: tab.id,
        ...this.lateTabs(late),
      };
    }
    const shot = include_screenshot ? await this.captureScreenshot(tab, snap.viewport) : {};
    return {
      ok: true,
      elapsed_ms: Math.round(performance.now() - t0),
      tab_id: tab.id,
      ...snap,
      ...shot,
      triage: localTriagePage({ url: snap.url, title: snap.title, text: snap.text, ready_state: snap.ready_state, is_cdp: true }),
      ...this.lateTabs(late),
    };
  }

  // JPEG of the viewport. On a scaled display it is captured at 1/devicePixelRatio, so one image pixel is one
  // CSS pixel and a point picked on the image is the x/y that web_act click takes. `screenshot_scale` reports
  // the real image-pixels-per-CSS-pixel ratio from the JPEG header.
  async captureScreenshot(tab, vp = {}) {
    const dpr = Number(vp.devicePixelRatio) || 1;
    const viewport = { width: vp.width, height: vp.height, devicePixelRatio: dpr };
    const base = { format: "jpeg", quality: 75 };
    try {
      let res = null;
      if (dpr !== 1 && vp.width > 0 && vp.height > 0) {
        const clip = { x: vp.scroll_x || 0, y: vp.scroll_y || 0, width: vp.width, height: vp.height, scale: 1 / dpr };
        res = await this.tabSend(tab, "Page.captureScreenshot", { ...base, clip }, 8000).catch((err) => {
          if (err instanceof DialogOpenError) throw err;
          return null;
        });
      }
      if (!res?.data) res = await this.tabSend(tab, "Page.captureScreenshot", base, 8000);
      const size = jpegSize(Buffer.from(res.data.slice(0, 65536), "base64"));
      return {
        screenshot_base64: res.data,
        screenshot_mime: "image/jpeg",
        ...(size ? { screenshot_width: size.width, screenshot_height: size.height, screenshot_scale: vp.width > 0 ? Number((size.width / vp.width).toFixed(3)) : undefined } : {}),
        viewport,
      };
    } catch (err) {
      if (err instanceof DialogOpenError) throw err;
      return { screenshot_error: err.message, viewport };
    }
  }

  // --- Targets ---------------------------------------------------------------------------------------

  // Which element (or point) a step names. `prefix` "to_" reads to_ref / to_index / ... for a drag destination.
  // Order: ref, index, text_match, selector, x/y. null and "" count as "not given": index:null is never index 0.
  targetOf(tab, step, prefix = "") {
    const ref = step[`${prefix}ref`];
    const index = step[`${prefix}index`];
    const text = step[`${prefix}text_match`];
    const selector = step[`${prefix}selector`];
    const x = step[`${prefix}x`];
    const y = step[`${prefix}y`];
    if (given(ref)) {
      const m = /^(w\d+):(\d+)$/.exec(String(ref).trim());
      if (!m) return { error: `invalid ${prefix}ref ${JSON.stringify(ref)} (expected something like "w3:12" from web_read elements)` };
      if (m[1] !== tab.lastSnapshotId) {
        const why = tab.lastSnapshotId
          ? `this tab's latest element snapshot is ${tab.lastSnapshotId}`
          : "this tab has no current element snapshot (the page navigated or the tab was reopened)";
        return { error: `stale ${prefix}ref "${m[0]}": ${why}. Use a ref from the latest web_read or observed.elements.` };
      }
      return { kind: "ref", ref: m[0], label: `${prefix}ref ${m[0]}` };
    }
    if (given(index)) {
      if (typeof index !== "number" || !Number.isInteger(index) || index < 0) {
        return { error: `invalid ${prefix}index ${JSON.stringify(index)} (needs a non-negative integer from web_read elements)` };
      }
      // A bare index means "element N of this tab's latest snapshot".
      return tab.lastSnapshotId
        ? { kind: "ref", ref: `${tab.lastSnapshotId}:${index}`, label: `${prefix}index ${index} (snapshot ${tab.lastSnapshotId})` }
        : { kind: "legacy_index", index, label: `${prefix}index ${index} (no element snapshot on this page yet: web_read first)` };
    }
    if (given(text)) return { kind: "text", text: String(text), label: `${prefix}text_match ${JSON.stringify(String(text))}` };
    if (given(selector)) return { kind: "selector", selector: String(selector), label: `${prefix}selector ${JSON.stringify(String(selector))}` };
    if (given(x) || given(y)) {
      if (!given(x) || !given(y) || !Number.isFinite(Number(x)) || !Number.isFinite(Number(y))) {
        return { error: `${prefix}x and ${prefix}y must both be numbers` };
      }
      return { kind: "point", x: Number(x), y: Number(y) };
    }
    return { kind: "none" };
  }

  // Resolve a step's target to a point in the top-level viewport: { x, y, topmost, covered_by }, { none } or { error }.
  async resolvePoint(io, step, { what, prefix = "", mode = "click", force = false, checkCover = true, scroll = "center" } = {}) {
    const t = this.targetOf(io.tab, step, prefix);
    if (t.error) return { error: `${what}: ${t.error}` };
    if (t.kind === "none") return { none: true };
    if (t.kind === "point") return { x: t.x, y: t.y, topmost: null };
    const loc = await io.page(pageLocate, { target: { ...t, mode }, scroll });
    if (!loc) return { error: `${what} target not found: ${t.label}` };
    if (loc.zero_size) return { error: `${what} target has no size (hidden or collapsed). web_read again and pick a visible element.` };
    if (checkCover && loc.topmost === false && !force) {
      return { error: `${what} target is covered by ${loc.covered_by || "another element"} (a banner or dialog?). Dismiss it first, or pass force:true.` };
    }
    return loc;
  }

  // --- web_act ---------------------------------------------------------------------------------------

  // Focus (plan step 6): one foreground sample before the call and one after it (after any hand-back), returned
  // as fg_before / fg_after. A missing sample is null, never an older one, so focus_changed is then unknown.
  // Calls that end early (bad steps, a dialog in the way) get the after-sample here.
  async act(args = {}) {
    const restores0 = this.focusRestores;
    const fgBefore = await this.startFocus().catch(() => null);
    const res = await this.guard(() => this._act({ ...args, fgBefore }));
    if (res && typeof res === "object" && !("fg_after" in res)) {
      res.fg_before = fgBefore;
      res.fg_after = await this.baselineHwnd().catch(() => null);
    }
    if (res && typeof res === "object" && this.focusRestores !== restores0) res.focus_restored = true;
    this.watchFocus(); // a navigation this call started can activate the window after it returns (see open())
    return res;
  }

  async _act({ tab_id, steps = [], observe = true, settle_ms, isCancelled, fgBefore = null } = {}) {
    const t0 = performance.now();
    if (!Array.isArray(steps)) return { ok: false, error: "web_act needs steps: an array of {action, ...}" };
    // True once the caller cancelled the request (the MCP layer passes this). Checked between steps and inside
    // waits, never in the middle of an input sequence.
    const cancelled = () => typeof isCancelled === "function" && Boolean(isCancelled());
    const late = await this.collectPopups();
    const firstTab = await this.getTabSession(tab_id);
    this.applyDownloadBehavior(); // a click may start a download
    const focusBefore = this.focusRestores;
    // Note where the user is before any input that could open a tab (for the popup watcher after this call).
    // Only noted here, never restored: a foreground that changed between calls is the user's own doing.
    if (fgBefore) this.userFg = fgBefore;
    const results = [];
    const opened = [];
    const downloadsBefore = new Set(this.downloads.map((d) => d.guid));
    const loadStartsBefore = firstTab.loadStarts;
    const navBefore = firstTab.navCount;
    // Tabs this batch may move into: its own tab, plus every popup that descends from it.
    const batchLineage = new Set([firstTab.id]);
    const inLineage = (p) => {
      if (!batchLineage.has(p.openerId)) return false;
      batchLineage.add(p.tab_id); // so a popup opened by this popup is followed too
      return true;
    };

    const io = {
      tab: firstTab,
      dialogHit: false,
      lastAction: null,
      isCancelled: cancelled,
      // A call that must complete (lookups, reads): throws DialogOpenError when a dialog is in the way.
      call: (method, params, timeoutMs) => this.tabSend(io.tab, method, params, timeoutMs),
      page: (fn, args, opts) => this.pageCall(io.tab, fn, args, opts),
      // Input the step delivers. A dialog opened BY the input is its result, not an error: the step ends there.
      input: async (method, params) => {
        if (io.dialogHit) return false;
        try {
          await this.tabSend(io.tab, method, params);
          return true;
        } catch (err) {
          if (err instanceof DialogOpenError && !err.preexisting) {
            io.dialogHit = true;
            return false;
          }
          throw err;
        }
      },
      // A pointer move is delivered on the page's next frame, and a tab hidden behind another tab of its window
      // has no frames: the ack then takes 5 s (measured). Stop waiting after MOVE_ACK_MS; the move stays queued
      // in order, and the press that follows flushes it. Returns false when the wait was cut short.
      move: async (params) => {
        if (io.dialogHit) return false;
        this.overlayPoint(io.tab, params.x, params.y); // click, hover, drag stroke, type-at-point (swarm plan step 5)
        const sent = this.tabSend(io.tab, "Input.dispatchMouseEvent", { type: "mouseMoved", ...params }).then(() => "ok", (err) => err);
        const r = await Promise.race([sent, sleep(MOVE_ACK_MS).then(() => "slow")]);
        if (r instanceof DialogOpenError && !r.preexisting) {
          io.dialogHit = true;
          return false;
        }
        if (r instanceof Error) throw r;
        return r === "ok";
      },
      // Move on to a tab one of our actions just opened. Returns the popup, or null. A popup that some other
      // tab opened meanwhile is not ours to follow: it stays queued and the next call reports it under new_tabs.
      followPopups: async (waitMs = 0) => {
        const pops = await this.collectPopups({ waitMs, accept: inLineage });
        let followed = null;
        for (const p of pops) {
          try {
            const next = await this.getTabSession(p.tab_id);
            next.fresh = true;
            io.tab = next;
            opened.push(p);
            followed = p;
          } catch {} // it already closed again: stay where we are
        }
        this.activeTabId = io.tab.id;
        return followed;
      },
    };

    const finish = async (ok, error, stop = false) => {
      // A cancelled batch reports at once: no settle wait, no popup follow, no observe read. What already
      // happened (results, opened tab, dialog, downloads) is still reported, and focus is still guarded.
      stop = stop || cancelled();
      if (!stop) {
        // Give a navigation our own actions started a moment to load, then look for a late popup.
        if (io.tab.loadStarts !== loadStartsBefore || io.tab !== firstTab) {
          const cap = performance.now() + clamp(settle_ms, 0, 8000, OBSERVE_WAIT_MS);
          while (io.tab.loading && !io.tab.pendingDialog && performance.now() < cap && !cancelled()) await sleep(15);
        }
        await io.followPopups().catch(() => {});
        stop = cancelled();
      }
      const tab = io.tab;
      const dialog = tab.pendingDialog;
      let observed;
      if (!stop && observe !== false && !dialog) {
        observed = await this.observeTab(tab).catch(() => undefined);
        if (cancelled()) {
          stop = true;
          observed = undefined;
        }
      }
      const last = opened[opened.length - 1];
      if (last && observed?.url && tab.id === last.tab_id) last.url = observed.url;
      const downloads = this.downloads.filter((d) => !downloadsBefore.has(d.guid)).map(({ guid, ...d }) => d);
      // This call's guard compares with this call's own before-sample; without one, focus is left alone.
      if (fgBefore && (await this.guardFocus(fgBefore))) this.focusRestores++;
      const fgAfter = await this.baselineHwnd().catch(() => null); // read once, after any hand-back
      if (stop && !error) error = `Cancelled after ${results.length} of ${steps.length} step(s) ran; the page was not observed`;
      return {
        ok: ok && !stop,
        ...(stop ? { cancelled: true } : {}),
        ...(error ? { error } : {}),
        elapsed_ms: Math.round(performance.now() - t0),
        tab_id: firstTab.id,
        ...(tab.id !== firstTab.id ? { active_tab_id: tab.id } : {}),
        results,
        ...(results.length < steps.length ? { steps_total: steps.length } : {}),
        ...(last ? { opened_tab: last, note: "A new tab opened and is now your active tab; pass the old tab_id to go back." } : {}),
        ...(dialog ? { dialog, [last ? "dialog_note" : "note"]: DIALOG_NOTE } : {}),
        ...(firstTab.navCount !== navBefore || tab !== firstTab ? { navigated: true } : {}),
        ...(downloads.length ? { downloads } : {}),
        ...(this.focusRestores !== focusBefore ? { focus_restored: true } : {}),
        ...(observed ? { observed } : {}),
        ...this.lateTabs(late),
        fg_before: fgBefore,
        fg_after: fgAfter,
      };
    };

    for (let i = 0; i < steps.length; i++) {
      if (cancelled()) return finish(false, `Cancelled before step ${i + 1}`, true);
      const step = steps[i] && typeof steps[i] === "object" ? steps[i] : {};
      const action = String(step.action || "").toLowerCase().replace(/[-\s]/g, "_");
      const method = STEP_METHODS[action];
      if (!method) return finish(false, `Unknown web_act action: ${action || "(none)"}. Use ${WEB_ACTIONS}.`);
      if (io.tab.pendingDialog && action !== "dialog") {
        const d = io.tab.pendingDialog;
        return finish(false, `A JavaScript ${d.type} dialog is open ("${d.message.slice(0, 80)}"), so ${action} cannot run. Resolve it first with {action:'dialog', decision:'accept'|'dismiss'}.`);
      }

      io.dialogHit = false;
      const tStep = Date.now();
      let res;
      try {
        res = await this[method](io, step, action);
      } catch (err) {
        if (err instanceof DialogOpenError) {
          return finish(false, `${action}: a JavaScript ${err.dialog?.type || ""} dialog ${err.preexisting ? "is open" : "opened before the step finished"}. Resolve it with {action:'dialog', decision:'accept'|'dismiss'}.`);
        }
        return finish(false, `${action}: ${err.message}`);
      }
      if (res?.cancelled) return finish(false, `Cancelled during step ${i + 1} (${action})`, true);
      if (res?.error) return finish(false, res.error);
      const entry = { action, ok: true, ...res };
      results.push(entry);
      io.lastAction = action;

      // A click or key press may have opened a tab: it was adopted the moment it was created. The micro-yield
      // also lets a navigation start or a file chooser be seen. Later steps in this batch run in the new tab.
      const popup = await io.followPopups(POPUP_ACTIONS.has(action) && !io.dialogHit ? POPUP_YIELD_MS : 0);
      if (popup) entry.opened_tab = popup.tab_id;
      const fc = io.tab.pendingFileChooser;
      if (fc && fc.openedAt >= tStep && action !== "upload") {
        entry.file_chooser = "A file chooser was intercepted (no OS dialog). Follow with {action:'upload', files:[...]}.";
      }

      const d = io.tab.pendingDialog;
      if (d) {
        if (action !== "dialog" || d.openedAt >= tStep) entry.dialog_opened = { type: d.type, message: d.message.slice(0, 200) };
        const next = steps[i + 1];
        const nextIsDialog = next && String(next.action || "").toLowerCase() === "dialog";
        if (nextIsDialog) continue;
        if (i === steps.length - 1) break; // everything asked for was delivered; the dialog is reported with ok:true
        return finish(false, `A JavaScript ${d.type} dialog opened after step ${i + 1} (${action}), so the remaining ${steps.length - i - 1} step(s) did not run. Put {action:'dialog', decision:'accept'|'dismiss'} right after that step.`);
      }
      if (step.delay_ms) await sleep(clamp(step.delay_ms, 0, 2000, 0));
    }
    return finish(true);
  }

  // The turn-eliminating read after web_act: what the page looks like now, compactly.
  async observeTab(tab) {
    if (tab.fresh) {
      // A popup we just followed: let it get past about:blank before describing it.
      const cap = performance.now() + 1500;
      while (performance.now() < cap && !tab.pendingDialog) {
        const st = await this.pageCall(tab, pageState).catch(() => null);
        if (st && st.ready_state === "complete" && st.url && st.url !== "about:blank") break;
        await sleep(40);
      }
      tab.fresh = false;
    }
    if (tab.pendingDialog) return undefined;
    const snap = await this.readDomSnapshot(tab, { max_chars: OBSERVE_TEXT_CHARS, include_elements: true, marker: false });
    if (snap.read_failed) return undefined;
    return {
      url: snap.url,
      title: snap.title,
      ready_state: snap.ready_state,
      snapshot_id: snap.snapshot_id,
      text_chars: snap.text_chars,
      text_preview: snap.text,
      element_count: snap.element_count,
      elements: (snap.elements || []).slice(0, OBSERVE_ELEMENTS), // in-viewport elements come first
      ...(tab.loading ? { loading: true } : {}),
    };
  }

  async dispatchKey(io, { mods, k }) {
    const text = mods & (MOD_ALT | MOD_CTRL | MOD_META) ? undefined : k.text; // a chord is a command, not typing
    // No nativeVirtualKeyCode, on purpose. With it Chromium builds a native key event and, once the browser
    // window holds internal focus (measured: after any JS dialog), runs an unhandled chord as a real browser
    // shortcut: Ctrl+T opened a tab, Ctrl+U a view-source tab, Alt+Left went back; Ctrl+S/Ctrl+P would open OS
    // dialogs. Without it the key reaches the page (handlers and editing defaults work) and stops there.
    const common = { key: k.key, code: k.code, windowsVirtualKeyCode: k.vk, ...(mods ? { modifiers: mods } : {}) };
    await io.input("Input.dispatchKeyEvent", { type: text ? "keyDown" : "rawKeyDown", ...common, ...(text ? { text, unmodifiedText: text } : {}) });
    await io.input("Input.dispatchKeyEvent", { type: "keyUp", ...common });
  }

  async mouseClick(io, x, y, { button = "left", count = 1, mods = 0 } = {}) {
    const m = mods ? { modifiers: mods } : {};
    await io.move({ x, y, ...m });
    for (let n = 1; n <= count; n++) {
      await io.input("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button, buttons: MOUSE_BUTTONS[button], clickCount: n, ...m });
      await io.input("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button, buttons: 0, clickCount: n, ...m });
    }
  }

  // click / double_click / right_click
  async _stepClick(io, step, action) {
    const button = action === "right_click" ? "right" : String(step.button || "left").toLowerCase();
    if (!MOUSE_BUTTONS[button]) return { error: `${action}: button must be "left", "right" or "middle"` };
    const count = action === "double_click" ? 2 : Math.trunc(clamp(step.click_count, 1, 3, 1));
    const { mods, error } = parseModifiers(step.modifiers);
    if (error) return { error: `${action}: ${error}` };

    const loc = await this.resolvePoint(io, step, { what: action, force: Boolean(step.force) });
    if (loc.error) return loc;
    if (loc.none) return { error: `${action} needs ref or index (from web_read), text_match, selector, or x/y` };
    const { x, y } = loc;
    if (button === "right") {
      await io.page(pageSuppressContextMenu).catch((err) => {
        if (err instanceof DialogOpenError) throw err;
      });
    }
    await this.mouseClick(io, x, y, { button, count, mods });
    return {
      x: Math.round(x),
      y: Math.round(y),
      ...(button !== "left" ? { button } : {}),
      ...(count > 1 ? { click_count: count } : {}),
      ...(loc.topmost === false ? { warning: "clicked with force:true while another element covered the target" } : {}),
    };
  }

  async _stepHover(io, step) {
    const loc = await this.resolvePoint(io, step, { what: "hover", checkCover: false });
    if (loc.error) return loc;
    if (loc.none) return { error: "hover needs ref or index (from web_read), text_match, selector, or x/y" };
    const acked = await io.move({ x: loc.x, y: loc.y });
    return {
      x: Math.round(loc.x),
      y: Math.round(loc.y),
      ...(acked || io.dialogHit ? {} : { warning: "the page has not processed the pointer move yet (is this tab hidden behind another tab of its window?)" }),
    };
  }

  // Mouse drag from a source to a destination. Drags are intercepted first, so an HTML5 drag never becomes a
  // real OS drag-and-drop session (which would capture the user's cursor): it is finished with CDP drag events.
  async _stepDrag(io, step) {
    const tab = io.tab;
    const needs = "drag needs a source (ref, index, text_match, selector or x/y) and a destination (to_ref, to_index, to_text_match, to_selector or to_x/to_y)";
    let from = await this.resolvePoint(io, step, { what: "drag", force: Boolean(step.force) });
    if (from.error) return from;
    if (from.none) return { error: needs };
    const to = await this.resolvePoint(io, step, { what: "drag destination", prefix: "to_", checkCover: false, scroll: "nearest" });
    if (to.error) return to;
    if (to.none) return { error: needs };
    // Bringing the destination into view may have moved the source: read its position again, without scrolling.
    const src = this.targetOf(tab, step);
    if (src.kind !== "point") {
      const again = await io.page(pageLocate, { target: { ...src, mode: "click" }, scroll: false });
      if (!again || again.zero_size) return { error: "drag: the source moved out of reach while the destination was scrolled into view" };
      // That scroll can also slide the source under a sticky header or banner: the press would land on the cover.
      if (again.topmost === false && !step.force) {
        return { error: `drag: the source is covered by ${again.covered_by || "another element"} now that the destination is scrolled into view (a banner or sticky header?). Dismiss it first, or pass force:true.` };
      }
      from = again;
    }

    if (!tab.dragIntercept) {
      try {
        await io.call("Input.setInterceptDrags", { enabled: true });
        tab.dragIntercept = true;
      } catch (err) {
        if (err instanceof DialogOpenError) throw err;
        return { error: `drag refused: this browser cannot intercept drags (${err.message}), and an OS-level drag would take over the real cursor.` };
      }
    }

    tab.dragData = null;
    let pressed = false;
    let html5 = false;
    const drag = (type, x, y) => {
      this.overlayPoint(tab, x, y);
      return io.input("Input.dispatchDragEvent", { type, x, y, data: tab.dragData });
    };
    try {
      await io.move({ x: from.x, y: from.y });
      pressed = await io.input("Input.dispatchMouseEvent", { type: "mousePressed", x: from.x, y: from.y, button: "left", buttons: 1, clickCount: 1 });
      const STEPS = 6;
      for (let n = 1; n <= STEPS; n++) {
        const x = from.x + ((to.x - from.x) * n) / STEPS;
        const y = from.y + ((to.y - from.y) * n) / STEPS;
        if (!html5 && tab.dragData) {
          html5 = true;
          await drag("dragEnter", x, y);
        }
        if (html5) await drag("dragOver", x, y);
        else await io.move({ x, y, button: "left", buttons: 1 });
        await sleep(8);
      }
      if (!html5 && from.draggable) {
        // A draggable source reports its drag a beat after the pointer starts moving.
        const cap = performance.now() + 150;
        while (!tab.dragData && !io.dialogHit && performance.now() < cap) await sleep(10);
        if (tab.dragData) {
          html5 = true;
          await drag("dragEnter", to.x, to.y);
          await drag("dragOver", to.x, to.y);
        }
      }
      if (html5) await drag("drop", to.x, to.y);
      await io.input("Input.dispatchMouseEvent", { type: "mouseReleased", x: to.x, y: to.y, button: "left", buttons: 0, clickCount: 1 });
      pressed = false;
    } finally {
      // Never leave the button held if something failed half-way.
      if (pressed && !tab.pendingDialog) {
        tab.session.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: to.x, y: to.y, button: "left", buttons: 0, clickCount: 1 }, 2000).catch(() => {});
      }
      tab.dragData = null;
    }
    return {
      from: { x: Math.round(from.x), y: Math.round(from.y) },
      to: { x: Math.round(to.x), y: Math.round(to.y) },
      ...(html5 ? { html5_drag: true } : {}),
    };
  }

  async _stepType(io, step) {
    const text = String(step.text ?? "");
    const t = this.targetOf(io.tab, step);
    if (t.error) return { error: `type: ${t.error}` };
    let target = null;
    if (t.kind === "point") await this.mouseClick(io, t.x, t.y); // click the spot, then type into what took focus
    else if (t.kind !== "none") target = { ...t, mode: "edit" };

    let f = await io.page(pageFocus, { target });
    if (f?.status === "missing") return { error: `type target not found: ${t.label}` };
    if (f?.status === "unfocused") {
      // focus() did not take (a custom editor or wrapper): a real click on it usually does.
      const loc = await io.page(pageLocate, { target, scroll: "center" });
      if (loc && !loc.zero_size) {
        // Same guard as click: a click on a covered target lands on whatever covers it.
        if (loc.topmost === false && !step.force) {
          return { error: `type target is covered by ${loc.covered_by || "another element"} (a banner or dialog?). Dismiss it first, or pass force:true.` };
        }
        await this.mouseClick(io, loc.x, loc.y);
        // The click must have focused the target itself. Checked before any key is sent, so Ctrl+A + Backspace
        // and the text can never land in a different field.
        f = await io.page(pageFocus, { target, after_click: true });
        if (f?.status === "missing") return { error: `type: the target (${t.label}) disappeared when it was clicked. Nothing was typed.` };
        if (f?.status !== "ok") {
          return { error: `type: clicking the target (${t.label}) did not focus it (focus is on ${f?.focused ? `<${f.focused}>` : "nothing"}). Nothing was typed. Target the real input, or pass x/y to click a spot and type into whatever takes focus.` };
        }
      }
    }
    if (f?.status !== "ok") return { error: "type: no focused input. Pass selector, index (from web_read) or text_match." };
    if (Number.isFinite(f.cx) && Number.isFinite(f.cy)) this.overlayPoint(io.tab, f.cx, f.cy);

    let cleared;
    if (step.clear && f.has_content) {
      // Real Ctrl+A + Backspace key events, so React/Vue controlled inputs see the field empty.
      await this.dispatchKey(io, { mods: MOD_CTRL, k: { key: "a", code: "KeyA", vk: 65 } });
      if (!io.dialogHit && target) {
        const afterSelAll = await io.page(pageFocus, { target, after_click: true });
        if (afterSelAll?.status !== "ok") {
          return { error: `type: selecting text in (${t.label}) moved focus elsewhere (${afterSelAll?.focused ? `<${afterSelAll.focused}>` : "nothing"}). Stopped before clearing.` };
        }
      }
      await this.dispatchKey(io, { mods: 0, k: KEY_MAP.backspace });
      if (!io.dialogHit) {
        // Re-verify focus stayed on the target after Backspace (a keydown handler may have moved focus).
        if (target) {
          const afterClear = await io.page(pageFocus, { target, after_click: true });
          if (afterClear?.status !== "ok") {
            return { error: `type: clearing the target (${t.label}) moved focus elsewhere (${afterClear?.focused ? `<${afterClear.focused}>` : "nothing"}). Stopped before typing.` };
          }
        }
        cleared = await io.page(pageEnsureCleared);
        if (!io.dialogHit && target && cleared && cleared !== "keys") {
          const afterFallbackClear = await io.page(pageFocus, { target, after_click: true });
          if (afterFallbackClear?.status !== "ok") {
            return { error: `type: clearing the target (${t.label}) moved focus elsewhere (${afterFallbackClear?.focused ? `<${afterFallbackClear.focused}>` : "nothing"}). Stopped before typing.` };
          }
        }
      }
    }
    await io.input("Input.insertText", { text });
    return {
      chars: text.length,
      ...(cleared && cleared !== "keys" ? { cleared_via: cleared } : {}),
      ...(f.editable ? {} : { warning: `the focused element <${f.tag}> does not look editable; the text may not have landed` }),
    };
  }

  async _stepPress(io, step) {
    const chord = parseKeyChord(step.key ?? "Enter");
    if (chord.error) return { error: chord.error };
    if (isClipboardChord(chord) && step.allow_clipboard !== true) {
      return { error: `press ${chord.label} refused: it would read or overwrite the user's real system clipboard. Use action:'type' (or web_eval) instead, or pass allow_clipboard:true.` };
    }
    await this.dispatchKey(io, chord);
    return { key: chord.label };
  }

  async _stepSelect(io, step) {
    const value = given(step.value) ? String(step.value) : null;
    const label = given(step.label) ? String(step.label) : value === null && given(step.text) ? String(step.text) : null;
    if (value === null && label === null) return { error: "select needs value or label (the option to choose)" };
    const t = this.targetOf(io.tab, step);
    if (t.error) return { error: `select: ${t.error}` };
    if (t.kind === "none" || t.kind === "point") return { error: "select needs the <select> element: ref or index (from web_read), text_match, or selector" };
    const r = await io.page(pageSelect, { target: { ...t, mode: "select" }, value, label, add: Boolean(step.add) });
    if (r?.status === "missing") return { error: `select target not found: ${t.label}` };
    if (r?.error) return { error: `select: ${r.error}${r.options ? `. Options: ${r.options.join(" | ")}` : ""}` };
    return { value: r.value, label: r.label };
  }

  // Put files into an <input type=file> through CDP. No OS file dialog is ever shown.
  async _stepUpload(io, step) {
    const tab = io.tab;
    const asked = Array.isArray(step.files) ? step.files.map(String) : typeof step.files === "string" && step.files ? [step.files] : [];
    if (!asked.length) return { error: "upload needs files: an array of absolute file paths" };
    // Path-based guard (lib/upload-guard.mjs): secrets always refused, others only from upload folders;
    // the checked real path is what the browser is given (limits are documented in the guard).
    const files = [];
    for (const f of asked) {
      const g = checkUploadPath(f);
      if (g.error) return { error: g.error };
      files.push(g.path);
    }
    const t = this.targetOf(tab, step);
    if (t.error) return { error: `upload: ${t.error}` };
    if (t.kind === "point") return { error: "upload needs the file input (ref, index, text_match or selector), not x/y" };

    if (t.kind === "none") {
      // The page just asked for a file chooser (it was intercepted): answer that exact request.
      if (POPUP_ACTIONS.has(io.lastAction)) {
        const cap = performance.now() + 250;
        while (!tab.pendingFileChooser && performance.now() < cap) await sleep(15);
      }
      const fc = tab.pendingFileChooser;
      if (fc?.backendNodeId) {
        if (fc.mode !== "selectMultiple" && files.length > 1) return { error: `upload: this file input accepts one file, got ${files.length}` };
        await io.call("DOM.setFileInputFiles", { files, backendNodeId: fc.backendNodeId });
        tab.pendingFileChooser = null;
        return { files: files.length, via: "file_chooser" };
      }
    }

    const target = t.kind === "none" ? { kind: "selector", selector: "input[type=file]" } : { ...t, mode: "file" };
    const obj = await io.page(pageFileInput, { target, count: files.length }, { byValue: false });
    if (obj?.type === "string") return { error: `upload: ${obj.value}` };
    if (!obj?.objectId) return { error: "upload: no <input type=file> found on the page" };
    try {
      await io.call("DOM.setFileInputFiles", { files, objectId: obj.objectId });
    } finally {
      tab.session.send("Runtime.releaseObject", { objectId: obj.objectId }, 2000).catch(() => {});
    }
    tab.pendingFileChooser = null;
    return { files: files.length };
  }

  // A real wheel event at the target (or the viewport centre), so inner overflow:auto containers scroll too.
  async _stepScroll(io, step) {
    const dy = Number(step.delta_y ?? 600);
    const dx = Number(step.delta_x ?? 0);
    if (!Number.isFinite(dy) || !Number.isFinite(dx)) return { error: "scroll: delta_y and delta_x must be numbers" };
    const loc = await this.resolvePoint(io, step, { what: "scroll", checkCover: false });
    if (loc.error) return loc;
    const before = await io.page(pageScrollState, loc.none ? null : { x: loc.x, y: loc.y });
    const at = { x: before.x, y: before.y };
    this.overlayPoint(io.tab, at.x, at.y);
    let after = before;
    // A tab hidden behind another tab of its window never acks a wheel event (measured: 10 s timeout): script it.
    if (!before.hidden) {
      await io.input("Input.dispatchMouseEvent", { type: "mouseWheel", x: at.x, y: at.y, deltaX: dx, deltaY: dy });
      if (io.dialogHit) return { delta_y: dy };
      // Wait for the scroll position to stop changing (two equal reads), or accept that nothing moved.
      let same = 0;
      const tWheel = performance.now();
      while (performance.now() - tWheel < 450) {
        await sleep(25);
        const cur = await io.page(pageScrollState, at);
        same = cur.sig === after.sig ? same + 1 : 0;
        after = cur;
        const moved = cur.sig !== before.sig;
        if ((moved && same >= 1) || (!moved && performance.now() - tWheel >= 120)) break;
      }
    }
    let via;
    if (after.sig === before.sig) {
      // The wheel moved nothing: scroll the nearest container under the point (or the document) by script.
      await io.page(pageScrollBy, { x: at.x, y: at.y, dx, dy });
      after = await io.page(pageScrollState, at);
      if (after.sig !== before.sig) via = "scrollBy";
    }
    return { delta_y: dy, ...(dx ? { delta_x: dx } : {}), moved: after.sig !== before.sig, scroll_y: after.scroll_y, ...(via ? { via } : {}) };
  }

  async _stepDialog(io, step) {
    const tab = io.tab;
    const decision = String(step.decision ?? (step.accept === false ? "dismiss" : "accept")).toLowerCase();
    if (decision !== "accept" && decision !== "dismiss") return { error: "dialog: decision must be 'accept' or 'dismiss'" };
    const cap = performance.now() + clamp(step.timeout_ms, 0, 10000, 1000);
    while (!tab.pendingDialog && performance.now() < cap) await sleep(15); // it may be opening right now
    const d = tab.pendingDialog;
    if (!d) return { error: "dialog: no JavaScript dialog is open on this tab" };
    const params = { accept: decision === "accept" };
    if (given(step.prompt_text) || step.prompt_text === "") params.promptText = String(step.prompt_text);
    try {
      await tab.session.send("Page.handleJavaScriptDialog", params, 5000);
    } catch (err) {
      if (tab.pendingDialog === d) tab.pendingDialog = null; // it was already gone
      return { error: `dialog: ${err.message}` };
    }
    if (tab.pendingDialog === d) tab.pendingDialog = null; // (a follow-up dialog may already have replaced it)
    return { decision, type: d.type, message: d.message.slice(0, 200) };
  }

  async _stepWaitFor(io, step) {
    const ms = clamp(step.timeout_ms, 100, 10000, 3000);
    const deadline = performance.now() + ms;
    const a = given(step.text_match) ? { text: String(step.text_match).toLowerCase() } : { selector: given(step.selector) ? String(step.selector) : "body" };
    for (;;) {
      if (io.isCancelled?.()) return { error: "Cancelled", cancelled: true }; // do not wait out the timeout for a caller that left
      await io.followPopups(); // what we wait for may be in a tab the last click opened
      if (io.isCancelled?.()) return { error: "Cancelled", cancelled: true };
      try {
        if (await io.page(pageWait, a)) return {};
      } catch (err) {
        if (err instanceof DialogOpenError) throw err; // never sit behind an alert
        if (/not a valid selector/i.test(err.message)) return { error: `wait_for: ${err.message}` };
        // otherwise the document was swapped mid-check (a navigation): look again
      }
      if (performance.now() >= deadline) return { error: `wait_for timed out: ${step.selector || step.text_match}` };
      await sleep(100);
    }
  }

  // Read the new document once it is really there (no blind second read).
  async settleSnapshot(tab, { mark, deadline, max_chars = 2000 }) {
    let snap;
    for (;;) {
      snap = await this.readDomSnapshot(tab, { max_chars, mark });
      if (snap.dialog) break;
      if (!snap.read_failed && !snap.stale && snap.ready_state !== "loading") break;
      if (performance.now() >= deadline) break;
      await sleep(60);
    }
    return snap;
  }

  async _stepNavigate(io, step) {
    if (!/^https?:\/\//i.test(String(step.url || ""))) return { error: "navigate needs a full http(s) url" };
    const timeout = clamp(step.timeout_ms, 500, 10000, 5000);
    const t0 = performance.now();
    const nav = await this.navigateConfirmed(io.tab, step.url, timeout);
    if (!nav.ok) return { error: nav.error };
    const snap = await this.settleSnapshot(io.tab, { mark: nav.mark, deadline: t0 + timeout + 500 });
    if (snap.dialog) return { requested_url: step.url, load_event: nav.load_event }; // the page opened a dialog as it loaded
    if (snap.stale) return { error: "navigate not confirmed: still on the previous document" };
    if (isBrowserErrorUrl(snap.url)) return { error: `navigate: browser error page (site unreachable): ${step.url}` };
    const tri = localTriagePage({ url: snap.url, title: snap.title, text: snap.text, ready_state: snap.ready_state, is_cdp: true });
    if (tri?.page_state === "error_page") return { error: `navigate: page shows an error: ${snap.title || snap.url}` };
    return { url: snap.url, requested_url: step.url, load_event: nav.load_event };
  }

  // back / forward / reload
  async _stepHistory(io, step, action) {
    const tab = io.tab;
    const timeout = clamp(step.timeout_ms, 500, 10000, 5000);
    const mark = "fwc" + Math.random().toString(36).slice(2);
    await io.call("Runtime.evaluate", { expression: `window.__fwcMark=${JSON.stringify(mark)};true` });
    let within = false; // a same-document history step (hash / pushState) keeps the document and the marker
    const onWithin = (p) => { if (p.frameId === tab.frameId) within = true; };
    tab.session.on("Page.navigatedWithinDocument", onWithin);
    try {
      let entryUrl;
      if (action === "reload") {
        await io.call("Page.reload", step.hard ? { ignoreCache: true } : {});
      } else {
        const h = await io.call("Page.getNavigationHistory");
        const target = h?.entries?.[h.currentIndex + (action === "back" ? -1 : 1)];
        if (!target) return { error: `${action}: there is no ${action === "back" ? "earlier" : "later"} page in this tab's history` };
        entryUrl = target.url;
        await io.call("Page.navigateToHistoryEntry", { entryId: target.id });
      }
      const deadline = performance.now() + timeout;
      let snap;
      for (;;) {
        snap = await this.readDomSnapshot(tab, { max_chars: 500, mark });
        if (snap.dialog || within) break;
        if (!snap.read_failed && !snap.stale && snap.ready_state === "complete") break;
        if (performance.now() >= deadline) break;
        await sleep(60);
      }
      if (snap.dialog) return { ...(entryUrl ? { url: entryUrl } : {}) };
      if (!within && (snap.stale || snap.read_failed)) return { error: `${action} not confirmed: the tab still shows the same document after ${timeout}ms` };
      return { url: snap.url || entryUrl };
    } finally {
      tab.session.off("Page.navigatedWithinDocument", onWithin);
    }
  }

  async evalJs(args = {}) {
    return this.guard(() => this._evalJs(args));
  }

  async _evalJs({ tab_id, expression, timeout_ms } = {}) {
    const t0 = performance.now();
    const late = await this.collectPopups();
    const tab = await this.getTabSession(tab_id);
    let res;
    try {
      res = await this.tabSend(tab, "Runtime.evaluate", { expression: String(expression || ""), returnByValue: true, awaitPromise: true }, clamp(timeout_ms, 500, 30000, 10000));
    } catch (err) {
      // The expression itself opened the dialog: it ran, and is paused inside alert()/confirm()/prompt().
      if (err instanceof DialogOpenError && !err.preexisting) {
        return {
          ok: true,
          elapsed_ms: Math.round(performance.now() - t0),
          tab_id: tab.id,
          pending: true,
          dialog: err.dialog,
          note: `${DIALOG_NOTE}. The expression is paused inside it, so it has no value yet.`,
        };
      }
      throw err;
    }
    if (res?.exceptionDetails) {
      return { ok: false, error: res.exceptionDetails.exception?.description || res.exceptionDetails.text || "JS evaluation error", elapsed_ms: Math.round(performance.now() - t0) };
    }
    return { ok: true, elapsed_ms: Math.round(performance.now() - t0), tab_id: tab.id, value: res?.result?.value, ...this.lateTabs(late) };
  }

  // --- Shutdown --------------------------------------------------------------------------------------

  // Pages nobody can account for: not just closed, and not opened by a page that was. They belong to a session
  // that keeps no lease (older code) or to the user's own hands, so they keep the browser alive.
  async strangerPagesRemain(bs, port, closedIds) {
    let targets = (await bs?.send("Target.getTargets", {}, 1000).catch(() => null))?.targetInfos;
    if (!targets) {
      try {
        const list = await (await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(500) })).json();
        targets = list.map((t) => ({ targetId: t.id, type: t.type }));
      } catch {
        return true; // cannot tell: leave the browser alone
      }
    }
    const gone = new Set(closedIds);
    let pages = targets.filter((t) => t.type === "page" && !gone.has(t.targetId));
    for (let pass = 0; pass < 4; pass++) {
      const orphans = pages.filter((t) => t.openerId && gone.has(t.openerId));
      if (!orphans.length) break;
      for (const t of orphans) gone.add(t.targetId);
      pages = pages.filter((t) => !gone.has(t.targetId));
    }
    return pages.length > 0;
  }

  // Close only this session's tabs. Then, under the profile lock, close the shared browser if no other live
  // session holds a lease on it (whichever session leaves last closes it, so nothing is orphaned).
  async shutdown({ force = false } = {}) {
    const port = this.port;
    const closedIds = new Set();
    if (port) {
      await this.adoptPopups().catch(() => {}); // popups we caused are ours to close
      for (const [, tab] of this.tabs) {
        // An open dialog would hold its tab: leave a beforeunload, dismiss anything else.
        if (tab.pendingDialog) {
          await tab.session.send("Page.handleJavaScriptDialog", { accept: tab.pendingDialog.type === "beforeunload" }, 500).catch(() => {});
        }
      }
      for (const id of this.ownTabs) closedIds.add(id);
      await Promise.all([...closedIds].map((id) => fetch(`http://127.0.0.1:${port}/json/close/${id}`, { signal: AbortSignal.timeout(500) }).catch(() => {})));
    }
    for (const [, entry] of this.tabs) entry.session.close();
    this.tabs.clear();
    this.ownTabs.clear();
    this.activeTabId = null;
    this.pendingPopups = [];
    this.popupInfo.clear();
    this.dropLease(); // from here on this session no longer counts as a user of the browser

    if (port) {
      // Short wait: this runs on process exit. If another session holds the lock it is starting or stopping
      // the browser itself, and the decision is safely its to make.
      const release = await acquireDirLock(this.lockDir, 1200).catch(() => null);
      try {
        if (release || force) {
          const filePort = this.readPortFile();
          const livePort = (await this.probe(port)) ? port : filePort && filePort !== port && (await this.probe(filePort)) ? filePort : null;
          if (livePort) {
            for (const id of await this.reapDeadLeases(livePort).catch(() => [])) closedIds.add(id);
            // A live session whose lease has no readable port (caught mid-write) is counted as a user of this
            // browser: closing it under a session that is attaching would be worse than leaving it open.
            const othersActive = this.readLeases().some((l) => !l.mine && l.alive && (l.port === livePort || l.port === null));
            let bs = livePort === port ? await this.browserSession().catch(() => null) : null;
            let temp = null;
            if (!bs) {
              try {
                const ver = await (await fetch(`http://127.0.0.1:${livePort}/json/version`, { signal: AbortSignal.timeout(800) })).json();
                temp = new CdpSession(ver.webSocketDebuggerUrl);
                await temp.connect(1500);
                bs = temp;
              } catch {
                bs = null;
              }
            }
            const close = force || (!othersActive && !(await this.strangerPagesRemain(bs, livePort, closedIds)));
            if (close && bs) {
              await bs.send("Browser.close", {}, 1000).catch(() => {});
              // Hold the lock until the port is really gone, so the next session never attaches to a dying browser.
              const cap = performance.now() + 1200;
              while (performance.now() < cap && (await this.probe(livePort))) await sleep(60);
            }
            temp?.close();
          }
        }
      } catch {} finally {
        release?.();
      }
      if (force) killTree(this.browserPid);
    }
    this._browserSession?.close();
    this._browserSession = null;
    this._discovering = false;
    this.port = null;
    this.browserPid = null;
    this._browserProcPid = null;
    this.userFg = null;
    this.launchedByUs = false;
  }
}
