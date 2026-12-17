// version_from electron: an app's electron-builder update file names the version, the file next to it and its SHA-512.
// fixtures/EnreachContact-arm64-mac.yml is Enreach's real file (8 December 2026) with the release notes cut short; the
// reader on the Mac must apply the same rules and pass the same cases.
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
  assert.ok(checkRecipe("enreach-contact.yaml", recipe({ type: "electron", feed: FEED, asset: "App-*-arm64-mac.zip" })));
  // An asset is a file name with at most one "*" for the version, of the recipe's format.
  for (const bad of ["App-*-*.zip", "../App-*.zip", "a/App-*.zip", "App-*.dmg", "App ?.zip", "", 5]) {
    assert.throws(() => checkRecipe("enreach-contact.yaml", recipe({ type: "electron", feed: FEED, asset: bad })), /install\.version_from\.asset/, String(bad));
  }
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
  assert.ok(parseElectron(file().replaceAll("\n", "\r"), feed, "zip"), "old Mac line ends");
  assert.ok(parseElectron("\uFEFF" + file(), feed, "zip"), "a byte order mark");
  // Only "\r\n", "\r" and "\n" end a line, as on the Mac: another line separator keeps the line whole.
  assert.throws(() => parseElectron(file().replace("\npath:", "\u2028path:"), feed, "zip"), /update file/);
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

// As Beekeeper Studio's latest-mac.yml (8 December 2026), shortened: `path` names the Intel zip.
const MULTI = [
  "version: 6.3.5",
  "files:",
  "  - url: Beekeeper-Studio-6.3.5-mac.zip",
  `    sha512: ${"A".repeat(86)}==`,
  "    size: 1",
  "  - url: Beekeeper-Studio-6.3.5.dmg",
  `    sha512: ${"B".repeat(86)}==`,
  "  - url: Beekeeper-Studio-6.3.5-arm64-mac.zip",
  `    sha512: ${"C".repeat(86)}==`,
  "    size: 2",
  "path: Beekeeper-Studio-6.3.5-mac.zip",
  `sha512: ${"A".repeat(86)}==`,
  "releaseDate: '2026-12-01T00:00:00.000Z'",
].join("\n");

test("an asset picks the entry of the right architecture", () => {
  const feed = "https://github.com/beekeeper-studio/beekeeper-studio/releases/download/v6.3.5/latest-mac.yml";
  const arm = parseElectron(MULTI, feed, "zip", "Beekeeper-Studio-*-arm64-mac.zip");
  assert.equal(arm.url.split("/").pop(), "Beekeeper-Studio-6.3.5-arm64-mac.zip");
  assert.equal(arm.sha512, "C".repeat(86) + "==", "that entry's hash, not the top-level one");
  assert.equal(parseElectron(MULTI, feed, "zip").url.split("/").pop(), "Beekeeper-Studio-6.3.5-mac.zip", "without asset: path, the Intel zip");
  assert.equal(parseElectron(MULTI, feed, "dmg", "Beekeeper-Studio-*.dmg").sha512, "B".repeat(86) + "==");
  // No entry, an entry twice, an entry without or with two hashes: refused.
  assert.throws(() => parseElectron(MULTI, feed, "zip", "Beekeeper-Studio-*-universal-mac.zip"), /no single entry/);
  const twice = MULTI.replace("  - url: Beekeeper-Studio-6.3.5.dmg", "  - url: Beekeeper-Studio-6.3.5-arm64-mac.zip");
  assert.throws(() => parseElectron(twice, feed, "zip", "Beekeeper-Studio-*-arm64-mac.zip"), /no single entry/, "the same name with another hash");
  // The same name with the same hash, as electron-builder sometimes writes it: one entry.
  const copy = MULTI.replace("  - url: Beekeeper-Studio-6.3.5.dmg", "  - url: Beekeeper-Studio-6.3.5-arm64-mac.zip").replace(`    sha512: ${"B".repeat(86)}==`, `    sha512: ${"C".repeat(86)}==`);
  assert.equal(parseElectron(copy, feed, "zip", "Beekeeper-Studio-*-arm64-mac.zip").sha512, "C".repeat(86) + "==");
  const bare = MULTI.replace(`    sha512: ${"C".repeat(86)}==\n`, "");
  assert.throws(() => parseElectron(bare, feed, "zip", "Beekeeper-Studio-*-arm64-mac.zip"), /sha512/);
  const double = MULTI.replace("    size: 2", `    sha512: ${"D".repeat(86)}==`);
  assert.throws(() => parseElectron(double, feed, "zip", "Beekeeper-Studio-*-arm64-mac.zip"), /twice/);
  // An entry's name is checked like path: never another folder.
  const escape = MULTI.replaceAll("Beekeeper-Studio-6.3.5-arm64-mac.zip", "../x/Beekeeper-Studio-6.3.5-arm64-mac.zip");
  assert.throws(() => parseElectron(escape, feed, "zip", "Beekeeper-Studio-*-arm64-mac.zip"), /update file/);
  // A files list only counts at the top level, and only once.
  assert.throws(() => parseElectron(MULTI + "\nfiles:\n  - url: x.zip\n", feed, "zip", "Beekeeper-Studio-*-arm64-mac.zip"), /files twice/);
});
