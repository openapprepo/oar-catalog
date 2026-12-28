// The schemas in schemas/ describe the published files for other tools. These tests keep them true: every file a build
// writes fits its schema, every field and fixed value the checks know is in the schema (and no other), and what the
// checks accept, also the fields no recipe uses yet, the schema accepts too.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { build } from "./build.ts";
import { ANALYSED_KEYS, CODE_SERVICES, PLATFORMS, OPTIONAL_ANALYSED_KEYS, PRIVACY_LEVELS, BACKGROUND_KINDS, checkMdm, EXTENSION_TYPES, FAIL_REASONS, FOUND_IN, standardRequirement, STATUSES, USAGE_KEYS } from "./mdm.ts";
import { CATEGORIES, checkRecipe, FORMATS, INSTALLER_KINDS, RECIPE_FIELDS, UPDATE_MANAGER, VERSION_FROM_TYPES, type Recipe } from "./recipe.ts";
import { readSchema, SCHEMA_FILES, schemaNames, validate, type Schema } from "./schema.ts";
import { APP_KEYS, checkStatus, DEPRECATED_KEYS, FILE_KEYS as STATUS_FILE_KEYS, OPTIONAL_APP_KEYS, OPTIONAL_FILE_KEYS as OPTIONAL_STATUS_FILE_KEYS, OPTIONAL_DEPRECATED_KEYS, OPTIONAL_WITHHELD_KEYS, REASONS, WITHHELD_KEYS, WITHHELD_REASONS } from "./status.ts";
import { assemble, checkVersions, ENTRY_KEYS, FILE_KEYS, OPTIONAL_KEYS } from "./versions.ts";

const recipesSchema = readSchema(SCHEMA_FILES["recipes.json"]);
const catalogSchema = readSchema(SCHEMA_FILES["catalog.json"]);
const mdmSchema = readSchema(SCHEMA_FILES["mdm.json"]);
const versionsSchema = readSchema(SCHEMA_FILES["versions.json"]);
const statusSchema = readSchema(SCHEMA_FILES["status.json"]);

type Obj = Record<string, any>;
const def = (s: Schema, name: string) => (s.$defs as Obj)[name] as Obj;
const fields = (s: Obj) => Object.keys(s.properties).sort();
const sorted = (a: readonly string[]) => [...a].sort();
const HEAD = { catalog: "oar", sequence: 1796465192, generated_at: "2026-12-05T10:00:00Z", expires_at: "2026-12-19T10:00:00Z" };

/** A recipe that passes the check, with every field of the format that fits in one recipe. */
const full = (): Recipe => ({
  id: "x-app",
  name: "X",
  vendor: "X Inc.",
  bundle_id: "com.x.app",
  team_id: "ABCDE12345",
  homepage: "https://x.example/",
  description: "An app for testing recipes.",
  category: "utilities",
  version_key: "CFBundleVersion",
  version_number: "leading",
  min_macos: "13.3",
  min_update_frequency: 365,
  info: { role: UPDATE_MANAGER, anything: ["goes", 1, { here: true }] },
  updates: { by: "vendor", reason: "The vendor's own updater is the only supported way." },
  install: { format: "dmg", app: "X.app", download: "https://x.example/x.dmg", version_from: { type: "extract" }, blocking: ["com.x.app"], self_updates: true, self_updates_when: "background" },
  uninstall: { quit: ["com.x.app"], remove: ["/Applications/X.app"], launchd: ["com.x.helper"], pkgutil: ["com.x.pkg"], remove_user_data: ["~/Library/Application Support/X", "~/Library/Caches/X/X20*"] },
  aliases: ["x"],
  sources: { installomator: "xapp", homebrew: "x-app" },
});

