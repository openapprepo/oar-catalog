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
  assert.equal(readOnMac(recipe("d", { type: "extract" })), false);
  assert.equal(readOnMac(recipe("e", { type: "page", url: "https://x.example/" })), false);
});

test("a download exists after https redirects, and a HEAD that is refused is asked again with GET", async () => {
  const ok = fake({ "HEAD https://a.example/f": () => answer(302, "https://cdn.example/f.dmg"), "HEAD https://cdn.example/f.dmg": () => answer(200) });
  await exists("https://a.example/f", { fetch: ok.fn });
  assert.deepEqual(ok.asked, ["HEAD https://a.example/f", "HEAD https://cdn.example/f.dmg"]);
  const noHead = fake({ "HEAD https://a.example/f": () => answer(405), "GET https://a.example/f": () => answer(200) });
  await exists("https://a.example/f", { fetch: noHead.fn });
  // Ubiquiti: the redirector answers HEAD with 404 and GET with a redirect to the file.
  const notFoundForHead = fake({ "HEAD https://a.example/f": () => answer(404), "GET https://a.example/f": () => answer(302, "https://cdn.example/f.pkg"), "GET https://cdn.example/f.pkg": () => answer(200) });
  await exists("https://a.example/f", { fetch: notFoundForHead.fn });
  assert.deepEqual(notFoundForHead.asked, ["HEAD https://a.example/f", "GET https://a.example/f", "GET https://cdn.example/f.pkg"]);
});

test("a missing file, an http hop or endless redirects is a problem", async () => {
  await assert.rejects(exists("https://a.example/f", { fetch: fake({ "HEAD https://a.example/f": () => answer(404), "GET https://a.example/f": () => answer(404) }).fn }), /HTTP 404/);
  await assert.rejects(exists("https://a.example/f", { fetch: fake({ "HEAD https://a.example/f": () => answer(302, "http://mirror.example/f") }).fn }), /non-https/);
  await assert.rejects(exists("http://a.example/f", { fetch: fake({}).fn }), /not an https URL/);
  await assert.rejects(exists("https://a.example/f", { fetch: fake({ "HEAD https://a.example/f": () => answer(302, "https://a.example/f") }).fn }), /more than 10 redirects/);
});

test("every problem is one warning that starts with the recipe id, and nothing else stops the check", async () => {
  const recipes = [recipe("etcher", { type: "github", repo: "o/r", asset: "E-*.dmg" }), recipe("fine", { type: "redirect" }), recipe("feed", { type: "json", url: "https://x.example/j", version: "v" }), recipe("cat", { type: "extract" })];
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

test("a source that gives no version is a problem", async () => {
  const warnings: string[] = [];
  await checkSources([recipe("nover", { type: "redirect" })], async () => ({ url: "https://dl.example/x.dmg", version: null }), async () => {}, (m) => warnings.push(m));
  assert.deepEqual(warnings, ["nover: the source gives no version; a Mac cannot update it"]);
});

test("a source whose version a Mac cannot compare is a problem", async () => {
  const warnings: string[] = [];
  await checkSources([recipe("beta", { type: "redirect" })], async () => ({ url: "https://dl.example/x.dmg", version: "0.1.936-beta" }), async () => {}, (m) => warnings.push(m));
  assert.equal(warnings.length, 1);
  assert.match(warnings[0]!, /^beta: the source's version "0\.1\.936-beta" is not a version a reader can compare/);
});

test("with version_number: leading only the number at the start of the source's version counts", async () => {
  const warnings: string[] = [];
  const leading = (id: string) => ({ ...recipe(id, { type: "redirect" }), version_number: "leading" as const });
  const said: Record<string, string> = { zen: "1.27.1b", tag: "v2.1.7-beta", word: "Build 2136" };
  await checkSources([leading("zen"), leading("tag"), leading("word")], async (r) => ({ url: "https://dl.example/x.dmg", version: said[r.id]! }), async () => {}, (m) => warnings.push(m));
  assert.equal(warnings.length, 1);
  assert.match(warnings[0]!, /^word: the source's version "Build 2136" is not a version a reader can compare/);
});

/** What fetch throws when the connection drops: a TypeError "fetch failed" with the system error as its cause. */
const dropped = (code: string) => new TypeError("fetch failed", { cause: Object.assign(new Error(code), { code }) });

test("a failure below HTTP is tried again, and a source that answers the second time is no problem", async () => {
  const warnings: string[] = [];
  const waits: number[] = [];
  let tries = 0;
  const result = await checkSources(
    [recipe("telegram", { type: "sparkle", feed: "https://feed.example/appcast.xml" })],
    async () => {
      if (tries++ === 0) throw dropped("ECONNRESET");
      return { url: "https://dl.example/t.zip", version: "13.4.0" };
    },
    async () => {},
    (m) => warnings.push(m),
    { sleep: async (ms) => void waits.push(ms) },
  );
  assert.deepEqual(result, { checked: 1, failed: 0 });
  assert.deepEqual(warnings, []);
  assert.deepEqual(waits, [3_000]);
});

test("a failure below HTTP that stays is one warning naming the cause, the step and the tries", async () => {
  const warnings: string[] = [];
  let tries = 0;
  const result = await checkSources(
    [recipe("feed", { type: "sparkle", feed: "https://feed.example/appcast.xml" }), recipe("dl", { type: "redirect" })],
    async (r) => {
      if (r.id === "feed") {
        tries++;
        throw dropped("ETIMEDOUT");
      }
      return { url: "https://dl.example/dl.dmg", version: "1.0" };
    },
    async () => {
      throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
    },
    (m) => warnings.push(m),
    { sleep: async () => {} },
  );
  assert.equal(tries, 3);
  assert.deepEqual(result, { checked: 2, failed: 2 });
  assert.deepEqual(warnings.sort(), [
    "dl: no answer in time asking for the download, 3 times; a Mac cannot update it",
    "feed: fetch failed (ETIMEDOUT) reading the source, 3 times; a Mac cannot update it",
  ]);
});

test("an HTTP status or a feed without a version is asked once", async () => {
  const warnings: string[] = [];
  let tries = 0;
  await checkSources(
    [recipe("gone", { type: "redirect" })],
    async () => {
      tries++;
      return { url: "https://dl.example/gone.dmg", version: "1.0" };
    },
    async () => {
      throw new Error("download: HTTP 404");
    },
    (m) => warnings.push(m),
    { sleep: async () => assert.fail("no wait for an HTTP status") },
  );
  assert.equal(tries, 1);
  assert.deepEqual(warnings, ["gone: download: HTTP 404; a Mac cannot update it"]);
});
