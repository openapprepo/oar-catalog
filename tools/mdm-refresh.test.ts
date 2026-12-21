// MDM facts on every app update, without the network: which apps are planned against the check state, and what of the
// macOS output is written.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { parse } from "yaml";
import { batchBody, changedFacts, checkHold, commitMessage, checkChecked, collect, decideHolds, groups, holdBody, holdTitle, LINUX_GROUP_SIZE, LINUX_MAX, planBackfill, planRefresh, planTodo, prBody, readState, RETRY_FAILED, stateJson, withholdingYaml, type Checked, type PlanOptions, type Todo } from "./mdm-refresh.ts";
import { DETECTOR, FULL_DETECTOR, type MdmEntry } from "./mdm.ts";
import { checkRecipe, type Recipe } from "./recipe.ts";
import { CI_BY, checkWithholding } from "./withheld.ts";

const ROOT = resolve(import.meta.dirname, "..");
const recipe = (id: string): Recipe => checkRecipe(`${id}.yaml`, parse(readFileSync(join(ROOT, "recipes", `${id}.yaml`), "utf8")));
const entry = (id: string): MdmEntry => JSON.parse(readFileSync(join(ROOT, "mdm", `${id}.json`), "utf8"));
/** As read with the current detection, so only a new version or file makes it due. */
const current = (e: MdmEntry): MdmEntry => {
  // Read in full with the current detection: a re-read of the privacy alone (privacy_reread) is then not there.
  const { privacy_reread: _, ...analysed } = e.analysed!;
  return { ...e, analysed: { ...analysed, detector: DETECTOR } };
};
const SHA = (c: string) => c.repeat(64);
const NOW = Date.parse("2026-12-14T06:00:00Z");

// coteditor: github, read at 7.2.0. a-better-finder-rename-11: extract. fork: a sparkle feed without a version.
const R = { cot: recipe("coteditor"), abfr: recipe("a-better-finder-rename-11"), fork: recipe("fork") };
const E = { cot: current(entry("coteditor")), abfr: current(entry("a-better-finder-rename-11")), fork: current(entry("fork")) };
const files = (m: Record<string, unknown>) => (id: string) => m[id];
const opts = (o: Partial<PlanOptions> = {}): PlanOptions => ({
  resolve: async (r) => ({ url: `https://${r.id}.example/app.dmg`, version: r.id === "coteditor" ? "7.2.0" : null }),
  head: async () => ({}),
  hash: async (url) => (url.includes("fork") ? E.fork.analysed!.source_sha256! : SHA("0")),
  versions: new Map([["a-better-finder-rename-11", { sha256: E.abfr.analysed!.source_sha256!, version: "11.62" }]]),
  now: () => NOW,
  ...o,
});
const all = [R.cot, R.abfr, R.fork];
const read = files({ coteditor: E.cot, "a-better-finder-rename-11": E.abfr, fork: E.fork });
const checked = (o: Partial<Checked> = {}): Checked => ({ version: "7.2.0", sha256: SHA("c"), at: "2026-12-10T00:00:00Z", result: "analysed", detector: DETECTOR, ...o });
const ids = (t: { id: string }[]) => t.map((x) => x.id);

test("an app whose source and file are unchanged is up to date", async () => {
  const p = await planRefresh(all, read, opts());
  assert.deepEqual([p.todo, p.waiting, p.current], [[], [], 3]);
});

test("a newer version from the source is planned; an older or equal one in another spelling is not", async () => {
  const at = async (v: string) => ids((await planRefresh([R.cot], read, opts({ resolve: async () => ({ url: "https://x.example/a.dmg", version: v }) }))).todo);
  assert.deepEqual(await at("7.2.1"), ["coteditor"]);
  assert.deepEqual(await at("7.10"), ["coteditor"]);
  assert.deepEqual(await at("7.2"), []);
  assert.deepEqual(await at("7.1.9"), []);
  const p = await planRefresh([R.cot], read, opts({ resolve: async () => ({ url: "https://x.example/a.dmg", version: "7.2.1\n<script>" }) }));
  assert.deepEqual(p.todo, []);
  assert.match(p.waiting[0]!.why, /not valid/);
});

