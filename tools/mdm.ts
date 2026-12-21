// MDM facts per app: what an administrator needs to allow an app through MDM profiles (privacy permissions, system
// extensions, background items, notifications), read from the vendor's signed app on a throwaway macOS runner.
//
// The facts are data an administrator can check against the app themselves. They say what an app may need at most,
// never what an organisation should grant: that stays the administrator's choice. A profile is never part of this.
//
// Two parts:
//   inspect()        macOS only. Reads one app (and, for a pkg recipe, the whole expanded payload) without running
//                    any of it: code signatures with codesign, property lists with plutil, linked frameworks with otool,
//                    and the names of guarded APIs in every Mach-O file for privacy permissions that have no usage
//                    description (scanCode, the only part of reading an app that also runs on Linux).
//   checkMdmEntry()  The one place that decides what an entry may say. Everything from a runner is untrusted input
//                    and goes through it, also the files in mdm/ that people edit by hand.
//
// mdm/<id>.json holds the facts of one recipe. mdm.json lists every recipe in the catalog: an app that was looked at
// and needs nothing has an entry with empty lists, an app that was not looked at yet is "pending". A missing or broken
// mdm/<id>.json never stops a build; its app is listed as "pending" or "failed".
//
// mdm.json is published and signed next to recipes.json: tools/build.ts writes it (assemble) with the same catalog,
// sequence, generated_at and expires_at, and tools/sign.ts signs it only after checkMdmIn, which tools/check-signature.ts
// runs again before anything is published.
//
// Usage:
//   node tools/mdm.ts check                    checks every file in mdm/ and lists what is pending
// The facts themselves are made by tools/verify.ts --mdm <dir>, which downloads and checks each app first. After every app
// update tools/mdm-refresh.ts reads them again and opens a pull request only when the facts changed, so `analysed` names
// the version and file the facts were last read from with this result, not the last version that was checked.
import { execFileSync } from "node:child_process";
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, realpathSync, statSync } from "node:fs";
import { basename, join, relative, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { parse } from "yaml";
import { checkRecipe, type Recipe } from "./recipe.ts";

const ROOT = resolve(import.meta.dirname, "..");
export const MDM_FILE = "mdm.json";
export const MDM_SCHEMA = "oar.mdm.v1";
/** No single mdm/<id>.json is read when larger than this. */
const MAX_ENTRY_BYTES = 256 * 1024;
const MAX_ITEMS = 100;
const MAX_TEXT = 2000;

// ---------------------------------------------------------------------------------------------------------------
// Privacy permissions an app declares through usage descriptions in its Info.plist (or, from DETECTOR 6, only in
// its localized InfoPlist.strings), by the service name of the
// privacy profile (com.apple.TCC.configuration-profile-policy) or, from macOS 27, of the app settings declaration.
// A declared permission is what the app may ask for, not what it should get. Full Disk Access, Accessibility,
// Screen Recording, Input Monitoring and App Management have no usage description, so they never show up here: those
// are read from the app's code instead (CODE_SIGNALS below, detected_privacy).
export const USAGE_KEYS: Readonly<Record<string, string>> = {
  NSAppleEventsUsageDescription: "AppleEvents",
  NSAppleMusicUsageDescription: "MediaLibrary",
  NSBluetoothAlwaysUsageDescription: "Bluetooth",
  NSBluetoothPeripheralUsageDescription: "Bluetooth",
  NSCalendarsUsageDescription: "Calendar",
  NSCalendarsFullAccessUsageDescription: "Calendar",
  NSCalendarsWriteOnlyAccessUsageDescription: "Calendar",
  NSCameraUsageDescription: "Camera",
  NSContactsUsageDescription: "AddressBook",
  NSDesktopFolderUsageDescription: "SystemPolicyDesktopFolder",
  NSDocumentsFolderUsageDescription: "SystemPolicyDocumentsFolder",
  NSDownloadsFolderUsageDescription: "SystemPolicyDownloadsFolder",
  NSLocalNetworkUsageDescription: "LocalNetwork",
  NSLocationUsageDescription: "Location",
  NSLocationWhenInUseUsageDescription: "Location",
  NSLocationAlwaysAndWhenInUseUsageDescription: "Location",
  NSLocationAlwaysUsageDescription: "Location",
  NSMicrophoneUsageDescription: "Microphone",
  NSNetworkVolumesUsageDescription: "SystemPolicyNetworkVolumes",
  NSPhotoLibraryUsageDescription: "Photos",
  NSRemindersUsageDescription: "Reminders",
  NSRemovableVolumesUsageDescription: "SystemPolicyRemovableVolumes",
  NSSpeechRecognitionUsageDescription: "SpeechRecognition",
};
const SERVICES = new Set(Object.values(USAGE_KEYS));

/** The permissions the keys of an Info.plist declare, sorted and without repeats. */
export function declaredPrivacy(infoKeys: Iterable<string>): string[] {
  const out = new Set<string>();
  for (const k of infoKeys) if (Object.hasOwn(USAGE_KEYS, k)) out.add(USAGE_KEYS[k]!);
  return [...out].sort();
}

/**
 * The strings of a localized Info.plist file (InfoPlist.strings, InfoPlist.loctable): every string of a binary
 * property list (keys and values; a .loctable nests the keys per language), else the keys of a text or XML one, in
 * UTF-8 or UTF-16. Read from the bytes, so it gives the same on macOS and on Linux. Only the usage keys among them
 * matter (declaredPrivacy), so a value read as a key does no harm.
 */
export function localizedKeys(buf: Buffer): string[] {
  if (buf.subarray(0, 8).toString("latin1") === "bplist00") return bplistStrings(buf);
  let text: string;
  if (buf[0] === 0xff && buf[1] === 0xfe) text = buf.subarray(2).toString("utf16le");
  else if (buf[0] === 0xfe && buf[1] === 0xff) text = Buffer.from(buf.subarray(2)).swap16().toString("utf16le");
  else if (buf.length > 1 && buf[1] === 0 && buf[0] !== 0) text = buf.toString("utf16le");
  else text = buf.toString("utf8");
  const keys = new Set<string>();
  for (const m of text.matchAll(/^\s*"?([A-Za-z0-9_.-]+)"?\s*=/gm)) keys.add(m[1]!);
  for (const m of text.matchAll(/<key>\s*([^<\s]+)\s*<\/key>/g)) keys.add(m[1]!);
  return [...keys];
}

/** Every string object of a binary property list; [] when the file is not one this can read. */
function bplistStrings(buf: Buffer): string[] {
  if (buf.length < 40) return [];
  const t = buf.length - 32;
  const offsetSize = buf[t + 6]!;
  const objects = Number(buf.readBigUInt64BE(t + 8));
  const table = Number(buf.readBigUInt64BE(t + 24));
  if (offsetSize < 1 || offsetSize > 8 || objects > 1_000_000 || table + objects * offsetSize > t) return [];
  const uint = (at: number, size: number) => {
    let v = 0;
    for (let i = 0; i < size; i++) v = v * 256 + buf[at + i]!;
    return v;
  };
  const out: string[] = [];
  for (let i = 0; i < objects; i++) {
    let at = uint(table + i * offsetSize, offsetSize);
    if (at >= t) continue;
    const marker = buf[at]!;
    const kind = marker >> 4;
    if (kind !== 0x5 && kind !== 0x6) continue;
    let n = marker & 0x0f;
    at++;
    if (n === 0x0f) {
      // The length follows as an integer object: 0x1N with 2^N bytes.
      const size = 1 << (buf[at]! & 0x0f);
      if (buf[at]! >> 4 !== 0x1 || size > 4) continue;
      n = uint(at + 1, size);
      at += 1 + size;
    }
    const end = at + (kind === 0x5 ? n : n * 2);
    if (end > t) continue;
    out.push(kind === 0x5 ? buf.toString("latin1", at, end) : Buffer.from(buf.subarray(at, end)).swap16().toString("utf16le"));
  }
  return out;
}

/**
 * The privacy a bundle declares in localized Info.plist files only: Chromium (Chrome, Edge, Brave and the other
 * browsers built on it) puts its usage descriptions in Resources/<language>.lproj/InfoPlist.strings and none in its
 * Info.plist, and macOS shows them from there. Read from DETECTOR 6.
 */
export function localizedPrivacy(bundle: string): string[] {
  const res = join(bundle, "Contents/Resources");
  const out = new Set<string>();
  for (const lproj of dirs(res, ".lproj")) {
    for (const name of ["InfoPlist.strings", "InfoPlist.loctable"]) {
      const f = join(lproj, name);
      try {
        if (!statSync(f).isFile() || statSync(f).size > 1_000_000) continue;
      } catch {
        continue;
      }
      for (const p of declaredPrivacy(localizedKeys(readFileSync(f)))) out.add(p);
    }
  }
  for (const f of dirs(res, ".loctable").filter((f) => basename(f) === "InfoPlist.loctable")) {
    if (statSync(f).isFile() && statSync(f).size <= 1_000_000) for (const p of declaredPrivacy(localizedKeys(readFileSync(f)))) out.add(p);
  }
  return [...out].sort();
}

// ---------------------------------------------------------------------------------------------------------------
// Privacy permissions without a usage description, read from the code. macOS asks for Screen Recording,
// Accessibility, Input Monitoring, Full Disk Access and App Management when the app calls a guarded API, not because
// of a key in its Info.plist, so the only place that shows them is the code: every Mach-O file in the bundle (the main
// executable, helpers, XPC services, login items, frameworks, Node and Python modules) and the JavaScript of an
// Electron app. A name in a file is not a call, so each signal has a level:
//
//   requested  the app checks or asks for the permission itself (CGRequestScreenCaptureAccess, AXIsProcessTrusted,
//              IOHIDRequestAccess ...) or opens its pane in Privacy & Security (Privacy_ScreenCapture ...). An app
//              does that only when it means to use it.
//   used       the app calls an API that macOS only allows with the permission (ScreenCaptureKit, CGDisplayStream,
//              CGWindowListCreateImage, AXUIElement on other apps, CGEventPost ...).
//   possible   an API that needs the permission only in some uses (an event tap needs Input Monitoring only when it
//              listens to keys), or a hit only inside a bundled runtime the app may not use that part of: a web engine
//              (Electron, Chromium, CEF, Firefox: a web page can ask to share the screen), Qt, a Java runtime, WebRTC.
//
// Every service keeps its strongest level and the files and names that showed it, so an administrator can check.

/**
 * The services read from code; each is a service name of the privacy profile, or of declared_privacy for the services
 * that also have a usage description (from DETECTOR 5: Camera, Microphone, Bluetooth, Location, LocalNetwork,
 * AddressBook, Calendar, Reminders, Photos, SpeechRecognition). For those the usage description says what the app may
 * ask for, and the code whether it ever does: macOS only asks when the app calls the API.
 */
export const CODE_SERVICES = ["Accessibility", "ListenEvent", "PostEvent", "ScreenCapture", "SystemPolicyAllFiles", "SystemPolicyAppBundles", "Camera", "Microphone", "Bluetooth", "Location", "LocalNetwork", "AddressBook", "Calendar", "Reminders", "Photos", "SpeechRecognition"] as const;
export type CodeService = (typeof CODE_SERVICES)[number];
export const PRIVACY_LEVELS = ["requested", "used", "possible"] as const;
export type PrivacyLevel = (typeof PRIVACY_LEVELS)[number];
/**
 * Raise this when the detection changes in a way that can change its result: tools/mdm-refresh.ts then reads every
 * app again whose facts were read with an older one, also without a new version. 1 read only the Info.plist; 2 added the code; 3 added helper apps inside the bundle, launchd property lists the app writes itself, and the install-location of each package component; 4 added app extensions, the designated requirement and network provider types of system extensions, the Apple Music usage description (MediaLibrary), and which bundles of the app post notifications, also from dylibs and helper apps; 5 added code signals for the services that also have a usage description (camera, microphone, Bluetooth, location, local network, contacts, calendars, reminders, photos, speech recognition); 6 added the usage descriptions an app has only in its localized Info.plist files (InfoPlist.strings), as Chromium-based browsers do.
 *
 * 5 and 6 only changed the privacy an app shows: what its code shows (detected_privacy) and what its localized
 * Info.plist files declare (declared_privacy, which 6 only adds to). Neither needs a Mac, so tools/mdm-reread.ts reads
 * them again on Linux from the very file macOS checked, and records it in analysed.privacy_reread; a re-read counts as
 * this detection for facts read with FULL_DETECTOR or later (effectiveDetector). A detection that changes anything else raises
 * FULL_DETECTOR too.
 */
export const DETECTOR = 6;
/** The last detection that changed more than the code signals: facts older than this need macOS again. */
export const FULL_DETECTOR = 4;
/** Where the facts were read: inspect() on a macOS runner, or the privacy part again with tools/mdm-reread.ts on Linux. */
export const PLATFORMS = ["macos", "linux"] as const;
export type Platform = (typeof PLATFORMS)[number];

/** [name as it is in the file, service, level]. A name only counts as a whole word: SCStream is not SCStreamConfig. */
export const CODE_SIGNALS: readonly (readonly [string, CodeService, PrivacyLevel])[] = [
  ["CGRequestScreenCaptureAccess", "ScreenCapture", "requested"],
  ["CGPreflightScreenCaptureAccess", "ScreenCapture", "requested"],
  ["Privacy_ScreenCapture", "ScreenCapture", "requested"],
  ["SCShareableContent", "ScreenCapture", "used"],
  ["SCScreenshotManager", "ScreenCapture", "used"],
  ["SCStream", "ScreenCapture", "used"],
  ["CGDisplayStreamCreate", "ScreenCapture", "used"],
  ["CGDisplayStreamCreateWithDispatchQueue", "ScreenCapture", "used"],
  ["CGWindowListCreateImage", "ScreenCapture", "used"],
  ["CGWindowListCreateImageFromArray", "ScreenCapture", "used"],
  ["CGDisplayCreateImage", "ScreenCapture", "used"],
  ["CGDisplayCreateImageForRect", "ScreenCapture", "used"],
  ["AVCaptureScreenInput", "ScreenCapture", "used"],
  ["AXIsProcessTrusted", "Accessibility", "requested"],
  ["AXIsProcessTrustedWithOptions", "Accessibility", "requested"],
  ["Privacy_Accessibility", "Accessibility", "requested"],
  ["AXUIElementCreateApplication", "Accessibility", "used"],
  ["AXUIElementCreateSystemWide", "Accessibility", "used"],
  ["AXUIElementSetAttributeValue", "Accessibility", "used"],
  ["AXUIElementPerformAction", "Accessibility", "used"],
  ["addGlobalMonitorForEventsMatchingMask", "Accessibility", "possible"],
  ["IOHIDRequestAccess", "ListenEvent", "requested"],
  ["IOHIDCheckAccess", "ListenEvent", "requested"],
  ["CGPreflightListenEventAccess", "ListenEvent", "requested"],
  ["CGRequestListenEventAccess", "ListenEvent", "requested"],
  ["Privacy_ListenEvent", "ListenEvent", "requested"],
  ["CGEventTapCreate", "ListenEvent", "possible"],
  ["CGEventTapCreateForPid", "ListenEvent", "possible"],
  ["CGEventTapCreateForPSN", "ListenEvent", "possible"],
  ["CGPreflightPostEventAccess", "PostEvent", "requested"],
  ["CGRequestPostEventAccess", "PostEvent", "requested"],
  ["CGEventPost", "PostEvent", "used"],
  ["CGEventPostToPid", "PostEvent", "used"],
  ["CGEventPostToPSN", "PostEvent", "used"],
  ["Privacy_AllFiles", "SystemPolicyAllFiles", "requested"],
  // Reading the TCC database is how an app finds out whether it has Full Disk Access.
  ["com.apple.TCC/TCC.db", "SystemPolicyAllFiles", "used"],
  ["Privacy_AppBundles", "SystemPolicyAppBundles", "requested"],
  // DETECTOR 5: services that also have a usage description. A name of the framework alone is no signal: AVFoundation
  // plays video too. Only the capture devices, outputs and stores that macOS guards count, and the panes of Privacy &
  // Security an app opens.
  ["Privacy_Camera", "Camera", "requested"],
  ["AVCaptureDeviceTypeBuiltInWideAngleCamera", "Camera", "used"],
  ["AVCaptureDeviceTypeExternal", "Camera", "used"],
  ["AVCaptureDeviceTypeExternalUnknown", "Camera", "used"],
  ["AVCaptureDeviceTypeContinuityCamera", "Camera", "used"],
  ["AVCaptureVideoDataOutput", "Camera", "used"],
  ["AVCapturePhotoOutput", "Camera", "used"],
  ["AVCaptureStillImageOutput", "Camera", "used"],
  ["Privacy_Microphone", "Microphone", "requested"],
  ["AVCaptureDeviceTypeBuiltInMicrophone", "Microphone", "used"],
  ["AVCaptureDeviceTypeMicrophone", "Microphone", "used"],
  ["AVCaptureAudioDataOutput", "Microphone", "used"],
  ["AVAudioRecorder", "Microphone", "used"],
  ["kAudioUnitSubType_VoiceProcessingIO", "Microphone", "used"],
  ["Privacy_Bluetooth", "Bluetooth", "requested"],
  ["CBCentralManager", "Bluetooth", "used"],
  ["CBPeripheralManager", "Bluetooth", "used"],
  ["IOBluetoothDevice", "Bluetooth", "used"],
  ["Privacy_LocationServices", "Location", "requested"],
  ["requestWhenInUseAuthorization", "Location", "requested"],
  ["requestAlwaysAuthorization", "Location", "requested"],
  ["CLLocationManager", "Location", "used"],
  ["Privacy_LocalNetwork", "LocalNetwork", "requested"],
  ["NWBrowser", "LocalNetwork", "used"],
  ["NSNetServiceBrowser", "LocalNetwork", "used"],
  ["DNSServiceBrowse", "LocalNetwork", "used"],
  ["Privacy_Contacts", "AddressBook", "requested"],
  ["CNContactStore", "AddressBook", "used"],
  ["ABAddressBook", "AddressBook", "used"],
  ["Privacy_Calendars", "Calendar", "requested"],
  ["requestFullAccessToEventsWithCompletion", "Calendar", "requested"],
  ["requestWriteOnlyAccessToEventsWithCompletion", "Calendar", "requested"],
  ["predicateForEventsWithStartDate", "Calendar", "used"],
  ["EKEvent", "Calendar", "used"],
  ["Privacy_Reminders", "Reminders", "requested"],
  ["requestFullAccessToRemindersWithCompletion", "Reminders", "requested"],
  ["predicateForRemindersInCalendars", "Reminders", "used"],
  ["EKReminder", "Reminders", "used"],
  // The store serves calendars and reminders both; which one it reads only the call shows.
  ["EKEventStore", "Calendar", "possible"],
  ["EKEventStore", "Reminders", "possible"],
  ["Privacy_Photos", "Photos", "requested"],
  ["PHPhotoLibrary", "Photos", "used"],
  ["Privacy_SpeechRecognition", "SpeechRecognition", "requested"],
  ["SFSpeechRecognizer", "SpeechRecognition", "used"],
];
/** Electron's own API in an app's JavaScript; the engine that runs it is no signal of its own (see above). */
export const SCRIPT_SIGNALS: readonly (readonly [string, CodeService, PrivacyLevel])[] = [
  ["desktopCapturer", "ScreenCapture", "used"],
  ['getMediaAccessStatus("screen")', "ScreenCapture", "requested"],
  ["getMediaAccessStatus('screen')", "ScreenCapture", "requested"],
  ["isTrustedAccessibilityClient", "Accessibility", "requested"],
  ['askForMediaAccess("camera")', "Camera", "requested"],
  ["askForMediaAccess('camera')", "Camera", "requested"],
  ['getMediaAccessStatus("camera")', "Camera", "requested"],
  ["getMediaAccessStatus('camera')", "Camera", "requested"],
  ['askForMediaAccess("microphone")', "Microphone", "requested"],
  ["askForMediaAccess('microphone')", "Microphone", "requested"],
  ['getMediaAccessStatus("microphone")', "Microphone", "requested"],
  ["getMediaAccessStatus('microphone')", "Microphone", "requested"],
];
/** A web engine has the Web API that lets a page ask to share the screen. */
const ENGINE_MARK = "getDisplayMedia";
/**
 * Bundled runtimes that hold guarded APIs for whoever uses that part of them, by the path of the file: Qt's modules
 * (QtCore holds QPermission for camera, microphone, location, contacts, calendars and Bluetooth), their Python
 * bindings (QtCore.abi3.so, PySide's QtCore.cpython-*.so), Qt's plugins (as macdeployqt places them in
 * Contents/PlugIns/<kind>/, or in Qt6/plugins/), Java's AWT, FFmpeg's libavdevice (camera, microphone and screen as
 * inputs), SDL and WebRTC.
 */
export const RUNTIME_RE = /(^|\/)(Qt(Core|Gui|Multimedia|Widgets|Bluetooth|Positioning|Network)(\.framework\/|\.abi3\.so$|\.cpython-[^/]*\.so$|$)|libQt\d?(Core|Gui|Multimedia|Widgets|Bluetooth|Positioning|Network)[^/]*$|Qt\d?\/plugins\/|PlugIns\/(multimedia|position|bluetooth|permissions|platforms)\/[^/]+$|libawt_lwawt\.dylib$|libavdevice[^/]*\.dylib$|libSDL\d?[^/]*\.dylib$|[^/]*WebRTC[^/]*$)/i;

export interface DetectedPrivacy {
  service: CodeService;
  level: PrivacyLevel;
  /** "<path>: <name>", the strongest first; at most MAX_EVIDENCE. */
  evidence: string[];
}
const MAX_EVIDENCE = 5;
const WORD = /[A-Za-z0-9]/;

/** Whether `name` is in `buf` as a whole word: not part of a longer name, with or without a leading underscore. */
export function hasName(buf: Buffer, name: string): boolean {
  const needle = Buffer.from(name, "latin1");
  for (let i = buf.indexOf(needle); i >= 0; i = buf.indexOf(needle, i + 1)) {
    const before = i > 0 ? String.fromCharCode(buf[i - 1]!) : "";
    const after = i + needle.length < buf.length ? String.fromCharCode(buf[i + needle.length]!) : "";
    if (!WORD.test(before) && !WORD.test(after)) return true;
  }
  return false;
}

/** What one file shows: a web engine only ever as a possible screen capture, a runtime only as possible. */
export function fileSignals(buf: Buffer, shown: string, kind: "macho" | "script"): { service: CodeService; level: PrivacyLevel; name: string }[] {
  if (kind === "script") return SCRIPT_SIGNALS.concat(CODE_SIGNALS.filter(([n]) => n.startsWith("Privacy_"))).filter(([n]) => buf.includes(n)).map(([name, service, level]) => ({ service, level, name }));
  if (hasName(buf, ENGINE_MARK)) {
    const screen = CODE_SIGNALS.find(([n, s]) => s === "ScreenCapture" && hasName(buf, n));
    return screen ? [{ service: "ScreenCapture", level: "possible", name: `${screen[0]} (web engine)` }] : [];
  }
  const runtime = RUNTIME_RE.test(shown);
  return CODE_SIGNALS.filter(([n]) => hasName(buf, n)).map(([name, service, level]) => ({ service, level: runtime ? "possible" : level, name: runtime ? `${name} (bundled runtime)` : name }));
}

/** Folds the signals of every file into one entry per service: its strongest level, with the evidence for it first. */
export function foldSignals(hits: { file: string; service: CodeService; level: PrivacyLevel; name: string }[]): DetectedPrivacy[] {
  const rank = (l: PrivacyLevel) => PRIVACY_LEVELS.indexOf(l);
  const out: DetectedPrivacy[] = [];
  for (const service of CODE_SERVICES) {
    const mine = hits.filter((h) => h.service === service).sort((a, b) => rank(a.level) - rank(b.level) || (a.file < b.file ? -1 : a.file > b.file ? 1 : a.name < b.name ? -1 : 1));
    if (!mine.length) continue;
    const evidence = [...new Set(mine.filter((h) => h.level === mine[0]!.level).map((h) => `${h.file}: ${h.name}`))].slice(0, MAX_EVIDENCE);
    out.push({ service, level: mine[0]!.level, evidence });
  }
  return out;
}

const MACHO = new Set([0xfeedfacf, 0xfeedface, 0xcffaedfe, 0xcefaedfe, 0xcafebabe, 0xbebafeca]);
/** Larger files are not read (no app ships a binary near this). */
const MAX_SCAN_BYTES = 1536 * 1024 * 1024;
const MAX_SCAN_FILES = 200_000;

/**
 * Reads every Mach-O file below `root`, and the JavaScript an Electron app runs (app.asar and .js files in Resources),
 * for CODE_SIGNALS. Symbolic links are not followed, and a file already read (by its real path) is not read again.
 */
export function scanCode(root: string, show: (f: string) => string, seen = new Set<string>()): { file: string; service: CodeService; level: PrivacyLevel; name: string }[] {
  const out: { file: string; service: CodeService; level: PrivacyLevel; name: string }[] = [];
  const stack = [root];
  let files = 0;
  const head = Buffer.alloc(4);
  while (stack.length) {
    const d = stack.pop()!;
    let entries;
    try {
      entries = readdirSync(d, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      const p = join(d, e.name);
      if (e.isDirectory()) stack.push(p);
      if (!e.isFile() || ++files > MAX_SCAN_FILES) continue;
      let real: string;
      try {
        real = realpathSync(p);
        const st = statSync(real);
        if (st.size < 4 || st.size > MAX_SCAN_BYTES || seen.has(real)) continue;
      } catch {
        continue;
      }
      const script = e.name.endsWith(".asar") || (e.name.endsWith(".js") && p.includes("/Resources/"));
      if (!script) {
        try {
          const fd = openSync(real, "r");
          try {
            if (readSync(fd, head, 0, 4, 0) < 4) continue;
          } finally {
            closeSync(fd);
          }
        } catch {
          continue;
        }
        if (!MACHO.has(head.readUInt32BE(0))) continue;
      }
      seen.add(real);
      let buf: Buffer;
      try {
        buf = readFileSync(real);
      } catch {
        continue;
      }
      for (const s of fileSignals(buf, show(p), script ? "script" : "macho")) out.push({ file: show(p), ...s });
    }
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------
// Designated requirements. A privacy profile, the app settings declaration and a careful administrator all match
// an app by its designated requirement, so a wrong one would let other code through. Only the shapes Apple's tools
// make for a Developer ID app are accepted, and only for the Team ID and identifier the recipe names:
//
//   anchor apple generic
//   and identifier "<id>"                     (or a group "(identifier A or identifier B ...)" that holds <id>)
//   and certificate 1[field.1.2.840.113635.100.6.2.6] /* exists */        Developer ID intermediate
//   and certificate leaf[field.1.2.840.113635.100.6.1.13] /* exists */    Developer ID Application leaf
//   and certificate leaf[subject.OU] = <Team ID>
//
// in any order, plus one variation: the three certificate terms inside "(certificate leaf[field.1.2.840.113635.100.6.1.9]
// /* exists */ or ...)", which also lets the Mac App Store build of the same identifier through (Apple signs those).
// Anything else, for example a term joined with "or" that drops the Team ID, is refused.

type Node = { t: "atom"; s: string } | { t: "and" | "or"; c: Node[] } | { t: "not"; c: Node };

const KEYWORDS = new Set(["and", "or", "!", "(", ")"]);

function tokens(dr: string): string[] {
  const out: string[] = [];
  const re = /\s*(\(|\)|!|"(?:[^"\\]|\\.)*"|\/\*.*?\*\/|[^\s()!"]+)/gy;
  let m: RegExpExecArray | null;
  let at = 0;
  while ((m = re.exec(dr))) {
    out.push(m[1]!);
    at = re.lastIndex;
  }
  if (dr.slice(at).trim() !== "") throw new Error("requirement: cannot read it");
  return out;
}

/** Parses the requirement language far enough to judge its shape: and binds tighter than or, as in csreq(1). */
export function parseRequirement(dr: string): Node {
  const tk = tokens(dr);
  let i = 0;
  const peek = () => tk[i];
  const orExpr = (): Node => {
    const c = [andExpr()];
    while (peek() === "or") {
      i++;
      c.push(andExpr());
    }
    return c.length === 1 ? c[0]! : { t: "or", c };
  };
  const andExpr = (): Node => {
    const c = [unary()];
    while (peek() === "and") {
      i++;
      c.push(unary());
    }
    return c.length === 1 ? c[0]! : { t: "and", c };
  };
  const unary = (): Node => {
    const t = peek();
    if (t === "!") {
      i++;
      return { t: "not", c: unary() };
    }
    if (t === "(") {
      i++;
      const n = orExpr();
      if (tk[i++] !== ")") throw new Error("requirement: unbalanced brackets");
      return n;
    }
    const words: string[] = [];
    while (i < tk.length && !KEYWORDS.has(tk[i]!)) words.push(tk[i++]!);
    if (!words.length) throw new Error("requirement: empty term");
    // A quoted value means the same as the bare one: '= "ABC"' is '= ABC'.
    return { t: "atom", s: words.map((w) => (/^"[A-Za-z0-9._-]+"$/.test(w) ? w.slice(1, -1) : w)).join(" ") };
  };
  const n = orExpr();
  if (i !== tk.length) throw new Error("requirement: unexpected text after the end");
  return n;
}

const ANCHOR = "anchor apple generic";
const DEVID_INTERMEDIATE = "certificate 1[field.1.2.840.113635.100.6.2.6] /* exists */";
const DEVID_LEAF = "certificate leaf[field.1.2.840.113635.100.6.1.13] /* exists */";
const MAS_LEAF = "certificate leaf[field.1.2.840.113635.100.6.1.9] /* exists */";
const ou = (team: string) => `certificate leaf[subject.OU] = ${team}`;
const IDENT_RE = /^identifier ([A-Za-z0-9][A-Za-z0-9._-]{0,254})$/;

/** The Developer ID terms joined with "and": both certificate markers and the Team ID. */
function devIdSet(nodes: Node[], team: string): boolean {
  const s = nodes.map((n) => (n.t === "atom" ? n.s : "")).sort();
  return s.length === 3 && JSON.stringify(s) === JSON.stringify([DEVID_INTERMEDIATE, DEVID_LEAF, ou(team)].sort());
}

/**
 * The identifiers a designated requirement allows when it has one of the accepted shapes for `team` and holds
 * `identifier`; otherwise an error that says why. Extra identifiers in a group must share the first part of
 * `identifier` up to its last dot (com.google.Chrome allows com.google.Chrome.beta, never com.example.Other).
 */
export function checkRequirement(dr: string, identifier: string, team: string): string[] {
  if (dr.length > MAX_TEXT) throw new Error("requirement: too long");
  const root = parseRequirement(dr);
  const terms = root.t === "and" ? root.c : [root];
  let anchor = false;
  let ids: string[] | null = null;
  const devid: Node[] = [];
  let mas = false;
  for (const n of terms) {
    if (n.t === "atom" && n.s === ANCHOR && !anchor) anchor = true;
    else if (n.t === "atom" && IDENT_RE.test(n.s) && !ids) ids = [IDENT_RE.exec(n.s)![1]!];
    else if (n.t === "or" && !ids && n.c.every((c) => c.t === "atom" && IDENT_RE.test(c.s))) ids = n.c.map((c) => IDENT_RE.exec((c as { s: string }).s)![1]!);
    else if (n.t === "atom" && [DEVID_INTERMEDIATE, DEVID_LEAF, ou(team)].includes(n.s)) devid.push(n);
    else if (n.t === "or" && !mas && n.c.length === 2 && n.c[0]!.t === "atom" && n.c[0]!.s === MAS_LEAF && n.c[1]!.t === "and" && devIdSet(n.c[1]!.c, team)) mas = true;
    else throw new Error(`requirement: a term that is not allowed: ${show(n)}`);
  }
  if (!anchor) throw new Error("requirement: no anchor apple generic");
  if (!ids || !ids.includes(identifier)) throw new Error(`requirement: does not name identifier ${identifier}`);
  const family = identifier.includes(".") ? identifier.slice(0, identifier.lastIndexOf(".") + 1) : `${identifier}.`;
  const stray = ids.filter((x) => x !== identifier && !x.startsWith(family) && !x.startsWith(`${identifier}.`));
  if (stray.length) throw new Error(`requirement: also allows unrelated identifiers ${stray.join(", ")}`);
  if (mas ? devid.length !== 0 : !devIdSet(devid, team)) throw new Error(`requirement: not the Developer ID shape for Team ID ${team}`);
  return ids;
}

/** The standard Developer ID requirement for one identifier and Team ID, in the shape checkRequirement accepts. */
export function standardRequirement(identifier: string, team: string): string {
  if (!BUNDLE_RE.test(identifier) || !TEAM_RE.test(team)) throw new Error("requirement: bad identifier or Team ID");
  return `identifier "${identifier}" and ${ANCHOR} and ${DEVID_INTERMEDIATE} and ${DEVID_LEAF} and certificate leaf[subject.OU] = "${team}"`;
}

function show(n: Node): string {
  if (n.t === "atom") return n.s;
  if (n.t === "not") return `! ${show(n.c)}`;
  return `(${n.c.map(show).join(` ${n.t} `)})`;
}

// ---------------------------------------------------------------------------------------------------------------
// The entry format.

export const STATUSES = ["analysed", "pending", "failed"] as const;
export const FAIL_REASONS = ["download-failed", "not-verified", "requirement-refused", "inspect-failed", "invalid-data"] as const;
/** "unknown": a launchd label only the recipe names, made by a package script or by the app at run time. */
export const BACKGROUND_KINDS = ["agent", "daemon", "login_item", "unknown"] as const;
/**
 * app, package: a launchd property list or login item in the app bundle or its package. template: a launchd job
 * definition the app carries elsewhere (Resources, a helper app) and writes to a LaunchAgents or LaunchDaemons folder
 * itself when it runs. install: on the Mac after the install test. recipe: only named in the recipe's uninstall.launchd.
 */
export const FOUND_IN = ["app", "package", "template", "install", "recipe"] as const;
export const EXTENSION_TYPES = ["network", "endpoint_security", "driver", "other"] as const;

export interface Code {
  /** As codesign says it: the bundle ID for an app, the signing identifier for a helper. */
  identifier: string;
  team_id: string;
  designated_requirement: string;
  /**
   * "app": the app's own designated requirement. "catalog": the app's own has a weaker shape (for example no Team
   * ID), so CI built the standard Developer ID requirement for its identifier and Team ID and checked that the app
   * satisfies it. Only on the app's own code.
   */
  requirement_from?: "app" | "catalog";
}
export interface Helper extends Code {
  /** Relative to the app bundle, or for a pkg recipe an absolute path where the package puts it. */
  path: string;
  identifier_type: "bundleID" | "path";
}
export interface BackgroundItem {
  kind: (typeof BACKGROUND_KINDS)[number];
  label?: string;
  bundle_id?: string;
  /** The program the item runs, as its property list names it. */
  program?: string;
  /** The Team ID that signed that program, when CI could read it. */
  team_id?: string;
  found_in: (typeof FOUND_IN)[number];
}
export interface SystemExtension {
  bundle_id: string;
  team_id: string;
  types: (typeof EXTENSION_TYPES)[number][];
  /** DETECTOR 4 and later, when it has an accepted shape: what a content filter or VPN payload matches the provider by. */
  designated_requirement?: string;
  /** DETECTOR 4 and later: the network extension providers it has, from NEProviderClasses (packet-tunnel, app-proxy, filter-data ...). */
  network_providers?: string[];
}
/** An app extension (.appex): what NSExtension, File Provider and single sign-on payloads name. DETECTOR 4 and later. */
export interface AppExtension {
  bundle_id: string;
  team_id: string;
  /** NSExtensionPointIdentifier (com.apple.FinderSync, com.apple.fileprovider-nonui ...), or EXExtensionPointIdentifier. */
  extension_point: string;
  /** Relative to the app bundle, or for a pkg recipe an absolute path where the package puts it. */
  path: string;
  designated_requirement?: string;
}
export interface Advice {
  service: string;
  target: string;
  reason: string;
}
export interface PrivacyReread {
  at: string;
  detector: number;
  platform: Platform;
}

/**
 * The detection the facts count as read with: analysed.detector, or a newer re-read of the privacy (privacy_reread) when
 * everything else was read with FULL_DETECTOR or later, since the detections after it only changed the privacy part.
 */
export function effectiveDetector(a: MdmEntry["analysed"] | undefined): number {
  const own = a?.detector ?? 1;
  const reread = a?.privacy_reread?.detector ?? 0;
  return own >= FULL_DETECTOR && reread > own ? reread : own;
}

/**
 * Whether the privacy part of analysed facts can be read again without a Mac (tools/mdm-reread.ts): everything else was
 * read with FULL_DETECTOR or later, the file it was read from is known, and the privacy part is older than DETECTOR.
 */
export function rereadable(a: MdmEntry["analysed"] | undefined): boolean {
  return !!a && (a.detector ?? 1) >= FULL_DETECTOR && a.source_sha256 !== null && effectiveDetector(a) < DETECTOR;
}

export interface MdmEntry {
  id: string;
  status: (typeof STATUSES)[number];
  reason?: (typeof FAIL_REASONS)[number];
  analysed?: {
    version: string | null;
    at: string;
    source_sha256: string | null;
    method: "static" | "install";
    detector?: number;
    /** Where the facts were read; absent in facts written before it was recorded, which were all read on macOS. */
    platform?: Platform;
    /** detected_privacy read again later from the same file (source_sha256), with a newer detection; see DETECTOR. */
    privacy_reread?: PrivacyReread;
  };
  code?: Code;
  helpers?: Helper[];
  declared_privacy?: string[];
  /** Read from the code (DETECTOR 2 and later); absent in facts read before that. */
  detected_privacy?: DetectedPrivacy[];
  system_extensions?: SystemExtension[];
  kernel_extensions?: { bundle_id: string; team_id: string }[];
  background_items?: BackgroundItem[];
  notifications?: boolean;
  /** DETECTOR 4 and later: the bundle IDs, of the app and of helper apps inside it, whose code can post notifications. */
  notification_senders?: string[];
  /** DETECTOR 4 and later. */
  app_extensions?: AppExtension[];
  advice?: Advice[];
}

const ID_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
const TEAM_RE = /^[A-Z0-9]{10}$/;
const BUNDLE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,254}$/;
const LABEL_RE = /^[A-Za-z0-9][A-Za-z0-9._ -]{0,254}$/;
const PATH_RE = /^[^\0\n]{1,1000}$/;
const TIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
const SHA_RE = /^[0-9a-f]{64}$/;
const VERSION_RE = /^[A-Za-z0-9][A-Za-z0-9._+() -]{0,59}$/;
export const ANALYSED_KEYS = ["id", "status", "analysed", "code", "helpers", "declared_privacy", "system_extensions", "kernel_extensions", "background_items", "notifications", "advice"] as const;
/** Fields an analysed entry may have on top: facts read before they existed do not. */
export const OPTIONAL_ANALYSED_KEYS = ["detected_privacy", "app_extensions", "notification_senders"] as const;
/** An extension point or NEProviderClasses role, as Apple names them. */
const POINT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const EVIDENCE_RE = /^[^\0\n]{1,1200}$/;

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
function keysOnly(o: Record<string, unknown>, allowed: readonly string[], where: string): void {
  const extra = Object.keys(o).filter((k) => !allowed.includes(k));
  if (extra.length) throw new Error(`${where}: unknown field ${extra.join(", ")}`);
}
function str(v: unknown, re: RegExp, where: string): string {
  if (typeof v !== "string" || !re.test(v)) throw new Error(`${where}: not valid`);
  return v;
}
function list<T>(v: unknown, where: string, each: (x: unknown, w: string) => T): T[] {
  if (!Array.isArray(v) || v.length > MAX_ITEMS) throw new Error(`${where}: must be a list of at most ${MAX_ITEMS}`);
  return v.map((x, i) => each(x, `${where}[${i}]`));
}

