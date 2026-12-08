// Icons for recipes without them: which recipes, what the plan may hold, and which rendered files are taken.
import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { branchOf, collect, MAX_PER_RUN, missing, readPlan } from "./missing-icons.ts";

const ROOT = resolve(import.meta.dirname, "..");
const FIXTURES = join(ROOT, "tools/fixtures");

test("missing: recipes without both icons, read through the recipe check", () => {
  const root = mkdtempSync(join(tmpdir(), "missing-icons-"));
  mkdirSync(join(root, "recipes"));
  mkdirSync(join(root, "icons"));
  for (const id of ["sonos", "rectangle", "google-chrome"]) copyFileSync(join(ROOT, "recipes", `${id}.yaml`), join(root, "recipes", `${id}.yaml`));
  for (const s of [512, 128]) copyFileSync(join(FIXTURES, `icon-${s}.avif`), join(root, "icons", `sonos-${s}.avif`));
  copyFileSync(join(FIXTURES, "icon-512.avif"), join(root, "icons", "rectangle-512.avif"));
  assert.deepEqual(missing(root), ["google-chrome", "rectangle"]);
  writeFileSync(join(root, "recipes", "broken.yaml"), "id: broken\n");
  assert.throws(() => missing(root), /broken\.yaml/);
});

test("the plan is a short list of recipe IDs and nothing else", () => {
  assert.deepEqual(readPlan('["setapp","google-chrome"]'), ["setapp", "google-chrome"]);
  assert.deepEqual(readPlan("[]"), []);
  for (const bad of ['{"ids":[]}', '["../x"]', '["Setapp"]', '["a","a"]', '[1]', JSON.stringify(Array.from({ length: MAX_PER_RUN + 1 }, (_, i) => `a${i}`))]) {
    assert.throws(() => readPlan(bad), /not a list of recipe IDs/, bad);
  }
  assert.equal(branchOf("setapp"), "icons/setapp");
});

test("collect takes both icons of a planned app only when each passes the icon check", () => {
  const dir = mkdtempSync(join(tmpdir(), "rendered-"));
  for (const s of [512, 128]) copyFileSync(join(FIXTURES, `icon-${s}.avif`), join(dir, `good-${s}.avif`));
  copyFileSync(join(FIXTURES, "icon-512.avif"), join(dir, "half-512.avif"));
  copyFileSync(join(FIXTURES, "icon-512.avif"), join(dir, "swapped-128.avif"));
  copyFileSync(join(FIXTURES, "icon-128.avif"), join(dir, "swapped-512.avif"));
  writeFileSync(join(dir, "fake-512.avif"), "not an icon");
  copyFileSync(join(FIXTURES, "icon-128.avif"), join(dir, "fake-128.avif"));
  copyFileSync(join(FIXTURES, "icon-512.avif"), join(dir, "unplanned-512.avif"));

  const c = collect(dir, ["good", "half", "swapped", "fake", "none"]);
  assert.deepEqual([...c.files.keys()], ["good"]);
  assert.deepEqual([...c.files.get("good")!.keys()], ["icons/good-512.avif", "icons/good-128.avif"]);
  assert.deepEqual(c.files.get("good")!.get("icons/good-512.avif"), readFileSync(join(FIXTURES, "icon-512.avif")));
  assert.deepEqual(c.failed.map((f) => f.id), ["half", "swapped", "fake", "none"]);
  assert.match(c.failed.find((f) => f.id === "half")!.why, /no half-128\.avif/);
  assert.match(c.failed.find((f) => f.id === "fake")!.why, /^icon check/);
});
