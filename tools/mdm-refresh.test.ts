// The weekly MDM re-analysis without the network: which apps are planned, and what of the macOS output is committed.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { parse } from "yaml";
import { collect, groups, planIds, planRefresh, prBody, type PlanOptions } from "./mdm-refresh.ts";
import type { MdmEntry } from "./mdm.ts";
import { checkRecipe, type Recipe } from "./recipe.ts";

const ROOT = resolve(import.meta.dirname, "..");
const recipe = (id: string): Recipe => checkRecipe(`${id}.yaml`, parse(readFileSync(join(ROOT, "recipes", `${id}.yaml`), "utf8")));
const entry = (id: string): MdmEntry => JSON.parse(readFileSync(join(ROOT, "mdm", `${id}.json`), "utf8"));
const SHA = (c: string) => c.repeat(64);

// coteditor: github, read at 7.2.0. a-better-finder-rename-11: extract. fork: a sparkle feed without a version.
const R = { cot: recipe("coteditor"), abfr: recipe("a-better-finder-rename-11"), fork: recipe("fork") };
const E = { cot: entry("coteditor"), abfr: entry("a-better-finder-rename-11"), fork: entry("fork") };
const files = (m: Record<string, unknown>) => (id: string) => m[id];
const opts = (o: Partial<PlanOptions> = {}): PlanOptions => ({
  resolve: async (r) => ({ url: `https://${r.id}.example/app.dmg`, version: r.id === "coteditor" ? "7.2.0" : null }),
  hash: async (url) => (url.includes("fork") ? E.fork.analysed!.source_sha256! : SHA("0")),
  versions: new Map([["a-better-finder-rename-11", E.abfr.analysed!.source_sha256!]]),
  ...o,
});
const all = [R.cot, R.abfr, R.fork];
const read = files({ coteditor: E.cot, "a-better-finder-rename-11": E.abfr, fork: E.fork });

test("an app whose source and file are unchanged is up to date", async () => {
  const p = await planRefresh(all, read, opts());
  assert.deepEqual(p, { todo: [], waiting: [], current: 3 });
});

test("a newer version from the source is planned; an older or equal one in another spelling is not", async () => {
  const at = async (v: string) => (await planRefresh([R.cot], read, opts({ resolve: async () => ({ url: "https://x.example/a.dmg", version: v }) }))).todo.map((t) => t.id);
  assert.deepEqual(await at("7.2.1"), ["coteditor"]);
  assert.deepEqual(await at("7.10"), ["coteditor"]);
  assert.deepEqual(await at("7.2"), []);
  assert.deepEqual(await at("7.1.9"), []);
  const p = await planRefresh([R.cot], read, opts({ resolve: async () => ({ url: "https://x.example/a.dmg", version: "7.2.1\n<script>" }) }));
  assert.deepEqual(p.todo, []);
  assert.match(p.waiting[0]!.why, /not valid/);
});

test("extract and page apps follow the SHA-256 in the signed versions.json", async () => {
  const p = await planRefresh([R.abfr], read, opts({ versions: new Map([["a-better-finder-rename-11", SHA("e")]]) }));
  assert.deepEqual(p.todo.map((t) => t.id), ["a-better-finder-rename-11"]);
  // No usable versions.json: they wait, they are not all opened.
  const none = await planRefresh([R.abfr], read, opts({ versions: null }));
  assert.deepEqual([none.todo, none.waiting.map((w) => w.id)], [[], ["a-better-finder-rename-11"]]);
  // Not listed: the download is hashed, here another file.
  const unlisted = await planRefresh([R.abfr], read, opts({ versions: new Map() }));
  assert.deepEqual(unlisted.todo.map((t) => t.id), ["a-better-finder-rename-11"]);
});

test("without a version the download is hashed, within the budget", async () => {
  const fork2 = { ...E.fork, analysed: { ...E.fork.analysed!, source_sha256: SHA("1") } };
  const r2 = files({ fork: fork2 });
  assert.deepEqual((await planRefresh([R.fork], r2, opts())).todo.map((t) => t.id), ["fork"]);
  let t = 0;
  const p = await planRefresh([R.fork], r2, opts({ hashBudget: 10, now: () => (t += 20) }));
  assert.deepEqual([p.todo, p.waiting.map((w) => w.id)], [[], ["fork"]]);
});

