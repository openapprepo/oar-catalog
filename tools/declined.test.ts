import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { checkDeclined, declinedNote, loadDeclined } from "./declined.ts";
import { precheck, type Context } from "./precheck.ts";

const ROOT = resolve(import.meta.dirname, "..");
const ok = { id: "some-app", name: "Some App", homepage: "https://example.com/some-app/", reason: "Intel only; an Apple silicon build would change this.", declined_by: "someone", declined_on: "2027-01-31" };

test("a decision not to add an app is read back as it is", () => {
  assert.deepEqual(checkDeclined("some-app.yaml", ok), ok);
  const full = { ...ok, issue: 12, pull_request: 13, upstream: "https://github.com/example/some-app/issues/1" };
  assert.deepEqual(checkDeclined("some-app.yaml", full), full);
});

test("a decision that does not fit is refused", () => {
  for (const [what, doc, why] of [
    ["not a mapping", [], /not a mapping/],
    ["an unknown field", { ...ok, extra: 1 }, /unknown field extra/],
    ["no name", { ...ok, name: undefined }, /name/],
    ["no reason", { ...ok, reason: undefined }, /reason/],
    ["an id that is not the file name", { ...ok, id: "other" }, /file name/],
    ["a homepage over http", { ...ok, homepage: "http://example.com/" }, /homepage/],
    ["a reason over two lines", { ...ok, reason: "One.\nTwo." }, /one line/],
    ["a reason that is too long", { ...ok, reason: "x".repeat(301) }, /at most 300/],
    ["no login", { ...ok, declined_by: "-x" }, /GitHub login/],
    ["no real date", { ...ok, declined_on: "2027-02-30" }, /date/],
    ["an issue that is no number", { ...ok, issue: "12" }, /issue/],
    ["an upstream that is no link", { ...ok, upstream: "their tracker" }, /upstream/],
  ] as const) {
    assert.throws(() => checkDeclined("some-app.yaml", doc), why, what);
  }
});

test("the decisions in this repository fit, and none is an app in the catalog", async () => {
  const { readdirSync } = await import("node:fs");
  const ids = readdirSync(join(ROOT, "recipes")).filter((f) => f.endsWith(".yaml")).map((f) => f.slice(0, -5));
  for (const d of loadDeclined(ROOT, ids)) assert.ok(d.reason.length > 0, d.id);
  const dir = mkdtempSync(join(tmpdir(), "declined-"));
  mkdirSync(join(dir, "declined"));
  writeFileSync(join(dir, "declined", "some-app.yaml"), "id: some-app\nname: Some App\nhomepage: https://example.com/\nreason: No.\ndeclined_by: someone\ndeclined_on: \"2027-01-31\"\n");
  assert.equal(loadDeclined(dir, []).length, 1);
  assert.throws(() => loadDeclined(dir, ["some-app"]), /take the file away/);
  assert.deepEqual(loadDeclined(join(dir, "nothing"), []), []);
});

test("a request for an app that was declined before waits for a maintainer and says why", async () => {
  const form = (name: string, homepage: string) =>
    `### App name\n\n${name}\n\n### Homepage\n\n${homepage}\n\n### Download URL\n\nhttps://example.com/some-app/SomeApp.dmg\n\n### Team ID (optional)\n\n_No response_\n`;
  const ctx: Context = {
    labels: new Map(),
    casks: [],
    recipes: [],
    declined: [{ ...ok, issue: 12, upstream: "https://github.com/example/some-app/issues/1" }],
    recentByAuthor: 0,
    recentAuto: 0,
    probe: async () => ({ ok: true, status: 200, finalUrl: "https://example.com/some-app/SomeApp.dmg", contentType: "application/x-apple-diskimage", size: 50_000_000, format: "dmg" }),
  };
  const note = declinedNote(ctx.declined![0]!);
  assert.match(note, /declined before on 2027-01-31/);
  assert.match(note, /#12/);
  assert.match(note, /github\.com\/example\/some-app\/issues\/1/);
  // By name, in another spelling of the case, and by homepage under another name.
  for (const [name, homepage] of [["some app", "https://other.example/"], ["Another Name", "https://www.example.com/some-app/"]]) {
    const d = await precheck(form(name, homepage), ctx);
    assert.equal(d.decision, "review", name);
    assert.ok(d.reasons.includes(note), name);
  }
  const d = await precheck(form("Unrelated", "https://unrelated.example/"), ctx);
  assert.ok(!d.reasons.some((r) => r.startsWith("declined before")));
});
