// versions.json: what the check lets into the file (a version number bound to a download the recipe's own source can
// name, and nothing else), which entries a plan keeps, when the macOS step makes an entry, and that assembling always gives a
// valid file whatever its inputs hold. No network and no downloads: HEAD and the recipe check are stand-ins.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { build } from "./build.ts";
import type { Recipe } from "./recipe.ts";
import { assemble, checkEntry, checkVersions, checkVersionsIn, extract, fitsRecipe, head, largestFirst, page, plan as planAll, readExtracted, sourceLink, validEntries, VersionsError, type Head, type VersionEntry } from "./versions.ts";

const recipe = (id: string, version_from: Recipe["install"]["version_from"]) =>
  ({ id, version_key: "CFBundleVersion", install: { format: "dmg", app: "X.app", download: `https://dl.example/${id}.dmg`, version_from } }) as Recipe;
// c-chrome and d-plain name no source for their version. The recipe check refuses such a recipe now (the bare word
// "download" was the last way to write one), so they only stand for what the versions check does with one all the same.
const noSource = "download" as unknown as Recipe["install"]["version_from"];
const recipes = [recipe("a-drive", { type: "extract" }), recipe("b-viewer", { type: "extract" }), recipe("c-chrome", noSource), recipe("d-plain", noSource)];
const entry = (id = "a-drive", over: Partial<VersionEntry> = {}): VersionEntry => ({ id, version: "134.0.1", download: `https://dl.example/${id}.dmg`, size: 139128902, last_modified: "2026-12-03T15:39:51Z", ...over });
const file = (versions: unknown[] = [entry()]) => ({ schema: "oar.versions.v1", catalog: "oar", sequence: 1796465192, generated_at: "2026-12-05T10:00:00Z", versions });
/** An entry as a build at the time of `file()` publishes it when it confirmed it. */
const NOW = "2026-12-05T10:00:00Z";
const now = (e: VersionEntry): VersionEntry => ({ ...e, last_seen: NOW });
const headOf = (e: VersionEntry): Head => ({ finalUrl: e.download, size: e.size, lastModified: e.last_modified });
/** The plan without `seen`, which has tests of its own. */
const plan = async (...a: Parameters<typeof planAll>) => {
  const { keep, todo } = await planAll(...a);
  return { keep, todo };
};
const collect = () => {
  const warnings: string[] = [];
  return { warnings, warn: (m: string) => void warnings.push(m) };
};

test("the check accepts a versions file and gives it back with exactly its fields", () => {
  const doc = file([entry("b-viewer", { version: "15.72.5+123" }), entry()]);
  assert.deepEqual(checkVersions(doc, recipes), doc);
  assert.deepEqual(Object.keys(checkVersions(doc, recipes)), ["schema", "catalog", "sequence", "generated_at", "versions"]);
  assert.deepEqual(Object.keys(checkVersions(doc, recipes).versions[0]!), ["id", "version", "download", "size", "last_modified"]);
  assert.deepEqual(checkVersions(file([]), recipes).versions, []);
});