test("the check state, not the analysed block, says what was last checked", async () => {
  // Facts unchanged at 7.2.1, so mdm/coteditor.json still says 7.2.0: 7.2.1 is not new again.
  const state = new Map([["coteditor", checked({ version: "7.2.1" })]]);
  const v721 = opts({ state, resolve: async () => ({ url: "https://x.example/a.dmg", version: "7.2.1" }) });
  assert.deepEqual(ids((await planRefresh([R.cot], read, v721)).todo), []);
  assert.deepEqual(ids((await planRefresh([R.cot], read, { ...v721, resolve: async () => ({ url: "https://x.example/a.dmg", version: "7.3" }) })).todo), ["coteditor"]);
  // The plan carries the version it expects, for a failed analysis to be recorded with.
  assert.deepEqual((await planRefresh([R.cot], read, { ...v721, resolve: async () => ({ url: "https://x.example/a.dmg", version: "7.3" }) })).todo[0], { id: "coteditor", why: "version 7.3, checked was 7.2.1", version: "7.3", sha256: null });
});

test("facts read with an older detection wait for the backfill, which takes them oldest first and hands on the state", async () => {
  const old = (e: MdmEntry): MdmEntry => ({ ...e, analysed: { ...e.analysed!, detector: undefined } });
  const oldRead = files({ coteditor: old(E.cot), "a-better-finder-rename-11": E.abfr, fork: old(E.fork) });
  // The hourly run opens no pull request per app for them.
  const p = await planRefresh(all, oldRead, opts());
  assert.deepEqual([p.todo, p.current], [[], 3]);
  const state = new Map([["a-better-finder-rename-11", checked({ detector: undefined, at: "2026-01-01T00:00:00Z" })]]);
  const b = planBackfill(all, oldRead, state, 2);
  // abfr: older in the check state, whatever its file says, and checked longest ago.
  assert.deepEqual(ids(b.todo), ["a-better-finder-rename-11", E.cot.analysed!.at < E.fork.analysed!.at ? "coteditor" : "fork"]);
  assert.match(b.todo[0]!.why, /older detection \(1, now \d+\)/);
  assert.deepEqual([b.more, b.waiting.length, b.current], [1, 1, 0]);
  assert.deepEqual(b.state["a-better-finder-rename-11"], state.get("a-better-finder-rename-11"));
  // Read with the current detection (state or file), failed, or never analysed: not the backfill's.
  const none = planBackfill(all, files({ coteditor: E.cot, fork: old(E.fork) }), new Map([["fork", checked({ result: "failed", detector: undefined })]]), 24);
  assert.deepEqual([none.todo, none.more], [[], 0]);
});

test("the privacy re-read on Linux takes, in one run, only apps whose other facts are current and whose file is known", () => {
  const at = (e: MdmEntry, detector: number | undefined, o: Partial<NonNullable<MdmEntry["analysed"]>> = {}): MdmEntry => ({ ...e, analysed: { ...e.analysed!, detector, ...o } });
  const re = files({ coteditor: at(E.cot, FULL_DETECTOR), "a-better-finder-rename-11": at(E.abfr, 3), fork: at(E.fork, FULL_DETECTOR, { source_sha256: null }) });
  const b = planBackfill(all, re, new Map(), LINUX_MAX, { linux: true });
  // abfr: read before FULL_DETECTOR, which macOS reads again. fork: the file it was read from is unknown.
  assert.deepEqual([ids(b.todo), b.more, b.current], [["coteditor"], 0, 2]);
  // A re-read that already happened, in the file or in the check state, is not done again.
  const done = { at: "2026-12-21T10:00:00Z", detector: DETECTOR, platform: "linux" as const };
  assert.deepEqual(planBackfill(all, files({ coteditor: at(E.cot, FULL_DETECTOR, { privacy_reread: done }) }), new Map(), LINUX_MAX, { linux: true }).todo, []);
  assert.deepEqual(planBackfill(all, re, new Map([["coteditor", checked({ detector: DETECTOR })]]), LINUX_MAX, { linux: true }).todo, []);
  // In groups of LINUX_GROUP_SIZE for the Linux jobs.
  const many = Array.from({ length: LINUX_GROUP_SIZE + 1 }, (_, i) => ({ id: `app-${i}` }));
  assert.deepEqual(groups(many, LINUX_GROUP_SIZE).map((g) => g.ids.split(" ").length), [LINUX_GROUP_SIZE, 1]);
});

