// Merges the recipe pull requests the maintainers and their own agent made, so that a decision a maintainer already took
// does not wait for a second click (.github/workflows/merge-recipes.yml, README "What merges by itself").
//
// The catalog decides what is installed as root on Macs, so this file says what may merge, never what may not: a file, a
// finding, a person or an answer of GitHub it does not know leaves the pull request to a maintainer.
//
//   skip    not for this tool: a draft, another base, a fork, another author, the label "hold", or a pull request that
//           also changes something other than app files. Says nothing.
//   wait    a check still runs, or GitHub does not know yet. Looked at again in the next run.
//   person  a recipe pull request with a point a maintainer must decide. Says so once on the pull request.
//   merge   approved and merged, exactly the commit that was checked.
//
// What it does not trust:
//   - The author of a commit. Anyone can write any name in a commit; who pushed is what GitHub itself recorded
//     (the repository's activity), and that is what counts.
//   - The name of a check. A run counts by its workflow file, its commit, its branch and its pull request.
//   - The report of the recipe check alone. It is made on a machine that ran vendor installers, so it can add a point
//     for a person but never take one away: what follows from the recipe itself is worked out again here.
//
// Nothing of a pull request is checked out or run: its recipes are read as data, by blob, with main's own checkRecipe.
//
// Usage: node tools/merge-recipes.ts [--pr <number>]
//   GITHUB_TOKEN  reads. MERGE_TOKEN approves, merges and comments; without it, or unless AUTO_MERGE is "on", the run
//   only says what it would do.
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "yaml";
import { readCask } from "./homebrew.ts";
import { caskMismatch } from "./import-local.ts";
import { checkRecipe, type Recipe } from "./recipe.ts";
import { labelTeam, ownPath, siteOf } from "./verify.ts";

/** Whose pull requests merge by themselves, by GitHub's account number: a name can be given up and taken by another. */
export const TRUSTED: ReadonlyMap<number, string> = new Map([
  [46133533, "basdeg"],
  [364882968, "agent-basdegruijter"],
]);
/** Who can take back a "hold": the maintainers, not their agent. */
export const MAINTAINERS: ReadonlySet<number> = new Set([46133533]);
/** This repository's workflows. The recipe check adds rendered icons to a pull request's branch, and only that is taken from it. */
export const ACTIONS_BOT = 41898282;
export const HOLD = "hold";
export const BASE = "main";
/** A recipe check older than this says too little about what the vendor serves now, for example after a long time as a draft. */
export const MAX_CHECK_AGE_DAYS = 7;
const MAX_FILES = 300;
const MARKER = "<!-- merge-recipes -->";

const ID = "[a-z0-9][a-z0-9-]{0,39}";
const RECIPE_RE = new RegExp(`^recipes/(${ID})\\.yaml$`);
const DECISION_RE = new RegExp(`^(declined|deprecated)/(${ID})\\.yaml$`);
const ICON_RE = new RegExp(`^icons/(${ID})-(?:512|128)\\.avif$`);
const MDM_RE = new RegExp(`^mdm/(${ID})\\.json$`);
/** The folders of app files; a pull request with anything else is not a recipe pull request. */
const APP_FILE = (f: string): boolean => [RECIPE_RE, DECISION_RE, ICON_RE, MDM_RE].some((re) => re.test(f));

/** What may change in a recipe that is already in the catalog. Any other field says which app it is, or whose. */
const MAY_CHANGE: readonly string[] = ["description", "category", "version_key", "version_number", "version_build", "min_macos", "min_update_frequency", "info", "install", "uninstall", "aliases", "sources"];

type Json = any;
export type Api = (method: string, path: string, body?: unknown) => Promise<Json>;
export interface Checked {
  id: string;
  url: string | null;
  install: string;
  failures: string[];
  flags: string[];
}
export interface Deps {
  api: Api;
  /** The reports of a recipe check: every result of the run's recipe-check-* artifacts. */
  reports: (runId: number) => Promise<Checked[]>;
  cask: (token: string) => Promise<Record<string, unknown> | null>;
  team: (label: string) => Promise<string | null>;
  now: Date;
  sleep: (ms: number) => Promise<void>;
}
export type Verdict = { do: "skip" | "wait" | "person" | "merge"; sha?: string; reasons: string[] };