test("the check refuses anything but a version number bound to an extract recipe's download", () => {
  const refuse = (doc: unknown, why: RegExp) => assert.throws(() => checkVersions(doc, recipes), (e: unknown) => e instanceof VersionsError && why.test((e as Error).message), JSON.stringify(doc).slice(0, 200));
  const with_ = (over: Record<string, unknown>) => file([{ ...entry(), ...over }]);
  const without = (key: string) => file([Object.fromEntries(Object.entries(entry()).filter(([k]) => k !== key))]);

  refuse(with_({ script: "curl | sh" }), /nothing else/);
  refuse(with_({ url: "https://evil.example/x.dmg" }), /nothing else/);
  refuse(JSON.parse(JSON.stringify(file()).replace('"id":', '"__proto__":{},"id":')), /nothing else/);
  for (const k of ["id", "version", "download"]) refuse(without(k), /nothing else/);
  // What describes the file is optional, field by field: a server may give no size, no date or no ETag.
  for (const k of ["size", "last_modified"]) assert.deepEqual(checkVersions(without(k), recipes).versions[0], Object.fromEntries(Object.entries(entry()).filter(([x]) => x !== k)));
  const bare = { id: "a-drive", version: "1.0", download: "https://dl.example/a-drive.dmg" };
  assert.deepEqual(checkVersions(file([bare]), recipes).versions, [bare]);
  assert.deepEqual(Object.keys(checkVersions(file([{ etag: '"x1"', ...bare, size: 5 }]), recipes).versions[0]!), ["id", "version", "download", "size", "etag"]);
  for (const etag of ['W/"x1"', "", "a b", "x".repeat(201), 'é"', 7, null]) refuse(with_({ etag }), /etag/);
  refuse(file(["a-drive"]), /not an object/);
  refuse(file([null]), /not an object/);
  refuse(file([[entry()]]), /not an object/);

  refuse(with_({ id: "c-chrome", download: "https://dl.example/c-chrome.dmg" }), /not a recipe that names a source/);
  refuse(with_({ id: "d-plain", download: "https://dl.example/d-plain.dmg" }), /not a recipe that names a source/);
  refuse(with_({ id: "unknown" }), /not a recipe that names a source/);
  refuse(with_({ id: 7 }), /not a recipe that names a source/);
  refuse(file([entry(), entry()]), /more than one entry/);

  for (const version of ["", " 1.0", "-1.0", "1.0\n", "1.0; rm -rf /", "1.0<script>", "1.0/2", "$(id)", "1".repeat(61), "1.0 é", 1.5, null, ["1.0"]]) refuse(with_({ version }), /version is not a version number/);
  assert.ok(checkVersions(with_({ version: "1.2.3.4.5.6.7.8.9.10.11.12" }), recipes));
  assert.ok(checkVersions(with_({ version: "123456789012.1+92169" }), recipes));
  // A version a reader cannot put in order tells a Mac nothing (a reader such as the app updater compares by the same rule).
  for (const version of ["0.1.936-beta", "2026.11.261430-latest", "R 4.6.2 GUI 1.84 High Sierra build", "1.26b", "7.0.0b57", "v2.1.7-beta", "Build 2136", "AI-262.10968.63", "6.6.3-20260603142618+f60f2ff97e", "1".repeat(60), "1.2.3.4.5.6.7.8.9.10.11.12.13"]) refuse(with_({ version }), /not a version a reader can compare/);

  refuse(with_({ download: "https://dl.example/b-viewer.dmg" }), /download is not the recipe's/);
  refuse(with_({ download: "https://dl.example/a-drive.dmg?x" }), /download is not the recipe's/);
  for (const size of [0, -1, 1.5, "139128902", 2 ** 60, null, Number.NaN]) refuse(with_({ size }), /size/);
  for (const last_modified of ["2026-12-03T15:39:51.000Z", "2026-12-03T15:39:51+01:00", "2026-12-03 15:39:51Z", "Thu, 03 Dec 2026 15:39:51 GMT", "2026-13-03T15:39:51Z", "2026-02-30T15:39:51Z", 1796465192, null]) refuse(with_({ last_modified }), /last_modified/);
  // An entry has no hash of the file: a reader trusts the developer's signature, never a hash from the catalog.
  for (const sha256 of ["ab".repeat(32), null]) refuse(with_({ sha256 }), /nothing else/);

  refuse({ ...file(), schema: "oar.versions.v2" }, /oar\.versions\.v1/);
  refuse({ ...file(), expires_at: "2026-12-19T10:00:00Z" }, /nothing else/);
  refuse({ ...file(), recipes: [] }, /nothing else/);
  refuse({ ...file(), catalog: "OAR!" }, /catalog/);
  refuse({ ...file(), sequence: "1796465192" }, /sequence/);
  refuse({ ...file(), sequence: 0 }, /sequence/);
  refuse({ ...file(), generated_at: "today" }, /generated_at/);
  refuse({ ...file(), versions: { "a-drive": entry() } }, /versions is not a list/);
  refuse(file(Array.from({ length: 5001 }, () => entry())), /at most 5000/);
  refuse(null, /oar\.versions\.v1/);
  refuse([], /oar\.versions\.v1/);
});

test("a checked entry is a new object: nothing of the input travels along", () => {
  const input = Object.assign(Object.create({ inherited: "x" }), entry());
  const out = checkEntry(input, recipes);
  assert.notEqual(out, input);
  assert.equal(Object.getPrototypeOf(out), Object.prototype);
  assert.deepEqual(out, entry());
});

test("a plan keeps what still matches the download and puts the rest on the todo list", async () => {
  const previous = file([entry("a-drive"), entry("b-viewer", { version: "15.71.4" })]);
  const heads: Record<string, Head> = { "https://dl.example/a-drive.dmg": headOf(entry("a-drive")), "https://dl.example/b-viewer.dmg": headOf(entry("b-viewer")) };
  const asked: string[] = [];
  const headFn = async (url: string) => {
    asked.push(url);
    if (!heads[url]) throw new Error("HEAD: HTTP 503");
    return heads[url]!;
  };

  // Nothing changed: both kept, and only extract recipes are ever asked for.
  assert.deepEqual(await plan(recipes, previous, headFn), { keep: previous.versions, todo: [] });
  assert.deepEqual(asked, ["https://dl.example/a-drive.dmg", "https://dl.example/b-viewer.dmg"]);

  // Another size, or another Last-Modified: the file changed, so it must be opened again.
  heads["https://dl.example/a-drive.dmg"] = { ...headOf(entry()), size: 139128903 };
  assert.deepEqual(await plan(recipes, previous, headFn), { keep: [previous.versions[1]], todo: ["a-drive"] });
  heads["https://dl.example/a-drive.dmg"] = { ...headOf(entry()), lastModified: "2026-12-04T08:00:00Z" };
  assert.deepEqual(await plan(recipes, previous, headFn), { keep: [previous.versions[1]], todo: ["a-drive"] });

  // No previous file, or a broken one: everything is to do, and what does not pass the check is never kept.
  heads["https://dl.example/a-drive.dmg"] = headOf(entry());
  for (const broken of [undefined, null, "garbage", [], {}, { versions: "x" }, { versions: [{ ...entry(), version: "1.0; rm" }, { ...entry("b-viewer"), extra: 1 }] }]) {
    assert.deepEqual(await plan(recipes, broken, headFn), { keep: [], todo: ["a-drive", "b-viewer"] }, JSON.stringify(broken));
  }

  // A HEAD that fails: neither kept nor to do, and a warning instead of an error.
  delete heads["https://dl.example/b-viewer.dmg"];
  const { warnings, warn } = collect();
  assert.deepEqual(await plan(recipes, previous, headFn, warn), { keep: [previous.versions[0]], todo: [] });
  assert.deepEqual(warnings, ["b-viewer: HEAD: HTTP 503; the published version (15.71.4, last confirmed 2026-12-05T10:00:00Z) stays"]);
});

test("an entry of the published file that a recipe change left behind is a notice, not a warning", async () => {
  const headFn = async (url: string) => headOf(entry(url.includes("b-viewer") ? "b-viewer" : "a-drive"));
  const logged: [string, string | undefined][] = [];
  const warn = (m: string, level?: "notice") => void logged.push([m, level]);
  // a-drive downloads from elsewhere now, c-chrome names no source for its version any more, z-gone is no recipe at all: each
  // was right for the recipes it was published with. The extract recipes are planned as if they had no entry.
  const previous = file([entry("a-drive", { download: "https://old.example/a-drive.dmg" }), entry("b-viewer"), entry("c-chrome", { download: "https://dl.example/c-chrome.dmg" }), entry("z-gone")]);
  assert.deepEqual(await plan(recipes, previous, headFn, warn), { keep: [entry("b-viewer")], todo: ["a-drive"] });
  assert.deepEqual(logged.map(([m, level]) => [m.split(":")[1]!.trim(), level]), [
    ['left out "a-drive"', "notice"],
    ['left out "c-chrome"', "notice"],
    ['left out "z-gone"', "notice"],
  ]);
  // An entry that is wrong in itself is still a warning, and nothing else of a published file is a notice.
  logged.length = 0;
  assert.deepEqual(await plan(recipes, file([{ ...entry(), version: "1.0; rm" }]), headFn, warn), { keep: [], todo: ["a-drive", "b-viewer"] });
  assert.deepEqual(logged.map(([, level]) => level), [undefined]);
  // Elsewhere (plan.json and extracted.json of the same build) an entry that fits no recipe is never a notice.
  const { warnings, warn: w } = collect();
  assemble({ catalog: "oar", sequence: 1796465192, generated_at: "2026-12-05T10:00:00Z", recipes }, { keep: [entry("z-gone")] }, null, w);
  assert.match(warnings[0]!, /^plan: dropped "z-gone"/);
});

test("a plan keeps an entry whose Last-Modified moved when the version in the file is the same, and only then", async () => {
  const previous = file([entry("a-drive"), entry("b-viewer")]);
  const moved = { ...headOf(entry()), lastModified: "2026-12-07T08:00:00Z" };
  const heads: Record<string, Head> = { "https://dl.example/a-drive.dmg": moved, "https://dl.example/b-viewer.dmg": headOf(entry("b-viewer")) };
  const headFn = async (url: string) => heads[url]!;
  const read: string[] = [];
  const holding = (version: string) => async (r: { id: string }, url: string, size: number | undefined) => {
    read.push(`${r.id} ${url} ${size}`);
    return { version };
  };

  // The same version: kept, with the Last-Modified the HEAD gives now, and only the moved file is read.
  const kept = await plan(recipes, previous, headFn, undefined, undefined, holding("134.0.1"));
  assert.deepEqual(kept, { keep: [{ ...previous.versions[0]!, last_modified: "2026-12-07T08:00:00Z" }, previous.versions[1]], todo: [] });
  assert.deepEqual(read, ["a-drive https://dl.example/a-drive.dmg 139128902"]);

  // Another version, or a read that fails: to do, with a warning or a notice.
  for (const readFn of [holding("135.0.0"), async () => { throw new Error("dmg: no Info.plist of an app found"); }]) {
    const { warnings, warn } = collect();
    assert.deepEqual(await plan(recipes, previous, headFn, warn, undefined, readFn), { keep: [previous.versions[1]], todo: ["a-drive"] });
    assert.equal(warnings.length, 1);
  }

  // Once the reading budget is spent, the rest is to do without being read.
  read.length = 0;
  let clock = 0;
  const { warnings, warn } = collect();
  assert.deepEqual(await plan(recipes, previous, headFn, warn, undefined, holding("134.0.1"), 1000, () => (clock += 1000)), { keep: [previous.versions[1]], todo: ["a-drive"] });
  assert.deepEqual(read, []);
  assert.match(warnings[0]!, /no time left/);

  // Another size, or no readFn: never read, simply to do.
  heads["https://dl.example/a-drive.dmg"] = { ...moved, size: 139128903 };
  assert.deepEqual(await plan(recipes, previous, headFn, undefined, undefined, holding("134.0.1")), { keep: [previous.versions[1]], todo: ["a-drive"] });
  assert.deepEqual(read, []);
  heads["https://dl.example/a-drive.dmg"] = moved;
  assert.deepEqual(await plan(recipes, previous, headFn), { keep: [previous.versions[1]], todo: ["a-drive"] });
});

test("a published file from before entries lost their hash is read without it", async () => {
  const legacy = file([{ ...entry("a-drive"), sha256: "ab".repeat(32) }, entry("b-viewer")]);
  const headFn = async (url: string) => headOf(entry(url.includes("b-viewer") ? "b-viewer" : "a-drive"));
  const { warnings, warn } = collect();
  assert.deepEqual(await plan(recipes, legacy, headFn, warn), { keep: [entry("a-drive"), entry("b-viewer")], todo: [] });
  assert.deepEqual(warnings, []);
  // In any file this build makes, a hash is something else than an entry may hold.
  assert.throws(() => checkVersions(legacy, recipes), /nothing else/);
});

test("a plan for a server without Last-Modified: an ETag keeps the entry, otherwise the version in the file decides", async () => {
  // a-drive: only an ETag (and a size). b-viewer: only a size, as the store of December 2026 gives.
  const previous = file([entry("a-drive", { last_modified: undefined, etag: '"t1"' }), entry("b-viewer", { last_modified: undefined })].map((e) => JSON.parse(JSON.stringify(e))));
  const heads: Record<string, Head> = {
    "https://dl.example/a-drive.dmg": { finalUrl: "https://dl.example/a-drive.dmg", size: 139128902, etag: '"t1"' },
    "https://dl.example/b-viewer.dmg": { finalUrl: "https://dl.example/b-viewer.dmg", size: 139128902 },
  };
  const headFn = async (url: string) => heads[url]!;
  const read: string[] = [];
  const holding = (version: string) => async (r: { id: string }, url: string, size: number | undefined) => {
    read.push(`${url} ${size}`);
    return { version };
  };

  // The same ETag keeps a-drive without a read; b-viewer can only be shown the same by the version in it.
  assert.deepEqual(await plan(recipes, previous, headFn, undefined, undefined, holding("134.0.1")), { keep: previous.versions, todo: [] });
  assert.deepEqual(read, ["https://dl.example/b-viewer.dmg 139128902"]);
  read.length = 0;
  const { warnings, warn } = collect();
  assert.deepEqual(await plan(recipes, previous, headFn, warn, undefined, holding("135.0")), { keep: [previous.versions[0]], todo: ["b-viewer"] });
  assert.match(warnings[0]!, /now holds 135\.0/);

  // Another ETag: read, and kept with the new ETag when the version is the same.
  heads["https://dl.example/a-drive.dmg"] = { ...heads["https://dl.example/a-drive.dmg"]!, etag: '"t2"' };
  const kept = await plan(recipes, previous, headFn, undefined, undefined, holding("134.0.1"));
  assert.deepEqual(kept.keep[0], { ...previous.versions[0], etag: '"t2"' });

  // The budget is spent: an entry a HEAD could recognise goes to macOS as before; one it never could stays as it was,
  // with a notice, so the macOS step does not open dozens of files every run.
  let clock = 0;
  const spent = collect();
  // It was not confirmed, so it is handed on as a stale entry: it stays, with the last_seen it had.
  const out = await planAll(recipes, previous, headFn, spent.warn, undefined, holding("134.0.1"), 1000, () => (clock += 1000));
  assert.deepEqual({ keep: out.keep, todo: out.todo }, { keep: [], todo: ["a-drive"] });
  assert.deepEqual(out.stale.find((e) => e.id === "b-viewer"), now(previous.versions[1] as VersionEntry));
  assert.ok(spent.warnings.some((w) => /stays until a later run confirms it/.test(w)));
});

test("with a size and a Last-Modified, a flipping ETag is no change, and the ETag that came first is kept", async () => {
  // A CDN whose nodes give different ETags for the same file (seen on several vendors): the date still recognises it.
  const previous = file([entry()]);
  let n = 0;
  const flipping = async (): Promise<Head> => ({ ...headOf(entry()), etag: `"node-${n++}"` });
  assert.deepEqual(await plan(recipes.slice(0, 1), previous, flipping), { keep: [{ ...entry(), etag: '"node-0"' }], todo: [] }, "an entry from before gets the ETag of a HEAD that showed the same file");
  assert.deepEqual(await plan(recipes.slice(0, 1), file([{ ...entry(), etag: '"node-0"' }]), flipping), { keep: [{ ...entry(), etag: '"node-0"' }], todo: [] });
  const e = entry();
  const ok = { failures: [], appVersion: e.version, size: e.size };
  n = 0;
  assert.deepEqual(await extract(["a-drive"], recipes, flipping, async () => ok), [{ ...e, etag: '"node-0"' }], "a flip while it was checked is no change");
});

test("with a size and a Last-Modified, a flipping Last-Modified with the same ETag is the same file", async () => {
  // Google Drive's CDN since 2026-12-19: one file, one size and ETag, and two dates depending on the node that answers.
  const tagged = { ...entry(), etag: '"73f4e24"' };
  let n = 0;
  const flipping = async (): Promise<Head> => ({ ...headOf(entry()), etag: '"73f4e24"', ...(n++ % 2 && { lastModified: "2026-12-19T00:11:34Z" }) });
  assert.deepEqual(await plan(recipes.slice(0, 1), file([tagged]), async () => (n = 1, flipping())), { keep: [tagged], todo: [] }, "the other date, the same ETag: kept, nothing read");
  const ok = { failures: [], appVersion: tagged.version, size: tagged.size };
  n = 0;
  assert.deepEqual(await extract(["a-drive"], recipes, flipping, async () => ok), [tagged], "a date that flipped while it was checked is no change");
  // The other date and another ETag, or another size: another file.
  const other = async (): Promise<Head> => ({ ...headOf(entry()), etag: '"other"', lastModified: "2026-12-19T00:11:34Z" });
  assert.deepEqual((await plan(recipes.slice(0, 1), file([tagged]), other)).todo, ["a-drive"]);
  const bigger = async (): Promise<Head> => ({ ...headOf(entry()), size: tagged.size! + 1, etag: '"73f4e24"' });
  assert.deepEqual((await plan(recipes.slice(0, 1), file([tagged]), bigger)).todo, ["a-drive"]);
  // An entry without an ETag is not given one by a HEAD that shows another date.
  assert.deepEqual((await plan(recipes.slice(0, 1), file([entry()]), other)).todo, ["a-drive"]);
});

test("an entry describes the file only with what the HEAD gave", async () => {
  const e = entry();
  const ok = { failures: [], appVersion: e.version, size: e.size };
  const sizeOnly = async (): Promise<Head> => ({ finalUrl: e.download, size: e.size });
  assert.deepEqual(await extract(["a-drive"], recipes, sizeOnly, async () => ok), [{ id: "a-drive", version: e.version, download: e.download, size: e.size }]);
  const tagged = async (): Promise<Head> => ({ finalUrl: e.download, etag: '"t1"' });
  assert.deepEqual(await extract(["a-drive"], recipes, tagged, async () => ({ ...ok, size: 5 })), [{ id: "a-drive", version: e.version, download: e.download, etag: '"t1"' }]);
  // An ETag that moved while the file was checked: no entry.
  let calls = 0;
  const { warnings, warn } = collect();
  assert.deepEqual(await extract(["a-drive"], recipes, async () => ({ finalUrl: e.download, etag: calls++ ? '"t2"' : '"t1"' }), async () => ok, warn), []);
  assert.match(warnings[0]!, /changed while it was checked/);
});

test("the macOS step makes an entry only for a download that passes the check and did not change meanwhile", async () => {
  const e = entry();
  const ok = { failures: [], appVersion: e.version, size: e.size };
  const steady = async () => headOf(e);
  assert.deepEqual(await extract(["a-drive"], recipes, steady, async () => ok), [e]);
  assert.deepEqual(await extract(["a-drive", "a-drive"], recipes, steady, async () => ok), [e]);

  const none = async (ids: string[], headFn: (url: string) => Promise<Head>, checked: object, why: RegExp) => {
    const { warnings, warn } = collect();
    assert.deepEqual(await extract(ids, recipes, headFn, async () => ({ ...ok, ...checked }), warn), []);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0]!, why);
  };
  await none(["a-drive"], steady, { failures: ["download: signed by Team ID none, the recipe says ABCDE12345"] }, /does not pass the recipe check: download: signed by Team ID none/);
  await none(["a-drive"], steady, { appVersion: null }, /no version/);
  await none(["a-drive"], steady, { size: e.size - 1 }, /downloaded 139128901 bytes where HEAD says 139128902/);
  await none(["a-drive"], steady, { appVersion: "1.0 $(id)" }, /version is not a version number/);
  await none(["c-chrome"], steady, {}, /not a recipe that names a source/);
  await none(["nope"], steady, {}, /not a recipe that names a source/);
  await none(["a-drive"], async () => { throw new Error("HEAD: no Last-Modified"); }, {}, /HEAD: no Last-Modified/);
  // The vendor replaced the file between the two HEAD requests: which file was hashed is not certain.
  let calls = 0;
  await none(["a-drive"], async () => ({ ...headOf(e), lastModified: calls++ ? "2026-12-05T09:00:00Z" : e.last_modified }), {}, /changed while it was checked/);
  // One bad app never costs the others their entry.
  const { warnings, warn } = collect();
  assert.deepEqual(await extract(["a-drive", "b-viewer"], recipes, async (url) => headOf(entry(url.includes("b-viewer") ? "b-viewer" : "a-drive")), async (r) => (r.id === "a-drive" ? { ...ok, failures: ["x"] } : ok), warn), [entry("b-viewer")]);
  assert.equal(warnings.length, 1);
});

