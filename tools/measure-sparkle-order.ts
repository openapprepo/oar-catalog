// One-off measurement, not for merging: for every recipe with version_from sparkle, which version the first item of
// its appcast gives and which the item with the highest build (appcastItem "highest_build") gives.
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parse } from "yaml";
import { appcastItem, appcastVersion } from "./verify.ts";

const ROOT = resolve(import.meta.dirname, "..");
const rows: string[] = [];
const counts: Record<string, number> = {};
const recipes = readdirSync(join(ROOT, "recipes")).filter((f) => f.endsWith(".yaml")).map((f) => parse(readFileSync(join(ROOT, "recipes", f), "utf8")));
const sparkle = recipes.filter((r) => r?.install?.version_from?.type === "sparkle");
await Promise.all(
  sparkle.map(async (r) => {
    const vf = r.install.version_from;
    const read = vf.version ?? "shortVersionString";
    let first = "", high = "", outcome = "";
    try {
      const res = await fetch(vf.feed, { signal: AbortSignal.timeout(30000), headers: { "user-agent": "oar-catalog measurement" } });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const xml = await res.text();
      const items = (xml.match(/<item>/g) ?? []).length;
      first = appcastVersion(xml, read, "first") ?? "(none)";
      try {
        const same = appcastItem(xml, "highest_build") === appcastItem(xml, "first");
        high = appcastVersion(xml, read, "highest_build") ?? "(none)";
        outcome = items <= 1 ? "one item" : same ? "same item" : first === high ? "other item, same version" : "differs";
      } catch (e) {
        high = (e as Error).message.replace(/^appcast: /, "");
        outcome = items <= 1 ? "one item" : "highest_build refused";
      }
    } catch (e) {
      outcome = "feed unreadable";
      first = (e as Error).message;
    }
    counts[outcome] = (counts[outcome] ?? 0) + 1;
    rows.push(`| ${outcome} | \`${r.id}\` | ${first} | ${high} |`);
  }),
);
rows.sort();
console.log(`## Sparkle: first item and highest build\n\n${sparkle.length} recipes. ${Object.entries(counts).map(([k, v]) => `${k}: ${v}`).join(", ")}\n\n| Outcome | Recipe | First item | Highest build |\n|---|---|---|---|\n${rows.join("\n")}`);
