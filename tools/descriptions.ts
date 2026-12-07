// Every recipe's description is in our own words: none is a copy of a Homebrew cask description.
//
// Facts such as URLs, bundle IDs, Team IDs and file paths may come from Homebrew Cask and Installomator (see NOTICE).
// A description is text someone wrote, so we never take it over. This check reads the public cask data from
// formulae.brew.sh (data only, no app is downloaded) and refuses a recipe whose description
//   - is the description of any cask, after ignoring case, punctuation and spacing, or
//   - contains the whole description of its own cask (sources.homebrew), when that one is six words or more
//     (shorter ones, such as "Web browser", are generic phrases rather than someone's text).
// It fails when the cask data cannot be read, so a pull request never passes unchecked.
//
// Usage: node tools/descriptions.ts [--casks cask.json]
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parse } from "yaml";

const ROOT = resolve(import.meta.dirname, "..");
const CASKS = "https://formulae.brew.sh/api/cask.json";

export interface Cask {
  token: string;
  desc?: string | null;
}

export interface Copied {
  recipe: string;
  cask: string;
  desc: string;
  how: "is" | "contains";
}

/** Lower case, letters and digits only, single spaces: "Web browser." and "web  browser" are the same text. */
export function normalise(s: string): string {
  return s
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

/** The recipes whose description is copied from a cask. */
export function copiedDescriptions(recipes: { id: string; description: string; homebrew?: string }[], casks: Cask[]): Copied[] {
  const byText = new Map<string, Cask>();
  const byToken = new Map<string, Cask>();
  for (const c of casks) {
    byToken.set(c.token, c);
    if (typeof c.desc === "string" && normalise(c.desc)) byText.set(normalise(c.desc), c);
  }
  const out: Copied[] = [];
  for (const r of recipes) {
    const text = normalise(r.description);
    const same = byText.get(text);
    if (same) {
      out.push({ recipe: r.id, cask: same.token, desc: same.desc!, how: "is" });
      continue;
    }
    const own = r.homebrew ? byToken.get(r.homebrew) : undefined;
    const ownText = typeof own?.desc === "string" ? normalise(own.desc) : "";
    if (own && ownText.split(" ").length >= 6 && ` ${text} `.includes(` ${ownText} `)) out.push({ recipe: r.id, cask: own.token, desc: own.desc!, how: "contains" });
  }
  return out;
}

function readRecipes(): { id: string; description: string; homebrew?: string }[] {
  return readdirSync(join(ROOT, "recipes"))
    .filter((n) => n.endsWith(".yaml"))
    .sort()
    .map((f) => {
      const r = parse(readFileSync(join(ROOT, "recipes", f), "utf8")) as { id: string; description: string; sources?: { homebrew?: string } };
      return { id: r.id, description: String(r.description ?? ""), homebrew: r.sources?.homebrew };
    });
}

async function readCasks(file: string | undefined): Promise<Cask[]> {
  if (file) return JSON.parse(readFileSync(file, "utf8")) as Cask[];
  for (let attempt = 1; attempt <= 3; attempt++) {
    const res = await fetch(CASKS, { signal: AbortSignal.timeout(60_000) }).catch(() => null);
    if (res?.ok) return (await res.json()) as Cask[];
    await new Promise((r) => setTimeout(r, attempt * 5_000));
  }
  throw new Error(`cannot read ${CASKS}; the description check cannot run`);
}

async function main(): Promise<void> {
  const i = process.argv.indexOf("--casks");
  const casks = await readCasks(i > 0 ? process.argv[i + 1] : undefined);
  if (casks.length < 1000) throw new Error(`only ${casks.length} casks read from ${CASKS}; expected thousands`);
  const recipes = readRecipes();
  const copied = copiedDescriptions(recipes, casks);
  for (const c of copied) console.log(`::error file=recipes/${c.recipe}.yaml::description ${c.how} the Homebrew description of ${c.cask} ("${c.desc}"); write it in our own words`);
  if (copied.length) process.exit(1);
  console.log(`${recipes.length} descriptions checked against ${casks.length} Homebrew casks: all in our own words`);
}

if (import.meta.main) await main();
