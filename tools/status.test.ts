import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { Recipe } from "./recipe.ts";
import { loadDeprecations, type Deprecation } from "./deprecated.ts";
import { loadWithholdings, type Withholding } from "./withheld.ts";
import { buildStatus, checkStatus, issuesUrl, type StatusFile } from "./status.ts";

const recipe = (id: string, min_update_frequency?: number) => ({ id, ...(min_update_frequency && { min_update_frequency }) }) as Recipe;
const recipes = [recipe("a"), recipe("b", 365), recipe("c"), recipe("d")];
const build = (generated_at: string) => ({ catalog: "oar", sequence: Date.parse(generated_at) / 1000, generated_at, recipes });
const versions = (lines: Record<string, string | undefined>) => ({
  versions: Object.entries(lines).map(([id, first_seen]) => ({ id, version: "1", ...(first_seen && { first_seen }) })),
});

test("an app is deprecated when its version is older than its term, counted from first_seen", () => {
  const doc = buildStatus(build("2027-07-01T00:00:00Z"), versions({ a: "2026-12-01T00:00:00Z", b: "2026-12-01T00:00:00Z", c: "2027-06-01T00:00:00Z", d: undefined }), null);
  // a: 212 days > 180. b: 212 days < 365. c: 30 days. d: no first_seen.
  assert.deepEqual(doc.apps, [{ id: "a", deprecated: { since: "2027-07-01T00:00:00Z", reason: "no-update", removed_after: "2027-09-29T00:00:00Z" } }]);
  assert.deepEqual(checkStatus(doc, recipes), doc);
});

test("since is kept from the published file, and a new version ends the mark", () => {
  const first = buildStatus(build("2027-07-01T00:00:00Z"), versions({ a: "2026-12-01T00:00:00Z" }), null);
  const later = buildStatus(build("2027-07-02T00:00:00Z"), versions({ a: "2026-12-01T00:00:00Z" }), first);
  assert.equal(later.apps[0]!.deprecated!.since, "2027-07-01T00:00:00Z");
  const updated = buildStatus(build("2027-07-03T00:00:00Z"), versions({ a: "2027-07-02T12:00:00Z" }), later);
  assert.deepEqual(updated.apps, []);
});

test("the seen lines of versions.json count as well", () => {
  const doc = buildStatus(build("2027-07-01T00:00:00Z"), { versions: [], seen: [{ id: "c", version: "1", first_seen: "2026-01-01T00:00:00Z" }] }, null);
  assert.deepEqual(doc.apps.map((e) => e.id), ["c"]);
});

test("install_failing_since and an install-failing mark stay; a published entry for a removed recipe is dropped", () => {
  const published: StatusFile = {
    schema: "oar.status.v1",
    catalog: "oar",
    sequence: 1,
    generated_at: "2027-07-01T00:00:00Z",
    apps: [
      { id: "b", deprecated: { since: "2027-06-01T00:00:00Z", reason: "install-failing", removed_after: "2027-08-30T00:00:00Z" } },
      { id: "c", install_failing_since: "2027-06-20T00:00:00Z" },
      { id: "gone", install_failing_since: "2027-06-20T00:00:00Z" },
    ],
  };
  const doc = buildStatus(build("2027-07-02T00:00:00Z"), versions({}), published);
  assert.deepEqual(doc.apps, published.apps.slice(0, 2));
});

test("a maintainer's decision marks the app with its successor, comes before no-update, and ends with its file", () => {
  const decisions = new Map<string, Deprecation>([
    ["a", { id: "a", reason: "Replaced by c.", successor: "c", deprecated_by: "someone", deprecated_on: "2027-06-30" }],
    ["d", { id: "d", reason: "Discontinued by the vendor.", deprecated_by: "someone", deprecated_on: "2027-06-30" }],
  ]);
  const first = buildStatus(build("2027-07-01T00:00:00Z"), versions({ a: "2026-12-01T00:00:00Z" }), null, decisions);
  assert.deepEqual(first.apps, [
    { id: "a", deprecated: { since: "2027-07-01T00:00:00Z", reason: "maintainer", removed_after: "2027-09-29T00:00:00Z", successor: "c" } },
    { id: "d", deprecated: { since: "2027-07-01T00:00:00Z", reason: "maintainer", removed_after: "2027-09-29T00:00:00Z" } },
  ]);
  assert.deepEqual(checkStatus(first, recipes), first);
  // since is kept from the published file.
  const later = buildStatus(build("2027-07-02T00:00:00Z"), versions({ a: "2026-12-01T00:00:00Z" }), first, decisions);
  assert.equal(later.apps[0]!.deprecated!.since, "2027-07-01T00:00:00Z");
  // Without the files: a falls back to no-update (with a new since), d has nothing to say.
  const without = buildStatus(build("2027-07-03T00:00:00Z"), versions({ a: "2026-12-01T00:00:00Z" }), later);
  assert.deepEqual(without.apps, [{ id: "a", deprecated: { since: "2027-07-03T00:00:00Z", reason: "no-update", removed_after: "2027-10-01T00:00:00Z" } }]);
});

