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

const grantsOf = (p: ReturnType<typeof buildProfile>) => Object.fromEntries(p.grants.map((g) => [`${g.capability} ${g.value}`, g]));
const plistOk = (xml: string) => {
  // Valid for a real plist reader where there is one.
  try {
    execFileSync("python3", ["-c", "import plistlib,sys; plistlib.loads(sys.stdin.buffer.read())"], { input: xml });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
};

test("privacy: only what the code requests or uses, or a person confirmed; never a usage description alone", () => {
  const p = buildProfile(r, facts(), caps, O);
  const granted = grantsOf(p);
  // Declared in the Info.plist only: nothing, in no part.
  for (const k of Object.keys(granted)) assert.ok(!/Camera|Location|SystemPolicyDownloadsFolder/.test(k), k);
  // Screen Recording: only "the user may set it", in the Permissions profile.
  assert.equal(granted["pppc.ScreenCapture AllowStandardUserToSetSystemService"]?.part, "permissions");
  // Accessibility: requested by the code, turned on in the privacy part and as a default in the declaration.
  assert.equal(granted["pppc.Accessibility Allow"]?.part, "privacy");
  assert.match(granted["pppc.Accessibility Allow"]!.because, /its code requests Accessibility \(Contents\/MacOS\/firefox: AXIsProcessTrusted\)/);
  assert.equal(granted["app-settings.privacy.Accessibility Allow"]?.part, "declaration");
  // Input Monitoring is only possible: nothing is granted.
  assert.ok(!Object.keys(granted).some((k) => k.includes("ListenEvent")));
  const d = p.declaration as any;
  assert.deepEqual(Object.keys(d.Payload.Privacy.PermissionDefaults), [`org.mozilla.firefox {${DR}}`]);
  assert.deepEqual(Object.keys(d.Payload.Privacy.PermissionDefaults[`org.mozilla.firefox {${DR}}`]), ["OrganizationJustification", "Accessibility"]);
  assert.equal(d.Identifier, "com.openapprepo.profile.privacy.firefox.app-settings");
  assert.equal(p.declaration_file, "Firefox-Co_Privacy-REVIEW_v3.app-settings.json");

  // Full Disk Access found in the code still needs a person; a person can also confirm what the Info.plist declares.
  const fda = { service: "SystemPolicyAllFiles", level: "requested", evidence: ["Contents/MacOS/firefox: Privacy_AllFiles"] };
  assert.ok(!grantsOf(buildProfile(r, facts({ detected_privacy: [fda] }), caps, O))["pppc.SystemPolicyAllFiles Allow"]);
  const confirmed = grantsOf(buildProfile(r, facts({ detected_privacy: [fda], advice: [{ service: "SystemPolicyAllFiles", target: "app", reason: "Backs up the whole disk." }, { service: "Camera", target: "app", reason: "Scans QR codes with the camera." }] }), caps, O));
  assert.equal(confirmed["pppc.SystemPolicyAllFiles Allow"]?.because, "a person confirmed it: Backs up the whole disk.");
  assert.equal(confirmed["app-settings.privacy.Camera Allow"]?.part, "declaration");
  // A note about a helper is not about the app.
  assert.ok(!grantsOf(buildProfile(r, facts({ detected_privacy: [fda], advice: [{ service: "SystemPolicyAllFiles", target: "Contents/Helpers/x", reason: "The helper reads every file." }] }), caps, O))["pppc.SystemPolicyAllFiles Allow"]);
});

test("three profiles: Permissions grants no data, Privacy says it needs a review, Notifications stay off the lock screen", () => {
  const p = buildProfile(r, facts(), caps, O);
  assert.equal(buildProfile(r, facts(), caps, O).mobileconfig, p.mobileconfig);
  assert.equal(p.file, "Firefox-Co_Permissions_v3.mobileconfig");
  assert.equal(p.display_name, `Firefox & Co – Permissions v3 (schema ${caps.apple.version}, 2026-12-18)`);
  assert.equal(p.identifier, "com.openapprepo.profile.firefox");

  const perm = p.mobileconfig!;
  assert.match(perm, /<string>Firefox &amp; Co – Permissions v3/);
  for (const t of ["com.apple.TCC.configuration-profile-policy", "com.apple.system-extension-policy", "com.apple.servicemanagement"]) assert.ok(perm.includes(`<string>${t}</string>`), t);
  assert.ok(!perm.includes("com.apple.notificationsettings"));
  assert.ok(!perm.includes("<string>Allow</string>"));
  assert.ok(!perm.includes("com.apple.syspolicy.kernel-extension-policy"));
  assert.match(perm, /<string>NetworkExtension<\/string>/);
  // Login items: one rule per item, limited to its signer (the app's Team ID when unknown); never a whole Team ID.
  assert.ok(!/<string>TeamIdentifier<\/string>\s*<key>RuleValue/.test(perm));
  assert.match(perm, /<string>Label<\/string>\s*<key>RuleValue<\/key>\s*<string>org.mozilla.updater<\/string>\s*<key>TeamIdentifier<\/key>\s*<string>43AQ936H96<\/string>/);
  assert.match(perm, /<string>Label<\/string>\s*<key>RuleValue<\/key>\s*<string>org.mozilla.unsigned<\/string>\s*<key>TeamIdentifier<\/key>\s*<string>43AQ936H96<\/string>/);
  assert.ok(!perm.includes("org.mozilla.old"));
  plistOk(perm);

  const priv = p.privacy!;
  assert.equal(priv.file, "Firefox-Co_Privacy-REVIEW_v3.mobileconfig");
  assert.equal(priv.identifier, "com.openapprepo.profile.privacy.firefox");
  assert.match(priv.mobileconfig, /<string>REVIEW BEFORE YOU DEPLOY\./);
  assert.match(priv.mobileconfig, /Accessibility: its code requests Accessibility/);
  assert.match(priv.mobileconfig, /<key>Accessibility<\/key>/);
  assert.ok(!priv.mobileconfig.includes("ScreenCapture"));
  plistOk(priv.mobileconfig);

  const note = p.notifications!;
  assert.equal(note.file, "Firefox-Co_Notifications_v3.mobileconfig");
  assert.equal(note.identifier, "com.openapprepo.profile.notifications.firefox");
  assert.ok(note.mobileconfig.includes("<string>org.mozilla.firefox.helper</string>"));
  assert.match(note.mobileconfig, /<key>ShowInLockScreen<\/key>\s*<false\/>/);
  plistOk(note.mobileconfig);
  // Different identifiers and UUIDs per part, so each can be deployed and replaced on its own.
  const uuids = [perm, priv.mobileconfig, note.mobileconfig].map((x) => x.match(/<key>PayloadUUID<\/key>\s*<string>([^<]+)/)![1]);
  assert.equal(new Set(uuids).size, 3);
});

test("the hash changes with what is granted, never with the version or date", () => {
  const a = buildProfile(r, facts(), caps, O);
  assert.equal(buildProfile(r, facts(), caps, { version: 9, date: "2027-01-01" }).hash, a.hash);
  assert.notEqual(buildProfile(r, facts(), caps, { version: 9, date: "2027-01-01" }).mobileconfig, a.mobileconfig);
  // A usage description changes nothing; a confirmation does.
  assert.equal(buildProfile(r, facts({ declared_privacy: ["Camera"] }), caps, O).hash, a.hash);
  assert.notEqual(buildProfile(r, facts({ advice: [{ service: "Camera", target: "app", reason: "Scans QR codes with the camera." }] }), caps, O).hash, a.hash);
  // A newer schema that removes a key changes the profile too.
  const gone = structuredClone(caps);
  gone.capabilities.find((c) => c.id === "pppc.Accessibility")!.macos.removed = "1.0";
  assert.notEqual(buildProfile(r, facts(), gone, O).hash, a.hash);
});

test("facts read before notification senders existed name the app; an app that needs nothing gets no profile", () => {
  const old = facts({ notification_senders: undefined });
  assert.match(buildProfile(r, old, caps, O).notifications!.mobileconfig, /<key>BundleIdentifier<\/key>\s*<string>org.mozilla.firefox<\/string>/);
  const none = buildProfile(r, facts({ detected_privacy: [], system_extensions: [], background_items: [], notifications: false, notification_senders: [] }), caps, O);
  assert.equal(none.mobileconfig, null);
  assert.equal(none.privacy, null);
  assert.equal(none.notifications, null);
  assert.equal(none.declaration, null);
  assert.deepEqual(none.grants, []);
});

test("names, UUIDs and property lists", () => {
  assert.equal(fileName("Ünïcode App 2", 1), "Unicode-App-2_Permissions_v1.mobileconfig");
  assert.equal(fileName("!!!", 2), "App_Permissions_v2.mobileconfig");
  assert.equal(fileName("X", 2, "privacy"), "X_Privacy-REVIEW_v2.mobileconfig");
  assert.equal(fileName("X", 2, "notifications"), "X_Notifications_v2.mobileconfig");
  assert.match(uuidOf("x"), /^[0-9A-F]{8}-[0-9A-F]{4}-5[0-9A-F]{3}-[89AB][0-9A-F]{3}-[0-9A-F]{12}$/);
  assert.notEqual(uuidOf("x"), uuidOf("y"));
  assert.match(plistXml({ a: [true, 1, "<b>"], e: [] }), /<key>a<\/key>\n\t<array>\n\t\t<true\/>\n\t\t<integer>1<\/integer>\n\t\t<string>&lt;b&gt;<\/string>\n\t<\/array>\n\t<key>e<\/key>\n\t<array\/>/);
  assert.throws(() => plistXml({ a: 1.5 }), /whole numbers/);
});

test("a web browser may let a standard user turn on screen recording for a web engine; any other app may not", () => {
  const engine = { service: "ScreenCapture", level: "possible", evidence: ["Contents/Frameworks/Google Chrome Framework.framework/Versions/159.0/Google Chrome Framework: CGRequestScreenCaptureAccess (web engine)"] };
  const only = { detected_privacy: [engine], system_extensions: [], background_items: [], notification_senders: undefined, notifications: false };
  const screen = (rr: Recipe) => buildProfile(rr, facts(only), caps, O).grants.filter((g) => g.capability === "pppc.ScreenCapture");
  const browser = screen({ ...r, category: "browsers" } as Recipe);
  assert.deepEqual(browser.map((g) => [g.value, g.part]), [["AllowStandardUserToSetSystemService", "permissions"]]);
  assert.match(browser[0]!.because, /it is a web browser, whose pages ask to share the screen through its web engine \(.*\(web engine\)\)/);
  const p = buildProfile({ ...r, category: "browsers" } as Recipe, facts(only), caps, O);
  assert.ok(p.mobileconfig && /AllowStandardUserToSetSystemService/.test(p.mobileconfig));
  // Not for an app that only bundles a web engine, and not for another possible hit in a browser.
  assert.deepEqual(screen({ ...r, category: "communication" } as Recipe), []);
  const runtime = { ...engine, evidence: ["Contents/Frameworks/libavdevice.dylib: CGRequestScreenCaptureAccess (bundled runtime)"] };
  assert.deepEqual(buildProfile({ ...r, category: "browsers" } as Recipe, facts({ ...only, detected_privacy: [runtime] }), caps, O).grants.filter((g) => g.capability === "pppc.ScreenCapture"), []);
});

test("a service with a usage description goes in only when the code uses it and the Info.plist declares it", () => {
  const camera = { service: "Camera", level: "used", evidence: ["Contents/MacOS/firefox: AVCaptureVideoDataOutput"] };
  const keys = (f: MdmEntry) => buildProfile(r, f, caps, O).grants.filter((g) => g.part === "privacy").map((g) => `${g.capability} ${g.value}`);
  const without = keys(facts());
  // Code and usage description: in, with the code as evidence.
  const both = buildProfile(r, facts({ detected_privacy: [camera] }), caps, O).grants.filter((g) => /Camera/.test(g.capability));
  assert.ok(both.length > 0);
  assert.ok(both.every((g) => /its code uses Camera .*AVCaptureVideoDataOutput.*, and it declares a usage description for it/.test(g.because)), JSON.stringify(both));
  // Code without a usage description: macOS would end the app, so nothing.
  assert.ok(!keys(facts({ declared_privacy: [], detected_privacy: [camera] })).some((k) => /Camera/.test(k)));
  // Only inside a bundled runtime: nothing.
  assert.ok(!keys(facts({ detected_privacy: [{ ...camera, level: "possible" }] })).some((k) => /Camera/.test(k)));
  assert.ok(!without.some((k) => /Camera/.test(k)));
});
