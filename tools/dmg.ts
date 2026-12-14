// Opens a disk image read-only at a folder of the caller's own, and closes it again, on the macOS runners.
//
// `hdiutil` is deprecated since macOS 27. Before macOS 27.2, `diskutil image attach` ignores standard input and waits on a
// licence window nobody sees, so below 27.2 this keeps `hdiutil attach` (which takes the licence from standard input).
// From 27.2 on it uses `diskutil image attach`, the way Homebrew does (Homebrew/brew#24632): `PAGER=true`, empty
// standard input, and a disk image with a licence is first copied to a RAW image without one, so no licence is ever
// accepted. Every attach and conversion has a timeout: a disk image that hangs (a licence window after all, a broken
// image) is stopped and reported, it never blocks the runner. HFS+ and APFS images both mount; ejecting the image's
// whole disk also removes an APFS container on it.
import { execFileSync } from "node:child_process";
import { closeSync, fstatSync, mkdirSync, openSync, readSync } from "node:fs";
import { join } from "node:path";

/** An attach that takes longer than this hangs: it is stopped and reported. */
export const ATTACH_TIMEOUT_MS = 5 * 60_000;
/** Copying a disk image with a licence to a RAW image without one. */
export const CONVERT_TIMEOUT_MS = 10 * 60_000;

const DISKUTIL = "/usr/sbin/diskutil";
const HDIUTIL = "/usr/bin/hdiutil";

/** Whether macOS `version` (as sw_vers prints it) is 27.2 or later, where `diskutil image attach` cancels a licence by itself. */
export function diskutilAttachWorks(version: string): boolean {
  const [major = 0, minor = 0] = version.split(".").map((n) => Number.parseInt(n, 10) || 0);
  return major > 27 || (major === 27 && minor >= 2);
}

function macosVersion(): string {
  return execFileSync("/usr/bin/sw_vers", ["-productVersion"], { encoding: "utf8" }).trim();
}

function readAt(fd: number, offset: number, length: number): Buffer {
  const buf = Buffer.alloc(length);
  const n = readSync(fd, buf, 0, length, offset);
  return buf.subarray(0, n);
}

/**
 * Whether a UDIF disk image carries a software licence agreement: its 512-byte `koly` trailer points at the XML resource
 * list (and an old image at a resource fork), and a licence is the resource type `LPic` in it. No trailer: no licence.
 */
export function hasLicence(file: string): boolean {
  const fd = openSync(file, "r");
  try {
    const size = fstatSync(fd).size;
    if (size < 512) return false;
    const koly = readAt(fd, size - 512, 512);
    if (koly.subarray(0, 4).toString("latin1") !== "koly") return false;
    const parts: [bigint, bigint][] = [
      [koly.readBigUInt64BE(216), koly.readBigUInt64BE(224)], // XML resource list
      [koly.readBigUInt64BE(36), koly.readBigUInt64BE(44)], // resource fork
    ];
    for (const [offset, length] of parts) {
      if (length === 0n || offset + length > BigInt(size) || length > 64n * 1024n * 1024n) continue;
      if (readAt(fd, Number(offset), Number(length)).includes("LPic", 0, "latin1")) return true;
    }
    return false;
  } finally {
    closeSync(fd);
  }
}

/** The image's own whole disk (`diskN`, no slice) from `diskutil image attach --plist`; null when it named none. */
export function wholeDisk(plist: string): string | null {
  for (const m of plist.matchAll(/<key>dev-entry<\/key>\s*<string>([^<]+)<\/string>/g)) {
    const dev = m[1].trim().replace(/^\/dev\//, "");
    if (/^disk[0-9]+$/.test(dev)) return dev;
  }
  return null;
}

function timedOut(e: unknown): boolean {
  const err = e as { code?: string; signal?: string };
  return err.code === "ETIMEDOUT" || err.signal === "SIGKILL";
}

function quiet(cmd: string, args: string[]): boolean {
  try {
    execFileSync(cmd, args, { stdio: "ignore", timeout: 120_000, killSignal: "SIGKILL" });
    return true;
  } catch {
    return false;
  }
}

export interface Attached {
  /** Unmounts and ejects the image. Never throws: it runs on every way out. */
  detach: () => void;
}

/**
 * Mounts `file` read-only and hidden from Finder at `mnt`. `work` is a folder of the caller's own for a RAW copy of an
 * image with a licence. Throws with a clear message when the attach or the conversion hangs.
 */
export function attachDmg(file: string, mnt: string, work: string, os: string = macosVersion()): Attached {
  if (!diskutilAttachWorks(os)) {
    try {
      execFileSync(HDIUTIL, ["attach", "-nobrowse", "-readonly", "-noautoopen", "-mountpoint", mnt, file], {
        encoding: "utf8",
        stdio: ["pipe", "pipe", "pipe"],
        input: "Y\n",
        timeout: ATTACH_TIMEOUT_MS,
        killSignal: "SIGKILL",
      });
    } catch (e) {
      quiet(HDIUTIL, ["detach", "-force", mnt]);
      if (timedOut(e)) throw new Error(`the disk image hung while opening (stopped after ${ATTACH_TIMEOUT_MS / 60_000} minutes; possibly a licence window)`);
      throw e;
    }
    return { detach: () => void quiet(HDIUTIL, ["detach", "-force", mnt]) };
  }

  mkdirSync(mnt, { recursive: true, mode: 0o700 });
  const env = { ...process.env, PAGER: "true" };
  let image = file;
  if (hasLicence(file)) {
    // Never accept a licence: a RAW copy has none.
    image = join(work, "unlicensed.img");
    try {
      execFileSync(DISKUTIL, ["image", "create", "from", "--format", "RAW", file, image], {
        env,
        stdio: ["ignore", "pipe", "pipe"],
        timeout: CONVERT_TIMEOUT_MS,
        killSignal: "SIGKILL",
      });
    } catch (e) {
      if (timedOut(e)) throw new Error(`the disk image hung while removing its licence (stopped after ${CONVERT_TIMEOUT_MS / 60_000} minutes)`);
      throw e;
    }
  }
  let out: string;
  try {
    out = execFileSync(DISKUTIL, ["image", "attach", "--plist", "--readOnly", "--nobrowse", "--mountPoint", mnt, image], {
      encoding: "utf8",
      env,
      stdio: ["ignore", "pipe", "pipe"],
      timeout: ATTACH_TIMEOUT_MS,
      killSignal: "SIGKILL",
    });
  } catch (e) {
    // It may have mounted just as it was stopped.
    quiet(DISKUTIL, ["unmount", "force", mnt]);
    if (timedOut(e)) throw new Error(`the disk image hung while opening (stopped after ${ATTACH_TIMEOUT_MS / 60_000} minutes; possibly a licence window)`);
    throw e;
  }
  const disk = wholeDisk(out);
  return {
    detach: () => {
      if (disk && quiet(DISKUTIL, ["eject", disk])) return;
      quiet(DISKUTIL, ["unmount", "force", mnt]);
      if (disk) quiet(DISKUTIL, ["eject", disk]);
    },
  };
}