function checkCode(v: unknown, where: string, expect?: { identifier: string; team: string }): Code {
  if (!isObj(v)) throw new Error(`${where}: not an object`);
  keysOnly(v, ["identifier", "team_id", "designated_requirement", "requirement_from", "path", "identifier_type"], where);
  const identifier = str(v.identifier, BUNDLE_RE, `${where}.identifier`);
  const team_id = str(v.team_id, TEAM_RE, `${where}.team_id`);
  if (expect && (identifier !== expect.identifier || team_id !== expect.team)) throw new Error(`${where}: is not ${expect.identifier} of Team ID ${expect.team}`);
  if (typeof v.designated_requirement !== "string") throw new Error(`${where}.designated_requirement: missing`);
  checkRequirement(v.designated_requirement, identifier, team_id);
  const code: Code = { identifier, team_id, designated_requirement: v.designated_requirement };
  if (v.requirement_from !== undefined) {
    if (!expect || (v.requirement_from !== "app" && v.requirement_from !== "catalog")) throw new Error(`${where}.requirement_from: not valid`);
    code.requirement_from = v.requirement_from;
  }
  return code;
}

/**
 * Checks one entry against its recipe and returns it with only known fields. The app's own code must be the
 * recipe's bundle ID and Team ID; a helper, extension or background item may carry another Team ID (a bundled
 * component of another vendor), which is shown, never hidden.
 */