/** One recipe per version_from type, each with the install fields that type takes. */
const everyVersionFrom = (): Recipe[] => {
  const of = (id: string, install: Partial<Recipe["install"]>): Recipe => {
    const r = full();
    return { ...r, id, install: { format: "dmg", app: "X.app", ...install } as Recipe["install"] };
  };
  return [
    of("b-github", { version_from: { type: "github", repo: "x/x", asset: "X-*.dmg", tag_prefix: "core@" } }),
    of("c-sparkle", { version_from: { type: "sparkle", feed: "https://x.example/appcast.xml", version: "version" } }),
    of("d-json", { version_from: { type: "json", url: "https://x.example/v.json", version: "releases[0].version", download: "releases[0].url" } }),
    of("e-electron", { version_from: { type: "electron", feed: "https://x.example/latest-mac.yml", asset: "X-*-arm64.dmg" } }),
    of("f-redirect", { download: "https://x.example/latest", version_from: { type: "redirect" } }),
    of("g-extract", { download: "https://x.example/x.dmg", version_from: { type: "extract" } }),
    of("h-page", { download: "https://cdn.x.example/releases/*/X-*.dmg", version_from: { type: "page", url: "https://x.example/download", version: "X-*.dmg" } }),
    { ...full(), id: "i-pkg", install: { format: "pkg", download: "https://x.example/x.pkg", version_from: { type: "redirect" } } },
    of("j-pkg-in-dmg", { app: undefined, pkg: "Install X.pkg", download: "https://x.example/x.dmg", version_from: { type: "extract" } }),
    of("j-pkg-in-zip", { format: "zip", app: undefined, version_from: { type: "json", url: "https://x.example/v.json", version: "apps[id=38].items[os=mac][max:version].version", download: "apps[id=38].items[os=mac][max:version].files[kind=full].url" } }),
    of("k-installer", { app: undefined, installer: { app: "Install X.app", kind: "installbuilder" }, download: "https://x.example/x.dmg", version_from: { type: "extract" } }),
  ].map((r) => JSON.parse(JSON.stringify(r)) as Recipe);
};

const recipesFile = (recipes: Recipe[]) => ({ schema: "oar.recipes.v1", ...HEAD, recipes });
const fits = (schema: Schema, doc: unknown) => assert.deepEqual(validate(schema, doc), []);
const refused = (schema: Schema, doc: unknown, why: RegExp) => assert.match(validate(schema, doc).join("\n"), why);

test("every schema is JSON Schema 2020-12 with the id it is published under", () => {
  assert.deepEqual(schemaNames(), sorted(Object.values(SCHEMA_FILES)));
  for (const name of schemaNames()) {
    const s = readSchema(name);
    assert.equal(s.$schema, "https://json-schema.org/draft/2020-12/schema");
    assert.equal(s.$id, `https://cdn.openapprepo.com/schemas/${name}`);
    assert.equal((s.properties as Obj).schema.const, name.replace(".schema.json", ""));
  }
});

test("the files a build writes fit their schemas", () => {
  const dist = join(mkdtempSync(join(tmpdir(), "oar-schema-")), "dist");
  build({ dist, warn: () => {} });
  const read = (f: string) => JSON.parse(readFileSync(join(dist, f), "utf8")) as Obj;
  fits(catalogSchema, read("catalog.json"));
  fits(recipesSchema, read("recipes.json"));
  fits(mdmSchema, read("mdm.json"));
  const recipes = read("recipes.json");
  // A reader that does not know this field leaves the app out, so it never goes into the published file.
  assert.deepEqual((recipes.recipes as Obj[]).filter((r) => "min_update_frequency" in r), []);
  fits(versionsSchema, assemble({ catalog: recipes.catalog, sequence: recipes.sequence, generated_at: recipes.generated_at, recipes: recipes.recipes }, undefined, undefined));
  // The schemas go out with the build, for the page on cdn.openapprepo.com.
  for (const name of schemaNames()) assert.deepEqual(read(`schemas/${name}`), readSchema(name));
});

test("the recipe schema names exactly the fields and fixed values of the recipe check", () => {
  const recipe = def(recipesSchema, "recipe");
  assert.deepEqual(fields(recipe), sorted(RECIPE_FIELDS.top));
  for (const part of ["updates", "install", "uninstall", "sources"] as const) assert.deepEqual(fields(recipe.properties[part]), sorted(RECIPE_FIELDS[part]), part);
  assert.deepEqual(recipe.properties.category.enum, [...CATEGORIES]);
  assert.deepEqual(recipe.properties.info.properties.role.enum, [UPDATE_MANAGER]);
  assert.deepEqual(recipe.properties.install.properties.format.enum, [...FORMATS]);
  assert.deepEqual(recipe.properties.install.properties.installer.properties.kind.enum, Object.keys(INSTALLER_KINDS));
  assert.deepEqual(fields(recipe.properties.install.properties.installer), sorted(RECIPE_FIELDS.installer));
  const shapes = def(recipesSchema, "versionFrom").oneOf as Obj[];
  assert.deepEqual(sorted(shapes.map((s) => s.const ?? s.properties.type.const)), sorted(VERSION_FROM_TYPES));
  for (const s of shapes.filter((x) => x.properties)) assert.deepEqual(fields(s), sorted(RECIPE_FIELDS.version_from[s.properties.type.const as keyof typeof RECIPE_FIELDS.version_from]), s.properties.type.const);
});

