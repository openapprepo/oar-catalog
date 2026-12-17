// Icons for recipes that have none (.github/workflows/missing-icons.yml). Only CI makes icons (README, "Icons"), and
// an app request makes them with the recipe. A recipe written by hand gets them here, after it is merged,
// so that the build on main does not stay red for want of an icon.
//
//   plan     Linux, read-only: the recipes on main without both icons, minus those whose branch icons/<id> exists
//            (a pull request for them is open or waiting to be deleted).
//   render   macOS, read-only token: tools/verify.ts --icons for each, which downloads and checks the app like the
//            recipe check and only renders the icon of an app that passed. Nothing is installed.
//   open-pr  Linux, the only step with write access: per app one branch icons/<id> and one pull request with exactly
//            its two icons. The rendered files are data: only <id>-512.avif and <id>-128.avif of a planned id are
//            taken, each checked with tools/icon-check.ts, and nothing from them is run.
//
// The same icons can come before the merge instead: on a pull request from a branch of this repository, the recipe
// check (.github/workflows/recipes.yml) renders the icons of the changed recipes that have none, and push-pr adds
// them to the pull request's own branch as one commit, so a recipe written by hand passes the build before review.
//
// Usage: node tools/missing-icons.ts plan --out plan.json [--repo <owner/name>]
//        node tools/missing-icons.ts open-pr --plan plan.json --dir <dir> --repo <owner/name> --base main [--dry-run]
//        node tools/missing-icons.ts push-pr --ids "<id> ..." --dir <dir> --repo <owner/name> --branch <head ref> --sha <head sha>
import { appendFileSync, existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parse } from "yaml";
import { checkIcon, IconError, type IconSize } from "./icon-check.ts";
import { checkRecipe } from "./recipe.ts";
import { checkBotPrs, type Api, type Pushed } from "./bot-pr.ts";

const ROOT = resolve(import.meta.dirname, "..");
const SIZES: IconSize[] = [512, 128];
const ID_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
const REPO_RE = /^[\w.-]+\/[\w.-]+$/;
/** At most this many apps per run: each one is a download on a macOS runner. */
export const MAX_PER_RUN = 20;

export const branchOf = (id: string): string => `icons/${id}`;

/** The recipe IDs in `root` without both icons, sorted. Every recipe is read through the recipe check first. */
export function missing(root: string): string[] {
  return readdirSync(join(root, "recipes"))
    .filter((f) => f.endsWith(".yaml"))
    .sort()
    .map((f) => checkRecipe(f, parse(readFileSync(join(root, "recipes", f), "utf8"))).id)
    .filter((id) => SIZES.some((s) => !existsSync(join(root, "icons", `${id}-${s}.avif`))));
}

/** The plan crossed job boundaries as an artifact: only a short list of recipe IDs is accepted. */
export function readPlan(text: string): string[] {
  const p = JSON.parse(text) as unknown;
  if (!Array.isArray(p) || p.length > MAX_PER_RUN || !p.every((x) => typeof x === "string" && ID_RE.test(x)) || new Set(p).size !== p.length) {
    throw new Error("the plan is not a list of recipe IDs");
  }
  return p as string[];
}

/** The icons rendered for `ids` in `dir`: both sizes per app, each passing the icon check, or the reason there are none. */
export function collect(dir: string, ids: string[]): { files: Map<string, Map<string, Buffer>>; failed: { id: string; why: string }[] } {
  const files = new Map<string, Map<string, Buffer>>();
  const failed: { id: string; why: string }[] = [];
  for (const id of ids) {
    try {
      const own = new Map<string, Buffer>();
      for (const size of SIZES) {
        const name = `${id}-${size}.avif`;
        const path = join(dir, name);
        if (!existsSync(path)) throw new Error(`no ${name}: the app did not pass its check, or rendering failed (see the run log)`);
        const data = readFileSync(path);
        checkIcon(data, size, name);
        own.set(`icons/${name}`, data);
      }
      files.set(id, own);
    } catch (e) {
      failed.push({ id, why: e instanceof IconError ? `icon check: ${e.message}` : (e as Error).message });
    }
  }
  return { files, failed };
}

