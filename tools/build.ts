// Builds dist/: catalog.json (oar.catalog.v1), recipes.json (oar.recipes.v1), mdm.json (oar.mdm.v1) and the icons.
// Unsigned; tools/sign.ts signs all three. mdm.json has one entry per recipe, from mdm/<id>.json (tools/mdm.ts).
// Every recipe is checked against the full recipe format first (tools/recipe.ts). For now catalog.json only carries
// the display data (name, vendor, IDs, category, icon) and the Installomator label when there is one; the install data follows. App
// versions never go in these two files: a reader finds them through the source the recipe names.
// Only for apps whose vendor publishes the version nowhere, tools/versions.ts adds a
// third file after this build, versions.json, with the same sequence.
// Usage: node tools/build.ts [--catalog oar] [--valid-days 14]
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parse } from "yaml";
import { checkIcon, type IconSize } from "./icon-check.ts";
import { assemble as assembleMdm, MAX_MDM_BYTES, MDM_FILE, readEntry } from "./mdm.ts";
import { checkRecipe, type Recipe } from "./recipe.ts";
import { SCHEMAS_DIR, schemaNames } from "./schema.ts";

const ROOT = resolve(import.meta.dirname, "..");
export { CATEGORIES, checkRecipe, type Recipe } from "./recipe.ts";
const sha256 = (b: Buffer) => createHash("sha256").update(b).digest("hex");
const iso = (d: Date) => d.toISOString().replace(/\.\d{3}Z$/, "Z");

export interface BuildOptions {
  /** Where to write; replaced completely. */
  dist?: string;
  catalog?: string;
  /** How long the catalog is valid. */
  days?: number;
  now?: Date;
  /** Where the MDM facts are read from (mdm/<id>.json). */
  mdm?: string;
  /** Told about an mdm/<id>.json that is listed as failed; it never stops the build. */
  warn?: (message: string) => void;
}

/** Every app has an AVIF icon in both sizes (tools/icon-check.ts). */
export const ICON_SIZES: readonly IconSize[] = [512, 128];

/** Readers may refuse a recipes.json larger than this, so none is built. */
export const MAX_RECIPES_BYTES = 10 * 1024 * 1024;

/**
 * A recipe as recipes.json publishes it: without min_update_frequency. That field is only for the checks of this
 * repository, which read it from recipes/<id>.yaml, and a reader that does not know it leaves the whole recipe out: the
 * app would be gone from every such Mac.
 */
export function published({ min_update_frequency: _, ...r }: Recipe): Recipe {
  return r;
}

/** Checks every recipe and icon and writes catalog.json, recipes.json and icons/ into `dist`. */
export function build({ dist = join(ROOT, "dist"), catalog = "oar", days = 14, now = new Date(), mdm = join(ROOT, "mdm"), warn = (m) => console.log(`mdm: ${m}; listed as failed`) }: BuildOptions = {}): { apps: number; sequence: number; expires_at: string } {
  if (!Number.isFinite(days) || days <= 0) throw new Error("--valid-days must be a positive number");
  rmSync(dist, { recursive: true, force: true });
  mkdirSync(join(dist, "icons"), { recursive: true });

  const bundleIds = new Set<string>();
  const recipes: Recipe[] = [];
  const apps = readdirSync(join(ROOT, "recipes"))
    .filter((f) => f.endsWith(".yaml"))
    .sort()
    .map((f) => {
      const r = checkRecipe(f, parse(readFileSync(join(ROOT, "recipes", f), "utf8")));
      if (bundleIds.has(r.bundle_id) && !r.shares_bundle_id_with?.length) throw new Error(`${f}: bundle_id ${r.bundle_id} is already used by another recipe`);
      bundleIds.add(r.bundle_id);
      recipes.push(r);
      const icon: Record<string, string | number> = {};
      for (const size of ICON_SIZES) {
        const name = `${r.id}-${size}.avif`;
        const data = readFileSync(join(ROOT, "icons", name));
        checkIcon(data, size, `icons/${name}`);
        copyFileSync(join(ROOT, "icons", name), join(dist, "icons", name));
        icon[`avif_${size}`] = `icons/${name}`;
        icon[`sha256_${size}`] = sha256(data);
        icon[`bytes_${size}`] = data.length;
      }
      return { id: r.id, name: r.name, vendor: r.vendor, bundle_id: r.bundle_id, team_id: r.team_id, category: r.category, labels: r.sources.installomator ? { installomator: r.sources.installomator } : {}, icon };
    });

  // Every file in icons/ belongs to a recipe: no leftovers, nothing that rides along unchecked.
  const expected = new Set(apps.flatMap((a) => ICON_SIZES.map((size) => `${a.id}-${size}.avif`)));
  const stray = readdirSync(join(ROOT, "icons")).filter((f) => !expected.has(f));
  if (stray.length) throw new Error(`icons/ holds files no recipe uses: ${stray.join(", ")}`);

  const head = {
    catalog,
    sequence: Math.floor(now.getTime() / 1000),
    generated_at: iso(now),
    expires_at: iso(new Date(now.getTime() + days * 86400_000)),
  };
  const out = { schema: "oar.catalog.v1", ...head, apps };
  writeFileSync(join(dist, "catalog.json"), JSON.stringify(out, null, 2) + "\n");
  // The full recipes, for a tool on a Mac that installs and updates from them. A separate file, signed on its own,
  // because a reader of catalog.v1 refuses unknown fields.
  const recipesJson = JSON.stringify({ schema: "oar.recipes.v1", ...head, recipes: recipes.map(published) }, null, 2) + "\n";
  // Every Mac fetches the whole file again after each change, and readers may refuse a larger one.
  if (Buffer.byteLength(recipesJson) > MAX_RECIPES_BYTES) throw new Error(`recipes.json would be ${Buffer.byteLength(recipesJson)} bytes; the app reads at most ${MAX_RECIPES_BYTES}`);
  writeFileSync(join(dist, "recipes.json"), recipesJson);
  // What an administrator needs to allow each app through MDM: one entry per recipe, also when it needs nothing or
  // was not looked at yet. Signed on its own, next to recipes.json and with the same head (tools/mdm.ts).
  const mdmJson = JSON.stringify(assembleMdm(head, recipes, (id) => readEntry(mdm, id), warn), null, 2) + "\n";
  if (Buffer.byteLength(mdmJson) > MAX_MDM_BYTES) throw new Error(`${MDM_FILE} would be ${Buffer.byteLength(mdmJson)} bytes; readers may refuse more than ${MAX_MDM_BYTES}`);
  writeFileSync(join(dist, MDM_FILE), mdmJson);
  // The schemas that describe these files, for the page on cdn.openapprepo.com (publish.yml). Documentation for other
  // tools: not signed, and no reader fetches one to decide what to accept.
  mkdirSync(join(dist, "schemas"));
  for (const name of schemaNames()) copyFileSync(join(SCHEMAS_DIR, name), join(dist, "schemas", name));
  return { apps: apps.length, sequence: head.sequence, expires_at: head.expires_at };
}

function main(): void {
  const argv = process.argv.slice(2);
  const opt = (name: string, dflt: string) => {
    const i = argv.indexOf(name);
    return i >= 0 ? argv[i + 1]! : dflt;
  };
  const out = build({ catalog: opt("--catalog", "oar"), days: Number(opt("--valid-days", "14")) });
  console.log(`dist/catalog.json, dist/recipes.json and dist/mdm.json: ${out.apps} apps, sequence ${out.sequence}, valid until ${out.expires_at}`);
}

if (import.meta.main) main();