test("a source or hash that fails is a warning and the app waits a week", async () => {
  const warnings: string[] = [];
  const p = await planRefresh(all, read, opts({ resolve: async () => Promise.reject(new Error("fetch failed")), hash: async () => Promise.reject(new Error("hash: HTTP 500")), warn: (m) => warnings.push(m) }));
  assert.deepEqual(p.todo, []);
  assert.deepEqual(p.waiting.map((w) => w.id), ["coteditor", "fork"]);
  assert.equal(p.current, 1);
  assert.ok(warnings.every((w) => /next week$/.test(w)));
});

test("recipes without analysed facts only come along when asked, and come first", async () => {
  const r = files({ coteditor: { ...E.cot, analysed: { ...E.cot.analysed!, at: "2020-01-01T00:00:00Z" } }, fork: { id: "fork", status: "failed", reason: "download-failed" } });
  const newer = opts({ resolve: async () => ({ url: "https://x.example/a.dmg", version: "99" }) });
  assert.deepEqual((await planRefresh([R.cot, R.abfr, R.fork], r, newer)).todo.map((t) => t.id), ["coteditor"]);
  const p = await planRefresh([R.cot, R.abfr, R.fork], r, { ...newer, includePending: true });
  assert.deepEqual(p.todo.map((t) => t.id), ["a-better-finder-rename-11", "fork", "coteditor"]);
  assert.match(p.todo[0]!.why, /no MDM facts yet/);
  assert.match(p.todo[1]!.why, /failed \(download-failed\)/);
});

test("at most max apps, the facts read longest ago first; ids asked for by hand always", async () => {
  const old = (id: string, at: string) => ({ ...E.cot, id, analysed: { ...E.cot.analysed!, at } });
  const rs = ["a", "b", "c"].map((id) => ({ ...R.cot, id }));
  const r = files({ a: old("a", "2026-12-03T00:00:00Z"), b: old("b", "2026-12-01T00:00:00Z"), c: old("c", "2026-12-02T00:00:00Z") });
  const p = await planRefresh(rs, r, opts({ max: 2, resolve: async () => ({ url: "https://x.example/a.dmg", version: "8" }) }));
  assert.deepEqual(p.todo.map((t) => t.id), ["b", "c"]);
  assert.match(p.waiting[0]!.why, /more than 2 apps/);
  const warnings: string[] = [];
  const byHand = await planRefresh(all, read, opts({ ids: ["fork", "nope"], warn: (m) => warnings.push(m) }));
  assert.deepEqual(byHand.todo, [{ id: "fork", why: "asked for by hand" }]);
  assert.deepEqual(warnings, ["nope: no such recipe"]);
});

test("groups of 8, and a plan from another job only yields existing ids", () => {
  const todo = Array.from({ length: 17 }, (_, i) => ({ id: `app-${i}` }));
  assert.deepEqual(groups(todo).map((g) => [g.group, g.ids.split(" ").length]), [[1, 8], [2, 8], [3, 1]]);
  assert.deepEqual(groups([]), []);
  const recipes = new Map([["coteditor", R.cot], ["fork", R.fork]]);
  assert.deepEqual(planIds({ todo: [{ id: "fork" }, { id: "../x" }, { id: "nope" }, { id: "fork" }, "coteditor", { id: "coteditor" }] }, recipes), ["fork", "coteditor"]);
  assert.deepEqual(planIds("junk", recipes), []);
});

const recipes = new Map([["coteditor", R.cot], ["fork", R.fork], ["a-better-finder-rename-11", R.abfr]]);
const fresh = (e: MdmEntry, o: Partial<MdmEntry> = {}, a: Partial<NonNullable<MdmEntry["analysed"]>> = {}): MdmEntry => ({ ...structuredClone(e), ...o, analysed: { ...e.analysed!, version: "7.2.1", source_sha256: SHA("a"), at: "2026-12-14T05:30:00Z", ...a } });
const outDir = (m: Record<string, unknown>) => {
  const dir = mkdtempSync(join(tmpdir(), "mdm-refresh-"));
  for (const [name, v] of Object.entries(m)) writeFileSync(join(dir, name), typeof v === "string" ? v : JSON.stringify(v));
  return dir;
};