const arg = (a: string[], k: string): string => {
  const i = a.indexOf(k);
  return i >= 0 ? (a[i + 1] ?? "") : "";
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
/** The recipe IDs a workflow passes as one space-separated input, checked like a plan. */
export const readIds = (text: string): string[] => readPlan(JSON.stringify(text.split(/\s+/).filter(Boolean)));

/** Branches push-pr never writes to, whatever the pull request says. */
export function pushableBranch(branch: string): boolean {
  return /^[\w./-]{1,200}$/.test(branch) && !branch.includes("..") && !["main", "master", "gh-pages"].includes(branch) && !branch.startsWith("icons/") && !branch.startsWith("refs/");
}

/**
 * Adds the icons in `files` to `branch` as one commit on top of `sha`, the head commit the recipe check rendered them
 * for. Nothing is written when the branch has moved on since (a newer push gets its own check), when it is not
 * `sha` any more by the time the ref is updated (no force), or when there is nothing to add. Returns the new commit.
 */
export async function pushToPr(api: Api, o: { branch: string; sha: string; files: Map<string, Map<string, Buffer>> }): Promise<{ commit?: string; why?: string }> {
  if (!pushableBranch(o.branch)) return { why: `the branch ${o.branch} is not one icons are pushed to` };
  if (!/^[0-9a-f]{40}$/.test(o.sha)) return { why: "no head commit" };
  const all = new Map<string, Buffer>();
  for (const own of o.files.values()) for (const [path, data] of own) all.set(path, data);
  if (!all.size) return { why: "no icons to add" };
  const head = (await api("GET", `/git/ref/heads/${o.branch}`, undefined, [404]))?.object?.sha as string | undefined;
  if (head !== o.sha) return { why: `the branch is at ${head ? head.slice(0, 7) : "nothing"}, not at the checked ${o.sha.slice(0, 7)}; the next check of the pull request renders the icons` };
  const baseTree = (await api("GET", `/git/commits/${o.sha}`)).tree.sha as string;
  const tree = [];
  for (const [path, data] of all) {
    const blob = await api("POST", "/git/blobs", { content: data.toString("base64"), encoding: "base64" });
    tree.push({ path, mode: "100644", type: "blob", sha: blob.sha });
  }
  const newTree = await api("POST", "/git/trees", { base_tree: baseTree, tree });
  const ids = [...o.files.keys()].join(", ");
  const commit = await api("POST", "/git/commits", {
    message: `Icons: ${ids}\n\nRendered on a macOS runner by the recipe check, from the app the recipe downloads, after it passed the check.`,
    tree: newTree.sha,
    parents: [o.sha],
  });
  await api("PATCH", `/git/refs/heads/${o.branch}`, { sha: commit.sha, force: false });
  return { commit: commit.sha as string };
}

const branchExists = async (api: ReturnType<typeof github>, branch: string): Promise<boolean> =>
  !!(await api("GET", `/git/ref/heads/${encodeURIComponent(branch)}`, undefined, [404]))?.object?.sha;

async function mainPlan(a: string[]): Promise<void> {
  const repo = arg(a, "--repo");
  const token = process.env.GITHUB_TOKEN;
  const api = repo && token && REPO_RE.test(repo) ? github(repo, token) : null;
  const ids: string[] = [];
  for (const id of missing(ROOT)) {
    if (api && (await branchExists(api, branchOf(id)))) summary(`- ${id}: branch ${branchOf(id)} exists already, left out`);
    else ids.push(id);
  }
  const todo = ids.slice(0, MAX_PER_RUN);
  if (ids.length > todo.length) summary(`${ids.length - todo.length} more apps without icons wait for a next run.`);
  summary(todo.length ? `Icons to make: ${todo.join(", ")}` : "Every recipe has its icons.");
  writeFileSync(arg(a, "--out"), JSON.stringify(todo) + "\n");
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `ids=${todo.join(" ")}\n`);
}

