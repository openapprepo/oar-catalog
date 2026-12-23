// What a person accepted, written down: accepted/<id>.yaml holds the findings of the recipe check (tools/verify.ts)
// that a maintainer looked at and accepted for that app, each with what exactly was seen, why it is accepted, who
// accepted it and when. The check then reports such a finding as accepted and does not ask for a person again, until
// what it sees is no longer what was accepted.
//
// Only a finding with a stable description can be accepted. One is a signature that is valid but fails codesign
// --strict. It is described by the kinds of complaint codesign makes, not by the files it names: those differ per
// version and per run. A complaint this file does not recognise is a kind of its own that can not be accepted, so
// anything new asks for a person.
//
// Another is that the app looks stopped (`discontinued`, tools/signals.ts): a maintainer checked with the vendor and the
// app stays. `kinds` are the signs that were seen. It holds for signs up to `accepted_on`: a later one, such as a new
// statement of the vendor, asks for a person again. The daily check (tools/discontinued.ts) reads it too. An app that is
// only quiet is not accepted here: that is what the recipe's min_update_frequency is for.
//
// The others are the findings for which the hourly MDM check withholds a version by itself (tools/withheld.ts,
// CI_REASONS: the signature or the notarisation of a new version did not check out). Such a finding is accepted only
// for the one `version` it names, so accepting it never lets a later bad version through: the check then does not
// withhold that version again. `kinds` is optional for them, and `reference_url` says where it is explained (the
// issue the check opened).
//
// A pull request that adds, changes or removes one of these files is itself marked for a person by the check, and
// that mark can not be accepted: nobody accepts a finding without a maintainer seeing it.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";
import { stopText, type Stop } from "./homebrew.ts";
import { VERSION_RE } from "./recipe.ts";
import { CI_REASONS } from "./withheld.ts";

/** The findings for which the MDM check withholds a version itself; each is accepted for one version only. */
export const VERSION_FINDINGS = CI_REASONS;
export type VersionFinding = (typeof VERSION_FINDINGS)[number];
/** The findings that can be accepted. */
export const FINDINGS = ["strict-signature", "discontinued", ...VERSION_FINDINGS] as const;
export type Finding = (typeof FINDINGS)[number];
export const isVersionFinding = (f: unknown): f is VersionFinding => (VERSION_FINDINGS as readonly unknown[]).includes(f);

/** An https link without user name, password or port, of at most 300 characters. */
export function httpsUrl(v: unknown): v is string {
  if (typeof v !== "string" || v.length > 300 || /\s/.test(v)) return false;
  try {
    const u = new URL(v);
    return u.protocol === "https:" && !u.username && !u.password && !u.port && u.hostname.includes(".");
  } catch {
    return false;
  }
}

/** The signs in the finding `discontinued`, as tools/signals.ts names them. */
export const STOP_KINDS: readonly string[] = ["homebrew", "archived", "repository-gone", "statement", "page", "download"];

/** Whether a maintainer looked at a sign of this kind that the app stopped, and the app stays; `since` is its date. */
export const staysDespite = (file: AcceptedFile | null, kind: string, since?: string): AcceptedFinding | undefined =>
  file?.findings.find((f) => f.finding === "discontinued" && f.kinds?.includes(kind) && (since === undefined || since <= f.accepted_on));

/** A complaint of codesign --strict that this file does not know: never accepted. */
export const UNRECOGNISED = "unrecognised: ";

export interface AcceptedFinding {
  finding: Finding;
  /** For not-notarised and signature: the one version it is accepted for. */
  version?: string;
  /** What was seen and accepted: for strict-signature the kinds of complaint of codesign --strict, for discontinued the signs (STOP_KINDS; required for both). */
  kinds?: string[];
  /** Why it is accepted, as checked fact. */
  reason: string;
  /** The GitHub login of the maintainer who accepted it. */
  accepted_by: string;
  /** YYYY-MM-DD. */
  accepted_on: string;
  /** The pull request in this repository where it was accepted. */
  pull_request?: number;
  /** Where it is explained: the issue of this repository the check opened. */
  reference_url?: string;
}

export interface AcceptedFile {
  id: string;
  findings: AcceptedFinding[];
}

/** What codesign --strict complained about in one app: the kinds of complaint, and the files it named. */
export interface StrictSeen {
  /** Which copy of the app: download, package payload or installed. */
  where: string;
  kinds: string[];
  /** Paths inside the bundle, "." for the bundle itself. Information for the reader, not part of what is accepted. */
  files: string[];
}

