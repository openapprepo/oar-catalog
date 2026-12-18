// What a profile can manage per macOS version, read from Apple's schemas (tools/mdm-capabilities.ts). The schemas here
// are small copies in the shape of github.com/apple/device-management; the real mapping is checked against its own rules.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { availableOn, before, build, diff, readMapping, type Capabilities } from "./mdm-capabilities.ts";

const SHA = "4247d80aa8b8e6c1e1f2f3a4b5c6d7e8f9a0b1c2";
const TCC = "mdm/profiles/com.apple.TCC.configuration-profile-policy.yaml";
const APP = "declarative/declarations/configurations/app.settings.yaml";

const identity = `
          - key: IdentityDict
            type: <dictionary>
            subkeys:
            - key: Identifier
              type: <string>
            - key: Authorization
              type: <string>
              supportedOS:
                macOS:
                  introduced: '11.0'
              rangelist:
              - Allow
              - Deny
              - AllowStandardUserToSetSystemService`;

function apple(o: { cameraDeprecated?: boolean; extraKey?: boolean } = {}): string {
  const dir = mkdtempSync(join(tmpdir(), "apple-"));
  const write = (f: string, text: string) => {
    mkdirSync(dirname(join(dir, f)), { recursive: true });
    writeFileSync(join(dir, f), text);
  };
  write("CHANGES.md", "# Changes in 27.3\n\n## declarative\n\n# Changes in 27.2\n");
  write(TCC, `title: Privacy Preferences Policy Control
payload:
  payloadtype: com.apple.TCC.configuration-profile-policy
  supportedOS:
    iOS:
      introduced: n/a
    macOS:
      introduced: '10.14'
      devicechannel: true
      userchannel: false
      supervised: false
      userapprovedmdm: true
payloadkeys:
- key: Services
  type: <dictionary>
  subkeys:
  - key: Camera
    type: <array>
${o.cameraDeprecated ? "    supportedOS:\n      macOS:\n        deprecated: '27.0'\n" : ""}    content: A system camera. A profile can't grant access to the camera; it can only deny it.
    subkeys:${identity}
  - key: PostEvent
    type: <array>
    subkeys:${identity}
${o.extraKey ? "  - key: NewService\n    type: <array>\n    supportedOS:\n      macOS:\n        introduced: '27.3'\n" : ""}  - key: iOSOnly
    type: <array>
    supportedOS:
      macOS:
        introduced: n/a
`);
  write(APP, `title: App:Settings
payload:
  declarationtype: com.apple.configuration.app.settings
  supportedOS:
    macOS:
      introduced: '27.0'
      allowed-enrollments:
      - supervised
      allowed-scopes:
      - system
      - user
payloadkeys:
- key: Privacy
  type: <dictionary>
  supportedOS:
    macOS:
      allowed-scopes:
      - user
  subkeys:
  - key: PermissionDefaults
    type: <dictionary>
    subkeys:
    - key: ANY
      type: <dictionary>
      subkeys:
      - key: Camera
        type: <string>
        rangelist:
        - None
        - Allow
`);
  return dir;
}

const MAPPING = `capabilities:
  - id: pppc.Camera
    file: ${TCC}
    key: Services.Camera
    fact: declared_privacy:Camera
    values: [Deny]
  - id: pppc.PostEvent
    file: ${TCC}
    key: Services.PostEvent
    fact: detected_privacy:PostEvent
    values: [Allow, Deny]
  - id: app-settings.privacy.Camera
    file: ${APP}
    key: Privacy.PermissionDefaults.ANY.Camera
    fact: declared_privacy:Camera
`;

test("each capability gets its macOS support, values and requirements from Apple's schemas", () => {
  const c = build(apple({ cameraDeprecated: true }), readMapping(MAPPING), SHA);
  assert.deepEqual(c.apple, { version: "27.3", commit: SHA });
  const [camera, post, ddm] = c.capabilities;
  assert.deepEqual(camera.macos, { introduced: "10.14", deprecated: "27.0" });
  assert.deepEqual(camera.values, ["Deny"]);
  assert.deepEqual(camera.requires, { supervised: false, user_approved_mdm: true, channels: ["device"] });
  assert.equal(camera.type, "com.apple.TCC.configuration-profile-policy");
  assert.deepEqual(post.values, ["Allow", "Deny"]);
  // A declaration: its key narrows the scopes to the user.
  assert.equal(ddm.kind, "declaration");
  assert.deepEqual(ddm.macos, { introduced: "27.0" });
  assert.deepEqual(ddm.requires, { supervised: true, channels: ["user"] });
  assert.deepEqual(ddm.values, ["None", "Allow"]);
  // Every key on macOS is listed, a key that does not exist there is not.
  const tcc = c.payloads["com.apple.TCC.configuration-profile-policy"];
  assert.ok(tcc.keys.includes("Services.Camera.IdentityDict.Authorization"));
  assert.ok(!tcc.keys.some((k) => k.startsWith("Services.iOSOnly")));
  assert.ok(tcc.deprecated_keys.includes("Services.Camera"));
});

