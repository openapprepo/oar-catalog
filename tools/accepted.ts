// What a person accepted, written down: accepted/<id>.yaml holds the findings of the recipe check (tools/verify.ts)
// that a maintainer looked at and accepted for that app, each with what exactly was seen, why it is accepted, who
// accepted it and when. The check then reports such a finding as accepted and does not ask for a person again, until
// what it sees is no longer what was accepted.
//
// Only a finding with a stable description can be accepted. Today that is one: a signature that is valid but fails
// codesign --strict. It is described by the kinds of complaint codesign makes, not by the files it names: those differ
// per version and per run. A complaint this file does not recognise is a kind of its own that can not be accepted, so
// anything new asks for a person.
//
// A pull request that adds, changes or removes one of these files is itself marked for a person by the check, and
// that mark can not be accepted: nobody accepts a finding without a maintainer seeing it.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";

/** The findings that can be accepted. */
export const FINDINGS = ["strict-signature"] as const;
export type Finding = (typeof FINDINGS)[number];

/** A complaint of codesign --strict that this file does not know: never accepted. */
export const UNRECOGNISED = "unrecognised: ";

export interface AcceptedFinding {
  finding: Finding;
  /** What was seen and accepted: for strict-signature the kinds of complaint of codesign --strict. */
  kinds: string[];
  /** Why it is accepted, as checked fact. */
  reason: string;
  /** The GitHub login of the maintainer who accepted it. */
  accepted_by: string;
  /** YYYY-MM-DD. */
  accepted_on: string;
  /** The pull request in this repository where it was accepted. */
  pull_request?: number;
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
    for (const k of Object.keys(f)) if (!["finding", "kinds", "reason", "accepted_by", "accepted_on", "pull_request"].includes(k)) throw bad(file, `${at}: unknown field ${k}`);
    if (!FINDINGS.includes(f.finding as Finding)) throw bad(file, `${at}.finding must be one of: ${FINDINGS.join(", ")}`);
    if (seen.has(f.finding as string)) throw bad(file, `${at}: ${f.finding as string} is there twice`);
    seen.add(f.finding as string);
    if (!Array.isArray(f.kinds) || f.kinds.length === 0 || f.kinds.some((k) => typeof k !== "string" || k.trim() !== k || k === "")) throw bad(file, `${at}.kinds must be a list of what was seen`);
    if (new Set(f.kinds).size !== f.kinds.length) throw bad(file, `${at}.kinds names something twice`);
    if ((f.kinds as string[]).some((k) => k.startsWith(UNRECOGNISED))) throw bad(file, `${at}.kinds: a complaint the check does not recognise can not be accepted`);
    if (typeof f.reason !== "string" || f.reason.trim().length < 20) throw bad(file, `${at}.reason must say why it is accepted`);
    if (typeof f.accepted_by !== "string" || !/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/.test(f.accepted_by)) throw bad(file, `${at}.accepted_by must be a GitHub login`);
    if (typeof f.accepted_on !== "string" || !realDate(f.accepted_on)) throw bad(file, `${at}.accepted_on must be a date as "YYYY-MM-DD"`);
    if (f.pull_request !== undefined && !(Number.isInteger(f.pull_request) && (f.pull_request as number) > 0)) throw bad(file, `${at}.pull_request must be the number of a pull request`);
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

/**
 * Takes the findings a person accepted out of the flags. A strict failure is accepted only when every kind of
 * complaint seen is one the record names; one kind more and it asks for a person again.
 */
export function applyAccepted<R extends { flags: string[]; strict?: StrictSeen[]; accepted?: AcceptedFlag[] }>(res: R, file: AcceptedFile | null): R {
  const record = file?.findings.find((f) => f.finding === "strict-signature");
  if (!record) return res;
  for (const s of res.strict ?? []) {
    if (s.kinds.length === 0 || !s.kinds.every((k) => record.kinds.includes(k))) continue;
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
