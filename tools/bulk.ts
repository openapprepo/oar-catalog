// Bulk drafts: the app request flow for a whole list at once, started by a maintainer (.github/workflows/bulk.yml).
//
// The list is bulk/apps.yaml: per app the three fields of the request form (name, homepage, download). It is a file in
// this repository, so every URL in it was reviewed in a pull request; the workflow takes shard numbers as input, never
// a URL. Three steps, each its own job:
//
//   plan     Linux, read-only: checks the list, runs the request precheck on every row (no download) and splits the
//            list into shards of a fixed size. Rows that cannot work (already in the catalog, download not reachable)
//            are left out and named in the summary.
//   draft    macOS, read-only token: runs tools/draft.ts for every row of one shard, with the install test. One failed
//            draft never stops the others.
//   open-pr  Linux, the only step with write access: one branch and one pull request per shard. The drafts are data:
//            only the expected files are accepted, each checked for shape and size, and nothing from them is run.
//
// A shard is a fixed slice of the list (rows 1-8, 9-16, ...), so its number means the same in every run. A shard is
// one pull request because the recipe check installs every recipe a pull request changes within one job.
//
// Usage: node tools/bulk.ts plan --list bulk/apps.yaml --labels <labels dir> --out plan.json [--shards "1 2"] [--repo <owner/name>] [--self-test]
//        node tools/bulk.ts draft --plan plan.json --shard 1 --labels <labels dir> --out <dir> [--install] [--self-test]
//        node tools/bulk.ts open-pr --plan plan.json --shard 1 --dir <dir> --repo <owner/name> --base main [--dry-run] [--self-test]
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parse } from "yaml";
import { readLabels, recipeId } from "./import-local.ts";
import { draftFiles } from "./open-pr.ts";
import { parseRequest, precheck, probe, RequestError, type AppRequest, type Context } from "./precheck.ts";

const ROOT = resolve(import.meta.dirname, "..");
type Json = Record<string, unknown>;

export const SHARD_SIZE = 8;
export const MAX_ROWS = 500;
/** A draft that has not started when this much of the job is used is left for a next run, so the artifact still uploads. */
const DRAFT_BUDGET_MS = 75 * 60_000;
const PR_BODY_MAX = 60_000;

export interface Row extends AppRequest {
  id: string;
}

/** The request form filled in from a row, so that the list goes through the same reader as an issue. */
export const form = (r: { name: string; homepage: string; download: string }): string =>
  `### App name\n\n${r.name}\n\n### Homepage\n\n${r.homepage}\n\n### Download URL\n\n${r.download}\n\n### Team ID (optional)\n\n_No response_\n\n### Anything else (optional)\n\n_No response_\n`;

