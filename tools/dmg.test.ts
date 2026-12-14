import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { attachDmg, diskutilAttachWorks, hasLicence, wholeDisk } from "./dmg.ts";

test("diskutil attaches from macOS 27.2 on, hdiutil before", () => {
  for (const v of ["27.2", "27.2.1", "27.3", "28.0", "28"]) assert.equal(diskutilAttachWorks(v), true, v);
  for (const v of ["26.4", "27.0", "27.1.3", "15.7"]) assert.equal(diskutilAttachWorks(v), false, v);
});

test("the whole disk comes from the attach plist, with or without /dev/", () => {
  const plist = (...devs: string[]) =>
    `<?xml version="1.0"?><plist><dict><key>system-entities</key><array>${devs
      .map((d) => `<dict><key>dev-entry</key><string>${d}</string></dict>`)
      .join("")}</array></dict></plist>`;
  assert.equal(wholeDisk(plist("disk48s1", "disk48", "disk49s1")), "disk48");
  assert.equal(wholeDisk(plist("/dev/disk7s1", "/dev/disk7")), "disk7");
  assert.equal(wholeDisk(plist("disk5s1")), null);
  assert.equal(wholeDisk("not a plist"), null);
});

/** A file with a UDIF trailer whose XML resource list holds `xml`. */
function udif(dir: string, xml: string): string {
  const body = Buffer.from("x".repeat(1000));
  const list = Buffer.from(xml, "latin1");
  const koly = Buffer.alloc(512);
  koly.write("koly", 0, "latin1");
  koly.writeBigUInt64BE(BigInt(body.length), 216);
  koly.writeBigUInt64BE(BigInt(list.length), 224);
  const file = join(dir, `${Math.random().toString(36).slice(2)}.dmg`);
  writeFileSync(file, Buffer.concat([body, list, koly]));
  return file;
}

test("a licence is the LPic resource in the UDIF resource list", () => {
  const dir = mkdtempSync(join(tmpdir(), "dmg-test-"));
  try {
    assert.equal(hasLicence(udif(dir, "<plist><dict><key>resource-fork</key><dict><key>LPic</key><array/></dict></dict></plist>")), true);
    assert.equal(hasLicence(udif(dir, "<plist><dict><key>resource-fork</key><dict><key>blkx</key><array/></dict></dict></plist>")), false);
    const plain = join(dir, "plain.dmg");
    writeFileSync(plain, Buffer.alloc(2048));
    assert.equal(hasLicence(plain), false);
    const tiny = join(dir, "tiny.dmg");
    writeFileSync(tiny, "koly");
    assert.equal(hasLicence(tiny), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a real disk image mounts, is read, and is ejected again", { skip: process.platform !== "darwin" }, () => {
  const dir = mkdtempSync(join(tmpdir(), "dmg-test-"));
  try {
    mkdirSync(join(dir, "src"));
    writeFileSync(join(dir, "src", "hello.txt"), "hello");
    const image = join(dir, "test.dmg");
    execFileSync("/usr/sbin/diskutil", ["image", "create", "from", "--format", "UDZO", "--volumeName", "OARTest", join(dir, "src"), image], { stdio: "ignore" });
    assert.equal(hasLicence(image), false);
    const mnt = join(dir, "mnt");
    const disk = attachDmg(image, mnt, dir);
    try {
      assert.equal(readFileSync(join(mnt, "hello.txt"), "utf8"), "hello");
    } finally {
      disk.detach();
    }
    assert.equal(existsSync(join(mnt, "hello.txt")), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