test("the MDM schema names exactly the fields and fixed values of the MDM check", () => {
  const analysed = def(mdmSchema, "analysed");
  assert.deepEqual(fields(analysed), sorted([...ANALYSED_KEYS, ...OPTIONAL_ANALYSED_KEYS]));
  assert.deepEqual(sorted(analysed.required), sorted(ANALYSED_KEYS));
  assert.deepEqual(sorted(["pending", "failed", "analysed"].map((n) => def(mdmSchema, n).properties.status.const)), sorted(STATUSES));
  assert.deepEqual(def(mdmSchema, "failed").properties.reason.enum, [...FAIL_REASONS]);
  const p = analysed.properties;
  assert.deepEqual(p.background_items.items.properties.kind.enum, [...BACKGROUND_KINDS]);
  assert.deepEqual(p.background_items.items.properties.found_in.enum, [...FOUND_IN]);
  assert.deepEqual(p.system_extensions.items.properties.types.items.enum, [...EXTENSION_TYPES]);
  assert.deepEqual(p.declared_privacy.items.enum, [...new Set(Object.values(USAGE_KEYS))].sort());
  assert.deepEqual(p.detected_privacy.items.properties.service.enum, [...CODE_SERVICES]);
  assert.deepEqual(p.detected_privacy.items.properties.level.enum, [...PRIVACY_LEVELS]);
  assert.deepEqual(fields(p.analysed), sorted(["version", "at", "source_sha256", "method", "detector", "platform", "privacy_reread"]));
  assert.deepEqual(p.analysed.properties.platform.enum, [...PLATFORMS]);
  assert.deepEqual(p.analysed.properties.privacy_reread.properties.platform.enum, [...PLATFORMS]);
  assert.deepEqual(fields(p.analysed.properties.privacy_reread), sorted(["at", "detector", "platform"]));
});

test("the versions schema names exactly the fields of the versions check", () => {
  assert.deepEqual(fields(versionsSchema as Obj), sorted([...FILE_KEYS, "seen"]));
  assert.deepEqual(sorted(versionsSchema.required as string[]), sorted(FILE_KEYS));
  const entry = (versionsSchema.properties as Obj).versions.items;
  assert.deepEqual(fields(entry), sorted([...ENTRY_KEYS, ...OPTIONAL_KEYS]));
  assert.deepEqual(sorted(entry.required), sorted(ENTRY_KEYS));
});

test("the status schema names exactly the fields and reasons of the status check, and a full status file fits it", () => {
  assert.deepEqual(fields(statusSchema as Obj), sorted([...STATUS_FILE_KEYS, ...OPTIONAL_STATUS_FILE_KEYS]));
  assert.deepEqual(sorted(statusSchema.required as string[]), sorted(STATUS_FILE_KEYS));
  const entry = (statusSchema.properties as Obj).apps.items;
  assert.deepEqual(fields(entry), sorted([...APP_KEYS, ...OPTIONAL_APP_KEYS]));
  assert.deepEqual(fields(entry.properties.deprecated), sorted([...DEPRECATED_KEYS, ...OPTIONAL_DEPRECATED_KEYS]));
  assert.deepEqual(sorted(entry.properties.deprecated.required as string[]), sorted(DEPRECATED_KEYS));
  assert.deepEqual(entry.properties.deprecated.properties.reason.enum, [...REASONS]);
  assert.deepEqual(fields(entry.properties.withheld), sorted([...WITHHELD_KEYS, ...OPTIONAL_WITHHELD_KEYS]));
  assert.deepEqual(sorted(entry.properties.withheld.required as string[]), sorted(WITHHELD_KEYS));
  assert.deepEqual(entry.properties.withheld.properties.reason.enum, [...WITHHELD_REASONS]);
  const doc = { schema: "oar.status.v1", catalog: "oar", sequence: 1, generated_at: "2027-07-01T00:00:00Z", apps: [{ id: "x-app", install_failing_since: "2027-06-20T00:00:00Z", deprecated: { since: "2027-06-01T00:00:00Z", reason: "install-failing", removed_after: "2027-08-30T00:00:00Z" } }] };
  assert.deepEqual(checkStatus(doc, [full()]), doc);
  const withSuccessor = { ...doc, apps: [{ id: "x-app", deprecated: { since: "2027-06-01T00:00:00Z", reason: "maintainer", removed_after: "2027-08-30T00:00:00Z", successor: "y-app" } }] };
  assert.deepEqual(checkStatus(withSuccessor, [full(), { ...full(), id: "y-app" }]), withSuccessor);
  fits(statusSchema, withSuccessor);
  const withheld = { ...doc, apps: [{ id: "x-app", withheld: { version: "2.4.1", since: "2027-06-01T00:00:00Z", reason: "not-notarised", issue: 7 } }] };
  assert.deepEqual(checkStatus(withheld, [full()]), withheld);
  fits(statusSchema, withheld);
  fits(statusSchema, doc);
});