test("assembling merges kept and extracted entries, and the extracted one wins", () => {
  const head = { catalog: "oar", sequence: 1796465192, generated_at: "2026-12-05T10:00:00Z", recipes };
  const kept = [entry("b-viewer", { version: "15.71.4" }), entry("a-drive", { version: "133.0.0" })];
  const doc = assemble(head, { keep: kept, todo: [] }, { entries: [entry("a-drive")] });
  // What was opened this build and not named before is seen for the first time now.
  assert.deepEqual(doc, file([now(entry("a-drive", { first_seen: head.generated_at })), now(kept[0]!)]));
  assert.deepEqual(checkVersions(doc, recipes), doc);
});

test("the dates of an app are optional, have one form and never lie after the build", () => {
  const dated = entry("a-drive", { app_signed_at: "2026-12-02T05:23:52Z", first_seen: "2026-12-03T18:00:00Z", last_seen: "2026-12-05T04:00:00Z" });
  const doc = checkVersions(file([dated]), recipes);
  assert.deepEqual(doc.versions[0], dated);
  assert.deepEqual(Object.keys(doc.versions[0]!), ["id", "version", "download", "size", "last_modified", "app_signed_at", "first_seen", "last_seen"]);
  for (const k of ["app_signed_at", "first_seen", "last_seen"] as const) {
    for (const bad of ["2026-12-03T15:39:51.000Z", "2026-12-03", "2 Dec 2026 at 05:23:52", "2026-02-30T15:39:51Z", 1796465192, null]) {
      assert.throws(() => checkEntry({ ...entry(), [k]: bad }, recipes), new RegExp(k), `${k} ${bad}`);
    }
    assert.throws(() => checkVersions(file([entry("a-drive", { [k]: "2026-12-05T10:00:01Z" })]), recipes), new RegExp(`${k} is later than generated_at`));
    assert.doesNotThrow(() => checkVersions(file([entry("a-drive", { [k]: "2026-12-05T10:00:00Z" })]), recipes));
  }
});

test("a plan passes on what the published file said of the recipes it opens again, and a kept entry keeps its dates", async () => {
  const dates = { app_signed_at: "2026-12-02T05:23:52Z", first_seen: "2026-12-03T18:00:00Z" };
  const previous = file([entry("a-drive", dates), entry("b-viewer", dates)]);
  const moved = async (url: string): Promise<Head> => ({ ...headOf(entry()), finalUrl: url, ...(url.includes("a-drive") && { size: 5 }) });
  assert.deepEqual(await planAll(recipes, previous, moved), { keep: [previous.versions[1]], todo: ["a-drive"], seen: [{ id: "a-drive", version: "134.0.1", first_seen: dates.first_seen }], stale: [now(entry("a-drive", dates))] });
  // An entry from before the catalog kept the date is passed on without one; a recipe without an entry is not named.
  assert.deepEqual((await planAll(recipes, file([entry()]), moved)).seen, [{ id: "a-drive", version: "134.0.1" }]);
  assert.deepEqual(await planAll(recipes, file([]), moved), { keep: [], todo: ["a-drive", "b-viewer"], seen: [], stale: [] });
  // A recipe that got another download: its entry no longer fits and is not kept, but what it said of the version is.
  const elsewhere = file([entry("a-drive", { ...dates, download: "https://old.example/a-drive.dmg" })]);
  assert.deepEqual(await planAll(recipes.slice(0, 1), elsewhere, moved), { keep: [], todo: ["a-drive"], seen: [{ id: "a-drive", version: "134.0.1", first_seen: dates.first_seen }], stale: [] });
  // Only the Last-Modified moved and the version in the file is the same: the entry is rebuilt from the HEAD, with its dates.
  const touched = async (url: string): Promise<Head> => ({ ...headOf(entry()), finalUrl: url, lastModified: "2026-12-07T08:00:00Z" });
  const same = async () => ({ version: "134.0.1" });
  const kept = await planAll(recipes.slice(0, 1), file([entry("a-drive", dates)]), touched, undefined, undefined, same);
  assert.deepEqual(kept, { keep: [entry("a-drive", { last_modified: "2026-12-07T08:00:00Z", ...dates })], todo: [], seen: [], stale: [] });
});

