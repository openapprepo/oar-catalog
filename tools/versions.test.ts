// versions.json: what the check lets into the file (a version number bound to one download of one extract recipe, and
// nothing else), which entries a plan keeps, when the macOS step makes an entry, and that assembling always gives a
// valid file whatever its inputs hold. No network and no downloads: HEAD and the recipe check are stand-ins.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { build } from "./build.ts";
import type { Recipe } from "./recipe.ts";
import { assemble, checkEntry, checkVersions, checkVersionsIn, extract, head, page, plan, readExtracted, sha256Of, validEntries, VersionsError, type Head, type VersionEntry } from "./versions.ts";

const recipe = (id: string, version_from: Recipe["install"]["version_from"]) =>
  ({ id, version_key: "CFBundleVersion", install: { format: "dmg", app: "X.app", download: `https://dl.example/${id}.dmg`, version_from } }) as Recipe;
const recipes = [recipe("a-drive", { type: "extract" }), recipe("b-viewer", { type: "extract" }), recipe("c-chrome", { type: "json", url: "https://x.example/j", version: "v" }), recipe("d-plain", "download")];
const entry = (id = "a-drive", over: Partial<VersionEntry> = {}): VersionEntry => ({ id, version: "134.0.1", download: `https://dl.example/${id}.dmg`, size: 139128902, last_modified: "2026-12-03T15:39:51Z", sha256: "ab".repeat(32), ...over });
const file = (versions: unknown[] = [entry()]) => ({ schema: "oar.versions.v1", catalog: "oar", sequence: 1796465192, generated_at: "2026-12-05T10:00:00Z", versions });
const headOf = (e: VersionEntry): Head => ({ finalUrl: e.download, size: e.size, lastModified: e.last_modified });
const collect = () => {
  const warnings: string[] = [];
  return { warnings, warn: (m: string) => void warnings.push(m) };
};

test("the check accepts a versions file and gives it back with exactly its fields", () => {
  const doc = file([entry("b-viewer", { version: "15.72.5 (a1+b)" }), entry()]);
  assert.deepEqual(checkVersions(doc, recipes), doc);
  assert.deepEqual(Object.keys(checkVersions(doc, recipes)), ["schema", "catalog", "sequence", "generated_at", "versions"]);
  assert.deepEqual(Object.keys(checkVersions(doc, recipes).versions[0]!), ["id", "version", "download", "size", "last_modified", "sha256"]);
  assert.deepEqual(checkVersions(file([]), recipes).versions, []);
});

