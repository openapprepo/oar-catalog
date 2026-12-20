import assert from "node:assert/strict";
import { test } from "node:test";
import type { Recipe } from "./recipe.ts";
import type { Deprecation } from "./deprecated.ts";
import { buildStatus, checkStatus, type StatusFile } from "./status.ts";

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

test("a held version stays from the published file until a person accepts that finding for that version", () => {
  const held = { version: "4.2.0", since: "2027-06-30T00:00:00Z", reason: "notarisation", note: "spctl: rejected (source=Unnotarized Developer ID)", reference_url: "https://github.com/openapprepo/oar-catalog/issues/1234" } as const;
  const published: StatusFile = { schema: "oar.status.v1", catalog: "oar", sequence: 1, generated_at: "2027-07-01T00:00:00Z", apps: [{ id: "c", held }] };
  assert.deepEqual(checkStatus(published, recipes), published);
  const kept = buildStatus(build("2027-07-02T00:00:00Z"), versions({}), published);
  assert.deepEqual(kept.apps, [{ id: "c", held }]);
  // Accepted for another version or another finding: still held.
  const other = buildStatus(build("2027-07-02T00:00:00Z"), versions({}), published, new Map(), new Map([["c", new Set(["notarisation 4.1.0", "signature 4.2.0"])]]));
  assert.deepEqual(other.apps, [{ id: "c", held }]);
  const accepted = buildStatus(build("2027-07-02T00:00:00Z"), versions({}), published, new Map(), new Map([["c", new Set(["notarisation 4.2.0"])]]));
  assert.deepEqual(accepted.apps, []);
});

test("the check refuses a held mark that does not fit", () => {
  const ok = { schema: "oar.status.v1", catalog: "oar", sequence: 1, generated_at: "2027-07-01T00:00:00Z" };
  const held = (h: Record<string, unknown>) => ({ ...ok, apps: [{ id: "a", held: { version: "1.0", since: "2027-06-01T00:00:00Z", reason: "signature", ...h } }] });
  assert.doesNotThrow(() => checkStatus(held({}), recipes));
  assert.doesNotThrow(() => checkStatus(held({ reason: "bundle-id", reference_url: "https://example.com/issues/1" }), recipes));
  for (const [what, doc, why] of [
    ["no version", { ...ok, apps: [{ id: "a", held: { since: "2027-06-01T00:00:00Z", reason: "signature" } }] }, /must have version/],
    ["an extra field", held({ by: "check" }), /nothing else/],
    ["a version that is no version", held({ version: "../1.0" }), /held.version/],
    ["a date after the build", held({ since: "2027-08-01T00:00:00Z" }), /held.since/],
    ["an unknown reason", held({ reason: "maintainer" }), /held.reason/],
    ["a note of two lines", held({ note: "one\ntwo" }), /held.note/],
    ["a link over http", held({ reference_url: "http://example.com/issues/1" }), /reference_url/],
    ["a link with a password", held({ reference_url: "https://a:b@example.com/x" }), /reference_url/],
    ["a link that is too long", held({ reference_url: `https://example.com/${"x".repeat(300)}` }), /reference_url/],
  ] as const) assert.throws(() => checkStatus(doc, recipes), why, what);
});
