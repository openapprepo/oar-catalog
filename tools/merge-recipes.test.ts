// What merges by itself, and above all what does not: one good pull request, and one change at a time that must stop it.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { parse, stringify } from "yaml";
import { ACTIONS_BOT, comment, judge, place, readResults, sweep, unknownDownload, type Api, type Deps } from "./merge-recipes.ts";
import type { Recipe } from "./recipe.ts";

const ROOT = resolve(import.meta.dirname, "..");
const REPO = "openapprepo/oar-catalog";
const SHA = "a".repeat(40);
const OLD = "b".repeat(40);
const AGENT = { login: "agent-basdegruijter", id: 364882968, type: "User" };
const BAS = { login: "basdeg", id: 46133533, type: "User" };
const BOT = { login: "github-actions[bot]", id: ACTIONS_BOT, type: "Bot" };
const STRANGER = { login: "someone", id: 7, type: "User" };
const base = { ref: "main", repo: { full_name: REPO } };

const recipe = (over: Record<string, unknown> = {}): Recipe =>
  ({
    id: "example",
    name: "Example",
    vendor: "Example Inc.",
    bundle_id: "com.example.app",
    team_id: "ABCDE12345",
    homepage: "https://www.example.com/",
    description: "An example of an app for the tests.",
    category: "utilities",
    install: { format: "dmg", version_from: { type: "sparkle", feed: "https://www.example.com/appcast.xml" }, app: "Example.app" },
    uninstall: { quit: ["com.example.app"], remove: ["/Applications/Example.app"] },
    sources: {},
    ...over,
  }) as unknown as Recipe;

/** Everything GitHub says about one good pull request with one new recipe; a test changes one thing of it. */
function world() {
  const run = (id: number, wf: string) => ({
    id, path: `.github/workflows/${wf}`, event: "pull_request", head_sha: SHA, head_branch: "recipes/example", status: "completed", conclusion: "success",
    head_repository: { full_name: REPO }, created_at: "2026-12-28T08:00:00Z", run_started_at: "2026-12-28T08:00:00Z", pull_requests: [{ number: 5, base: { ref: "main" } }],
  });
  return {
    pr: { number: 5, state: "open", draft: false, mergeable: true as boolean | null, base: structuredClone(base), head: { ref: "recipes/example", sha: SHA, repo: { full_name: REPO } as { full_name: string } | null }, user: AGENT, labels: [] as { name: string }[], changed_files: 0, commits: 0 },
    files: [
      { filename: "recipes/example.yaml", status: "added", sha: "new" },
      { filename: "icons/example-512.avif", status: "added", sha: "i1" },
      { filename: "icons/example-128.avif", status: "added", sha: "i2" },
      { filename: "mdm/example.json", status: "added", sha: "m" },
    ] as { filename: string; status: string; sha: string; previous_filename?: string }[],
    recipe: recipe(),
    onMain: null as Recipe | null,
    commits: [{ sha: SHA, author: AGENT as typeof AGENT | null, commit: { author: { name: "Agent" } } }],
    commitFiles: {} as Record<string, { filename: string }[]>,
    activity: [
      { activity_type: "push", actor: AGENT, before: OLD, after: SHA },
      { activity_type: "branch_creation", actor: AGENT, before: "0".repeat(40), after: OLD },
    ],
    compare: { status: "ahead", files: [] as { filename: string; status: string }[] },
    events: [] as unknown[],
    reviews: [] as unknown[],
    same: [{ number: 5, head: { sha: SHA } }],
    check: [run(1, "check.yml")],
    recipes: [run(2, "recipes.yml")],
    checkRuns: [{ name: "check", status: "completed", conclusion: "success" }, { name: "icons", status: "completed", conclusion: "skipped" }],
    main: "success",
    report: [{ id: "example", url: "https://download.example.com/Example.dmg" as string | null, install: "passed", failures: [] as string[], flags: ["new recipe"] }],
    cask: null as Record<string, unknown> | null,
    team: null as string | null,
    comments: [] as unknown[],
  };
}
type World = ReturnType<typeof world>;

