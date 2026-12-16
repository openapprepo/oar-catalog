// The checks of the pull requests the workflows open themselves, without the network.
import assert from "node:assert/strict";
import { test } from "node:test";
import { checkBotPrs, heldRuns, type HeldRun } from "./bot-pr.ts";

const SHA = "a".repeat(40);
const bot = { login: "github-actions[bot]" };
const run = (id: number, over: Partial<HeldRun> = {}): HeldRun => ({ id, event: "pull_request", status: "completed", conclusion: "action_required", head_sha: SHA, actor: bot, triggering_actor: bot, ...over });

test("only the bot's held pull_request runs of that commit", () => {
  const runs = [
    run(1),
    run(2, { conclusion: "success" }),
    run(3, { event: "workflow_dispatch" }),
    run(4, { head_sha: "b".repeat(40) }),
    run(5, { triggering_actor: { login: "basdeg" }, actor: { login: "basdeg" } }),
    run(6, { status: "waiting", conclusion: null }),
  ];
  assert.deepEqual(heldRuns(runs, SHA).map((r) => r.id), [1, 6]);
});

test("dispatches check.yml per branch and deletes each held run once, as they appear", async () => {
  const calls: string[] = [];
  let polls = 0;
  const api = async (method: string, path: string) => {
    calls.push(`${method} ${path}`);
    if (method === "GET") {
      polls++;
      // The second run shows up a poll later, next to the first one again.
      return { workflow_runs: polls === 1 ? [run(11)] : [run(11), run(12), run(13, { conclusion: "failure" })] };
    }
    return null;
  };
  await checkBotPrs(api, [{ branch: "mdm/thaw", sha: SHA }], { waitMs: 20, pollMs: 10, sleep: async () => {} });
  assert.deepEqual(calls.filter((c) => !c.startsWith("GET")), ["POST /actions/workflows/check.yml/dispatches", "DELETE /actions/runs/11", "DELETE /actions/runs/12"]);
  assert.equal(polls, 3);
});

test("never throws: a failing API is a warning and the pull request stays as it is", async () => {
  const warnings: string[] = [];
  const api = async () => {
    throw new Error("HTTP 403");
  };
  await checkBotPrs(api, [{ branch: "icons/setapp", sha: SHA }], { waitMs: 20, pollMs: 10, sleep: async () => {}, warn: (m) => warnings.push(m) });
  assert.equal(warnings.length, 2);
  assert.match(warnings[1]!, /approve them on the pull request/);
});

test("nothing pushed, nothing called", async () => {
  await checkBotPrs(async () => assert.fail("no call"), []);
});
