// The list of recent changes: a first run records only, later runs list added and removed apps and new versions, an
// app whose version could not be read this time is not a change, and the list never grows past 100.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { CHANGES_SCHEMA, current, MAX_EVENTS, nextChanges, parseChanges, type Changes } from "./changes.ts";

const catalog = (...apps: [string, string][]) => ({ schema: "oar.catalog.v1", apps: apps.map(([id, name]) => ({ id, name })) });
const versions = (...vs: [string, string][]) => ({ schema: "oar.versions.v1", versions: vs.map(([id, version]) => ({ id, version })) });
const T1 = "2026-12-07T12:00:00Z";
const T2 = "2026-12-07T18:00:00Z";
const T3 = "2026-12-08T00:00:00Z";

test("the first run records the catalog without events", () => {
  const c = nextChanges(undefined, current(catalog(["zeta", "Zeta"], ["alpha", "Alpha"]), versions(["alpha", "1.0"])), T1);
  assert.equal(c.schema, CHANGES_SCHEMA);
  assert.equal(c.tracking_since, T1);
  assert.deepEqual(c.events, []);
  assert.deepEqual(c.state, { alpha: { name: "Alpha", version: "1.0" }, zeta: { name: "Zeta" } });
});

test("added, removed and new versions are listed, newest run first", () => {
  const first = nextChanges(undefined, current(catalog(["alpha", "Alpha"], ["beta", "Beta"]), versions(["alpha", "1.0"])), T1);
  const second = nextChanges(first, current(catalog(["alpha", "Alpha"], ["gamma", "Gamma"]), versions(["alpha", "1.1"], ["gamma", "3"])), T2);
  assert.deepEqual(second.events, [
    { at: T2, kind: "added", id: "gamma", name: "Gamma", version: "3" },
    { at: T2, kind: "version", id: "alpha", name: "Alpha", version: "1.1", previous: "1.0" },
    { at: T2, kind: "removed", id: "beta", name: "Beta" },
  ]);
  assert.equal(second.tracking_since, T1);
  const third = nextChanges(second, current(catalog(["alpha", "Alpha"], ["gamma", "Gamma"]), versions(["alpha", "1.2"], ["gamma", "3"])), T3);
  assert.deepEqual(third.events.map((e) => [e.at, e.kind, e.id]), [
    [T3, "version", "alpha"], [T2, "added", "gamma"], [T2, "version", "alpha"], [T2, "removed", "beta"],
  ]);
});

test("a version that could not be read this time is kept and is not a change", () => {
  const first = nextChanges(undefined, current(catalog(["alpha", "Alpha"]), versions(["alpha", "1.0"])), T1);
  const missing = nextChanges(first, current(catalog(["alpha", "Alpha"]), versions()), T2);
  assert.deepEqual(missing.events, []);
  assert.equal(missing.state.alpha.version, "1.0");
  const back = nextChanges(missing, current(catalog(["alpha", "Alpha"]), versions(["alpha", "1.0"])), T3);
  assert.deepEqual(back.events, []);
  // Without versions.json at all, as when it could not be built.
  assert.deepEqual(nextChanges(first, current(catalog(["alpha", "Alpha"]), undefined), T2).events, []);
});

test("an app's first version ever is not a change", () => {
  const first = nextChanges(undefined, current(catalog(["alpha", "Alpha"]), versions()), T1);
  const second = nextChanges(first, current(catalog(["alpha", "Alpha"]), versions(["alpha", "1.0"])), T2);
  assert.deepEqual(second.events, []);
  assert.equal(second.state.alpha.version, "1.0");
});

test("versions of apps that are not in the catalog are ignored", () => {
  const c = current(catalog(["alpha", "Alpha"]), versions(["ghost", "9"]));
  assert.equal(c.versions.size, 0);
});

test("the list keeps the newest 100", () => {
  let c = nextChanges(undefined, current(catalog(["alpha", "Alpha"]), versions(["alpha", "0"])), T1);
  for (let i = 1; i <= 130; i++) {
    const at = new Date(Date.parse(T1) + i * 60_000).toISOString().replace(/\.\d{3}Z$/, "Z");
    c = nextChanges(c, current(catalog(["alpha", "Alpha"]), versions(["alpha", String(i)])), at);
  }
  assert.equal(c.events.length, MAX_EVENTS);
  assert.equal(c.events[0].version, "130");
  assert.equal(c.events.at(-1)!.version, "31");
  assert.doesNotThrow(() => parseChanges(JSON.parse(JSON.stringify(c))));
});

