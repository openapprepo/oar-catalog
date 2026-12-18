// A profile per app from its facts and Apple's schemas (tools/profile.ts), with the capabilities file in the repository.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";
import type { Capabilities } from "./mdm-capabilities.ts";
import { checkMdmEntry, type MdmEntry } from "./mdm.ts";
import { buildProfile, fileName, plistXml, uuidOf } from "./profile.ts";
import type { Recipe } from "./recipe.ts";

const caps = JSON.parse(readFileSync(resolve(import.meta.dirname, "../mdm-capabilities/capabilities.json"), "utf8")) as Capabilities;
const DR = 'identifier "org.mozilla.firefox" and anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] /* exists */ and certificate leaf[field.1.2.840.113635.100.6.1.13] /* exists */ and certificate leaf[subject.OU] = "43AQ936H96"';
const r = { id: "firefox", name: "Firefox & Co", bundle_id: "org.mozilla.firefox", team_id: "43AQ936H96" } as Recipe;
const O = { version: 3, date: "2026-12-18" };

function facts(over: Record<string, unknown> = {}): MdmEntry {
  return checkMdmEntry(
    {
      id: "firefox",
      status: "analysed",
      analysed: { version: "146.0", at: "2026-12-08T10:00:00Z", source_sha256: "ab".repeat(32), method: "install", detector: 4 },
      code: { identifier: "org.mozilla.firefox", team_id: "43AQ936H96", designated_requirement: DR },
      helpers: [],
      declared_privacy: ["Camera", "Location", "SystemPolicyDownloadsFolder"],
      detected_privacy: [
        { service: "ScreenCapture", level: "used", evidence: ["Contents/MacOS/firefox: SCStream"] },
        { service: "ListenEvent", level: "possible", evidence: ["Contents/MacOS/XUL: CGEventTapCreate"] },
        { service: "Accessibility", level: "requested", evidence: ["Contents/MacOS/firefox: AXIsProcessTrusted"] },
      ],
      system_extensions: [{ bundle_id: "org.mozilla.firefox.filter", team_id: "43AQ936H96", types: ["network"] }],
      kernel_extensions: [],
      background_items: [
        { kind: "agent", label: "org.mozilla.updater", program: "Contents/MacOS/updater", team_id: "43AQ936H96", found_in: "app" },
        { kind: "daemon", label: "org.mozilla.unsigned", found_in: "install" },
        { kind: "unknown", label: "org.mozilla.old", found_in: "recipe" },
      ],
      notifications: true,
      notification_senders: ["org.mozilla.firefox", "org.mozilla.firefox.helper"],
      advice: [],
      ...over,
    },
    r,
  );
}

test("the profile grants what the facts ask for and a profile can give on the newest macOS", () => {
  const p = buildProfile(r, facts(), caps, O);
  const granted = Object.fromEntries(p.grants.map((g) => [`${g.capability} ${g.value}`, g.because]));
  // Downloads folder: declared, and a profile can allow it.
  assert.equal(granted["pppc.SystemPolicyDownloadsFolder Allow"], "declares SystemPolicyDownloadsFolder");
  // Screen Recording: only "the user may set it".
  assert.ok(granted["pppc.ScreenCapture AllowStandardUserToSetSystemService"]);
  // Accessibility, deprecated in the profile on macOS 27, still goes in, and in the declaration.
  assert.ok(granted["pppc.Accessibility Allow"]);
  assert.ok(granted["app-settings.privacy.Accessibility Allow"]);
  // Camera: a profile can only deny it, the declaration can default it to Allow. Location only exists there.
  assert.ok(!Object.keys(granted).some((k) => k.startsWith("pppc.Camera")));
  assert.ok(granted["app-settings.privacy.Camera Allow"]);
  assert.ok(granted["app-settings.privacy.Location Always"]);
  // Input Monitoring is only possible: nothing is granted.
  assert.ok(!Object.keys(granted).some((k) => k.includes("ListenEvent")));
  assert.equal(p.file, "Firefox-Co_Permissions_v3.mobileconfig");
  assert.equal(p.display_name, `Firefox & Co – Permissions v3 (schema ${caps.apple.version}, 2026-12-18)`);
  assert.equal(p.identifier, "com.openapprepo.profile.firefox");
  const d = p.declaration as any;
  assert.deepEqual(Object.keys(d.Payload.Privacy.PermissionDefaults), [`org.mozilla.firefox {${DR}}`]);
});