test("the check refuses what does not fit", () => {
  const ok = { schema: "oar.status.v1", catalog: "oar", sequence: 1, generated_at: "2027-07-01T00:00:00Z", apps: [] as unknown[] };
  const dep = (d: Record<string, unknown>) => ({ ...ok, apps: [{ id: "a", deprecated: { since: "2027-06-01T00:00:00Z", reason: "no-update", removed_after: "2027-08-30T00:00:00Z", ...d } }] });
  assert.doesNotThrow(() => checkStatus(dep({}), recipes));
  assert.doesNotThrow(() => checkStatus(dep({ reason: "maintainer", successor: "b" }), recipes));
  for (const [what, doc, why] of [
    ["another schema", { ...ok, schema: "oar.versions.v1" }, /not an oar.status.v1/],
    ["an extra field", { ...ok, extra: 1 }, /nothing else/],
    ["an unknown app", { ...ok, apps: [{ id: "x", install_failing_since: "2027-06-01T00:00:00Z" }] }, /not a recipe/],
    ["an empty entry", { ...ok, apps: [{ id: "a" }] }, /nothing to say/],
    ["two entries", { ...ok, apps: [{ id: "a", install_failing_since: "2027-06-01T00:00:00Z" }, { id: "a", install_failing_since: "2027-06-01T00:00:00Z" }] }, /more than one/],
    ["a date after the build", { ...ok, apps: [{ id: "a", install_failing_since: "2027-08-01T00:00:00Z" }] }, /before generated_at/],
    ["an unknown reason", dep({ reason: "boredom" }), /reason/],
    ["removed_after not 90 days later", dep({ removed_after: "2027-07-01T00:00:00Z" }), /90 days/],
    ["a successor without a maintainer", dep({ successor: "b" }), /only comes with reason maintainer/],
    ["a successor that is no recipe", dep({ reason: "maintainer", successor: "x" }), /not another recipe/],
    ["an app as its own successor", dep({ reason: "maintainer", successor: "a" }), /not another recipe/],
  ] as const) assert.throws(() => checkStatus(doc, recipes), why, what);
});

test("a withheld version is marked for as long as its file is there, and keeps its since", () => {
  const hold = (version: string, reason: "not-notarised" | "broken" = "not-notarised") =>
    new Map<string, Withholding>([["c", { id: "c", version, reason, withheld_by: "someone", withheld_on: "2027-06-30", issue: 42 }]]);
  const first = buildStatus(build("2027-07-01T00:00:00Z"), versions({ c: "2027-06-30T00:00:00Z" }), null, new Map(), hold("2.4.1"));
  assert.deepEqual(first.apps, [{ id: "c", withheld: { version: "2.4.1", since: "2027-07-01T00:00:00Z", reason: "not-notarised", issue: 42 } }]);
  assert.deepEqual(checkStatus(first, recipes), first);
  const later = buildStatus(build("2027-07-02T00:00:00Z"), versions({}), first, new Map(), hold("2.4.1"));
  assert.equal(later.apps[0]!.withheld!.since, "2027-07-01T00:00:00Z");
  // Another version or another reason is a new mark.
  assert.equal(buildStatus(build("2027-07-03T00:00:00Z"), versions({}), later, new Map(), hold("2.4.2")).apps[0]!.withheld!.since, "2027-07-03T00:00:00Z");
  assert.equal(buildStatus(build("2027-07-03T00:00:00Z"), versions({}), later, new Map(), hold("2.4.1", "broken")).apps[0]!.withheld!.since, "2027-07-03T00:00:00Z");
  // Without the file the mark is gone.
  assert.deepEqual(buildStatus(build("2027-07-03T00:00:00Z"), versions({}), later).apps, []);
});