test("a recipe with every field, and one of every version_from type, passes the check and fits the schema", () => {
  const { version_number: _, ...noLeading } = full();
  const bundle: Recipe = {
    ...noLeading,
    id: "z-bundle",
    bundle_id: "com.x.filesystems.fs.x",
    install: { format: "dmg", pkg: "Install X.pkg", bundle: "/Library/Filesystems/x.fs", download: "https://x.example/x.dmg", version_from: { type: "extract" } },
    uninstall: { remove: ["/Library/Filesystems/x.fs", "/Library/PreferencePanes/X.prefPane"], pkgutil: ["com.x.core"], vendor_script: "Contents/Resources/uninstall.sh" },
  };
  const tool: Recipe = {
    ...noLeading,
    id: "z-tool",
    kind: "tool",
    component_type: "cli",
    bundle_id: "com.x.cli",
    install: { format: "pkg", receipt: "com.x.cli", binary: "/usr/local/x-cli/x", binary_identifier: "x", download: "https://x.example/x.pkg", version_from: { type: "extract" } },
    uninstall: { remove: ["/usr/local/bin/x", "/usr/local/share/zsh/site-functions/_x"], pkgutil: ["com.x.cli"], remove_user_data: ["~/.config/x", "~/.x", "~/Library/Caches/X"] },
  };
  const recipes = [full(), ...everyVersionFrom(), { ...noLeading, id: "z-build", version_build: "suffix", version_key: "CFBundleShortVersionString", major_upgrade: "confirm" } as Recipe, { ...bundle, kind: "bundle", component_type: "driver" } as Recipe, tool];
  // Every field of the format is in at least one of them, so none goes untested.
  const seen = new Set(recipes.flatMap((r) => [...Object.keys(r), ...Object.keys(r.install).map((k) => `install.${k}`), ...Object.keys(r.uninstall ?? {}).map((k) => `uninstall.${k}`)]));
  for (const k of RECIPE_FIELDS.top) assert.ok(seen.has(k), k);
  for (const k of RECIPE_FIELDS.install) assert.ok(seen.has(`install.${k}`), k);
  for (const k of RECIPE_FIELDS.uninstall) assert.ok(seen.has(`uninstall.${k}`), k);
  for (const r of recipes) checkRecipe(`${r.id}.yaml`, structuredClone(r));
  fits(recipesSchema, recipesFile(recipes));
});

test("what the recipe check refuses for its shape, the schema refuses too", () => {
  const broken: [string, (r: Obj) => void, RegExp][] = [
    ["an unknown field", (r) => (r.auto_updates = true), /auto_updates: unknown field/],
    ["an unknown install field", (r) => (r.install.script = "x"), /fits none|unknown field/],
    ["a role that does not exist", (r) => (r.info = { role: "updatemanager" }), /info/],
    ["a category that does not exist", (r) => (r.category = "games"), /category/],
    ["a version_from type that does not exist", (r) => (r.install.version_from = { type: "scrape" }), /version_from/],
    ["download, which is no longer a way to find the version", (r) => (r.install.version_from = "download"), /version_from/],
    ["download as a mapping", (r) => (r.install.version_from = { type: "download" }), /version_from/],
    ["a Team ID in lowercase", (r) => (r.team_id = "abcde12345"), /team_id/],
    ["a major_upgrade value that does not exist", (r) => (r.major_upgrade = "silent"), /major_upgrade/],
    ["a homepage over http", (r) => (r.homepage = "http://x.example/"), /homepage/],
    ["removal outside the allowed roots", (r) => (r.uninstall.remove = ["/usr/bin/x"]), /uninstall\.remove/],
    ["user data outside ~/Library", (r) => (r.uninstall.remove_user_data = ["~/Documents/X"]), /remove_user_data/],
    ["no sources", (r) => delete r.sources, /has no sources/],
  ];
  for (const [what, change, why] of broken) {
    const r = full() as Obj;
    change(r);
    assert.throws(() => checkRecipe("x-app.yaml", structuredClone(r)), what);
    refused(recipesSchema, recipesFile([r as Recipe]), why);
  }
});