test("a failed analysis is tried again after a week, or at once for a newer version", async () => {
  const failed = (at: number) => new Map([["coteditor", checked({ version: "7.2.1", result: "failed", at: new Date(at).toISOString().replace(/\.\d{3}Z$/, "Z") })]]);
  const v = (state: Map<string, Checked>, version: string) => opts({ state, resolve: async () => ({ url: "https://x.example/a.dmg", version }) });
  const recent = await planRefresh([R.cot], read, v(failed(NOW - 86400_000), "7.2.1"));
  assert.deepEqual([recent.todo, recent.waiting], [[], [{ id: "coteditor", why: "its last analysis failed less than a week ago" }]]);
  assert.deepEqual(ids((await planRefresh([R.cot], read, v(failed(NOW - RETRY_FAILED), "7.2.1"))).todo), ["coteditor"]);
  assert.deepEqual(ids((await planRefresh([R.cot], read, v(failed(NOW - 86400_000), "7.2.2"))).todo), ["coteditor"]);
});

test("extract and page apps follow the version in the signed versions.json", async () => {
  const p = await planRefresh([R.abfr], read, opts({ versions: new Map([["a-better-finder-rename-11", { version: "11.63" }]]) }));
  assert.deepEqual(p.todo, [{ id: "a-better-finder-rename-11", why: "versions.json names another version (11.63) than the one checked for 11.62", version: "11.63", sha256: null }]);
  const none = await planRefresh([R.abfr], read, opts({ versions: null }));
  assert.deepEqual([none.todo, ids(none.waiting)], [[], ["a-better-finder-rename-11"]]);
  const unlisted = await planRefresh([R.abfr], read, opts({ versions: new Map() }));
  assert.deepEqual(ids(unlisted.todo), ["a-better-finder-rename-11"]);
});

test("without a version a HEAD comes first, then a hash within the budget; a hash that matches is remembered", async () => {
  const head = { size: 1234, lastModified: "2026-12-01T00:00:00Z" };
  let hashed = 0;
  const p = await planRefresh([R.fork], read, opts({ head: async () => head, hash: async () => (hashed++, E.fork.analysed!.source_sha256!) }));
  assert.deepEqual([p.todo, p.current, hashed], [[], 1, 1]);
  assert.deepEqual(p.state.fork, { version: E.fork.analysed!.version, sha256: E.fork.analysed!.source_sha256, at: E.fork.analysed!.at, result: "analysed", size: 1234, last_modified: "2026-12-01T00:00:00Z", detector: DETECTOR });
  // Next run: the same HEAD, no hash.
  const again = await planRefresh([R.fork], read, opts({ state: new Map(Object.entries(p.state)), head: async () => head, hash: async () => (hashed++, SHA("9")) }));
  assert.deepEqual([again.todo, again.current, hashed], [[], 1, 1]);
  // A server that refuses HEAD is hashed all the same.
  const refused = await planRefresh([R.fork], read, opts({ head: async () => Promise.reject(new Error("HEAD: HTTP 405")) }));
  assert.deepEqual([refused.todo, refused.current], [[], 1]);
  // Another file.
  const fork2 = files({ fork: { ...E.fork, analysed: { ...E.fork.analysed!, source_sha256: SHA("1") } } });
  assert.deepEqual(ids((await planRefresh([R.fork], fork2, opts())).todo), ["fork"]);
  // The hashing starts at another app every six-hour slot.
  const two = [R.fork, { ...R.fork, id: "fork-2" }];
  const order = async (now: number) => {
    const seen: string[] = [];
    await planRefresh(two, files({ fork: E.fork, "fork-2": { ...E.fork, id: "fork-2" } }), opts({ now: () => now, hash: async (url) => (seen.push(url), SHA("0")) }));
    return seen;
  };
  assert.notDeepEqual(await order(0), await order(6 * 3600_000));
  let t = 0;
  const late = await planRefresh([R.fork], fork2, opts({ hashBudget: 10, now: () => NOW + (t += 20) }));
  assert.deepEqual([late.todo, ids(late.waiting)], [[], ["fork"]]);
});

test("a source or hash that fails is a warning and the app waits for the next run", async () => {
  const warnings: string[] = [];
  const p = await planRefresh(all, read, opts({ resolve: async () => Promise.reject(new Error("fetch failed")), hash: async () => Promise.reject(new Error("hash: HTTP 500")), warn: (m) => warnings.push(m) }));
  assert.deepEqual([p.todo, ids(p.waiting), p.current], [[], ["coteditor", "fork"], 1]);
  assert.ok(warnings.every((w) => /next run$/.test(w)));
});

