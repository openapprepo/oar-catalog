// The published profiles (tools/profiles.ts): a new version only when what a profile grants changed, why it changed,
// the last KEEP versions per app, and the files of kept versions carried over from the branch.
import assert from "node:assert/strict";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import type { Capabilities } from "./mdm-capabilities.ts";
import { checkMdmEntry, type MdmEntry } from "./mdm.ts";
import { INDEX_SCHEMA, KEEP, nextApp, parseApp, PROFILES_SCHEMA, writeProfiles } from "./profiles.ts";
import type { Recipe } from "./recipe.ts";

const caps = JSON.parse(readFileSync(resolve(import.meta.dirname, "../mdm-capabilities/capabilities.json"), "utf8")) as Capabilities;
const DR = 'identifier "org.mozilla.firefox" and anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] /* exists */ and certificate leaf[field.1.2.840.113635.100.6.1.13] /* exists */ and certificate leaf[subject.OU] = "43AQ936H96"';
const r = { id: "firefox", name: "Firefox", bundle_id: "org.mozilla.firefox", team_id: "43AQ936H96" } as Recipe;
const quiet = { id: "quiet", name: "Quiet", bundle_id: "com.example.quiet", team_id: "ABCDE12345" } as Recipe;

function facts(over: Record<string, unknown> = {}, recipe: Recipe = r): MdmEntry {
  return checkMdmEntry(
    {
      id: recipe.id,
      status: "analysed",
      analysed: { version: "146.0", at: "2026-12-08T10:00:00Z", source_sha256: "ab".repeat(32), method: "install", detector: 4 },
      code: { identifier: recipe.bundle_id, team_id: recipe.team_id, designated_requirement: DR.replaceAll("org.mozilla.firefox", recipe.bundle_id!).replace("43AQ936H96", recipe.team_id!) },
      helpers: [],
      declared_privacy: [],
      detected_privacy: [],
      system_extensions: [],
      kernel_extensions: [],
      background_items: [],
      notifications: false,
      advice: [],
      ...over,
    },
    recipe,
  );
}

/** What a person confirmed the app needs: the only way a privacy service goes in on facts like these. */
const confirm = (services: string[]) => services.map((service) => ({ service, target: "app", reason: "A person checked that the app needs this." }));

const withCaps = (commit: string): Capabilities => ({ ...caps, apple: { ...caps.apple, commit } });

test("a new version only when what is granted changed, with the cause", () => {
  const first = nextApp(undefined, r, facts({ advice: confirm(["SystemPolicyDownloadsFolder"]) }), caps, "2026-12-01");
  assert.equal(first.app.current, 1);
  assert.deepEqual(first.app.versions[0]!.causes, ["app", "schema"]);
  assert.deepEqual(first.app.versions[0]!.added, ["pppc.SystemPolicyDownloadsFolder Allow"]);
  assert.equal(first.app.versions[0]!.file, null);
  assert.equal(first.app.versions[0]!.privacy_file, "Firefox_Privacy-REVIEW_v1.mobileconfig");
  assert.equal(first.app.versions[0]!.notifications_file, null);
  assert.equal(first.app.schema, PROFILES_SCHEMA);

  // The same facts read again from a newer app version: nothing new.
  const same = nextApp(first.app, r, facts({ advice: confirm(["SystemPolicyDownloadsFolder"]), analysed: { version: "147.0", at: "2026-12-10T10:00:00Z", source_sha256: "cd".repeat(32), method: "install", detector: 4 } }), caps, "2026-12-10");
  assert.equal(same.made, undefined);
  assert.equal(same.app.current, 1);

  // The app asks for more: version 2, caused by the app.
  const more = nextApp(first.app, r, facts({ advice: confirm(["SystemPolicyDownloadsFolder", "SystemPolicyDesktopFolder"]) }), caps, "2026-12-11");
  assert.equal(more.app.current, 2);
  assert.deepEqual(more.app.versions[0]!.causes, ["app"]);
  assert.deepEqual(more.app.versions[0]!.added, ["pppc.SystemPolicyDesktopFolder Allow"]);
  assert.deepEqual(more.app.versions[0]!.removed, []);
  assert.equal(more.app.versions[0]!.privacy_file, "Firefox_Privacy-REVIEW_v2.mobileconfig");

  // Apple's schemas moved on without changing what is granted: no new version.
  const newer = withCaps("f".repeat(40));
  assert.equal(nextApp(more.app, r, facts({ advice: confirm(["SystemPolicyDownloadsFolder", "SystemPolicyDesktopFolder"]) }), newer, "2026-12-12").made, undefined);
  // They moved on and a profile can no longer allow the Desktop folder: version 3, caused by the schema.
  const fewer = { ...newer, capabilities: newer.capabilities.filter((c) => c.id !== "pppc.SystemPolicyDesktopFolder") };
  const moved = nextApp(more.app, r, facts({ advice: confirm(["SystemPolicyDownloadsFolder", "SystemPolicyDesktopFolder"]) }), fewer, "2026-12-12");
  assert.equal(moved.app.current, 3);
  assert.deepEqual(moved.app.versions[0]!.causes, ["schema"]);
  assert.deepEqual(moved.app.versions[0]!.removed, ["pppc.SystemPolicyDesktopFolder Allow"]);

  // Taking a permission away shows up as removed.
  const less = nextApp(more.app, r, facts({ advice: confirm(["SystemPolicyDesktopFolder"]) }), caps, "2026-12-13");
  assert.deepEqual(less.app.versions[0]!.removed, ["pppc.SystemPolicyDownloadsFolder Allow"]);
});

