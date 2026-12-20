// The history of each app for the catalog site: which versions came when, and when what the app needs from an MDM
// changed. One file per app, history/<id>.json, kept on the branch "history" of this repository (never in main) and
// served at https://cdn.openapprepo.com/history/<id>.json. For people, to look up a version found on a Mac: not
// signed, and no reader acts on it.
//
//   node tools/history.ts --previous <dir> [--dist dist] [--now <ISO time>]
//   node tools/history.ts --first-run [--dist dist] [--now <ISO time>]
//
// --previous is the history/ folder of the branch as it is now. Writes dist/site/history/<id>.json for every recipe in
// dist/recipes.json, from its previous file and this run's dist/versions.json and dist/mdm.json. A line is only added
// when something happened:
//   version  the version in versions.json is not the one the file remembers: when the catalog first saw it
//            (first_seen), when the developer signed it (signed_at, from app_signed_at) and the date of the file on
//            the vendor's server (file_date, from last_modified). A version that was out before versions.json kept
//            first_seen gets first_seen_unknown, and its `at` is its release date (or this run, when that is unknown
//            too), only to put it in order. A date that comes later for the newest version line (the macOS check
//            read the signature after all) is filled in on that line.
//   mdm      the facts in mdm.json (analysed entries only) are not the ones the file remembers: what was added and
//            what was removed, with the version they were read from. The first line of an app has first: true and
//            lists every fact it had when tracking started.
// An app that has no entry in versions.json this time, or whose MDM analysis is pending or failed, is not a change.
// Lines are kept for KEEP_DAYS days, and the newest KEEP_LINES of an app are always kept, however old. The files hold
// no time of the run, so a file with nothing new is written byte for byte the same and the branch gets no commit.
// The previous folder must be readable: without --first-run a missing folder is an error, so a run that could not
// read the branch never writes fresh files over the history.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { MdmInfo, VersionInfo } from "./site.ts";

const ROOT = resolve(import.meta.dirname, "..");
export const HISTORY_SCHEMA = "oar.history.v1";
export const KEEP_DAYS = 365;
export const KEEP_LINES = 40;
const ID = /^[a-z0-9][a-z0-9-]{0,39}$/;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
const MAX_TEXT = 2000;

/** One thing an app may need from an MDM, as the history compares it. */
export interface Fact { type: FactType; value: string }
export type FactType = "team_id" | "requirement" | "helper" | "privacy" | "system_extension" | "kernel_extension" | "background" | "notifications";
const FACT_TYPES: readonly FactType[] = ["team_id", "requirement", "helper", "privacy", "system_extension", "kernel_extension", "background", "notifications"];

export type HistoryEntry =
  | { kind: "version"; at: string; version: string; previous?: string; signed_at?: string; file_date?: string; first_seen_unknown?: true }
  | { kind: "mdm"; at: string; version?: string; first?: true; added: Fact[]; removed: Fact[] };
export interface History {
  schema: string;
  id: string;
  name: string;
  /** What the newest lines say, to compare the next run with. */
  state: { version?: string; mdm?: Fact[] };
  /** Newest first. */
  entries: HistoryEntry[];
}

const text = (v: unknown): v is string => typeof v === "string" && v.length > 0 && v.length <= MAX_TEXT;
const time = (v: unknown): v is string => typeof v === "string" && ISO.test(v);
const key = (f: Fact) => `${f.type}\u0000${f.value}`;

/** The facts of an analysed mdm.json entry, sorted and without repeats; undefined when it says nothing (pending, failed). */
export function facts(m: MdmInfo | undefined): Fact[] | undefined {
  if (m?.status !== "analysed") return undefined;
  const out: Fact[] = [];
  const add = (type: FactType, value: unknown) => { if (text(value)) out.push({ type, value }); };
  add("team_id", m.code?.team_id);
  add("requirement", m.code?.designated_requirement);
  for (const h of m.helpers ?? []) add("helper", h.team_id && h.team_id !== m.code?.team_id ? `${h.identifier} (Team ID ${h.team_id})` : h.identifier);
  for (const p of m.declared_privacy ?? []) add("privacy", p);
  for (const x of m.system_extensions ?? []) add("system_extension", `${x.bundle_id} (${[...x.types].sort().join(", ")})`);
  for (const x of m.kernel_extensions ?? []) add("kernel_extension", x.bundle_id);
  for (const b of m.background_items ?? []) add("background", `${b.kind} ${b.label ?? b.bundle_id}`);
  if (m.notifications) add("notifications", "can post notifications");
  const seen = new Set<string>();
  return out.filter((f) => !seen.has(key(f)) && seen.add(key(f)))
    .sort((a, b) => FACT_TYPES.indexOf(a.type) - FACT_TYPES.indexOf(b.type) || a.value.localeCompare(b.value));
}

