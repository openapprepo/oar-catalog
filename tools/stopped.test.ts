// A tool of macOS that the recipe check runs (codesign, spctl, pkgutil) and that was stopped before it had said
// everything: the check then fails, whatever was said until then.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import { outputOfFailed, stopped, unfinished } from "./verify.ts";
import { withholdReason } from "./withheld.ts";

const GOOD = "/Applications/X.app: valid on disk\n/Applications/X.app: satisfies its Designated Requirement\n";

/** What the check reads of a shell script that prints GOOD as $1. */
const said = (script: string, o: { timeout?: number; maxBuffer?: number } = {}): string => {
  try {
    return execFileSync("/bin/sh", ["-c", script, "sh", GOOD], { encoding: "utf8", ...o });
  } catch (e) {
    return outputOfFailed("/usr/bin/codesign", e);
  }
};

test("a tool that ran to its end said everything, also when it complained", () => {
  for (const code of [0, 1, 3]) {
    const out = said(`printf "%s" "$1"; exit ${code}`);
    assert.equal(out, GOOD);
    assert.equal(stopped(out), null);
  }
});

test("a tool that was stopped or crashed is seen, whatever it said until then", () => {
  const late = said('printf "%s" "$1"; exec sleep 30', { timeout: 1000 });
  assert.equal(stopped(late), "codesign was stopped (it took longer than 5 minutes)");
  assert.ok(late.startsWith(GOOD));
  // Before it said anything, halfway a line, too much output, and a crash as the shell reports it or not.
  assert.ok(stopped(said("exec sleep 30", { timeout: 300 })));
  assert.ok(stopped(said('printf "half a li"; exec sleep 30', { timeout: 1000 })));
  assert.ok(stopped(said('printf "%s%s" "$1" "$1"; exit 3', { maxBuffer: GOOD.length })));
  assert.ok(stopped(said('printf "%s" "$1"; kill -9 $$')));
  assert.ok(stopped(said('printf "%s" "$1"; exit 139')));
  // One of several outputs is enough.
  assert.ok(stopped(GOOD, late, GOOD));
  assert.equal(stopped(GOOD, "", GOOD), null);
});

test("a check that did not finish is no reason to withhold the version", () => {
  const why = stopped(said("exec sleep 30", { timeout: 300 }));
  for (const where of ["download", "installed", "package payload"]) assert.equal(withholdReason([unfinished(where, why!)]), null);
  assert.equal(withholdReason(["installed: the app's signature does not verify (codesign: x)"]), "signature");
});