async function mainOpenPr(a: string[]): Promise<void> {
  const repo = arg(a, "--repo");
  const base = arg(a, "--base") || "main";
  const runUrl = process.env.RUN_URL ?? "";
  const dry = a.includes("--dry-run");
  const token = process.env.GITHUB_TOKEN;
  if (!dry && (!token || !REPO_RE.test(repo))) throw new Error("usage: open-pr --plan --dir [--dry-run | --repo, with GITHUB_TOKEN]");
  const ids = readPlan(readFileSync(arg(a, "--plan"), "utf8"));
  const c = collect(arg(a, "--dir"), ids);
  for (const f of c.failed) summary(`- ❌ ${f.id}: ${f.why.replace(/[\r\n]+/g, " ")}`);
  if (dry) {
    for (const own of c.files.values()) console.log([...own.keys()].join("\n"));
    return;
  }
  const api = github(repo, token!);
  const pushed: Pushed[] = [];
  for (const [id, own] of c.files) {
    const branch = branchOf(id);
    if (await branchExists(api, branch)) {
      summary(`- ${id}: branch ${branch} exists already, no new pull request`);
      continue;
    }
    // One commit through the API: GitHub signs it, and nothing rendered is checked out or run.
    const head = (await api("GET", `/git/ref/heads/${encodeURIComponent(base)}`)).object.sha as string;
    const baseTree = (await api("GET", `/git/commits/${head}`)).tree.sha as string;
    const tree = [];
    for (const [path, data] of own) {
      const blob = await api("POST", "/git/blobs", { content: data.toString("base64"), encoding: "base64" });
      tree.push({ path, mode: "100644", type: "blob", sha: blob.sha });
    }
    const newTree = await api("POST", "/git/trees", { base_tree: baseTree, tree });
    const commit = await api("POST", "/git/commits", {
      message: `Icons: ${id}\n\nRendered on a macOS runner from the app the recipe downloads, after it passed the recipe check.`,
      tree: newTree.sha,
      parents: [head],
    });
    await api("POST", "/git/refs", { ref: `refs/heads/${branch}`, sha: commit.sha });
    const body = [
      `The recipe \`${id}\` has no icons, so the build on \`${base}\` fails. This adds \`icons/${id}-512.avif\` and \`icons/${id}-128.avif\`.`,
      "",
      "They were rendered with `tools/icon.swift` on a macOS runner, from the app that `tools/verify.ts` downloaded and checked for this recipe (bundle ID, Team ID, Developer ID signature, notarisation), and both pass `tools/icon-check.ts`. Look at the icons in the Files tab before merging.",
      "",
      `[Run log](${runUrl})`,
    ].join("\n");
    const pr = await api("POST", "/pulls", { title: `Icons: ${id}`, head: branch, base, body, maintainer_can_modify: true });
    pushed.push({ branch, sha: commit.sha });
    summary(`- ${id}: ${pr.html_url}`);
  }
  // Opened by the bot: its pull_request runs wait for approval and would fail at the merge (tools/bot-pr.ts).
  await checkBotPrs(api, pushed);
  if (c.files.size === 0 && ids.length) process.exitCode = 1;
}

async function mainPushPr(a: string[]): Promise<void> {
  const repo = arg(a, "--repo");
  const token = process.env.GITHUB_TOKEN;
  if (!token || !REPO_RE.test(repo)) throw new Error("usage: push-pr --ids --dir --repo --branch --sha, with GITHUB_TOKEN");
  const ids = readIds(arg(a, "--ids"));
  const c = collect(arg(a, "--dir"), ids);
  for (const f of c.failed) summary(`- ❌ ${f.id}: no icons; ${f.why.replace(/[\r\n]+/g, " ")}`);
  const branch = arg(a, "--branch");
  const api = github(repo, token);
  const r = await pushToPr(api, { branch, sha: arg(a, "--sha"), files: c.files });
  if (!r.commit) {
    summary(`No icons were added to ${branch}: ${r.why}.`);
    return;
  }
  summary(`Icons of ${[...c.files.keys()].join(", ")} added to ${branch} (${r.commit.slice(0, 7)}).`);
  // GitHub holds the pull_request runs of a push with the workflow's token for approval, and they would fail at the
  // merge: check.yml is started on the new commit by hand and the held runs are removed (tools/bot-pr.ts).
  await checkBotPrs(api, [{ branch, sha: r.commit }]);
}

if (import.meta.main) {
  const [step, ...a] = process.argv.slice(2);
  if (step === "plan") await mainPlan(a);
  else if (step === "open-pr") await mainOpenPr(a);
  else if (step === "push-pr") await mainPushPr(a);
  else throw new Error("usage: node tools/missing-icons.ts plan|open-pr|push-pr ...");
}