test("an MDM file with every kind of entry passes the check and fits the schema", () => {
  const recipes = [
    { id: "a-pending", bundle_id: "com.a.app", team_id: "ABCDE12345" },
    { id: "b-failed", bundle_id: "com.b.app", team_id: "ABCDE12345" },
    { id: "c-analysed", bundle_id: "com.c.app", team_id: "ABCDE12345" },
    { id: "d-unknown", bundle_id: "com.d.app", team_id: "ABCDE12345" },
  ] as Recipe[];
  const dr = (id: string, team = "ABCDE12345") => standardRequirement(id, team);
  const doc = {
    schema: "oar.mdm.v1",
    ...HEAD,
    apps: [
      { id: "a-pending", status: "pending" },
      { id: "b-failed", status: "failed", reason: "not-verified" },
      {
        id: "c-analysed",
        status: "analysed",
        analysed: { version: "1.2 (34)", at: "2026-12-05T09:00:00Z", source_sha256: "ab".repeat(32), method: "install", detector: 2 },
        code: { identifier: "com.c.app", team_id: "ABCDE12345", designated_requirement: dr("com.c.app"), requirement_from: "catalog" },
        helpers: [
          { path: "Contents/Library/LoginItems/Helper.app", identifier_type: "bundleID", identifier: "com.c.helper", team_id: "ABCDE12345", designated_requirement: dr("com.c.helper") },
          { path: "/Library/PrivilegedHelperTools/com.other.tool", identifier_type: "path", identifier: "com.other.tool", team_id: "ZYXWV98765", designated_requirement: dr("com.other.tool", "ZYXWV98765") },
        ],
        declared_privacy: ["Camera", "SystemPolicyDownloadsFolder"],
        detected_privacy: [
          { service: "Accessibility", level: "requested", evidence: ["Contents/MacOS/C: AXIsProcessTrustedWithOptions"] },
          { service: "ScreenCapture", level: "possible", evidence: ["Contents/Frameworks/Electron Framework.framework/Versions/A/Electron Framework: SCStream (web engine)"] },
        ],
        system_extensions: [{ bundle_id: "com.c.app.filter", team_id: "ABCDE12345", types: ["network", "endpoint_security"] }],
        kernel_extensions: [{ bundle_id: "com.c.kext", team_id: "ABCDE12345" }],
        background_items: [
          { kind: "daemon", label: "com.c.daemon", program: "/Library/PrivilegedHelperTools/com.c.daemon", team_id: "ABCDE12345", found_in: "install" },
          { kind: "login_item", label: "com.c.helper", bundle_id: "com.c.helper", program: "Contents/Library/LoginItems/Helper.app", found_in: "app" },
          { kind: "agent", bundle_id: "com.c.agent", found_in: "package" },
          { kind: "unknown", label: "com.c.late", found_in: "recipe" },
        ],
        notifications: false,
        advice: [{ service: "Accessibility", target: "app", reason: "It moves windows of other apps." }],
      },
      {
        id: "d-unknown",
        status: "analysed",
        analysed: { version: null, at: "2026-12-05T09:00:00Z", source_sha256: null, method: "static" },
        code: { identifier: "com.d.app", team_id: "ABCDE12345", designated_requirement: dr("com.d.app") },
        helpers: [],
        declared_privacy: [],
        system_extensions: [],
        kernel_extensions: [],
        background_items: [],
        notifications: true,
        advice: [],
      },
    ],
  };
  checkMdm(structuredClone(doc), recipes);
  fits(mdmSchema, doc);

  const change = (f: (d: Obj) => void) => {
    const d = structuredClone(doc) as Obj;
    f(d);
    assert.throws(() => checkMdm(structuredClone(d), recipes));
    assert.notDeepEqual(validate(mdmSchema, d), []);
  };
  change((d) => (d.apps[0].reason = "download-failed"));
  change((d) => (d.apps[1].reason = "unlucky"));
  change((d) => delete d.apps[2].advice);
  change((d) => (d.apps[2].profile = "<plist/>"));
  change((d) => (d.apps[2].declared_privacy = ["FullDiskAccess"]));
  change((d) => delete d.apps[2].background_items[3].label);
  change((d) => (d.apps[2].background_items[0].found_in = "rumour"));
  change((d) => (d.apps[2].system_extensions[0].types = []));
});