test("recipes without analysed facts are always taken, first; then the ones checked longest ago, at most max", async () => {
  const r = files({ coteditor: { ...E.cot, analysed: { ...E.cot.analysed!, at: "2020-01-01T00:00:00Z" } }, fork: { id: "fork", status: "pending" } });
  const p = await planRefresh(all, r, opts({ max: 3, resolve: async () => ({ url: "https://x.example/a.dmg", version: "99" }) }));
  assert.deepEqual(ids(p.todo), ["a-better-finder-rename-11", "fork", "coteditor"]);
  // The hourly budget by default: 2.
  const hourly = await planRefresh(all, r, opts({ resolve: async () => ({ url: "https://x.example/a.dmg", version: "99" }) }));
  assert.deepEqual(ids(hourly.todo), ["a-better-finder-rename-11", "fork"]);
  assert.match(p.todo[0]!.why, /no MDM facts yet/);
  assert.match(p.todo[1]!.why, /pending/);
  const old = (id: string, at: string) => ({ ...E.cot, id, analysed: { ...E.cot.analysed!, at } });
  const rs = ["a", "b", "c"].map((id) => ({ ...R.cot, id }));
  const three = files({ a: old("a", "2026-12-03T00:00:00Z"), b: old("b", "2026-12-01T00:00:00Z"), c: old("c", "2026-12-02T00:00:00Z") });
  const capped = await planRefresh(rs, three, opts({ max: 2, resolve: async () => ({ url: "https://x.example/a.dmg", version: "8" }) }));
  assert.deepEqual(ids(capped.todo), ["b", "c"]);
  assert.match(capped.waiting[0]!.why, /more than 2 apps/);
  const warnings: string[] = [];
  const byHand = await planRefresh(all, read, opts({ ids: ["fork", "nope"], warn: (m) => warnings.push(m) }));
  assert.deepEqual([ids(byHand.todo), warnings], [["fork"], ["nope: no such recipe"]]);
});

test("the check state from an artifact keeps only entries that fit, of existing recipes", () => {
  const recipes = new Map([["coteditor", R.cot], ["fork", R.fork]]);
  const s = readState({ coteditor: checked({ etag: '"abc"' }), fork: { ...checked(), extra: 1 }, nope: checked(), "../x": checked() }, recipes);
  assert.deepEqual([...s.keys()], ["coteditor"]);
  assert.equal(checkChecked({ ...checked(), version: "1\n2" }), null);
  assert.equal(checkChecked({ ...checked(), result: "maybe" }), null);
  assert.equal(checkChecked({ ...checked(), etag: 'W/"weak"' }), null);
  assert.deepEqual(checkChecked({ ...checked(), facts: "same" })?.facts, "same");
  assert.equal(checkChecked({ ...checked(), facts: "maybe" }), null);
  assert.equal(checkChecked({ ...checked(), result: "failed", facts: "new" }), null);
  assert.deepEqual(readState("junk", recipes), new Map());
  assert.deepEqual(JSON.parse(stateJson(s)), { coteditor: checked({ etag: '"abc"' }) });
});

test("one app per macOS job, and a plan from another job only yields existing ids with valid values", () => {
  assert.deepEqual(groups(Array.from({ length: 3 }, (_, i) => ({ id: `app-${i}` }))).map((g) => [g.group, g.ids]), [[1, "app-0"], [2, "app-1"], [3, "app-2"]]);
  assert.deepEqual(groups(Array.from({ length: 17 }, (_, i) => ({ id: `app-${i}` })), 8).map((g) => [g.group, g.ids.split(" ").length]), [[1, 8], [2, 8], [3, 1]]);
  assert.deepEqual(groups([]), []);
  const recipes = new Map([["coteditor", R.cot], ["fork", R.fork]]);
  assert.deepEqual(planTodo({ todo: [{ id: "fork", version: "1.0", sha256: "x" }, { id: "../x" }, { id: "nope" }, { id: "fork" }, { id: "coteditor", version: "a\nb" }] }, recipes), [
    { id: "fork", why: "", version: "1.0", sha256: null },
    { id: "coteditor", why: "", version: null, sha256: null },
  ]);
  assert.deepEqual(planTodo("junk", recipes), []);
});

