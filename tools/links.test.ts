import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { parse } from "yaml";
import { buildLink, checkLinkRule, loadLinkRules } from "./links.ts";
import { fitsPattern, type Recipe } from "./recipe.ts";
import { currentLink } from "./versions.ts";

const ROOT = resolve(import.meta.dirname, "..");
const READER = "https://ardownload2.adobe.com/pub/adobe/reader/mac/AcrobatDC/{digits}/AcroRdrDC_{digits}_MUI.dmg";
const CC = "https://ccmdls.adobe.com/AdobeProducts/StandaloneBuilds/ACCC/ESD/{1}.{2}.{3}/{4}.{5}/macarm64/ACCCx{underscored}.dmg";
const ok = { id: "x-app", link: READER, reason: "Adobe publishes only the version." };

test("a link is built from the version the page gives", () => {
  // Adobe Acrobat Reader: current_version.txt says 26.003.22210, the installer's folder and name drop the dots.
  assert.equal(buildLink(READER, "26.003.22210"), "https://ardownload2.adobe.com/pub/adobe/reader/mac/AcrobatDC/2600322210/AcroRdrDC_2600322210_MUI.dmg");
  // Creative Cloud: ccdConfig.json says 6.11.1.1.9, the offline installer sits in 6.11.1/1.9/ as ACCCx6_11_1_1_9.dmg.
  assert.equal(buildLink(CC, "6.11.1.1.9"), "https://ccmdls.adobe.com/AdobeProducts/StandaloneBuilds/ACCC/ESD/6.11.1/1.9/macarm64/ACCCx6_11_1_1_9.dmg");
  assert.equal(buildLink("https://example.com/{version}/App.dmg", "1.2-3"), "https://example.com/1.2-3/App.dmg");
  // A version with fewer parts than the link asks for makes no link.
  assert.equal(buildLink(CC, "6.11.1"), null);
});

test("a rule that fits is read back, one that does not is refused", () => {
  assert.deepEqual(checkLinkRule("x-app.yaml", ok), ok);
  for (const [what, doc, why] of [
    ["not a mapping", [], /not a mapping/],
    ["an unknown field", { ...ok, extra: 1 }, /unknown field extra/],
    ["no reason", { id: ok.id, link: ok.link }, /reason is missing/],
    ["an id that is not the file name", { ...ok, id: "other" }, /file name/],
    ["no https", { ...ok, link: "http://example.com/{version}.dmg" }, /https/],
    ["a wildcard", { ...ok, link: "https://example.com/*/{version}.dmg" }, /without white space/],
    ["no placeholder", { ...ok, link: "https://example.com/App.dmg" }, /no placeholder/],
    ["an unknown placeholder", { ...ok, link: "https://example.com/{major}.dmg" }, /unknown placeholder \{major\}/],
    ["a placeholder in the host", { ...ok, link: "https://{1}.example.com/App.dmg" }, /host is fixed/],
    ["a stray brace", { ...ok, link: "https://example.com/{version}/App}.dmg" }, /braces/],
    ["a reason over two lines", { ...ok, reason: "One.\nTwo." }, /one line/],
  ] as const) {
    assert.throws(() => checkLinkRule("x-app.yaml", doc), why, what);
  }
});

test("a page recipe with a link rule takes the version from the vendor's file and the link from the rule", async () => {
  const recipe = {
    id: "x-app",
    install: {
      format: "dmg",
      download: "https://ardownload2.adobe.com/pub/adobe/reader/mac/AcrobatDC/*/AcroRdrDC_*_MUI.dmg",
      version_from: { type: "page", url: "https://armmf.adobe.com/arm-manifests/mac/AcrobatDC/reader/current_version.txt" },
    },
  } as unknown as Recipe;
  // The file is the version alone, without a line break; without a version mark it is read whole.
  const fetchFn = (async () => new Response("26.003.22210")) as typeof fetch;
  const rule = checkLinkRule("x-app.yaml", ok);
  assert.equal(await currentLink(recipe, { fetch: fetchFn, linkRule: () => rule }), "https://ardownload2.adobe.com/pub/adobe/reader/mac/AcrobatDC/2600322210/AcroRdrDC_2600322210_MUI.dmg");
  // Without the rule such a page names no link.
  await assert.rejects(currentLink(recipe, { fetch: fetchFn, linkRule: () => null }), /no link on .* fits/);
  // With the rule, a file that is more than a version is refused.
  await assert.rejects(currentLink(recipe, { fetch: (async () => new Response("<html>moved</html>")) as typeof fetch, linkRule: () => rule }), /not a version alone/);
  // A rule whose link leaves the recipe's pattern is refused: the pattern is what a Mac checks.
  const elsewhere = checkLinkRule("x-app.yaml", { ...ok, link: "https://evil.example/{digits}/AcroRdrDC_{digits}_MUI.dmg" });
  await assert.rejects(currentLink(recipe, { fetch: fetchFn, linkRule: () => elsewhere }), /does not make a link that fits/);
});

test("Creative Cloud's version comes out of ccdConfig.json with a version mark", async () => {
  // As Adobe serves it: each entry's data is a JSON string; the latest one has the highest version.
  const config = `{"features": {"feature-response": {"feature-entry": [{"data": "{ \\"version\\": \\"6.8.1.865\\", \\"rules\\": { \\"osx10\\": \\"[10.15.0-12.0)\\"}}", "id": "ccd.fw.update.greenline.6.8.1"}, {"data": "{ \\"version\\": \\"6.11.1.1.9\\", \\"rules\\": { \\"macarm64\\": \\"[12.0-)\\" }}", "id": "ccd.fw.update.greenline.latest"}, {"data": "{ \\"version\\": \\"5.5.0.617\\" }", "id": "ccd.fw.update.greenline.5.5"}]}}}`;
  const recipe = {
    id: "x-app",
    install: {
      format: "dmg",
      download: "https://ccmdls.adobe.com/AdobeProducts/StandaloneBuilds/ACCC/ESD/*/*/macarm64/ACCCx*.dmg",
      version_from: { type: "page", url: "https://ffc-static-cdn.oobesaas.adobe.com/init/v1/macarm64/ccdConfig.json", version: '\\"version\\": \\"*\\"' },
    },
  } as unknown as Recipe;
  const rule = checkLinkRule("x-app.yaml", { ...ok, link: CC });
  assert.equal(await currentLink(recipe, { fetch: (async () => new Response(config)) as typeof fetch, linkRule: () => rule }), "https://ccmdls.adobe.com/AdobeProducts/StandaloneBuilds/ACCC/ESD/6.11.1/1.9/macarm64/ACCCx6_11_1_1_9.dmg");
});

test("every file in links/ belongs to a page recipe, and its links fit that recipe", () => {
  const recipes = new Map(
    readdirSync(join(ROOT, "recipes"))
      .filter((f) => f.endsWith(".yaml"))
      .map((f) => parse(readFileSync(join(ROOT, "recipes", f), "utf8")) as Recipe)
      .map((r) => [r.id, r]),
  );
  for (const rule of loadLinkRules(ROOT).values()) {
    const r = recipes.get(rule.id);
    assert.ok(r, `links/${rule.id}.yaml: no recipe has this id`);
    const vf = r.install.version_from;
    assert.ok(typeof vf === "object" && vf.type === "page" && vf.folder === undefined, `links/${rule.id}.yaml: the recipe is no page recipe without a folder`);
    const sample = buildLink(rule.link, "1.2.3.4.5.6.7.8.9");
    assert.ok(sample && fitsPattern(r.install.download!, sample), `links/${rule.id}.yaml: its link does not fit ${r.install.download}`);
  }
});
