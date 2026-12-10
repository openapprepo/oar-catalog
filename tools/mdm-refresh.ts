// Weekly re-analysis of the MDM facts (.github/workflows/mdm.yml): mdm/<id>.json is read again for every app that got
// a new version since its facts were read, and the refreshed facts go to one pull request.
//
// An entry's `analysed` says what was looked at: the version the app said and the SHA-256 of the file. Whether there is
// something new is decided on Linux, without opening a vendor file:
//
//   version_from extract, page   the signed versions.json on Pages names the SHA-256 of the file CI last checked; a
//                                different one than the entry's is a new file. versions.json is only used when its
//                                signature checks out with keys/catalog-keys.json; otherwise these apps wait a week.
//   every other source           the version the source gives, read as a Mac reads it (resolveDownload): newer than the
//                                entry's (compareVersions, so 25.2 is 25.2.0 and 1+204 is 1-204) is a new version. An
//                                older one (a feed that lags behind) is not.
//   no version to compare        a source that gives none, or an extract or page app that versions.json does not list:
//                                the download is hashed here (never opened or parsed) and compared with the entry's
//                                SHA-256, within a time budget.
// A source that does not answer is left for next week, never a reason to open the file anyway.
//
// Three steps, each its own job:
//   plan     Linux, read-only token: the list above, at most MAX_APPS apps (the ones read longest ago first), in groups
//            of 8. Nothing is planned while the pull request of an earlier run (branch BRANCH) is still open: finish
//            that one first. A branch left behind without an open pull request is replaced by the next one.
//   analyse  macOS, no token in its environment and no secrets: node tools/verify.ts --install --mdm per group, the
//            same check and install test as for a new recipe. It opens and installs vendor files, so nothing of it is
//            trusted.
//   open-pr  Linux, the only step that may write: every file from analyse goes through checkMdmEntry against the recipe
//            on the default branch and is written again from the checked entry. An entry that did not get analysed, or
//            whose install test did not finish, keeps the facts it had. One commit through the API, one pull request.
//
// Usage: node tools/mdm-refresh.ts plan --out plan.json [--ids "a b"] [--include-pending] [--repo <owner/name>] [--versions <versions.json>]
//        node tools/mdm-refresh.ts open-pr --plan plan.json --dir <analyse output> [--repo <owner/name> --base main | --dry-run]
import { appendFileSync, existsSync, lstatSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { parse } from "yaml";
import { checkMdmEntry, readEntry, type MdmEntry } from "./mdm.ts";
import { checkRecipe, compareVersions, type Recipe } from "./recipe.ts";

const ROOT = resolve(import.meta.dirname, "..");
/** At most this many apps per run, 6 macOS jobs of 8: the rest waits a week, the longest waiting first. */
export const MAX_APPS = 48;
export const GROUP_SIZE = 8;
/** The one branch of this job: while a pull request from it is open, a next run plans nothing. */
export const BRANCH = "mdm/refresh";
/** How long plan may spend hashing downloads in all. */
const HASH_BUDGET = 15 * 60_000;
/** At most this many sources are asked at the same time. */
const PARALLEL = 8;
const ID_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
const VERSION_RE = /^[A-Za-z0-9][A-Za-z0-9._+() -]{0,59}$/;
const SHA_RE = /^[0-9a-f]{64}$/;
const MAX_FILE = 200_000;
const PR_BODY_MAX = 60_000;

export type Resolve = (r: Recipe) => Promise<{ url: string; version: string | null }>;
export type Hash = (url: string) => Promise<string>;

export interface Todo {
  id: string;
  /** Why it is analysed again, for the run summary: from the checked entry and a checked version only. */
  why: string;
}
export interface RefreshPlan {
  todo: Todo[];
  /** Apps that may have something new but were not planned this time, and why. */
  waiting: { id: string; why: string }[];
  /** How many apps were found up to date. */
  current: number;
}

export interface PlanOptions {
  resolve: Resolve;
  hash: Hash;
  /** The entries of the signed versions.json by id (sha256 only), or null when it could not be used. */
  versions: Map<string, string> | null;
  /** Also recipes without analysed facts: no mdm/<id>.json, "pending", "failed" or a file that does not pass the check. */
  includePending?: boolean;
  /** Only these recipes, each analysed again whatever its sources say. */
  ids?: string[];
  max?: number;
  hashBudget?: number;
  now?: () => number;
  warn?: (m: string) => void;
}

const isExtractOrPage = (r: Recipe) => typeof r.install.version_from === "object" && (r.install.version_from.type === "extract" || r.install.version_from.type === "page");
const oneLine = (s: string) => s.replace(/[\r\n]+/g, " ").slice(0, 300);

/** The checked entry of a recipe, or why there is none that counts as analysed. */
function current(r: Recipe, read: (id: string) => unknown): { entry: MdmEntry } | { why: string } {
  let raw: unknown;
  try {
    raw = read(r.id);
  } catch {
    return { why: "its mdm file cannot be read" };
  }
  if (raw === undefined) return { why: "it has no MDM facts yet" };
  try {
    const entry = checkMdmEntry(raw, r);
    if (entry.status === "pending") return { why: "its MDM facts are pending" };
    if (entry.status === "failed") return { why: `its last analysis failed (${entry.reason})` };
    return { entry };
  } catch {
    return { why: "its mdm file does not pass the check" };
  }
}

/**
 * Which apps to analyse again. Never throws over one app: a source that fails is a warning and the app waits a week.
 * Each source is asked once; downloads are only hashed, one at a time, until the budget is spent.
 */
export async function planRefresh(recipes: Recipe[], read: (id: string) => unknown, o: PlanOptions): Promise<RefreshPlan> {
  const now = o.now ?? Date.now;
  const warn = o.warn ?? (() => {});
  const max = o.max ?? MAX_APPS;
  const out: RefreshPlan = { todo: [], waiting: [], current: 0 };
  const due: (Todo & { at: string })[] = [];
  const toHash: { r: Recipe; entry: MdmEntry; url: string; why: string }[] = [];

  const wanted = o.ids ? new Set(o.ids) : null;
  if (wanted) for (const id of wanted) if (!recipes.some((r) => r.id === id)) warn(`${id}: no such recipe`);
  const list = [...recipes].filter((r) => !wanted || wanted.has(r.id)).sort((a, b) => (a.id < b.id ? -1 : 1));

  const checkOne = async (r: Recipe) => {
    const c = current(r, read);
    if (wanted) return void due.push({ id: r.id, why: "asked for by hand", at: "" });
    if ("why" in c) {
      // Never analysed: first in line when they are included at all.
      if (o.includePending) due.push({ id: r.id, why: c.why, at: "" });
      return;
    }
    const a = c.entry.analysed!;
    if (isExtractOrPage(r)) {
      if (o.versions === null) return void out.waiting.push({ id: r.id, why: "versions.json could not be used" });
      const sha = o.versions.get(r.id);
      if (sha !== undefined) {
        if (sha === a.source_sha256) out.current++;
        else due.push({ id: r.id, why: `versions.json names another file than the one read for ${a.version ?? "?"}`, at: a.at });
        return;
      }
    }
    let found: { url: string; version: string | null };
    try {
      found = await Promise.race([o.resolve(r), new Promise<never>((_, no) => setTimeout(() => no(new Error("the source did not answer in 60 seconds")), 60_000).unref())]);
    } catch (e) {
      warn(`${r.id}: ${oneLine((e as Error).message)}; its MDM facts are looked at again next week`);
      return void out.waiting.push({ id: r.id, why: "its source did not answer" });
    }
    if (found.version !== null && !isExtractOrPage(r)) {
      if (!VERSION_RE.test(found.version)) return void out.waiting.push({ id: r.id, why: "its source gives a version that is not valid" });
      if (a.version !== null && compareVersions(found.version, a.version) > 0) due.push({ id: r.id, why: `version ${found.version}, read was ${a.version}`, at: a.at });
      else if (a.version !== null) out.current++;
      else toHash.push({ r, entry: c.entry, url: found.url, why: `version ${found.version}` });
      return;
    }
    toHash.push({ r, entry: c.entry, url: found.url, why: isExtractOrPage(r) ? "versions.json does not list it" : "its source gives no version" });
  };

  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(PARALLEL, list.length) }, async () => {
      while (next < list.length) await checkOne(list[next++]!);
    }),
  );

  const until = now() + (o.hashBudget ?? HASH_BUDGET);
  for (const { r, entry, url, why } of toHash.sort((a, b) => (a.r.id < b.r.id ? -1 : 1))) {
    if (now() >= until) {
      out.waiting.push({ id: r.id, why: `${why}, and there was no time left to hash its download` });
      continue;
    }
    try {
      const sha = await o.hash(url);
      if (!SHA_RE.test(sha)) throw new Error("not a SHA-256");
      if (sha === entry.analysed!.source_sha256) out.current++;
      else due.push({ id: r.id, why: `${why}; the download is another file than the one read for ${entry.analysed!.version ?? "?"}`, at: entry.analysed!.at });
    } catch (e) {
      warn(`${r.id}: ${oneLine((e as Error).message)}; its MDM facts are looked at again next week`);
      out.waiting.push({ id: r.id, why: "its download could not be hashed" });
    }
  }

  // Never analysed first (at ""), then the facts read longest ago; ties by id, so the order is the same every run.
  due.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : a.id < b.id ? -1 : 1));
  for (const d of due) {
    if (out.todo.length < max) out.todo.push({ id: d.id, why: d.why });
    else out.waiting.push({ id: d.id, why: `${d.why}; more than ${max} apps this week` });
  }
  out.waiting.sort((a, b) => (a.id < b.id ? -1 : 1));
  return out;
}