export function checkMdmEntry(v: unknown, r: Recipe): MdmEntry {
  const where = `mdm/${r.id}.json`;
  if (!isObj(v)) throw new Error(`${where}: not an object`);
  if (v.id !== r.id) throw new Error(`${where}: id is not ${r.id}`);
  if (v.status === "pending") {
    keysOnly(v, ["id", "status"], where);
    return { id: r.id, status: "pending" };
  }
  if (v.status === "failed") {
    keysOnly(v, ["id", "status", "reason"], where);
    if (!FAIL_REASONS.includes(v.reason as never)) throw new Error(`${where}.reason: not valid`);
    return { id: r.id, status: "failed", reason: v.reason as MdmEntry["reason"] };
  }
  if (v.status !== "analysed") throw new Error(`${where}.status: not valid`);
  keysOnly(v, [...ANALYSED_KEYS, ...OPTIONAL_ANALYSED_KEYS], where);
  const missing = ANALYSED_KEYS.filter((k) => !(k in v));
  if (missing.length) throw new Error(`${where}: an analysed entry has every field, missing ${missing.join(", ")}`);

  const a = v.analysed;
  if (!isObj(a)) throw new Error(`${where}.analysed: not an object`);
  keysOnly(a, ["version", "at", "source_sha256", "method", "detector", "platform", "privacy_reread"], `${where}.analysed`);
  if (a.detector !== undefined && !(Number.isInteger(a.detector) && (a.detector as number) >= 2 && (a.detector as number) <= 1000)) throw new Error(`${where}.analysed.detector: not valid`);
  const analysed: NonNullable<MdmEntry["analysed"]> = {
    version: a.version === null ? null : str(a.version, VERSION_RE, `${where}.analysed.version`),
    at: str(a.at, TIME_RE, `${where}.analysed.at`),
    source_sha256: a.source_sha256 === null ? null : str(a.source_sha256, SHA_RE, `${where}.analysed.source_sha256`),
    method: (["static", "install"].includes(a.method as string) ? a.method : (() => { throw new Error(`${where}.analysed.method: not valid`); })()) as "static" | "install",
  };
  if (a.detector !== undefined) analysed.detector = a.detector as number;
  if (a.platform !== undefined) {
    if (!PLATFORMS.includes(a.platform as never)) throw new Error(`${where}.analysed.platform: not valid`);
    analysed.platform = a.platform as Platform;
  }
  if (a.privacy_reread !== undefined) {
    const p = a.privacy_reread;
    if (!isObj(p)) throw new Error(`${where}.analysed.privacy_reread: not an object`);
    keysOnly(p, ["at", "detector", "platform"], `${where}.analysed.privacy_reread`);
    if (!(Number.isInteger(p.detector) && (p.detector as number) > (analysed.detector ?? 1) && (p.detector as number) <= 1000)) throw new Error(`${where}.analysed.privacy_reread.detector: a newer detection than analysed.detector`);
    if (!PLATFORMS.includes(p.platform as never)) throw new Error(`${where}.analysed.privacy_reread.platform: not valid`);
    if (analysed.source_sha256 === null) throw new Error(`${where}.analysed.privacy_reread: only for facts whose file is known`);
    analysed.privacy_reread = { at: str(p.at, TIME_RE, `${where}.analysed.privacy_reread.at`), detector: p.detector as number, platform: p.platform as Platform };
  }
  const code = checkCode(v.code, `${where}.code`, { identifier: r.bundle_id, team: r.team_id });

  const helpers = list(v.helpers, `${where}.helpers`, (x, w) => {
    const c = checkCode(x, w);
    const h = x as Record<string, unknown>;
    if (h.identifier_type !== "bundleID" && h.identifier_type !== "path") throw new Error(`${w}.identifier_type: not valid`);
    return { path: str(h.path, PATH_RE, `${w}.path`), identifier_type: h.identifier_type, identifier: c.identifier, team_id: c.team_id, designated_requirement: c.designated_requirement } as Helper;
  });

  const declared_privacy = list(v.declared_privacy, `${where}.declared_privacy`, (x, w) => {
    if (typeof x !== "string" || !SERVICES.has(x)) throw new Error(`${w}: unknown service`);
    return x;
  });

  const detected_privacy = v.detected_privacy === undefined ? undefined : list(v.detected_privacy, `${where}.detected_privacy`, (x, w) => {
    if (!isObj(x)) throw new Error(`${w}: not an object`);
    keysOnly(x, ["service", "level", "evidence"], w);
    if (!CODE_SERVICES.includes(x.service as never)) throw new Error(`${w}.service: unknown service`);
    if (!PRIVACY_LEVELS.includes(x.level as never)) throw new Error(`${w}.level: not valid`);
    const evidence = list(x.evidence, `${w}.evidence`, (e, ew) => str(e, EVIDENCE_RE, ew));
    if (!evidence.length || evidence.length > MAX_EVIDENCE) throw new Error(`${w}.evidence: 1 to ${MAX_EVIDENCE} lines`);
    return { service: x.service as CodeService, level: x.level as PrivacyLevel, evidence };
  });
  if (detected_privacy && new Set(detected_privacy.map((d) => d.service)).size !== detected_privacy.length) throw new Error(`${where}.detected_privacy: a service twice`);

  const system_extensions = list(v.system_extensions, `${where}.system_extensions`, (x, w) => {
    if (!isObj(x)) throw new Error(`${w}: not an object`);
    keysOnly(x, ["bundle_id", "team_id", "types", "designated_requirement", "network_providers"], w);
    const types = list(x.types, `${w}.types`, (t, tw) => {
      if (!EXTENSION_TYPES.includes(t as never)) throw new Error(`${tw}: not valid`);
      return t as SystemExtension["types"][number];
    });
    if (!types.length) throw new Error(`${w}.types: empty`);
    const ext: SystemExtension = { bundle_id: str(x.bundle_id, BUNDLE_RE, `${w}.bundle_id`), team_id: str(x.team_id, TEAM_RE, `${w}.team_id`), types };
    if (x.designated_requirement !== undefined) {
      if (typeof x.designated_requirement !== "string") throw new Error(`${w}.designated_requirement: not valid`);
      checkRequirement(x.designated_requirement, ext.bundle_id, ext.team_id);
      ext.designated_requirement = x.designated_requirement;
    }
    if (x.network_providers !== undefined) ext.network_providers = list(x.network_providers, `${w}.network_providers`, (n, nw) => str(n, POINT_RE, nw));
    return ext;
  });

  const app_extensions = v.app_extensions === undefined ? undefined : list(v.app_extensions, `${where}.app_extensions`, (x, w) => {
    if (!isObj(x)) throw new Error(`${w}: not an object`);
    keysOnly(x, ["bundle_id", "team_id", "extension_point", "path", "designated_requirement"], w);
    const ext: AppExtension = { bundle_id: str(x.bundle_id, BUNDLE_RE, `${w}.bundle_id`), team_id: str(x.team_id, TEAM_RE, `${w}.team_id`), extension_point: str(x.extension_point, POINT_RE, `${w}.extension_point`), path: str(x.path, PATH_RE, `${w}.path`) };
    if (x.designated_requirement !== undefined) {
      if (typeof x.designated_requirement !== "string") throw new Error(`${w}.designated_requirement: not valid`);
      checkRequirement(x.designated_requirement, ext.bundle_id, ext.team_id);
      ext.designated_requirement = x.designated_requirement;
    }
    return ext;
  });

  const kernel_extensions = list(v.kernel_extensions, `${where}.kernel_extensions`, (x, w) => {
    if (!isObj(x)) throw new Error(`${w}: not an object`);
    keysOnly(x, ["bundle_id", "team_id"], w);
    return { bundle_id: str(x.bundle_id, BUNDLE_RE, `${w}.bundle_id`), team_id: str(x.team_id, TEAM_RE, `${w}.team_id`) };
  });

  const background_items = list(v.background_items, `${where}.background_items`, (x, w) => {
    if (!isObj(x)) throw new Error(`${w}: not an object`);
    keysOnly(x, ["kind", "label", "bundle_id", "program", "team_id", "found_in"], w);
    if (!BACKGROUND_KINDS.includes(x.kind as never)) throw new Error(`${w}.kind: not valid`);
    if (!FOUND_IN.includes(x.found_in as never)) throw new Error(`${w}.found_in: not valid`);
    if (x.label === undefined && x.bundle_id === undefined) throw new Error(`${w}: needs a label or a bundle_id`);
    const item: BackgroundItem = { kind: x.kind as BackgroundItem["kind"], found_in: x.found_in as BackgroundItem["found_in"] };
    if (x.label !== undefined) item.label = str(x.label, LABEL_RE, `${w}.label`);
    if (x.bundle_id !== undefined) item.bundle_id = str(x.bundle_id, BUNDLE_RE, `${w}.bundle_id`);
    if (x.program !== undefined) item.program = str(x.program, PATH_RE, `${w}.program`);
    if (x.team_id !== undefined) item.team_id = str(x.team_id, TEAM_RE, `${w}.team_id`);
    return item;
  });

  if (typeof v.notifications !== "boolean") throw new Error(`${where}.notifications: not true or false`);
  const notification_senders = v.notification_senders === undefined ? undefined : list(v.notification_senders, `${where}.notification_senders`, (x, w) => str(x, BUNDLE_RE, w));
  if (notification_senders && notification_senders.length > 0 !== v.notifications) throw new Error(`${where}.notification_senders: notifications must be true exactly when a bundle posts them`);

  const advice = list(v.advice, `${where}.advice`, (x, w) => {
    if (!isObj(x)) throw new Error(`${w}: not an object`);
    keysOnly(x, ["service", "target", "reason"], w);
    if (typeof x.service !== "string" || !/^[A-Za-z]{1,60}$/.test(x.service)) throw new Error(`${w}.service: not valid`);
    if (typeof x.reason !== "string" || x.reason.length < 10 || x.reason.length > 300 || /[\0\n<>]/.test(x.reason)) throw new Error(`${w}.reason: one sentence of 10 to 300 characters`);
    return { service: x.service, target: str(x.target, /^(app|[^\0\n]{1,1000})$/, `${w}.target`), reason: x.reason };
  });

  return { id: r.id, status: "analysed", analysed, code, helpers, declared_privacy, ...(detected_privacy && { detected_privacy }), system_extensions, kernel_extensions, background_items, notifications: v.notifications, ...(notification_senders && { notification_senders }), ...(app_extensions && { app_extensions }), advice };
}