test("the macOS step gives the signing time and never a first_seen", async () => {
  const e = entry();
  const ok = { failures: [], appVersion: e.version, size: e.size! };
  const run = (signedAt: unknown) => extract(["a-drive"], recipes, async () => headOf(e), async () => ({ ...ok, signedAt: signedAt as string }));
  assert.deepEqual(await run("2026-12-02T05:23:52Z"), [entry("a-drive", { app_signed_at: "2026-12-02T05:23:52Z" })]);
  // No time, or one in a form the file does not hold, costs the date and never the entry.
  for (const none of [null, undefined, "", "2 Dec 2026 at 05:23:52", 5]) assert.deepEqual(await run(none), [e], String(none));
});

test("only assembling says when a version was first seen", () => {
  const head = { catalog: "oar", sequence: 1796465192, generated_at: "2026-12-05T10:00:00Z", recipes };
  const first = "2026-12-03T18:00:00Z";
  const one = (planDoc: unknown, extracted: Partial<VersionEntry> = {}, warn?: (m: string) => void) => assemble(head, planDoc, { entries: [entry("a-drive", extracted)] }, warn).versions[0]!;
  // The same version as the published file named: its first_seen, also when the file itself changed.
  assert.equal(one({ seen: [{ id: "a-drive", version: "134.0.1", first_seen: first }] }, { size: 139128903 }).first_seen, first);
  // The same version, from before the date was kept: when it was first seen is not known, so nothing is said.
  assert.equal(Object.hasOwn(one({ seen: [{ id: "a-drive", version: "134.0.1" }] }), "first_seen"), false);
  // Another version, or a recipe the published file did not name: seen now.
  assert.equal(one({ seen: [{ id: "a-drive", version: "133.0.0", first_seen: first }] }).first_seen, head.generated_at);
  assert.equal(one({ seen: [{ id: "b-viewer", version: "134.0.1", first_seen: first }] }).first_seen, head.generated_at);
  assert.equal(one(undefined).first_seen, head.generated_at);
  // What the macOS step says about it counts for nothing.
  assert.equal(one(undefined, { first_seen: "2020-01-01T00:00:00Z" }).first_seen, head.generated_at);
  assert.equal(one({ seen: [{ id: "a-drive", version: "134.0.1", first_seen: first }] }, { first_seen: "2020-01-01T00:00:00Z" }).first_seen, first);
  // A broken `seen` is no `seen`: the version then counts as new, and the file is valid as always.
  for (const seen of [7, "x", {}, [null, 7, "a-drive"], [{ id: "a-drive" }], [{ id: "a-drive", version: "1\n2", first_seen: first }], [{ id: "a-drive", version: "134.0.1", first_seen: "yesterday" }]]) {
    assert.equal(one({ seen }).first_seen, head.generated_at, JSON.stringify(seen));
  }
  // A date after the build is left out with a warning, whichever input it came from; the entry stays.
  const { warnings, warn } = collect();
  const late = "2026-12-05T10:00:01Z";
  assert.deepEqual(one({ seen: [{ id: "a-drive", version: "134.0.1", first_seen: late }] }, { app_signed_at: late }, warn), now(entry()));
  const kept = assemble(head, { keep: [entry("b-viewer", { app_signed_at: late, first_seen: late })] }, undefined, warn);
  assert.deepEqual(kept.versions, [now(entry("b-viewer"))]);
  assert.equal(warnings.length, 4, warnings.join("\n"));
  // A kept entry keeps the dates of its app; only when it was last confirmed moves on.
  const dated = entry("b-viewer", { app_signed_at: "2026-12-02T05:23:52Z", first_seen: first, last_seen: "2026-12-04T10:00:00Z" });
  assert.deepEqual(assemble(head, { keep: [dated] }, undefined).versions, [now(dated)]);
});

test("an entry stays, with when it was last confirmed, while its download cannot be reached or checked", async () => {
  const first = "2026-12-03T18:00:00Z";
  const at = (generated_at: string) => ({ catalog: "oar", sequence: 1796465192, generated_at, recipes });
  const down = async (): Promise<Head> => { throw new Error("HEAD: HTTP 503"); };
  const up = async (url: string): Promise<Head> => ({ ...headOf(entry()), finalUrl: url });
  // a-drive from a build that already kept last_seen, b-viewer from before: the build that published it confirmed it.
  const a = entry("a-drive", { first_seen: first, last_seen: "2026-12-05T04:00:00Z" });
  const published = file([a, entry("b-viewer")]);
  const stale = [a, now(entry("b-viewer"))];

  // Build 1: nothing is reached. Both entries stay as the last build that confirmed them left them.
  const plan1 = await planAll(recipes, published, down);
  assert.deepEqual(plan1, { keep: [], todo: [], seen: [{ id: "a-drive", version: "134.0.1", first_seen: first }, { id: "b-viewer", version: "134.0.1" }], stale });
  const file1 = assemble(at("2026-12-05T16:00:00Z"), plan1, undefined);
  assert.deepEqual(file1.versions, stale);
  assert.equal(Object.hasOwn(file1, "seen"), false);
  // Build 2: still away. Nothing moves, however many builds pass.
  const plan2 = await planAll(recipes, file1, down);
  assert.deepEqual(plan2.stale, stale);
  const file2 = assemble(at("2026-12-05T22:00:00Z"), plan2, undefined);
  assert.deepEqual(file2.versions, stale);
  // Build 3: reached again and the same file: kept, and confirmed now.
  const t3 = "2026-12-06T04:00:00Z";
  const plan3 = await planAll(recipes, file2, up);
  assert.deepEqual(plan3, { keep: stale, todo: [], seen: [], stale: [] });
  assert.deepEqual(assemble(at(t3), plan3, undefined).versions, [{ ...a, last_seen: t3 }, entry("b-viewer", { last_seen: t3 })]);

  // Reached, but another file that does not pass the check (no extracted entry): the published entry stays too.
  const moved = async (url: string): Promise<Head> => ({ ...headOf(entry()), finalUrl: url, size: 5 });
  const planMoved = await planAll(recipes, published, moved);
  assert.deepEqual(planMoved.todo, ["a-drive", "b-viewer"]);
  assert.deepEqual(assemble(at(t3), planMoved, { entries: [] }).versions, stale);
  // Read again: the same version keeps its first_seen, a new one is new, and both are confirmed now.
  const again = assemble(at(t3), planMoved, { entries: [entry("a-drive", { size: 5 }), entry("b-viewer", { version: "135.0.0" })] });
  assert.deepEqual(again.versions, [entry("a-drive", { size: 5, first_seen: first, last_seen: t3 }), entry("b-viewer", { version: "135.0.0", first_seen: t3, last_seen: t3 })]);

  // What the macOS step says of last_seen counts for nothing, and a stale entry never wins from one that was confirmed.
  assert.equal(assemble(at(t3), undefined, { entries: [entry("a-drive", { last_seen: "2020-01-01T00:00:00Z" })] }).versions[0]!.last_seen, t3);
  assert.deepEqual(assemble(at(t3), { keep: [entry("a-drive")], stale: [entry("a-drive", { version: "1.0", last_seen: first })] }, undefined).versions, [entry("a-drive", { last_seen: t3 })]);
  // A last_seen after the build is left out with a warning; a recipe that is gone or changed has no entry.
  const { warnings, warn } = collect();
  assert.deepEqual(assemble(at("2026-12-01T00:00:00Z"), { stale: [entry("b-viewer", { last_seen: NOW })] }, undefined, warn).versions, [entry("b-viewer")]);
  assert.equal(warnings.length, 1, warnings.join("\n"));
  assert.deepEqual(assemble({ ...at(t3), recipes: recipes.slice(1) }, plan1, undefined).versions, [stale[1]]);
});