/** The todo list in groups of GROUP_SIZE, as the workflow's matrix: [{group: 1, ids: "a b c"}, ...]. */
export function groups(todo: { id: string }[], size = GROUP_SIZE): { group: number; ids: string }[] {
  const out: { group: number; ids: string }[] = [];
  for (let i = 0; i < todo.length; i += size) out.push({ group: i / size + 1, ids: todo.slice(i, i + size).map((t) => t.id).join(" ") });
  return out;
}

/** The ids of a plan that crossed a job boundary: only ids of existing recipes, each once. */
export function planIds(raw: unknown, recipes: Map<string, Recipe>): string[] {
  const todo = typeof raw === "object" && raw !== null && Array.isArray((raw as { todo?: unknown }).todo) ? (raw as { todo: unknown[] }).todo : [];
  const ids: string[] = [];
  for (const t of todo) {
    const id = typeof t === "object" && t !== null ? (t as { id?: unknown }).id : undefined;
    if (typeof id === "string" && ID_RE.test(id) && recipes.has(id) && !ids.includes(id)) ids.push(id);
  }
  return ids;
}

/** The fields that say what an app needs, in the order a reviewer reads them. */
const FACTS = ["code", "helpers", "declared_privacy", "system_extensions", "kernel_extensions", "background_items", "notifications"] as const;

