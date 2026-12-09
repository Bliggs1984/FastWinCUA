/**
 * Upload guard for web_act `upload`: decides which local files an agent may put into a page's
 * <input type=file>. A page (or text on it) can try to talk the agent into uploading private files,
 * so this is enforced in code, with no per-call override an agent could be talked into setting.
 *
 * Order matters: everything that can be decided from the path text is decided BEFORE touching the
 * file system, so a path the agent is given that falls outside the upload folders never reaches the
 * disk or the network (no SMB login to a remote server, no "exists / does not exist" signal).
 *   1. Network/device paths (\\server\share, \\?\, \\.\) and NTFS stream names (a:b) are refused.
 *   2. Secret names and folders are refused (SSH/cloud/CLI credentials, browser profiles, credential
 *      stores, .env and key files, password exports, recovery codes).
 *   3. The path must lie inside an upload folder: the user's Downloads, Documents, Desktop, Pictures,
 *      Videos, Music (and their OneDrive copies), the temp folder, plus folders the user lists in env
 *      FASTWINCUA_UPLOAD_DIRS (";"-separated) or `upload_dirs` (array) in %USERPROFILE%\.fastwincua\config.json.
 *   4. Only then are links/junctions resolved, and rules 2 and 3 are checked again on the real path.
 * Limits (path-based, by design): links INSIDE an upload folder are followed by realpath (so a link
 * there to a network share would be contacted), and a hard link or a file swapped between this check
 * and the browser's read also gets through. All of these need local write access to plant, which an
 * attacking web page does not have. Network folders: map a drive letter and list that in upload_dirs.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CONFIG_PATH } from "./agent-display.mjs";

const HOME = os.homedir();
const APPDATA = process.env.APPDATA || path.join(HOME, "AppData", "Roaming");

// Folders that hold credentials, keys or browser profiles (plus their real locations, see secretDirs()).
const SECRET_DIR_LIST = [
  ...[".ssh", ".gnupg", ".aws", ".azure", ".kube", ".docker", ".fastwincua", ".claude", ".codex",
    ".config/gcloud", ".config/gh", ".password-store",
    "AppData/Local/Google/Chrome/User Data", "AppData/Local/Microsoft/Edge/User Data",
    "AppData/Local/BraveSoftware", "AppData/Roaming/Mozilla", "AppData/Roaming/Opera Software",
    "AppData/Local/Microsoft/Credentials", "AppData/Roaming/Microsoft/Credentials",
    "AppData/Roaming/Microsoft/Protect", "AppData/Roaming/Microsoft/Crypto"].map((d) => path.join(HOME, d)),
  path.join(APPDATA, "gcloud"), path.join(APPDATA, "GitHub CLI"),
  process.env.CLOUDSDK_CONFIG, process.env.GH_CONFIG_DIR,
  // This repo's isolated browser profile (the agent's own cookies).
  path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", ".fastwincua-profile"),
].filter(Boolean);

// File names that are secrets wherever they live. DUP: the " (1)" a repeat download adds before the extension.
const DUP = "( ?\\(\\d+\\))?";
const SECRET_NAME = new RegExp("^(" + [
  "\\.env(\\..+)?", ".+\\.env",
  "id_(rsa|dsa|ecdsa|ed25519)(?!.*\\.pub$).*",
  ".*\\.(pem|key|pfx|p12|kdbx|ppk|keystore|jks|ovpn|1pux)",
  "\\.git-credentials", "\\.npmrc", "\\.pypirc", "_?\\.?netrc", "\\.pgpass",
  "\\.?credentials", ".*(accesskeys|credentials).*\\.(csv|json)", `rootkey${DUP}\\.csv`, `logins${DUP}\\.(csv|json)`,
  "client_secret.*\\.json", `secrets?${DUP}\\.(json|ya?ml|toml|env)`,
  ".*emergency[-_ ]kit.*",
  "(bitwarden|lastpass|dashlane|nordpass|proton ?pass|keeper|1password).*export.*",
  `(login data|cookies|local state|web data)${DUP}`, ".*cookies.*\\.(txt|json|sqlite)", `wallet${DUP}\\.dat`,
].join("|") + ")$", "i");
// Any name mentioning a password or recovery/backup codes. Only for THIS test, harmless phrases are removed
// first: "Password Policy.pdf" and "backup-codebase.zip" pass, "Password Policy passwords.csv" does not.
// SECRET_NAME always sees the original name, so "Password Policy.pem" is still a key file.
const BROAD = /password|(recovery|backup)[-_ ]?codes?/i;
const HARMLESS = /password[-_ ]?polic(y|ies)|(recovery|backup)[-_ ]?code(base|c)/gi;
const secretName = (name) => SECRET_NAME.test(name) || BROAD.test(name.replace(HARMLESS, ""));

const realDir = (d) => { try { return fs.realpathSync.native(d); } catch { return null; } };
const both = (dirs) => [...new Set(dirs.flatMap((d) => [path.resolve(d), realDir(d)]).filter(Boolean))];

// `child` is `parent` or below it, as a separator-bounded prefix. Lexical checks fold case (Windows
// paths are case-insensitive); real-path checks compare exactly (both sides come from realpath, so case
// is canonical; path.relative is not used because it folds case on Windows).
function inside(child, parent, exact = false) {
  let c = path.resolve(child), p = path.resolve(parent);
  if (!exact) { c = c.toLowerCase(); p = p.toLowerCase(); }
  if (c === p) return true;
  return c.startsWith(p.endsWith(path.sep) ? p : p + path.sep);
}

// Rebuilt on every check: a protected folder created or re-pointed after the server started still counts.
const secretDirs = () => both(SECRET_DIR_LIST);

function secretReason(p, dirs) {
  if (secretName(path.basename(p))) return `'${path.basename(p)}' looks like a key, credential, password or browser-data file`;
  for (const d of dirs) if (inside(p, d)) return `it is inside ${d} (credentials, keys or browser data)`;
  return null;
}

let configNote = "";
/** The folders uploads may come from: each as configured and as its real location. */
export function uploadRoots() {
  const dirs = [];
  const od = process.env.OneDrive;
  for (const n of ["Downloads", "Documents", "Desktop", "Pictures", "Videos", "Music"]) {
    dirs.push(path.join(HOME, n));
    if (od) dirs.push(path.join(od, n));
  }
  dirs.push(os.tmpdir());
  configNote = "";
  const env = process.env.FASTWINCUA_UPLOAD_DIRS;
  let extra = [];
  if (env !== undefined) extra = env.split(";");
  else {
    try {
      if (fs.existsSync(CONFIG_PATH)) {
        const cfg = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8").replace(/^\uFEFF/, ""));
        if (Array.isArray(cfg?.upload_dirs)) extra = cfg.upload_dirs.map(String);
      }
    } catch (e) {
      configNote = ` (note: ${CONFIG_PATH} could not be read: ${e.message})`;
    }
  }
  for (const d of extra.map((s) => s.trim()).filter(Boolean)) if (path.isAbsolute(d)) dirs.push(d);
  return both(dirs.filter((d) => fs.existsSync(d)));
}