const recipes = new Map([["coteditor", R.cot], ["fork", R.fork], ["a-better-finder-rename-11", R.abfr]]);
const todo = (...list: string[]): Todo[] => list.map((id) => ({ id, why: "", version: "9.9", sha256: SHA("9") }));
const fresh = (e: MdmEntry, o: Partial<MdmEntry> = {}, a: Partial<NonNullable<MdmEntry["analysed"]>> = {}): MdmEntry => ({ ...structuredClone(e), ...o, analysed: { ...e.analysed!, version: "7.2.1", source_sha256: SHA("a"), at: "2026-12-14T05:30:00Z", ...a } });
const outDir = (m: Record<string, unknown>) => {
  const dir = mkdtempSync(join(tmpdir(), "mdm-refresh-"));
  for (const [name, v] of Object.entries(m)) writeFileSync(join(dir, name), typeof v === "string" ? v : JSON.stringify(v));
  return dir;
};

test("a new version with the same facts writes nothing, also when lists come in another order", () => {
  const shuffled = fresh(E.cot, { background_items: [...E.cot.background_items!].reverse(), helpers: [...E.cot.helpers!].reverse() });
  const c = collect(outDir({ "coteditor.json": shuffled }), todo("coteditor"), recipes, read, NOW);
  assert.deepEqual(c.writes, []);
  assert.deepEqual(c.settled, [{ id: "coteditor", why: "facts unchanged at 7.2.1", checked: { version: "9.9", sha256: SHA("9"), at: "2026-12-14T06:00:00Z", result: "analysed", detector: DETECTOR, facts: "same" } }]);
  const items = [{ kind: "agent" as const, label: "b.x", found_in: "app" as const }, { kind: "daemon" as const, label: "a.x", found_in: "install" as const }];
  assert.deepEqual(changedFacts({ ...E.cot, background_items: items }, { ...E.cot, background_items: [...items].reverse() }), []);
  assert.deepEqual(changedFacts({ ...E.cot, background_items: items }, { ...E.cot, background_items: items.slice(1) }), ["background_items"]);
  // Facts of DETECTOR 4 that find nothing are no change against facts read before them.
  assert.deepEqual(changedFacts(E.cot, { ...E.cot, app_extensions: [], notification_senders: [] }), []);
  assert.deepEqual(changedFacts(E.cot, { ...E.cot, app_extensions: [{ bundle_id: "a.b", team_id: "ABCDE12345", extension_point: "com.apple.FinderSync", path: "Contents/PlugIns/A.appex" }] }), ["app_extensions"]);
});

test("changed facts are written as the checked entry, with what changed and the advice of a person", () => {
  const added = fresh(E.cot, { declared_privacy: [...E.cot.declared_privacy!, "Camera"].sort() });
  assert.deepEqual(collect(outDir({ "coteditor.json": { ...added, smuggled: true } }), todo("coteditor"), recipes, read, NOW).settled[0]!.why, "the facts from the run do not pass the check");
  const advice = [{ service: "Accessibility", target: "app", reason: "It moves windows of other apps." }];
  const c = collect(outDir({ "coteditor.json": added }), todo("coteditor"), recipes, files({ coteditor: { ...E.cot, advice } }), NOW);
  assert.equal(c.writes.length, 1);
  assert.deepEqual(c.writes[0]!.change, { id: "coteditor", from: "7.2.0", to: "7.2.1", changed: ["declared_privacy"], first: false });
  assert.deepEqual(JSON.parse(c.writes[0]!.data.toString()), { ...added, advice });
  // What plan compared with is recorded: here the source said 9.9 (todo), whatever the app calls itself.
  assert.deepEqual(c.writes[0]!.checked, { version: "9.9", sha256: SHA("9"), at: "2026-12-14T06:00:00Z", result: "analysed", detector: DETECTOR, facts: "new" });
  const byHand = collect(outDir({ "coteditor.json": added }), [{ id: "coteditor", why: "", version: null, sha256: null }], recipes, read, NOW);
  assert.deepEqual([byHand.writes[0]!.checked.version, byHand.writes[0]!.checked.sha256], ["7.2.1", SHA("a")]);
  // Against the file on an open pull request that already has these facts: nothing more to write.
  const onPr = collect(outDir({ "coteditor.json": added }), todo("coteditor"), recipes, files({ coteditor: added }), NOW);
  assert.deepEqual([onPr.writes, onPr.settled[0]!.why], [[], "facts unchanged at 7.2.1"]);
  // A first analysis of a recipe that had none.
  assert.deepEqual(collect(outDir({ "coteditor.json": added }), todo("coteditor"), recipes, files({}), NOW).writes[0]!.change, { id: "coteditor", from: null, to: "7.2.1", changed: [], first: true });
});