test("a versions file with every field passes the check and fits the schema", () => {
  const recipes = everyVersionFrom();
  const doc = {
    schema: "oar.versions.v1",
    catalog: "oar",
    sequence: 1796465192,
    generated_at: "2026-12-05T10:00:00Z",
    versions: [
      { id: "g-extract", version: "134.0.1+123", download: "https://x.example/x.dmg", size: 139128902, last_modified: "2026-12-03T15:39:51Z", etag: '"5f1c-abc"', app_signed_at: "2026-12-03T15:31:07Z", first_seen: "2026-12-03T18:02:11Z", last_seen: "2026-12-05T10:00:00Z" },
    ],
    seen: [{ id: "h-page", version: "4.2.1", first_seen: "2026-12-01T06:00:00Z" }],
  };
  assert.deepEqual(checkVersions(structuredClone(doc), recipes), doc);
  fits(versionsSchema, doc);
  const page = { ...doc, versions: [{ id: "h-page", version: "4.2.1", download: "https://cdn.x.example/releases/4.2/X-4.2.1.dmg" }], seen: undefined };
  delete (page as Obj).seen;
  assert.deepEqual(checkVersions(structuredClone(page), recipes), page);
  fits(versionsSchema, page);
  // The recipes a Mac reads itself are listed too, with the link their own source names, which may be a long one.
  const long = `https://cdn.x.example/${"a".repeat(900)}.dmg`;
  const read = { ...page, versions: [{ id: "b-github", version: "1.2.3", download: "https://github.com/x/x/releases/download/core%401.2.3/X-1.2.3.dmg" }, { id: "d-json", version: "2.0", download: long }] };
  assert.deepEqual(checkVersions(structuredClone(read), recipes), read);
  fits(versionsSchema, read);

  const change = (f: (d: Obj) => void) => {
    const d = structuredClone(doc) as Obj;
    f(d);
    assert.throws(() => checkVersions(structuredClone(d), recipes));
    assert.notDeepEqual(validate(versionsSchema, d), []);
  };
  change((d) => (d.expires_at = "2026-12-19T10:00:00Z"));
  change((d) => (d.versions[0].install = "now"));
  change((d) => (d.versions[0].sha256 = "ab".repeat(32)));
  change((d) => (d.versions[0].etag = 'W/"weak"'));
  change((d) => (d.versions[0].size = 0));
  change((d) => (d.versions[0].version = "0.1.936-beta"));
  change((d) => (d.versions[0].version = "2026.11.261430-latest"));
  change((d) => (d.versions[0].last_modified = "Thu, 03 Dec 2026 15:39:51 GMT"));
  change((d) => (d.seen = []));
});

test("the catalog schema refuses what a reader of catalog.json should refuse", () => {
  const app = {
    id: "x-app", name: "X", vendor: "X Inc.", bundle_id: "com.x.app", team_id: "ABCDE12345", category: "utilities", labels: {},
    icon: { avif_512: "icons/x-app-512.avif", sha256_512: "ab".repeat(32), bytes_512: 11000, avif_128: "icons/x-app-128.avif", sha256_128: "cd".repeat(32), bytes_128: 3000 },
  };
  const doc = (over: Obj = {}) => ({ schema: "oar.catalog.v1", ...HEAD, apps: [{ ...app, ...over }] });
  fits(catalogSchema, doc());
  fits(catalogSchema, doc({ labels: { installomator: "xapp" } }));
  refused(catalogSchema, doc({ install: { download: "https://x.example/x.dmg" } }), /install: unknown field/);
  refused(catalogSchema, doc({ icon: { ...app.icon, avif_512: "https://evil.example/x.avif" } }), /avif_512/);
  refused(catalogSchema, doc({ icon: { ...app.icon, bytes_128: 5_000_000 } }), /bytes_128/);
  refused(catalogSchema, { ...doc(), schema: "oar.recipes.v1" }, /schema/);
});

test("the validator refuses a schema keyword it does not check", () => {
  assert.throws(() => validate({ type: "string", format: "uri" }, "x"), /does not check/);
  assert.throws(() => validate({ $ref: "other.json#/x" }, "x"), /only references inside/);
  assert.deepEqual(validate({ oneOf: [{ type: "string" }, { minLength: 1 }] }, "x").length, 1);
});
