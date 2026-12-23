// A maintainer decides about an app that may have stopped by putting a label on its issue (tools/discontinued.ts opens
// it); this writes the decision down as a pull request, so nobody types a file by hand. Merging stays with a person.
//
//   app stopped    deprecated/<id>.yaml, with the last day and the successor when the issue names them
//   app stays      the finding `discontinued` in accepted/<id>.yaml, for the signs in the issue
//   app finished   a longer min_update_frequency in the recipe, and the finding above for its other signs
//
// Run by .github/workflows/decide.yml. The issue is data: only its evidence, its marker and the two fields are read, and
// what is made of them passes the same checks as a file a person wrote. Another label replaces the pull request, unless a
// person pushed to its branch.
//
// Usage: node tools/decide.ts --issue <number> --label <label> --by <login> --repo <owner/name> --base main
// Needs GITHUB_TOKEN with contents, pull-requests, issues and actions write.
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parse, parseDocument, stringify } from "yaml";
import { checkAccepted, STOP_KINDS } from "./accepted.ts";
import { checkBotPrs } from "./bot-pr.ts";
import { checkDeprecation, DEPRECATED_DIR } from "./deprecated.ts";
import { CHOICES, readIssue, type Choice } from "./discontinued.ts";
import { checkRecipe, MIN_UPDATE_FREQUENCY } from "./recipe.ts";

const ROOT = resolve(import.meta.dirname, "..");
const BOT = "github-actions[bot]";
const ACCEPTED_DIR = "accepted";
const DAY = 86_400_000;
/** The term of a finished app, unless it is quiet for longer already. */
const FINISHED_DAYS = 1095;
/** docs/app-policy.md: a proposal to take an app out stays open this long. */
const PROPOSAL_DAYS = 14;

export interface Asked { choice: Choice; issue: number; body: string; by: string; today: string }
/** What there is now: the recipe's text and accepted/<id>.yaml, and which recipes exist. */
export interface Now { recipe: string; accepted: string | null; exists: (id: string) => boolean }
export interface Decision { id: string; name: string; files: Map<string, string>; title: string; body: string; notes: string[] }