test("a value Apple does not list, or Allow where Apple says a profile can only deny, is refused", () => {
  assert.throws(() => build(apple(), readMapping(MAPPING.replace("values: [Deny]", "values: [Deny, Maybe]")), SHA), /Maybe are not in Apple's list/);
  assert.throws(() => build(apple(), readMapping(MAPPING.replace("    values: [Deny]\n", "")), SHA), /can only deny/);
});

test("a key that is gone or not on macOS stops the build", () => {
  assert.throws(() => build(apple(), readMapping(MAPPING.replace("Services.PostEvent", "Services.Gone")), SHA), /has no key Services.Gone/);
  assert.throws(() => build(apple(), readMapping(MAPPING.replace("Services.PostEvent", "Services.iOSOnly").replace("values: [Allow, Deny]", "values: [Allow]")), SHA), /does not exist on macOS/);
  assert.throws(() => build(apple(), readMapping(MAPPING), "main"), /full commit sha/);
});

test("the mapping is checked", () => {
  assert.throws(() => readMapping(MAPPING + MAPPING.slice("capabilities:\n".length)), /twice/);
  assert.throws(() => readMapping(MAPPING.replace("fact: detected_privacy:PostEvent", "fact: wishes")), /not null or a field/);
  assert.throws(() => readMapping(MAPPING.replace("fact: detected_privacy:PostEvent", "fact: null")), /needs a gap/);
  assert.throws(() => readMapping(MAPPING.replace("    values: [Deny]\n", "    value: [Deny]\n")), /unknown field value/);
});

test("the mapping in the repository is valid", () => {
  const m = readMapping(readFileSync(resolve(import.meta.dirname, "../mdm-capabilities/mapping.yaml"), "utf8"));
  assert.ok(m.length > 20);
  for (const e of m.filter((x) => x.id.startsWith("pppc."))) assert.ok(e.values, `${e.id}: a PPPC service needs its values (AllowStandardUserToSetSystemService is only for two services)`);
});

test("the file in the repository matches the mapping", () => {
  const m = readMapping(readFileSync(resolve(import.meta.dirname, "../mdm-capabilities/mapping.yaml"), "utf8"));
  const c: Capabilities = JSON.parse(readFileSync(resolve(import.meta.dirname, "../mdm-capabilities/capabilities.json"), "utf8"));
  assert.deepEqual(c.capabilities.map((x) => [x.id, x.key, x.fact, x.gap]), m.map((x) => [x.id, x.key, x.fact, x.gap]));
});

test("macOS versions compare by number, and a capability is available from introduced until removed", () => {
  assert.ok(before("10.15", "10.15.1"));
  assert.ok(before("9.9", "10.0"));
  assert.ok(!before("27.0", "27"));
  const c = { macos: { introduced: "10.14", deprecated: "27.0", removed: "28.0" } };
  assert.deepEqual(availableOn(c, "10.13"), { available: false, deprecated: false });
  assert.deepEqual(availableOn(c, "26.4"), { available: true, deprecated: false });
  assert.deepEqual(availableOn(c, "27.3"), { available: true, deprecated: true });
  assert.deepEqual(availableOn(c, "28"), { available: false, deprecated: false });
});

test("the diff names changed capabilities and keys Apple added or deprecated", () => {
  const old = build(apple(), readMapping(MAPPING), SHA);
  assert.equal(diff(old, old), "");
  const now = build(apple({ cameraDeprecated: true, extraKey: true }), readMapping(MAPPING), SHA);
  const d = diff(old, now);
  assert.match(d, /\*\*pppc\.Camera\*\*: deprecated - → 27\.0/);
  assert.match(d, /`Services\.NewService`: new on macOS/);
  assert.match(d, /`Services\.Camera`: deprecated/);
  assert.match(diff(null, old), /\*\*pppc\.Camera\*\*.*new, macOS 10\.14/);
});