export interface Change {
  id: string;
  from: string | null;
  to: string | null;
  /** The facts that differ from the entry on the default branch; empty when only the version and file did. */
  changed: string[];
  /** The entry before had no analysed facts. */
  first: boolean;
}
export interface Collected {
  files: Map<string, Buffer>;
  changes: Change[];
  /** Apps whose facts stay as they are, and why. */
  kept: { id: string; why: string }[];
  /** Files in the output that no planned app explains; they are ignored. */
  unexpected: string[];
}

/**
 * Reads the analyse output (one <id>.json per app, from any number of groups in one folder) for the planned ids. Every
 * file is untrusted: it must be a regular file of limited size whose entry passes checkMdmEntry as "analysed" for the
 * recipe on the default branch; what is committed is that checked entry, written again. An analysed entry is never
 * replaced by a failed one, by one whose install test did not finish while the old one had it, or by the same file read
 * again. Advice a person added to the old entry is kept.
 */
export function collect(dir: string, ids: string[], recipes: Map<string, Recipe>, read: (id: string) => unknown): Collected {
  const out: Collected = { files: new Map(), changes: [], kept: [], unexpected: [] };
  const names = existsSync(dir) ? readdirSync(dir) : [];
  out.unexpected = names.filter((n) => !ids.some((id) => n === `${id}.json`)).sort();
  for (const id of ids) {
    const r = recipes.get(id)!;
    const keep = (why: string) => void out.kept.push({ id, why });
    const file = join(dir, `${id}.json`);
    let entry: MdmEntry;
    try {
      const st = lstatSync(file);
      if (!st.isFile() || st.size > MAX_FILE) throw new Error();
    } catch {
      keep("the macOS run wrote no facts for it");
      continue;
    }
    try {
      entry = checkMdmEntry(JSON.parse(readFileSync(file, "utf8")), r);
    } catch {
      keep("the facts from the macOS run do not pass the check");
      continue;
    }
    if (entry.status !== "analysed") {
      keep(entry.status === "failed" ? `the analysis failed (${entry.reason})` : "the macOS run did not analyse it");
      continue;
    }
    const c = current(r, read);
    const old = "entry" in c ? c.entry : null;
    if (old) {
      if (old.analysed!.method === "install" && entry.analysed!.method !== "install") {
        keep("the install test did not finish, and the facts it found before would be lost");
        continue;
      }
      // The same file read again only counts when it says something new (after a change to inspect(), say).
      if (old.analysed!.source_sha256 !== null && old.analysed!.source_sha256 === entry.analysed!.source_sha256 && FACTS.every((k) => isDeepStrictEqual(old[k], entry[k]))) {
        keep("the same file says the same as before");
        continue;
      }
      // Advice is written by a person, never by inspect(): it stays.
      entry.advice = old.advice;
    }
    out.files.set(`mdm/${id}.json`, Buffer.from(JSON.stringify(entry, null, 2) + "\n"));
    out.changes.push({
      id,
      from: old?.analysed!.version ?? null,
      to: entry.analysed!.version,
      changed: old ? FACTS.filter((k) => !isDeepStrictEqual(old[k], entry[k])) : [],
      first: !old,
    });
  }
  return out;
}

