// The pure parts of the MDM facts: which designated requirements are accepted, how usage descriptions map to
// services, the entry format and assembling mdm.json. Reading apps only runs on macOS (tools/mdm.ts inspect).
import assert from "node:assert/strict";
import { test } from "node:test";
import { addInstalled, assemble, checkMdm, checkMdmEntry, checkRequirement, declaredPrivacy, extensionTypes, standardRequirement, type MdmEntry } from "./mdm.ts";
import type { Recipe } from "./recipe.ts";

// As codesign -d -r- prints them for real apps.
const FIREFOX = 'identifier "org.mozilla.firefox" and anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] /* exists */ and certificate leaf[field.1.2.840.113635.100.6.1.13] /* exists */ and certificate leaf[subject.OU] = "43AQ936H96"';
const CHROME = '(identifier "com.google.Chrome" or identifier "com.google.Chrome.beta" or identifier "com.google.Chrome.dev" or identifier "com.google.Chrome.canary") and anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] /* exists */ and certificate leaf[field.1.2.840.113635.100.6.1.13] /* exists */ and certificate leaf[subject.OU] = EQHXZ8M8AV';
const ONEPASSWORD = 'anchor apple generic and identifier "com.1password.1password" and (certificate leaf[field.1.2.840.113635.100.6.1.9] /* exists */ or certificate 1[field.1.2.840.113635.100.6.2.6] /* exists */ and certificate leaf[field.1.2.840.113635.100.6.1.13] /* exists */ and certificate leaf[subject.OU] = "2BUA8C4S2C")';

test("the designated requirements of real Developer ID apps are accepted", () => {
  assert.deepEqual(checkRequirement(FIREFOX, "org.mozilla.firefox", "43AQ936H96"), ["org.mozilla.firefox"]);
  assert.deepEqual(checkRequirement(CHROME, "com.google.Chrome", "EQHXZ8M8AV"), ["com.google.Chrome", "com.google.Chrome.beta", "com.google.Chrome.dev", "com.google.Chrome.canary"]);
  assert.deepEqual(checkRequirement(ONEPASSWORD, "com.1password.1password", "2BUA8C4S2C"), ["com.1password.1password"]);
});

test("a requirement for another Team ID or identifier is refused", () => {
  assert.throws(() => checkRequirement(FIREFOX, "org.mozilla.firefox", "EQHXZ8M8AV"), /not allowed|Developer ID shape/);
  assert.throws(() => checkRequirement(FIREFOX, "org.mozilla.thunderbird", "43AQ936H96"), /does not name identifier/);
  assert.throws(() => checkRequirement(ONEPASSWORD, "com.1password.1password", "EQHXZ8M8AV"), /not allowed/);
});

test("a requirement that lets other code through is refused", () => {
  // The Team ID is there, but "or" makes it optional.
  assert.throws(() => checkRequirement(`${FIREFOX} or anchor apple generic`, "org.mozilla.firefox", "43AQ936H96"));
  assert.throws(() => checkRequirement('identifier "org.mozilla.firefox" and anchor apple generic', "org.mozilla.firefox", "43AQ936H96"), /Developer ID shape/);
  assert.throws(() => checkRequirement(FIREFOX.replace("anchor apple generic", "anchor trusted"), "org.mozilla.firefox", "43AQ936H96"), /not allowed/);
  assert.throws(() => checkRequirement(FIREFOX.replace('identifier "org.mozilla.firefox"', '(identifier "org.mozilla.firefox" or identifier "com.evil.app")'), "org.mozilla.firefox", "43AQ936H96"), /unrelated identifiers/);
  assert.throws(() => checkRequirement(`${FIREFOX} and ! certificate leaf[subject.OU] = "43AQ936H96"`, "org.mozilla.firefox", "43AQ936H96"), /not allowed/);
  assert.throws(() => checkRequirement(`${FIREFOX} and (certificate leaf[subject.OU] = "43AQ936H96"`, "org.mozilla.firefox", "43AQ936H96"), /brackets|read/);
  assert.throws(() => checkRequirement(ONEPASSWORD.replace("6.1.9", "6.1.4"), "com.1password.1password", "2BUA8C4S2C"), /not allowed/);
});

test("the standard requirement CI builds has the accepted shape", () => {
  assert.deepEqual(checkRequirement(standardRequirement("com.sonos.macController2", "2G4LW83Q3E"), "com.sonos.macController2", "2G4LW83Q3E"), ["com.sonos.macController2"]);
  assert.throws(() => standardRequirement('x" or anchor apple generic or identifier "y', "2G4LW83Q3E"));
});

test("usage descriptions map to services", () => {
  assert.deepEqual(declaredPrivacy(["CFBundleIdentifier", "NSCameraUsageDescription", "NSMicrophoneUsageDescription", "NSLocationWhenInUseUsageDescription", "NSLocationAlwaysUsageDescription", "NSAppleEventsUsageDescription"]), ["AppleEvents", "Camera", "Location", "Microphone"]);
  assert.deepEqual(declaredPrivacy(["toString", "__proto__"]), []);
});

