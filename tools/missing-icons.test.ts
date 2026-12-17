// Icons for recipes without them: which recipes, what the plan may hold, and which rendered files are taken.
import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { branchOf, collect, MAX_PER_RUN, missing, pushableBranch, pushToPr, readIds, readPlan } from "./missing-icons.ts";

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

test("push-pr takes a short list of recipe IDs and never writes to main or a bot branch", () => {
  assert.deepEqual(readIds(" kate  sketchup-2027 "), ["kate", "sketchup-2027"]);
  assert.deepEqual(readIds(""), []);
  assert.throws(() => readIds("kate ../x"), /not a list of recipe IDs/);
  for (const ok of ["recipe/kate", "add-kate", "batch-d/foo_1"]) assert.equal(pushableBranch(ok), true, ok);
  for (const bad of ["main", "master", "gh-pages", "icons/kate", "refs/heads/x", "a..b", "a b", "", "x".repeat(201)]) assert.equal(pushableBranch(bad), false, bad);
});

test("push-pr adds the icons as one commit on the checked head, and nothing when the branch moved on", async () => {
  const sha = "a".repeat(40);
  const files = new Map([["kate", new Map([["icons/kate-512.avif", Buffer.from("x")], ["icons/kate-128.avif", Buffer.from("y")]])]]);
  const calls: string[] = [];
  const api = (head: string | null) => async (method: string, path: string, body?: any) => {
    calls.push(`${method} ${path}${body?.force === false ? " force=false" : ""}${body?.parents ? ` parents=${body.parents.join(",")}` : ""}`);
    if (path.startsWith("/git/ref/heads/")) return head ? { object: { sha: head } } : null;
    if (path === `/git/commits/${sha}`) return { tree: { sha: "t0" } };
    if (path === "/git/blobs") return { sha: `b${calls.length}` };
    if (path === "/git/trees") return { sha: "t1" };
    if (path === "/git/commits") return { sha: "c".repeat(40) };
    return {};
  };
  assert.deepEqual(await pushToPr(api(sha), { branch: "recipe/kate", sha, files }), { commit: "c".repeat(40) });
  assert.deepEqual(calls, [
    "GET /git/ref/heads/recipe/kate",
    `GET /git/commits/${sha}`,
    "POST /git/blobs",
    "POST /git/blobs",
    "POST /git/trees",
    `POST /git/commits parents=${sha}`,
    "PATCH /git/refs/heads/recipe/kate force=false",
  ]);

  calls.length = 0;
  const moved = await pushToPr(api("b".repeat(40)), { branch: "recipe/kate", sha, files });
  assert.match(moved.why!, /not at the checked aaaaaaa/);
  assert.deepEqual(calls, ["GET /git/ref/heads/recipe/kate"]);

  calls.length = 0;
  assert.match((await pushToPr(api(sha), { branch: "main", sha, files })).why!, /not one icons are pushed to/);
  assert.match((await pushToPr(api(sha), { branch: "recipe/kate", sha, files: new Map() })).why!, /no icons/);
  assert.deepEqual(calls, []);
});