// ---------------------------------------------------------------------------------------------------------------
// mdm.json: one entry per recipe, always.

export interface MdmFile {
  schema: typeof MDM_SCHEMA;
  catalog: string;
  sequence: number;
  generated_at: string;
  expires_at: string;
  apps: MdmEntry[];
}

/** The head every file of one build shares: mdm.json has exactly that of the recipes.json next to it. */
export interface MdmHead {
  catalog: string;
  sequence: number;
  generated_at: string;
  expires_at: string;
}

/** Readers may refuse an mdm.json larger than this, so none is built. */
export const MAX_MDM_BYTES = 10 * 1024 * 1024;

/**
 * Every recipe gets an entry: its mdm/<id>.json when that passes checkMdmEntry, "failed" (invalid-data) when it does
 * not, and "pending" when there is none. Entries without a recipe are left out. Never throws over one entry.
 */
export function assemble(head: MdmHead, recipes: Recipe[], read: (id: string) => unknown, warn: (m: string) => void = () => {}): MdmFile {
  const apps = [...recipes]
    .sort((a, b) => (a.id < b.id ? -1 : 1))
    .map((r): MdmEntry => {
      let raw: unknown;
      try {
        raw = read(r.id);
      } catch (e) {
        warn(`mdm/${r.id}.json: ${(e as Error).message}`);
        return { id: r.id, status: "failed", reason: "invalid-data" };
      }
      if (raw === undefined) return { id: r.id, status: "pending" };
      try {
        return checkMdmEntry(raw, r);
      } catch (e) {
        warn((e as Error).message);
        return { id: r.id, status: "failed", reason: "invalid-data" };
      }
    });
  return { schema: MDM_SCHEMA, catalog: head.catalog, sequence: head.sequence, generated_at: head.generated_at, expires_at: head.expires_at, apps };
}

