// How often an app normally gets a new version: read from the messages of homebrew-cask, and unknown with too few releases.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { CaskMark } from "./homebrew.ts";
import { caskReleases, choose, feedReleases, MIN_RELEASES, readRhythm, rhythm, unusual } from "./rhythm.ts";

const NOW = Date.parse("2026-12-23T06:00:00Z");
const casks: CaskMark[] = [{ token: "logseq" }, { token: "new-name", old_tokens: ["old-name"] }, { token: "add" }];
/** `n` releases, `gap` days apart, the last on `last`. */
const every = (n: number, gap: number, last: string) => Array.from({ length: n }, (_, i) => ({ at: new Date(Date.parse(last) - i * gap * 86_400_000).toISOString().slice(0, 10) }));

test("a new version is read from the message of a commit, whatever Homebrew's form was then", () => {
  const log = ["2026-02-01\tlogseq 0.10.9,2", "2022-06-01\tUpdate logseq from 0.2.1 to 0.2.2 (#107872)", "2021-06-01\tUpdate logseq to 0.2.0", "2026-02-03\tlogseq 0.10.9,2",
    "2025-01-01\told-name 1.0 (#5)", "2026-01-01\tnew-name 2.0", "2026-01-02\tlogseq: remove", "2026-01-02\tadd livecheck quickhash (#106574)", "2026-01-02\tUpdate reflex.rb", "2026-01-02\tother 3.0", "x\tlogseq 9", ""].join("\n");
  assert.deepEqual([...caskReleases(log, casks)], [
    ["logseq", [{ at: "2021-06-01", version: "0.2.0" }, { at: "2022-06-01", version: "0.2.2" }, { at: "2026-02-01", version: "0.10.9,2" }]],
    ["new-name", [{ at: "2025-01-01", version: "1.0" }, { at: "2026-01-01", version: "2.0" }]],
  ]);
});

test("the rhythm is the usual and the longest pause of the last 3 years, or 5 with few releases", () => {
  const r = rhythm("a", "homebrew", [...every(10, 21, "2026-10-01"), { at: "2023-01-01" }], NOW)!;
  assert.deepEqual([r.releases, r.every, r.last.at], [10, 21, "2026-10-01"]);
  assert.equal(r.longest, 1180, "a pause that ended in these 3 years counts, also when it began before");
  assert.equal(rhythm("a", "homebrew", [...every(60, 21, "2026-10-01"), { at: "2020-01-01" }], NOW)?.longest, 21, "one that ended earlier does not");
  const slow = rhythm("a", "homebrew", every(8, 200, "2026-10-01"), NOW)!;
  assert.deepEqual([slow.releases, slow.every], [8, 200]);
  assert.equal(rhythm("a", "homebrew", [...every(6, 10, "2026-10-01"), ...every(6, 10, "2026-10-01")], NOW)?.longest, undefined, "two on one day are one");
  assert.equal(rhythm("a", "homebrew", [{ at: "2027-01-01" }, { at: "2015-01-01" }, { at: "soon" }], NOW), undefined);
});

test("too few releases is unknown, and the first source with a rhythm counts", () => {
  const few = rhythm("a", "homebrew", every(MIN_RELEASES - 1, 30, "2026-10-01"), NOW)!;
  assert.equal(few.every, undefined);
  assert.equal(unusual(few, 5000), false);
  const github = rhythm("a", "github", every(MIN_RELEASES, 30, "2026-10-01"), NOW)!;
  assert.equal(choose([few, undefined, github])?.source, "github");
  assert.equal(choose([rhythm("a", "feed", every(2, 9, "2026-10-01"), NOW), few])?.releases, MIN_RELEASES - 1);
  assert.equal(choose([undefined]), undefined);
});

test("quieter than usual is more than twice the longest pause, and at least two months", () => {
  assert.equal(unusual({ longest: 20 }, 60), false);
  assert.equal(unusual({ longest: 20 }, 61), true);
  assert.equal(unusual({ longest: 100 }, 200), false);
  assert.equal(unusual({ longest: 100 }, 201), true);
  assert.equal(unusual(undefined, 5000), false);
});

test("an appcast gives the date of every item, not one from its release notes", () => {
  const item = (d: string) => `<item><description><![CDATA[<pubDate>Mon, 01 Jan 2001 00:00:00 +0000</pubDate>]]></description><pubDate>${d}</pubDate></item>`;
  assert.deepEqual(feedReleases(`<rss>${item("Wed, 16 Sep 2026 10:00:00 +0000")}${item("soon")}${item("Tue, 01 Sep 2026 10:00:00 +0000")}</rss>`), [{ at: "2026-09-16" }, { at: "2026-09-01" }]);
});

test("a measured file is read entry by entry, and one that does not fit is left out", () => {
  const good = rhythm("a", "homebrew", every(9, 14, "2026-10-01"), NOW)!;
  const doc = { schema: "oar.rhythm.v1", measured_at: "2026-12-23T06:00:00Z", apps: [good, { ...good, id: "b", source: "guess" }, { ...good, id: "c", longest: "7" }, { ...good, id: "d", every: undefined }, null] };
  assert.deepEqual([...readRhythm(doc).keys()], ["a"]);
  for (const d of [undefined, null, {}, { schema: "oar.rhythm.v2", apps: [good] }]) assert.equal(readRhythm(d).size, 0);
});