/** Hosts where the first part of the path, not the host, says whose files they are, and how many parts that takes. */
const PATH_HOSTS: readonly (readonly [RegExp, number])[] = [
  [/^(github\.com|raw\.githubusercontent\.com)$/, 2],
  [/^(gitlab\.com|bitbucket\.org|codeberg\.org)$/, 2],
  [/^s3([.-][a-z0-9-]+)*\.amazonaws\.com$/, 1],
  [/^storage\.googleapis\.com$/, 1],
  [/^f\d+\.backblazeb2\.com$/, 2],
];
/** Hosts that serve everyone's files under names that say nothing about whose they are. */
const ANYONES = /^(release-assets|objects|codeload)\.githubusercontent\.com$|^codeload\.github\.com$|(^|\.)(dropbox\.com|dropboxusercontent\.com|drive\.google\.com|googleusercontent\.com|sourceforge\.net)$/;

/** Whose files a link points at: the host, with the owner's part of the path on a shared one. Null when that cannot be said. */
export function place(url: string): string | null {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  const host = u.hostname.toLowerCase();
  if (ANYONES.test(host)) return null;
  const n = PATH_HOSTS.find(([re]) => re.test(host))?.[1] ?? 0;
  const parts = u.pathname.split("/").filter(Boolean).slice(0, n);
  return parts.length < n ? null : [host, ...parts].join("/").toLowerCase();
}

/** Every place `install` names: its links and its GitHub repository. An unknown place is the link itself. */
export function places(install: Recipe["install"]): Set<string> {
  const out = new Set<string>();
  const walk = (v: unknown): void => {
    if (typeof v === "string" && /^https?:/i.test(v)) out.add(place(v) ?? v);
    else if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === "object") Object.values(v).forEach(walk);
  };
  walk(install);
  if (install.version_from.type === "github") out.add(`github.com/${install.version_from.repo}`.toLowerCase());
  return out;
}

/**
 * Why nothing shows that the file at `url` is the vendor's, or null when something does: the download is on the
 * homepage's own site, or a source outside this pull request knows it. That is Installomator, when its label expects the
 * recipe's Team ID, or Homebrew, when the cask downloads from the same place.
 */
export async function unknownDownload(r: Recipe, url: string, d: Pick<Deps, "cask" | "team">): Promise<string | null> {
  const from = r.install.version_from;
  const at = from.type === "github" ? `github.com/${from.repo}`.toLowerCase() : place(url);
  const home = new URL(r.homepage).hostname.toLowerCase();
  const sharedHome = PATH_HOSTS.some(([re]) => re.test(home)) || ANYONES.test(home);
  if (at !== null && at === place(r.homepage)) return null;
  if (from.type !== "github" && at !== null && !at.includes("/") && !sharedHome && siteOf(at) === siteOf(home)) return null;
  if (r.sources.installomator && (await d.team(r.sources.installomator)) === r.team_id) return null;
  if (at !== null && r.sources.homebrew) {
    const cask = await d.cask(r.sources.homebrew);
    if (cask && typeof cask.url === "string" && place(cask.url) === at && caskMismatch(cask, r.bundle_id) === null) return null;
  }
  return `the download comes from ${at ?? new URL(url).hostname}, not from the site of the homepage (${home}), and neither Installomator nor Homebrew confirms it`;
}

