// Last step of an app request, on Linux with a write token: turns the draft runner's output into a branch and a pull
// request, or tells the issue why there is none. The draft is treated as data: only the three expected files are
// accepted, each checked for shape and size, and nothing from it is run. A fourth file, the app's MDM facts, is
// optional: it is checked like the catalog checks it and written again from the checked entry, or left out.
//
// Usage: node tools/open-pr.ts --dir <draft artifact> --issue <number> --repo <owner/name> --base main
// Needs GITHUB_TOKEN with contents, pull-requests and issues write.
import { existsSync, lstatSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { parse } from "yaml";
import { checkIcon, type IconSize } from "./icon-check.ts";
import { checkBotPrs } from "./bot-pr.ts";
import { checkMdmEntry } from "./mdm.ts";
import type { Recipe } from "./recipe.ts";

const ID_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;

interface Draft {
  id: string;
  name: string;
  ok: boolean;
  error: string | null;
  review: string[];
  versionSource?: string | null;
}

/** Every file under dir, as relative paths. */
function files(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else out.push(relative(dir, p));
    }
  };
  walk(dir);
  return out.sort();
}

/** Checks the draft output and returns the files for the commit. Throws on anything unexpected. */
export function draftFiles(dir: string, d: Draft): Map<string, Buffer> {
  if (!ID_RE.test(d.id)) throw new Error(`bad recipe id ${JSON.stringify(d.id)}`);
  const want = [`icons/${d.id}-128.avif`, `icons/${d.id}-512.avif`, `recipes/${d.id}.yaml`];
  const mdm = `mdm/${d.id}.json`;
  const extra = files(dir).filter((f) => !want.includes(f) && f !== mdm && f !== "draft.json" && f !== "report.md");
  if (extra.length) throw new Error(`unexpected files in the draft: ${extra.join(", ")}`);
  const out = new Map<string, Buffer>();
  let recipe: Record<string, unknown> | null = null;
  for (const f of want) {
    const p = join(dir, f);
    if (!existsSync(p)) throw new Error(`missing ${f}`);
    const data = readFileSync(p);
    if (f.endsWith(".yaml")) {
      if (data.length > 20_000) throw new Error(`${f} is too large`);
      const y = parse(data.toString("utf8")) as Record<string, unknown> | null;
      if (!y || typeof y !== "object" || y.id !== d.id) throw new Error(`${f} is not a recipe for ${d.id}`);
      recipe = y;
    } else {
      checkIcon(data, Number(/-(\d+)\.avif$/.exec(f)![1]) as IconSize, f);
    }
    out.set(f, data);
  }
  const facts = mdmFile(join(dir, mdm), recipe!);
  if (facts) out.set(mdm, facts);
  return out;
}

/**
 * The draft's MDM facts, or null. Never a reason to refuse the draft: a file that is missing, too large, not an
 * analysed entry for this recipe's app or not valid is left out, and mdm.json lists the app as pending until the MDM
 * job (tools/mdm-refresh.ts) reads it. What is committed is the checked entry written again, so only known fields get through.
 */
export function mdmFile(path: string, recipe: Record<string, unknown>): Buffer | null {
  try {
    const st = lstatSync(path);
    if (!st.isFile() || st.size > 200_000) return null;
    const entry = checkMdmEntry(JSON.parse(readFileSync(path, "utf8")), recipe as unknown as Recipe);
    return entry.status === "analysed" ? Buffer.from(JSON.stringify(entry, null, 2) + "\n") : null;
  } catch {
    return null;
  }
}

