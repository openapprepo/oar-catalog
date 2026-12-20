import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { parse } from "yaml";
import { buildLink, checkOverride, loadOverrides } from "./ci-overrides.ts";
import { fitsPattern, type Recipe } from "./recipe.ts";
import { currentLink } from "./versions.ts";

const ROOT = resolve(import.meta.dirname, "..");
const READER = "https://ardownload2.adobe.com/pub/adobe/reader/mac/AcrobatDC/{digits}/AcroRdrDC_{digits}_MUI.dmg";
const CC = "https://ccmdls.adobe.com/AdobeProducts/StandaloneBuilds/ACCC/ESD/{1}.{2}.{3}/{4}.{5}/macarm64/ACCCx{underscored}.dmg";
const ok = { id: "x-app", reason: "Adobe publishes only the version.", download_template: READER, check: "daily" };

test("a link is built from the version the page gives", () => {
  // Adobe Acrobat Reader: current_version.txt says 26.003.22210, the installer's folder and name drop the dots.
  assert.equal(buildLink(READER, "26.003.22210"), "https://ardownload2.adobe.com/pub/adobe/reader/mac/AcrobatDC/2600322210/AcroRdrDC_2600322210_MUI.dmg");
  // Creative Cloud: ccdConfig.json says 6.11.1.1.9, the offline installer sits in 6.11.1/1.9/ as ACCCx6_11_1_1_9.dmg.
  assert.equal(buildLink(CC, "6.11.1.1.9"), "https://ccmdls.adobe.com/AdobeProducts/StandaloneBuilds/ACCC/ESD/6.11.1/1.9/macarm64/ACCCx6_11_1_1_9.dmg");
  assert.equal(buildLink("https://example.com/{version}/App.dmg", "1.2-3"), "https://example.com/1.2-3/App.dmg");
  // A version with fewer parts than the link asks for makes no link.
  assert.equal(buildLink(CC, "6.11.1"), null);
});

test("an override file that fits is read back, one that does not is refused", () => {
  assert.deepEqual(checkOverride("x-app.yaml", ok), ok);
  // One override is enough.
  assert.deepEqual(checkOverride("x-app.yaml", { id: "x-app", reason: "r", check: "daily" }), { id: "x-app", reason: "r", check: "daily" });
  for (const [what, doc, why] of [
    ["not a mapping", [], /not a mapping/],
    ["an unknown field", { ...ok, extra: 1 }, /unknown field extra/],
    ["no reason", { id: ok.id, check: "daily" }, /reason is missing/],
    ["no override", { id: ok.id, reason: ok.reason }, /overrides nothing/],
    ["an unknown check", { ...ok, check: "weekly" }, /check must be one of daily/],
    ["an id that is not the file name", { ...ok, id: "other" }, /file name/],
    ["no https", { ...ok, download_template: "http://example.com/{version}.dmg" }, /https/],
    ["a wildcard", { ...ok, download_template: "https://example.com/*/{version}.dmg" }, /without white space/],
    ["no placeholder", { ...ok, download_template: "https://example.com/App.dmg" }, /no placeholder/],
    ["an unknown placeholder", { ...ok, download_template: "https://example.com/{major}.dmg" }, /unknown placeholder \{major\}/],
    ["a placeholder in the host", { ...ok, download_template: "https://{1}.example.com/App.dmg" }, /host is fixed/],
    ["a stray brace", { ...ok, download_template: "https://example.com/{version}/App}.dmg" }, /braces/],
    ["a reason over two lines", { ...ok, reason: "One.\nTwo." }, /one line/],
  ] as const) {
    assert.throws(() => checkOverride("x-app.yaml", doc), why, what);
  }
});

test("a page recipe with a download_template takes the version from the vendor's file and the link from the template", async () => {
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
  const override = checkOverride("x-app.yaml", ok);
  assert.equal(await currentLink(recipe, { fetch: fetchFn, override: () => override }), "https://ardownload2.adobe.com/pub/adobe/reader/mac/AcrobatDC/2600322210/AcroRdrDC_2600322210_MUI.dmg");
  // Without the template such a page names no link.
  await assert.rejects(currentLink(recipe, { fetch: fetchFn, override: () => null }), /no link on .* fits/);
  // With the template, a file that is more than a version is refused.
  await assert.rejects(currentLink(recipe, { fetch: (async () => new Response("<html>moved</html>")) as typeof fetch, override: () => override }), /not a version alone/);
  // A template whose link leaves the recipe's pattern is refused: the pattern is what a Mac checks.
  const elsewhere = checkOverride("x-app.yaml", { ...ok, download_template: "https://evil.example/{digits}/AcroRdrDC_{digits}_MUI.dmg" });
  await assert.rejects(currentLink(recipe, { fetch: fetchFn, override: () => elsewhere }), /does not make a link that fits/);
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
  const override = checkOverride("x-app.yaml", { ...ok, download_template: CC });
  assert.equal(await currentLink(recipe, { fetch: (async () => new Response(config)) as typeof fetch, override: () => override }), "https://ccmdls.adobe.com/AdobeProducts/StandaloneBuilds/ACCC/ESD/6.11.1/1.9/macarm64/ACCCx6_11_1_1_9.dmg");
});

test("every file in ci-overrides/ belongs to a recipe, and a download_template only to a page recipe whose pattern its links fit", () => {
  const recipes = new Map(
    readdirSync(join(ROOT, "recipes"))
      .filter((f) => f.endsWith(".yaml"))
      .map((f) => parse(readFileSync(join(ROOT, "recipes", f), "utf8")) as Recipe)
      .map((r) => [r.id, r]),
  );
  for (const override of loadOverrides(ROOT).values()) {
    const r = recipes.get(override.id);
    assert.ok(r, `ci-overrides/${override.id}.yaml: no recipe has this id`);
    if (override.download_template === undefined) continue;
    const vf = r.install.version_from;
    assert.ok(typeof vf === "object" && vf.type === "page" && vf.folder === undefined, `ci-overrides/${override.id}.yaml: the recipe is no page recipe without a folder`);
    const sample = buildLink(override.download_template, "1.2.3.4.5.6.7.8.9");
    assert.ok(sample && fitsPattern(r.install.download!, sample), `ci-overrides/${override.id}.yaml: its link does not fit ${r.install.download}`);
  }
});