/** The points of one recipe that a maintainer decides, from the recipe itself, the one on main and the check's result. */
export async function recipePoints(r: Recipe, old: Recipe | null, c: Checked, d: Pick<Deps, "cask" | "team">): Promise<string[]> {
  const out: string[] = [];
  if (old) {
    const keys = [...new Set([...Object.keys(old), ...Object.keys(r)])] as (keyof Recipe)[];
    const changed = keys.filter((k) => JSON.stringify(old[k]) !== JSON.stringify(r[k]) && !MAY_CHANGE.includes(k));
    if (changed.length) out.push(`changes ${changed.join(", ")} of an app that is already in the catalog`);
    const known = places(old.install);
    const added = [...places(r.install)].filter((p) => !known.has(p));
    if (added.length) out.push(`reads from a new place: ${added.join(", ")}`);
  }
  for (const p of [...(r.uninstall?.remove ?? []), ...(r.uninstall?.remove_user_data ?? [])]) {
    if (!ownPath(r, p)) out.push(`uninstall path does not look like this app's own: ${p}`);
  }
  if (c.failures.length || c.install !== "passed") out.push("did not pass the recipe check with its install test");
  if (!c.url) out.push("the recipe check names no download");
  else if (!old) {
    // An app in the catalog keeps its Team ID and the places it reads from (above), which a maintainer saw before.
    const why = await unknownDownload(r, c.url, d);
    if (why) out.push(why);
  }
  for (const f of c.flags) {
    // The three that are worked out again above. Every other point, also one added to the check later, is for a person.
    if (f === "new recipe" || /^changed: [a-z_]+(, [a-z_]+)*$/.test(f) || /^download comes from \S+, the homepage is \S+$/.test(f)) continue;
    if (!out.includes(f)) out.push(f);
  }
  return out;
}

async function pages(api: Api, path: string, max = 10): Promise<Json[]> {
  const out: Json[] = [];
  for (let p = 1; p <= max; p++) {
    const list = await api("GET", `${path}${path.includes("?") ? "&" : "?"}per_page=100&page=${p}`);
    if (!Array.isArray(list)) throw new Error(`${path}: not a list`);
    out.push(...list);
    if (list.length < 100) return out;
  }
  throw new Error(`${path}: more than ${max * 100} entries`);
}

/** Who pushed the branch's commits, as GitHub recorded it: why that is not all trusted, or null. */
async function pushes(api: Api, branch: string, sha: string): Promise<{ wait?: string; person?: string } | null> {
  const all = await api("GET", `/activity?ref=${encodeURIComponent(`refs/heads/${branch}`)}&per_page=100`);
  if (!Array.isArray(all) || all[0]?.after !== sha) return { wait: "GitHub has not recorded the last push yet" };
  const start = all.findIndex((a) => a.activity_type === "branch_creation");
  if (start < 0) return { person: "GitHub's record of who pushed this branch does not go back to its start" };
  for (const a of all.slice(0, start + 1)) {
    if (TRUSTED.has(a.actor?.id)) continue;
    if (a.actor?.id !== ACTIONS_BOT || a.activity_type !== "push") return { person: `${a.actor?.login ?? "someone unknown"} pushed to this branch` };
    const diff = await api("GET", `/compare/${a.before}...${a.after}`);
    const files: Json[] = diff?.files ?? [];
    if (diff?.status !== "ahead" || !files.length || files.length >= 300 || !files.every((f) => ICON_RE.test(f.filename) && f.status === "added")) {
      return { person: "a workflow pushed more than new icons to this branch" };
    }
  }
  return null;
}