const LABELS: Record<(typeof FACTS)[number], string> = {
  code: "designated requirement",
  helpers: "helpers",
  declared_privacy: "privacy permissions",
  system_extensions: "system extensions",
  kernel_extensions: "kernel extensions",
  background_items: "background items",
  notifications: "notifications",
};

/** The pull request text. Everything in it comes from checked entries (ids, versions) and fixed text. */
export function prBody(c: Collected, runUrl: string): string {
  const v = (s: string | null) => (s === null ? "?" : `\`${s}\``);
  const changed = c.changes.filter((x) => x.first || x.changed.length);
  const lines = [
    `The weekly re-analysis of the MDM facts${runUrl ? ` ([run log](${runUrl}))` : ""}: every app below got a new version or file since its facts were read, and was downloaded, checked and installed again on a throwaway macOS runner (\`tools/verify.ts --install --mdm\`). Each file passed \`checkMdmEntry\` against its recipe and was written again from the checked entry.`,
    "",
    changed.length
      ? `**Look at the ${changed.length} app${changed.length === 1 ? "" : "s"} whose facts changed:** an administrator may have to change a profile for them.`
      : "**No facts changed:** only the version and the file that was read are new.",
    "",
    "| App | Version | Facts that changed |",
    "| --- | --- | --- |",
    ...c.changes.map((x) => `| \`${x.id}\` | ${x.first ? "first analysis" : `${v(x.from)} → `}${v(x.to)} | ${x.first ? "all (new)" : x.changed.map((k) => LABELS[k as keyof typeof LABELS]).join(", ") || "none"} |`),
    "",
  ];
  if (c.kept.length) {
    lines.push("### Facts kept as they were", "", ...c.kept.map((k) => `- \`${k.id}\`: ${k.why}`), "");
  }
  lines.push(
    "Merging this makes a new catalog release: `mdm.json` shares its sequence with `recipes.json`.",
    "",
    `A pull request opened by a workflow does not start the other workflows. To run the checks, close and reopen it, or push to the branch. While this pull request is open, the next weekly run plans nothing.`,
  );
  const body = lines.join("\n") + "\n";
  return body.length > PR_BODY_MAX ? body.slice(0, PR_BODY_MAX - 20) + "\n\n(cut short)\n" : body;
}

// ---------------------------------------------------------------------------------------------------------------

