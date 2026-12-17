// The history of each app: a line only when the version or the MDM facts change, a year of lines and always the last
// 40, and a file that is written byte for byte the same when nothing happened.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { facts, HISTORY_SCHEMA, keep, KEEP_LINES, nextHistory, parseHistory, writeHistory, type HistoryEntry } from "./history.ts";
import type { MdmInfo } from "./site.ts";

const APP = { id: "x-app", name: "X App" };
const mdm = (over: Partial<MdmInfo> = {}): MdmInfo => ({
  status: "analysed", analysed: { version: "1.0", at: "2026-12-10T08:00:00Z", method: "install" },
  code: { identifier: "com.example.x", team_id: "ABCDE12345", designated_requirement: "anchor apple generic" },
  helpers: [{ path: "H.app", identifier_type: "bundleID", identifier: "com.example.x.helper", team_id: "OTHER12345" }],
  declared_privacy: ["Camera"], system_extensions: [], kernel_extensions: [], background_items: [{ kind: "daemon", label: "com.example.x.d", found_in: "install" }],
  notifications: true, advice: [], ...over,
});
const T0 = "2026-12-10T08:00:00Z";

test("the facts of an analysed entry, sorted; nothing for a pending or failed one", () => {
  assert.deepEqual(facts(mdm()), [
    { type: "team_id", value: "ABCDE12345" },
    { type: "requirement", value: "anchor apple generic" },
    { type: "helper", value: "com.example.x.helper (Team ID OTHER12345)" },
    { type: "privacy", value: "Camera" },
    { type: "background", value: "daemon com.example.x.d" },
    { type: "notifications", value: "can post notifications" },
  ]);
  assert.equal(facts({ status: "pending" }), undefined);
  assert.equal(facts({ status: "failed", reason: "download-failed" }), undefined);
  assert.equal(facts(undefined), undefined);
});

test("the first run records the version and every fact once", () => {
  const h = nextHistory(undefined, APP, { version: "1.0", first_seen: T0, app_signed_at: "2026-12-09T00:00:00Z" }, mdm(), "2026-12-10T09:00:00Z");
  assert.equal(h.schema, HISTORY_SCHEMA);
  assert.equal(h.entries.length, 2);
  assert.deepEqual(h.entries.find((e) => e.kind === "version"), { kind: "version", at: T0, version: "1.0", signed_at: "2026-12-09T00:00:00Z" });
  const first = h.entries.find((e) => e.kind === "mdm") as Extract<HistoryEntry, { kind: "mdm" }>;
  assert.equal(first.first, true);
  assert.equal(first.added.length, 6);
  assert.deepEqual(first.removed, []);
});

test("nothing new is no line, and the file is the same", () => {
  const h1 = nextHistory(undefined, APP, { version: "1.0", first_seen: T0 }, mdm(), "2026-12-10T09:00:00Z");
  const h2 = nextHistory(h1, APP, { version: "1.0", first_seen: T0 }, mdm(), "2026-12-10T10:00:00Z");
  assert.equal(JSON.stringify(h2), JSON.stringify(h1));
  // No version this time, a pending analysis: not a change either.
  const h3 = nextHistory(h1, APP, undefined, { status: "pending" }, "2026-12-10T11:00:00Z");
  assert.equal(JSON.stringify(h3), JSON.stringify(h1));
});

test("a new version and a change in the facts each get a line, newest first", () => {
  const h1 = nextHistory(undefined, APP, { version: "1.0", first_seen: T0 }, mdm(), "2026-12-10T09:00:00Z");
  const m2 = mdm({ analysed: { version: "1.1", at: "2026-12-12T08:30:00Z", method: "install" }, declared_privacy: ["Microphone"], system_extensions: [{ bundle_id: "com.example.x.net", team_id: "ABCDE12345", types: ["network"] }] });
  const h2 = nextHistory(h1, APP, { version: "1.1", first_seen: "2026-12-12T08:00:00Z" }, m2, "2026-12-12T09:00:00Z");
  assert.deepEqual(h2.entries.slice(0, 2), [
    { kind: "mdm", at: "2026-12-12T08:30:00Z", version: "1.1", added: [{ type: "privacy", value: "Microphone" }, { type: "system_extension", value: "com.example.x.net (network)" }], removed: [{ type: "privacy", value: "Camera" }] },
    { kind: "version", at: "2026-12-12T08:00:00Z", version: "1.1", previous: "1.0" },
  ]);
  assert.equal(h2.state.version, "1.1");
  assert.equal(h2.entries.length, 4);
});

