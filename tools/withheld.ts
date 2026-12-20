// A maintainer's decision to withhold one version of an app, written down: withheld/<id>.yaml says which version, why,
// who decided and when. tools/status.ts reads these files and marks the app `withheld` in status.json. A reader then
// neither installs nor updates to that version, keeps the version that is installed, and tells the user why. Taking the
// file away ends the mark; a newer version from the vendor is not withheld, because the mark names one version only.
//
// For the case that a vendor publishes a version that fails what a Mac checks (Apple's notarisation, the developer's
// signature or Team ID), that does not install, or that is broken in use, while the versions before it were fine. A
// reader would refuse such a download anyway; the mark stops it from trying every check, and lets it say why.
//
// The decision lives here and not in the recipe: recipes.json is read by tools on the Mac that leave out a recipe with
// a field they do not know, and an app with a withheld version must stay removable and installable once it is fixed.
//
// The hourly MDM check (tools/mdm-refresh.ts, .github/workflows/mdm.yml) writes such a file itself, with withheld_by
// CI_BY, when a new version of an app that had passed fails its signature or notarisation check (withholdReason), and
// opens an issue for it. A person lifts that hold by removing the file and, so that the check does not set it again,
// accepting that one version in accepted/<id>.yaml (tools/accepted.ts). The check removes its own file once a later
// version passes. A file a maintainer wrote is never touched by it.
//
// Rules: docs/reference.md ("How the catalog keeps itself current" and "status.json").
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";
import { VERSION_RE } from "./recipe.ts";

export const WITHHELD_DIR = "withheld";
/**
 * Why a version is withheld, as status.json publishes it.
 *   not-notarised    Apple's notarisation of the download is missing or was revoked.
 *   signature        The download is not signed by the recipe's Team ID, or its signature is broken.
 *   install-failing  The version does not install, or does not start, on a current macOS.
 *   broken           The version installs but is broken in use (crashes, loses data); the vendor says so or it is known.
 */
export const WITHHELD_REASONS = ["not-notarised", "signature", "install-failing", "broken"] as const;
export type WithheldReason = (typeof WITHHELD_REASONS)[number];

/** The reasons the hourly MDM check can see itself, and so sets on its own. */
export const CI_REASONS = ["not-notarised", "signature"] as const satisfies readonly WithheldReason[];
/** withheld_by of a file the hourly MDM check wrote: not a GitHub login, so never mistaken for a maintainer. */
export const CI_BY = "oar-catalog[bot]";

/**
 * Why the check's failures withhold a version, or null when none of them does. Only the failures verify.ts reports for a
 * signature that is not the recipe's or does not verify, and for a missing notarisation, count: a download that does
 * not answer, a wrong bundle ID or an install that fails say nothing certain about the version itself. The signature
 * comes first, because it is the stronger finding.
 */
export function withholdReason(failures: readonly string[]): (typeof CI_REASONS)[number] | null {
  const signature = /(signed by Team ID \S+, the recipe says|signature does not verify|not signed with an Apple-issued certificate)/;
  const notarised = /(not notarised|not accepted as notarised by Gatekeeper)/;
  if (failures.some((f) => signature.test(f))) return "signature";
  if (failures.some((f) => notarised.test(f))) return "not-notarised";
  return null;
}

const ID_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
const LOGIN_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const MAX_NOTE = 300;
const KEYS = ["id", "version", "reason", "note", "withheld_by", "withheld_on", "issue", "pull_request"] as const;
const REQUIRED = ["id", "version", "reason", "withheld_by", "withheld_on"] as const;

export interface Withholding {
  id: string;
  /** The version that is withheld, exactly as the recipe's source gives it (and versions.json lists it). */
  version: string;
  reason: WithheldReason;
  /** What is wrong, in one line, for maintainers and the issue. Not published: a reader words the reason itself. */
  note?: string;
  /** The GitHub login of the maintainer who decided, or CI_BY when the hourly MDM check set it. */
  withheld_by: string;
  /** YYYY-MM-DD. */
  withheld_on: string;
  /** The issue in this repository about it, when there is one. Published, so a reader can link to it. */
  issue?: number;
  /** The pull request in this repository that added this file. */
  pull_request?: number;
}

