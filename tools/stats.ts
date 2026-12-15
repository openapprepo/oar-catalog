// Statistics of the versions work: one line per app per step per run, in stats.jsonl.
//
// Each step that works through apps (plan, extract) appends a line per app to the file named by OAR_STATS, when that is
// set: the run, the step (stream), the app, what came of it (outcome), the bytes read from the vendor and how long it
// took. publish.yml collects the lines of every job of a run and adds them to stats.jsonl, which it hands from run to
// run as an artifact and keeps to the last 8 weeks. The weekly overview in the maintenance report reads it. Nothing
// in it is signed or published: it is this repository's own bookkeeping.
//
//   node tools/stats.ts merge --previous <stats.jsonl> --out <stats.jsonl> <dir or file with new lines>...
//   node tools/stats.ts week --in <stats.jsonl>         summary of the last 7 days, as Markdown

import { appendFileSync, existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export interface StatLine {
  /** When the line was written, UTC to the second. */
  at: string;
  /** The workflow run, when known. */
  run?: string;
  stream: "plan" | "extract";
  app: string;
  outcome: string;
  bytes: number;
  ms: number;
}

const KEEP_DAYS = 56;
const ID_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
const OUTCOME_RE = /^[a-z][a-z-]{0,39}$/;

let bytes = 0;
/** Counts bytes read from a vendor for the app being worked on now. */
export function countBytes(n: number): void {
  bytes += n;
}

/** Writes one line as it is, for a step that timed the app itself. */
export function record(stream: StatLine["stream"], app: string, outcome: string, bytesRead: number, ms: number, now: () => number = Date.now): void {
  const file = process.env.OAR_STATS;
  if (!file) return;
  const line: StatLine = { at: new Date(now()).toISOString().replace(/\.\d{3}Z$/, "Z"), ...(process.env.GITHUB_RUN_ID && { run: process.env.GITHUB_RUN_ID }), stream, app, outcome, bytes: bytesRead, ms: Math.max(0, Math.round(ms)) };
  appendFileSync(file, JSON.stringify(line) + "\n");
}

/** Starts the clock and the byte count for one app; the function it returns writes its line. */
export function startApp(stream: StatLine["stream"], app: string, now: () => number = Date.now): (outcome: string) => void {
  const t0 = now();
  bytes = 0;
  return (outcome) => {
    const file = process.env.OAR_STATS;
    if (!file) return;
    const end = now();
    const line: StatLine = { at: new Date(end).toISOString().replace(/\.\d{3}Z$/, "Z"), ...(process.env.GITHUB_RUN_ID && { run: process.env.GITHUB_RUN_ID }), stream, app, outcome, bytes, ms: end - t0 };
    appendFileSync(file, JSON.stringify(line) + "\n");
  };
}

/** A line as it may be in the file, or null: the artifacts are this repository's own, but a line that does not fit is left out. */
export function checkLine(v: unknown): StatLine | null {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  if (typeof o.at !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(o.at)) return null;
  if (o.run !== undefined && (typeof o.run !== "string" || !/^\d{1,20}$/.test(o.run))) return null;
  if (o.stream !== "plan" && o.stream !== "extract") return null;
  if (typeof o.app !== "string" || !ID_RE.test(o.app) || typeof o.outcome !== "string" || !OUTCOME_RE.test(o.outcome)) return null;
  if (!Number.isSafeInteger(o.bytes) || (o.bytes as number) < 0 || !Number.isSafeInteger(o.ms) || (o.ms as number) < 0) return null;
  return { at: o.at, ...(o.run !== undefined && { run: o.run as string }), stream: o.stream, app: o.app, outcome: o.outcome, bytes: o.bytes as number, ms: o.ms as number };
}

export function parseLines(text: string): StatLine[] {
  const out: StatLine[] = [];
  for (const l of text.split("\n")) {
    if (!l.trim()) continue;
    try {
      const line = checkLine(JSON.parse(l));
      if (line) out.push(line);
    } catch {
      // A broken line is left out.
    }
  }
  return out;
}

/** The previous lines and the new ones, without lines older than KEEP_DAYS, oldest first. */
export function merge(previous: StatLine[], added: StatLine[], now = Date.now()): StatLine[] {
  const from = now - KEEP_DAYS * 86_400_000;
  return [...previous, ...added].filter((l) => Date.parse(l.at) >= from).sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
}

/** The last 7 days in a few lines of Markdown: per step the apps, outcomes, bytes and time, and the slowest apps. */
export function week(lines: StatLine[], now = Date.now()): string {
  const from = now - 7 * 86_400_000;
  const recent = lines.filter((l) => Date.parse(l.at) >= from);
  const gb = (b: number) => `${(b / 1024 ** 3).toFixed(2)} GB`;
  const out = ["| Step | Lines | Apps | Outcomes | Read | Time |", "| --- | --- | --- | --- | --- | --- |"];
  for (const stream of ["plan", "extract"] as const) {
    const s = recent.filter((l) => l.stream === stream);
    const outcomes = new Map<string, number>();
    for (const l of s) outcomes.set(l.outcome, (outcomes.get(l.outcome) ?? 0) + 1);
    const o = [...outcomes].sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k} ${n}`).join(", ") || "none";
    out.push(`| ${stream} | ${s.length} | ${new Set(s.map((l) => l.app)).size} | ${o} | ${gb(s.reduce((a, l) => a + l.bytes, 0))} | ${Math.round(s.reduce((a, l) => a + l.ms, 0) / 60_000)} min |`);
  }
  const slow = new Map<string, number>();
  for (const l of recent.filter((x) => x.stream === "extract")) slow.set(l.app, (slow.get(l.app) ?? 0) + l.bytes);
  const top = [...slow].sort((a, b) => b[1] - a[1]).slice(0, 5).filter(([, b]) => b > 0);
  if (top.length) out.push("", `Most read: ${top.map(([a, b]) => `\`${a}\` ${gb(b)}`).join(", ")}.`);
  return out.join("\n");
}

function readAll(path: string): StatLine[] {
  if (!existsSync(path)) return [];
  if (statSync(path).isDirectory()) return readdirSync(path, { recursive: true }).map(String).filter((f) => f.endsWith(".jsonl")).flatMap((f) => readAll(join(path, f)));
  return parseLines(readFileSync(path, "utf8"));
}

function main(): void {
  const [cmd, ...rest] = process.argv.slice(2);
  const arg = (name: string) => {
    const i = rest.indexOf(name);
    if (i < 0) return undefined;
    const v = rest[i + 1];
    rest.splice(i, 2);
    return v;
  };
  if (cmd === "merge") {
    const previous = arg("--previous");
    const out = arg("--out");
    if (!out) throw new Error("merge needs --out");
    const lines = merge(previous ? readAll(previous) : [], rest.flatMap(readAll));
    writeFileSync(out, lines.map((l) => JSON.stringify(l)).join("\n") + (lines.length ? "\n" : ""));
    console.log(`${lines.length} lines in ${out}`);
  } else if (cmd === "week") {
    const file = arg("--in");
    console.log(week(file ? readAll(file) : []));
  } else {
    console.error("usage: node tools/stats.ts merge --previous <stats.jsonl> --out <stats.jsonl> <dir or file>...\n       node tools/stats.ts week --in <stats.jsonl>");
    process.exit(2);
  }
}

if (import.meta.main) main();
