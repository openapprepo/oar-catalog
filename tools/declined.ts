// A maintainer's decision not to add an app, written down: declined/<id>.yaml holds which app, why, who decided and
// when, and where it was discussed. tools/precheck.ts reads these files: a new app request for the same app (same id,
// name or homepage) is not drafted on its own but waits for a maintainer, with the earlier reason in its comment, so
// the app is judged the same way again or the decision is revisited on purpose.
//
// A decision is not forever: what stood in the way may change (the vendor adds a feed, ships an Apple silicon build).
// Taking the file away ends it.
//
// Rules: docs/app-policy.md ("Getting in").
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";

export const DECLINED_DIR = "declined";
const ID_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
const LOGIN_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const MAX_REASON = 300;
const MAX_NAME = 100;
const KEYS = ["id", "name", "homepage", "reason", "declined_by", "declined_on", "issue", "pull_request", "upstream"] as const;
const REQUIRED = ["id", "name", "homepage", "reason", "declined_by", "declined_on"] as const;

export interface Declined {
  /** The id a recipe for this app would have. */
  id: string;
  /** The app's name, as a request would write it. */
  name: string;
  /** The vendor's page about the app. */
  homepage: string;
  /** Why, in one or two sentences a person can be shown, and what would change it. */
  reason: string;
  /** The GitHub login of the maintainer who decided. */
  declined_by: string;
  /** YYYY-MM-DD. */
  declined_on: string;
  /** The app request in this repository. */
  issue?: number;
  /** The draft pull request in this repository, when there was one. */
  pull_request?: number;
  /** Where the vendor was asked to change what stood in the way, when it was. */
  upstream?: string;
}

const bad = (file: string, what: string): Error => new Error(`${DECLINED_DIR}/${file}: ${what}`);
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const realDate = (s: unknown): s is string => typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s) && new Date(`${s}T00:00:00Z`).toISOString().slice(0, 10) === s;
const number = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v > 0;
const httpsUrl = (v: unknown): v is string => {
  if (typeof v !== "string" || v.length > 500) return false;
  try {
    const u = new URL(v);
    return u.protocol === "https:" && !u.username && !u.password;
  } catch {
    return false;
  }
};
const oneLine = (v: unknown, max: number): v is string => typeof v === "string" && v.trim() === v && v.length > 0 && v.length <= max && !/[\n\r]/.test(v);

/** Checks one declined/<id>.yaml on its own; throws with the reason when it does not fit. */
export function checkDeclined(file: string, doc: unknown): Declined {
  if (!isObj(doc)) throw bad(file, "not a mapping");
  for (const k of Object.keys(doc)) if (!(KEYS as readonly string[]).includes(k)) throw bad(file, `unknown field ${k}`);
  for (const k of REQUIRED) if (!Object.hasOwn(doc, k)) throw bad(file, `${k} is missing`);
  if (typeof doc.id !== "string" || !ID_RE.test(doc.id) || `${doc.id}.yaml` !== file) throw bad(file, "id must be the file name without .yaml");
  if (!oneLine(doc.name, MAX_NAME)) throw bad(file, `name must be one line of at most ${MAX_NAME} characters`);
  if (!httpsUrl(doc.homepage)) throw bad(file, "homepage is not an https URL");
  if (!oneLine(doc.reason, MAX_REASON)) throw bad(file, `reason must be one line of at most ${MAX_REASON} characters, without leading or trailing space`);
  if (typeof doc.declined_by !== "string" || !LOGIN_RE.test(doc.declined_by)) throw bad(file, "declined_by is not a GitHub login");
  if (!realDate(doc.declined_on)) throw bad(file, "declined_on is not a date YYYY-MM-DD");
  for (const k of ["issue", "pull_request"] as const) if (Object.hasOwn(doc, k) && !number(doc[k])) throw bad(file, `${k} is not a number`);
  if (Object.hasOwn(doc, "upstream") && !httpsUrl(doc.upstream)) throw bad(file, "upstream is not an https URL");
  const out: Declined = { id: doc.id, name: doc.name, homepage: doc.homepage, reason: doc.reason, declined_by: doc.declined_by, declined_on: doc.declined_on };
  if (number(doc.issue)) out.issue = doc.issue;
  if (number(doc.pull_request)) out.pull_request = doc.pull_request;
  if (httpsUrl(doc.upstream)) out.upstream = doc.upstream;
  return out;
}

/**
 * Reads and checks every declined/<id>.yaml under `root`. A missing folder is no decisions. An app that has a recipe
 * cannot be declined at the same time: take the file away when the app gets in after all.
 */
export function loadDeclined(root: string, recipeIds: Iterable<string>): Declined[] {
  const dir = join(root, DECLINED_DIR);
  if (!existsSync(dir)) return [];
  const ids = new Set(recipeIds);
  const list: Declined[] = [];
  for (const file of readdirSync(dir).sort()) {
    if (!file.endsWith(".yaml")) throw bad(file, "only <id>.yaml files belong here");
    const d = checkDeclined(file, parse(readFileSync(join(dir, file), "utf8")));
    if (ids.has(d.id)) throw bad(file, "a recipe has this id; take the file away now that the app is in");
    list.push(d);
  }
  return list;
}

/** One line for an app request's comment: when and why the app was declined, and where to read more. */
export function declinedNote(d: Declined, repo = "openapprepo/oar-catalog"): string {
  const links = [
    d.issue ? `#${d.issue}` : null,
    d.pull_request ? `#${d.pull_request}` : null,
    d.upstream ? `asked upstream: ${d.upstream}` : null,
  ].filter((x): x is string => x !== null);
  return `declined before on ${d.declined_on} (\`${DECLINED_DIR}/${d.id}.yaml\` in ${repo}): ${d.reason}${links.length ? ` See ${links.join(", ")}.` : ""} A maintainer decides whether that still holds`;
}