function deps(w: World): Deps {
  const api: Api = async (method, path) => {
    assert.equal(method, "GET");
    const blob = (r: Recipe) => ({ content: Buffer.from(stringify(r)).toString("base64") });
    const p = path.replace(/[?&](per_page|page)=\d+/g, "");
    if (p === "/pulls/5") return { ...w.pr, changed_files: w.files.length, commits: w.commits.length };
    if (p === "/pulls/5/files") return w.files;
    if (p === "/pulls/5/commits") return w.commits;
    if (p === "/pulls/5/reviews") return w.reviews;
    if (p === "/issues/5/events") return w.events;
    if (p === "/issues/5/comments") return w.comments;
    if (p.startsWith("/pulls?state=all")) return w.same;
    if (p.startsWith("/pulls?state=open")) return [w.pr];
    if (p.startsWith("/activity")) return w.activity;
    if (p.startsWith("/compare/")) return w.compare;
    if (p.startsWith("/actions/workflows/check.yml/runs?branch=main")) return { workflow_runs: [{ conclusion: w.main }] };
    if (p.startsWith("/actions/workflows/check.yml/")) return { workflow_runs: w.check };
    if (p.startsWith("/actions/workflows/recipes.yml/")) return { workflow_runs: w.recipes };
    if (p.endsWith("/check-runs") || p.includes("/check-runs?")) return { total_count: w.checkRuns.length, check_runs: w.checkRuns };
    if (p.startsWith("/commits/")) return { files: w.commitFiles[p.slice(9)] ?? [] };
    if (p === "/git/blobs/new") return blob(w.recipe);
    if (p === "/git/blobs/old") return blob(w.onMain!);
    if (p.startsWith("/contents/recipes/example.yaml?ref=main")) return { sha: "old" };
    throw new Error(`unexpected: ${path}`);
  };
  return { api, reports: async () => w.report, cask: async () => w.cask, team: async () => w.team, now: new Date("2026-12-28T09:00:00Z"), sleep: async () => {} };
}
const outcome = async (change: (w: World) => void = () => {}) => {
  const w = world();
  change(w);
  return judge(5, deps(w));
};
/** A change of a recipe that is already in the catalog. */
const changed = (w: World, over: Record<string, unknown>) => {
  w.files = [{ filename: "recipes/example.yaml", status: "modified", sha: "new" }];
  w.onMain = recipe();
  w.recipe = recipe(over);
  w.report[0]!.flags = ["changed: install"];
};

test("a new recipe of the agent, checked and without points, merges at the checked commit", async () => {
  assert.deepEqual(await outcome(), { do: "merge", sha: SHA, reasons: [] });
});

test("so do a maintainer's own, a decision without a recipe, icons a workflow added, and a changed description", async () => {
  const good: Record<string, (w: World) => void> = {
    maintainer: (w) => { w.pr.user = BAS; },
    decision: (w) => {
      w.files = [{ filename: "declined/thing.yaml", status: "added", sha: "d" }, { filename: "deprecated/example.yaml", status: "added", sha: "e" }];
      w.recipes = [];
    },
    icons: (w) => {
      w.activity.unshift({ activity_type: "push", actor: BOT, before: SHA, after: SHA });
      w.compare.files = [{ filename: "icons/example-512.avif", status: "added" }];
      w.commits.push({ sha: "icon", author: BOT, commit: { author: { name: "bot" } } });
      w.commitFiles.icon = [{ filename: "icons/example-512.avif" }];
    },
    description: (w) => changed(w, { description: "Another description of the same app." }),
    "a base changed before the checks": (w) => { w.events = [{ event: "base_ref_changed", actor: AGENT, created_at: "2026-12-28T07:00:00Z" }]; },
    "same feed, other field": (w) => changed(w, { install: { ...recipe().install, version_from: { type: "sparkle", feed: "https://www.example.com/appcast.xml", version: "version" } } }),
  };
  for (const [name, change] of Object.entries(good)) assert.deepEqual((await outcome(change)).do, "merge", name);
});