/** Reads bulk/apps.yaml. Throws with every problem found: a list that does not fit is never partly used. */
export function checkList(raw: unknown): Row[] {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_ROWS) throw new Error(`the list must hold 1 to ${MAX_ROWS} rows`);
  const problems: string[] = [];
  const rows: Row[] = [];
  const seen = new Set<string>();
  raw.forEach((row, i) => {
    const at = `row ${i + 1}`;
    if (typeof row !== "object" || row === null || Array.isArray(row)) return void problems.push(`${at}: not a mapping`);
    const r = row as Json;
    const extra = Object.keys(r).filter((k) => !["name", "homepage", "download"].includes(k));
    if (extra.length) problems.push(`${at}: unknown field ${extra.join(", ")}`);
    if (typeof r.name !== "string" || typeof r.homepage !== "string" || typeof r.download !== "string") return void problems.push(`${at}: name, homepage and download must be text`);
    if (/[\n\r#]/.test(r.name + r.homepage + r.download)) return void problems.push(`${at}: no line breaks or # in a field`);
    try {
      const req = parseRequest(form({ name: r.name, homepage: r.homepage, download: r.download }));
      const id = recipeId(req.name);
      if (seen.has(id)) problems.push(`${at}: ${req.name} is in the list twice`);
      seen.add(id);
      rows.push({ ...req, id });
    } catch (e) {
      problems.push(`${at}: ${e instanceof RequestError ? e.reasons.join("; ") : (e as Error).message}`);
    }
  });
  if (problems.length) throw new Error(problems.join("\n"));
  return rows;
}

export const branchOf = (shard: number): string => `recipes/bulk-${shard}`;

/** Shard n (from 1) holds rows (n-1)*size+1 to n*size of the list. */
export function shardOf(index: number, size = SHARD_SIZE): number {
  return Math.floor(index / size) + 1;
}

export interface Plan {
  shards: { shard: number; rows: Row[] }[];
  skipped: { shard: number; name: string; reasons: string[] }[];
}

/** Runs the request precheck on every row of the wanted shards (all when `only` is empty) and drops what cannot work. */
export async function plan(rows: Row[], only: number[], ctx: Context, size = SHARD_SIZE, taken: (shard: number) => Promise<boolean> = async () => false): Promise<Plan> {
  const out: Plan = { shards: [], skipped: [] };
  const busy = new Map<number, boolean>();
  for (const [i, row] of rows.entries()) {
    const shard = shardOf(i, size);
    if (only.length && !only.includes(shard)) continue;
    // A shard whose branch is still there was drafted before: do not spend a macOS runner on it again.
    if (!busy.has(shard)) busy.set(shard, await taken(shard));
    if (busy.get(shard)) {
      out.skipped.push({ shard, name: row.name, reasons: [`the branch ${branchOf(shard)} already exists; finish its pull request, or delete the branch to draft this shard again`] });
      continue;
    }
    // "review" is enough here: a maintainer merged the list, which is what the label "accepted" is for a request.
    const d = await precheck(form(row), ctx);
    if (d.decision === "reject") {
      out.skipped.push({ shard, name: row.name, reasons: d.reasons });
      continue;
    }
    let s = out.shards.find((x) => x.shard === shard);
    if (!s) out.shards.push((s = { shard, rows: [] }));
    s.rows.push(row);
  }
  return out;
}

interface Draft {
  id: string;
  name: string;
  ok: boolean;
  error: string | null;
  review: string[];
  versionSource?: string | null;
}

export interface Collected {
  /** Files for the commit: recipes/<id>.yaml and both icons of every draft that passed. */
  files: Map<string, Buffer>;
  drafted: { draft: Draft; report: string }[];
  failed: { name: string; why: string; report: string }[];
}

/** Reads a shard's draft output, one directory per row. Anything unexpected makes that one app fail, never the shard. */
export function collect(dir: string, rows: Row[], inCatalog: (id: string) => boolean): Collected {
  const out: Collected = { files: new Map(), drafted: [], failed: [] };
  const ids = new Set<string>();
  for (const row of rows) {
    const d = join(dir, row.id);
    const report = existsSync(join(d, "report.md")) ? readFileSync(join(d, "report.md"), "utf8") : "";
    const fail = (why: string) => void out.failed.push({ name: row.name, why, report });
    if (!existsSync(join(d, "draft.json"))) {
      fail("the runner did not get to this app, or stopped while drafting it");
      continue;
    }
    let draft: Draft;
    try {
      draft = JSON.parse(readFileSync(join(d, "draft.json"), "utf8")) as Draft;
    } catch {
      fail("draft.json is not JSON");
      continue;
    }
    if (typeof draft !== "object" || draft === null || typeof draft.id !== "string" || typeof draft.name !== "string" || !draft.name || draft.name.length > 100) {
      fail("draft.json does not have the expected fields");
      continue;
    }
    if (draft.ok !== true) {
      fail(typeof draft.error === "string" && draft.error ? `no recipe could be drafted: ${draft.error.slice(0, 300)}` : "the draft fails the recipe check");
      continue;
    }
    try {
      const found = draftFiles(d, draft);
      if (ids.has(draft.id)) throw new Error(`a second draft with the id ${draft.id}`);
      if (inCatalog(draft.id)) throw new Error(`recipes/${draft.id}.yaml is already in the catalog`);
      ids.add(draft.id);
      for (const [path, data] of found) out.files.set(path, data);
      out.drafted.push({ draft, report });
    } catch (e) {
      fail(`the draft output was refused: ${(e as Error).message}`);
    }
  }
  return out;
}

/** The pull request text: per app what a person still has to settle, then what failed, then the check reports. */
export function prBody(shard: number, c: Collected, runUrl: string): string {
  const text = (v: unknown) => String(v ?? "").replace(/[\r\n]+/g, " ").slice(0, 500);
  const lines = [
    `Drafted by the bulk job from \`bulk/apps.yaml\`, shard ${shard}. [Run log](${runUrl})`,
    "",
    "**A person has to finish every recipe before this can be merged.** The build refuses `REVIEW`, so the checks stay red until every point is settled. Push the fixes to this branch; the recipe check on macOS starts once the format is right. An app that cannot be finished is taken out of this branch, not merged half done.",
    "",
  ];
  for (const { draft } of c.drafted) {
    lines.push(`### ${text(draft.name)} (\`${draft.id}\`)`, "", `New versions from: ${text(draft.versionSource ?? "not recorded")}.`, "");
    for (const r of Array.isArray(draft.review) ? draft.review : []) lines.push(`- [ ] ${text(r)}`);
    lines.push("");
  }
  if (c.failed.length) {
    lines.push("### Not drafted", "");
    for (const f of c.failed) lines.push(`- **${text(f.name)}:** ${text(f.why)}`);
    lines.push("");
  }
  let body = lines.join("\n");
  for (const r of [...c.drafted.map((d) => d.report), ...c.failed.map((f) => f.report)]) {
    if (r && body.length + r.length + 1 < PR_BODY_MAX) body += `\n${r}`;
  }
  return body;
}

const arg = (a: string[], k: string): string => {
  const i = a.indexOf(k);
  return i >= 0 ? (a[i + 1] ?? "") : "";
};
const readPlan = (file: string, shard: number): Row[] => {
  const p = JSON.parse(readFileSync(file, "utf8")) as Plan;
  // The plan crossed job boundaries as an artifact: read it through the same check as the list.
  return checkList((p.shards.find((s) => s.shard === shard)?.rows ?? []).map((r) => ({ name: r.name, homepage: r.homepage, download: r.download })));
};
const summary = (text: string) => {
  console.log(text);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, text + "\n");
};