test("without a plan the published file itself is what stays", () => {
  const first = "2026-12-03T18:00:00Z";
  const t = "2026-12-05T16:00:00Z";
  const head = { catalog: "oar", sequence: 1796465192, generated_at: t, recipes };
  const a = entry("a-drive", { first_seen: first, last_seen: "2026-12-05T04:00:00Z" });
  const published = { ...file([a, entry("b-viewer")]), seen: undefined };
  // The plan job failed: every extract entry stays as it was published, an older one with the time of its build.
  for (const noPlan of [undefined, null, "x", {}]) assert.deepEqual(assemble(head, noPlan, undefined, undefined, published).versions, [a, now(entry("b-viewer"))], JSON.stringify(noPlan));
  // No plan, but the macOS step read a-drive: the same version keeps its first_seen, by the published file alone.
  const read = assemble(head, undefined, { entries: [entry("a-drive", { size: 5 })] }, undefined, published);
  assert.deepEqual(read.versions, [entry("a-drive", { size: 5, first_seen: first, last_seen: t }), now(entry("b-viewer"))]);
  // The published file comes before a plan that says otherwise, and an entry this build confirmed before both.
  const lying = { seen: [{ id: "a-drive", version: "134.0.1", first_seen: "2020-01-01T00:00:00Z" }], stale: [entry("a-drive", { version: "1.0" })] };
  assert.deepEqual(assemble(head, lying, undefined, undefined, published).versions[0], a);
  assert.equal(assemble(head, lying, { entries: [entry("a-drive")] }, undefined, published).versions[0]!.first_seen, first);
  assert.deepEqual(assemble(head, { keep: [entry("a-drive", { version: "135.0.0" })] }, undefined, undefined, published).versions[0], entry("a-drive", { version: "135.0.0", last_seen: t }));
  // What the published file remembered of a recipe without an entry is carried on.
  const line = { id: "b-viewer", version: "134.0.1", first_seen: first };
  const remembered = assemble(head, undefined, undefined, undefined, { ...file([a]), seen: [line] });
  assert.deepEqual(remembered.versions, [a]);
  assert.deepEqual(remembered.seen, [line]);
  // An entry that no longer fits its recipe is not carried on, and a broken file is no file.
  assert.deepEqual(assemble(head, undefined, undefined, undefined, file([entry("a-drive", { download: "https://old.example/a.dmg" }), entry("c-chrome")])).versions, []);
  for (const broken of [null, 7, "x", [], { versions: "x", seen: 7 }]) assert.deepEqual(assemble(head, undefined, undefined, undefined, broken), { ...file([]), generated_at: t }, JSON.stringify(broken));
});

test("the check holds what the file remembers to the same rules as an entry", () => {
  const line = { id: "b-viewer", version: "134.0.1", first_seen: "2026-12-03T18:00:00Z" };
  const withSeen = (seen: unknown) => ({ ...file(), seen });
  const refuse = (doc: unknown, why: RegExp) => assert.throws(() => checkVersions(doc, recipes), (e: unknown) => e instanceof VersionsError && why.test(e.message), JSON.stringify(doc).slice(0, 200));
  assert.deepEqual(checkVersions(withSeen([line]), recipes).seen, [line]);
  assert.deepEqual(checkVersions(withSeen([{ id: "b-viewer", version: "134.0.1" }]), recipes).seen, [{ id: "b-viewer", version: "134.0.1" }]);
  for (const seen of [7, "x", {}, [], null]) refuse(withSeen(seen), /seen is not a list/);
  for (const bad of [null, 7, {}, { version: "1" }]) refuse(withSeen([bad]), /seen: a line without an id/);
  refuse(withSeen([{ ...line, download: "https://evil.example/a.dmg" }]), /nothing else/);
  refuse(withSeen([{ id: "b-viewer" }]), /must have id and version/);
  refuse(withSeen([{ ...line, id: "a-drive" }]), /has an entry/);
  refuse(withSeen([line, line]), /more than one line/);
  refuse(withSeen([{ ...line, id: "c-chrome" }]), /not a recipe that names a source/);
  refuse(withSeen([{ ...line, id: "nope" }]), /not a recipe that names a source/);
  refuse(withSeen([{ ...line, version: "1.0\nevil" }]), /version is not a version number/);
  for (const first_seen of ["yesterday", null, 5, "2026-12-05T10:00:01Z"]) refuse(withSeen([{ ...line, first_seen }]), /first_seen is not a time before generated_at/);
});

test("assembling always gives a valid file, whatever the inputs hold", () => {
  const head = { catalog: "oar", sequence: 1796465192, generated_at: "2026-12-05T10:00:00Z", recipes };
  for (const garbage of [undefined, null, 7, "x", [], {}, { keep: "x", entries: "x" }, { keep: [null, 1, "a-drive", []], entries: [{}] }, { keep: { length: 1, 0: entry() } }]) {
    assert.deepEqual(assemble(head, garbage, garbage), file([]), JSON.stringify(garbage));
  }
  // Bad entries are dropped one by one, with a warning each; the good ones stay.
  const { warnings, warn } = collect();
  const planDoc = { keep: [entry("b-viewer"), { ...entry(), version: "1.0\nevil" }, entry("b-viewer", { version: "9" }), { ...entry("c-chrome") }], todo: ["x"], more: "ignored" };
  const extracted = { entries: [{ ...entry(), note: "x" }, { ...entry(), download: "https://evil.example/a.dmg" }, { ...entry(), sha256: "x" }] };
  const doc = assemble(head, planDoc, extracted, warn);
  assert.deepEqual(doc, file([now(entry("b-viewer"))]));
  assert.equal(warnings.length, 6, warnings.join("\n"));
  assert.ok(warnings.every((w) => /^(plan|extracted): /.test(w) && !w.includes("\n")), warnings.join("\n"));
  // An input can never make more entries than the file may hold, and no list is too long to handle.
  assert.deepEqual(validEntries(Array.from({ length: 6000 }, () => entry()), recipes, () => {}, "x"), [entry()]);
});

test("a versions file belongs to the recipes.json of the same build", () => {
  const dist = join(mkdtempSync(join(tmpdir(), "oar-versions-")), "dist");
  build({ dist, now: new Date("2026-12-05T10:00:00Z") });
  const built = JSON.parse(readFileSync(join(dist, "recipes.json"), "utf8"));
  const real = (built.recipes as Recipe[]).filter((r) => typeof r.install.version_from === "object" && r.install.version_from.type === "extract");
  assert.ok(real.length > 0, "the catalog has recipes with version_from extract");
  const doc = assemble(built, { keep: real.map((r) => entry(r.id, { download: r.install.download! })) }, undefined);
  assert.deepEqual(doc.versions.map((e) => e.id), real.map((r) => r.id).sort());
  for (const k of ["catalog", "sequence", "generated_at"] as const) assert.equal(doc[k], built[k]);
  assert.throws(() => checkVersionsIn(dist), /ENOENT/);
});

test("the commands run to the end: no ids give no entries, broken inputs give a valid empty file", () => {
  const tmp = mkdtempSync(join(tmpdir(), "oar-versions-"));
  const tool = resolve(import.meta.dirname, "versions.ts");
  const cli = (...args: string[]) => execFileSync(process.execPath, [tool, ...args], { encoding: "utf8", timeout: 60_000, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, GITHUB_OUTPUT: "", GITHUB_ACTIONS: "" } });
  const json = (name: string) => JSON.parse(readFileSync(join(tmp, name), "utf8"));

  // Loads tools/verify.ts next to this tool, without a download.
  cli("extract", "--out", join(tmp, "extracted.json"));
  assert.deepEqual(json("extracted.json"), { entries: [] });
  assert.match(cli("extract", "--out", join(tmp, "extracted.json"), "no-such-app"), /"no-such-app": not a recipe that names a source[\s\S]*0 of 1 extracted/);

  const dist = join(tmp, "dist");
  build({ dist });
  const recipes = json("dist/recipes.json");
  const empty = { schema: "oar.versions.v1", catalog: recipes.catalog, sequence: recipes.sequence, generated_at: recipes.generated_at, versions: [] };
  cli("assemble", "--dist", dist);
  assert.deepEqual(json("dist/versions.json"), empty);
  writeFileSync(join(tmp, "plan.json"), '{"keep": [');
  writeFileSync(join(tmp, "big.json"), `{"entries": ["${"x".repeat(5 * 1024 * 1024)}"]}`);
  const out = cli("assemble", "--dist", dist, "--plan", join(tmp, "plan.json"), "--extracted", join(tmp, "big.json"));
  assert.match(out, /plan\.json: ignored[\s\S]*big\.json: ignored \(too large\)/);
  assert.deepEqual(json("dist/versions.json"), empty);
  assert.deepEqual(checkVersionsIn(dist), empty);
  // Published, versions.json may be newer than the recipes.json next to it (a recipes.json that says nothing new is
  // not published again), but never older and never of another catalog.
  const put = (over: object) => writeFileSync(join(dist, "versions.json"), JSON.stringify({ ...empty, ...over }));
  put({ sequence: recipes.sequence + 5, generated_at: "2099-01-01T00:00:00Z" });
  assert.equal(checkVersionsIn(dist).sequence, recipes.sequence + 5);
  put({ sequence: recipes.sequence - 1 });
  assert.throws(() => checkVersionsIn(dist), /sequence is older than that of recipes\.json/);
  put({ generated_at: "2000-01-01T00:00:00Z" });
  assert.throws(() => checkVersionsIn(dist), /generated_at is older than that of recipes\.json/);
  put({ catalog: "other" });
  assert.throws(() => checkVersionsIn(dist), /catalog differs from recipes\.json/);
  cli("assemble", "--dist", dist, "--plan", join(tmp, "missing.json"), "--extracted", join(tmp, "missing-too.json"));
  assert.deepEqual(json("dist/versions.json"), empty);

  // Without a build there is nothing to assemble for, and a wrong command says how it is used.
  assert.throws(() => cli("assemble", "--dist", join(tmp, "nowhere")), /ENOENT/);
  assert.throws(() => cli("publish"), /usage: node tools\/versions\.ts plan/);
});