/**
 * Checks an mdm.json against the recipes it was built with, the way a reader should: the fields of the head and
 * nothing else, one entry per recipe in the order of their ids (no more, no less), and every entry exactly as
 * checkMdmEntry returns it, so nothing unchecked rides along. Throws on the first problem.
 */
export function checkMdm(v: unknown, recipes: Recipe[]): MdmFile {
  if (!isObj(v)) throw new Error("not an object");
  keysOnly(v, ["schema", "catalog", "sequence", "generated_at", "expires_at", "apps"], "mdm.json");
  if (v.schema !== MDM_SCHEMA) throw new Error(`schema is not ${MDM_SCHEMA}`);
  if (typeof v.catalog !== "string" || !ID_RE.test(v.catalog)) throw new Error("catalog: not valid");
  if (!Number.isSafeInteger(v.sequence) || (v.sequence as number) < 1) throw new Error("sequence: not valid");
  str(v.generated_at, TIME_RE, "generated_at");
  str(v.expires_at, TIME_RE, "expires_at");
  if (!Array.isArray(v.apps)) throw new Error("apps: not a list");
  const ids = recipes.map((r) => r.id).sort();
  const listed = v.apps.map((a) => (isObj(a) ? a.id : undefined));
  if (listed.length !== ids.length || listed.some((id, i) => id !== ids[i])) {
    const missing = ids.filter((id) => !listed.includes(id));
    const extra = listed.filter((id) => typeof id !== "string" || !ids.includes(id));
    throw new Error(`apps: not one entry per recipe in order of id${missing.length ? `; missing ${missing.slice(0, 5).join(", ")}` : ""}${extra.length ? `; no recipe for ${extra.slice(0, 5).map(String).join(", ")}` : ""}`);
  }
  const byId = new Map(recipes.map((r) => [r.id, r]));
  for (const a of v.apps as { id: string }[]) {
    const r = byId.get(a.id)!;
    if (!isDeepStrictEqual(checkMdmEntry(a, r), a)) throw new Error(`apps: the entry of ${r.id} holds more than its check keeps`);
  }
  return v as unknown as MdmFile;
}