test("a failed analysis is recorded as failed and never replaces analysed facts; a missing one is not recorded", () => {
  const dir = outDir({
    "coteditor.json": fresh(E.cot, { declared_privacy: [] }, { method: "static" }),
    "fork.json": { id: "fork", status: "failed", reason: "not-verified" },
    "other.json": fresh(E.cot),
  });
  const c = collect(dir, todo("coteditor", "fork", "a-better-finder-rename-11"), recipes, read, NOW);
  assert.deepEqual(c.writes, []);
  assert.deepEqual(c.settled.map((s) => [s.id, s.checked?.result ?? null]), [["coteditor", "failed"], ["fork", "failed"], ["a-better-finder-rename-11", null]]);
  assert.match(c.settled[0]!.why, /install test did not finish/);
  assert.match(c.settled[1]!.why, /failed \(not-verified\)/);
  assert.deepEqual(c.settled[1]!.checked, { version: "9.9", sha256: SHA("9"), at: "2026-12-14T06:00:00Z", result: "failed" });
  assert.deepEqual(c.unexpected, ["other.json"]);
  const linked = outDir({});
  mkdirSync(join(linked, "fork.json"));
  symlinkSync("/etc/hosts", join(linked, "coteditor.json"));
  assert.deepEqual(collect(linked, todo("coteditor", "fork"), recipes, read, NOW).settled.map((s) => s.checked), [null, null]);
});

test("the pull request names the facts that changed", () => {
  const body = prBody({ id: "coteditor", from: "7.2.0", to: "7.2.1", changed: ["declared_privacy", "code"], first: false }, "https://github.com/o/r/actions/runs/1");
  assert.match(body, /`coteditor` changed with version `7\.2\.1` \(they were read at `7\.2\.0`\): \*\*privacy permissions, designated requirement\*\*/);
  assert.match(body, /run log/);
  assert.match(prBody({ id: "fork", from: null, to: "2.73.0", changed: [], first: true }, ""), /First MDM facts for `fork`/);
});

test("privacy read from the code counts by service and level, and a newer detection that finds nothing writes nothing", () => {
  const screen = (evidence: string) => [{ service: "ScreenCapture" as const, level: "requested" as const, evidence: [evidence] }];
  const a = { ...E.cot, detected_privacy: screen("Contents/Frameworks/X.framework/Versions/1.0/X: SCStream") };
  assert.deepEqual(changedFacts(a, { ...E.cot, detected_privacy: screen("Contents/Frameworks/X.framework/Versions/1.1/X: SCStream") }), []);
  assert.deepEqual(changedFacts(a, { ...E.cot, detected_privacy: [{ ...a.detected_privacy[0]!, level: "possible" }] }), ["detected_privacy"]);
  const before = { ...E.cot, analysed: { ...E.cot.analysed!, detector: undefined } };
  delete before.detected_privacy;
  // Read before the code was read: nothing found then is the same as nothing found now.
  assert.deepEqual(changedFacts(before, { ...E.cot, detected_privacy: [] }), []);
  const found = fresh(E.cot, { detected_privacy: screen("Contents/MacOS/CotEditor: CGRequestScreenCaptureAccess") }, { detector: DETECTOR });
  const c = collect(outDir({ "coteditor.json": found }), todo("coteditor"), recipes, files({ coteditor: before }), NOW);
  assert.deepEqual(c.writes[0]!.change, { id: "coteditor", from: "7.2.0", to: "7.2.1", changed: ["detected_privacy"], first: false, redetected: true });
  assert.match(prBody(c.writes[0]!.change, ""), /read again at version `7\.2\.1` with a newer detection.*\*\*privacy permissions read from the code\*\*/);
  // A newer detection that finds the same is still written, so the file says which detection read it.
  const none = collect(outDir({ "coteditor.json": fresh(E.cot, { detected_privacy: [] }, { detector: DETECTOR }) }), todo("coteditor"), recipes, files({ coteditor: before }), NOW);
  assert.deepEqual([none.writes[0]!.change, none.writes[0]!.checked.detector], [{ id: "coteditor", from: "7.2.0", to: "7.2.1", changed: [], first: false, redetected: true }, DETECTOR]);
  assert.match(prBody(none.writes[0]!.change, ""), /found the same as before/);
  assert.match(batchBody([none.writes[0]!.change], "", false), /`coteditor` at `7\.2\.1`: the same facts, read with a newer detection/);
  // The same detection that finds the same writes nothing.
  const same = collect(outDir({ "coteditor.json": fresh(E.cot, { detected_privacy: [] }, { detector: DETECTOR }) }), todo("coteditor"), recipes, files({ coteditor: current(E.cot) }), NOW);
  assert.deepEqual([same.writes, same.settled[0]!.checked?.facts], [[], "same"]);
});