test("a Last-Modified that is only the time of the answer is no date of the file", async () => {
  // Enreach's nginx, 16 December 2026: Last-Modified equals Date on every request, in the old RFC 850 form, and no ETag.
  const at = (date: string, modified: string) => (async () => new Response(null, { status: 200, headers: { "content-length": "124635243", date, "last-modified": modified } })) as typeof fetch;
  const now = "Wed, 16 Dec 2026 10:58:23 GMT";
  assert.deepEqual(await head("https://dl.x.example/X.zip", { fetch: at(now, "Wednesday, 16-Dec-2026 10:58:23 GMT") }), { finalUrl: "https://dl.x.example/X.zip", size: 124635243 });
  assert.deepEqual(await head("https://dl.x.example/X.zip", { fetch: at(now, "Wed, 16 Dec 2026 10:58:24 GMT") }), { finalUrl: "https://dl.x.example/X.zip", size: 124635243 }, "a date after the answer is no date either");
  // A real date of the file stays, also without a Date header.
  assert.deepEqual(await head("https://dl.x.example/X.zip", { fetch: at(now, "Tue, 24 Nov 2026 19:36:38 GMT") }), { finalUrl: "https://dl.x.example/X.zip", size: 124635243, lastModified: "2026-11-24T19:36:38Z" });
  const undated = (async () => new Response(null, { status: 200, headers: { "content-length": "10", "last-modified": "Tue, 24 Nov 2026 19:36:38 GMT" } })) as typeof fetch;
  assert.deepEqual(await head("https://dl.x.example/X.zip", { fetch: undated }), { finalUrl: "https://dl.x.example/X.zip", size: 10, lastModified: "2026-11-24T19:36:38Z" });
});

test("a HEAD or a page read is tried again after a network failure, and says what failed", async () => {
  const reset = () => new TypeError("fetch failed", { cause: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }) });
  const ok = () => new Response(null, { status: 200, headers: { "content-length": "10", "last-modified": "Wed, 02 Dec 2026 16:26:06 GMT" } });
  const waits: number[] = [];
  const sleep = async (ms: number) => void waits.push(ms);

  // Fails once at the mirror, then the redirector is asked again from the start and the HEAD works.
  let calls: string[] = [];
  let failed = false;
  const flaky = (async (url: string) => {
    calls.push(url);
    if (url === "https://dl.x.example/latest") return new Response(null, { status: 302, headers: { location: "https://mirror.x.example/X.dmg" } });
    if (!failed) {
      failed = true;
      throw reset();
    }
    return ok();
  }) as typeof fetch;
  assert.deepEqual(await head("https://dl.x.example/latest", { fetch: flaky, sleep }), { finalUrl: "https://mirror.x.example/X.dmg", size: 10, lastModified: "2026-12-02T16:26:06Z" });
  assert.deepEqual(calls, ["https://dl.x.example/latest", "https://mirror.x.example/X.dmg", "https://dl.x.example/latest", "https://mirror.x.example/X.dmg"]);
  assert.deepEqual(waits, [3000]);

  // A failure that stays: three tries in all, and the message names the cause and the host.
  calls = [];
  waits.length = 0;
  const down = (async (url: string) => {
    calls.push(url);
    throw reset();
  }) as typeof fetch;
  await assert.rejects(head("https://dl.x.example/X.dmg", { fetch: down, sleep }), /^Error: fetch failed \(ECONNRESET at dl\.x\.example\)$/);
  assert.equal(calls.length, 3);
  assert.deepEqual(waits, [3000, 6000]);
  calls = [];
  await assert.rejects(page("https://www.x.example/download", { fetch: down, sleep, retries: 0 }), /fetch failed \(ECONNRESET at www\.x\.example\)/);
  assert.equal(calls.length, 1);

  // A timeout is a network failure too; a cause without a code still says where.
  const slow = (async () => {
    throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
  }) as typeof fetch;
  await assert.rejects(head("https://dl.x.example/X.dmg", { fetch: slow, sleep, retries: 0 }), /no answer in time from dl\.x\.example/);
  const tls = (async () => {
    throw new TypeError("fetch failed", { cause: new Error("certificate has expired") });
  }) as typeof fetch;
  await assert.rejects(head("https://dl.x.example/X.dmg", { fetch: tls, sleep, retries: 0 }), /fetch failed \(certificate has expired at dl\.x\.example\)/);

  // A page whose body is cut off halfway is read again.
  let cut = true;
  const halfway = (async () => {
    if (!cut) return new Response("<a href=\"x\">x</a>", { status: 200 });
    cut = false;
    const body = new ReadableStream({ pull: (c) => c.error(new TypeError("terminated", { cause: { code: "UND_ERR_SOCKET" } })) });
    return new Response(body, { status: 200 });
  }) as typeof fetch;
  assert.equal((await page("https://www.x.example/download", { fetch: halfway, sleep })).body, "<a href=\"x\">x</a>");

  // An answer is never tried again: an HTTP error and a check that fails are facts, not luck.
  calls = [];
  const gone = (async (url: string) => {
    calls.push(url);
    return new Response(null, { status: 410 });
  }) as typeof fetch;
  await assert.rejects(head("https://dl.x.example/X.dmg", { fetch: gone, sleep }), /HTTP 410/);
  await assert.rejects(page("https://www.x.example/download", { fetch: gone, sleep }), /HTTP 410/);
  assert.equal(calls.length, 2);
  assert.deepEqual(await head("https://dl.x.example/X.dmg", { fetch: (async () => new Response(null, { status: 200 })) as typeof fetch, sleep }), { finalUrl: "https://dl.x.example/X.dmg" });
});

test("a HEAD follows redirects itself, only over https, and says what the server tells of the file", async () => {
  const pages: Record<string, { status: number; headers: Record<string, string> }> = {
    "https://x.example/latest": { status: 302, headers: { location: "https://dl.x.example/dl" } },
    "https://dl.x.example/dl": { status: 301, headers: { location: "/v15/X.dmg" } },
    "https://dl.x.example/v15/X.dmg": { status: 200, headers: { "content-length": "138617397", "last-modified": "Wed, 02 Dec 2026 16:26:06 GMT" } },
    "https://x.example/insecure": { status: 302, headers: { location: "http://dl.x.example/X.dmg" } },
    "https://x.example/loop": { status: 302, headers: { location: "https://x.example/loop" } },
    "https://x.example/nowhere": { status: 302, headers: {} },
    "https://x.example/gone": { status: 404, headers: {} },
    "https://x.example/chunked": { status: 200, headers: { "last-modified": "Wed, 02 Dec 2026 16:26:06 GMT" } },
    "https://x.example/empty": { status: 200, headers: { "content-length": "0", "last-modified": "Wed, 02 Dec 2026 16:26:06 GMT" } },
    "https://x.example/zipped": { status: 200, headers: { "content-length": "10", "content-encoding": "gzip", "last-modified": "Wed, 02 Dec 2026 16:26:06 GMT" } },
    "https://x.example/undated": { status: 200, headers: { "content-length": "10" } },
    "https://x.example/baddate": { status: 200, headers: { "content-length": "10", "last-modified": "yesterday" } },
    "https://x.example/tagged": { status: 200, headers: { "content-length": "10", etag: '"d4380bb9"' } },
    "https://x.example/weak": { status: 200, headers: { "content-length": "10", etag: 'W/"d4380bb9"' } },
  };
  const seen: { url: string; method?: string; redirect?: string; agent?: string; encoding?: string }[] = [];
  const fake = (async (url: string, init?: RequestInit) => {
    seen.push({ url, method: init?.method, redirect: init?.redirect, agent: (init?.headers as Record<string, string>)["User-Agent"], encoding: (init?.headers as Record<string, string>)["Accept-Encoding"] });
    const p = pages[url]!;
    return new Response(null, { status: p.status, headers: p.headers });
  }) as typeof fetch;

  assert.deepEqual(await head("https://x.example/latest", { fetch: fake }), { finalUrl: "https://dl.x.example/v15/X.dmg", size: 138617397, lastModified: "2026-12-02T16:26:06Z" });
  assert.equal(seen.length, 3);
  assert.ok(seen.every((s) => s.method === "HEAD" && s.redirect === "manual" && s.agent === "oar-catalog-versions"));
  // The size must be the file's own, not that of a compressed copy (which differs per client).
  assert.ok(seen.every((s) => s.encoding === "identity"));
  assert.deepEqual(await head("https://x.example/zipped", { fetch: fake }), { finalUrl: "https://x.example/zipped", lastModified: "2026-12-02T16:26:06Z" }, "no size of a compressed copy");
  await assert.rejects(head("http://x.example/latest", { fetch: fake }), /not an https URL/);
  await assert.rejects(head("https://x.example/insecure", { fetch: fake }), /non-https/);
  await assert.rejects(head("https://x.example/loop", { fetch: fake }), /more than 10 redirects/);
  await assert.rejects(head("https://x.example/nowhere", { fetch: fake }), /without a Location/);
  await assert.rejects(head("https://x.example/gone", { fetch: fake }), /HTTP 404/);
  // Each field only when the server gives a usable one; none of them is required.
  assert.deepEqual(await head("https://x.example/chunked", { fetch: fake }), { finalUrl: "https://x.example/chunked", lastModified: "2026-12-02T16:26:06Z" });
  assert.deepEqual(await head("https://x.example/empty", { fetch: fake }), { finalUrl: "https://x.example/empty", lastModified: "2026-12-02T16:26:06Z" });
  assert.deepEqual(await head("https://x.example/undated", { fetch: fake }), { finalUrl: "https://x.example/undated", size: 10 });
  assert.deepEqual(await head("https://x.example/baddate", { fetch: fake }), { finalUrl: "https://x.example/baddate", size: 10 });
  assert.deepEqual(await head("https://x.example/tagged", { fetch: fake }), { finalUrl: "https://x.example/tagged", size: 10, etag: '"d4380bb9"' });
  assert.deepEqual(await head("https://x.example/weak", { fetch: fake }), { finalUrl: "https://x.example/weak", size: 10 }, "a weak ETag names no bytes");
});