/** The run of `workflow` for exactly this commit of exactly this pull request, the newest; or why there is none to go by. */
async function run(api: Api, workflow: string, pr: Json, rebased: number): Promise<{ run?: Json; wait?: string; person?: string }> {
  const list = await api("GET", `/actions/workflows/${workflow}/runs?event=pull_request&head_sha=${pr.head.sha}&per_page=100`);
  const runs: Json[] = (list?.workflow_runs ?? []).filter(
    (r: Json) =>
      r.path === `.github/workflows/${workflow}` &&
      r.event === "pull_request" &&
      r.head_sha === pr.head.sha &&
      r.head_branch === pr.head.ref &&
      r.head_repository?.full_name === pr.base.repo.full_name &&
      r.pull_requests?.length === 1 &&
      r.pull_requests[0].number === pr.number &&
      r.pull_requests[0].base?.ref === BASE,
  );
  const last = runs.sort((a, b) => b.id - a.id)[0];
  if (!last) return { person: `${workflow} did not run on the last commit (push again to start it)` };
  // created_at, not run_started_at: running an old run again keeps the base it was made for.
  if (!(Date.parse(last.created_at) > rebased)) return { person: `${workflow} ran before the base of this pull request was changed (push again to start it)` };
  if (last.status !== "completed") return { wait: `${workflow} still runs` };
  if (last.conclusion !== "success") return { person: `${workflow} ended ${last.conclusion}` };
  return { run: last };
}