/** Checks dist/mdm.json against the recipes.json next to it: checkMdm, and the same head as that recipes.json. */
export function checkMdmIn(dist: string): MdmFile {
  const file = join(dist, MDM_FILE);
  if (statSync(file).size > MAX_MDM_BYTES) throw new Error(`larger than ${MAX_MDM_BYTES} bytes`);
  const recipes = JSON.parse(readFileSync(join(dist, "recipes.json"), "utf8")) as MdmHead & { recipes: Recipe[] };
  const doc = checkMdm(JSON.parse(readFileSync(file, "utf8")), recipes.recipes);
  for (const k of ["catalog", "sequence", "generated_at", "expires_at"] as const) {
    if (doc[k] !== recipes[k]) throw new Error(`${k} differs from recipes.json`);
  }
  return doc;
}

/** Reads mdm/<id>.json: undefined when there is none, an error when it cannot be read as JSON. */
export function readEntry(dir: string, id: string): unknown {
  if (!ID_RE.test(id)) throw new Error("bad id");
  const file = join(dir, `${id}.json`);
  if (!existsSync(file)) return undefined;
  if (statSync(file).size > MAX_ENTRY_BYTES) throw new Error("file too large");
  return JSON.parse(readFileSync(file, "utf8"));
}

// ---------------------------------------------------------------------------------------------------------------
// Reading an app on macOS. Nothing here runs code from the app.

const sh = (cmd: string, args: string[], input?: string): string => {
  try {
    return execFileSync(cmd, args, { encoding: "utf8", input, stdio: ["pipe", "pipe", "pipe"], timeout: 60_000, maxBuffer: 16 * 1024 * 1024 });
  } catch (e) {
    return "";
  }
};
/** codesign writes its details to stderr, also on success. */
const sh2 = (cmd: string, args: string[]): string => {
  try {
    return execFileSync("/bin/sh", ["-c", '"$0" "$@" 2>&1', cmd, ...args], { encoding: "utf8", timeout: 60_000, maxBuffer: 16 * 1024 * 1024 });
  } catch (e) {
    return String((e as { stdout?: string }).stdout ?? "");
  }
};

/** A property list (XML or binary) as JSON, or null. Values JSON cannot hold (dates, data) make plutil refuse. */
export function readPlist(file: string): Record<string, unknown> | null {
  if (!existsSync(file)) return null;
  const out = sh("/usr/bin/plutil", ["-convert", "json", "-o", "-", file]);
  if (out) {
    try {
      const v = JSON.parse(out);
      return isObj(v) ? v : null;
    } catch {
      return null;
    }
  }
  // Fall back to reading single keys: an Info.plist with a date in it still has string keys worth reading.
  const keys = sh("/usr/bin/plutil", ["-p", file]);
  if (!keys) return null;
  const o: Record<string, unknown> = {};
  for (const m of keys.matchAll(/^ {2}"([^"]+)" => "([^"]*)"$/gm)) o[m[1]!] = m[2];
  return o;
}

interface Signing {
  identifier: string | null;
  team: string | null;
  requirement: string | null;
}
export function signing(path: string): Signing {
  const d = sh2("/usr/bin/codesign", ["-dv", "--verbose=2", path]);
  const r = sh2("/usr/bin/codesign", ["-d", "-r-", path]);
  return {
    identifier: /^Identifier=(.+)$/m.exec(d)?.[1]?.trim() ?? null,
    team: /^TeamIdentifier=([A-Z0-9]{10})$/m.exec(d)?.[1] ?? null,
    requirement: /^designated => (.+)$/m.exec(r)?.[1]?.trim() ?? null,
  };
}

/** Whether the code at `path` satisfies a requirement, as codesign checks it. */
function satisfies(path: string, requirement: string): boolean {
  try {
    execFileSync("/usr/bin/codesign", ["--verify", `-R=${requirement}`, path], { stdio: "ignore", timeout: 120_000 });
    return true;
  } catch {
    return false;
  }
}

function entitlements(path: string): Record<string, unknown> {
  const xml = sh2("/usr/bin/codesign", ["-d", "--entitlements", "-", "--xml", path]);
  const start = xml.indexOf("<?xml");
  if (start < 0) return {};
  const json = sh("/usr/bin/plutil", ["-convert", "json", "-o", "-", "-"], xml.slice(start));
  try {
    const v = JSON.parse(json);
    return isObj(v) ? v : {};
  } catch {
    return {};
  }
}

export function extensionTypes(ent: Record<string, unknown>, info: Record<string, unknown> | null): SystemExtension["types"] {
  const t = new Set<SystemExtension["types"][number]>();
  if (ent["com.apple.developer.networking.networkextension"] !== undefined) t.add("network");
  if (ent["com.apple.developer.endpoint-security.client"] === true) t.add("endpoint_security");
  if (Object.keys(ent).some((k) => k.startsWith("com.apple.developer.driverkit"))) t.add("driver");
  const ns = info && isObj(info.NetworkExtension) ? info.NetworkExtension : null;
  if (ns) t.add("network");
  if (!t.size) t.add("other");
  return [...t].sort();
}

const dirs = (d: string, ext: string) => (existsSync(d) ? readdirSync(d).filter((f) => f.endsWith(ext)).map((f) => join(d, f)).sort() : []);

/** The program a launchd property list runs, relative to the bundle when it is inside it. */
function launchdItem(plist: string, kind: BackgroundItem["kind"], foundIn: BackgroundItem["found_in"], resolveProgram: (p: string) => string | null): BackgroundItem | null {
  const p = readPlist(plist);
  if (!p) return null;
  const item: BackgroundItem = { kind, found_in: foundIn };
  if (typeof p.Label === "string" && LABEL_RE.test(p.Label)) item.label = p.Label;
  const assoc = Array.isArray(p.AssociatedBundleIdentifiers) ? p.AssociatedBundleIdentifiers : typeof p.AssociatedBundleIdentifiers === "string" ? [p.AssociatedBundleIdentifiers] : [];
  const bid = assoc.find((x) => typeof x === "string" && BUNDLE_RE.test(x));
  if (typeof bid === "string") item.bundle_id = bid;
  const program = typeof p.BundleProgram === "string" ? p.BundleProgram : typeof p.Program === "string" ? p.Program : Array.isArray(p.ProgramArguments) && typeof p.ProgramArguments[0] === "string" ? p.ProgramArguments[0] : null;
  if (program && PATH_RE.test(program)) {
    item.program = program;
    const onDisk = resolveProgram(program);
    if (onDisk) {
      const s = signing(onDisk);
      if (s.team) item.team_id = s.team;
    }
  }
  return item.label || item.bundle_id ? item : null;
}