const outside = (p) =>
  `upload refused: ${p} is outside the upload folders (Downloads, Documents, Desktop, Pictures, Videos, Music, temp). ` +
  `Copy the file into one of them, or have the user add its folder to upload_dirs in ${CONFIG_PATH} (or env FASTWINCUA_UPLOAD_DIRS).` + configNote;

/** Check one upload path. Returns { path } (the real path to upload) or { error }. */
export function checkUploadPath(f) {
  if (typeof f !== "string" || !path.isAbsolute(f)) return { error: `upload: not an absolute path: ${f}` };
  if (/^[\\/]{2}/.test(f)) return { error: `upload refused: network and device paths (\\\\server\\share, \\\\?\\...) are not allowed (for a network folder, map a drive letter and list it in upload_dirs): ${f}` };
  if (f.slice(2).includes(":")) return { error: `upload refused: ':' is only allowed after the drive letter (no NTFS streams): ${f}` };
  const given = path.resolve(f);
  const dirs = secretDirs(); // one snapshot for both checks
  const lexical = secretReason(given, dirs);
  if (lexical) return { error: `upload refused: ${lexical}. Never upload credentials or keys.` };
  const roots = uploadRoots();
  if (!roots.some((r) => inside(given, r))) return { error: outside(given) };
  // Inside an upload folder by name: now resolve links/junctions and check again on the real path.
  let real;
  try { real = fs.realpathSync.native(given); } catch { return { error: `upload: file not found: ${f}` }; }
  const viaLink = secretReason(real, dirs);
  if (viaLink) return { error: `upload refused: ${f} resolves to ${real}; ${viaLink}.` };
  if (!roots.some((r) => inside(real, r, true))) return { error: outside(real) };
  let st;
  try { st = fs.statSync(real); } catch { return { error: `upload: file not found: ${f}` }; }
  if (!st.isFile()) return { error: `upload: not a file: ${f}` };
  return { path: real };
}
