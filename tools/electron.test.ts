// version_from electron: an app's electron-builder update file names the version, the file next to it and its SHA-512.
// fixtures/EnreachContact-arm64-mac.yml is Enreach's real file (8 December 2026) with the release notes cut short; the
// Mac reads it with the same rules and the same cases (AppToDate tests/AppToDateCoreTests/ElectronFeedTests.swift).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { checkRecipe, type Recipe } from "./recipe.ts";
import { parseElectron, resolveDownload } from "./verify.ts";

const FIXTURES = resolve(import.meta.dirname, "fixtures");
const FEED = "https://download.contact.enreach.com/EnreachContact-arm64-mac.yml";
const SHA512 = "Siz4ARAqHGiQ/sdLByI6RPjecSuz7wjkIuZalZH4E3+Negq2MkY8h23nl3+8EV7jdYlRRioRX3Hi3KgLsHvltg==";
const enreach = () => readFileSync(join(FIXTURES, "EnreachContact-arm64-mac.yml"), "utf8");

const recipe = (version_from: unknown, extra: Record<string, unknown> = {}): Recipe =>
  ({
    id: "enreach-contact",
    name: "Enreach Contact",
    vendor: "Enreach Holding B.V.",
    bundle_id: "com.enreach.contact",
    team_id: "7LR8VY2Z97",
    homepage: "https://desktop.enreach.com/",
    description: "Desktop client for Enreach business telephony, for testing.",
    category: "communication",
    install: { format: "zip", app: "Enreach Contact.app", version_from, ...extra },
    sources: {},
  }) as unknown as Recipe;

test("the recipe names only the update file", () => {
  assert.ok(checkRecipe("enreach-contact.yaml", recipe({ type: "electron", feed: FEED })));
  // The update file names the download, so the recipe has none; no other field, and only an https .yml without a query.
  assert.throws(() => checkRecipe("enreach-contact.yaml", recipe({ type: "electron", feed: FEED }, { download: "https://download.contact.enreach.com/EnreachContact-arm64.pkg" })), /install\.download/);
  assert.throws(() => checkRecipe("enreach-contact.yaml", recipe({ type: "electron", feed: FEED, version: "x" })), /version_from/);
  for (const bad of ["http://download.contact.enreach.com/latest-mac.yml", "https://download.contact.enreach.com/latest-mac.json", "https://download.contact.enreach.com/latest-mac.yml?x=1", "https://download.contact.enreach.com/latest-mac.yml#x", "latest-mac.yml", undefined]) {
    assert.throws(() => checkRecipe("enreach-contact.yaml", recipe({ type: "electron", ...(bad === undefined ? {} : { feed: bad }) })), /install\.version_from\.feed/, String(bad));
  }
});

test("Enreach's update file", () => {
  assert.deepEqual(parseElectron(enreach(), FEED, "zip"), { url: "https://download.contact.enreach.com/EnreachContact-arm64-2.5.16.zip", version: "2.5.16", sha512: SHA512 });
  // The file must be of the recipe's format.
  assert.throws(() => parseElectron(enreach(), FEED, "dmg"), /not a dmg/);
  assert.throws(() => parseElectron(enreach(), FEED, "pkg"), /not a pkg/);
});

const file = (o: { version?: string; path?: string; sha512?: string; extra?: string } = {}) =>
  `version: ${o.version ?? "2.5.16"}\nfiles:\n  - url: nested.zip\n    sha512: ${o.sha512 ?? SHA512}\npath: ${o.path ?? "App-2.5.16.zip"}\nsha512: ${o.sha512 ?? SHA512}\n${o.extra ?? ""}releaseDate: '2026-11-24T19:36:38.039Z'\n`;

test("the download is a file next to the update file", () => {
  const feed = "https://updates.example.com/mac/arm64/latest-mac.yml";
  const url = (path: string) => parseElectron(file({ path }), feed, "zip").url;
  assert.equal(url("App-2.5.16.zip"), "https://updates.example.com/mac/arm64/App-2.5.16.zip");
  assert.equal(url("'My App-2.5.16-arm64-mac.zip'"), "https://updates.example.com/mac/arm64/My%20App-2.5.16-arm64-mac.zip", "electron-builder names files after the product");
  assert.equal(url('"App+1.zip"'), "https://updates.example.com/mac/arm64/App+1.zip");
  // Top-level lines only: the nested files[0].url is not the download.
  assert.equal(parseElectron(file(), feed, "zip").url.split("/").pop(), "App-2.5.16.zip");
  // Never another folder, another server, a scheme, a query or anything a shell or URL would read more into.
  for (const bad of ["../App.zip", "a/App.zip", "/App.zip", "https://evil.example/App.zip", "//evil.example/App.zip", ".App.zip", "App..zip", "App.zip?x=1", "App.zip#x", "App%2F.zip", "App\\.zip", "App$(x).zip", "App;rm.zip", "-App.zip", " ", "", "'App.zip", "'App'.zip'", "\"App.zip'", "a".repeat(197) + ".zip"]) {
    assert.throws(() => url(bad), /update file/, bad);
  }
});

test("every value is checked and needed exactly once", () => {
  const feed = FEED;
  assert.ok(parseElectron(file(), feed, "zip"));
  assert.ok(parseElectron(file().replaceAll("\n", "\r\n"), feed, "zip"), "Windows line ends");
  for (const bad of ["", "1.0; rm -rf /", "'1.0", "1".repeat(61)]) assert.throws(() => parseElectron(file({ version: bad }), feed, "zip"), /update file/, bad);
  const short = SHA512.slice(0, -4) + "==";
  for (const bad of ["", "not base64", short, SHA512 + "AA", "a".repeat(128), SHA512.replaceAll("/", "_")]) assert.throws(() => parseElectron(file({ sha512: bad }), feed, "zip"), /update file/, bad);
  // Missing or twice: refused, never the first or the last one taken.
  assert.throws(() => parseElectron(file().replace("\npath: App-2.5.16.zip", ""), feed, "zip"), /update file/);
  assert.throws(() => parseElectron(file().replace("version: 2.5.16\n", ""), feed, "zip"), /update file/);
  assert.throws(() => parseElectron(file({ extra: "path: Other-9.zip\n" }), feed, "zip"), /twice/);
  assert.throws(() => parseElectron(file({ extra: "version: 9.0\n" }), feed, "zip"), /twice/);
  assert.throws(() => parseElectron(file({ extra: `sha512: ${SHA512}\n` }), feed, "zip"), /twice/);
  assert.throws(() => parseElectron("<html>not found</html>", feed, "zip"), /update file/);
});

test("resolveDownload reads the update file the recipe names", async () => {
  const real = globalThis.fetch;
  const asked: string[] = [];
  globalThis.fetch = (async (url: string | URL) => {
    asked.push(String(url));
    return new Response(enreach());
  }) as typeof fetch;
  try {
    assert.deepEqual(await resolveDownload(recipe({ type: "electron", feed: FEED })), { url: "https://download.contact.enreach.com/EnreachContact-arm64-2.5.16.zip", version: "2.5.16", sha512: SHA512 });
    assert.deepEqual(asked, [FEED]);
  } finally {
    globalThis.fetch = real;
  }
});