/**
 * Everything one app may need, read from the bundle and, for a pkg recipe, from the whole expanded payload
 * (`payload`, the folder pkgutil --expand-full made). Never runs any of it. Throws when the app's own signature
 * cannot be read or its designated requirement has a shape that is not accepted.
 */
export function inspect(app: string, r: Recipe, o: { payload?: string; version: string | null; sha256: string | null; now?: Date }): MdmEntry {
  const own = signing(app);
  if (!own.requirement || own.identifier !== r.bundle_id || own.team !== r.team_id) throw new Error(`the app is ${own.identifier ?? "?"} of Team ID ${own.team ?? "?"}, the recipe says ${r.bundle_id} of ${r.team_id}`);
  let requirement = own.requirement;
  let requirementFrom: "app" | "catalog" = "app";
  try {
    checkRequirement(own.requirement, r.bundle_id, r.team_id);
  } catch {
    // A weaker requirement of the vendor's (Sonos: no Team ID) is never published; the standard one is, when the app
    // really satisfies it.
    requirement = standardRequirement(r.bundle_id, r.team_id);
    if (!satisfies(app, requirement)) throw new Error("requirement: the app's own has a shape that is not accepted, and the app does not satisfy the standard one");
    requirementFrom = "catalog";
  }
  const contents = join(app, "Contents");

  // Helpers that may need a permission of their own: privileged helpers (SMJobBless), login item apps, and the
  // programs of launchd property lists.
  const helpers: Helper[] = [];
  const addHelper = (path: string, shown: string) => {
    const s = signing(path);
    if (!s.identifier || !s.team || !s.requirement) return;
    try {
      checkRequirement(s.requirement, s.identifier, s.team);
    } catch {
      return;
    }
    if (helpers.some((h) => h.path === shown)) return;
    const isBundle = existsSync(join(path, "Contents/Info.plist"));
    helpers.push({ path: shown, identifier_type: isBundle ? "bundleID" : "path", identifier: s.identifier, team_id: s.team, designated_requirement: s.requirement });
  };
  const background: BackgroundItem[] = [];
  const addItem = (it: BackgroundItem) => {
    if (!background.some((b) => (it.label && b.label === it.label) || (!it.label && it.bundle_id && b.bundle_id === it.bundle_id))) background.push(it);
  };
  const system_extensions: SystemExtension[] = [];
  const app_extensions: AppExtension[] = [];
  const kernel_extensions: { bundle_id: string; team_id: string }[] = [];
  const addKexts = (dir: string) => {
    for (const k of dirs(dir, ".kext")) {
      const info = readPlist(join(k, "Contents/Info.plist"));
      const s = signing(k);
      const bid = typeof info?.CFBundleIdentifier === "string" ? info.CFBundleIdentifier : null;
      if (bid && BUNDLE_RE.test(bid) && s.team && !kernel_extensions.some((e) => e.bundle_id === bid)) kernel_extensions.push({ bundle_id: bid, team_id: s.team });
    }
  };
  const declared = new Set<string>();

  const payload = o.payload ? payloadRoots(o.payload) : [];
  const roots = payload.map((x) => x.root);
  // Where a file of the payload ends up: its path below the payload root, from its component's install-location.
  const installedPath = (file: string): string => {
    const x = payload.find((r) => file.startsWith(r.root + "/"));
    return x ? join(x.location, relative(x.root, file)) : file;
  };
  /** The payload folders that end up at an absolute path, from every component whose install-location holds it. */
  const payloadAt = (p: string): string[] =>
    payload.flatMap((x) => (x.location === "/" ? [join(x.root, p)] : p === x.location || p.startsWith(x.location + "/") ? [join(x.root, relative(x.location, p))] : []));
  const inPayload = (p: string): string | null => {
    if (!p.startsWith("/")) return null;
    return payloadAt(p).find((f) => existsSync(f)) ?? null;
  };

  /**
   * One bundle: the app itself, or for a pkg every other app the package installs (Karabiner-Elements puts its
   * driver extension in a separate manager app). `show` turns a file into the path an admin sees.
   */
  const scanBundle = (top: string, foundIn: BackgroundItem["found_in"], show: (f: string) => string) => {
    // The app and every helper app inside it: a helper registers its own agents and daemons (SMAppService) from its
    // own Contents/Library, and ships its own login items.
    for (const bundle of [top, ...nestedBundles(top)]) scanOne(bundle, foundIn, show);
    // Launchd job definitions the app carries elsewhere and writes out itself when it runs.
    for (const f of templatePlists(top)) {
      const it = launchdItem(f, "unknown", "template", () => null);
      if (it?.label) addItem(it);
    }
  };
  const scanOne = (bundle: string, foundIn: BackgroundItem["found_in"], show: (f: string) => string) => {
    const c = join(bundle, "Contents");
    const resolve = (p: string): string | null => {
      if (p.startsWith("/")) return inPayload(p);
      const full = join(bundle, p);
      return existsSync(full) ? full : null;
    };
    for (const f of dirs(join(c, "Library/LaunchServices"), "")) if (statSync(f).isFile()) addHelper(f, show(f));
    for (const [d, kind] of [["Library/LaunchAgents", "agent"], ["Library/LaunchDaemons", "daemon"]] as const) {
      for (const f of dirs(join(c, d), ".plist")) {
        const it = launchdItem(f, kind, foundIn, resolve);
        if (it) addItem(it);
        const prog = it?.program ? resolve(it.program) : null;
        if (prog) addHelper(prog, show(prog));
      }
    }
    for (const a of dirs(join(c, "Library/LoginItems"), ".app")) {
      addHelper(a, show(a));
      const info = readPlist(join(a, "Contents/Info.plist"));
      const s = signing(a);
      const bid = typeof info?.CFBundleIdentifier === "string" && BUNDLE_RE.test(info.CFBundleIdentifier) ? info.CFBundleIdentifier : null;
      if (bid) addItem({ kind: "login_item", label: bid, bundle_id: bid, program: show(a), ...(s.team ? { team_id: s.team } : {}), found_in: foundIn });
      for (const p of [...declaredPrivacy(Object.keys(info ?? {})), ...localizedPrivacy(a)]) declared.add(p);
    }
    // Network and endpoint security extensions end in .systemextension, DriverKit drivers in .dext.
    for (const x of [...dirs(join(c, "Library/SystemExtensions"), ".systemextension"), ...dirs(join(c, "Library/SystemExtensions"), ".dext")]) {
      const info = readPlist(join(x, "Contents/Info.plist"));
      const s = signing(x);
      const bid = typeof info?.CFBundleIdentifier === "string" ? info.CFBundleIdentifier : s.identifier;
      if (!bid || !BUNDLE_RE.test(bid) || !s.team || system_extensions.some((e) => e.bundle_id === bid)) continue;
      const types = extensionTypes(entitlements(x), info);
      const ext: SystemExtension = { bundle_id: bid, team_id: s.team, types: x.endsWith(".dext") && types.includes("other") ? ["driver"] : types };
      if (s.requirement && accepted(s.requirement, bid, s.team)) ext.designated_requirement = s.requirement;
      const providers = networkProviders(info);
      if (providers.length) ext.network_providers = providers;
      system_extensions.push(ext);
    }
    // App extensions: in PlugIns (NSExtension) and Extensions (ExtensionKit).
    for (const x of [...dirs(join(c, "PlugIns"), ".appex"), ...dirs(join(c, "Extensions"), ".appex")]) {
      const info = readPlist(join(x, "Contents/Info.plist"));
      const s = signing(x);
      const bid = typeof info?.CFBundleIdentifier === "string" ? info.CFBundleIdentifier : s.identifier;
      const point = extensionPoint(info);
      if (!bid || !BUNDLE_RE.test(bid) || !s.team || !point || app_extensions.some((e) => e.bundle_id === bid)) continue;
      const ext: AppExtension = { bundle_id: bid, team_id: s.team, extension_point: point, path: show(x) };
      if (s.requirement && accepted(s.requirement, bid, s.team)) ext.designated_requirement = s.requirement;
      app_extensions.push(ext);
    }
    addKexts(join(c, "Library/Extensions"));
  };

  scanBundle(app, "app", (f) => relative(app, f));
  if (o.payload) {
    const own = realpathSync(app);
    for (const b of roots.flatMap((r) => bundlesIn(r))) {
      if (realpathSync(b) !== own) scanBundle(b, "package", installedPath);
    }
    // A pkg also puts launchd property lists, helpers and kexts in /Library itself, from whichever component's
    // install-location holds those folders.
    for (const [d, kind] of [["/Library/LaunchAgents", "agent"], ["/Library/LaunchDaemons", "daemon"]] as const) {
      for (const f of payloadAt(d).flatMap((x) => dirs(x, ".plist"))) {
        const it = launchdItem(f, kind, "package", inPayload);
        if (it) addItem(it);
        const prog = it?.program ? inPayload(it.program) : null;
        if (prog) addHelper(prog, installedPath(prog));
      }
    }
    for (const f of payloadAt("/Library/PrivilegedHelperTools").flatMap((x) => dirs(x, ""))) if (statSync(f).isFile()) addHelper(f, installedPath(f));
    for (const x of payloadAt("/Library/Extensions")) addKexts(x);
  }
  // Labels the reviewed recipe removes on uninstall, which neither the bundle, the payload nor the install test shows.
  // They may be made by the app when it runs, or be left from an older version the recipe also cleans up after: the
  // site lists them apart, never as something that runs.
  // A draft may still say REVIEW here instead of a list.
  const named = Array.isArray(r.uninstall?.launchd) ? r.uninstall!.launchd : [];
  for (const label of named) {
    if (!background.some((b) => b.label === label || b.bundle_id === label) && LABEL_RE.test(label)) background.push({ kind: "unknown", label, found_in: "recipe" });
  }

  const info = readPlist(join(contents, "Info.plist")) ?? {};
  for (const p of [...declaredPrivacy(Object.keys(info)), ...localizedPrivacy(app)]) declared.add(p);

  // Permissions without a usage description, from the code of the app and of everything the package installs.
  const scanned = new Set<string>();
  const hits = scanCode(app, (f) => relative(app, f), scanned);
  for (const root of roots) hits.push(...scanCode(root, installedPath, scanned));

  const senders = notificationSenders(app, info);
  return {
    id: r.id,
    status: "analysed",
    analysed: { version: o.version, at: (o.now ?? new Date()).toISOString().replace(/\.\d{3}Z$/, "Z"), source_sha256: o.sha256, method: "static", detector: DETECTOR, platform: "macos" },
    code: { identifier: r.bundle_id, team_id: r.team_id, designated_requirement: requirement, requirement_from: requirementFrom },
    helpers: helpers.sort((a, b) => (a.path < b.path ? -1 : 1)),
    declared_privacy: [...declared].sort(),
    detected_privacy: foldSignals(hits),
    system_extensions,
    kernel_extensions,
    background_items: background,
    notifications: senders.length > 0,
    notification_senders: senders,
    app_extensions,
    advice: [],
  };
}