const checkFacts = (v: unknown): v is Fact[] => Array.isArray(v) && v.every((f) => FACT_TYPES.includes(f?.type) && text(f?.value));

/** A previous history/<id>.json, checked field by field; throws when it is not one this tool wrote. */
export function parseHistory(raw: unknown, id: string): History {
  const h = raw as Partial<History>;
  if (h?.schema !== HISTORY_SCHEMA) throw new Error(`${id}: not ${HISTORY_SCHEMA}`);
  if (h.id !== id || !text(h.name)) throw new Error(`${id}: bad id or name`);
  if (typeof h.state !== "object" || h.state === null) throw new Error(`${id}: bad state`);
  if (h.state.version !== undefined && !text(h.state.version)) throw new Error(`${id}: bad state version`);
  if (h.state.mdm !== undefined && !checkFacts(h.state.mdm)) throw new Error(`${id}: bad state facts`);
  if (!Array.isArray(h.entries)) throw new Error(`${id}: bad entries`);
  for (const e of h.entries) {
    const ok = time(e?.at) && (e.kind === "version"
      ? text(e.version) && (e.previous === undefined || text(e.previous)) && (e.signed_at === undefined || time(e.signed_at))
        && (e.file_date === undefined || time(e.file_date)) && (e.first_seen_unknown === undefined || e.first_seen_unknown === true)
      : e?.kind === "mdm" && checkFacts(e.added) && checkFacts(e.removed) && (e.version === undefined || text(e.version)) && (e.first === undefined || e.first === true));
    if (!ok) throw new Error(`${id}: bad entry ${JSON.stringify(e).slice(0, 200)}`);
  }
  return h as History;
}

/** Lines younger than KEEP_DAYS, and always the newest KEEP_LINES. `entries` is newest first. */
export function keep(entries: HistoryEntry[], now: string): HistoryEntry[] {
  const cutoff = new Date(new Date(now).getTime() - KEEP_DAYS * 86400_000).toISOString().replace(/\.\d{3}Z$/, "Z");
  return entries.filter((e, i) => i < KEEP_LINES || e.at >= cutoff);
}