/** A finding the check did not ask a person about, because it is in accepted/<id>.yaml. */
export interface AcceptedFlag {
  where: string;
  finding: Finding;
  kinds: string[];
  files: string[];
  reason: string;
  accepted_by: string;
  accepted_on: string;
  pull_request?: number;
}

const bad = (file: string, what: string): Error => new Error(`accepted/${file}: ${what}`);
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const realDate = (s: string): boolean => /^\d{4}-\d{2}-\d{2}$/.test(s) && new Date(`${s}T00:00:00Z`).toISOString().slice(0, 10) === s;

/** Checks one accepted/<id>.yaml; throws with the reason when it does not fit. */
export function checkAccepted(file: string, doc: unknown): AcceptedFile {
  if (!isObj(doc)) throw bad(file, "not a mapping");
  for (const k of Object.keys(doc)) if (k !== "id" && k !== "findings") throw bad(file, `unknown field ${k}`);
  if (typeof doc.id !== "string" || `${doc.id}.yaml` !== file) throw bad(file, "id must be the file name without .yaml");
  if (!Array.isArray(doc.findings) || doc.findings.length === 0) throw bad(file, "findings must be a list with at least one finding");
  const seen = new Set<string>();
  doc.findings.forEach((f: unknown, i: number) => {
    const at = `findings[${i}]`;
    if (!isObj(f)) throw bad(file, `${at} is not a mapping`);
    for (const k of Object.keys(f)) if (!["finding", "version", "kinds", "reason", "accepted_by", "accepted_on", "pull_request", "reference_url"].includes(k)) throw bad(file, `${at}: unknown field ${k}`);
    if (!FINDINGS.includes(f.finding as Finding)) throw bad(file, `${at}.finding must be one of: ${FINDINGS.join(", ")}`);
    const perVersion = isVersionFinding(f.finding);
    if (perVersion) {
      if (typeof f.version !== "string" || !VERSION_RE.test(f.version)) throw bad(file, `${at}.version must name the one version that is accepted, in quotes, as the app's source gives it`);
    } else if (f.version !== undefined) {
      throw bad(file, `${at}.version only comes with ${VERSION_FINDINGS.join(", ")}`);
    }
    const key = perVersion ? `${f.finding as string} ${f.version as string}` : (f.finding as string);
    if (seen.has(key)) throw bad(file, `${at}: ${key} is there twice`);
    seen.add(key);
    if (f.kinds !== undefined || !perVersion) {
      if (!Array.isArray(f.kinds) || f.kinds.length === 0 || f.kinds.some((k) => typeof k !== "string" || k.trim() !== k || k === "")) throw bad(file, `${at}.kinds must be a list of what was seen`);
      if (new Set(f.kinds).size !== f.kinds.length) throw bad(file, `${at}.kinds names something twice`);
      if ((f.kinds as string[]).some((k) => k.startsWith(UNRECOGNISED))) throw bad(file, `${at}.kinds: a complaint the check does not recognise can not be accepted`);
      if (f.finding === "discontinued" && !f.kinds.every((k) => STOP_KINDS.includes(k as string))) throw bad(file, `${at}.kinds must be signs that the app stopped: ${STOP_KINDS.join(", ")} (for a quiet app, set min_update_frequency in its recipe)`);
    }
    if (typeof f.reason !== "string" || f.reason.trim().length < 20) throw bad(file, `${at}.reason must say why it is accepted`);
    if (typeof f.accepted_by !== "string" || !/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/.test(f.accepted_by)) throw bad(file, `${at}.accepted_by must be a GitHub login`);
    if (typeof f.accepted_on !== "string" || !realDate(f.accepted_on)) throw bad(file, `${at}.accepted_on must be a date as "YYYY-MM-DD"`);
    if (f.pull_request !== undefined && !(Number.isInteger(f.pull_request) && (f.pull_request as number) > 0)) throw bad(file, `${at}.pull_request must be the number of a pull request`);
    if (f.reference_url !== undefined && !httpsUrl(f.reference_url)) throw bad(file, `${at}.reference_url must be an https link of at most 300 characters`);
  });
  return doc as unknown as AcceptedFile;
}

