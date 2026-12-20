import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { parse } from "yaml";
import { CI_BY, checkWithholding, checkWithholdings, loadWithholdings, withholdReason } from "./withheld.ts";

const ROOT = resolve(import.meta.dirname, "..");
const ok = { id: "app", version: "2.4.1", reason: "not-notarised", withheld_by: "someone", withheld_on: "2027-01-31" };

test("a decision that fits is read back as it is", () => {
  const full = { ...ok, note: "Apple revoked the notarisation of 2.4.1.", issue: 12, pull_request: 13 };
  assert.deepEqual(checkWithholding("app.yaml", full), full);
  assert.deepEqual(checkWithholding("app.yaml", ok), ok);
});

test("a decision that does not fit is refused", () => {
  for (const [what, doc, why] of [
    ["not a mapping", [], /not a mapping/],
    ["an unknown field", { ...ok, extra: 1 }, /unknown field extra/],
    ["no version", { ...ok, version: undefined }, /version is missing/],
    ["a version written as a number", { ...ok, version: 3.1 }, /version must be text/],
    ["a version that is no version", { ...ok, version: "1 / 2" }, /version must be text/],
    ["an unknown reason", { ...ok, reason: "slow" }, /reason must be one of/],
    ["an id that is not the file name", { ...ok, id: "other" }, /file name/],
    ["a note over two lines", { ...ok, note: "One.\nTwo." }, /one line/],
    ["a note that is too long", { ...ok, note: "x".repeat(301) }, /at most 300/],
    ["no login", { ...ok, withheld_by: "-x" }, /GitHub login/],
    ["no real date", { ...ok, withheld_on: "2027-02-30" }, /date/],
    ["an issue that is no number", { ...ok, issue: "12" }, /issue/],
  ] as const) {
    const doc2 = Array.isArray(doc) ? doc : Object.fromEntries(Object.entries(doc).filter(([, v]) => v !== undefined));
    assert.throws(() => checkWithholding("app.yaml", doc2), why, what);
  }
});

test("the app is a recipe", () => {
  const w = checkWithholding("app.yaml", ok);
  assert.equal(checkWithholdings([w], ["app"]).get("app")?.version, "2.4.1");
  assert.throws(() => checkWithholdings([w], ["other"]), /no recipe has this id/);
});

test("every file in withheld/ fits the recipes of this repository", () => {
  const ids = readdirSync(join(ROOT, "recipes")).filter((f) => f.endsWith(".yaml")).map((f) => (parse(readFileSync(join(ROOT, "recipes", f), "utf8")) as { id: string }).id);
  assert.doesNotThrow(() => loadWithholdings(ROOT, ids));
});

test("the failures of the check that withhold a version: the signature first, then the notarisation", () => {
  assert.equal(withholdReason(["download: the package is not notarised (spctl: rejected)"]), "not-notarised");
  assert.equal(withholdReason(["installed: not accepted as notarised by Gatekeeper (spctl: rejected)"]), "not-notarised");
  assert.equal(withholdReason(["download: package signed by Team ID ABCDE12345, the recipe says QMQYCKL255", "download: the package is not notarised (spctl: x)"]), "signature");
  assert.equal(withholdReason(["download: the app's signature does not verify (codesign: a sealed resource is missing or invalid)"]), "signature");
  assert.equal(withholdReason(["download: the package is not signed with an Apple-issued certificate"]), "signature");
  for (const other of [[], ["download: bundle ID is x, the recipe says y"], ["uninstall: /Applications/X.app is still there"], ["download: HTTP 503"]]) assert.equal(withholdReason(other), null, other.join());
});

test("a file the MDM check wrote names it as withheld_by; a maintainer's names a login", () => {
  assert.equal(checkWithholding("app.yaml", { ...ok, withheld_by: CI_BY }).withheld_by, CI_BY);
  assert.throws(() => checkWithholding("app.yaml", { ...ok, withheld_by: "other[bot]" }), /GitHub login/);
});
