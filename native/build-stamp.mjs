// Source hash of native/fastwincua-win.cs, computed exactly as native/build.ps1 bakes it into the exe
// (plan step 3): SHA-256 of the UTF-8 text with CRLF normalised to LF (and no BOM), first 16 hex chars.
// The worker's ping returns the baked hash; a mismatch means the exe is stale (built from other source).
import crypto from "node:crypto";
import fs from "node:fs";

let cache = null; // { file, mtimeMs, hash }

export function workerSourceHash(csPath) {
  let st;
  try { st = fs.statSync(csPath); } catch { return null; }
  if (cache && cache.file === csPath && cache.mtimeMs === st.mtimeMs) return cache.hash;
  const text = fs.readFileSync(csPath, "utf8").replace(/^﻿/, "").replace(/\r\n/g, "\n");
  const hash = crypto.createHash("sha256").update(text, "utf8").digest("hex").slice(0, 16);
  cache = { file: csPath, mtimeMs: st.mtimeMs, hash };
  return hash;
}
