// The pure parts of the MDM facts: which designated requirements are accepted, how usage descriptions map to
// services, the entry format and assembling mdm.json. Reading apps only runs on macOS (tools/mdm.ts inspect).
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { test } from "node:test";
import { addInstalled, assemble, localizedKeys, localizedPrivacy, checkMdm, checkMdmEntry, DETECTOR, effectiveDetector, rereadable, checkRequirement, declaredPrivacy, extensionPoint, extensionTypes, fileSignals, networkProviders, foldSignals, hasName, installLocation, nestedBundles, payloadRoots, scanCode, standardRequirement, templatePlists, type MdmEntry } from "./mdm.ts";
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

test("detection 6 reads usage descriptions that are only in localized Info.plist files", () => {
  // Text, as Chrome ships it: no usage key in its Info.plist, all of them in en.lproj/InfoPlist.strings.
  const chrome = '"CFBundleGetInfoString" = "Google Chrome";\nNSCameraUsageDescription = "Once Chrome has access...";\n"NSMicrophoneUsageDescription" = "x = y";\n';
  assert.deepEqual(declaredPrivacy(localizedKeys(Buffer.from(chrome))), ["Camera", "Microphone"]);
  // UTF-16 with and without a byte order mark, and XML.
  assert.deepEqual(declaredPrivacy(localizedKeys(Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(chrome, "utf16le")]))), ["Camera", "Microphone"]);
  assert.deepEqual(declaredPrivacy(localizedKeys(Buffer.from(chrome, "utf16le"))), ["Camera", "Microphone"]);
  assert.deepEqual(declaredPrivacy(localizedKeys(Buffer.from("<plist><dict><key>NSBluetoothAlwaysUsageDescription</key><string>b</string></dict></plist>"))), ["Bluetooth"]);
  // Binary, as Xcode compiles them: a long key, a value in UTF-16, and a .loctable with the keys per language.
  const bin = Buffer.from("YnBsaXN0MDDTAQIDBAUGXENGQnVuZGxlTmFtZV8QGE5TQ2FtZXJhVXNhZ2VEZXNjcmlwdGlvbl8QHk5TTG9jYWxOZXR3b3JrVXNhZ2VEZXNjcmlwdGlvblNGb29eQ2FtZXJhLCBwbGVhc2VvEDYAQQAgAGwAbwBuAGcAIABkAGUAcwBjAHIAaQBwAHQAaQBvAG4AIAB0AGgAYQB0ACAAaQBzACAAbABvAG4AZwBlAHIAIAB0AGgAYQBuACAAZgBpAGYAdABlAGUAbgAgAGMAaABhAHIAcwAgAOkIDxw3WFxrAAAAAAAAAQEAAAAAAAAABwAAAAAAAAAAAAAAAAAAANo=", "base64");
  assert.deepEqual(declaredPrivacy(localizedKeys(bin)), ["Camera", "LocalNetwork"]);
  assert.ok(localizedKeys(bin).includes("A long description that is longer than fifteen chars é"));
  const loctable = Buffer.from("YnBsaXN0MDDSAQIDBlJlblJubNEEBV8QHE5TTWljcm9waG9uZVVzYWdlRGVzY3JpcHRpb25TTWlj0QQHWU1pY3JvZm9vbggNEBMWNTk8AAAAAAAAAQEAAAAAAAAACAAAAAAAAAAAAAAAAAAAAEY=", "base64");
  assert.deepEqual(declaredPrivacy(localizedKeys(loctable)), ["Microphone"]);
  // A broken binary file gives nothing rather than failing.
  assert.deepEqual(localizedKeys(Buffer.concat([Buffer.from("bplist00"), Buffer.alloc(40, 0xff)])), []);

  const dir = mkdtempSync(join(tmpdir(), "lproj-"));
  const app = join(dir, "Foo.app");
  mkdirSync(join(app, "Contents/Resources/en.lproj"), { recursive: true });
  mkdirSync(join(app, "Contents/Resources/nl.lproj"), { recursive: true });
  writeFileSync(join(app, "Contents/Resources/en.lproj/InfoPlist.strings"), chrome);
  writeFileSync(join(app, "Contents/Resources/nl.lproj/InfoPlist.loctable"), loctable);
  writeFileSync(join(app, "Contents/Resources/en.lproj/Localizable.strings"), '"NSLocationUsageDescription" = "not an Info.plist file";');
  assert.deepEqual(localizedPrivacy(app), ["Camera", "Microphone"]);
  assert.deepEqual(localizedPrivacy(join(dir, "Missing.app")), []);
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