test("the check refuses anything but a version number bound to an extract recipe's download", () => {
  const refuse = (doc: unknown, why: RegExp) => assert.throws(() => checkVersions(doc, recipes), (e: unknown) => e instanceof VersionsError && why.test((e as Error).message), JSON.stringify(doc).slice(0, 200));
  const with_ = (over: Record<string, unknown>) => file([{ ...entry(), ...over }]);
  const without = (key: string) => file([Object.fromEntries(Object.entries(entry()).filter(([k]) => k !== key))]);

  refuse(with_({ script: "curl | sh" }), /nothing else/);
  refuse(with_({ url: "https://evil.example/x.dmg" }), /nothing else/);
  refuse(JSON.parse(JSON.stringify(file()).replace('"id":', '"__proto__":{},"id":')), /nothing else/);
  for (const k of ["id", "version", "download", "sha256"]) refuse(without(k), /nothing else/);
  // What describes the file is optional, field by field: a server may give no size, no date or no ETag.
  for (const k of ["size", "last_modified"]) assert.deepEqual(checkVersions(without(k), recipes).versions[0], Object.fromEntries(Object.entries(entry()).filter(([x]) => x !== k)));
  const bare = { id: "a-drive", version: "1.0", download: "https://dl.example/a-drive.dmg", sha256: "ab".repeat(32) };
  assert.deepEqual(checkVersions(file([bare]), recipes).versions, [bare]);
  assert.deepEqual(Object.keys(checkVersions(file([{ etag: '"x1"', ...bare, size: 5 }]), recipes).versions[0]!), ["id", "version", "download", "size", "etag", "sha256"]);
  for (const etag of ['W/"x1"', "", "a b", "x".repeat(201), 'é"', 7, null]) refuse(with_({ etag }), /etag/);
  refuse(file(["a-drive"]), /not an object/);
  refuse(file([null]), /not an object/);
  refuse(file([[entry()]]), /not an object/);

  refuse(with_({ id: "c-chrome", download: "https://dl.example/c-chrome.dmg" }), /not a recipe with version_from extract/);
  refuse(with_({ id: "d-plain", download: "https://dl.example/d-plain.dmg" }), /not a recipe with version_from extract/);
  refuse(with_({ id: "unknown" }), /not a recipe with version_from extract/);
  refuse(with_({ id: 7 }), /not a recipe with version_from extract/);
  refuse(file([entry(), entry()]), /more than one entry/);

  for (const version of ["", " 1.0", "-1.0", "1.0\n", "1.0; rm -rf /", "1.0<script>", "1.0/2", "$(id)", "1".repeat(61), "1.0 é", 1.5, null, ["1.0"]]) refuse(with_({ version }), /version is not a version number/);
  assert.ok(checkVersions(with_({ version: "1".repeat(60) }), recipes));

  refuse(with_({ download: "https://dl.example/b-viewer.dmg" }), /download is not the recipe's/);
  refuse(with_({ download: "https://dl.example/a-drive.dmg?x" }), /download is not the recipe's/);
  for (const size of [0, -1, 1.5, "139128902", 2 ** 60, null, Number.NaN]) refuse(with_({ size }), /size/);
  for (const last_modified of ["2026-12-03T15:39:51.000Z", "2026-12-03T15:39:51+01:00", "2026-12-03 15:39:51Z", "Thu, 03 Dec 2026 15:39:51 GMT", "2026-13-03T15:39:51Z", "2026-02-30T15:39:51Z", 1796465192, null]) refuse(with_({ last_modified }), /last_modified/);
  for (const sha256 of ["AB".repeat(32), "ab".repeat(31), "ab".repeat(33), "zz".repeat(32), null]) refuse(with_({ sha256 }), /sha256/);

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
  assert.deepEqual(warnings, ["b-viewer: HEAD: HTTP 503; no version is published for it"]);
});

test("an entry of the published file that a recipe change left behind is a notice, not a warning", async () => {
  const headFn = async (url: string) => headOf(entry(url.includes("b-viewer") ? "b-viewer" : "a-drive"));
  const logged: [string, string | undefined][] = [];
  const warn = (m: string, level?: "notice") => void logged.push([m, level]);
  // a-drive downloads from elsewhere now, c-chrome is no longer an extract recipe, z-gone is no recipe at all: each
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

test("a plan keeps an entry whose Last-Modified moved when the bytes are the same, and only then", async () => {
  const { createHash } = await import("node:crypto");
  const previous = file([entry("a-drive", { sha256: createHash("sha256").update("same").digest("hex") }), entry("b-viewer")]);
  const moved = { ...headOf(entry()), lastModified: "2026-12-07T08:00:00Z" };
  const heads: Record<string, Head> = { "https://dl.example/a-drive.dmg": moved, "https://dl.example/b-viewer.dmg": headOf(entry("b-viewer")) };
  const headFn = async (url: string) => heads[url]!;
  const hashed: string[] = [];
  const hashOf = (body: string, lastModified = moved.lastModified) => async (url: string, size: number | undefined) => {
    hashed.push(`${url} ${size}`);
    return { sha256: createHash("sha256").update(body).digest("hex"), size: size ?? 0, lastModified };
  };

  // Same bytes: kept, with the Last-Modified the HEAD gives now, and only the moved file is downloaded.
  const kept = await plan(recipes, previous, headFn, undefined, undefined, hashOf("same"));
  assert.deepEqual(kept, { keep: [{ ...previous.versions[0]!, last_modified: "2026-12-07T08:00:00Z" }, previous.versions[1]], todo: [] });
  assert.deepEqual(hashed, ["https://dl.example/a-drive.dmg 139128902"]);

  // Other bytes, the same bytes under another Last-Modified than the HEAD gave, or a download that fails: to do, with a warning.
  for (const hashFn of [hashOf("other"), hashOf("same", "2026-12-03T15:39:51Z"), async () => { throw new Error("hash: HTTP 503"); }]) {
    const { warnings, warn } = collect();
    assert.deepEqual(await plan(recipes, previous, headFn, warn, undefined, hashFn), { keep: [previous.versions[1]], todo: ["a-drive"] });
    assert.equal(warnings.length, 1);
  }

  // Once the hashing budget is spent, the rest is to do without being downloaded.
  hashed.length = 0;
  let clock = 0;
  const { warnings, warn } = collect();
  assert.deepEqual(await plan(recipes, previous, headFn, warn, undefined, hashOf("same"), 1000, () => (clock += 1000)), { keep: [previous.versions[1]], todo: ["a-drive"] });
  assert.deepEqual(hashed, []);
  assert.match(warnings[0]!, /no time left/);

  // Another size, or no hashFn: never hashed, simply to do.
  hashed.length = 0;
  heads["https://dl.example/a-drive.dmg"] = { ...moved, size: 139128903 };
  assert.deepEqual(await plan(recipes, previous, headFn, undefined, undefined, hashOf("same")), { keep: [previous.versions[1]], todo: ["a-drive"] });
  assert.deepEqual(hashed, []);
  heads["https://dl.example/a-drive.dmg"] = moved;
  assert.deepEqual(await plan(recipes, previous, headFn), { keep: [previous.versions[1]], todo: ["a-drive"] });
});

test("a plan for a server without Last-Modified: an ETag keeps the entry, otherwise the bytes decide", async () => {
  const { createHash } = await import("node:crypto");
  const same = createHash("sha256").update("same").digest("hex");
  // a-drive: only an ETag (and a size). b-viewer: only a size, as the store of December 2026 gives.
  const previous = file([entry("a-drive", { last_modified: undefined, etag: '"t1"', sha256: same }), entry("b-viewer", { last_modified: undefined, sha256: same })].map((e) => JSON.parse(JSON.stringify(e))));
  const heads: Record<string, Head> = {
    "https://dl.example/a-drive.dmg": { finalUrl: "https://dl.example/a-drive.dmg", size: 139128902, etag: '"t1"' },
    "https://dl.example/b-viewer.dmg": { finalUrl: "https://dl.example/b-viewer.dmg", size: 139128902 },
  };
  const headFn = async (url: string) => heads[url]!;
  const hashed: string[] = [];
  const hashOf = (body: string) => async (url: string, size: number | undefined) => {
    hashed.push(`${url} ${size}`);
    // The download comes with what the HEAD said: its bytes belong to that file.
    const { etag } = heads[url]!;
    return { sha256: createHash("sha256").update(body).digest("hex"), size: size ?? 4, ...(etag && { etag }) };
  };

  // The same ETag keeps a-drive without a download; b-viewer can only be shown the same by its bytes.
  assert.deepEqual(await plan(recipes, previous, headFn, undefined, undefined, hashOf("same")), { keep: previous.versions, todo: [] });
  assert.deepEqual(hashed, ["https://dl.example/b-viewer.dmg 139128902"]);
  hashed.length = 0;
  const { warnings, warn } = collect();
  assert.deepEqual(await plan(recipes, previous, headFn, warn, undefined, hashOf("other")), { keep: [previous.versions[0]], todo: ["b-viewer"] });
  assert.match(warnings[0]!, /other bytes/);

  // Another ETag: hashed, and kept with the new ETag when the bytes are the same.
  heads["https://dl.example/a-drive.dmg"] = { ...heads["https://dl.example/a-drive.dmg"]!, etag: '"t2"' };
  const kept = await plan(recipes, previous, headFn, undefined, undefined, hashOf("same"));
  assert.deepEqual(kept.keep[0], { ...previous.versions[0], etag: '"t2"' });
  // A download that does not come with the HEAD's ETag is not shown to be that file.
  const untagged = async (url: string, size: number | undefined) => ({ sha256: same, size: size ?? 4 });
  assert.deepEqual((await plan(recipes, previous, headFn, undefined, undefined, untagged)).todo, ["a-drive"]);

  // The budget is spent: an entry a HEAD could recognise goes to macOS as before; one it never could stays as it was,
  // with a notice, so the macOS step does not open dozens of files every run.
  let clock = 0;
  const spent = collect();
  const out = await plan(recipes, previous, headFn, spent.warn, undefined, hashOf("same"), 1000, () => (clock += 1000));
  assert.deepEqual(out, { keep: [previous.versions[1]], todo: ["a-drive"] });
  assert.ok(spent.warnings.some((w) => /stays until a later run confirms it/.test(w)));
});

test("where a size and a Last-Modified are given, they decide and an ETag is ignored", async () => {
  // A CDN whose nodes give different ETags for the same file (seen on several vendors): the entry stays as it always was.
  const previous = file([entry()]);
  let n = 0;
  const flipping = async (): Promise<Head> => ({ ...headOf(entry()), etag: `"node-${n++}"` });
  assert.deepEqual(await plan(recipes.slice(0, 1), previous, flipping), { keep: previous.versions, todo: [] });
  const e = entry();
  const ok = { failures: [], appVersion: e.version, sha256: e.sha256, size: e.size };
  assert.deepEqual(await extract(["a-drive"], recipes, flipping, async () => ok), [e], "no etag in the entry, and a flip is no change");
});

test("an entry describes the file only with what the HEAD gave", async () => {
  const e = entry();
  const ok = { failures: [], appVersion: e.version, sha256: e.sha256, size: e.size };
  const sizeOnly = async (): Promise<Head> => ({ finalUrl: e.download, size: e.size });
  assert.deepEqual(await extract(["a-drive"], recipes, sizeOnly, async () => ok), [{ id: "a-drive", version: e.version, download: e.download, size: e.size, sha256: e.sha256 }]);
  const tagged = async (): Promise<Head> => ({ finalUrl: e.download, etag: '"t1"' });
  assert.deepEqual(await extract(["a-drive"], recipes, tagged, async () => ({ ...ok, size: 5 })), [{ id: "a-drive", version: e.version, download: e.download, etag: '"t1"', sha256: e.sha256 }]);
  // An ETag that moved while the file was checked: no entry.
  let calls = 0;
  const { warnings, warn } = collect();
  assert.deepEqual(await extract(["a-drive"], recipes, async () => ({ finalUrl: e.download, etag: calls++ ? '"t2"' : '"t1"' }), async () => ok, warn), []);
  assert.match(warnings[0]!, /changed while it was checked/);
});

test("sha256Of hashes exactly the size it is given, over https only", async () => {
  const { createHash } = await import("node:crypto");
  const responses: Record<string, () => Response> = {
    "https://dl.example/x.dmg": () => new Response(null, { status: 302, headers: { location: "https://cdn.example/x.dmg" } }),
    "https://cdn.example/x.dmg": () => new Response("hello", { headers: { "last-modified": "Mon, 07 Dec 2026 08:00:00 GMT" } }),
    "https://dl.example/undated.dmg": () => new Response("hello"),
    "https://dl.example/plain.dmg": () => new Response(null, { status: 302, headers: { location: "http://cdn.example/x.dmg" } }),
  };
  const fetchFn = (async (url: string) => responses[url]?.() ?? new Response(null, { status: 404 })) as typeof fetch;
  const hello = createHash("sha256").update("hello").digest("hex");
  assert.deepEqual(await sha256Of("https://dl.example/x.dmg", 5, { fetch: fetchFn }), { sha256: hello, size: 5, lastModified: "2026-12-07T08:00:00Z" });
  // A server without Last-Modified, or a size nobody knows: hashed all the same, and it says what it got.
  assert.deepEqual(await sha256Of("https://dl.example/undated.dmg", 5, { fetch: fetchFn }), { sha256: hello, size: 5 });
  assert.deepEqual(await sha256Of("https://dl.example/undated.dmg", undefined, { fetch: fetchFn }), { sha256: hello, size: 5 });
  await assert.rejects(sha256Of("https://dl.example/x.dmg", 4, { fetch: fetchFn }), /larger/);
  await assert.rejects(sha256Of("https://dl.example/x.dmg", 6, { fetch: fetchFn }), /smaller/);
  await assert.rejects(sha256Of("https://dl.example/plain.dmg", 5, { fetch: fetchFn }), /non-https/);
  await assert.rejects(sha256Of("http://dl.example/x.dmg", 5, { fetch: fetchFn }), /not an https/);
  await assert.rejects(sha256Of("https://dl.example/gone.dmg", 5, { fetch: fetchFn }), /HTTP 404/);
});

test("the macOS step makes an entry only for a download that passes the check and did not change meanwhile", async () => {
  const e = entry();
  const ok = { failures: [], appVersion: e.version, sha256: e.sha256, size: e.size };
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
  await none(["a-drive"], steady, { sha256: null }, /no version or no SHA-256/);
  await none(["a-drive"], steady, { size: e.size - 1 }, /downloaded 139128901 bytes where HEAD says 139128902/);
  await none(["a-drive"], steady, { appVersion: "1.0 $(id)" }, /version is not a version number/);
  await none(["c-chrome"], steady, {}, /not a recipe with version_from extract/);
  await none(["nope"], steady, {}, /not a recipe with version_from extract/);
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
  assert.deepEqual(doc, file([entry("a-drive"), kept[0]]));
  assert.deepEqual(checkVersions(doc, recipes), doc);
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
  assert.deepEqual(doc, file([entry("b-viewer")]));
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
  assert.match(cli("extract", "--out", join(tmp, "extracted.json"), "google-chrome", "no-such-app"), /"google-chrome": not a recipe with version_from extract[\s\S]*0 of 2 extracted/);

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
    return new Response(null, { status: 404 });
  }) as typeof fetch;
  await assert.rejects(head("https://dl.x.example/X.dmg", { fetch: gone, sleep }), /HTTP 404/);
  await assert.rejects(page("https://www.x.example/download", { fetch: gone, sleep }), /HTTP 404/);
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