/** What to do with one open pull request. Reads only. */
export async function judge(number: number, d: Deps): Promise<Verdict> {
  const { api } = d;
  const pr = await api("GET", `/pulls/${number}`);
  const skip = (why: string): Verdict => ({ do: "skip", reasons: [why] });
  const repo = pr.base?.repo?.full_name;
  if (pr.state !== "open") return skip("not open");
  if (pr.draft !== false) return skip("a draft");
  if (pr.base.ref !== BASE) return skip(`goes to ${pr.base.ref}, not to ${BASE}`);
  if (!repo || pr.head?.repo?.full_name !== repo) return skip("comes from a fork");
  if (!TRUSTED.has(pr.user?.id)) return skip(`made by ${pr.user?.login}`);
  if ((pr.labels ?? []).some((l: Json) => l.name === HOLD)) return skip(`has the label "${HOLD}"`);

  const files = pr.changed_files > MAX_FILES ? null : await pages(api, `/pulls/${number}/files`);
  if (!files || files.length !== pr.changed_files || !files.length) return skip("too many files, or none");
  const strange = files.filter((f) => !APP_FILE(f.filename) || (f.previous_filename && !APP_FILE(f.previous_filename)));
  // A recipe with a finding to accept is still a recipe pull request, so that one gets its reason; the rest is other work.
  if (strange.some((f) => !f.filename.startsWith("accepted/"))) return skip(`also changes ${strange.find((f) => !f.filename.startsWith("accepted/"))!.filename}`);

  const person: string[] = strange.map((f) => `${f.filename}: only a maintainer accepts a finding`);
  const wait: string[] = [];
  const take = (x: { wait?: string; person?: string } | null) => {
    if (x?.wait) wait.push(x.wait);
    if (x?.person) person.push(x.person);
  };

  // Its history on GitHub.
  const events = await pages(api, `/issues/${number}/events`);
  const rebased = Math.max(0, ...events.filter((e) => e.event === "base_ref_changed").map((e) => Date.parse(e.created_at)));
  const unheld = events.filter((e) => e.event === "unlabeled" && e.label?.name === HOLD).at(-1);
  if (unheld && !MAINTAINERS.has(unheld.actor?.id)) person.push(`the label "${HOLD}" was taken off by ${unheld.actor?.login ?? "someone"}, not by a maintainer`);
  // Another pull request of the same commit, open or closed, could have had its checks from another base.
  const same = await pages(api, `/pulls?state=all&head=${encodeURIComponent(`${repo.split("/")[0]}:${pr.head.ref}`)}`);
  if (same.some((p) => p.number !== number && p.head?.sha === pr.head.sha)) person.push("another pull request has the same commit");
  const last = new Map<number, string>();
  for (const r of await pages(api, `/pulls/${number}/reviews`)) if (r.state !== "COMMENTED") last.set(r.user?.id, r.state);
  if ([...last.values()].includes("CHANGES_REQUESTED")) person.push("a review asks for changes");
  take(await pushes(api, pr.head.ref, pr.head.sha));
  const commits = await pages(api, `/pulls/${number}/commits`);
  if (commits.length !== pr.commits) wait.push("GitHub does not list every commit yet");
  const strangers = new Set(commits.filter((c) => !TRUSTED.has(c.author?.id) && c.author?.id !== ACTIONS_BOT).map((c) => c.author?.login ?? c.commit?.author?.name ?? "unknown"));
  if (strangers.size) person.push(`has commits of ${[...strangers].join(", ")}`);
  for (const c of commits.filter((c) => c.author?.id === ACTIONS_BOT)) {
    const list: Json[] = (await api("GET", `/commits/${c.sha}`))?.files ?? [];
    if (!list.length || !list.every((f) => ICON_RE.test(f.filename))) person.push(`commit ${c.sha.slice(0, 7)} is a draft a workflow made, not one the agent went over`);
  }

  // Its files.
  for (const f of files) if (f.status !== "added" && f.status !== "modified") person.push(`${f.filename} is ${f.status}`);
  const recipes = files.filter((f) => RECIPE_RE.test(f.filename) && (f.status === "added" || f.status === "modified"));
  const ids = new Map<string, string>(recipes.map((f) => [RECIPE_RE.exec(f.filename)![1]!, f.status]));
  for (const f of files) {
    const icon = ICON_RE.exec(f.filename)?.[1];
    if (icon && !ids.has(icon)) person.push(`${f.filename} belongs to no recipe in this pull request`);
    const mdm = MDM_RE.exec(f.filename)?.[1];
    if (mdm && ids.get(mdm) !== "added") person.push(`${f.filename} is not of a new recipe in this pull request`);
    if (DECISION_RE.test(f.filename) && f.status === "modified") person.push(`${f.filename} changes an earlier decision`);
  }

  // Its checks, on this very commit.
  const quick = await run(api, "check.yml", pr, rebased);
  take(quick);
  const full = recipes.length ? await run(api, "recipes.yml", pr, rebased) : {};
  take(full);
  for (let p = 1, seen = 0; ; p++) {
    const list = await api("GET", `/commits/${pr.head.sha}/check-runs?per_page=100&page=${p}`);
    const runs: Json[] = list?.check_runs ?? [];
    seen += runs.length;
    for (const c of runs) {
      if (c.status !== "completed") wait.push(`${c.name} still runs`);
      else if (!["success", "skipped", "neutral"].includes(c.conclusion)) person.push(`the check ${c.name} ended ${c.conclusion}`);
    }
    if (!runs.length || seen >= list.total_count || p >= 10) break;
  }
  // GitHub works this out only when it is asked, and again after every merge into main: ask a few times, or a run would
  // merge one pull request and find all others unknown.
  let mergeable = pr.mergeable;
  for (let i = 0; i < 5 && mergeable === null && !wait.length && !person.length; i++) {
    await d.sleep(3_000);
    const again = await api("GET", `/pulls/${number}`);
    if (again.head?.sha !== pr.head.sha) return { do: "wait", reasons: ["a new push came in"] };
    mergeable = again.mergeable;
  }
  if (mergeable === false) person.push("has a conflict with main");
  else if (mergeable !== true) wait.push("GitHub does not know yet whether it can be merged");

  // Its recipes, against what the check found.
  if (full.run && !wait.length) {
    const age = (d.now.getTime() - Date.parse(full.run.run_started_at ?? full.run.created_at)) / 86_400_000;
    if (!(age <= MAX_CHECK_AGE_DAYS)) person.push(`its recipe check is more than ${MAX_CHECK_AGE_DAYS} days old (run it again)`);
    const results = await d.reports(full.run.id);
    const text = async (sha: string) => Buffer.from((await api("GET", `/git/blobs/${sha}`)).content, "base64").toString("utf8");
    for (const f of recipes) {
      const id = RECIPE_RE.exec(f.filename)![1]!;
      const mine = results.filter((x) => x.id === id);
      if (mine.length !== 1) {
        person.push(`\`${id}\`: the recipe check has no result for it`);
        continue;
      }
      let r: Recipe;
      let old: Recipe | null = null;
      try {
        r = checkRecipe(`${id}.yaml`, parse(await text(f.sha)));
        if (f.status === "modified") {
          const main = await api("GET", `/contents/${f.filename}?ref=${BASE}`);
          old = parse(await text(main.sha)) as Recipe;
        }
      } catch (e) {
        person.push(`\`${id}\`: ${(e as Error).message}`);
        continue;
      }
      for (const p of await recipePoints(r, old, mine[0]!, d)) person.push(`\`${id}\`: ${p}`);
    }
  }
  if (wait.length) return { do: "wait", reasons: [...new Set(wait)] };
  if (person.length) return { do: "person", sha: pr.head.sha, reasons: [...new Set(person)] };
  return { do: "merge", sha: pr.head.sha, reasons: [] };
}