async function main(): Promise<void> {
  const a = process.argv.slice(2);
  const arg = (k: string) => {
    const i = a.indexOf(k);
    return i >= 0 ? a[i + 1]! : "";
  };
  const dir = arg("--dir");
  const issue = Number(arg("--issue"));
  const repo = arg("--repo");
  const base = arg("--base") || "main";
  const runUrl = process.env.RUN_URL ?? "";
  const token = process.env.GITHUB_TOKEN;
  if (!token || !/^[\w.-]+\/[\w.-]+$/.test(repo) || !issue) throw new Error("usage: --dir --issue --repo, with GITHUB_TOKEN");

  const api = async (method: string, path: string, body?: unknown, okStatus: number[] = []) => {
    const res = await fetch(`https://api.github.com/repos/${repo}${path}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!res.ok && !okStatus.includes(res.status)) throw new Error(`${method} ${path}: HTTP ${res.status} ${await res.text()}`);
    return res.status === 204 ? null : ((await res.json().catch(() => null)) as any);
  };
  const say = (text: string) => api("POST", `/issues/${issue}/comments`, { body: `${text}\n\n[Run log](${runUrl})` });
  const unlabel = () => api("DELETE", `/issues/${issue}/labels/drafting`, undefined, [404]);

  try {
    await draftToPr();
  } catch (e) {
    // Never leave a request silently on "drafting".
    const msg = (e as Error).message;
    const hint = /not permitted to create or approve pull requests/.test(msg)
      ? " A maintainer has to allow it: Settings → Actions → General → Workflow permissions → \"Allow GitHub Actions to create and approve pull requests\". Then re-run the failed job; the branch is kept and the pull request is opened from it."
      : "";
    await say(`## No pull request\n\nThe draft is ready, but opening the pull request failed: ${msg.slice(0, 300)}.${hint}`).catch(() => {});
    await unlabel().catch(() => {});
    throw e;
  }

  async function draftToPr(): Promise<void> {
    const report = existsSync(join(dir, "report.md")) ? readFileSync(join(dir, "report.md"), "utf8") : "";
    if (!existsSync(join(dir, "draft.json"))) {
      await say("## No draft\n\nThe macOS runner did not finish. A maintainer can re-run it from the run log.");
      await unlabel();
      return;
    }
    const d = JSON.parse(readFileSync(join(dir, "draft.json"), "utf8")) as Draft;
    if (!d.ok) {
      await say(`## No draft\n\n${d.error ? `The runner could not draft a recipe: ${d.error}` : "The draft fails the recipe check, so there is no pull request."}\n\n${report}`);
      await unlabel();
      return;
    }

    let found: Map<string, Buffer>;
    try {
      found = draftFiles(dir, d);
    } catch (e) {
      await say(`## No draft\n\nThe draft output was refused: ${(e as Error).message}`);
      await unlabel();
      return;
    }

    const branch = `recipe/${d.id}`;
    const existing = await api("GET", `/git/ref/heads/${encodeURIComponent(branch)}`, undefined, [404]);
    let sha = existing?.object?.sha as string | undefined;
    if (sha) {
      const prs = (await api("GET", `/pulls?head=${repo.split("/")[0]}:${encodeURIComponent(branch)}&state=all`)) as { html_url: string }[];
      if (prs[0]) {
        await say(`## Draft not replaced\n\nThe branch \`${branch}\` already exists with ${prs[0].html_url}. Work on that pull request, or delete the branch to draft again.`);
        await unlabel();
        return;
      }
      // A branch without a pull request: an earlier run made the commit but could not open the PR. Open it from there.
    } else {
      // One commit through the API: GitHub signs it, and nothing is checked out or run.
      const head = (await api("GET", `/git/ref/heads/${encodeURIComponent(base)}`)).object.sha as string;
      const baseTree = (await api("GET", `/git/commits/${head}`)).tree.sha as string;
      const tree = [];
      for (const [path, data] of found) {
        const blob = await api("POST", "/git/blobs", { content: data.toString("base64"), encoding: "base64" });
        tree.push({ path, mode: "100644", type: "blob", sha: blob.sha });
      }
      const newTree = await api("POST", "/git/trees", { base_tree: baseTree, tree });
      const commit = await api("POST", "/git/commits", {
        message: `Draft recipe: ${d.name}\n\nDrafted by the app request runner from #${issue}. A person finishes the REVIEW points before merging.`,
        tree: newTree.sha,
        parents: [head],
      });
      await api("POST", "/git/refs", { ref: `refs/heads/${branch}`, sha: commit.sha });
      sha = commit.sha as string;
    }

    const body = [
      `Closes #${issue}`,
      "",
      "Drafted automatically from the app request.",
      "",
      `**New versions from:** ${d.versionSource ?? "not recorded"}.${d.versionSource?.includes("(the link from the request)") ? "" : " The link in the request only identified the app."}`,
      "",
      "**A person has to finish this recipe before it can be merged:**",
      "",
      ...d.review.map((r) => `- [ ] ${r}`),
      "",
      "The build refuses `REVIEW`, so the checks stay red until every point is settled. Push the fixes to this branch; the checks run again, and the recipe check on macOS starts once the format is right.",
      "",
      report,
    ].join("\n");
    const pr = await api("POST", "/pulls", { title: `Add recipe: ${d.name}`, head: branch, base, body, maintainer_can_modify: true });
    await api("POST", `/issues/${pr.number}/labels`, { labels: ["needs review"] });
    await say(`## Draft ready\n\nThe runner drafted a recipe: ${pr.html_url}`);
    await unlabel();
    console.log(pr.html_url);
    // Opened by the bot: its pull_request runs wait for approval and would fail at the merge (tools/bot-pr.ts).
    await checkBotPrs(api, [{ branch, sha: sha! }]);
  }
}

if (import.meta.main) await main();
