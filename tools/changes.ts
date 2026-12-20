// The list of recent changes on https://cdn.openapprepo.com/: the last 100 apps added, apps removed and new versions,
// newest first, shown by site/changes.html. For people who want to see what happens in the catalog; not signed, and no
// reader should act on it (the signed catalog.json and versions.json are what count).
//
//   node tools/changes.ts --previous <changes.json> [--first-run] [--dist dist] [--now <ISO time>]
//
// Writes dist/site/changes.json and copies the page in site/ (changes.html, changes.js, site.css) next to it. --previous is the changes.json that is on Pages
// now. With --first-run (Pages has none yet: a 404) the current catalog is only recorded, without events, so the first
// deploy does not list every app as added. Without --first-run a missing or unreadable --previous is an error: the
// workflow then keeps the published file instead of starting the history again.
//
// The file holds the events and the state they were computed from (every app's name and its last known version), in
// one file so that a copy the CDN serves a little late is still consistent with itself.
//
// What counts as a change:
//   added    an app id that is in catalog.json now and was not in the state
//   removed  an app id that was in the state and is not in catalog.json now
//   version  an app whose entry in versions.json has another version than the state remembers
// An app has a version here once it has an entry in versions.json, which lists every app the catalog's own check has
// read. An app that has no entry in versions.json this time (the version could not be read, or the check has not got to
// it yet) keeps its last known version and is not a change; neither is an app's first entry ever. That first version is
// written into the app's "added" line when that line is still listed and has none: the version it was added with.
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dirname, "..");
export const CHANGES_SCHEMA = "oar.changes.v1";
export const MAX_EVENTS = 100;
const ID = /^[a-z0-9][a-z0-9-]{0,39}$/;
const MAX_TEXT = 200;
/** The static page in site/ that shows changes.json. */
export const SITE_FILES = ["changes.html", "changes.js", "site.css"];
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;

export type Kind = "added" | "removed" | "version";
export interface ChangeEvent { at: string; kind: Kind; id: string; name: string; version?: string; previous?: string }
export interface AppState { name: string; version?: string }
export interface Changes {
  schema: string;
  generated_at: string;
  tracking_since: string;
  events: ChangeEvent[];
  state: Record<string, AppState>;
}

const text = (v: unknown): v is string => typeof v === "string" && v.length > 0 && v.length <= MAX_TEXT;

/** The current apps (id → name) of a catalog.json and versions (id → version) of a versions.json. */
export function current(catalog: unknown, versions: unknown): { apps: Map<string, string>; versions: Map<string, string> } {
  const apps = new Map<string, string>();
  const list = (catalog as { apps?: unknown })?.apps;
  if (!Array.isArray(list)) throw new Error("catalog.json has no apps list");
  for (const a of list as { id?: unknown; name?: unknown }[]) {
    if (typeof a?.id !== "string" || !ID.test(a.id) || !text(a.name)) throw new Error(`catalog.json has a bad app: ${JSON.stringify(a?.id)}`);
    apps.set(a.id, a.name);
  }
  const vs = new Map<string, string>();
  const vlist = (versions as { versions?: unknown })?.versions;
  if (Array.isArray(vlist)) {
    for (const v of vlist as { id?: unknown; version?: unknown }[]) {
      if (typeof v?.id === "string" && apps.has(v.id) && text(v.version)) vs.set(v.id, v.version);
    }
  }
  return { apps, versions: vs };
}

/** A previous changes.json, checked field by field; throws when it is not one this tool wrote. */
export function parseChanges(raw: unknown): Changes {
  const c = raw as Partial<Changes>;
  if (c?.schema !== CHANGES_SCHEMA) throw new Error(`not ${CHANGES_SCHEMA}`);
  if (typeof c.tracking_since !== "string" || !ISO.test(c.tracking_since)) throw new Error("bad tracking_since");
  if (!Array.isArray(c.events) || c.events.length > MAX_EVENTS) throw new Error("bad events");
  for (const e of c.events) {
    const ok = typeof e?.at === "string" && ISO.test(e.at) && ["added", "removed", "version"].includes(e.kind)
      && typeof e.id === "string" && ID.test(e.id) && text(e.name)
      && (e.version === undefined || text(e.version)) && (e.previous === undefined || text(e.previous));
    if (!ok) throw new Error(`bad event ${JSON.stringify(e)}`);
  }
  if (typeof c.state !== "object" || c.state === null || Array.isArray(c.state)) throw new Error("bad state");
  for (const [id, s] of Object.entries(c.state)) {
    if (!ID.test(id) || !text(s?.name) || (s.version !== undefined && !text(s.version))) throw new Error(`bad state for ${id}`);
  }
  return c as Changes;
}