const plainText = (s: string) => s.replace(/\s*\(\[[^\]]*\]\([^)]*\)\)/g, "").replace(/\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/`/g, "").replace(/\s+/g, " ").trim();

/** The files of a decision. Throws, in words for the issue, when the issue does not hold what is needed. */
export function decide(a: Asked, now: Now): Decision {
  const seen = readIssue(a.body);
  if (!seen) throw new Error("the issue has no marker of the check any more, so it is not known which app it is about");
  const { id, signs } = seen;
  const recipe = checkRecipe(`${id}.yaml`, parse(now.recipe));
  const name = recipe.name;
  const files = new Map<string, string>();
  const notes: string[] = [];
  const kinds = [...new Set(signs.map((s) => s.kind))].filter((k) => STOP_KINDS.includes(k));

  const accept = (reason: string) => {
    const path = `${ACCEPTED_DIR}/${id}.yaml`;
    const finding = { finding: "discontinued", kinds, reason, accepted_by: a.by, accepted_on: a.today, reference_url: `https://github.com/openapprepo/oar-catalog/issues/${a.issue}` };
    const doc = now.accepted === null ? parseDocument(stringify({ id, findings: [] })) : parseDocument(now.accepted);
    const old = ((doc.toJS() as { findings: { finding: string }[] }).findings).findIndex((f) => f.finding === "discontinued");
    if (old >= 0) doc.setIn(["findings", old], doc.createNode(finding));
    else doc.addIn(["findings"], doc.createNode(finding));
    const findings = doc.get("findings") as { flow?: boolean };
    findings.flow = false;
    const text = doc.toString({ lineWidth: 0 });
    checkAccepted(`${id}.yaml`, parse(text));
    files.set(path, text);
    notes.push(`\`reason\` in \`${path}\`: what the vendor says, as checked fact.`);
  };

  if (a.choice === "stopped") {
    const first = signs.find((s) => s.kind !== "quiet") ?? signs[0];
    const why = plainText(first?.text ?? "").replace(/[.]?$/, ".");
    const reason = why.length > 5 ? why : "The app has stopped.";
    if (seen.lastDay && seen.lastDay < a.today) notes.push(`The last day in the issue, ${seen.lastDay}, is over: the app is marked as soon as this is merged.`);
    if (seen.successor && !now.exists(seen.successor)) throw new Error(`"Replaced by" names \`${seen.successor}\`, and no recipe has that ID`);
    const d = {
      id,
      reason: reason.length > 300 ? `${reason.slice(0, 299)}…` : reason,
      ...(seen.successor && { successor: seen.successor }),
      ...(seen.lastDay && seen.lastDay >= a.today && { last_day: seen.lastDay }),
      deprecated_by: a.by,
      deprecated_on: a.today,
      issue: a.issue,
    };
    const path = `${DEPRECATED_DIR}/${id}.yaml`;
    const text = stringify(d, { lineWidth: 0 });
    checkDeprecation(`${id}.yaml`, parse(text));
    files.set(path, text);
    notes.push(`\`reason\` in \`${path}\`: people see it on the page of the app, so say what the vendor says.`);
    const from = new Date(Date.parse(a.today) + PROPOSAL_DAYS * DAY).toISOString().slice(0, 10);
    notes.push(`The [app policy](https://github.com/openapprepo/oar-catalog/blob/main/docs/app-policy.md) lets a proposal stay open for at least ${PROPOSAL_DAYS} days, so whoever uses the app can say so: until ${from}. A major version that has its successor in the catalog, and an app that is not safe, need not wait.`);
    const what = d.last_day ? `\`status.json\` marks the app deprecated after its last day, ${d.last_day}. Until then it is offered and updated as before.` : "`status.json` marks the app deprecated: it is no longer offered or updated.";
    return { id, name, files, notes, title: `Deprecate: ${name}`, body: `${what} Its recipe stays for 90 days more, to remove the app.${d.successor ? ` \`${d.successor}\` replaces it.` : ""}` };
  }

  if (a.choice === "stays") {
    if (!kinds.length) throw new Error("the only sign left is that the app is quiet; for that the label `app finished` gives it a longer term");
    accept(`${a.by} looked at the signs in the issue: the app has not stopped and stays.`);
    return { id, name, files, notes, title: `Stays: ${name}`, body: "The app stays. A sign from after today asks again." };
  }

  const quiet = /, (\d+) days ago/.exec(signs.find((s) => s.kind === "quiet")?.text ?? "");
  const term = Math.min(MIN_UPDATE_FREQUENCY.max, Math.max(FINISHED_DAYS, quiet ? Number(quiet[1]) + 365 : 0));
  if ((recipe.min_update_frequency ?? 0) < term) {
    const line = `min_update_frequency: ${term}`;
    const text = /^min_update_frequency:.*$/m.test(now.recipe) ? now.recipe.replace(/^min_update_frequency:.*$/m, line) : now.recipe.replace(/^install:/m, `${line}\ninstall:`);
    if (checkRecipe(`${id}.yaml`, parse(text)).min_update_frequency !== term) throw new Error("the term could not be set in the recipe");
    files.set(`recipes/${id}.yaml`, text);
  }
  if (kinds.length) accept(`${a.by} looked at the signs in the issue: the app is finished, still works and stays.`);
  if (!files.size) throw new Error("the recipe has that term already, and there is no other sign to accept");
  return { id, name, files, notes, title: `Finished: ${name}`, body: `The app is finished and works, so it may go without a new version for ${term} days (\`min_update_frequency\`).` };
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const arg = (k: string) => (args.includes(k) ? (args[args.indexOf(k) + 1] ?? "") : "");
  const [issue, label, by, repo, base] = [Number(arg("--issue")), arg("--label"), arg("--by"), arg("--repo"), arg("--base") || "main"];
  const token = process.env.GITHUB_TOKEN;
  const choice = CHOICES.find((c) => c.label === label)?.choice;
  if (!token || !/^[\w.-]+\/[\w.-]+$/.test(repo) || !issue || !choice || !by) throw new Error("usage: --issue --label --by --repo, with GITHUB_TOKEN");
  const api = async (method: string, path: string, body?: unknown, okStatus: number[] = []) => {
    const res = await fetch(`https://api.github.com/repos/${repo}${path}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok && !okStatus.includes(res.status)) throw new Error(`${method} ${path}: HTTP ${res.status} ${(await res.text()).slice(0, 300)}`);
    return res.status === 204 || !res.ok ? null : ((await res.json().catch(() => null)) as any);
  };
  const run = process.env.RUN_URL ? `\n\n[Run log](${process.env.RUN_URL})` : "";
  const say = (text: string) => api("POST", `/issues/${issue}/comments`, { body: text + run });
  try {
    const role = (await api("GET", `/collaborators/${encodeURIComponent(by)}/permission`)).permission as string;
    if (!["admin", "maintain", "write"].includes(role)) throw new Error(`only a maintainer decides, and ${by} can not merge here`);
    const it = await api("GET", `/issues/${issue}`);
    if (it.user?.login !== BOT || it.pull_request || it.state !== "open") throw new Error("this is not an open issue of the check");
    const read = (p: string) => (existsSync(join(ROOT, p)) ? readFileSync(join(ROOT, p), "utf8") : null);
    const id = readIssue(it.body ?? "")?.id ?? "";
    const recipe = read(`recipes/${id}.yaml`);
    if (!recipe) throw new Error("the app has no recipe any more");
    const d = decide({ choice, issue, body: it.body, by, today: new Date().toISOString().slice(0, 10) }, { recipe, accepted: read(`${ACCEPTED_DIR}/${id}.yaml`), exists: (x) => existsSync(join(ROOT, "recipes", `${x}.yaml`)) });

    const branch = `discontinued/${d.id}`;
    const ref = `/git/refs/heads/${branch}`;
    const old = (await api("GET", `/git/ref/heads/${branch}`, undefined, [404]))?.object?.sha as string | undefined;
    if (old && (await api("GET", `/commits/${old}`)).author?.login !== BOT) throw new Error(`a person pushed to \`${branch}\`, so it is not replaced: change it there, or delete the branch and add the label again`);
    // One commit through the API: GitHub signs it.
    const head = (await api("GET", `/git/ref/heads/${encodeURIComponent(base)}`)).object.sha as string;
    const tree = await api("POST", "/git/trees", { base_tree: (await api("GET", `/git/commits/${head}`)).tree.sha, tree: [...d.files].map(([path, content]) => ({ path, mode: "100644", type: "blob", content })) });
    const commit = await api("POST", "/git/commits", { message: `${d.title}\n\nDecided by ${by} in #${issue}.`, tree: tree.sha, parents: [head] });
    if (old) await api("PATCH", ref, { sha: commit.sha, force: true });
    else await api("POST", "/git/refs", { ref: `refs/heads/${branch}`, sha: commit.sha });

    const body = [`Decided by @${by} with the label \`${label}\` in #${issue}, where the evidence is.`, "", d.body, ...(d.notes.length ? ["", "**Before merging:**", "", ...d.notes.map((n) => `- [ ] ${n}`)] : []), "", "After the merge the daily check closes the issue. Another label on the issue replaces this pull request."].join("\n");
    const open = (await api("GET", `/pulls?head=${repo.split("/")[0]}:${encodeURIComponent(branch)}&state=open`))[0];
    const pr = open ? await api("PATCH", `/pulls/${open.number}`, { title: d.title, body }) : await api("POST", "/pulls", { title: d.title, head: branch, base, body, maintainer_can_modify: true });
    await api("POST", `/issues/${pr.number}/labels`, { labels: ["needs review"] });
    for (const c of CHOICES) if (c.label !== label) await api("DELETE", `/issues/${issue}/labels/${encodeURIComponent(c.label)}`, undefined, [404]);
    await api("PATCH", `/issues/${issue}`, { title: `${choice === "stopped" ? "Removal:" : "Discontinued?"} ${d.name}` });
    await say(`${pr.html_url} ${open ? "now holds" : "writes down"} the decision \`${label}\`.`);
    console.log(pr.html_url);
    await checkBotPrs(api, [{ branch, sha: commit.sha }]);
  } catch (e) {
    // The label comes off, so that adding it again tries again.
    await say(`No pull request for \`${label}\`: ${(e as Error).message.slice(0, 400)}.`).catch(() => {});
    await api("DELETE", `/issues/${issue}/labels/${encodeURIComponent(label)}`, undefined, [404]).catch(() => {});
    throw e;
  }
}

if (import.meta.main) await main();