/** The next history of one app: `previous` (undefined for an app without a file yet) moved on to this run. */
export function nextHistory(previous: History | undefined, app: { id: string; name: string }, v: VersionInfo | undefined, m: MdmInfo | undefined, now: string): History {
  const state = { ...(previous?.state ?? {}) };
  const fresh: HistoryEntry[] = [];
  const version = text(v?.version) ? v.version : undefined;
  let earlier = previous?.entries ?? [];
  if (version !== undefined && version !== state.version) {
    const signed = time(v?.app_signed_at) ? v.app_signed_at : undefined;
    const fileDate = time(v?.last_modified) ? v.last_modified : undefined;
    const known = time(v?.first_seen);
    const line: HistoryEntry = { kind: "version", at: known ? v!.first_seen! : signed ?? fileDate ?? now, version };
    if (state.version !== undefined) line.previous = state.version;
    if (signed) line.signed_at = signed;
    if (fileDate) line.file_date = fileDate;
    if (!known) line.first_seen_unknown = true;
    fresh.push(line);
    state.version = version;
  } else if (version !== undefined) {
    // The same version: fill in a date the newest line of it does not have yet.
    const i = earlier.findIndex((e) => e.kind === "version");
    const e = earlier[i];
    if (e?.kind === "version" && e.version === version) {
      const add: Partial<Extract<HistoryEntry, { kind: "version" }>> = {};
      if (e.signed_at === undefined && time(v?.app_signed_at)) add.signed_at = v.app_signed_at;
      if (e.file_date === undefined && time(v?.last_modified)) add.file_date = v.last_modified;
      if (Object.keys(add).length) earlier = earlier.map((x, j) => (j === i ? { ...x, ...add } as HistoryEntry : x));
    }
  }
  const now_facts = facts(m);
  if (now_facts) {
    const before = state.mdm;
    const had = new Set((before ?? []).map(key));
    const has = new Set(now_facts.map(key));
    const added = now_facts.filter((f) => !had.has(key(f)));
    const removed = (before ?? []).filter((f) => !has.has(key(f)));
    if (before === undefined || added.length || removed.length) {
      const at = time(m?.analysed?.at) ? m.analysed.at : now;
      const line: HistoryEntry = { kind: "mdm", at, added, removed };
      if (text(m?.analysed?.version)) line.version = m.analysed.version;
      if (before === undefined) line.first = true;
      fresh.push(line);
      state.mdm = now_facts;
    }
  }
  const entries = [...fresh, ...earlier].sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));
  const out: History = { schema: HISTORY_SCHEMA, id: app.id, name: app.name, state: {}, entries: keep(entries, now) };
  if (state.version !== undefined) out.state.version = state.version;
  if (state.mdm !== undefined) out.state.mdm = state.mdm;
  return out;
}

const readJson = (file: string): any => JSON.parse(readFileSync(file, "utf8"));
function byId<T>(list: unknown): Map<string, T> {
  const out = new Map<string, T>();
  if (Array.isArray(list)) for (const e of list as { id?: unknown }[]) if (typeof e?.id === "string" && ID.test(e.id)) out.set(e.id, e as T);
  return out;
}

/** Writes dist/site/history/<id>.json for every recipe; returns how many apps got a new line. */
export function writeHistory(dist: string, previousDir: string | undefined, now: string): { apps: number; changed: number } {
  const recipes = readJson(join(dist, "recipes.json")).recipes as { id: string; name: string }[];
  const mdm = byId<MdmInfo>(readJson(join(dist, "mdm.json")).apps);
  let versions = new Map<string, VersionInfo>();
  try { versions = byId<VersionInfo>(readJson(join(dist, "versions.json")).versions); } catch { /* none this time: no version is a change */ }
  if (previousDir !== undefined && !existsSync(previousDir)) throw new Error(`${previousDir} does not exist; use --first-run only when the branch has no history at all`);
  const out = join(dist, "site", "history");
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
  let changed = 0;
  for (const r of recipes) {
    if (!ID.test(r.id)) throw new Error(`recipes.json has a bad id ${JSON.stringify(r.id)}`);
    const file = previousDir === undefined ? undefined : join(previousDir, `${r.id}.json`);
    const previous = file && existsSync(file) ? parseHistory(readJson(file), r.id) : undefined;
    const next = nextHistory(previous, r, versions.get(r.id), mdm.get(r.id), now);
    if (next.entries.length !== (previous?.entries.length ?? 0) || next.entries[0] !== previous?.entries[0]) changed++;
    writeFileSync(join(out, `${r.id}.json`), JSON.stringify(next) + "\n");
  }
  return { apps: recipes.length, changed };
}

function main(): void {
  const a = process.argv.slice(2);
  const opt = (name: string) => { const i = a.indexOf(name); return i >= 0 ? a[i + 1] : undefined; };
  const dist = resolve(opt("--dist") ?? join(ROOT, "dist"));
  const now = (opt("--now") ? new Date(opt("--now")!) : new Date()).toISOString().replace(/\.\d{3}Z$/, "Z");
  const firstRun = a.includes("--first-run");
  const prev = opt("--previous");
  if (!firstRun && !prev) throw new Error("give --previous <history dir> or --first-run");
  const { apps, changed } = writeHistory(dist, firstRun ? undefined : resolve(prev!), now);
  console.log(`dist/site/history: ${apps} apps, ${changed} with something new${firstRun ? " (first run)" : ""}`);
}

if (import.meta.main) main();