/** Whether the last finished check of main failed. Then nothing merges: a second mistake on top of one hides the first. */
export async function mainIsBroken(api: Api): Promise<boolean> {
  const list = await api("GET", `/actions/workflows/check.yml/runs?branch=${BASE}&event=push&status=completed&per_page=1`);
  return list?.workflow_runs?.[0]?.conclusion !== "success";
}

const plain = (s: string): string => s.replace(/[\r\n]+/g, " ").replace(/@/g, "@\u200b").replace(/[<>]/g, "").slice(0, 400);

export function comment(v: Verdict): string {
  return [
    MARKER,
    "This pull request does not merge by itself; a maintainer decides.",
    "",
    ...v.reasons.slice(0, 40).map((r) => `- ${plain(r)}`),
    ...(v.reasons.length > 40 ? [`- and ${v.reasons.length - 40} more`] : []),
    "",
    "What merges by itself is in the README, under \"What merges by itself\".",
  ].join("\n");
}

/** Says once why a pull request waits for a maintainer; the same comment is changed when the reasons change. */
async function tell(write: Api, read: Api, number: number, v: Verdict): Promise<void> {
  const body = comment(v);
  const old = (await pages(read, `/issues/${number}/comments`)).find((c) => c.user?.type === "Bot" && c.user.id !== ACTIONS_BOT && c.body?.startsWith(MARKER));
  if (old?.body?.replace(/\r\n/g, "\n") === body) return;
  if (old) await write("PATCH", `/issues/comments/${old.id}`, { body });
  else await write("POST", `/issues/${number}/comments`, { body });
}

/** One run over the open pull requests. `write` is null for a run that only says what it would do. */
export async function sweep(d: Deps, write: Api | null, say: (line: string) => void, only?: number): Promise<void> {
  const open = (await pages(d.api, `/pulls?state=open&base=${BASE}&sort=created&direction=asc`)).filter((p) => only === undefined || p.number === only);
  if (await mainIsBroken(d.api)) {
    say(`::warning::The last check of ${BASE} did not pass, so nothing is merged until it does.`);
    return;
  }
  for (const { number } of open) {
    let v: Verdict;
    try {
      v = await judge(number, d);
      if (write && v.do === "merge") {
        // The rules of main ask for an approval of the last push by someone else, and drop it at a new push. The sha in
        // both calls makes that the commit that was judged.
        await write("POST", `/pulls/${number}/reviews`, { commit_id: v.sha, event: "APPROVE", body: "Every check passed on this commit and there is no point for a maintainer, so it merges by itself." });
        await write("PUT", `/pulls/${number}/merge`, { sha: v.sha, merge_method: "merge" });
      }
      if (write && v.do === "person") await tell(write, d.api, number, v);
    } catch (e) {
      say(`::warning::#${number}: ${plain((e as Error).message)}`);
      continue;
    }
    const what = { skip: "not for this tool", wait: "wait", person: "a maintainer decides", merge: write ? "merged" : "would merge" }[v.do];
    say(`#${number}: ${what}${v.reasons.length ? `: ${v.reasons.map(plain).join("; ")}` : ""}`);
  }
}