test("assemble reads the extract groups from one folder: every group's file on its own, a broken one only warns", () => {
  const dir = mkdtempSync(join(tmpdir(), "extracted-"));
  for (const [g, doc] of [["1", { entries: [entry("a-drive")] }], ["2", { entries: [entry("b-viewer")] }], ["3", "not json"], ["4", { other: 1 }]] as const) {
    mkdirSync(join(dir, `versions-extracted-${g}`));
    writeFileSync(join(dir, `versions-extracted-${g}`, "extracted.json"), typeof doc === "string" ? doc : JSON.stringify(doc));
  }
  const warnings: string[] = [];
  const doc = readExtracted(dir, (m) => warnings.push(m)) as { entries: VersionEntry[] };
  assert.deepEqual(doc.entries.map((e) => e.id), ["a-drive", "b-viewer"]);
  assert.equal(warnings.length, 2);
  // One file still works, and a folder that is not there (no group ran) is no input at all.
  const one = join(dir, "versions-extracted-1", "extracted.json");
  assert.deepEqual(readExtracted(one, () => {}), { entries: [entry("a-drive")] });
  assert.equal(readExtracted(join(dir, "none"), () => {}), undefined);
});

// The recipes whose source a Mac reads itself: versions.json lists them too, each bound to a link its source can name.
const feedRecipe = (id: string, version_from: Recipe["install"]["version_from"], download?: string) =>
  ({ id, version_key: "CFBundleShortVersionString", install: { format: "dmg", app: "X.app", ...(download && { download }), version_from } }) as Recipe;
const github = feedRecipe("g-rect", { type: "github", repo: "rxhanson/Rectangle", asset: "Rectangle*.dmg" });
const tagged = feedRecipe("g-fuse", { type: "github", repo: "macfuse/macfuse", asset: "macfuse-*.dmg", tag_prefix: "core@" });
const electron = feedRecipe("e-chat", { type: "electron", feed: "https://dl.example/chat/mac/latest-mac.yml" });
const sparkle = feedRecipe("s-edit", { type: "sparkle", feed: "https://edit.example/appcast.xml" });
const fixed = feedRecipe("j-fixed", { type: "json", url: "https://x.example/j", version: "v" }, "https://dl.example/j-fixed.dmg");
const moved = feedRecipe("r-moved", { type: "redirect" }, "https://dl.example/latest");
const feeds = [github, tagged, electron, sparkle, fixed, moved];
const RECT = "https://github.com/rxhanson/Rectangle/releases/download/v0.87/Rectangle0.87.dmg";

