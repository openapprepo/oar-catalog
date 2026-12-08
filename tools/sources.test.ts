// The source check of the recipes a Mac reads itself: which recipes it asks, what counts as a download that exists, and
// that every problem is one warning naming the recipe. No network: fetch and the resolver are stand-ins.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Recipe } from "./recipe.ts";
import { checkSources, exists, readOnMac } from "./sources.ts";

const recipe = (id: string, version_from: Recipe["install"]["version_from"]) => ({ id, install: { format: "dmg", download: `https://dl.example/${id}.dmg`, version_from } }) as Recipe;
const answer = (status: number, location?: string) => new Response(null, { status, headers: location ? { location } : {} });
/** A fetch that answers from a table of "METHOD url" -> response, and records what was asked. */
const fake = (table: Record<string, () => Response>) => {
  const asked: string[] = [];
  const fn = (async (url: string, init?: RequestInit) => {
    const key = `${init?.method ?? "GET"} ${url}`;
    asked.push(key);
    const f = table[key];
    if (!f) throw new Error(`unexpected ${key}`);
    return f();
  }) as typeof fetch;
  return { asked, fn };
};

test("only the recipes a Mac reads itself are checked", () => {
  assert.equal(readOnMac(recipe("a", { type: "github", repo: "o/r", asset: "A-*.dmg" })), true);
  assert.equal(readOnMac(recipe("b", { type: "redirect" })), true);
  assert.equal(readOnMac(recipe("c", "download")), true);
  assert.equal(readOnMac(recipe("d", { type: "catalog" })), false);
  assert.equal(readOnMac(recipe("e", { type: "page", url: "https://x.example/" })), false);
});

test("a download exists after https redirects, and a HEAD that is refused is asked again with GET", async () => {
  const ok = fake({ "HEAD https://a.example/f": () => answer(302, "https://cdn.example/f.dmg"), "HEAD https://cdn.example/f.dmg": () => answer(200) });
  await exists("https://a.example/f", { fetch: ok.fn });
  assert.deepEqual(ok.asked, ["HEAD https://a.example/f", "HEAD https://cdn.example/f.dmg"]);
  const noHead = fake({ "HEAD https://a.example/f": () => answer(405), "GET https://a.example/f": () => answer(200) });
  await exists("https://a.example/f", { fetch: noHead.fn });
});

test("a missing file, an http hop or endless redirects is a problem", async () => {
  await assert.rejects(exists("https://a.example/f", { fetch: fake({ "HEAD https://a.example/f": () => answer(404) }).fn }), /HTTP 404/);
  await assert.rejects(exists("https://a.example/f", { fetch: fake({ "HEAD https://a.example/f": () => answer(302, "http://mirror.example/f") }).fn }), /non-https/);
  await assert.rejects(exists("http://a.example/f", { fetch: fake({}).fn }), /not an https URL/);
  await assert.rejects(exists("https://a.example/f", { fetch: fake({ "HEAD https://a.example/f": () => answer(302, "https://a.example/f") }).fn }), /more than 10 redirects/);
});

test("every problem is one warning that starts with the recipe id, and nothing else stops the check", async () => {
  const recipes = [recipe("etcher", { type: "github", repo: "o/r", asset: "E-*.dmg" }), recipe("fine", { type: "redirect" }), recipe("feed", { type: "json", url: "https://x.example/j", version: "v" }), recipe("cat", { type: "catalog" })];
  const warnings: string[] = [];
  const result = await checkSources(
    recipes,
    async (r) => {
      if (r.id === "feed") throw new Error("version feed: HTTP 500");
      return { url: `https://dl.example/${r.id}.dmg`, version: "1.0" };
    },
    async (url) => {
      if (url.includes("etcher")) throw new Error("download: HTTP 404");
    },
    (m) => warnings.push(m),
  );
  assert.deepEqual(result, { checked: 3, failed: 2 });
  assert.deepEqual(warnings.sort(), ["etcher: download: HTTP 404; a Mac cannot update it", "feed: version feed: HTTP 500; a Mac cannot update it"]);
});

test("a source that gives no version is a problem, except for version_from download", async () => {
  const warnings: string[] = [];
  await checkSources([recipe("nover", { type: "redirect" }), recipe("plain", "download")], async () => ({ url: "https://dl.example/x.dmg", version: null }), async () => {}, (m) => warnings.push(m));
  assert.deepEqual(warnings, ["nover: the source gives no version; a Mac cannot update it"]);
});