test("new facts are committed as the checked entry, with what changed", () => {
  const added = fresh(E.cot, { declared_privacy: [...E.cot.declared_privacy!, "Camera"].sort(), extra: "x" } as never);
  delete (added as Record<string, unknown>).extra;
  const dir = outDir({ "coteditor.json": { ...added, smuggled: true } });
  // An unknown field fails the check: kept.
  assert.deepEqual(collect(dir, ["coteditor"], recipes, read).kept, [{ id: "coteditor", why: "the facts from the macOS run do not pass the check" }]);
  const ok = collect(outDir({ "coteditor.json": added }), ["coteditor"], recipes, read);
  assert.deepEqual(ok.changes, [{ id: "coteditor", from: "7.2.0", to: "7.2.1", changed: ["declared_privacy"], first: false }]);
  assert.deepEqual(JSON.parse(ok.files.get("mdm/coteditor.json")!.toString()), added);
});

test("analysed facts are never replaced by worse ones", () => {
  const c = collect(
    outDir({
      "coteditor.json": fresh(E.cot, {}, { method: "static" }),
      "fork.json": { id: "fork", status: "failed", reason: "not-verified" },
      "a-better-finder-rename-11.json": fresh(E.abfr, {}, { source_sha256: E.abfr.analysed!.source_sha256 }),
      "other.json": fresh(E.cot),
    }),
    ["coteditor", "fork", "a-better-finder-rename-11"],
    recipes,
    read,
  );
  assert.equal(c.files.size, 0);
  assert.deepEqual(c.kept.map((k) => k.id), ["coteditor", "fork", "a-better-finder-rename-11"]);
  assert.match(c.kept[0]!.why, /install test did not finish/);
  assert.match(c.kept[1]!.why, /failed \(not-verified\)/);
  assert.match(c.kept[2]!.why, /same file says the same/);
  assert.deepEqual(c.unexpected, ["other.json"]);
});

test("the same file read again is committed only when its facts changed", () => {
  const same = { source_sha256: E.cot.analysed!.source_sha256, version: E.cot.analysed!.version };
  const moreItems = fresh(E.cot, { notifications: !E.cot.notifications }, same);
  const c = collect(outDir({ "coteditor.json": moreItems }), ["coteditor"], recipes, read);
  assert.deepEqual(c.changes, [{ id: "coteditor", from: "7.2.0", to: "7.2.0", changed: ["notifications"], first: false }]);
});

test("missing, linked or oversized files are kept as they were; advice from a person stays", () => {
  const dir = outDir({});
  mkdirSync(join(dir, "fork.json"));
  symlinkSync("/etc/hosts", join(dir, "coteditor.json"));
  const c = collect(dir, ["coteditor", "fork", "a-better-finder-rename-11"], recipes, read);
  assert.deepEqual(c.kept.map((k) => k.why), Array(3).fill("the macOS run wrote no facts for it"));
  const advice = [{ service: "Accessibility", target: "app", reason: "It moves windows of other apps." }];
  const withAdvice = files({ coteditor: { ...E.cot, advice } });
  const kept = collect(outDir({ "coteditor.json": fresh(E.cot) }), ["coteditor"], recipes, withAdvice);
  assert.deepEqual(JSON.parse(kept.files.get("mdm/coteditor.json")!.toString()).advice, advice);
  // A first analysis of a recipe that had none.
  const first = collect(outDir({ "coteditor.json": fresh(E.cot) }), ["coteditor"], recipes, files({}));
  assert.deepEqual(first.changes[0], { id: "coteditor", from: null, to: "7.2.1", changed: [], first: true });
});

test("the pull request names what changed and what was kept", () => {
  const body = prBody(
    { files: new Map(), unexpected: [], changes: [{ id: "coteditor", from: "7.2.0", to: "7.2.1", changed: ["declared_privacy", "code"], first: false }, { id: "fork", from: "2.72.0", to: "2.73.0", changed: [], first: false }], kept: [{ id: "zed", why: "the analysis failed (download-failed)" }] },
    "https://github.com/o/r/actions/runs/1",
  );
  assert.match(body, /\| `coteditor` \| `7\.2\.0` → `7\.2\.1` \| privacy permissions, designated requirement \|/);
  assert.match(body, /\| `fork` \| `2\.72\.0` → `2\.73\.0` \| none \|/);
  assert.match(body, /Look at the 1 app whose facts changed/);
  assert.match(body, /- `zed`: the analysis failed/);
  assert.match(body, /next weekly run plans nothing/);
});