const FILTER = 'identifier "org.mozilla.firefox.filter" and anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] /* exists */ and certificate leaf[field.1.2.840.113635.100.6.1.13] /* exists */ and certificate leaf[subject.OU] = "43AQ936H96"';

test("facts of DETECTOR 4: app extensions, the requirement and providers of a system extension, notification senders", () => {
  const v = analysed();
  v.system_extensions = [{ bundle_id: "org.mozilla.firefox.filter", team_id: "43AQ936H96", types: ["network"], designated_requirement: FILTER, network_providers: ["filter-data", "filter-packet"] }];
  v.app_extensions = [{ bundle_id: "org.mozilla.firefox.share", team_id: "43AQ936H96", extension_point: "com.apple.share-services", path: "Contents/PlugIns/Share.appex" }];
  v.notification_senders = ["org.mozilla.firefox"];
  v.declared_privacy = ["MediaLibrary"];
  const e = checkMdmEntry(v, firefox);
  assert.deepEqual(e.system_extensions![0]!.network_providers, ["filter-data", "filter-packet"]);
  assert.equal(e.app_extensions![0]!.extension_point, "com.apple.share-services");
  assert.deepEqual(e.notification_senders, ["org.mozilla.firefox"]);
  // Facts read before DETECTOR 4 do not have them, and are still valid.
  assert.equal("app_extensions" in checkMdmEntry(analysed(), firefox), false);
  // notifications says the same as its senders.
  assert.throws(() => checkMdmEntry({ ...v, notification_senders: [] }, firefox), /exactly when/);
  // A requirement that does not name the extension is refused.
  const w = analysed();
  w.system_extensions = [{ bundle_id: "org.mozilla.firefox.other", team_id: "43AQ936H96", types: ["network"], designated_requirement: FILTER }];
  assert.throws(() => checkMdmEntry(w, firefox));
  assert.throws(() => checkMdmEntry({ ...analysed(), app_extensions: [{ bundle_id: "x.y", team_id: "43AQ936H96", path: "Contents/PlugIns/X.appex" }] }, firefox), /extension_point/);
});

