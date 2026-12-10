// The app request flow without the network: reading the issue form, the precheck decision and the checks on the
// draft output before it becomes a pull request.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import type { LabelInfo } from "./import-local.ts";
import { draftFiles } from "./open-pr.ts";
import { knownDownload, parseRequest, precheck, type Context, type Probe } from "./precheck.ts";

const ROOT = resolve(import.meta.dirname, "..");
const fixture = readFileSync(join(ROOT, "tools/fixtures/app-request.md"), "utf8");
const form = (name: string, homepage: string, download: string, team = "_No response_") =>
  `### App name\n\n${name}\n\n### Homepage\n\n${homepage}\n\n### Download URL\n\n${download}\n\n### Team ID (optional)\n\n${team}\n\n### Anything else (optional)\n\n_No response_\n`;

test("the issue form is read field by field", () => {
  assert.deepEqual(parseRequest(fixture), { name: "Rectangle", homepage: "https://rectangleapp.com/", download: "https://github.com/rxhanson/Rectangle/releases/download/v2.0.5/Rectangle2.0.5.dmg", team: null });
  assert.equal(parseRequest(form("X.app", "https://x.example/", "https://x.example/x.dmg", "ABCDE12345")).team, "ABCDE12345");
  assert.throws(() => parseRequest(form("x; rm -rf /", "http://x.example/", "https://u:p@x.example/x.dmg", "abc")), (e: Error) => /App name/.test(e.message) && /Homepage/.test(e.message) && /Download URL/.test(e.message) && /Team ID/.test(e.message));
});

test("a download is known when it belongs to the homepage or the Homebrew cask", () => {
  assert.ok(knownDownload("https://dl.x.example/x.dmg", "https://www.x.example/", null));
  assert.ok(knownDownload("https://github.com/a/b/releases/download/v1/b.dmg", "https://b.example/", "https://github.com/a/b/releases/download/v0/b.dmg"));
  assert.equal(knownDownload("https://github.com/evil/b/releases/download/v1/b.dmg", "https://b.example/", "https://github.com/a/b/releases/download/v0/b.dmg"), null);
  assert.equal(knownDownload("https://files.example.net/b.dmg", "https://b.example/", null), null);
});

const label: LabelInfo = { names: ["rectangle"], type: "dmg", downloadURL: null, pkgName: null, versionKey: null };
const good: Probe = { ok: true, status: 206, finalUrl: "https://release-assets.githubusercontent.com/x", contentType: "application/octet-stream", size: 5_000_000, format: null };
const ctx = (o: Partial<Context> = {}): Context => ({
  labels: new Map([["Rectangle\u0000XSYZ3E4B7D", [label]]]),
  casks: [{ token: "rectangle", url: "https://github.com/rxhanson/Rectangle/releases/download/v2.0.4/Rectangle2.0.4.dmg", artifacts: [{ app: ["Rectangle.app"] }] }],
  recipes: [{ id: "sonos", name: "Sonos", homepage: "https://www.sonos.com/" }],
  recentByAuthor: 0,
  recentAuto: 0,
  probe: async () => good,
  ...o,
});

test("precheck: auto when everything adds up", async () => {
  const d = await precheck(fixture, ctx());
  assert.equal(d.decision, "auto", d.reasons.join("; "));
  assert.equal(d.label, "rectangle");
  assert.equal(d.cask, "rectangle");
});

test("precheck: review when a source or a limit does not add up", async () => {
  assert.equal((await precheck(fixture, ctx({ casks: [] }))).decision, "review", "GitHub download without a cask to vouch for it");
  assert.equal((await precheck(form("Rectangle", "https://rectangleapp.com/", "https://github.com/rxhanson/Rectangle/releases/download/v2.0.5/Rectangle2.0.5.dmg", "ABCDE12345"), ctx())).decision, "review", "Team ID differs from the label");
  assert.equal((await precheck(fixture, ctx({ recentByAuthor: 3 }))).decision, "review");
  assert.equal((await precheck(fixture, ctx({ recentAuto: 20 }))).decision, "review");
});