test("not for this tool, and silent: drafts, other bases, forks, others' and a workflow's own pull requests, hold, other files", async () => {
  const cases: Record<string, (w: World) => void> = {
    draft: (w) => { w.pr.draft = true; },
    closed: (w) => { w.pr.state = "closed"; },
    "another base": (w) => { w.pr.base.ref = "json-list-choice"; },
    fork: (w) => { w.pr.head.repo = { full_name: "someone/oar-catalog" }; },
    "deleted fork": (w) => { w.pr.head.repo = null; },
    stranger: (w) => { w.pr.user = STRANGER; },
    "the agent's name, another account": (w) => { w.pr.user = { ...AGENT, id: 99 }; },
    "drafted from an app request": (w) => { w.pr.user = BOT; },
    hold: (w) => { w.pr.labels = [{ name: "hold" }]; },
    ...Object.fromEntries(
      ["tools/verify.ts", "docs/reference.md", ".github/workflows/check.yml", "README.md", "schemas/x.json", "keys/catalog-keys.json", "withheld/example.yaml", "ci-overrides/example.yaml", "package.json", "recipes/.hidden.yaml", "recipes/sub/example.yaml", "icons/example-512.png"]
        .map((f) => [f, (w: World) => { w.files.push({ filename: f, status: "modified", sha: "x" }); }]),
    ),
    "moved out of tools": (w) => { w.files.push({ filename: "declined/x.yaml", previous_filename: "tools/verify.ts", status: "renamed", sha: "x" }); },
  };
  for (const [name, change] of Object.entries(cases)) assert.equal((await outcome(change)).do, "skip", name);
});

test("a maintainer decides when anyone else had a hand in it", async () => {
  const cases: Record<string, [(w: World) => void, RegExp]> = {
    "someone else pushed, under the agent's name": [(w) => { w.activity[0]!.actor = STRANGER; }, /someone pushed/],
    "a workflow pushed a recipe": [(w) => { w.activity[0]!.actor = BOT; w.compare.files = [{ filename: "recipes/example.yaml", status: "modified" }]; }, /more than new icons/],
    "a workflow made the branch": [(w) => { w.activity[1]!.actor = BOT; }, /pushed to this branch/],
    "a workflow rewrote the branch": [(w) => { w.activity[0] = { ...w.activity[0]!, activity_type: "force_push", actor: BOT }; }, /pushed to this branch/],
    "the record is cut off": [(w) => { w.activity.pop(); }, /does not go back/],
    "a commit of someone else": [(w) => { w.commits.unshift({ sha: OLD, author: STRANGER, commit: { author: { name: "S" } } }); }, /commits of someone/],
    "a commit without an account": [(w) => { w.commits.unshift({ sha: OLD, author: null, commit: { author: { name: "Nobody" } } }); }, /commits of Nobody/],
    "a drafted commit taken over as it was": [(w) => { w.commits.unshift({ sha: OLD, author: BOT, commit: { author: { name: "bot" } } }); w.commitFiles[OLD] = [{ filename: "recipes/example.yaml" }]; }, /draft a workflow made/],
    "a review asks for changes": [(w) => { w.reviews = [{ user: BAS, state: "CHANGES_REQUESTED" }, { user: BAS, state: "COMMENTED" }]; }, /asks for changes/],
    "the agent took off hold": [(w) => { w.events = [{ event: "unlabeled", label: { name: "hold" }, actor: AGENT }]; }, /not by a maintainer/],
  };
  for (const [name, [change, why]] of Object.entries(cases)) {
    const v = await outcome(change);
    assert.equal(v.do, "person", name);
    assert.match(v.reasons.join("; "), why, name);
  }
  assert.equal((await outcome((w) => { w.events = [{ event: "unlabeled", label: { name: "hold" }, actor: BAS }]; })).do, "merge", "a maintainer took off hold");
});