test("the extension point of an app extension and the providers of a network extension come from their Info.plist", () => {
  assert.equal(extensionPoint({ NSExtension: { NSExtensionPointIdentifier: "com.apple.FinderSync" } }), "com.apple.FinderSync");
  assert.equal(extensionPoint({ EXAppExtensionAttributes: { EXExtensionPointIdentifier: "com.apple.fileprovider-nonui" } }), "com.apple.fileprovider-nonui");
  assert.equal(extensionPoint({}), null);
  assert.equal(extensionPoint({ NSExtension: { NSExtensionPointIdentifier: "bad point\n" } }), null);
  assert.deepEqual(networkProviders({ NetworkExtension: { NEProviderClasses: { "com.apple.networkextension.packet-tunnel": "A", "com.apple.networkextension.filter-data": "B" } } }), ["filter-data", "packet-tunnel"]);
  assert.deepEqual(networkProviders(null), []);
  assert.deepEqual(declaredPrivacy(["NSAppleMusicUsageDescription"]), ["MediaLibrary"]);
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

test("an install test also replaces a launchd job the app writes itself", () => {
  const e = checkMdmEntry(analysed(), firefox) as MdmEntry;
  e.background_items!.push({ kind: "unknown", label: "org.mozilla.late", found_in: "template" });
  addInstalled(e, [{ kind: "agent", label: "org.mozilla.late", found_in: "install" }]);
  assert.deepEqual(e.background_items!.map((b) => [b.kind, b.found_in]), [["agent", "install"]]);
});

// --- Background items. Folders shaped like real apps: TeamViewer's package puts its uninstaller in
// /Library/Application Support/TeamViewer, Setapp keeps launchd property lists in the Resources of a helper app.

const put = (root: string, files: Record<string, string>) => {
  for (const [f, body] of Object.entries(files)) {
    mkdirSync(dirname(join(root, f)), { recursive: true });
    writeFileSync(join(root, f), body);
  }
};
const job = (label: string) => `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>Label</key><string>${label}</string><key>ProgramArguments</key><array><string>/x</string></array></dict></plist>`;

test("each payload of a package stands for its component's install-location", () => {
  const d = mkdtempSync(join(tmpdir(), "pkg-"));
  put(d, {
    "TeamViewer.pkg/PackageInfo": `<pkg-info format-version="2" identifier="com.teamviewer.app" install-location="/Applications">`,
    "TeamViewer.pkg/Payload/TeamViewer.app/Contents/Info.plist": "x",
    "Uninstaller.pkg/PackageInfo": `<pkg-info identifier="com.teamviewer.uninstaller" install-location="/Library/Application Support/TeamViewer/">`,
    "Uninstaller.pkg/Payload/TeamViewerUninstaller.app/Contents/Info.plist": "x",
    "Root.pkg/Payload/Library/LaunchDaemons/a.plist": "x",
  });
  assert.deepEqual(payloadRoots(d).map((p) => [relative(d, p.root), p.location]).sort(), [
    ["Root.pkg/Payload", "/"],
    ["TeamViewer.pkg/Payload", "/Applications"],
    ["Uninstaller.pkg/Payload", "/Library/Application Support/TeamViewer"],
  ]);
  writeFileSync(join(d, "bad"), `<pkg-info install-location="../../etc">`);
  assert.equal(installLocation(join(d, "bad")), "/");
  assert.equal(installLocation(join(d, "missing")), "/");
});

test("helper apps inside a bundle and the launchd jobs it writes itself are found", () => {
  const app = join(mkdtempSync(join(tmpdir(), "app-")), "Setapp.app");
  const helper = "Contents/Library/LaunchServices/Setapp.app";
  put(app, {
    "Contents/Info.plist": "<plist><dict><key>Label</key><key>Program</key></dict></plist>",
    [`${helper}/Contents/Info.plist`]: "x",
    [`${helper}/Contents/Resources/com.setapp.DesktopClient.SetappAgent.plist`]: job("com.setapp.DesktopClient.SetappAgent"),
    [`${helper}/Contents/Resources/Settings.plist`]: "<plist><dict><key>Theme</key></dict></plist>",
    "Contents/Library/LaunchAgents/com.setapp.Own.plist": job("com.setapp.Own"),
    "Contents/Resources/Updater.app/Contents/Info.plist": "x",
  });
  assert.deepEqual(nestedBundles(app).map((b) => relative(app, b)), [helper, "Contents/Resources/Updater.app"]);
  assert.deepEqual(templatePlists(app).map((f) => relative(app, f)), [`${helper}/Contents/Resources/com.setapp.DesktopClient.SetappAgent.plist`]);
});

// --- Privacy read from the code. The strings are as they are in real apps (TeamViewer QuickSupport 15.84, 1Password
// 8.12, Rectangle, AppCleaner, Electron 39): an imported C function as _Name, an Objective-C class as
// _OBJC_CLASS_$_Name, a Settings link as x-apple.systempreferences:...?Privacy_Name.
const MACHO = Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 7, 0, 0, 1]);
const macho = (...names: string[]) => Buffer.concat([MACHO, Buffer.from(`\0${names.join("\0")}\0`, "latin1")]);
const levels = (b: Buffer, shown = "Contents/MacOS/App") => fileSignals(b, shown, "macho").map((h) => `${h.service} ${h.level}`).sort();

test("a name in code only counts as a whole word", () => {
  assert.equal(hasName(macho("_OBJC_CLASS_$_SCStream"), "SCStream"), true);
  assert.equal(hasName(macho("_OBJC_CLASS_$_SCStreamConfiguration"), "SCStream"), false);
  assert.equal(hasName(macho("_AXIsProcessTrustedWithOptions"), "AXIsProcessTrusted"), false);
  assert.equal(hasName(macho("x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture"), "Privacy_ScreenCapture"), true);
  assert.equal(hasName(macho("MySCStream"), "SCStream"), false);
});