const bad = (file: string, what: string): Error => new Error(`${WITHHELD_DIR}/${file}: ${what}`);
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const realDate = (s: unknown): s is string => typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s) && new Date(`${s}T00:00:00Z`).toISOString().slice(0, 10) === s;
const number = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v > 0;

/** Checks one withheld/<id>.yaml on its own; throws with the reason when it does not fit. */
export function checkWithholding(file: string, doc: unknown): Withholding {
  if (!isObj(doc)) throw bad(file, "not a mapping");
  for (const k of Object.keys(doc)) if (!(KEYS as readonly string[]).includes(k)) throw bad(file, `unknown field ${k}`);
  for (const k of REQUIRED) if (!Object.hasOwn(doc, k)) throw bad(file, `${k} is missing`);
  if (typeof doc.id !== "string" || !ID_RE.test(doc.id) || `${doc.id}.yaml` !== file) throw bad(file, "id must be the file name without .yaml");
  // A version written as a YAML number (3.10) would lose its zero: only text is accepted.
  if (typeof doc.version !== "string" || !VERSION_RE.test(doc.version)) throw bad(file, "version must be text (in quotes) of at most 60 characters, as the app's source gives it");
  if (!(WITHHELD_REASONS as readonly unknown[]).includes(doc.reason)) throw bad(file, `reason must be one of ${WITHHELD_REASONS.join(", ")}`);
  if (Object.hasOwn(doc, "note") && (typeof doc.note !== "string" || doc.note.trim() !== doc.note || doc.note.length === 0 || doc.note.length > MAX_NOTE || /[\n\r]/.test(doc.note))) {
    throw bad(file, `note must be one line of at most ${MAX_NOTE} characters, without leading or trailing space`);
  }
  if (typeof doc.withheld_by !== "string" || !(LOGIN_RE.test(doc.withheld_by) || doc.withheld_by === CI_BY)) throw bad(file, `withheld_by is not a GitHub login or ${CI_BY}`);
  if (!realDate(doc.withheld_on)) throw bad(file, "withheld_on is not a date YYYY-MM-DD");
  for (const k of ["issue", "pull_request"] as const) if (Object.hasOwn(doc, k) && !number(doc[k])) throw bad(file, `${k} is not a number`);
  const out: Withholding = { id: doc.id, version: doc.version, reason: doc.reason as WithheldReason, withheld_by: doc.withheld_by, withheld_on: doc.withheld_on };
  if (typeof doc.note === "string") out.note = doc.note;
  if (number(doc.issue)) out.issue = doc.issue;
  if (number(doc.pull_request)) out.pull_request = doc.pull_request;
  return out;
}

/** Checks a set of decisions against the recipe ids of the catalog: every app is a recipe. */
export function checkWithholdings(list: Withholding[], recipeIds: Iterable<string>): Map<string, Withholding> {
  const ids = new Set(recipeIds);
  const out = new Map<string, Withholding>();
  for (const w of list) {
    if (!ids.has(w.id)) throw bad(`${w.id}.yaml`, "no recipe has this id");
    out.set(w.id, w);
  }
  return out;
}

/** Reads and checks every withheld/<id>.yaml under `root`. A missing folder is no decisions. */
export function loadWithholdings(root: string, recipeIds: Iterable<string>): Map<string, Withholding> {
  const dir = join(root, WITHHELD_DIR);
  if (!existsSync(dir)) return new Map();
  const list: Withholding[] = [];
  for (const file of readdirSync(dir).sort()) {
    // A dotfile (.gitkeep, .DS_Store) is no decision.
    if (file.startsWith(".")) continue;
    if (!file.endsWith(".yaml")) throw bad(file, "only <id>.yaml files belong here");
    list.push(checkWithholding(file, parse(readFileSync(join(dir, file), "utf8"))));
  }
  return checkWithholdings(list, recipeIds);
}