test("a maintainer decides when the checks are not those of this commit, this pull request and main", async () => {
  const cases: Record<string, (w: World) => void> = {
    "no recipe check on this commit": (w) => { w.recipes = []; },
    "no quick check on this commit": (w) => { w.check = []; },
    "a check of an older commit": (w) => { w.recipes[0]!.head_sha = OLD; },
    "a check started by hand": (w) => { w.recipes[0]!.event = "workflow_dispatch"; },
    "another workflow of the same name": (w) => { w.recipes[0]!.path = ".github/workflows/other.yml"; },
    "a check from another branch": (w) => { w.recipes[0]!.head_branch = "elsewhere"; },
    "a check against another base": (w) => { w.recipes[0]!.pull_requests[0]!.base.ref = "evil"; },
    "a check of two pull requests": (w) => { w.recipes[0]!.pull_requests.push({ number: 6, base: { ref: "evil" } }); },
    "a closed pull request of the same commit": (w) => { w.same.push({ number: 4, head: { sha: SHA } }); },
    "the base was changed after the check": (w) => { w.events = [{ event: "base_ref_changed", actor: AGENT, created_at: "2026-12-28T08:30:00Z" }]; },
    "and the old check was run again": (w) => { w.events = [{ event: "base_ref_changed", actor: AGENT, created_at: "2026-12-28T08:30:00Z" }]; w.recipes[0]!.run_started_at = "2026-12-28T08:40:00Z"; },
    "the recipe check failed": (w) => { w.recipes[0]!.conclusion = "failure"; },
    "the recipe check was cancelled": (w) => { w.recipes[0]!.conclusion = "cancelled"; },
    "any other check failed": (w) => { w.checkRuns.push({ name: "sign", status: "completed", conclusion: "failure" }); },
    "an old check": (w) => { w.recipes[0]!.run_started_at = "2026-12-01T08:00:00Z"; },
    "a conflict": (w) => { w.pr.mergeable = false; },
  };
  for (const [name, change] of Object.entries(cases)) assert.equal((await outcome(change)).do, "person", name);
});

test("waits while a check runs or GitHub does not know yet", async () => {
  const cases: Record<string, (w: World) => void> = {
    "recipe check": (w) => { w.recipes[0]!.status = "in_progress"; },
    "another check": (w) => { w.checkRuns.push({ name: "sign", status: "queued", conclusion: null as unknown as string }); },
    mergeable: (w) => { w.pr.mergeable = null; },
    "last push": (w) => { w.activity.shift(); },
  };
  for (const [name, change] of Object.entries(cases)) assert.equal((await outcome(change)).do, "wait", name);
});

test("asks GitHub again whether it can be merged, and only judges the commit it started with", async () => {
  const again = async (change: (w: World) => void) => {
    const w = world();
    w.pr.mergeable = null;
    return judge(5, { ...deps(w), sleep: async () => change(w) });
  };
  assert.equal((await again((w) => { w.pr.mergeable = true; })).do, "merge");
  assert.equal((await again((w) => { w.pr.mergeable = false; })).do, "person");
  assert.equal((await again((w) => { w.pr.mergeable = true; w.pr.head = { ...w.pr.head, sha: OLD }; })).do, "wait");
});

test("a maintainer decides about removals, others' files and accepted findings", async () => {
  const cases: Record<string, (w: World) => void> = {
    "a recipe goes": (w) => { w.files.push({ filename: "recipes/other.yaml", status: "removed", sha: "x" }); },
    "a decision goes": (w) => { w.files.push({ filename: "deprecated/other.yaml", status: "removed", sha: "x" }); },
    "a decision changes": (w) => { w.files.push({ filename: "declined/other.yaml", status: "modified", sha: "x" }); },
    "a recipe is renamed": (w) => { w.files[0] = { filename: "recipes/example.yaml", previous_filename: "recipes/other.yaml", status: "renamed", sha: "new" }; },
    "another app's icon": (w) => { w.files.push({ filename: "icons/other-128.avif", status: "modified", sha: "x" }); },
    "another app's MDM facts": (w) => { w.files.push({ filename: "mdm/other.json", status: "modified", sha: "x" }); },
    "MDM facts of an app in the catalog": (w) => { changed(w, {}); w.files.push({ filename: "mdm/example.json", status: "modified", sha: "x" }); },
    "an accepted finding": (w) => { w.files.push({ filename: "accepted/example.yaml", status: "added", sha: "x" }); },
  };
  for (const [name, change] of Object.entries(cases)) assert.equal((await outcome(change)).do, "person", name);
});

