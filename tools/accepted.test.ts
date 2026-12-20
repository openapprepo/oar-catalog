// What a person accepted (accepted/<id>.yaml): the files in the repository fit, a finding is only accepted while what
// the check sees is what was accepted, and codesign's words are read the same for the download and the installed app.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { acceptedIds, acceptedVersions, applyAccepted, checkAccepted, readAccepted, strictFlag, strictSeen, UNRECOGNISED, type AcceptedFile } from "./accepted.ts";
import { report } from "./verify.ts";

const ROOT = resolve(import.meta.dirname, "..");
const DETRITUS = "resource fork, Finder information, or similar detritus not allowed";
const FINDER = "Disallowed xattr com.apple.FinderInfo";
const record = (over: Record<string, unknown> = {}): Record<string, unknown> => ({ finding: "strict-signature", kinds: [FINDER, DETRITUS], reason: "Finder information is not part of what the signature seals.", accepted_by: "octocat", accepted_on: "2026-12-11", ...over });
const file = (...findings: unknown[]): unknown => ({ id: "x", findings });

test("every file in accepted/ fits and belongs to a recipe", () => {
  for (const id of acceptedIds(ROOT)) {
    assert.ok(existsSync(join(ROOT, "recipes", `${id}.yaml`)), `accepted/${id}.yaml has no recipe`);
    assert.ok(readAccepted(ROOT, id));
  }
  assert.equal(readAccepted(ROOT, "no-such-app"), null);
});

test("an accepted finding says what was seen, why, who and when", () => {
  assert.ok(checkAccepted("x.yaml", file(record())));
  assert.ok(checkAccepted("x.yaml", file(record({ pull_request: 111 }))));
  const refused: [unknown, RegExp][] = [
    [[], /not a mapping/],
    [{ id: "y", findings: [record()] }, /id must be the file name/],
    [{ id: "x", findings: [] }, /at least one finding/],
    [{ id: "x", findings: [record()], note: "x" }, /unknown field note/],
    [file(record({ finding: "new recipe" })), /finding must be one of/],
    [file(record(), record()), /is there twice/],
    [file(record({ kinds: [] })), /kinds must be a list/],
    [file(record({ kinds: [FINDER, FINDER] })), /names something twice/],
    [file(record({ kinds: [`${UNRECOGNISED}anything`] })), /can not be accepted/],
    [file(record({ reason: "ok" })), /reason must say why/],
    [file(record({ accepted_by: "not a login" })), /GitHub login/],
    [file(record({ accepted_on: "2026-02-31" })), /accepted_on must be a date/],
    [file(record({ accepted_on: "11 Dec 2026" })), /accepted_on must be a date/],
    [file(record({ pull_request: "111" })), /pull_request must be the number/],
    [file(record({ files: ["Contents"] })), /unknown field files/],
  ];
  for (const [doc, why] of refused) assert.throws(() => checkAccepted("x.yaml", doc), why);
});

test("codesign's complaints are read without paths, the same for the download and the installed app", () => {
  const out = (app: string) =>
    [
      `${app}: ${DETRITUS}`,
      `In subcomponent: ${app}/Contents/Frameworks/Sparkle.framework`,
      `file with invalid attached data: ${FINDER} found on ${app}/Contents/Frameworks/CrashReporter.framework`,
      `file with invalid attached data: ${FINDER} found on ${app}/Contents/Resources/x.icns`,
      "",
    ].join("\n");
  const download = strictSeen(out("/var/folders/ab/T/verify-x/mnt/X Y.app"), "/var/folders/ab/T/verify-x/mnt/X Y.app", "download");
  const installed = strictSeen(out("/Applications/X Y.app"), "/Applications/X Y.app", "installed");
  assert.deepEqual(download.kinds, [FINDER, DETRITUS]);
  assert.deepEqual(download.files, [".", "Contents/Frameworks/CrashReporter.framework", "Contents/Frameworks/Sparkle.framework", "Contents/Resources/x.icns"]);
  assert.deepEqual({ ...installed, where: "download" }, download);
});

test("a complaint that is not recognised, or is about another path, is a kind that can not be accepted", () => {
  const app = "/Applications/X.app";
  const odd = strictSeen(`${app}: ${DETRITUS}\nsomething new about ${app}/Contents\nfile with invalid attached data: ${FINDER} found on /Applications/Other.app/x\n`, app, "installed");
  assert.deepEqual(odd.kinds, [DETRITUS, `${UNRECOGNISED}file with invalid attached data: ${FINDER} found on /Applications/Other.app/x`, `${UNRECOGNISED}something new about <app>/Contents`].sort());
  const res = applyAccepted({ flags: [strictFlag("installed") + "…"], strict: [odd] }, checkAccepted("x.yaml", file(record())));
  assert.equal(res.flags.length, 1);
  assert.equal(res.accepted, undefined);
});