test("what the app asks for, what it uses and what is only possible", () => {
  // TeamViewer QuickSupport's permission framework: asks for everything it needs.
  assert.deepEqual(levels(macho("_CGRequestScreenCaptureAccess", "_AXIsProcessTrustedWithOptions", "_CGPreflightListenEventAccess", "_CGPreflightPostEventAccess", "Privacy_AllFiles")),
    ["Accessibility requested", "ListenEvent requested", "PostEvent requested", "ScreenCapture requested", "SystemPolicyAllFiles requested"]);
  // Rectangle: moves windows of other apps, and an event tap that may only watch the mouse.
  assert.deepEqual(levels(macho("_AXUIElementCreateApplication", "_AXUIElementSetAttributeValue", "_CGEventTapCreate")), ["Accessibility used", "Accessibility used", "ListenEvent possible"]);
  // AppCleaner checks for Full Disk Access by reading the TCC database.
  assert.deepEqual(levels(macho("/Library/Application Support/com.apple.TCC/TCC.db")), ["SystemPolicyAllFiles used"]);
  assert.deepEqual(levels(macho("_SCContentSharingPicker", "_CGWindowListCopyWindowInfo")), []);
});

test("a web engine or a bundled runtime only makes it possible", () => {
  const electron = macho("getDisplayMedia", "_CGRequestScreenCaptureAccess", "_OBJC_CLASS_$_SCStream", "_AXIsProcessTrusted", "_IOHIDCheckAccess", "_CGEventTapCreate");
  assert.deepEqual(fileSignals(electron, "Contents/Frameworks/Electron Framework.framework/Versions/A/Electron Framework", "macho"), [{ service: "ScreenCapture", level: "possible", name: "CGRequestScreenCaptureAccess (web engine)" }]);
  assert.deepEqual(levels(macho("_CGDisplayCreateImage", "_CGEventPost"), "Contents/Frameworks/QtGui.framework/Versions/A/QtGui"), ["PostEvent possible", "ScreenCapture possible"]);
  assert.deepEqual(levels(macho("_CGDisplayCreateImage"), "Contents/Home/lib/libawt_lwawt.dylib"), ["ScreenCapture possible"]);
  // An Electron app's own JavaScript says what it does with the engine.
  const js = Buffer.from('const{desktopCapturer:e,systemPreferences:t}=require("electron");t.isTrustedAccessibilityClient(!1);t.getMediaAccessStatus("screen")');
  assert.deepEqual(fileSignals(js, "Contents/Resources/app.asar", "script").map((h) => `${h.service} ${h.level} ${h.name}`).sort(),
    ['Accessibility requested isTrustedAccessibilityClient', 'ScreenCapture requested getMediaAccessStatus("screen")', "ScreenCapture used desktopCapturer"]);
});

test("each service keeps its strongest level, with that evidence first", () => {
  const folded = foldSignals([
    { file: "Contents/Frameworks/Electron Framework.framework/Versions/A/Electron Framework", service: "ScreenCapture", level: "possible", name: "SCStream (web engine)" },
    { file: "Contents/Frameworks/index.node", service: "ScreenCapture", level: "requested", name: "CGRequestScreenCaptureAccess" },
    { file: "Contents/MacOS/1password-mcp", service: "Accessibility", level: "requested", name: "AXIsProcessTrusted" },
    { file: "Contents/Frameworks/index.node", service: "Accessibility", level: "used", name: "AXUIElementCreateApplication" },
  ]);
  assert.deepEqual(folded, [
    { service: "Accessibility", level: "requested", evidence: ["Contents/MacOS/1password-mcp: AXIsProcessTrusted"] },
    { service: "ScreenCapture", level: "requested", evidence: ["Contents/Frameworks/index.node: CGRequestScreenCaptureAccess"] },
  ]);
});

