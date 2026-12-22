// Prints the version to release from this commit ("v0.3.1"), or nothing when no release is due.
// Due = a file people run changed since the last release. The version is package.json's when that is newer than the
// last release (set it by hand for a bigger step), otherwise the last release plus one patch.
// Needs the full history and tags (checkout with fetch-depth: 0).
import { spawnSync } from "node:child_process";
import fs from "node:fs";

const SHIPPED = ["native", "lib", "cua-driver-mcp-proxy.mjs", "package.json"];

const parse = (v) => /^v?(\d+)\.(\d+)\.(\d+)$/.exec(v)?.slice(1).map(Number) ?? null;
const compare = (a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];

export function nextRelease({ tags, packageVersion, changedSince }) {
  const wanted = parse(packageVersion);
  if (!wanted) throw new Error(`package.json version "${packageVersion}" is not like 1.2.3`);
  const last = tags.map(parse).filter(Boolean).sort(compare).at(-1);
  if (!last) return `v${wanted.join(".")}`;
  if (!changedSince(`v${last.join(".")}`)) return null;
  return `v${(compare(wanted, last) > 0 ? wanted : [last[0], last[1], last[2] + 1]).join(".")}`;
}

if (process.argv[1]?.endsWith("next-release.mjs")) {
  const git = (...args) => {
    const r = spawnSync("git", args, { encoding: "utf8" });
    if (r.error || r.status > 1) throw new Error(`git ${args.join(" ")}: ${r.error?.message || r.stderr}`);
    return r;
  };
  const version = nextRelease({
    tags: git("tag", "--list", "v*").stdout.split(/\r?\n/),
    packageVersion: JSON.parse(fs.readFileSync("package.json", "utf8")).version,
    changedSince: (tag) => git("diff", "--quiet", tag, "HEAD", "--", ...SHIPPED).status === 1,
  });
  if (version) console.log(version);
}
