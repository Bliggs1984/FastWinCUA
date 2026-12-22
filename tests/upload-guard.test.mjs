#!/usr/bin/env node
// lib/upload-guard.mjs: which local files web_act may upload. Runs in a throwaway home folder (the guard reads the
// home, temp and config locations when it loads), so it never looks at the user's own files.
// Usage: node tests/upload-guard.test.mjs
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const self = fileURLToPath(import.meta.url);
if (process.env.FWC_GUARD_HOME === undefined) {
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "fwc-guard-")));
  try {
    const env = { ...process.env, FWC_GUARD_HOME: home, USERPROFILE: home, APPDATA: path.join(home, "AppData", "Roaming"), TEMP: path.join(home, "tmp"), TMP: path.join(home, "tmp") };
    for (const k of ["OneDrive", "FASTWINCUA_UPLOAD_DIRS", "CLOUDSDK_CONFIG", "GH_CONFIG_DIR"]) delete env[k];
    const r = spawnSync(process.execPath, [self], { env, stdio: "inherit", windowsHide: true });
    process.exitCode = r.status ?? 1;
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
} else {
  const H = process.env.FWC_GUARD_HOME;
  const put = (rel, body = "x") => { const f = path.join(H, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, body); return f; };
  fs.mkdirSync(path.join(H, "tmp"), { recursive: true });
  const { checkUploadPath } = await import("../lib/upload-guard.mjs");
  let n = 0;
  const allowed = (f) => { n++; const r = checkUploadPath(f); assert.equal(r.error, undefined, `should be allowed: ${f}`); assert.equal(r.path, fs.realpathSync.native(f)); };
  const refused = (f, re) => { n++; const r = checkUploadPath(f); assert.equal(r.path, undefined, `should be refused: ${f}`); assert.match(r.error, re, f); };

  // Ordinary files in the upload folders, including names that only look like secrets.
  for (const f of ["Documents/cv.pdf", "Downloads/photo (1).jpg", "Desktop/notes.txt", "Pictures/a.png", "Videos/a.mp4", "Music/a.mp3", "tmp/out.csv",
    "Documents/Password Policy.pdf", "Documents/backup-codebase.zip", "Documents/id_rsa.pub", "Documents/environment.txt", "Documents/monkey.png"]) allowed(put(f));

  // Secret names, wherever they are.
  for (const f of [".env", ".env.local", "prod.env", "id_rsa", "id_ed25519", "server.pem", "my.key", "cert.pfx", "vault.kdbx", ".npmrc", ".git-credentials", "_netrc", ".pgpass",
    "credentials", "aws_accessKeys.csv", "rootkey (1).csv", "logins.csv", "client_secret_1.json", "secrets.yaml", "1Password Emergency Kit.pdf", "bitwarden_export_2026.json",
    "Login Data", "Cookies", "cookies.txt", "wallet.dat", "Chrome Passwords.csv", "recovery-codes.txt", "github backup codes.txt",
    "Password Policy.pem", "Password Policy passwords.csv"]) refused(put(`Documents/${f}`), /looks like a key, credential, password or browser-data file/);
  refused(put("Documents/ID_RSA"), /looks like a key/);

  // Folders that hold credentials or browser data, whatever the file is called.
  for (const d of [".ssh", ".aws", ".claude", ".fastwincua", "AppData/Local/Microsoft/Edge/User Data", "AppData/Local/Google/Chrome/User Data", "AppData/Roaming/Mozilla", "AppData/Roaming/GitHub CLI"])
    refused(put(`${d}/plain.txt`), /credentials, keys or browser data/);

  // Outside the upload folders: the same answer whether or not the file exists.
  refused(put("Projects/cv.pdf"), /outside the upload folders/);
  refused(path.join(H, "Projects", "missing.pdf"), /outside the upload folders/);
  refused(put("DocumentsOld/cv.pdf"), /outside the upload folders/);
  refused(path.join(H, "Documents", "..", "Projects", "cv.pdf"), /outside the upload folders/);

  // Path forms.
  refused("cv.pdf", /not an absolute path/);
  refused(42, /not an absolute path/);
  refused("\\\\server\\share\\cv.pdf", /network and device paths/);
  refused("//server/share/cv.pdf", /network and device paths/);
  refused(`\\\\?\\${path.join(H, "Documents", "cv.pdf")}`, /network and device paths/);
  refused(`${path.join(H, "Documents", "cv.pdf")}:hidden`, /':' is only allowed after the drive letter/);
  refused(path.join(H, "Documents", "missing.pdf"), /file not found/);
  refused(path.join(H, "Documents"), /not a file/);

  // Junctions (need no admin rights) are followed and judged by where they lead.
  const link = (rel, to) => { const l = path.join(H, rel); fs.symlinkSync(path.join(H, to), l, "junction"); return l; };
  refused(path.join(link("Documents/keys", ".ssh"), "plain.txt"), /resolves to .*credentials, keys or browser data/);
  refused(path.join(link("Documents/proj", "Projects"), "cv.pdf"), /outside the upload folders/);
  allowed(path.join(link("Documents/pics", "Pictures"), "a.png"));

  // Folders the user adds: the config file, or the env variable, which replaces it. Secrets stay refused there.
  const cfg = path.join(H, ".fastwincua", "config.json");
  fs.writeFileSync(cfg, JSON.stringify({ upload_dirs: [path.join(H, "Projects")] }));
  allowed(path.join(H, "Projects", "cv.pdf"));
  refused(put("Projects/.env"), /looks like a key/);
  process.env.FASTWINCUA_UPLOAD_DIRS = ` ${path.join(H, "DocumentsOld")} ; relative\\dir`;
  allowed(path.join(H, "DocumentsOld", "cv.pdf"));
  refused(path.join(H, "Projects", "cv.pdf"), /outside the upload folders/);
  delete process.env.FASTWINCUA_UPLOAD_DIRS;
  fs.writeFileSync(cfg, "{ broken");
  refused(path.join(H, "Projects", "cv.pdf"), /could not be read/);

  console.log(`upload guard: ${n} cases pass`);
}
