// One-off measurement, not for merging: for every recipe with version_from sparkle, what the source gives with the
// appcast reading of main (verify-old.ts) and with the new one (verify.ts); and the three appcasts with relative links.
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parse } from "yaml";
import { resolveDownload as before } from "./verify-old.ts";
import { appcastItems, parseAppcast, resolveDownload as after } from "./verify.ts";

const ROOT = resolve(import.meta.dirname, "..");
const recipes = readdirSync(join(ROOT, "recipes")).filter((f) => f.endsWith(".yaml")).map((f) => parse(readFileSync(join(ROOT, "recipes", f), "utf8")));
const sparkle = recipes.filter((r) => r?.install?.version_from?.type === "sparkle");
const show = async (f: () => Promise<{ url: string; version: string | null }>) => {
  try {
    const { url, version } = await f();
    return `${version ?? "(none)"} ${url}`;
  } catch (e) {
    return `refused: ${(e as Error).message}`;
  }
};
const rows: string[] = [];
let same = 0;
for (let i = 0; i < sparkle.length; i += 20) {
  await Promise.all(
    sparkle.slice(i, i + 20).map(async (r) => {
      const a = await show(() => before(r));
      const b = await show(() => after(r));
      if (a === b) same++;
      else rows.push(`| \`${r.id}\` | ${a.replace(/\|/g, "\\|")} | ${b.replace(/\|/g, "\\|")} |`);
    }),
  );
}
rows.sort();
console.log(`## Sparkle: main against the new reading\n\n${sparkle.length} recipes: ${same} the same, ${rows.length} different.\n\n| Recipe | main | new |\n|---|---|---|\n${rows.join("\n")}\n`);
console.log("## Relative links\n\n| Feed | Redirected | Items | Links | First item | Highest build |\n|---|---|---|---|---|---|");
for (const feed of ["https://releases.sigmaos.com/appcast.xml", "https://neededapps.com/appcasts/photosrevive/changelog.xml", "https://neededapps.com/appcasts/snapmotion/changelog.xml"]) {
  try {
    const res = await fetch(feed, { signal: AbortSignal.timeout(30000) });
    const xml = await res.text();
    const base = res.redirected ? null : feed;
    const items = appcastItems(xml, base);
    const links = [...new Set(items.slice(0, 3).map((it) => it.enclosure?.get("url")))].join(", ");
    const pick = (p: "first" | "highest_build") => {
      try {
        const { url, version } = parseAppcast(xml, "shortVersionString", p, {}, base);
        return `${version} ${url}`;
      } catch (e) {
        return `refused: ${(e as Error).message}`;
      }
    };
    console.log(`| ${feed} | ${res.redirected ? `yes, to ${res.url}` : "no"} | ${items.length} | ${links} | ${pick("first")} | ${pick("highest_build")} |`);
  } catch (e) {
    console.log(`| ${feed} | ${(e as Error).message} | | | | |`);
  }
}