test("a batch pull request lists every app with what changed", () => {
  const changes = [
    { id: "teamviewer-quicksupport", from: "15.84.7", to: "15.84.7", changed: ["detected_privacy"], first: false, redetected: true },
    { id: "fork", from: null, to: "2.73.0", changed: [], first: true },
  ];
  const body = batchBody(changes, "https://github.com/o/r/actions/runs/1", false);
  assert.match(body, /one pull request instead of one per app/);
  assert.match(body, /- `teamviewer-quicksupport` at `15\.84\.7`: privacy permissions read from the code \(newer detection\)/);
  assert.match(body, /- `fork` at `2\.73\.0`: first facts/);
  assert.match(batchBody(changes.slice(1), "", true), /^1 more app read again:/);
});

test("a direct commit names the apps in its subject and what changed per app in its body", () => {
  const changes = [
    { id: "teamviewer-quicksupport", from: "15.84.7", to: "15.84.7", changed: ["detected_privacy"], first: false, redetected: true },
    { id: "fork", from: null, to: "2.73.0", changed: [], first: true },
  ];
  const msg = commitMessage(changes, "https://github.com/o/r/actions/runs/1");
  const [subject, blank, ...rest] = msg.split("\n");
  assert.equal(subject, "MDM facts of 2 apps: teamviewer-quicksupport, fork");
  assert.equal(blank, "");
  assert.ok(rest.includes("- teamviewer-quicksupport at 15.84.7: privacy permissions read from the code (newer detection)"));
  assert.ok(rest.includes("- fork at 2.73.0: first facts"));
  assert.equal(rest.at(-1), "https://github.com/o/r/actions/runs/1");
  const many = Array.from({ length: 65 }, (_, i) => ({ id: `app-${i}`, from: "1", to: "2", changed: ["helpers"], first: false }));
  const big = commitMessage(many, "");
  assert.match(big.split("\n")[0]!, /^MDM facts of 65 apps: app-0, app-1, app-2, app-3, app-4, \.\.\.$/);
  assert.match(big, /- and 5 more$/);
});

test("a failed check names the version to withhold, and an analysis that passed names its versions", () => {
  const failed = { id: "fork", status: "failed", reason: "not-verified" };
  const c = collect(outDir({ "fork.json": failed, "fork.withhold.json": { id: "fork", version: "2.60", reason: "not-notarised" }, "coteditor.json": fresh(E.cot) }), todo("fork", "coteditor"), recipes, read, NOW);
  assert.deepEqual(c.unexpected, []);
  // The source's version wins: that is the one a reader compares with.
  assert.deepEqual(c.holds, [{ id: "fork", version: "9.9", reason: "not-notarised" }]);
  assert.deepEqual(c.passed, [{ id: "coteditor", versions: ["9.9", "7.2.1"] }]);
  const noSource = collect(outDir({ "fork.json": failed, "fork.withhold.json": { id: "fork", version: "2.60", reason: "signature" } }), [{ id: "fork", why: "", version: null, sha256: null }], recipes, read, NOW);
  assert.deepEqual(noSource.holds, [{ id: "fork", version: "2.60", reason: "signature" }]);
  for (const bad of [{ id: "coteditor", version: "2.60", reason: "signature" }, { id: "fork", version: "2.60", reason: "broken" }, { id: "fork", version: "2 / 3", reason: "signature" }, { id: "fork", version: "2.60", reason: "signature", note: "x" }]) {
    assert.deepEqual(collect(outDir({ "fork.json": failed, "fork.withhold.json": bad }), todo("fork"), recipes, read, NOW).holds, [], JSON.stringify(bad));
  }
  // An app whose analysis passed is never withheld, whatever the macOS run wrote next to it.
  assert.deepEqual(collect(outDir({ "coteditor.json": fresh(E.cot), "coteditor.withhold.json": { id: "coteditor", version: "9.9", reason: "signature" } }), todo("coteditor"), recipes, read, NOW).holds, []);
  assert.equal(checkHold({ id: "fork", version: "1.0", reason: "signature" }, "fork")?.version, "1.0");
});

