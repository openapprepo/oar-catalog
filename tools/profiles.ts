// The published configuration profiles: for every app with MDM facts, its profile (tools/profile.ts) as a new version
// whenever what it grants changed, through the app's facts or through Apple's schemas, and the last KEEP versions of
// each app with what changed and why. Kept on the branch "profiles" of this repository (never in main), like the
// history, and served at:
//
//   https://cdn.openapprepo.com/profiles/index.json                every app with a profile: id, name, current version
//   https://cdn.openapprepo.com/profiles/<id>/index.json           its last KEEP versions, newest first
//   https://cdn.openapprepo.com/profiles/<id>/<App>_Permissions_v<n>.mobileconfig   the parts of one version: Permissions,
//        Privacy-REVIEW and Notifications .mobileconfigs, and the Privacy-REVIEW .app-settings.json (tools/profile.ts)
//
// A version, once published, never changes: a new one gets the next number. Not signed; an MDM signs a profile when
// it sends it, and an administrator reviews it before uploading.
//
//   node tools/profiles.ts --previous <profiles dir of the branch> [--dist dist] [--now <ISO time>]
//   node tools/profiles.ts --first-run [--dist dist] [--now <ISO time>]
//
// Writes dist/site/profiles/. --previous is the profiles/ folder of the branch as it is now; without --first-run a
// missing folder is an error, so a run that could not read the branch never starts the versions again from 1.
import { createHash } from "node:crypto";
import { cpSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { Capabilities } from "./mdm-capabilities.ts";
import type { MdmEntry } from "./mdm.ts";
import { buildProfile, type Grant } from "./profile.ts";
import type { Recipe } from "./recipe.ts";

const ROOT = resolve(import.meta.dirname, "..");
export const PROFILES_SCHEMA = "oar.profiles.v1";
export const INDEX_SCHEMA = "oar.profiles-index.v1";
/** Versions kept per app, newest first. Only the newest macOS is supported, so older versions are only for looking back. */
export const KEEP = 10;
const ID = /^[a-z0-9][a-z0-9-]{0,39}$/;
/** A file of a version: versions made before the parts were split have one Permissions file that holds everything. */
const FILE = /^[A-Za-z0-9-]{1,120}_(Permissions|Privacy-REVIEW|Notifications)_v\d{1,6}\.(mobileconfig|app-settings\.json)$/;

export type Cause = "app" | "schema" | "generator";

export interface ProfileVersion {
  version: number;
  /** YYYY-MM-DD. */
  date: string;
  /** The Permissions .mobileconfig. */
  file: string | null;
  /** The opt-in parts; absent in versions made before the parts were split. */
  privacy_file?: string | null;
  notifications_file?: string | null;
  declaration: string | null;
  hash: string;
  /** The release of Apple's schemas it was made for, and the app version its facts were read from. */
  schema: string;
  app_version: string | null;
  /** Why this version came: the app's facts changed, Apple's schemas changed (or both), or only how profiles are made. */
  causes: Cause[];
  added: string[];
  removed: string[];
  /** To tell the cause next time: a hash of the facts and the commit of Apple's schemas. */
  facts_sha256: string;
  schema_commit: string;
  grants: string[];
}

export interface AppProfiles {
  schema: typeof PROFILES_SCHEMA;
  id: string;
  name: string;
  current: number | null;
  versions: ProfileVersion[];
}

const readJson = (f: string): any => JSON.parse(readFileSync(f, "utf8"));
const grantText = (g: Grant) => `${g.capability} ${g.value}`;
const sha = (v: unknown) => createHash("sha256").update(JSON.stringify(v)).digest("hex");
/**
 * The facts as a profile reads them: not when or from which file they were read. Advice a person confirmed can put a
 * privacy service in, so it counts, but only when there is any: facts without advice keep the hash they had.
 */
const factsHash = (e: MdmEntry) => sha({ ...e, analysed: undefined, advice: e.advice?.length ? e.advice : undefined });

/** A previous <id>/index.json, checked field by field; throws when it is not one this tool wrote. */
export function parseApp(raw: unknown, id: string): AppProfiles {
  const a = raw as Partial<AppProfiles>;
  if (a?.schema !== PROFILES_SCHEMA || a.id !== id || typeof a.name !== "string" || !Array.isArray(a.versions)) throw new Error(`profiles/${id}: not ${PROFILES_SCHEMA}`);
  for (const v of a.versions) {
    const ok = Number.isInteger(v?.version) && v.version > 0 && typeof v.hash === "string" && /^[0-9a-f]{64}$/.test(v.hash) && (v.file === null || FILE.test(v.file)) && (v.declaration === null || FILE.test(v.declaration)) && [v.privacy_file, v.notifications_file].every((f) => f === undefined || f === null || FILE.test(f)) && Array.isArray(v.grants);
    if (!ok) throw new Error(`profiles/${id}: a version that does not check out`);
  }
  return a as AppProfiles;
}

/** The next state of one app: the previous versions, and a new one when what the profile grants changed. */
export function nextApp(previous: AppProfiles | undefined, r: Recipe, e: MdmEntry, caps: Capabilities, date: string): { app: AppProfiles; made?: { version: number; mobileconfig: string | null; privacy: string | null; notifications: string | null; declaration: Record<string, unknown> | null } } {
  const versions = previous?.versions ?? [];
  const last = versions[0];
  const number = (last?.version ?? 0) + 1;
  const p = buildProfile(r, e, caps, { version: number, date });
  const base: AppProfiles = { schema: PROFILES_SCHEMA, id: r.id, name: r.name, current: last?.version ?? null, versions };
  if (last && last.hash === p.hash) return { app: base };
  // Nothing to grant and nothing granted before: no profile at all.
  if (!last && !p.mobileconfig && !p.privacy && !p.notifications && !p.declaration) return { app: base };
  const grants = p.grants.map(grantText).sort();
  const before = new Set(last?.grants ?? []);
  const fh = factsHash(e);
  const causes: Cause[] = [];
  if (!last || last.facts_sha256 !== fh) causes.push("app");
  if (!last || last.schema_commit !== caps.apple.commit) causes.push("schema");
  if (!causes.length) causes.push("generator");
  const v: ProfileVersion = {
    version: number,
    date,
    file: p.mobileconfig ? p.file : null,
    privacy_file: p.privacy?.file ?? null,
    notifications_file: p.notifications?.file ?? null,
    declaration: p.declaration ? p.declaration_file : null,
    hash: p.hash,
    schema: caps.apple.version,
    app_version: e.analysed?.version ?? null,
    causes,
    added: grants.filter((g) => !before.has(g)),
    removed: [...before].filter((g) => !grants.includes(g)).sort(),
    facts_sha256: fh,
    schema_commit: caps.apple.commit,
    grants,
  };
  return { app: { ...base, current: number, versions: [v, ...versions].slice(0, KEEP) }, made: { version: number, mobileconfig: p.mobileconfig, privacy: p.privacy?.mobileconfig ?? null, notifications: p.notifications?.mobileconfig ?? null, declaration: p.declaration } };
}

/** Writes dist/site/profiles/ from dist/recipes.json, dist/mdm.json and the capabilities; returns how many apps got a new version. */
export function writeProfiles(dist: string, previousDir: string | undefined, caps: Capabilities, now: string): { apps: number; changed: number } {
  const recipes = readJson(join(dist, "recipes.json")).recipes as Recipe[];
  const mdm = new Map<string, MdmEntry>((readJson(join(dist, "mdm.json")).apps as MdmEntry[]).map((e) => [e.id, e]));
  if (previousDir !== undefined && !existsSync(previousDir)) throw new Error(`${previousDir} does not exist; use --first-run only when the branch has no profiles at all`);
  const out = join(dist, "site", "profiles");
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
  const date = now.slice(0, 10);
  const list: { id: string; name: string; current: number; date: string; file: string | null }[] = [];
  let changed = 0;
  for (const r of recipes) {
    if (!ID.test(r.id)) throw new Error(`recipes.json has a bad id ${JSON.stringify(r.id)}`);
    const prevFile = previousDir === undefined ? undefined : join(previousDir, r.id, "index.json");
    const previous = prevFile && existsSync(prevFile) ? parseApp(readJson(prevFile), r.id) : undefined;
    const e = mdm.get(r.id);
    // Facts that are pending or failed say nothing: the app keeps the versions it has.
    const { app, made } = e?.status === "analysed" ? nextApp(previous, r, e, caps, date) : { app: previous, made: undefined };
    if (!app || app.current === null) continue;
    const dir = join(out, r.id);
    mkdirSync(dir, { recursive: true });
    for (const v of app.versions) {
      for (const f of [v.file, v.privacy_file, v.notifications_file, v.declaration]) {
        if (!f) continue;
        if (made && v.version === made.version) continue;
        const from = join(previousDir ?? "", r.id, f);
        if (previousDir !== undefined && existsSync(from)) copyFileSync(from, join(dir, f));
      }
    }
    if (made) {
      changed++;
      const v = app.versions[0]!;
      if (made.mobileconfig && v.file) writeFileSync(join(dir, v.file), made.mobileconfig);
      if (made.privacy && v.privacy_file) writeFileSync(join(dir, v.privacy_file), made.privacy);
      if (made.notifications && v.notifications_file) writeFileSync(join(dir, v.notifications_file), made.notifications);
      if (made.declaration && v.declaration) writeFileSync(join(dir, v.declaration), JSON.stringify(made.declaration, null, 2) + "\n");
    }
    writeFileSync(join(dir, "index.json"), JSON.stringify(app, null, 2) + "\n");
    list.push({ id: r.id, name: r.name, current: app.current, date: app.versions[0]!.date, file: app.versions[0]!.file });
  }
  // An app that left the catalog keeps the versions it has, as they are.
  if (previousDir !== undefined) {
    const seen = new Set(recipes.map((r) => r.id));
    for (const id of readdirSync(previousDir).sort()) {
      if (seen.has(id) || !ID.test(id) || !existsSync(join(previousDir, id, "index.json"))) continue;
      const app = parseApp(readJson(join(previousDir, id, "index.json")), id);
      if (app.current === null || !app.versions.length) continue;
      cpSync(join(previousDir, id), join(out, id), { recursive: true });
      list.push({ id, name: app.name, current: app.current, date: app.versions[0]!.date, file: app.versions[0]!.file });
    }
  }
  writeFileSync(join(out, "index.json"), JSON.stringify({ schema: INDEX_SCHEMA, schema_version: caps.apple.version, apps: list }, null, 2) + "\n");
  return { apps: list.length, changed };
}

function main(): void {
  const a = process.argv.slice(2);
  const opt = (name: string) => {
    const i = a.indexOf(name);
    return i >= 0 ? a[i + 1] : undefined;
  };
  const dist = resolve(opt("--dist") ?? join(ROOT, "dist"));
  const now = (opt("--now") ? new Date(opt("--now")!) : new Date()).toISOString().replace(/\.\d{3}Z$/, "Z");
  const firstRun = a.includes("--first-run");
  const prev = opt("--previous");
  if (!firstRun && !prev) throw new Error("give --previous <profiles dir> or --first-run");
  const caps = readJson(join(ROOT, "mdm-capabilities/capabilities.json")) as Capabilities;
  const { apps, changed } = writeProfiles(dist, firstRun ? undefined : resolve(prev!), caps, now);
  console.log(`dist/site/profiles: ${apps} apps with a profile, ${changed} with a new version${firstRun ? " (first run)" : ""}`);
}

if (import.meta.main) main();