test("precheck: no Installomator label is only a note", async () => {
  const d = await precheck(fixture, ctx({ labels: new Map() }));
  assert.equal(d.decision, "auto", d.reasons.join("; "));
  assert.ok(d.notes.some((n) => n.startsWith("no Installomator label")));
});

test("precheck: reject what cannot work", async () => {
  assert.equal((await precheck("### App name\n\n\n", ctx())).decision, "reject");
  assert.equal((await precheck(form("Sonos", "https://www.sonos.com/", "https://www.sonos.com/x.dmg"), ctx())).decision, "reject", "already in the catalog");
  assert.equal((await precheck(fixture, ctx({ probe: async () => ({ ...good, ok: false, status: 404 }) }))).decision, "reject");
  assert.equal((await precheck(fixture, ctx({ probe: async () => ({ ...good, contentType: "text/html; charset=utf-8" }) }))).decision, "reject");
  assert.equal((await precheck(fixture, ctx({ probe: async () => ({ ...good, size: 1000 }) }))).decision, "reject");
});

test("only the expected draft files become a pull request", () => {
  const avif = (size: number) => readFileSync(join(import.meta.dirname, "fixtures", `icon-${size}.avif`));
  const make = () => {
    const dir = mkdtempSync(join(tmpdir(), "draft-"));
    mkdirSync(join(dir, "recipes"));
    mkdirSync(join(dir, "icons"));
    writeFileSync(join(dir, "recipes/x-app.yaml"), "id: x-app\nname: X\n");
    writeFileSync(join(dir, "icons/x-app-512.avif"), avif(512));
    writeFileSync(join(dir, "icons/x-app-128.avif"), avif(128));
    writeFileSync(join(dir, "draft.json"), "{}");
    return dir;
  };
  const d = { id: "x-app", name: "X", ok: true, error: null, review: [] };
  assert.equal(draftFiles(make(), d).size, 3);
  const extra = make();
  writeFileSync(join(extra, "recipes/other.yaml"), "id: other\n");
  assert.throws(() => draftFiles(extra, d), /unexpected files/);
  const wrongSize = make();
  writeFileSync(join(wrongSize, "icons/x-app-128.avif"), avif(512));
  assert.throws(() => draftFiles(wrongSize, d), /128x128/);
  const png = make();
  writeFileSync(join(png, "icons/x-app-512.png"), Buffer.from("89504e470d0a1a0a", "hex"));
  assert.throws(() => draftFiles(png, d), /unexpected files/);
  const notAvif = make();
  writeFileSync(join(notAvif, "icons/x-app-512.avif"), Buffer.from("89504e470d0a1a0a0000000d49484452", "hex"));
  assert.throws(() => draftFiles(notAvif, d), /x-app-512\.avif/);
  assert.throws(() => draftFiles(make(), { ...d, id: "../x" }), /bad recipe id/);
  const otherId = make();
  writeFileSync(join(otherId, "recipes/x-app.yaml"), "id: y-app\n");
  assert.throws(() => draftFiles(otherId, d), /not a recipe/);
});

