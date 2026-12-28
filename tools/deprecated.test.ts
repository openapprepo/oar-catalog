import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { parse } from "yaml";
import { checkDeprecation, checkDeprecations, loadDeprecations } from "./deprecated.ts";

const ROOT = resolve(import.meta.dirname, "..");
const ok = { id: "old", reason: "Replaced by new.", successor: "new", deprecated_by: "someone", deprecated_on: "2027-01-31" };

test("a decision that fits is read back as it is", () => {
  assert.deepEqual(checkDeprecation("old.yaml", { ...ok, issue: 12, pull_request: 13 }), { ...ok, issue: 12, pull_request: 13 });
  const { successor: _, ...bare } = ok;
  assert.deepEqual(checkDeprecation("old.yaml", bare), bare);
});

test("a decision that does not fit is refused", () => {
  for (const [what, doc, why] of [
    ["not a mapping", [], /not a mapping/],
    ["an unknown field", { ...ok, extra: 1 }, /unknown field extra/],
    ["no reason", { ...ok, reason: undefined }, /reason/],
    ["an id that is not the file name", { ...ok, id: "other" }, /file name/],
    ["a reason over two lines", { ...ok, reason: "One.\nTwo." }, /one line/],
    ["a reason that is too long", { ...ok, reason: "x".repeat(301) }, /at most 300/],
    ["its own successor", { ...ok, successor: "old" }, /own successor/],
    ["a successor that is no id", { ...ok, successor: "New App" }, /not a recipe id/],
    ["no login", { ...ok, deprecated_by: "-x" }, /GitHub login/],
    ["no real date", { ...ok, deprecated_on: "2027-02-30" }, /date/],
    ["a last day before the decision", { ...ok, last_day: "2000-01-01" }, /last_day/],
    ["a last day that is no date", { ...ok, last_day: "soon" }, /last_day/],
    ["an issue that is no number", { ...ok, issue: "12" }, /issue/],
  ] as const) {
    const doc2 = Array.isArray(doc) ? doc : Object.fromEntries(Object.entries(doc).filter(([, v]) => v !== undefined));
    assert.throws(() => checkDeprecation("old.yaml", doc2), why, what);
  }
});

test("app and successor are recipes, and a successor is not deprecated itself", () => {
  const d = checkDeprecation("old.yaml", ok);
  assert.equal(checkDeprecations([d], ["old", "new"]).get("old")?.successor, "new");
  assert.throws(() => checkDeprecations([d], ["new"]), /no recipe has this id/);
  assert.throws(() => checkDeprecations([d], ["old"]), /successor new is not a recipe/);
  const chain = checkDeprecation("new.yaml", { ...ok, id: "new", successor: "newest" });
  assert.throws(() => checkDeprecations([d, chain], ["old", "new", "newest"]), /deprecated itself/);
});

test("every file in deprecated/ fits the recipes of this repository", () => {
  const ids = readdirSync(join(ROOT, "recipes")).filter((f) => f.endsWith(".yaml")).map((f) => (parse(readFileSync(join(ROOT, "recipes", f), "utf8")) as { id: string }).id);
  assert.doesNotThrow(() => loadDeprecations(ROOT, ids));
});