const github = (repo: string, token: string) => async (method: string, path: string, body?: unknown, okStatus: number[] = []) => {
  const res = await fetch(`https://api.github.com/repos/${repo}${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!res.ok && !okStatus.includes(res.status)) throw new Error(`${method} ${path}: HTTP ${res.status} ${await res.text()}`);
  return res.status === 204 ? null : ((await res.json().catch(() => null)) as any);
};
const REPO_RE = /^[\w.-]+\/[\w.-]+$/;

async function mainPlan(a: string[]): Promise<void> {
  const rows = checkList(parse(readFileSync(arg(a, "--list"), "utf8")));
  const wanted = arg(a, "--shards").trim();
  if (wanted && !/^\d{1,3}( +\d{1,3})*$/.test(wanted)) throw new Error("--shards: numbers separated by spaces");
  const only = wanted ? wanted.split(/ +/).map(Number) : [];
  const res = await fetch("https://formulae.brew.sh/api/cask.json", { signal: AbortSignal.timeout(60_000) }).catch(() => null);
  const recipes = a.includes("--self-test")
    ? []
    : readdirSync(join(ROOT, "recipes"))
        .filter((f) => f.endsWith(".yaml"))
        .map((f) => parse(readFileSync(join(ROOT, "recipes", f), "utf8")) as { id: string; name: string; homepage: string });
  // With --repo (and a token that may read it): leave out shards that already have a branch.
  const repo = arg(a, "--repo");
  const token = process.env.GITHUB_TOKEN;
  if (repo && (!token || !REPO_RE.test(repo))) throw new Error("--repo needs owner/name and GITHUB_TOKEN");
  const api = repo ? github(repo, token!) : null;
  const taken = async (shard: number) => !!api && !!(await api("GET", `/git/ref/heads/${encodeURIComponent(branchOf(shard))}`, undefined, [404]))?.object?.sha;
  const p = await plan(rows, only, { labels: readLabels(arg(a, "--labels")), casks: res?.ok ? ((await res.json()) as Json[]) : null, recipes, recentByAuthor: 0, recentAuto: 0, probe }, SHARD_SIZE, taken);
  writeFileSync(arg(a, "--out"), JSON.stringify(p, null, 2));
  const numbers = p.shards.map((s) => s.shard);
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `shards=${JSON.stringify(numbers)}\n`);
  summary(`## Bulk drafts\n\n${rows.length} rows in the list, ${Math.ceil(rows.length / SHARD_SIZE)} shards of ${SHARD_SIZE}.\n`);
  for (const s of p.shards) summary(`- Shard ${s.shard}: ${s.rows.map((r) => r.name).join(", ")}`);
  for (const s of p.skipped) summary(`- Left out of shard ${s.shard}: **${s.name}** (${s.reasons.join("; ")})`);
}

function mainDraft(a: string[]): void {
  const shard = Number(arg(a, "--shard"));
  const rows = readPlan(arg(a, "--plan"), shard);
  const out = arg(a, "--out");
  const started = Date.now();
  for (const row of rows) {
    const dir = join(out, row.id);
    mkdirSync(dir, { recursive: true });
    if (Date.now() - started > DRAFT_BUDGET_MS) {
      summary(`- ⏭ ${row.name}: not started, the runner's time was used up`);
      continue;
    }
    const body = join(dir, "body.md");
    writeFileSync(body, form(row));
    const args = [join(ROOT, "tools/draft.ts"), "--labels", arg(a, "--labels"), "--body-file", body, "--out", dir];
    if (a.includes("--install")) args.push("--install");
    if (a.includes("--self-test")) args.push("--self-test");
    let ok = true;
    try {
      execFileSync(process.execPath, args, { stdio: "inherit", timeout: 25 * 60_000 });
    } catch {
      ok = false;
    }
    // The form is input, not output: open-pr accepts only the draft's own files.
    execFileSync("/bin/rm", ["-f", body]);
    summary(`- ${ok ? "✅" : "❌"} ${row.name}`);
  }
}

async function mainOpenPr(a: string[]): Promise<void> {
  const shard = Number(arg(a, "--shard"));
  const repo = arg(a, "--repo");
  const base = arg(a, "--base") || "main";
  const runUrl = process.env.RUN_URL ?? "";
  const dry = a.includes("--dry-run");
  const token = process.env.GITHUB_TOKEN;
  if (!shard || (!dry && (!token || !REPO_RE.test(repo)))) throw new Error("usage: open-pr --plan --shard --dir [--dry-run | --repo, with GITHUB_TOKEN]");
  const api = github(repo, token ?? "");

  const c = collect(arg(a, "--dir"), readPlan(arg(a, "--plan"), shard), (id) => !a.includes("--self-test") && existsSync(join(ROOT, "recipes", `${id}.yaml`)));
  for (const f of c.failed) summary(`- ❌ ${f.name}: ${f.why}`);
  if (c.drafted.length === 0) {
    summary(`Shard ${shard}: no draft passed, so there is no pull request.`);
    process.exitCode = 1;
    return;
  }
  if (dry) {
    // What the pull request would hold, without a token and without writing anything.
    console.log([...c.files.keys()].join("\n"));
    console.log(prBody(shard, c, runUrl));
    return;
  }
  const branch = branchOf(shard);
  if ((await api("GET", `/git/ref/heads/${encodeURIComponent(branch)}`, undefined, [404]))?.object?.sha) {
    throw new Error(`the branch ${branch} already exists; finish its pull request, or delete the branch to draft this shard again`);
  }
  // One commit through the API: GitHub signs it, and nothing from the drafts is checked out or run.
  const head = (await api("GET", `/git/ref/heads/${encodeURIComponent(base)}`)).object.sha as string;
  const baseTree = (await api("GET", `/git/commits/${head}`)).tree.sha as string;
  const tree = [];
  for (const [path, data] of c.files) {
    const blob = await api("POST", "/git/blobs", { content: data.toString("base64"), encoding: "base64" });
    tree.push({ path, mode: "100644", type: "blob", sha: blob.sha });
  }
  const newTree = await api("POST", "/git/trees", { base_tree: baseTree, tree });
  const names = c.drafted.map((d) => d.draft.name.replace(/[\r\n]+/g, " ").slice(0, 60));
  const commit = await api("POST", "/git/commits", {
    message: `Draft recipes: bulk shard ${shard}\n\n${names.join(", ")}.\n\nDrafted by the bulk job from bulk/apps.yaml. A person finishes the REVIEW points before merging.`,
    tree: newTree.sha,
    parents: [head],
  });
  await api("POST", "/git/refs", { ref: `refs/heads/${branch}`, sha: commit.sha });
  const title = `Add recipes: ${names.join(", ")}`;
  const pr = await api("POST", "/pulls", { title: title.length > 120 ? `${title.slice(0, 117)}...` : title, head: branch, base, body: prBody(shard, c, runUrl), maintainer_can_modify: true });
  await api("POST", `/issues/${pr.number}/labels`, { labels: ["needs review"] }, [404, 422]);
  summary(`Shard ${shard}: ${c.drafted.length} drafted, ${c.failed.length} not: ${pr.html_url}`);
}

if (import.meta.main) {
  const [step, ...a] = process.argv.slice(2);
  if (step === "plan") await mainPlan(a);
  else if (step === "draft") mainDraft(a);
  else if (step === "open-pr") await mainOpenPr(a);
  else throw new Error("usage: node tools/bulk.ts plan | draft | open-pr");
}
