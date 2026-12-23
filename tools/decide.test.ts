// The decision of a maintainer about an app that may have stopped, written down (tools/decide.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
import { parse } from "yaml";
import { checkAccepted } from "./accepted.ts";
import { decide, type Asked, type Now } from "./decide.ts";
import { checkDeprecation, inForce } from "./deprecated.ts";
import { issueBody, lastDay, readIssue, type Sign } from "./discontinued.ts";
import { buildStatus } from "./status.ts";
import { checkRecipe } from "./recipe.ts";

// Its own copy: a recipe in the catalog can be taken out.
const recipe = `id: the-unarchiver
name: The Unarchiver
vendor: MacPaw Way Ltd
bundle_id: com.macpaw.site.theunarchiver
team_id: S8EX82NJP6
homepage: https://theunarchiver.com/
description: Opens archive files in many formats, such as RAR, 7z, Zip and Tar.
category: utilities
install:
  format: zip
  version_from:
    type: sparkle
    feed: https://updateinfo.devmate.com/com.macpaw.site.theunarchiver/updates.xml
  blocking:
    - com.macpaw.site.theunarchiver
  self_updates: true
  app: The Unarchiver.app
uninstall:
  quit:
    - com.macpaw.site.theunarchiver
  remove:
    - /Applications/The Unarchiver.app
  remove_user_data:
    - ~/Library/Caches/cx.c3.theunarchiver
    - ~/Library/Cookies/cx.c3.theunarchiver.binarycookies
    - ~/Library/Preferences/cx.c3.theunarchiver.plist
    - ~/Library/Saved Application State/cx.c3.theunarchiver.savedState
aliases: []
sources:
  installomator: theunarchiver
  homebrew: the-unarchiver
`;
const TODAY = "2026-12-23";
const sign = (kind: Sign["kind"], text: string): Sign => ({ kind, text, since: "2026-12-22", hash: "aaaaaaaa" });
const brew = sign("homebrew", "Homebrew marks its cask `x` as discontinued by its vendor since 2026-12-22 ([cask](https://formulae.brew.sh/cask/x)).");
const old = sign("quiet", "Its latest version `4.3.9` is from 2025-03-18 (signed by the developer), 1000 days ago.");
const body = (...signs: Sign[]) => issueBody({ id: "the-unarchiver", name: "The Unarchiver", signs, issue: true, open: true }, [], TODAY);
const asked = (choice: Asked["choice"], b: string): Asked => ({ choice, issue: 12, body: b, by: "octocat", today: TODAY });
const now = (o: Partial<Now> = {}): Now => ({ recipe, accepted: null, exists: (id) => id === "keka", ...o });

test("stopped: a file in deprecated/, with the last day and the successor from the issue", () => {
  const d = decide(asked("stopped", body(brew)), now());
  assert.deepEqual([...d.files.keys()], ["deprecated/the-unarchiver.yaml"]);
  assert.deepEqual(checkDeprecation("the-unarchiver.yaml", parse([...d.files.values()][0]!)), { id: "the-unarchiver", reason: "Homebrew marks its cask x as discontinued by its vendor since 2026-12-22.", deprecated_by: "octocat", deprecated_on: TODAY, issue: 12 });
  assert.match(d.notes.join("\n"), /until 2027-01-06/);
  const filled = body(brew).replace("- Last day: none", "- Last day: 2027-03-01").replace("- Replaced by: none", "- Replaced by: `keka`").replaceAll("\n", "\r\n");
  const file = parse([...decide(asked("stopped", filled), now()).files.values()][0]!);
  assert.equal(file.last_day, "2027-03-01");
  assert.equal(file.successor, "keka");
  assert.throws(() => decide(asked("stopped", filled), now({ exists: () => false })), /no recipe has that ID/);
  assert.throws(() => decide(asked("stopped", body(brew).replace("- Last day: none", "- Last day: soon")), now()), /not a date/);
  assert.throws(() => decide(asked("stopped", "nothing"), now()), /no marker/);
});

test("stays: the finding is added to accepted/, and what is there is kept", () => {
  const first = decide(asked("stays", body(brew, old)), now()).files.get("accepted/the-unarchiver.yaml")!;
  assert.deepEqual(checkAccepted("the-unarchiver.yaml", parse(first)).findings.map((f) => [f.finding, f.kinds, f.accepted_on]), [["discontinued", ["homebrew"], TODAY]]);
  const other = "id: the-unarchiver\nfindings:\n  # why\n  - finding: strict-signature\n    kinds:\n      - a\n    reason: Looked at it, and it is fine.\n    accepted_by: octocat\n    accepted_on: \"2026-12-01\"\n";
  const both = decide(asked("stays", body(brew)), now({ accepted: other })).files.get("accepted/the-unarchiver.yaml")!;
  assert.match(both, /# why/);
  assert.deepEqual(checkAccepted("the-unarchiver.yaml", parse(both)).findings.map((f) => f.finding), ["strict-signature", "discontinued"]);
  const again = decide(asked("stays", body(sign("archived", "It is archived."))), now({ accepted: both })).files.get("accepted/the-unarchiver.yaml")!;
  assert.deepEqual(checkAccepted("the-unarchiver.yaml", parse(again)).findings.map((f) => f.kinds), [["a"], ["archived"]]);
  assert.throws(() => decide(asked("stays", body(old)), now()), /app finished/);
});

test("finished: a longer term in the recipe, and only that line", () => {
  const d = decide(asked("finished", body(old, sign("page", "Its homepage is gone."))), now());
  const text = d.files.get("recipes/the-unarchiver.yaml")!;
  assert.equal(text.replace("min_update_frequency: 1365\n", ""), recipe);
  assert.equal(checkRecipe("the-unarchiver.yaml", parse(text)).min_update_frequency, 1365);
  assert.ok(d.files.has("accepted/the-unarchiver.yaml"));
  assert.throws(() => decide(asked("finished", body(old)), now({ recipe: text })), /has that term already/);
});

test("the last day is read from what the vendor says, when it names one date to come", () => {
  const says = (s: string) => lastDay([sign("statement", s)], TODAY);
  assert.equal(says("X shuts down on March 1st, 2027."), "2027-03-01");
  assert.equal(says("X stops on 1 Mar 2027."), "2027-03-01");
  assert.equal(says("X stopped on 1 March 2026."), undefined);
  assert.equal(says("X stops on March 1, 2027 and its data goes on May 1, 2027."), undefined);
  assert.equal(says("X stops on 31 February 2027."), undefined);
  assert.equal(readIssue(body(sign("statement", "X stops on March 1, 2027.")))?.lastDay, "2027-03-01");
  // Text of others is never one of our fields or kinds.
  assert.equal(readIssue(body(sign("statement", "X <!-- homebrew -->")))?.signs[0]?.kind, "statement");
});

test("status.json marks the app only after its last day", () => {
  const d = checkDeprecation("a.yaml", { id: "a", reason: "It stops.", last_day: "2027-03-01", deprecated_by: "octocat", deprecated_on: TODAY });
  assert.equal(inForce(d, "2027-03-01T23:59:59Z"), false);
  assert.equal(inForce(d, "2027-03-02T00:00:00Z"), true);
  const at = (generated_at: string) => buildStatus({ catalog: "x", sequence: 1, generated_at, recipes: [{ id: "a" }] as never }, null, null, new Map([["a", d]])).apps;
  assert.deepEqual(at("2027-03-01T12:00:00Z"), []);
  assert.equal(at("2027-03-02T12:00:00Z")[0]?.deprecated?.reason, "maintainer");
});
