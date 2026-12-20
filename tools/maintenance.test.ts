import assert from "node:assert/strict";
import { test } from "node:test";
import { report } from "./maintenance.ts";
import type { Recipe } from "./recipe.ts";

const r = (id: string, o: Partial<Recipe> = {}): Recipe => ({ id, install: { format: "dmg", version_from: { type: "extract" } }, ...o }) as Recipe;
const now = Date.parse("2026-12-15T08:00:00Z");

test("the report lists what needs work, oldest first, and leaves out what does not fit", () => {
  const recipes = [r("a-app"), r("b-app"), r("c-app", { min_update_frequency: 30 }), r("d-app")];
  const md = report(
    recipes,
    {
      versions: {
        versions: [
          { id: "a-app", version: "1.0", last_seen: "2026-12-10T00:00:00Z", first_seen: "2026-12-01T00:00:00Z" },
          { id: "b-app", version: "2.0", last_seen: "2026-12-12T00:00:00Z", first_seen: "2026-12-01T00:00:00Z" },
          { id: "c-app", version: "3.0", last_seen: "2026-12-15T07:00:00Z", first_seen: "2026-11-20T00:00:00Z" },
          { id: "../x", version: "9", last_seen: "2026-01-01T00:00:00Z" },
        ],
      },
      status: { apps: [{ id: "a-app", install_failing_since: "2026-12-14T00:00:00Z" }, { id: "nope", deprecated: { since: "2026-12-01T00:00:00Z", reason: "no-update" } }] },
      issues: [{ number: 7, title: "Version check: a-app | <b>", createdAt: "2026-12-13T08:00:00Z" }, { number: "x", title: "bad" }],
      stats: "",
    },
    now,
  );
  assert.match(md, /Not confirmed for more than 24 hours \(2\)[\s\S]*`a-app` \| 1\.0 \| 2026-12-10T00:00:00Z \| 5 days[\s\S]*`b-app`/);
  assert.match(md, /No entry at all \(1\): `d-app`/);
  assert.doesNotMatch(md, /\.\.\/x|nope/);
  assert.match(md, /#7 Version check: a-app {4}b  \| 2 days/);
  assert.match(md, /Install failing \(1\)\n\n- `a-app` since 2026-12-14T00:00:00Z \(1 day\)/);
  assert.match(md, /within 30 days without a new version \(1\)[\s\S]*`c-app` \| 3\.0 \| 2026-11-20 \| 2026-12-20/);
  assert.match(md, /## Deprecated \(0\)/);
});

test("the report lists withheld versions and says when the file can go", () => {
  const md = report(
    [r("a-app"), r("b-app"), r("c-app")],
    {
      versions: { versions: [{ id: "a-app", version: "2.4.1" }, { id: "b-app", version: "3.1" }] },
      status: {
        apps: [
          { id: "b-app", withheld: { version: "3.0", since: "2026-12-02T00:00:00Z", reason: "signature" } },
          { id: "a-app", withheld: { version: "2-4-1", since: "2026-12-01T00:00:00Z", reason: "not-notarised" } },
          { id: "c-app", withheld: { version: "1.0", since: "2026-12-03T00:00:00Z", reason: "broken" } },
        ],
      },
    },
    now,
  );
  assert.match(md, /## Withheld versions \(3\)/);
  assert.match(md, /`a-app` \| 2-4-1 \| not-notarised \| 2026-12-01T00:00:00Z \| still the current version \|\n\| `b-app` \| 3\.0 \| signature \| 2026-12-02T00:00:00Z \| 3\.1: the file can go \|\n\| `c-app` \| 1\.0 \| broken \| 2026-12-03T00:00:00Z \| no entry \|/);
});
