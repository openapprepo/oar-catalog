// The pure parts of the recipe check: JSON paths in vendor feeds, comparing download hosts, recognising an app's own
// uninstall paths and the report. The downloads themselves only run on the macOS runner (tools/verify.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Recipe } from "./recipe.ts";
import { jsonPath, ownPath, report, siteOf } from "./verify.ts";

test("JSON paths read vendor feeds", () => {
  const doc = { currentRelease: "1.2", releases: [{ updateTo: { url: "https://x.example/1.2.zip" } }] };
  assert.equal(jsonPath(doc, "currentRelease"), "1.2");
  assert.equal(jsonPath(doc, "releases[0].updateTo.url"), "https://x.example/1.2.zip");
  assert.equal(jsonPath(doc, "releases[3].updateTo.url"), undefined);
  assert.equal(jsonPath(doc, "currentRelease.x"), undefined);
});

test("download hosts are compared by site", () => {
  assert.equal(siteOf("dl.google.com"), "google.com");
  assert.equal(siteOf("www.Google.com"), "google.com");
  assert.notEqual(siteOf("google.com.evil.example"), "google.com");
});

test("uninstall paths are recognised as the app's own", () => {
  const r = { id: "google-chrome", name: "Google Chrome", bundle_id: "com.google.Chrome", team_id: "EQHXZ8M8AV" } as Recipe;
  assert.ok(ownPath(r, "/Applications/Google Chrome.app"));
  assert.ok(ownPath(r, "~/Library/Application Support/Google/Chrome"));
  assert.ok(!ownPath(r, "/Library/Application Support/Microsoft"));
});

test("the report fails, flags and passes", () => {
  const base = { version: "1", url: "https://x.example/x.dmg", sha256: "ab".repeat(32), size: 1000, appVersion: "1", install: "passed" as const, notes: [] };
  const md = report(
    [
      { ...base, id: "ok", failures: [], flags: [] },
      { ...base, id: "look", failures: [], flags: ["new recipe"] },
      { ...base, id: "bad", failures: ["signed by Team ID none"], flags: [] },
    ],
    { install: true, system: "macOS 26.1 (arm64)" },
  );
  assert.match(md, /\| ✅ \| `ok` \| 1 \| x\.example \| `abababababab` \| passed \|/);
  assert.match(md, /Needs a person:\*\* new recipe/);
  assert.match(md, /Fails:\*\* signed by Team ID none/);
  assert.match(md, /has to look at/);
  assert.match(md, /Fix the points marked ❌/);
  const clean = report([{ ...base, id: "ok", failures: [], flags: [] }], { install: true, system: "x" });
  assert.match(clean, /Nothing for a person to look at/);
  assert.doesNotMatch(report([{ ...base, id: "bad", failures: ["x"], flags: [] }], { install: true, system: "x" }), /Nothing for a person/);
});