test("an entry of a recipe whose source names the link is bound to what that source can name", () => {
  const fits = (r: Recipe, yes: string[], no: unknown[]) => {
    for (const u of yes) assert.ok(fitsRecipe(r, u), `${r.id} should accept ${u}`);
    for (const u of no) assert.ok(!fitsRecipe(r, u), `${r.id} should refuse ${JSON.stringify(u)}`);
  };
  // A release file of the recipe's own repository, named as the recipe's asset.
  fits(github, [RECT, "https://github.com/rxhanson/Rectangle/releases/download/0.87.1/Rectangle0.87.1.dmg"], [
    "https://github.com/evil/Rectangle/releases/download/v0.87/Rectangle0.87.dmg",
    "https://github.com/rxhanson/Rectangle/releases/download/v0.87/Other.dmg",
    "https://github.com/rxhanson/Rectangle/releases/download/v0.87/x/Rectangle0.87.dmg",
    "https://github.com/rxhanson/Rectangle/releases/download/v0.87/Rectangle0.87.dmg?x=1",
    "https://github.com/rxhanson/Rectangle/archive/v0.87/Rectangle0.87.dmg",
    "http://github.com/rxhanson/Rectangle/releases/download/v0.87/Rectangle0.87.dmg",
    "https://github.com.evil.example/rxhanson/Rectangle/releases/download/v0.87/Rectangle0.87.dmg",
  ]);
  fits(tagged, ["https://github.com/macfuse/macfuse/releases/download/core%405.1.2/macfuse-5.1.2.dmg"], ["https://github.com/macfuse/macfuse/releases/download/core%405.1.2/macfuse-.dmg"]);
  // A file with the recipe's format in the update file's own folder, and nowhere else.
  fits(electron, ["https://dl.example/chat/mac/Chat-4.2.1-arm64.dmg", "https://dl.example/chat/mac/Chat%204.2.1.dmg"], [
    "https://dl.example/chat/Chat-4.2.1.dmg",
    "https://dl.example/chat/mac/sub/Chat-4.2.1.dmg",
    "https://dl.example/chat/mac/Chat-4.2.1.zip",
    "https://dl.example/chat/mac/Chat-4.2.1.dmg?to=evil",
    "https://evil.example/chat/mac/Chat-4.2.1.dmg",
    "https://dl.example/chat/mac/../../x.dmg",
  ]);
  // Nothing in the recipe bounds what an appcast names: https, and a link of a sane length.
  fits(sparkle, ["https://cdn.edit.example/Edit-3.1.dmg"], ["http://cdn.edit.example/Edit-3.1.dmg", "ftp://x/y.dmg", "https://user:pw@cdn.example/x.dmg", "not a link", `https://x.example/${"a".repeat(2000)}`, 7, null]);
  // A fixed link stays the only one, whatever the feed is.
  fits(fixed, ["https://dl.example/j-fixed.dmg"], ["https://dl.example/other.dmg"]);
  fits(moved, ["https://dl.example/latest"], ["https://cdn.example/App-1.2.dmg"]);
  fits(recipes[3]!, [], ["https://dl.example/d-plain.dmg"]);

  const e = { id: "g-rect", version: "0.87", download: RECT };
  assert.deepEqual(checkVersions(file([e]), feeds).versions, [e]);
  assert.throws(() => checkVersions(file([{ ...e, download: "https://evil.example/Rectangle0.87.dmg" }]), feeds), /not a link the recipe's source can name/);
  assert.throws(() => checkVersions(file([{ ...e, id: "j-fixed" }]), feeds), /not the recipe's install\.download/);
});

test("a plan lists the recipes a Mac reads itself: kept while the source names the same file, opened when it names another", async () => {
  const old = { id: "g-rect", version: "0.87", download: RECT, size: 10, last_modified: "2026-12-01T00:00:00Z" };
  const newer = RECT.replaceAll("0.87", "0.88");
  const heads: Record<string, Head> = { [RECT]: { finalUrl: RECT, size: 10, lastModified: "2026-12-01T00:00:00Z" }, [newer]: { finalUrl: newer, size: 11, lastModified: "2026-12-04T00:00:00Z" } };
  const headFn = async (url: string) => heads[url] ?? (() => { throw new Error("HEAD: HTTP 404"); })();
  let link = RECT;
  assert.deepEqual(await plan([github], file([old]), headFn, undefined, async () => link), { keep: [old], todo: [] });
  // A new release: the source names another link, so the published entry describes another file.
  link = newer;
  const p = await planAll([github], file([old]), headFn, undefined, async () => link);
  assert.deepEqual([p.keep, p.todo, p.seen, p.stale.map((e) => e.version)], [[], ["g-rect"], [{ id: "g-rect", version: "0.87" }], ["0.87"]]);

  // A source that cannot be read: the published entry stays. tools/sources.ts warns for these recipes, so here it is
  // a notice; for an extract recipe, which has no other check, it stays a warning.
  const levels: [string, string | undefined][] = [];
  const failing = await planAll([github, ...recipes], file([old, entry()]), headFn, (m, level) => void levels.push([m.split(":")[0]!, level]), async (r) => (r.id === "g-rect" ? Promise.reject(new Error("GitHub releases: HTTP 503")) : r.install.download!));
  assert.deepEqual(levels, [["a-drive", undefined], ["b-viewer", undefined], ["g-rect", "notice"]]);
  assert.deepEqual([failing.keep, failing.todo, failing.stale.map((e) => e.id)], [[], [], ["a-drive", "g-rect"]]);
});

test("a plan opens only so many apps without a published version per run, another part each run, and never holds back extract", async () => {
  const many = Array.from({ length: 7 }, (_, i) => feedRecipe(`n-${i}`, { type: "json", url: "https://x.example/j", version: "v" }, `https://dl.example/n-${i}.dmg`));
  const headFn = async (url: string): Promise<Head> => ({ finalUrl: url, size: 5, lastModified: "2026-12-01T00:00:00Z" });
  const slot = 6 * 3600_000;
  const run = async (at: number, previous: unknown = file([])) => {
    const { warnings, warn } = collect();
    const p = await planAll([...many, ...recipes], previous, headFn, warn, undefined, undefined, undefined, () => at, { newPerRun: 3 });
    return { todo: p.todo, warnings };
  };
  // The extract recipes always go; of the seven new ones three, and the notice says how many wait.
  const first = await run(0);
  assert.deepEqual(first.todo, ["a-drive", "b-viewer", "n-0", "n-1", "n-2"]);
  assert.deepEqual(first.warnings, ["4 apps without a published version wait for a later run: at most 3 of them are opened per run"]);
  // The next run starts one further, so one that never gets an entry does not keep its place.
  assert.deepEqual((await run(slot)).todo, ["a-drive", "b-viewer", "n-1", "n-2", "n-3"]);
  assert.deepEqual((await run(6 * slot)).todo, ["a-drive", "b-viewer", "n-0", "n-1", "n-6"]);
  // Once few enough are left they all go, and an app that has an entry is not counted: its new file always goes.
  const had = (i: number) => ({ id: `n-${i}`, version: "1", download: `https://dl.example/n-${i}.dmg`, size: 4, last_modified: "2026-11-01T00:00:00Z" });
  const later = await run(0, file([0, 1, 2, 3, 4].map(had)));
  assert.deepEqual(later.todo, ["a-drive", "b-viewer", "n-0", "n-1", "n-2", "n-3", "n-4", "n-5", "n-6"]);
  assert.deepEqual(later.warnings, []);
});

test("a plan sends a few kept versions without a signing time back to the macOS step, another few every hour", async () => {
  const many = Array.from({ length: 5 }, (_, i) => feedRecipe(`s-${i}`, { type: "json", url: "https://x.example/j", version: "v" }, `https://dl.example/s-${i}.dmg`));
  const headFn = async (url: string): Promise<Head> => ({ finalUrl: url, size: 5, lastModified: "2026-12-01T00:00:00Z" });
  const kept = (i: number, more: object = {}) => ({ id: `s-${i}`, version: "1", download: `https://dl.example/s-${i}.dmg`, size: 5, last_modified: "2026-12-01T00:00:00Z", ...more });
  // s-0 was signed, s-1 was first seen after signing times were read (its signature names none), the others not.
  const previous = file([kept(0, { app_signed_at: "2026-11-30T00:00:00Z" }), kept(1, { first_seen: "2026-12-12T00:00:00Z" }), kept(2, { first_seen: "2026-12-01T00:00:00Z" }), kept(3), kept(4)]);
  const run = async (at: number, signedAtPerRun?: number) => {
    const { warnings, warn } = collect();
    const p = await planAll(many, previous, headFn, warn, undefined, undefined, undefined, () => at, signedAtPerRun === undefined ? {} : { signedAtPerRun });
    return { keep: p.keep.map((e) => e.id), todo: p.todo, seen: p.seen, warnings };
  };
  // Not asked for: everything is kept.
  assert.deepEqual((await run(0)).todo, []);
  const first = await run(0, 2);
  assert.deepEqual([first.keep, first.todo], [["s-0", "s-1", "s-4"], ["s-2", "s-3"]]);
  assert.deepEqual(first.warnings, ["3 kept versions have no signing time yet; 2 of them are opened again this run to read it"]);
  // The same version keeps its first_seen, and none when it had none.
  assert.deepEqual(first.seen, [{ id: "s-2", version: "1", first_seen: "2026-12-01T00:00:00Z" }, { id: "s-3", version: "1" }]);
  assert.deepEqual((await run(3600_000, 2)).todo, ["s-2", "s-4"]);
});

test("the macOS step makes an entry for a recipe a Mac reads itself, unless its source named another download meanwhile", async () => {
  const headFn = async (url: string): Promise<Head> => ({ finalUrl: url, size: 10, lastModified: "2026-12-01T00:00:00Z" });
  const ok = { failures: [], appVersion: "0.87", size: 10, signedAt: "2026-11-30T09:00:00Z" };
  assert.deepEqual(await extract(["g-rect"], feeds, headFn, async () => ok, undefined, async () => RECT), [
    { id: "g-rect", version: "0.87", download: RECT, size: 10, last_modified: "2026-12-01T00:00:00Z", app_signed_at: "2026-11-30T09:00:00Z" },
  ]);
  // The check reads the source itself: when that names another link afterwards, it may have looked at another file.
  let asked = 0;
  const { warnings, warn } = collect();
  assert.deepEqual(await extract(["g-rect"], feeds, headFn, async () => ok, warn, async () => (asked++ ? RECT.replaceAll("0.87", "0.88") : RECT)), []);
  assert.match(warnings[0]!, /g-rect: the source named another download while it was checked/);
  // A link the recipe's source cannot name never becomes an entry.
  const other = collect();
  assert.deepEqual(await extract(["g-rect"], feeds, headFn, async () => ok, other.warn, async () => "https://evil.example/Rectangle0.87.dmg"), []);
  assert.match(other.warnings[0]!, /not a link the recipe's source can name/);
});

test("the link of a recipe a Mac reads itself comes from its source, tried again when the network fails, and never outside the recipe", async () => {
  assert.equal(await sourceLink(recipes[0]!, { resolve: async () => ({ url: "https://never.example/asked" }) }), "https://dl.example/a-drive.dmg");
  assert.equal(await sourceLink(github, { resolve: async () => ({ url: RECT }) }), RECT);
  await assert.rejects(sourceLink(github, { resolve: async () => ({ url: "https://evil.example/Rectangle0.87.dmg" }) }), /a download the recipe does not allow/);
  // A dropped connection or a feed that does not answer in time is tried again; an answer that is wrong is not.
  let tries = 0;
  const flaky = async () => {
    if (tries++ < 2) throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNRESET" } });
    return { url: RECT };
  };
  assert.equal(await sourceLink(github, { resolve: flaky, sleep: async () => {} }), RECT);
  assert.equal(tries, 3);
  tries = 0;
  await assert.rejects(sourceLink(github, { resolve: async () => { tries++; throw new Error("appcast: HTTP 404"); }, sleep: async () => {} }), /HTTP 404/);
  assert.equal(tries, 1);
  await assert.rejects(sourceLink(github, { resolve: () => new Promise(() => {}), timeout: 5, retries: 1, sleep: async () => {} }), /no answer in time from github\.com/);
});

test("a server that refuses HEAD is asked once more with a GET whose body is never read", async () => {
  const asked: string[] = [];
  let cancelled = 0;
  const body = () => new ReadableStream({ cancel() { cancelled++; } });
  const server = (refusal: number) =>
    (async (url: string, init?: RequestInit) => {
      asked.push(`${init?.method} ${url}`);
      if (url === "https://x.example/pkg") return new Response(null, { status: 302, headers: { location: "https://cdn.x.example/X.pkg" } });
      if (init?.method === "HEAD") return new Response(null, { status: refusal });
      return new Response(body(), { status: 200, headers: { "content-length": "4884993", "last-modified": "Wed, 02 Dec 2026 16:26:06 GMT" } });
    }) as typeof fetch;
  for (const refusal of [403, 404, 405, 501]) {
    asked.length = 0;
    assert.deepEqual(await head("https://x.example/pkg", { fetch: server(refusal) }), { finalUrl: "https://cdn.x.example/X.pkg", size: 4884993, lastModified: "2026-12-02T16:26:06Z" });
    assert.deepEqual(asked, ["HEAD https://x.example/pkg", "HEAD https://cdn.x.example/X.pkg", "GET https://x.example/pkg", "GET https://cdn.x.example/X.pkg"]);
  }
  assert.equal(cancelled, 4);
  // Any other answer is what it is, and a GET that is refused too is an error.
  await assert.rejects(head("https://x.example/pkg", { fetch: server(500) }), /HEAD: HTTP 500/);
  await assert.rejects(head("https://x.example/pkg", { fetch: (async () => new Response(null, { status: 405 })) as typeof fetch }), /HEAD: HTTP 405/);
});

test("a build whose plan failed keeps the published entries, also from a file from before entries lost their hash", () => {
  const head = { catalog: "oar", sequence: 1796465192, generated_at: "2026-12-05T10:00:00Z", recipes };
  const legacy = file([{ ...entry("a-drive"), sha256: "ab".repeat(32) }, { ...entry("b-viewer"), sha256: "cd".repeat(32) }]);
  const doc = assemble(head, null, null, undefined, legacy);
  assert.deepEqual(doc.versions.map((e) => e.id), ["a-drive", "b-viewer"]);
  assert.ok(doc.versions.every((e) => !Object.hasOwn(e, "sha256")));
  assert.deepEqual(checkVersions(doc, recipes), doc);
});

test("largestFirst: the largest download first, so it fits the group's budget whatever comes before it in the list", async () => {
  const big = [recipe("adobe", { type: "extract" }), recipe("clion", { type: "extract" }), recipe("small", { type: "extract" }), recipe("chrome", noSource), recipe("gone", { type: "extract" })];
  const sizes: Record<string, number> = { adobe: 1.7e9, clion: 2.0e9, small: 3e7, chrome: 5e9 };
  const asked: string[] = [];
  const headFn = async (url: string): Promise<Head> => {
    asked.push(url);
    const id = url.split("/").pop()!.replace(".dmg", "");
    if (id === "gone") throw new Error("HTTP 404");
    return { finalUrl: url, size: sizes[id] };
  };
  // A recipe without version_from extract gets no HEAD here (its link comes from a source) and keeps its place among
  // the ones of size 0, like a failed HEAD and an id that is no recipe.
  assert.deepEqual(await largestFirst(["adobe", "chrome", "clion", "gone", "small", "nope", "adobe"], big, headFn), ["clion", "adobe", "small", "chrome", "gone", "nope"]);
  assert.ok(!asked.some((u) => u.includes("chrome")));
});