test("an app with nothing to grant gets no profile, and only the last KEEP versions are kept", () => {
  assert.equal(nextApp(undefined, quiet, facts({}, quiet), caps, "2026-12-01").app.current, null);
  const services = ["SystemPolicyDownloadsFolder", "SystemPolicyDesktopFolder", "SystemPolicyDocumentsFolder", "AddressBook", "Calendar", "Reminders", "Photos", "SystemPolicyNetworkVolumes", "SystemPolicyRemovableVolumes", "MediaLibrary", "SpeechRecognition", "Location", "Bluetooth"];
  let app;
  for (let i = 0; i < services.length; i++) app = nextApp(app, r, facts({ advice: confirm(services.slice(0, i + 1)) }), caps, "2026-12-01").app;
  assert.equal(app!.current, services.length);
  assert.equal(app!.versions.length, KEEP);
  assert.deepEqual(app!.versions.map((v) => v.version), Array.from({ length: KEEP }, (_, i) => services.length - i));
  assert.deepEqual(parseApp(JSON.parse(JSON.stringify(app)), "firefox").current, services.length);
  assert.throws(() => parseApp({ ...app, id: "other" }, "firefox"));
});

test("writeProfiles: the site files, kept files carried over, and apps that left", () => {
  const tmp = mkdtempSync(join(tmpdir(), "profiles-"));
  try {
    const dist = join(tmp, "dist");
    mkdirSync(dist);
    const write = (recipes: Recipe[], entries: MdmEntry[]) => {
      writeFileSync(join(dist, "recipes.json"), JSON.stringify({ recipes }));
      writeFileSync(join(dist, "mdm.json"), JSON.stringify({ apps: entries }));
    };
    write([r, quiet], [facts({ advice: confirm(["SystemPolicyDownloadsFolder"]) }), facts({}, quiet)]);
    assert.deepEqual(writeProfiles(dist, undefined, caps, "2026-12-01T00:00:00Z"), { apps: 1, changed: 1 });
    const out = join(dist, "site", "profiles");
    assert.deepEqual(readdirSync(out).sort(), ["firefox", "index.json"]);
    assert.deepEqual(readdirSync(join(out, "firefox")).sort(), ["Firefox_Privacy-REVIEW_v1.mobileconfig", "index.json"]);
    const index = JSON.parse(readFileSync(join(out, "index.json"), "utf8"));
    assert.equal(index.schema, INDEX_SCHEMA);
    assert.deepEqual(index.apps, [{ id: "firefox", name: "Firefox", current: 1, date: "2026-12-01", file: null }]);

    // The branch as it is now; then the app asks for more and another app left the catalog.
    const branch = join(tmp, "branch");
    rmSync(branch, { recursive: true, force: true });
    mkdirSync(branch);
    for (const f of ["index.json", "Firefox_Privacy-REVIEW_v1.mobileconfig"]) {
      mkdirSync(join(branch, "firefox"), { recursive: true });
      writeFileSync(join(branch, "firefox", f), readFileSync(join(out, "firefox", f)));
    }
    mkdirSync(join(branch, "gone"));
    writeFileSync(join(branch, "gone", "index.json"), JSON.stringify({ ...JSON.parse(readFileSync(join(out, "firefox", "index.json"), "utf8")), id: "gone", name: "Gone" }));
    write([r], [facts({ advice: confirm(["SystemPolicyDownloadsFolder", "AddressBook"]) })]);
    assert.deepEqual(writeProfiles(dist, branch, caps, "2026-12-05T00:00:00Z"), { apps: 2, changed: 1 });
    assert.deepEqual(readdirSync(join(out, "firefox")).sort(), ["Firefox_Privacy-REVIEW_v1.mobileconfig", "Firefox_Privacy-REVIEW_v2.mobileconfig", "index.json"]);
    assert.ok(existsSync(join(out, "gone", "index.json")));
    const app = JSON.parse(readFileSync(join(out, "firefox", "index.json"), "utf8"));
    assert.equal(app.current, 2);
    assert.deepEqual(app.versions[0].added, ["pppc.AddressBook Allow"]);

    // Facts that are pending say nothing: the app keeps what it had.
    const branch2 = join(tmp, "branch2");
    cpSync(out, branch2, { recursive: true });
    write([r], [{ id: "firefox", status: "pending" } as MdmEntry]);
    assert.equal(writeProfiles(dist, branch2, caps, "2026-12-06T00:00:00Z").changed, 0);
    assert.equal(JSON.parse(readFileSync(join(out, "firefox", "index.json"), "utf8")).current, 2);
    assert.ok(existsSync(join(out, "firefox", "Firefox_Privacy-REVIEW_v1.mobileconfig")));
    assert.throws(() => writeProfiles(dist, join(tmp, "missing"), caps, "2026-12-06T00:00:00Z"));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