/** Every .app a payload holds, also hidden ones and ones deep in /Library, but not apps inside another bundle. */
function bundlesIn(root: string, depth = 8): string[] {
  if (depth < 0 || !existsSync(root)) return [];
  const out: string[] = [];
  for (const e of readdirSync(root, { withFileTypes: true })) {
    if (!e.isDirectory()) continue;
    const p = join(root, e.name);
    if (e.name.endsWith(".app")) out.push(p);
    else if (!/\.(framework|bundle|plugin|kext|systemextension|dext|xpc|appex)$/.test(e.name)) out.push(...bundlesIn(p, depth - 1));
  }
  return out.sort();
}

/**
 * Each component package's Payload in an expanded package, with where it is installed: the install-location of the
 * PackageInfo next to it ("/" when it names none). TeamViewer puts its uninstaller in /Library/Application
 * Support/TeamViewer, so its Payload stands for that folder, not for "/".
 */
export function payloadRoots(expanded: string): { root: string; location: string }[] {
  const out: { root: string; location: string }[] = [];
  const walk = (d: string, depth: number) => {
    if (depth < 0 || !existsSync(d)) return;
    for (const e of readdirSync(d, { withFileTypes: true })) {
      if (!e.isDirectory()) continue;
      if (e.name === "Payload") out.push({ root: join(d, e.name), location: installLocation(join(d, "PackageInfo")) });
      else if (!e.name.endsWith(".app")) walk(join(d, e.name), depth - 1);
    }
  };
  walk(expanded, 3);
  return out;
}

/** The install-location a component's PackageInfo names, as an absolute path without a trailing slash; "/" without one. */
export function installLocation(packageInfo: string): string {
  let xml = "";
  try {
    xml = readFileSync(packageInfo, "utf8").slice(0, 64 * 1024);
  } catch {
    return "/";
  }
  const m = /<pkg-info\b[^>]*\binstall-location="([^"]*)"/.exec(xml);
  const loc = (m?.[1] ?? "/").replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">");
  if (!loc.startsWith("/") || loc.split("/").includes("..") || /[\0\n]/.test(loc)) return "/";
  return loc.length > 1 ? loc.replace(/\/+$/, "") || "/" : "/";
}


/** Every .app inside a bundle, at any depth (helper apps in Library/LaunchServices, Resources, Frameworks ...). */
export function nestedBundles(bundle: string, max = 500): string[] {
  const out: string[] = [];
  const walk = (d: string, depth: number) => {
    if (depth < 0 || out.length >= max) return;
    let entries;
    try {
      entries = readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      const p = join(d, e.name);
      if (e.name.endsWith(".app")) out.push(p);
      walk(p, depth - 1);
    }
  };
  walk(join(bundle, "Contents"), 12);
  return out.sort();
}

/**
 * Launchd job definitions a bundle carries outside its own LaunchAgents and LaunchDaemons folders: a .plist with a
 * Label and a program, which the app writes to ~/Library/LaunchAgents or /Library/LaunchDaemons itself when it runs
 * (Setapp keeps them in the Resources of its helper apps). Only small files that name both keys are read.
 */
export function templatePlists(bundle: string, max = 50_000): string[] {
  const out: string[] = [];
  let seen = 0;
  const walk = (d: string, depth: number) => {
    if (depth < 0 || seen > max) return;
    let entries;
    try {
      entries = readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const p = join(d, e.name);
      if (e.isDirectory()) {
        if (!/^Launch(Agents|Daemons)$/.test(e.name) && e.name !== "_CodeSignature") walk(p, depth - 1);
        continue;
      }
      if (!e.isFile() || ++seen > max || !e.name.endsWith(".plist") || e.name === "Info.plist") continue;
      try {
        if (statSync(p).size > 64 * 1024) continue;
        const b = readFileSync(p);
        if (b.includes("Label") && b.includes("Program")) out.push(p);
      } catch {
        continue;
      }
    }
  };
  walk(join(bundle, "Contents"), 14);
  return out.sort();
}

/** Whether a requirement has the accepted shape for this code: only those are published. */
function accepted(requirement: string, identifier: string, team: string): boolean {
  try {
    checkRequirement(requirement, identifier, team);
    return true;
  } catch {
    return false;
  }
}

/** The extension point of an .appex: NSExtension.NSExtensionPointIdentifier, or ExtensionKit's EXAppExtensionAttributes. */
export function extensionPoint(info: Record<string, unknown> | null): string | null {
  const ns = info && isObj(info.NSExtension) ? info.NSExtension : null;
  const ex = info && isObj(info.EXAppExtensionAttributes) ? info.EXAppExtensionAttributes : null;
  const p = (ns && ns.NSExtensionPointIdentifier) ?? (ex && ex.EXExtensionPointIdentifier);
  return typeof p === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(p) ? p : null;
}

/** The network extension providers of a system extension, from NetworkExtension.NEProviderClasses, without the com.apple.networkextension. prefix. */
export function networkProviders(info: Record<string, unknown> | null): string[] {
  const ne = info && isObj(info.NetworkExtension) ? info.NetworkExtension : null;
  const classes = ne && isObj(ne.NEProviderClasses) ? Object.keys(ne.NEProviderClasses) : [];
  return [...new Set(classes.map((k) => k.replace(/^com\.apple\.networkextension\./, "")).filter((k) => /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(k)))].sort();
}

/**
 * The bundle IDs whose code can post notifications: the app and every helper app inside it, each by its own Info.plist
 * (an alert style) or by its own executables, frameworks and dylibs linking UserNotifications or naming one of the
 * notification classes (Electron's, Firefox's XUL and Qt's live in frameworks and dylibs). A guess from the binaries
 * that errs towards true: a profile turns notifications on per bundle ID, so each one that may post is listed.
 */
function notificationSenders(app: string, info: Record<string, unknown>): string[] {
  const out: string[] = [];
  for (const bundle of [app, ...nestedBundles(app)]) {
    const own = bundle === app ? info : readPlist(join(bundle, "Contents/Info.plist")) ?? {};
    const bid = typeof own.CFBundleIdentifier === "string" && BUNDLE_RE.test(own.CFBundleIdentifier) ? own.CFBundleIdentifier : null;
    if (!bid || out.includes(bid)) continue;
    if (postsNotifications(bundle, own)) out.push(bid);
  }
  return out;
}

function postsNotifications(bundle: string, info: Record<string, unknown>): boolean {
  if (typeof info.NSUserNotificationAlertStyle === "string") return true;
  const fw = join(bundle, "Contents/Frameworks");
  const binaries = [...dirs(join(bundle, "Contents/MacOS"), ""), ...dirs(fw, ".framework").map((f) => join(f, basename(f, ".framework"))), ...dirs(fw, ".dylib")].filter((b) => existsSync(b) && statSync(b).isFile());
  if (binaries.some((b) => /UserNotifications\.framework/.test(sh("/usr/bin/otool", ["-L", b])))) return true;
  return binaries.some((b) => {
    try {
      execFileSync("/usr/bin/grep", ["-q", "-a", "-E", "UNUserNotificationCenter|NSUserNotificationCenter", b], { stdio: "ignore", timeout: 120_000 });
      return true;
    } catch {
      return false;
    }
  });
}

/** Adds what an install test saw: launchd jobs that only exist after installing. */
export function addInstalled(entry: MdmEntry, items: BackgroundItem[]): void {
  if (entry.status !== "analysed") return;
  for (const it of items) {
    const known = entry.background_items!.find((b) => b.label && b.label === it.label);
    if (known) {
      if (known.found_in === "recipe" || known.found_in === "template") Object.assign(known, it);
    } else entry.background_items!.push(it);
  }
  entry.analysed!.method = "install";
}

/** The launchd jobs an install added, read from their property lists in /Library. */
export function installedItems(files: string[]): BackgroundItem[] {
  return files.flatMap((f) => {
    const kind = f.includes("/LaunchDaemons/") ? "daemon" : "agent";
    const it = launchdItem(f, kind, "install", (p) => (p.startsWith("/") && existsSync(p) ? p : null));
    return it ? [it] : [];
  });
}

// ---------------------------------------------------------------------------------------------------------------

function loadRecipes(): Recipe[] {
  return readdirSync(join(ROOT, "recipes"))
    .filter((f) => f.endsWith(".yaml"))
    .sort()
    .map((f) => checkRecipe(f, parse(readFileSync(join(ROOT, "recipes", f), "utf8"))));
}

function main(): void {
  const [cmd] = process.argv.slice(2);
  const recipes = loadRecipes();
  const dir = join(ROOT, "mdm");
  if (cmd === "check") {
    const stray = existsSync(dir) ? readdirSync(dir).filter((f) => !recipes.some((r) => `${r.id}.json` === f)) : [];
    const problems: string[] = stray.map((f) => `mdm/${f}: no recipe has this id`);
    const file = assemble({ catalog: "oar", sequence: 1, generated_at: "1970-01-01T00:00:00Z", expires_at: "1970-01-01T00:00:00Z" }, recipes, (id) => readEntry(dir, id), (m) => problems.push(m));
    const count = (s: string) => file.apps.filter((a) => a.status === s).length;
    console.log(`${file.apps.length} apps: ${count("analysed")} analysed, ${count("pending")} pending, ${count("failed")} failed`);
    // A warning, never a failure: these facts are optional help and never hold anything back.
    for (const p of problems) console.log(`::warning::${p}`);
    return;
  }
  console.error("usage: node tools/mdm.ts check   (dist/mdm.json is written by tools/build.ts)");
  process.exitCode = 2;
}

if (import.meta.main) main();
