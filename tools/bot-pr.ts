// The checks of a pull request this repository's own workflows open (mdm/<id>, icons/<id>, recipe/<id>).
//
// Such a pull request is opened, or moved on, with the workflow's GITHUB_TOKEN, so it comes from github-actions[bot].
// GitHub then holds the pull_request runs it starts ("action_required") until someone with write access approves them,
// and a run that was never approved fails without a job ("startup failure", with an email) as soon as the pull request
// is merged or closed. So after each push to such a branch the workflow that pushed:
//
//   1. starts check.yml itself, by workflow_dispatch on the branch: the one event the GITHUB_TOKEN may start a run with.
//      Its result is on the branch's head commit, so the pull request shows it like any other check.
//   2. deletes the held pull_request runs of that commit, so none is left to fail at the merge. A run that already got
//      jobs (approved, or started by a person's push) is never touched.
//
// Needs a token with actions: write (dispatch and delete) next to what opening the pull request needs.
export type Api = (method: string, path: string, body?: unknown, okStatus?: number[]) => Promise<any>;

/** The workflows started by hand on a bot branch. Only check.yml: fast, read-only, no app downloads. */
export const DISPATCH = ["check.yml"];
const BOT = "github-actions[bot]";

export interface HeldRun {
  id: number;
  event?: string;
  conclusion?: string | null;
  status?: string;
  head_sha?: string;
  actor?: { login?: string } | null;
  triggering_actor?: { login?: string } | null;
}

/** The runs of `sha` that GitHub holds for approval because the bot started them: pull_request, action_required. */
export function heldRuns(runs: HeldRun[], sha: string): HeldRun[] {
  return runs.filter(
    (r) =>
      Number.isSafeInteger(r.id) &&
      r.head_sha === sha &&
      r.event === "pull_request" &&
      (r.conclusion === "action_required" || r.status === "action_required" || r.status === "waiting") &&
      (r.triggering_actor?.login ?? r.actor?.login) === BOT,
  );
}

export interface BotPrOptions {
  /** How long to wait for GitHub to create the held runs, in ms. They usually appear within seconds of the push. */
  waitMs?: number;
  pollMs?: number;
  sleep?: (ms: number) => Promise<void>;
  warn?: (m: string) => void;
}

export interface Pushed {
  branch: string;
  sha: string;
}

/**
 * Runs check.yml on each pushed branch and removes the held pull_request runs of its head commit. One wait for all of
 * them. Never throws: the pull requests are open already, and a maintainer can still approve held runs by hand.
 */
export async function checkBotPrs(api: Api, pushed: Pushed[], o: BotPrOptions = {}): Promise<void> {
  if (!pushed.length) return;
  const warn = o.warn ?? ((m: string) => console.log(`::warning::${m}`));
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const waitMs = o.waitMs ?? 90_000;
  const pollMs = o.pollMs ?? 10_000;
  for (const { branch } of pushed) {
    for (const wf of DISPATCH) {
      try {
        await api("POST", `/actions/workflows/${wf}/dispatches`, { ref: branch });
      } catch (e) {
        warn(`${branch}: ${wf} could not be started: ${(e as Error).message.slice(0, 200)}`);
      }
    }
  }
  // Every held run that shows up within the wait is deleted. Poll on for the whole wait: the runs of the workflows
  // (check, publish, and recipes for a recipe) are created one by one.
  const deleted = new Map<string, Set<number>>(pushed.map((p) => [p.branch, new Set<number>()]));
  const broken = new Set<string>();
  for (let waited = 0; ; waited += pollMs) {
    for (const { branch, sha } of pushed) {
      if (broken.has(branch)) continue;
      try {
        const list = await api("GET", `/actions/runs?event=pull_request&head_sha=${encodeURIComponent(sha)}&per_page=50`);
        for (const r of heldRuns(Array.isArray(list?.workflow_runs) ? list.workflow_runs : [], sha)) {
          if (deleted.get(branch)!.has(r.id)) continue;
          await api("DELETE", `/actions/runs/${r.id}`, undefined, [404]);
          deleted.get(branch)!.add(r.id);
        }
      } catch (e) {
        broken.add(branch);
        warn(`${branch}: the held pull_request runs could not be removed, approve them on the pull request: ${(e as Error).message.slice(0, 200)}`);
      }
    }
    if (waited >= waitMs || broken.size === pushed.length) break;
    await sleep(pollMs);
  }
  for (const { branch } of pushed) {
    if (!broken.has(branch)) console.log(`${branch}: ${DISPATCH.join(", ")} started by workflow_dispatch, ${deleted.get(branch)!.size} held pull_request run(s) removed`);
  }
}