function loadRecipes(): Recipe[] {
  return readdirSync(join(ROOT, "recipes"))
    .filter((f) => f.endsWith(".yaml"))
    .sort()
    .map((f) => checkRecipe(f, parse(readFileSync(join(ROOT, "recipes", f), "utf8"))));
}
const arg = (a: string[], k: string): string => {
  const i = a.indexOf(k);
  return i >= 0 ? (a[i + 1] ?? "") : "";
};
const summary = (text: string) => {
  console.log(text);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, text + "\n");
};
const warnLine = (m: string) => console.log(`${process.env.GITHUB_ACTIONS ? "::warning::" : "warning: "}${oneLine(m)}`);
const REPO_RE = /^[\w.-]+\/[\w.-]+$/;
const github = (repo: string, token: string) => async (method: string, path: string, body?: unknown, okStatus: number[] = []) => {
  const res = await fetch(`https://api.github.com/repos/${repo}${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!res.ok && !okStatus.includes(res.status)) throw new Error(`${method} ${path}: HTTP ${res.status} ${await res.text()}`);
  return res.status === 204 ? null : ((await res.json().catch(() => null)) as any);
};

/** The URL of an open pull request from BRANCH, or null. */
async function openPr(api: ReturnType<typeof github>, repo: string): Promise<string | null> {
  const prs = (await api("GET", `/pulls?state=open&head=${encodeURIComponent(`${repo.split("/")[0]}:${BRANCH}`)}`)) as { html_url?: string }[];
  return Array.isArray(prs) && prs[0] ? String(prs[0].html_url ?? "open") : null;
}

/** The signed versions.json as id → sha256, or null when it is missing or its signature does not check out. */
async function signedVersions(file: string): Promise<Map<string, string> | null> {
  if (!file || !existsSync(file) || !existsSync(`${file}.sig`)) return null;
  const { loadKeys, signatureFailures } = await import("./signature.ts");
  const data = readFileSync(file);
  const why = signatureFailures(data, readFileSync(`${file}.sig`, "utf8"), loadKeys());
  if (why.length) {
    warnLine(`versions.json is not used: ${why.join("; ")}`);
    return null;
  }
  const doc = JSON.parse(data.toString("utf8")) as { versions?: unknown };
  const map = new Map<string, string>();
  for (const e of Array.isArray(doc.versions) ? doc.versions : []) {
    if (typeof e?.id === "string" && ID_RE.test(e.id) && typeof e.sha256 === "string" && SHA_RE.test(e.sha256)) map.set(e.id, e.sha256);
  }
  return map;
}

async function mainPlan(a: string[]): Promise<void> {
  const out = arg(a, "--out");
  if (!out) throw new Error("plan needs --out");
  const idsArg = arg(a, "--ids").trim();
  if (idsArg && !idsArg.split(/\s+/).every((id) => ID_RE.test(id))) throw new Error("--ids: recipe ids separated by spaces");
  const repo = arg(a, "--repo");
  const write = (p: object) => {
    writeFileSync(out, JSON.stringify(p, null, 2) + "\n");
    if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `groups=${JSON.stringify(groups((p as RefreshPlan).todo))}\n`);
  };
  if (repo) {
    const token = process.env.GITHUB_TOKEN;
    if (!token || !REPO_RE.test(repo)) throw new Error("--repo needs owner/name and GITHUB_TOKEN");
    const open = await openPr(github(repo, token), repo);
    if (open) {
      write({ todo: [], waiting: [], current: 0 });
      warnLine(`the MDM pull request of an earlier run is still open (${open}): nothing is analysed until it is merged or closed`);
      return;
    }
  }
  const { resolveDownload } = await import("./verify.ts");
  const { sha256Of } = await import("./versions.ts");
  const p = await planRefresh(loadRecipes(), (id) => readEntry(join(ROOT, "mdm"), id), {
    resolve: (r) => resolveDownload(r),
    hash: async (url) => (await sha256Of(url, undefined)).sha256,
    versions: await signedVersions(arg(a, "--versions")),
    includePending: a.includes("--include-pending"),
    ...(idsArg ? { ids: idsArg.split(/\s+/) } : {}),
    warn: warnLine,
  });
  write(p);
  summary(`## MDM facts\n\n${p.todo.length} to analyse again, ${p.current} up to date, ${p.waiting.length} waiting.\n`);
  for (const t of p.todo) summary(`- \`${t.id}\`: ${oneLine(t.why)}`);
  // Waiting, by reason: one line per reason, not one per app.
  const byWhy = new Map<string, string[]>();
  for (const w of p.waiting) byWhy.set(w.why.replace(/^.*; more than/, "more than"), [...(byWhy.get(w.why.replace(/^.*; more than/, "more than")) ?? []), w.id]);
  for (const [why, ids] of byWhy) summary(`- Waiting, ${oneLine(why)}: ${ids.length} (${ids.slice(0, 20).join(", ")}${ids.length > 20 ? ", ..." : ""})`);
}

async function mainOpenPr(a: string[]): Promise<void> {
  const dry = a.includes("--dry-run");
  const repo = arg(a, "--repo");
  const base = arg(a, "--base") || "main";
  const token = process.env.GITHUB_TOKEN;
  if (!dry && (!token || !REPO_RE.test(repo))) throw new Error("open-pr needs --dry-run, or --repo with GITHUB_TOKEN");
  const recipes = new Map(loadRecipes().map((r) => [r.id, r]));
  const ids = planIds(JSON.parse(readFileSync(arg(a, "--plan"), "utf8")), recipes);
  const c = collect(arg(a, "--dir"), ids, recipes, (id) => readEntry(join(ROOT, "mdm"), id));
  if (c.unexpected.length) warnLine(`ignored files in the macOS output: ${c.unexpected.slice(0, 10).join(", ")}`);
  for (const k of c.kept) summary(`- \`${k.id}\`: kept, ${k.why}`);
  for (const x of c.changes) summary(`- \`${x.id}\`: ${x.from ?? "new"} → ${x.to ?? "?"}${x.changed.length ? ` (${x.changed.join(", ")})` : ""}`);
  if (!c.files.size) {
    summary("Nothing to change, so there is no pull request.");
    return;
  }
  const body = prBody(c, process.env.RUN_URL ?? "");
  if (dry) {
    console.log([...c.files.keys()].join("\n"));
    console.log(body);
    return;
  }
  const api = github(repo, token!);
  const open = await openPr(api, repo);
  if (open) throw new Error(`the MDM pull request of an earlier run is still open: ${open}`);
  // One commit through the API: GitHub signs it, and nothing from the macOS run is checked out or run.
  const head = (await api("GET", `/git/ref/heads/${encodeURIComponent(base)}`)).object.sha as string;
  const baseTree = (await api("GET", `/git/commits/${head}`)).tree.sha as string;
  const tree = [];
  for (const [path, data] of c.files) {
    const blob = await api("POST", "/git/blobs", { content: data.toString("base64"), encoding: "base64" });
    tree.push({ path, mode: "100644", type: "blob", sha: blob.sha });
  }
  const newTree = await api("POST", "/git/trees", { base_tree: baseTree, tree });
  const n = c.changes.length;
  const commit = await api("POST", "/git/commits", {
    message: `MDM facts: re-analysed ${n} app${n === 1 ? "" : "s"} with a new version\n\n${c.changes.map((x) => x.id).join(", ")}.\n\nRead again by the weekly MDM job on a throwaway macOS runner; every entry passed checkMdmEntry.`,
    tree: newTree.sha,
    parents: [head],
  });
  // A branch left by a merged or closed pull request, or by a run that stopped before opening one, is replaced.
  if ((await api("GET", `/git/ref/heads/${encodeURIComponent(BRANCH)}`, undefined, [404]))?.object?.sha) await api("PATCH", `/git/refs/heads/${BRANCH}`, { sha: commit.sha, force: true });
  else await api("POST", "/git/refs", { ref: `refs/heads/${BRANCH}`, sha: commit.sha });
  const pr = await api("POST", "/pulls", { title: `MDM facts: ${n} app${n === 1 ? "" : "s"} with a new version`, head: BRANCH, base, body, maintainer_can_modify: true });
  summary(`Pull request: ${pr.html_url}`);
}

if (import.meta.main) {
  const [step, ...a] = process.argv.slice(2);
  if (step === "plan") await mainPlan(a);
  else if (step === "open-pr") await mainOpenPr(a);
  else throw new Error("usage: node tools/mdm-refresh.ts plan | open-pr");
}