/** Reads accepted/<id>.yaml under root; null when the app has none. Throws when the file does not fit. */
export function readAccepted(root: string, id: string): AcceptedFile | null {
  let text: string;
  try {
    text = readFileSync(join(root, "accepted", `${id}.yaml`), "utf8");
  } catch {
    return null;
  }
  return checkAccepted(`${id}.yaml`, parse(text));
}

/**
 * The versions a person accepted per app despite a finding for which the MDM check withholds a version: for each id,
 * "finding version" strings, such as "not-notarised 4.2.0". Throws when a file does not fit.
 */
export function acceptedVersions(root: string): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  for (const id of acceptedIds(root)) {
    for (const f of readAccepted(root, id)?.findings ?? []) if (isVersionFinding(f.finding) && f.version) (out.get(id) ?? out.set(id, new Set()).get(id)!).add(`${f.finding} ${f.version}`);
  }
  return out;
}

/** The ids that have a file in accepted/. */
export function acceptedIds(root: string): string[] {
  try {
    return readdirSync(join(root, "accepted")).filter((f) => f.endsWith(".yaml")).map((f) => f.slice(0, -".yaml".length)).sort();
  } catch {
    return [];
  }
}

/**
 * Reads what codesign --verify --strict printed about the app at `app`. The kinds of complaint are without paths, so
 * the same record holds for the download and for the installed app; the files are paths inside the bundle.
 */
export function strictSeen(out: string, app: string, where: string): StrictSeen {
  const kinds = new Set<string>();
  const files = new Set<string>();
  const inside = (p: string): string | null => (p === app ? "." : p.startsWith(`${app}/`) ? p.slice(app.length + 1) : null);
  for (const raw of out.split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    const sub = /^In subcomponent: (.+)$/.exec(line);
    const data = /^file with invalid attached data: (.+) found on (.+)$/.exec(line);
    const file = sub ? inside(sub[1]!) : data ? inside(data[2]!) : null;
    if (sub && file !== null) {
      files.add(file);
    } else if (data && file !== null) {
      kinds.add(data[1]!);
      files.add(file);
    } else if (line.startsWith(`${app}: `)) {
      kinds.add(line.slice(app.length + 2));
      files.add(".");
    } else {
      kinds.add(UNRECOGNISED + line.replaceAll(app, "<app>").slice(0, 200));
    }
  }
  return { where, kinds: [...kinds].sort(), files: [...files].sort() };
}

/** The flag the check raises for a strict failure starts with this; the rest is codesign's own words, cut short. */
export const strictFlag = (where: string): string => `${where}: the signature is valid but fails codesign --strict: `;

/** The flag for an app that Homebrew marks as stopped. */
export const stopFlag = (s: Stop): string => `${stopText(s)}; check with the vendor whether the app is still maintained`;

/**
 * Takes the findings a person accepted out of the flags. A strict failure is accepted only when every kind of
 * complaint seen is one the record names; one kind more and it asks for a person again.
 */
export function applyAccepted<R extends { flags: string[]; strict?: StrictSeen[]; stop?: Stop; accepted?: AcceptedFlag[] }>(res: R, file: AcceptedFile | null): R {
  const stay = res.stop && staysDespite(file, "homebrew", res.stop.since);
  const flag = res.stop ? res.flags.indexOf(stopFlag(res.stop)) : -1;
  if (stay && flag >= 0) {
    res.flags.splice(flag, 1);
    (res.accepted ??= []).push({
      where: "Homebrew",
      finding: "discontinued",
      kinds: ["homebrew"],
      files: [],
      reason: stay.reason.trim(),
      accepted_by: stay.accepted_by,
      accepted_on: stay.accepted_on,
      ...(stay.pull_request !== undefined ? { pull_request: stay.pull_request } : {}),
    });
  }
  const record = file?.findings.find((f) => f.finding === "strict-signature");
  if (!record?.kinds) return res;
  for (const s of res.strict ?? []) {
    if (s.kinds.length === 0 || !s.kinds.every((k) => record.kinds!.includes(k))) continue;
    const at = res.flags.findIndex((f) => f.startsWith(strictFlag(s.where)));
    if (at < 0) continue;
    res.flags.splice(at, 1);
    (res.accepted ??= []).push({
      where: s.where,
      finding: "strict-signature",
      kinds: s.kinds,
      files: s.files,
      reason: record.reason.trim(),
      accepted_by: record.accepted_by,
      accepted_on: record.accepted_on,
      ...(record.pull_request !== undefined ? { pull_request: record.pull_request } : {}),
    });
  }
  return res;
}
