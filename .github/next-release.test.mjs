import assert from "node:assert/strict";
import { nextRelease } from "./next-release.mjs";

const next = (tags, packageVersion, changed = true) => nextRelease({ tags, packageVersion, changedSince: () => changed });
assert.equal(next([], "0.1.0"), "v0.1.0", "first release");
assert.equal(next(["v0.2.0"], "0.2.0"), "v0.2.1", "next patch");
assert.equal(next(["v0.2.0"], "0.3.0"), "v0.3.0", "package.json asks for more");
assert.equal(next(["v0.3.4"], "0.3.0"), "v0.3.5", "package.json is behind");
assert.equal(next(["v0.9.0", "v0.10.0", "v0.2.9", "vnext", ""], "0.2.0"), "v0.10.1", "numbers, not text order; other tags ignored");
assert.equal(next(["v0.2.0"], "0.3.0", false), null, "nothing people run changed");
let asked;
nextRelease({ tags: ["v0.2.0", "v0.1.0"], packageVersion: "0.2.0", changedSince: (t) => { asked = t; return true; } });
assert.equal(asked, "v0.2.0", "compared with the last release");
assert.throws(() => next(["v0.2.0"], "next"));
console.log("next release: pass");