test("system extension types come from entitlements", () => {
  assert.deepEqual(extensionTypes({ "com.apple.developer.networking.networkextension": ["content-filter-provider-systemextension"] }, null), ["network"]);
  assert.deepEqual(extensionTypes({ "com.apple.developer.endpoint-security.client": true }, null), ["endpoint_security"]);
  assert.deepEqual(extensionTypes({ "com.apple.developer.driverkit": true }, null), ["driver"]);
  assert.deepEqual(extensionTypes({}, null), ["other"]);
});

const firefox = { id: "firefox", bundle_id: "org.mozilla.firefox", team_id: "43AQ936H96" } as Recipe;
const chrome = { id: "google-chrome", bundle_id: "com.google.Chrome", team_id: "EQHXZ8M8AV" } as Recipe;

function analysed(): Record<string, unknown> {
  return {
    id: "firefox",
    status: "analysed",
    analysed: { version: "146.0", at: "2026-12-08T10:00:00Z", source_sha256: "ab".repeat(32), method: "static" },
    code: { identifier: "org.mozilla.firefox", team_id: "43AQ936H96", designated_requirement: FIREFOX },
    helpers: [],
    declared_privacy: ["Camera", "Microphone"],
    system_extensions: [],
    kernel_extensions: [],
    background_items: [],
    notifications: true,
    advice: [],
  };
}

test("an analysed entry passes with every field", () => {
  const e = checkMdmEntry(analysed(), firefox);
  assert.equal(e.status, "analysed");
  assert.deepEqual(e.declared_privacy, ["Camera", "Microphone"]);
});

test("an analysed entry needs every field, also when empty", () => {
  const v = analysed();
  delete v.background_items;
  assert.throws(() => checkMdmEntry(v, firefox), /missing background_items/);
});

test("an entry is refused when it does not fit its recipe", () => {
  assert.throws(() => checkMdmEntry(analysed(), chrome), /id is not/);
  const v = analysed();
  (v.code as Record<string, unknown>).team_id = "EQHXZ8M8AV";
  assert.throws(() => checkMdmEntry(v, firefox), /is not org.mozilla.firefox of Team ID 43AQ936H96/);
  const w = analysed();
  w.declared_privacy = ["FullDiskAccess"];
  assert.throws(() => checkMdmEntry(w, firefox), /unknown service/);
  const x = analysed();
  x.extra = 1;
  assert.throws(() => checkMdmEntry(x, firefox), /unknown field/);
  const y = analysed();
  y.background_items = [{ kind: "agent", found_in: "app" }];
  assert.throws(() => checkMdmEntry(y, firefox), /label or a bundle_id/);
});

test("pending and failed entries carry nothing else", () => {
  assert.deepEqual(checkMdmEntry({ id: "firefox", status: "pending" }, firefox), { id: "firefox", status: "pending" });
  assert.deepEqual(checkMdmEntry({ id: "firefox", status: "failed", reason: "download-failed" }, firefox), { id: "firefox", status: "failed", reason: "download-failed" });
  assert.throws(() => checkMdmEntry({ id: "firefox", status: "failed", reason: "because" }, firefox));
  assert.throws(() => checkMdmEntry({ id: "firefox", status: "pending", code: {} }, firefox), /unknown field/);
});

test("mdm.json lists every recipe, never fails over one entry", () => {
  const warnings: string[] = [];
  const head = { catalog: "oar", sequence: 5, generated_at: "2026-12-08T10:00:00Z", expires_at: "2026-12-22T10:00:00Z" };
  const broken = { id: "zz-broken", bundle_id: "com.example.broken", team_id: "ABCDE12345" } as Recipe;
  const file = assemble(head, [chrome, firefox, broken], (id) => {
    if (id === "firefox") return analysed();
    if (id === "zz-broken") throw new Error("Unexpected token");
    return undefined;
  }, (m) => warnings.push(m));
  assert.deepEqual(file.apps.map((a) => [a.id, a.status]), [["firefox", "analysed"], ["google-chrome", "pending"], ["zz-broken", "failed"]]);
  assert.equal(file.sequence, 5);
  assert.equal(file.expires_at, "2026-12-22T10:00:00Z");
  assert.equal(warnings.length, 1);
  // What assemble writes is what checkMdm accepts, and only that.
  assert.deepEqual(checkMdm(JSON.parse(JSON.stringify(file)), [firefox, chrome, broken]), file);
  assert.throws(() => checkMdm(file, [firefox, chrome]), /no recipe for zz-broken/);
  assert.throws(() => checkMdm(file, [firefox, chrome, broken, { id: "aa-new" } as Recipe]), /missing aa-new/);
});

test("an install test adds launchd jobs and fills in what the recipe named", () => {
  const e = checkMdmEntry(analysed(), firefox) as MdmEntry;
  e.background_items!.push({ kind: "daemon", label: "org.mozilla.updater", found_in: "recipe" });
  addInstalled(e, [
    { kind: "daemon", label: "org.mozilla.updater", program: "/Library/PrivilegedHelperTools/org.mozilla.updater", team_id: "43AQ936H96", found_in: "install" },
    { kind: "agent", label: "org.mozilla.agent", found_in: "install" },
  ]);
  assert.deepEqual(e.background_items!.map((b) => [b.label, b.found_in]), [["org.mozilla.updater", "install"], ["org.mozilla.agent", "install"]]);
  assert.equal(e.analysed!.method, "install");
});