test("a maintainer decides about every finding of the recipe check it does not know", async () => {
  const flags = [
    "uninstall path does not look like this app's own: ~/Library/Caches/com.other",
    "installed: the signature is valid but fails codesign --strict: x",
    "the newest version was signed 214 days ago (2026-05-27); check that the vendor still supports the app before it is added",
    "the feed says version 2.11.0+0, the app says 2.11.0 (CFBundleShortVersionString); a reader would compare these",
    "Installomator label x expects Team ID AAAAAAAAAA, the recipe says ABCDE12345",
    "new download domain: a.example.com -> b.example.com",
    "the install added launchd job com.example.agent, which is not in uninstall.launchd",
    "changed: accepted/example.yaml, the findings a person accepted for this app",
    "a point the check learns next year",
  ];
  for (const f of flags) assert.equal((await outcome((w) => { w.report[0]!.flags.push(f); })).do, "person", f);
  const cases: Record<string, (w: World) => void> = {
    failure: (w) => { w.report[0]!.failures = ["x"]; },
    "install test skipped": (w) => { w.report[0]!.install = "skipped"; },
    "no download": (w) => { w.report[0]!.url = null; },
    "no result": (w) => { w.report = []; },
    "two results": (w) => { w.report.push(w.report[0]!); },
    "a recipe that does not fit the format": (w) => { w.recipe = recipe({ shell: "rm -rf /" }); },
  };
  for (const [name, change] of Object.entries(cases)) assert.equal((await outcome(change)).do, "person", name);
});

test("a report that hides a point does not help: what the recipe says is worked out again", async () => {
  const quiet = (w: World) => { w.report[0]!.flags = []; };
  const cases: Record<string, (w: World) => void> = {
    "a path of another app": (w) => { w.recipe = recipe({ uninstall: { remove: ["/Applications/Example.app", "/Library/Application Support/Other"] } }); },
    "another Team ID": (w) => changed(w, { team_id: "ZZZZZ99999" }),
    "another bundle ID": (w) => changed(w, { bundle_id: "com.example.other" }),
    "another homepage": (w) => changed(w, { homepage: "https://example.org/" }),
    "major upgrades without asking": (w) => changed(w, { major_upgrade: "auto" }),
    "another feed": (w) => changed(w, { install: { ...recipe().install, version_from: { type: "sparkle", feed: "https://feeds.example.net/appcast.xml" } } }),
    "a download elsewhere": (w) => { w.report[0]!.url = "https://files.example.net/Example.dmg"; },
  };
  for (const [name, change] of Object.entries(cases)) assert.equal((await outcome((w) => { change(w); quiet(w); })).do, "person", name);
});

test("a download away from the homepage needs Installomator's Team ID or Homebrew's own link", async () => {
  const d = (cask: Record<string, unknown> | null, team: string | null = null) => ({ cask: async () => cask, team: async () => team });
  const r = recipe({ sources: { homebrew: "example", installomator: "example" } });
  const at = "https://s3.amazonaws.com/example-files/Example.dmg";
  assert.match((await unknownDownload(r, at, d(null)))!, /neither Installomator nor Homebrew/);
  assert.equal(await unknownDownload(r, at, d(null, "ABCDE12345")), null);
  assert.ok(await unknownDownload(r, at, d(null, "ZZZZZ99999")));
  assert.equal(await unknownDownload(r, at, d({ url: "https://s3.amazonaws.com/example-files/Example-1.0.dmg" })), null);
  assert.ok(await unknownDownload(r, at, d({ url: "https://s3.amazonaws.com/other-files/Example-1.0.dmg" })), "another bucket on the same host");
  // A cask of another vendor's app with the same name says nothing.
  assert.ok(await unknownDownload(r, at, d({ token: "example", url: at, artifacts: [{ uninstall: [{ quit: "org.other.thing" }] }] })));
  // GitHub: the host is everyone's, so the repository counts.
  const gh = (homepage: string) => recipe({ homepage, install: { format: "dmg", app: "Example.app", version_from: { type: "github", repo: "Example/App", asset: "*.dmg" } }, sources: { homebrew: "example" } });
  const asset = "https://release-assets.githubusercontent.com/x/y";
  assert.equal(await unknownDownload(gh("https://github.com/example/app"), asset, d(null)), null);
  assert.ok(await unknownDownload(gh("https://github.com/example/other"), asset, d(null)));
  assert.ok(await unknownDownload(gh("https://www.example.com/"), asset, d(null)));
  assert.equal(await unknownDownload(gh("https://www.example.com/"), asset, d({ url: "https://github.com/example/app/releases/download/v1/Example.dmg" })), null);
});