test("a year of lines is kept, and always the newest 40", () => {
  const now = "2027-12-20T00:00:00Z";
  const line = (at: string, i: number): HistoryEntry => ({ kind: "version", at, version: `1.${i}` });
  const old = Array.from({ length: 50 }, (_, i) => line(`2026-0${1 + (i % 9)}-01T00:00:00Z`, i)).sort((a, b) => b.at.localeCompare(a.at));
  assert.equal(keep(old, now).length, KEEP_LINES);
  const recent = Array.from({ length: 60 }, (_, i) => line(new Date(Date.parse("2027-06-01T00:00:00Z") + i * 86400_000).toISOString().replace(/\.\d{3}Z$/, "Z"), i)).reverse();
  assert.equal(keep([...recent, ...old], now).length, 60);
});

test("a file this tool did not write is refused", () => {
  assert.throws(() => parseHistory({ schema: "other" }, "x-app"));
  assert.throws(() => parseHistory({ schema: HISTORY_SCHEMA, id: "y-app", name: "Y", state: {}, entries: [] }, "x-app"));
  assert.throws(() => parseHistory({ schema: HISTORY_SCHEMA, id: "x-app", name: "X", state: {}, entries: [{ kind: "version", at: "yesterday", version: "1" }] }, "x-app"));
  assert.throws(() => parseHistory({ schema: HISTORY_SCHEMA, id: "x-app", name: "X", state: {}, entries: [{ kind: "mdm", at: T0, added: [{ type: "evil", value: "x" }], removed: [] }] }, "x-app"));
});

test("the command moves every app on from the branch, and refuses a missing branch folder", () => {
  const dist = mkdtempSync(join(tmpdir(), "oar-history-"));
  writeFileSync(join(dist, "recipes.json"), JSON.stringify({ recipes: [APP, { id: "b-app", name: "B App" }] }));
  writeFileSync(join(dist, "mdm.json"), JSON.stringify({ apps: [{ id: "x-app", ...mdm() }, { id: "b-app", status: "pending" }] }));
  writeFileSync(join(dist, "versions.json"), JSON.stringify({ versions: [{ id: "x-app", version: "1.0", first_seen: T0 }] }));
  assert.deepEqual(writeHistory(dist, undefined, "2026-12-10T09:00:00Z"), { apps: 2, changed: 1 });
  const first = readFileSync(join(dist, "site", "history", "x-app.json"), "utf8");
  const branch = join(dist, "branch");
  mkdirSync(branch);
  writeFileSync(join(branch, "x-app.json"), first);
  assert.deepEqual(writeHistory(dist, branch, "2026-12-10T10:00:00Z"), { apps: 2, changed: 0 });
  assert.equal(readFileSync(join(dist, "site", "history", "x-app.json"), "utf8"), first);
  assert.throws(() => writeHistory(dist, join(dist, "nowhere"), "2026-12-10T10:00:00Z"), /does not exist/);
});

test("a version from before first_seen was kept is marked, ordered by its release date, and later dates are filled in", () => {
  const h1 = nextHistory(undefined, APP, { version: "6.5.2", last_modified: "2026-11-20T10:00:00Z" }, undefined, "2026-12-17T15:10:27Z");
  assert.deepEqual(h1.entries, [{ kind: "version", at: "2026-11-20T10:00:00Z", version: "6.5.2", file_date: "2026-11-20T10:00:00Z", first_seen_unknown: true }]);
  const h2 = nextHistory(h1, APP, { version: "6.5.2", last_modified: "2026-11-20T10:00:00Z", app_signed_at: "2026-11-19T08:00:00Z" }, undefined, "2026-12-17T16:10:00Z");
  assert.equal((h2.entries[0] as { signed_at?: string }).signed_at, "2026-11-19T08:00:00Z");
  const h3 = nextHistory(h2, APP, { version: "6.5.2", last_modified: "2026-11-20T10:00:00Z", app_signed_at: "2026-11-19T08:00:00Z" }, undefined, "2026-12-17T17:10:00Z");
  assert.equal(JSON.stringify(h3), JSON.stringify(h2));
});
