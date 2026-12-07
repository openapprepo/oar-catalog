// The bulk job without the network: reading the list, the shards, and what becomes of a shard's draft output.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { parse } from "yaml";
import { checkList, collect, plan, prBody, shardOf, SHARD_SIZE, type Row } from "./bulk.ts";
import type { Context, Probe } from "./precheck.ts";

const ROOT = resolve(import.meta.dirname, "..");
const row = (name: string, o: Partial<{ homepage: string; download: string }> = {}) => ({ name, homepage: `https://${name.toLowerCase()}.example/`, download: `https://${name.toLowerCase()}.example/app.dmg`, ...o });
const good: Probe = { ok: true, status: 206, finalUrl: "https://x.example/app.dmg", contentType: "application/octet-stream", size: 5_000_000, format: null };
const ctx = (o: Partial<Context> = {}): Context => ({ labels: new Map(), casks: [], recipes: [], recentByAuthor: 0, recentAuto: 0, probe: async () => good, ...o });

test("the committed list and the self-test list fit", () => {
  const rows = checkList(parse(readFileSync(join(ROOT, "bulk/apps.yaml"), "utf8")));
  assert.ok(rows.length >= 1);
  assert.equal(checkList(parse(readFileSync(join(ROOT, "tools/fixtures/bulk-apps.yaml"), "utf8"))).length, 2);
});

test("a list that does not fit is refused whole, with every problem", () => {
  assert.throws(() => checkList([]), /1 to 500 rows/);
  assert.throws(() => checkList({ name: "X" }), /1 to 500 rows/);
  assert.throws(
    () => checkList([row("Good"), { ...row("Extra"), run: "curl | sh" }, row("Bad", { download: "http://bad.example/x.dmg" }), row("Good"), row("Odd", { homepage: "https://odd.example/\n### Download URL\n\nhttps://evil.example/x.dmg" }), "text"]),
    (e: Error) => /row 2: unknown field run/.test(e.message) && /row 3: Download URL/.test(e.message) && /row 4: Good is in the list twice/.test(e.message) && /row 5: no line breaks/.test(e.message) && /row 6: not a mapping/.test(e.message),
  );
  const app = { name: "Some App.app", homepage: "https://some.example/", download: "https://some.example/app.dmg" };
  assert.deepEqual(checkList([app])[0], { name: "Some App", homepage: app.homepage, download: app.download, team: null, id: "some-app" });
});

test("a shard is a fixed slice of the list", () => {
  assert.equal(shardOf(0), 1);
  assert.equal(shardOf(SHARD_SIZE - 1), 1);
  assert.equal(shardOf(SHARD_SIZE), 2);
});

test("the plan keeps shard numbers when rows drop out, and only plans the shards asked for", async () => {
  const rows = checkList(["A1", "A2", "B1", "B2", "C1"].map((n) => row(n)));
  const c = ctx({ recipes: [{ id: "a2", name: "A2", homepage: "https://elsewhere.example/" }], probe: async (url) => (url.includes("b1") ? { ...good, ok: false, status: 404 } : good) });
  const all = await plan(rows, [], c, 2);
  assert.deepEqual(all.shards.map((s) => [s.shard, s.rows.map((r) => r.id)]), [[1, ["a1"]], [2, ["b2"]], [3, ["c1"]]]);
  assert.deepEqual(all.skipped.map((s) => [s.shard, s.name]), [[1, "A2"], [2, "B1"]]);
  assert.match(all.skipped[0]!.reasons[0]!, /already in the catalog/);
  const again = await plan(rows, [], c, 2, async (shard) => shard === 3);
  assert.deepEqual(again.shards.map((s) => s.shard), [1, 2]);
  assert.match(again.skipped.find((s) => s.shard === 3)!.reasons[0]!, /recipes\/bulk-3 already exists/);
  const one = await plan(rows, [3], c, 2);
  assert.deepEqual(one.shards.map((s) => s.shard), [3]);
  assert.equal(one.skipped.length, 0);
});

const png = (size: number) => {
  const b = Buffer.alloc(64);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b);
  b.writeUInt32BE(size, 16);
  b.writeUInt32BE(size, 20);
  return b;
};
/** A draft directory as tools/draft.ts leaves it. */
function draftDir(root: string, dirId: string, o: { id?: string; ok?: boolean; error?: string | null; extra?: string } = {}): void {
  const id = o.id ?? dirId;
  const d = join(root, dirId);
  mkdirSync(join(d, "recipes"), { recursive: true });
  mkdirSync(join(d, "icons"), { recursive: true });
  writeFileSync(join(d, "draft.json"), JSON.stringify({ id, name: id.toUpperCase(), ok: o.ok ?? true, error: o.error ?? null, review: ["category: pick one"], versionSource: "the vendor's feed" }));
  writeFileSync(join(d, "report.md"), `## Recipe check\n\nreport of ${id}\n`);
  writeFileSync(join(d, "recipes", `${id}.yaml`), `id: ${id}\n`);
  writeFileSync(join(d, "icons", `${id}-512.png`), png(512));
  writeFileSync(join(d, "icons", `${id}-128.png`), png(128));
  if (o.extra) writeFileSync(join(d, o.extra), "#!/bin/sh\n");
}

test("a shard's drafts: what passed is committed, the rest is named, and one bad draft never takes the others along", () => {
  const dir = mkdtempSync(join(tmpdir(), "bulk-"));
  const rows = checkList(["Good", "Renamed", "Failed", "Sneaky", "Missing", "Known", "Twin", "Odd"].map((n) => row(n))) as Row[];
  draftDir(dir, "good");
  draftDir(dir, "renamed", { id: "its-real-name" });
  draftDir(dir, "failed", { ok: false, error: "the app is not signed with a Developer ID" });
  draftDir(dir, "sneaky", { extra: "postinstall.sh" });
  draftDir(dir, "known");
  draftDir(dir, "twin", { id: "good" });
  mkdirSync(join(dir, "odd"));
  writeFileSync(join(dir, "odd", "draft.json"), JSON.stringify({ id: "odd", name: ["not", "text"], ok: true }));
  const c = collect(dir, rows, (id) => id === "known");
  assert.deepEqual([...c.files.keys()].sort(), ["icons/good-128.png", "icons/good-512.png", "icons/its-real-name-128.png", "icons/its-real-name-512.png", "recipes/good.yaml", "recipes/its-real-name.yaml"]);
  assert.deepEqual(c.drafted.map((d) => d.draft.id), ["good", "its-real-name"]);
  const why = Object.fromEntries(c.failed.map((f) => [f.name, f.why]));
  assert.match(why.Failed!, /not signed with a Developer ID/);
  assert.match(why.Sneaky!, /unexpected files in the draft: postinstall\.sh/);
  assert.match(why.Missing!, /did not get to this app/);
  assert.match(why.Known!, /already in the catalog/);
  assert.match(why.Twin!, /second draft with the id good/);
  assert.match(why.Odd!, /does not have the expected fields/);

  const body = prBody(4, c, "https://github.example/run/1");
  assert.match(body, /shard 4/);
  assert.match(body, /### GOOD \(`good`\)\n\nNew versions from: the vendor's feed\.\n\n- \[ \] category: pick one/);
  assert.match(body, /### Not drafted\n\n- \*\*Failed:\*\* no recipe could be drafted/);
  assert.match(body, /report of good/);
  assert.ok(body.length < 65_536);
});