test("the check refuses a withheld mark that does not fit", () => {
  const ok = { schema: "oar.status.v1", catalog: "oar", sequence: 1, generated_at: "2027-07-01T00:00:00Z" };
  const held = (w: Record<string, unknown>) => ({ ...ok, apps: [{ id: "a", withheld: { version: "1.2", since: "2027-06-01T00:00:00Z", reason: "signature", ...w } }] });
  assert.doesNotThrow(() => checkStatus(held({}), recipes));
  assert.doesNotThrow(() => checkStatus(held({ issue: 3 }), recipes));
  for (const [what, doc, why] of [
    ["no version", held({ version: undefined }), /withheld must have/],
    ["a version that is no version", held({ version: "../1" }), /withheld.version/],
    ["an unknown reason", held({ reason: "boredom" }), /withheld.reason/],
    ["a since after the build", held({ since: "2027-08-01T00:00:00Z" }), /withheld.since/],
    ["an issue that is no number", held({ issue: "3" }), /withheld.issue/],
    ["an extra field", held({ note: "x" }), /nothing else/],
  ] as const) {
    const clean = JSON.parse(JSON.stringify(doc));
    assert.throws(() => checkStatus(clean, recipes), why, what);
  }
});

// The conformance cases every catalog tool runs (tests/status-fixtures/README.md).
const FIXTURES = join(import.meta.dirname, "..", "tests", "status-fixtures");
for (const name of readdirSync(FIXTURES).filter((n) => !n.includes("."))) {
  test(`status-fixtures/${name}`, () => {
    const dir = join(FIXTURES, name);
    const c = JSON.parse(readFileSync(join(dir, "case.json"), "utf8")) as { recipes: string[]; catalog: string; sequence: number; generated_at: string; issues_url?: string; error?: string };
    const recipes = c.recipes.map((id) => ({ id }) as Recipe);
    const prevFile = join(dir, "previous.json");
    const previous = existsSync(prevFile) ? JSON.parse(readFileSync(prevFile, "utf8")) : null;
    const run = () => {
      const doc = buildStatus({ catalog: c.catalog, sequence: c.sequence, generated_at: c.generated_at, recipes }, null, previous, loadDeprecations(dir, c.recipes), loadWithholdings(dir, c.recipes), c.issues_url);
      // What is written must also pass the reader's check.
      return checkStatus(JSON.parse(JSON.stringify(doc)), recipes);
    };
    if (c.error) {
      assert.throws(run, (e: Error) => e.message.includes(c.error!), `refused with "${c.error}"`);
      assert.ok(!existsSync(join(dir, "expected.json")), "a refused case has no expected.json");
    } else {
      assert.deepEqual(run(), JSON.parse(readFileSync(join(dir, "expected.json"), "utf8")));
    }
  });
}

test("issues_url is an https link to a folder of issues, and nothing else", () => {
  for (const ok of ["https://github.com/openapprepo/oar-catalog/issues", "https://example.com/acme/issues"]) assert.ok(issuesUrl(ok), ok);
  for (const no of ["http://example.com/issues", "https://example.com/issues/", "https://u:p@example.com/issues", "https://example.com:8443/issues", "https://example.com/issues?x=1", "https://example.com/issues#a", "https://localhost/issues", `https://example.com/${"x".repeat(300)}`, 12]) assert.ok(!issuesUrl(no), String(no));
});

test("the file says the term of every app: its own in its entry, the standard one at the top", () => {
  const at = "2027-07-01T00:00:00Z";
  const seen = versions({ a: "2026-12-01T00:00:00Z", b: "2026-12-01T00:00:00Z", c: "2027-06-01T00:00:00Z" });
  const doc = buildStatus({ ...build(at), min_update_frequency: 180 }, seen, null);
  assert.equal(doc.min_update_frequency, 180);
  assert.deepEqual(doc.apps.map((e) => [e.id, e.min_update_frequency, e.deprecated?.reason]), [["a", undefined, "no-update"], ["b", 365, undefined]]);
  assert.deepEqual(checkStatus(JSON.parse(JSON.stringify(doc)), recipes), doc);
  // The first build with terms still reads a published file without them: the dates of its marks stay.
  const before = buildStatus(build("2027-06-15T00:00:00Z"), seen, null);
  assert.ok(!("min_update_frequency" in before) && before.apps.every((e) => !("min_update_frequency" in e)));
  assert.equal(buildStatus({ ...build(at), min_update_frequency: 180 }, seen, before).apps[0]!.deprecated!.since, "2027-06-15T00:00:00Z");
  for (const no of [29, 1826, 180.5, "180", true]) {
    assert.throws(() => checkStatus({ ...doc, min_update_frequency: no }, recipes), /min_update_frequency/);
    assert.throws(() => checkStatus({ ...doc, apps: [{ id: "b", min_update_frequency: no }] }, recipes), /min_update_frequency/);
  }
});