export function client(token: string, repo: string): Api {
  return async (method, path, body) => {
    for (let attempt = 1; ; attempt++) {
      const res = await fetch(`https://api.github.com/repos/${repo}${path}`, {
        method,
        headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "oar-catalog" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(30_000),
      });
      if (res.ok) return res.status === 204 ? null : res.json();
      // Only a read is safe to repeat; a write that got lost is made again by the next run, which looks first.
      if (method === "GET" && res.status >= 500 && attempt < 4) {
        await new Promise((r) => setTimeout(r, attempt * 5_000));
        continue;
      }
      throw new Error(`${method} ${path}: HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
    }
  };
}

/** The results in the recipe-check-* artifacts of a run, the newest of each name (a re-run makes them again). */
async function readReports(api: Api, token: string, repo: string, runId: number): Promise<Checked[]> {
  const list = await api("GET", `/actions/runs/${runId}/artifacts?per_page=100`);
  const newest = new Map<string, Json>();
  for (const a of (list?.artifacts ?? []) as Json[]) {
    if (!/^recipe-check-\d{1,3}$/.test(a.name) || a.expired || a.size_in_bytes > 5_000_000) continue;
    if (!newest.has(a.name) || newest.get(a.name).id < a.id) newest.set(a.name, a);
  }
  const out: Checked[] = [];
  const dir = mkdtempSync(join(tmpdir(), "reports-"));
  try {
    for (const a of newest.values()) {
      const res = await fetch(`https://api.github.com/repos/${repo}/actions/artifacts/${Number(a.id)}/zip`, { headers: { Authorization: `Bearer ${token}`, "User-Agent": "oar-catalog" }, signal: AbortSignal.timeout(60_000) });
      if (!res.ok) throw new Error(`artifact ${a.name}: HTTP ${res.status}`);
      const zip = join(dir, `${Number(a.id)}.zip`);
      writeFileSync(zip, Buffer.from(await res.arrayBuffer()));
      out.push(...readResults(execFileSync("unzip", ["-p", zip, "report.json"], { encoding: "utf8", maxBuffer: 10_000_000 })));
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  return out;
}

/** The results of one report.json, as data: anything of another shape is refused, never read as "no points". */
export function readResults(json: string): Checked[] {
  const list = (JSON.parse(json) as Json)?.results;
  const texts = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === "string");
  if (!Array.isArray(list)) throw new Error("report.json: no results");
  return list.map((r) => {
    if (typeof r?.id !== "string" || !texts(r.failures) || !texts(r.flags) || typeof r.install !== "string") throw new Error("report.json: a result of another shape");
    return { id: r.id, url: typeof r.url === "string" && URL.canParse(r.url) ? r.url : null, install: r.install, failures: r.failures, flags: r.flags };
  });
}

async function main(): Promise<void> {
  const token = process.env.GITHUB_TOKEN;
  const repo = process.env.GITHUB_REPOSITORY ?? "";
  if (!token || !/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error("GITHUB_TOKEN and GITHUB_REPOSITORY are needed");
  const at = process.argv.indexOf("--pr");
  const only = at > 0 ? Number(process.argv[at + 1]) : undefined;
  const api = client(token, repo);
  const on = process.env.AUTO_MERGE === "on" && !!process.env.MERGE_TOKEN;
  const say = (line: string) => {
    console.log(line);
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `- ${line.replace(/^::\w+::/, "")}\n`);
  };
  say(on ? "Merging is on." : "Merging is off: this run only says what it would do.");
  const deps: Deps = {
    api,
    reports: (id) => readReports(api, token, repo, id),
    cask: async (t) => (await readCask(t)) as Record<string, unknown> | null,
    team: labelTeam,
    now: new Date(),
    sleep: (ms) => new Promise((done) => setTimeout(done, ms)),
  };
  await sweep(deps, on ? client(process.env.MERGE_TOKEN!, repo) : null, say, only);
}

if (import.meta.main) await main();