/** The next changes.json: `previous` (undefined on the first run) moved on to the current catalog and versions. */
export function nextChanges(previous: Changes | undefined, now: { apps: Map<string, string>; versions: Map<string, string> }, at: string): Changes {
  const state: Record<string, AppState> = {};
  for (const [id, name] of [...now.apps].sort(([a], [b]) => a.localeCompare(b))) {
    const version = now.versions.get(id) ?? previous?.state[id]?.version;
    state[id] = version === undefined ? { name } : { name, version };
  }
  if (!previous) return { schema: CHANGES_SCHEMA, generated_at: at, tracking_since: at, events: [], state };

  const fresh: ChangeEvent[] = [];
  for (const [id, s] of Object.entries(state)) {
    const before = previous.state[id];
    if (!before) fresh.push(s.version === undefined ? { at, kind: "added", id, name: s.name } : { at, kind: "added", id, name: s.name, version: s.version });
    else if (before.version !== undefined && now.versions.has(id) && s.version !== before.version) {
      fresh.push({ at, kind: "version", id, name: s.name, version: s.version, previous: before.version });
    }
  }
  for (const [id, before] of Object.entries(previous.state)) {
    if (!(id in state)) fresh.push({ at, kind: "removed", id, name: before.name });
  }
  // An app is usually added a run or more before the check reads its version. Its "added" line then gets that first
  // version, once: it says which version the app was added with, which is what the line would have said had the check
  // been done in time. A line that has a version, or an app whose version was known before, is left as it is.
  const firstVersion = new Map<string, string>();
  for (const [id, s] of Object.entries(state)) {
    const before = previous.state[id];
    if (before && before.version === undefined && s.version !== undefined) firstVersion.set(id, s.version);
  }
  const earlier = previous.events.map((e) => {
    const version = e.kind === "added" && e.version === undefined ? firstVersion.get(e.id) : undefined;
    if (version === undefined) return e;
    firstVersion.delete(e.id); // only the newest "added" line of an app that was added, removed and added again
    return { ...e, version };
  });
  const order: Record<Kind, number> = { added: 0, version: 1, removed: 2 };
  fresh.sort((a, b) => order[a.kind] - order[b.kind] || a.name.localeCompare(b.name));
  return {
    schema: CHANGES_SCHEMA,
    generated_at: at,
    tracking_since: previous.tracking_since,
    events: [...fresh, ...earlier].slice(0, MAX_EVENTS),
    state,
  };
}

function main(): void {
  const a = process.argv.slice(2);
  const opt = (name: string) => { const i = a.indexOf(name); return i >= 0 ? a[i + 1] : undefined; };
  const dist = resolve(opt("--dist") ?? join(ROOT, "dist"));
  const at = (opt("--now") ? new Date(opt("--now")!) : new Date()).toISOString().replace(/\.\d{3}Z$/, "Z");
  const firstRun = a.includes("--first-run");
  const prevFile = opt("--previous");
  const previous = firstRun ? undefined : parseChanges(JSON.parse(readFileSync(prevFile ?? "", "utf8")));
  let versions: unknown;
  try { versions = JSON.parse(readFileSync(join(dist, "versions.json"), "utf8")); } catch { versions = undefined; }
  const now = current(JSON.parse(readFileSync(join(dist, "catalog.json"), "utf8")), versions);
  const next = nextChanges(previous, now, at);
  const site = join(dist, "site");
  mkdirSync(site, { recursive: true });
  writeFileSync(join(site, "changes.json"), JSON.stringify(next) + "\n");
  for (const f of SITE_FILES) copyFileSync(join(ROOT, "site", f), join(site, f));
  const fresh = previous ? next.events.filter((e) => e.at === at).length : 0;
  console.log(`dist/site/changes.json: ${fresh} new event(s), ${next.events.length} listed, ${Object.keys(next.state).length} apps${firstRun ? " (first run: recorded only)" : ""}`);
}

if (import.meta.main) main();