test("every Mach-O file of a bundle is read, nothing twice and no link followed", () => {
  const app = join(mkdtempSync(join(tmpdir(), "mdm-scan-")), "Pass.app");
  const put = (rel: string, data: Buffer | string) => {
    mkdirSync(dirname(join(app, rel)), { recursive: true });
    writeFileSync(join(app, rel), data);
  };
  put("Contents/MacOS/Pass", macho("_main"));
  put("Contents/Frameworks/index.node", macho("_CGRequestScreenCaptureAccess", "_AXIsProcessTrustedWithOptions"));
  put("Contents/Frameworks/Electron Framework.framework/Versions/A/Electron Framework", macho("getDisplayMedia", "_CGDisplayStreamCreate", "_AXIsProcessTrusted"));
  symlinkSync("Versions/A/Electron Framework", join(app, "Contents/Frameworks/Electron Framework.framework/Electron Framework"));
  put("Contents/XPCServices/Capture.xpc/Contents/MacOS/Capture", macho("_OBJC_CLASS_$_SCShareableContent"));
  // Not Mach-O: a text file that names an API is no signal.
  put("Contents/Resources/notes.txt", "CGRequestScreenCaptureAccess AXIsProcessTrusted");
  put("Contents/Resources/app.asar", "require('electron').desktopCapturer.getSources()");
  const folded = foldSignals(scanCode(app, (f) => relative(app, f)));
  assert.deepEqual(folded.map((d) => [d.service, d.level, d.evidence]), [
    ["Accessibility", "requested", ["Contents/Frameworks/index.node: AXIsProcessTrustedWithOptions"]],
    ["ScreenCapture", "requested", ["Contents/Frameworks/index.node: CGRequestScreenCaptureAccess"]],
  ]);
  const hits = scanCode(app, (f) => relative(app, f));
  assert.equal(hits.filter((h) => h.file.includes("Electron Framework")).length, 1);
  assert.ok(hits.some((h) => h.file === "Contents/Resources/app.asar" && h.name === "desktopCapturer"));
  assert.ok(hits.some((h) => h.file.startsWith("Contents/XPCServices/") && h.level === "used"));
});

test("privacy read from the code is checked like every other fact, and older facts without it still pass", () => {
  const v = analysed();
  v.detected_privacy = [{ service: "ScreenCapture", level: "requested", evidence: ["Contents/MacOS/firefox: CGRequestScreenCaptureAccess"] }];
  (v.analysed as Record<string, unknown>).detector = 2;
  const e = checkMdmEntry(v, firefox);
  assert.deepEqual([e.detected_privacy, e.analysed!.detector], [v.detected_privacy, 2]);
  assert.equal(checkMdmEntry(analysed(), firefox).detected_privacy, undefined);
  const bad = (d: unknown, re: RegExp) => assert.throws(() => checkMdmEntry({ ...analysed(), detected_privacy: d }, firefox), re);
  bad([{ service: "Dictation", level: "used", evidence: ["x: y"] }], /unknown service/);
  bad([{ service: "ScreenCapture", level: "certain", evidence: ["x: y"] }], /level: not valid/);
  bad([{ service: "ScreenCapture", level: "used", evidence: [] }], /1 to 5 lines/);
  bad([{ service: "ScreenCapture", level: "used", evidence: ["a\nb"] }], /not valid/);
  bad([{ service: "ScreenCapture", level: "used", evidence: ["x: y"] }, { service: "ScreenCapture", level: "possible", evidence: ["x: y"] }], /a service twice/);
  assert.throws(() => checkMdmEntry({ ...analysed(), analysed: { ...(analysed().analysed as object), detector: 1.5 } }, firefox), /detector/);
});