test("a previous file that this tool did not write is refused", () => {
  const good = nextChanges(undefined, current(catalog(["alpha", "Alpha"]), versions()), T1);
  const bad: unknown[] = [
    null,
    { ...good, schema: "other" },
    { ...good, events: [{ at: T1, kind: "added", id: "Bad Id", name: "x" }] },
    { ...good, events: [{ at: "yesterday", kind: "added", id: "alpha", name: "x" }] },
    { ...good, events: [{ at: T1, kind: "deleted", id: "alpha", name: "x" }] },
    { ...good, events: Array.from({ length: MAX_EVENTS + 1 }, () => ({ at: T1, kind: "added", id: "alpha", name: "x" })) },
    { ...good, state: { alpha: { name: "x".repeat(500) } } },
    { ...good, state: [] },
  ];
  for (const b of bad) assert.throws(() => parseChanges(b), JSON.stringify(b)?.slice(0, 80));
});

test("a bad app in catalog.json stops the run", () => {
  assert.throws(() => current({ apps: [{ id: "../x", name: "X" }] }, undefined));
  assert.throws(() => current({}, undefined));
});

test("the command writes dist/site with changes.json and changes.html", () => {
  const dist = mkdtempSync(join(tmpdir(), "changes-"));
  const tool = join(resolve(import.meta.dirname), "changes.ts");
  writeFileSync(join(dist, "catalog.json"), JSON.stringify(catalog(["alpha", "Alpha"])));
  writeFileSync(join(dist, "versions.json"), JSON.stringify(versions(["alpha", "1.0"])));
  execFileSync(process.execPath, [tool, "--first-run", "--dist", dist, "--now", T1]);
  const first: Changes = JSON.parse(readFileSync(join(dist, "site", "changes.json"), "utf8"));
  assert.deepEqual(first.events, []);
  assert.match(readFileSync(join(dist, "site", "changes.html"), "utf8"), /changes\.json/);

  const prev = join(dist, "previous.json");
  writeFileSync(prev, JSON.stringify(first));
  writeFileSync(join(dist, "versions.json"), JSON.stringify(versions(["alpha", "2.0"])));
  execFileSync(process.execPath, [tool, "--previous", prev, "--dist", dist, "--now", T2]);
  const second: Changes = JSON.parse(readFileSync(join(dist, "site", "changes.json"), "utf8"));
  assert.deepEqual(second.events, [{ at: T2, kind: "version", id: "alpha", name: "Alpha", version: "2.0", previous: "1.0" }]);

  // No usable previous file and no --first-run: refuse, so the workflow keeps the published history.
  writeFileSync(prev, "<html>not json</html>");
  assert.throws(() => execFileSync(process.execPath, [tool, "--previous", prev, "--dist", dist], { stdio: "pipe" }));
});

test("an app that was added before its version was read gets that version in its added line, once", () => {
  const start = nextChanges(undefined, current(catalog(["alpha", "Alpha"]), versions(["alpha", "1.0"])), T1);
  // Added without a version: the check has not read the app yet.
  const added = nextChanges(start, current(catalog(["alpha", "Alpha"], ["host", "Host"]), versions(["alpha", "1.0"])), T2);
  assert.deepEqual(added.events, [{ at: T2, kind: "added", id: "host", name: "Host" }]);
  // The first version arrives: no new line, the added line now says it, with the time the app was added.
  const read = nextChanges(added, current(catalog(["alpha", "Alpha"], ["host", "Host"]), versions(["alpha", "1.0"], ["host", "15.84.7"])), T3);
  assert.deepEqual(read.events, [{ at: T2, kind: "added", id: "host", name: "Host", version: "15.84.7" }]);
  assert.deepEqual(parseChanges(JSON.parse(JSON.stringify(read))).events, read.events);
  // A later version is a change of its own and leaves the added line alone.
  const newer = nextChanges(read, current(catalog(["alpha", "Alpha"], ["host", "Host"]), versions(["alpha", "1.0"], ["host", "15.85.0"])), "2026-12-08T06:00:00Z");
  assert.deepEqual(newer.events, [{ at: "2026-12-08T06:00:00Z", kind: "version", id: "host", name: "Host", version: "15.85.0", previous: "15.84.7" }, { at: T2, kind: "added", id: "host", name: "Host", version: "15.84.7" }]);
  // An app whose added line already has a version, or has no added line (it was there from the start), changes nothing.
  const from = nextChanges(undefined, current(catalog(["old", "Old"]), versions()), T1);
  assert.deepEqual(nextChanges(from, current(catalog(["old", "Old"]), versions(["old", "3.1"])), T2).events, []);
});
