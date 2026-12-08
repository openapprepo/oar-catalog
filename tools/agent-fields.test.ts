// The gate on agent-fields.json: a recipe may only use a field the current OAR Agent version knows, because a Mac skips
// a recipe with anything else.
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { AGENT_FIELDS, ALL_FIELDS, checkRecipe, RECIPE_FIELDS, readAgentFields, RecipeError, type AgentFields, type Recipe } from "./recipe.ts";

const good = (): Recipe => ({
  id: "x-app",
  name: "X",
  vendor: "X Inc.",
  bundle_id: "com.x.app",
  team_id: "ABCDE12345",
  homepage: "https://x.example/",
  description: "An app for testing recipes.",
  category: "utilities",
  install: { format: "dmg", app: "X.app", download: "https://x.example/x.dmg", version_from: "download" },
  sources: { installomator: "xapp" },
});
const github = (extra: Record<string, unknown> = {}) => {
  const r = structuredClone(good()) as Record<string, any>;
  delete r.install.download;
  r.install.version_from = { type: "github", repo: "x/x", asset: "X-*.dmg", ...extra };
  return r;
};
const without = (drop: (f: AgentFields) => void): AgentFields => {
  const f = structuredClone(ALL_FIELDS);
  drop(f);
  return f;
};
const LATER = /needs a newer OAR Agent first.*add it to agent-fields\.json once an OAR Agent version reads it/;

test("agent-fields.json is well formed and lists only fields the recipe format knows", () => {
  const f = AGENT_FIELDS();
  assert.match(f.agent_version, /^\d+\.\d+\.\d+$/);
  for (const k of ["top", "updates", "install", "uninstall", "sources"] as const) {
    for (const x of f[k]) assert.ok((RECIPE_FIELDS[k] as readonly string[]).includes(x), `${k}.${x}`);
  }
  for (const [type, fields] of Object.entries(f.version_from)) {
    const all = (RECIPE_FIELDS.version_from as Record<string, readonly string[]>)[type];
    assert.ok(all, `version_from type ${type}`);
    for (const x of fields) assert.ok(all.includes(x), `version_from.${type}.${x}`);
  }
});

test("agent-fields.json for 0.6.0: the format knows nothing more (update this test with agent-fields.json)", () => {
  const f = AGENT_FIELDS();
  assert.equal(f.agent_version, "0.6.0");
  assert.deepEqual(RECIPE_FIELDS.top.filter((x) => !f.top.includes(x)), []);
  assert.deepEqual(RECIPE_FIELDS.version_from.github.filter((x) => !f.version_from.github!.includes(x)), []);
  assert.deepEqual(Object.keys(RECIPE_FIELDS.version_from).filter((t) => !(t in f.version_from)), []);
});

test("a field in the list passes, a field not in it is refused with what to do", () => {
  assert.equal(checkRecipe("x-app.yaml", github({ tag_prefix: "core@" }), ALL_FIELDS).id, "x-app");
  const noTagPrefix = without((f) => (f.version_from.github = f.version_from.github!.filter((x) => x !== "tag_prefix")));
  assert.equal(checkRecipe("x-app.yaml", github(), noTagPrefix).id, "x-app");
  assert.throws(() => checkRecipe("x-app.yaml", github({ tag_prefix: "core@" }), noTagPrefix), (e: Error) => e instanceof RecipeError && /install\.version_from\.tag_prefix/.test(e.message) && LATER.test(e.message));
  // A version_from type the release does not know.
  const noGithub = without((f) => delete f.version_from.github);
  assert.throws(() => checkRecipe("x-app.yaml", github(), noGithub), /install\.version_from\.type github needs a newer OAR Agent first/);
  // Every place is gated: top level, install, uninstall, updates, sources.
  const r = { ...good(), min_macos: "27.2.1", updates: { by: "vendor", reason: "own updater" }, uninstall: { pkgutil: ["com.x.app"] }, install: { ...good().install, self_updates: true }, sources: { installomator: "xapp", homebrew: "x-app" } } as Recipe;
  assert.ok(checkRecipe("x-app.yaml", r, ALL_FIELDS));
  for (const [drop, field] of [
    [(f: AgentFields) => (f.top = f.top.filter((x) => x !== "min_macos")), "min_macos"],
    [(f: AgentFields) => (f.install = f.install.filter((x) => x !== "self_updates")), "install.self_updates"],
    [(f: AgentFields) => (f.uninstall = f.uninstall.filter((x) => x !== "pkgutil")), "uninstall.pkgutil"],
    [(f: AgentFields) => (f.updates = f.updates.filter((x) => x !== "reason")), "updates.reason"],
    [(f: AgentFields) => (f.sources = f.sources.filter((x) => x !== "homebrew")), "sources.homebrew"],
  ] as const) {
    assert.throws(() => checkRecipe("x-app.yaml", r, without(drop)), new RegExp(`${field.replace(".", "\\.")} needs a newer OAR Agent first`), field);
  }
});

test("a field the format does not know is still an unknown field, not a release question", () => {
  assert.throws(() => checkRecipe("x-app.yaml", { ...good(), colour: "blue" }), /colour \(unknown field\)/);
});

test("info: the format takes a mapping of informative data, the gate refuses it until a release knows it", () => {
  const withInfo = (info: unknown) => ({ ...good(), info });
  assert.ok(checkRecipe("x-app.yaml", withInfo({ notes: "Installs a helper.", links: ["https://x.example/docs"] }), ALL_FIELDS));
  for (const bad of ["text", ["a"], null, 1, { long: "x".repeat(2000) }]) {
    assert.throws(() => checkRecipe("x-app.yaml", withInfo(bad), ALL_FIELDS), /info \(a mapping/, JSON.stringify(bad)?.slice(0, 20));
  }
  // OAR Agent 0.6.0 ignores info, so the committed agent-fields.json lets it through; a list without it refuses it.
  assert.ok(checkRecipe("x-app.yaml", withInfo({ notes: "Installs a helper." })));
  const noInfo = without((f) => (f.top = f.top.filter((x) => x !== "info")));
  assert.throws(() => checkRecipe("x-app.yaml", withInfo({ notes: "Installs a helper." }), noInfo), /: info needs a newer OAR Agent first/);
});

test("a broken agent-fields.json is refused", () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-fields-"));
  const write = (v: unknown) => {
    const f = join(dir, `${Math.random()}.json`);
    writeFileSync(f, JSON.stringify(v));
    return f;
  };
  const ok = { ...structuredClone(ALL_FIELDS), agent_version: "1.2.3" };
  assert.equal(readAgentFields(write(ok)).agent_version, "1.2.3");
  assert.throws(() => readAgentFields(write({ ...ok, agent_version: "latest" })), /agent_version/);
  assert.throws(() => readAgentFields(write({ ...ok, top: "id" })), /top must be a list/);
  assert.throws(() => readAgentFields(write({ ...ok, version_from: { github: "type" } })), /version_from/);
  assert.throws(() => readAgentFields(write({ ...ok, extra: [] })), /unknown key extra/);
});