test("a finding is accepted only while everything seen is what was accepted", () => {
  const accepted = checkAccepted("x.yaml", file(record({ pull_request: 111 }))) as AcceptedFile;
  const seen = (where: string, kinds: string[]) => ({ where, kinds, files: ["."] });
  const flags = () => ["new recipe", strictFlag("download") + "X.app: …", strictFlag("installed") + "/Applications/X.app: …", "changed: accepted/x.yaml, the findings a person accepted for this app"];

  const both = applyAccepted({ flags: flags(), strict: [seen("download", [FINDER, DETRITUS]), seen("installed", [DETRITUS])] }, accepted);
  assert.deepEqual(both.flags, ["new recipe", "changed: accepted/x.yaml, the findings a person accepted for this app"]);
  assert.deepEqual(both.accepted?.map((a) => [a.where, a.accepted_by, a.pull_request]), [["download", "octocat", 111], ["installed", "octocat", 111]]);

  // One kind more than was accepted: that copy asks for a person again, the other stays accepted.
  const more = applyAccepted({ flags: flags(), strict: [seen("download", [FINDER, DETRITUS]), seen("installed", [DETRITUS, "a sealed resource is missing or invalid"])] }, accepted);
  assert.deepEqual(more.flags, ["new recipe", strictFlag("installed") + "/Applications/X.app: …", "changed: accepted/x.yaml, the findings a person accepted for this app"]);
  assert.equal(more.accepted?.length, 1);

  // Nothing written down, or nothing read from codesign: nothing is accepted.
  assert.deepEqual(applyAccepted({ flags: flags(), strict: [seen("download", [DETRITUS])] }, null).flags, flags());
  assert.deepEqual(applyAccepted({ flags: flags(), strict: [seen("download", [])] }, accepted).flags, flags());
  assert.deepEqual(applyAccepted({ flags: flags() }, accepted).flags, flags());
});

test("the report shows an accepted finding with its reason and who accepted it, and does not ask for a person", () => {
  const base = { version: "1", url: "https://x.example/x.dmg", sha256: "ab".repeat(32), size: 1000, appVersion: "1", signedAt: null, install: "passed" as const, notes: [], failures: [] };
  const accepted = [{ where: "download", finding: "strict-signature" as const, kinds: [FINDER], files: [".", "Contents/a"], reason: "It is not part of the seal", accepted_by: "octocat", accepted_on: "2026-12-11", pull_request: 111 }];
  const md = report([{ ...base, id: "x", flags: [], accepted }], { install: true, system: "x" });
  assert.match(md, /\| ✅ \| `x` \|/);
  assert.match(md, /\*\*Accepted before:\*\* download: the signature is valid but fails codesign --strict \(Disallowed xattr com\.apple\.FinderInfo; 2 places in the app\)\. It is not part of the seal\. Accepted by `octocat` on 2026-12-11, pull request #111, in `accepted\/x\.yaml`\./);
  assert.match(md, /Nothing for a person to look at/);
  assert.match(report([{ ...base, id: "x", flags: ["new recipe"], accepted }], { install: true, system: "x" }), /\| ⚠️ \| `x` \|/);
});

test("a finding for which the MDM check withholds a version is accepted for one named version only", () => {
  const one = (over: Record<string, unknown> = {}): Record<string, unknown> => ({ finding: "not-notarised", version: "4.2.0", reason: "Apple's notary service was down during the check of this version.", accepted_by: "octocat", accepted_on: "2026-12-21", reference_url: "https://github.com/openapprepo/oar-catalog/issues/1234", ...over });
  assert.ok(checkAccepted("x.yaml", file(one())));
  assert.ok(checkAccepted("x.yaml", file(one(), one({ version: "4.2.1" }), one({ finding: "signature" }), record())));
  assert.ok(checkAccepted("x.yaml", file(one({ kinds: ["rejected"] }))));
  const refused: [unknown, RegExp][] = [
    [file(one({ version: undefined })), /version must name the one version/],
    [file(one({ version: 4.2 })), /version must name the one version/],
    [file(one({ version: "4.*" })), /version must name the one version/],
    [file(one(), one()), /not-notarised 4.2.0 is there twice/],
    [file(record({ version: "1.0" })), /version only comes with/],
    [file(one({ reference_url: "http://example.com/1" })), /reference_url must be an https link/],
    [file(one({ kinds: [] })), /kinds must be a list/],
  ];
  for (const [doc, why] of refused) assert.throws(() => checkAccepted("x.yaml", doc), why);
});

test("acceptedVersions lists finding and version per app from the files in the repository", () => {
  for (const [id, set] of acceptedVersions(ROOT)) {
    assert.ok(existsSync(join(ROOT, "recipes", `${id}.yaml`)));
    for (const k of set) assert.match(k, /^(not-notarised|signature) \S/);
  }
});