test("a draft's MDM facts go along only when they pass the check, and never stop the draft", () => {
  const avif = (size: number) => readFileSync(join(import.meta.dirname, "fixtures", `icon-${size}.avif`));
  const FIREFOX = 'identifier "org.mozilla.firefox" and anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] /* exists */ and certificate leaf[field.1.2.840.113635.100.6.1.13] /* exists */ and certificate leaf[subject.OU] = "43AQ936H96"';
  const entry = (o: Record<string, unknown> = {}) => ({
    id: "firefox",
    status: "analysed",
    analysed: { version: "146.0", at: "2026-12-08T10:00:00Z", source_sha256: "ab".repeat(32), method: "install" },
    code: { identifier: "org.mozilla.firefox", team_id: "43AQ936H96", designated_requirement: FIREFOX },
    helpers: [],
    declared_privacy: ["Camera"],
    system_extensions: [],
    kernel_extensions: [],
    background_items: [],
    notifications: true,
    advice: [],
    ...o,
  });
  const make = (mdm?: unknown) => {
    const dir = mkdtempSync(join(tmpdir(), "draft-"));
    mkdirSync(join(dir, "recipes"));
    mkdirSync(join(dir, "icons"));
    writeFileSync(join(dir, "recipes/firefox.yaml"), "id: firefox\nname: Firefox\nbundle_id: org.mozilla.firefox\nteam_id: 43AQ936H96\nhomepage: REVIEW\n");
    writeFileSync(join(dir, "icons/firefox-512.avif"), avif(512));
    writeFileSync(join(dir, "icons/firefox-128.avif"), avif(128));
    if (mdm !== undefined) {
      mkdirSync(join(dir, "mdm"));
      writeFileSync(join(dir, "mdm/firefox.json"), typeof mdm === "string" ? mdm : JSON.stringify(mdm));
    }
    return dir;
  };
  const d = { id: "firefox", name: "Firefox", ok: true, error: null, review: [] };
  const good = draftFiles(make(entry()), d);
  assert.equal(good.size, 4);
  assert.equal(JSON.parse(good.get("mdm/firefox.json")!.toString("utf8")).declared_privacy[0], "Camera");
  // Left out, the draft itself still goes through: another Team ID, an unknown field, not JSON, a failed entry.
  assert.equal(draftFiles(make(entry({ code: { identifier: "org.mozilla.firefox", team_id: "EQHXZ8M8AV", designated_requirement: FIREFOX } })), d).size, 3);
  assert.equal(draftFiles(make(entry({ script: "rm -rf /" })), d).size, 3);
  assert.equal(draftFiles(make("{"), d).size, 3);
  assert.equal(draftFiles(make({ id: "firefox", status: "failed", reason: "inspect-failed" }), d).size, 3);
  // Only the draft's own id: facts for another app are an unexpected file.
  const other = make(entry());
  writeFileSync(join(other, "mdm/chrome.json"), "{}");
  assert.throws(() => draftFiles(other, d), /unexpected files/);
});

test("fixed-version links are recognised", async () => {
  const { fixedVersion } = await import("./precheck.ts");
  assert.equal(fixedVersion("https://github.com/p0deje/Maccy/releases/download/2.8.0/Maccy.app.zip"), "2.8.0");
  assert.equal(fixedVersion("https://github.com/rxhanson/Rectangle/releases/download/v2.0.5/Rectangle2.0.5.dmg"), "2.0.5");
  assert.equal(fixedVersion("https://dl-portal.iina.io/IINA.v1.3.5.dmg"), "1.3.5");
  assert.equal(fixedVersion("https://dl.google.com/chrome/mac/universal/stable/GGRO/googlechrome.dmg"), null);
  assert.equal(fixedVersion("https://download.teamviewer.com/download/TeamViewer.dmg"), null);
});

test("a draft says where new versions come from, and compares versions numerically", async () => {
  const { compareVersions, versionSource } = await import("./draft.ts");
  assert.equal(compareVersions("2.10", "2.9.1"), 1);
  assert.equal(compareVersions("2.8.0", "2.8"), 0);
  assert.equal(compareVersions("1.9", "2.0"), -1);
  assert.match(versionSource({ type: "github", repo: "p0deje/Maccy", asset: "*.zip" }, undefined, "from the Homebrew cask maccy"), /latest GitHub release of p0deje\/Maccy/);
  assert.match(versionSource({ type: "extract" }, "https://x.example/latest.dmg", "the link from the request"), /versions\.json/);
  assert.match(versionSource("download", "https://x.example/latest.dmg", ""), /not settled/);
  assert.match(versionSource("REVIEW", undefined, ""), /not settled/);
});