test("detection 5 reads the services with a usage description from the code as well", () => {
  // An app's own code: what it asks for and what it uses.
  assert.deepEqual(levels(macho("_OBJC_CLASS_$_AVCaptureVideoDataOutput", "_OBJC_CLASS_$_AVAudioRecorder", "requestWhenInUseAuthorization", "_OBJC_CLASS_$_CNContactStore")),
    ["AddressBook used", "Camera used", "Location requested", "Microphone used"]);
  assert.deepEqual(levels(macho("_OBJC_CLASS_$_CBCentralManager", "_OBJC_CLASS_$_NWBrowser", "_OBJC_CLASS_$_PHPhotoLibrary", "_OBJC_CLASS_$_SFSpeechRecognizer")),
    ["Bluetooth used", "LocalNetwork used", "Photos used", "SpeechRecognition used"]);
  // EventKit's store alone can be either calendars or reminders; what it asks for says which.
  assert.deepEqual(levels(macho("_OBJC_CLASS_$_EKEventStore")), ["Calendar possible", "Reminders possible"]);
  assert.deepEqual(levels(macho("_OBJC_CLASS_$_EKEventStore", "requestFullAccessToEventsWithCompletion")), ["Calendar possible", "Calendar requested", "Reminders possible"]);
  // Electron's own JavaScript.
  const js = Buffer.from(`systemPreferences.askForMediaAccess("camera");systemPreferences.getMediaAccessStatus('microphone')`);
  assert.deepEqual(fileSignals(js, "Contents/Resources/app.asar", "script").map((h) => `${h.service} ${h.level}`).sort(), ["Camera requested", "Microphone requested"]);
  // Qt (its modules, Python bindings and plugins), FFmpeg and SDL hold these for whoever uses them: only possible.
  for (const path of [
    "Contents/Frameworks/QtCore.framework/Versions/A/QtCore",
    "Contents/Frameworks/PyQt6/QtCore.abi3.so",
    "Contents/Resources/lib/python3.13/site-packages/PySide6/QtCore.cpython-313-darwin.so",
    "Contents/Resources/PyQt6/Qt6/plugins/multimedia/libdarwinmediaplugin.dylib",
    "Contents/PlugIns/permissions/libqdarwincamerapermission.dylib",
    "Contents/Frameworks/libavdevice.63.dylib",
    "Contents/Frameworks/libSDL3.0.dylib",
  ]) assert.deepEqual(levels(macho("_OBJC_CLASS_$_CNContactStore", "_OBJC_CLASS_$_AVCaptureVideoDataOutput"), path), ["AddressBook possible", "Camera possible"], path);
  // An app's own plug-in is not a runtime.
  assert.deepEqual(levels(macho("_OBJC_CLASS_$_AVCaptureVideoDataOutput"), "Contents/PlugIns/Scanner.bundle/Contents/MacOS/Scanner"), ["Camera used"]);
});

test("where facts were read, and a later re-read of their privacy, are recorded and checked", () => {
  const v = analysed();
  const a = v.analysed as Record<string, unknown>;
  Object.assign(a, { detector: 4, platform: "macos", privacy_reread: { at: "2026-12-21T10:00:00Z", detector: 5, platform: "linux" } });
  const e = checkMdmEntry(v, firefox);
  assert.deepEqual([e.analysed!.platform, e.analysed!.privacy_reread], ["macos", { at: "2026-12-21T10:00:00Z", detector: 5, platform: "linux" }]);
  assert.equal(effectiveDetector(e.analysed), 5);
  // A re-read with detection 5 is read again once a newer detection only changed the privacy part; with the current one it is not.
  assert.equal(rereadable(e.analysed), DETECTOR > 5);
  assert.equal(rereadable({ ...e.analysed!, privacy_reread: { ...e.analysed!.privacy_reread!, detector: DETECTOR } }), false);
  const bad = (o: Record<string, unknown>, re: RegExp) => assert.throws(() => checkMdmEntry({ ...v, analysed: { ...a, ...o } }, firefox), re);
  bad({ platform: "windows" }, /analysed\.platform/);
  bad({ privacy_reread: { at: "2026-12-21T10:00:00Z", detector: 4, platform: "linux" } }, /newer detection/);
  bad({ privacy_reread: { at: "2026-12-21T10:00:00Z", detector: 5, platform: "beos" } }, /privacy_reread\.platform/);
  bad({ privacy_reread: { at: "yesterday", detector: 5, platform: "linux" } }, /privacy_reread\.at/);
  bad({ privacy_reread: { at: "2026-12-21T10:00:00Z", detector: 5, platform: "linux", by: "me" } }, /privacy_reread/);
  bad({ source_sha256: null }, /only for facts whose file is known/);
  // Only a re-read of facts read with FULL_DETECTOR or later counts: older ones missed more than the privacy part.
  assert.equal(effectiveDetector({ ...e.analysed!, detector: 3 }), 3);
  assert.equal(effectiveDetector({ ...e.analysed!, privacy_reread: undefined }), 4);
  assert.equal(rereadable({ ...e.analysed!, privacy_reread: undefined }), DETECTOR > 4);
  assert.equal(rereadable({ ...e.analysed!, privacy_reread: undefined, detector: 3 }), false);
  assert.equal(rereadable({ ...e.analysed!, privacy_reread: undefined, source_sha256: null }), false);
  // Facts written before the platform was recorded still pass.
  assert.equal(checkMdmEntry(analysed(), firefox).analysed!.platform, undefined);
});