test("the mobileconfig is a property list with one payload per kind, and the same for the same input", () => {
  const p = buildProfile(r, facts(), caps, O);
  assert.equal(buildProfile(r, facts(), caps, O).mobileconfig, p.mobileconfig);
  const xml = p.mobileconfig!;
  assert.match(xml, /<string>Firefox &amp; Co – Permissions v3/);
  for (const t of ["com.apple.TCC.configuration-profile-policy", "com.apple.system-extension-policy", "com.apple.servicemanagement", "com.apple.notificationsettings"]) assert.ok(xml.includes(`<string>${t}</string>`), t);
  assert.ok(!xml.includes("com.apple.syspolicy.kernel-extension-policy"));
  assert.match(xml, /<key>NetworkExtension<\/key>|<string>NetworkExtension<\/string>/);
  // Login items: one Team ID rule, a Label rule for the item whose signer is unknown, nothing for a recipe-only label.
  assert.match(xml, /<string>TeamIdentifier<\/string>\s*<key>RuleValue<\/key>\s*<string>43AQ936H96<\/string>/);
  assert.match(xml, /<string>Label<\/string>\s*<key>RuleValue<\/key>\s*<string>org.mozilla.unsigned<\/string>/);
  assert.ok(!xml.includes("org.mozilla.old"));
  assert.ok(xml.includes("<string>org.mozilla.firefox.helper</string>"));
  // Valid for a real plist reader where there is one.
  try {
    execFileSync("python3", ["-c", "import plistlib,sys; plistlib.loads(sys.stdin.buffer.read())"], { input: xml });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
});

test("the hash changes with what is granted, never with the version or date", () => {
  const a = buildProfile(r, facts(), caps, O);
  assert.equal(buildProfile(r, facts(), caps, { version: 9, date: "2027-01-01" }).hash, a.hash);
  assert.notEqual(buildProfile(r, facts(), caps, { version: 9, date: "2027-01-01" }).mobileconfig, a.mobileconfig);
  assert.notEqual(buildProfile(r, facts({ declared_privacy: ["Camera"] }), caps, O).hash, a.hash);
  // A newer schema that removes a key changes the profile too.
  const gone = structuredClone(caps);
  gone.capabilities.find((c) => c.id === "pppc.PostEvent")!.macos.removed = "1.0";
  gone.capabilities.find((c) => c.id === "pppc.SystemPolicyDownloadsFolder")!.macos.removed = "1.0";
  assert.notEqual(buildProfile(r, facts(), gone, O).hash, a.hash);
});

test("facts read before notification senders existed name the app; an app that needs nothing gets no profile", () => {
  const old = facts({ notification_senders: undefined });
  assert.match(buildProfile(r, old, caps, O).mobileconfig!, /<key>BundleIdentifier<\/key>\s*<string>org.mozilla.firefox<\/string>/);
  const none = buildProfile(r, facts({ declared_privacy: [], detected_privacy: [], system_extensions: [], background_items: [], notifications: false, notification_senders: [] }), caps, O);
  assert.equal(none.mobileconfig, null);
  assert.equal(none.declaration, null);
  assert.deepEqual(none.grants, []);
});

test("names, UUIDs and property lists", () => {
  assert.equal(fileName("Ünïcode App 2", 1), "Unicode-App-2_Permissions_v1.mobileconfig");
  assert.equal(fileName("!!!", 2), "App_Permissions_v2.mobileconfig");
  assert.match(uuidOf("x"), /^[0-9A-F]{8}-[0-9A-F]{4}-5[0-9A-F]{3}-[89AB][0-9A-F]{3}-[0-9A-F]{12}$/);
  assert.notEqual(uuidOf("x"), uuidOf("y"));
  assert.match(plistXml({ a: [true, 1, "<b>"], e: [] }), /<key>a<\/key>\n\t<array>\n\t\t<true\/>\n\t\t<integer>1<\/integer>\n\t\t<string>&lt;b&gt;<\/string>\n\t<\/array>\n\t<key>e<\/key>\n\t<array\/>/);
  assert.throws(() => plistXml({ a: 1.5 }), /whole numbers/);
});