test("a version is withheld once, only for an app that passed before, and not when a person accepted it or a file is there", () => {
  const hold = { id: "fork", version: "2.60", reason: "not-notarised" as const };
  const base = { withheld: new Map(), accepted: new Map(), before: new Map(), analysedBefore: () => true, today: "2026-12-21" };
  const got = decideHolds({ holds: [hold], passed: [] }, base);
  assert.deepEqual(got.add.map((w) => [w.id, w.version, w.reason, w.withheld_by, w.withheld_on]), [["fork", "2.60", "not-notarised", CI_BY, "2026-12-21"]]);
  const none = (o: Partial<typeof base>) => decideHolds({ holds: [hold], passed: [] }, { ...base, ...o }).add.length;
  assert.equal(none({ analysedBefore: () => false }), 0, "a recipe that never passed");
  assert.equal(none({ accepted: new Map([["fork", new Set(["not-notarised 2.60"])]]) }), 0, "accepted by a person");
  assert.equal(none({ accepted: new Map([["fork", new Set(["not-notarised 2.59", "signature 2.60"])]]) }), 1, "another version or finding accepted");
  assert.equal(none({ withheld: new Map([["fork", { ...hold, withheld_by: "octocat", withheld_on: "2026-12-01" }]]) }), 0, "a file is there");
  assert.equal(none({ before: new Map([["fork", checked({ version: "2.60", result: "failed" })]]) }), 0, "seen failing before: a person may have lifted it");
  assert.equal(none({ before: new Map([["fork", checked({ version: "2.59", result: "failed" })]]) }), 1, "an earlier version failed");
  assert.equal(none({ before: new Map([["fork", checked({ version: "2.60", result: "analysed" })]]) }), 1);
});

test("the check lifts only its own hold, once another version passed", () => {
  const own = { id: "fork", version: "2.60", reason: "signature" as const, withheld_by: CI_BY, withheld_on: "2026-12-01", issue: 7 };
  const base = { accepted: new Map(), before: new Map(), analysedBefore: () => true, today: "2026-12-21" };
  assert.deepEqual(decideHolds({ holds: [], passed: [{ id: "fork", versions: ["2.61"] }] }, { ...base, withheld: new Map([["fork", own]]) }).lift, [own]);
  assert.deepEqual(decideHolds({ holds: [], passed: [{ id: "fork", versions: ["2.60"] }] }, { ...base, withheld: new Map([["fork", own]]) }).lift, [], "the same version passing is no reason");
  assert.deepEqual(decideHolds({ holds: [], passed: [{ id: "fork", versions: ["2.61"] }] }, { ...base, withheld: new Map([["fork", { ...own, withheld_by: "octocat" }]]) }).lift, [], "a maintainer's file stays");
});

test("the file the check writes passes the check of withheld/, and its issue says how to lift it", () => {
  const w = { id: "fork", version: "2.60 (1)", reason: "not-notarised" as const, note: "The MDM check found that this version is not notarised by Apple.", withheld_by: CI_BY, withheld_on: "2026-12-21", issue: 12 };
  assert.deepEqual(checkWithholding("fork.yaml", parse(withholdingYaml(w))), w);
  const { issue: _, ...noIssue } = w;
  assert.deepEqual(checkWithholding("fork.yaml", parse(withholdingYaml(noIssue))), noIssue);
  assert.equal(holdTitle("fork", "2.60"), "Withheld: fork 2.60");
  const body = holdBody(w, "https://example.com/run");
  assert.match(body, /accepted\/fork\.yaml/);
  assert.match(body, /- finding: not-notarised\n  version: "2\.60 \(1\)"/);
  assert.match(body, /\[run log\]\(https:\/\/example\.com\/run\)/);
});