test("place: whose files, also on a shared host", () => {
  assert.equal(place("https://dl.example.com/a/b.dmg"), "dl.example.com");
  assert.equal(place("https://github.com/Owner/Repo/releases/download/v1/a.dmg"), "github.com/owner/repo");
  assert.equal(place("https://s3-us-west-2.amazonaws.com/bucket/a.dmg"), "s3-us-west-2.amazonaws.com/bucket");
  assert.equal(place("https://f005.backblazeb2.com/file/clip/a.dmg"), "f005.backblazeb2.com/file/clip");
  assert.equal(place("https://release-assets.githubusercontent.com/a/b"), null);
  assert.equal(place("https://github.com/owner"), null);
  assert.equal(place("nothing"), null);
});

test("report.json of another shape is refused, never read as no points", () => {
  const good = { id: "a", url: "https://a.example/", install: "passed", failures: [], flags: [] };
  assert.deepEqual(readResults(JSON.stringify({ results: [good] })), [good]);
  for (const bad of [{}, { results: {} }, { results: [{ ...good, flags: undefined }] }, { results: [{ ...good, failures: "none" }] }, { results: [null] }]) {
    assert.throws(() => readResults(JSON.stringify(bad)));
  }
});

test("a run approves and merges only the judged commit, tells a person once, and writes nothing when it is off", async () => {
  const writes: [string, string, any][] = [];
  const write: Api = async (m, p, b) => { writes.push([m, p, b]); return null; };
  const w = world();
  await sweep(deps(w), write, () => {});
  assert.deepEqual(writes.map(([m, p]) => `${m} ${p}`), ["POST /pulls/5/reviews", "PUT /pulls/5/merge"]);
  assert.equal(writes[0]![2].commit_id, SHA);
  assert.deepEqual(writes[1]![2], { sha: SHA, merge_method: "merge" });

  writes.length = 0;
  const lines: string[] = [];
  await sweep(deps(w), null, (l) => lines.push(l));
  assert.deepEqual(lines, ["#5: would merge"]);

  // A red main stops everything.
  await sweep(deps({ ...world(), main: "failure" }), write, () => {});
  assert.equal(writes.length, 0);

  const p = world();
  p.report[0]!.flags.push("something @new <b>");
  await sweep(deps(p), write, () => {});
  assert.deepEqual(writes.map(([m, q]) => `${m} ${q}`), ["POST /issues/5/comments"]);
  assert.doesNotMatch(writes[0]![2].body, /@new|<b>/);
  p.comments = [{ id: 9, user: { type: "Bot", id: 1 }, body: writes[0]![2].body }];
  writes.length = 0;
  await sweep(deps(p), write, () => {});
  assert.equal(writes.length, 0);
  assert.match(comment({ do: "person", reasons: ["a"] }), /a maintainer decides/);

  // GitHub refuses (a rule of main, a new push): a warning, and the next run looks again.
  lines.length = 0;
  await sweep(deps(world()), async () => { throw new Error("HTTP 405"); }, (l) => lines.push(l));
  assert.match(lines[0]!, /^::warning::#5: HTTP 405/);
});

test("the workflow runs main's code only, reads with its own token and gets its key from an environment", () => {
  const text = readFileSync(join(ROOT, ".github/workflows/merge-recipes.yml"), "utf8");
  const wf = parse(text) as any;
  assert.deepEqual(Object.keys(wf.on).sort(), ["schedule", "workflow_dispatch", "workflow_run"]);
  assert.deepEqual(wf.permissions, {});
  const job = wf.jobs.merge;
  assert.equal(job.if, "github.ref == 'refs/heads/main'");
  assert.equal(job.environment, "recipe-merge");
  for (const level of Object.values(job.permissions)) assert.equal(level, "read");
  assert.equal(job.steps[0].with.ref, "main");
  const app = job.steps.find((s: any) => s.id === "app");
  assert.deepEqual(Object.keys(app.with).filter((k) => k.startsWith("permission-")).sort(), ["permission-contents", "permission-pull-requests"]);
  assert.doesNotMatch(text, /github\.event\./);
});
