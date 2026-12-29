// A download that is a tar archive (install.format: tar): .tar.gz, .tgz, .tar.bz2, .tbz, .tar.xz, .txz.
//
// An archive is unpacked before anything has checked it: the signature can only be checked once the app is out of it. So
// what it lists decides first whether it is unpacked at all, by these rules, the same on every reader:
//   - compressed with gzip, bzip2 or xz, by its first bytes and by what the program says it took off, never by its name;
//   - a tar archive inside: macOS's tar also opens zip, iso, mtree and other formats, and those are refused;
//   - only files, folders and symbolic links: no hard links, devices, pipes or sockets;
//   - nothing with the setuid or setgid bit;
//   - at most MAX_TAR_ENTRIES entries that unpack to at most MAX_TAR_BYTES in all.
// The list and the unpacking come from the same program (bsdtar, /usr/bin/tar on macOS), so both read the archive the
// same way. A reader on a Mac adds that the unpacking can write nowhere but in one new folder.
import { execFileSync } from "node:child_process";
import { closeSync, lstatSync, mkdirSync, openSync, readSync } from "node:fs";
import { join } from "node:path";

export type TarCompression = "gzip" | "bzip2" | "xz";

/** The most entries an archive may list. Sigil, a large one, has 3533. */
export const MAX_TAR_ENTRIES = 200_000;
/** The most an archive may unpack to, by the sizes it lists. */
export const MAX_TAR_BYTES = 8 * 1024 ** 3;
/** The names the program gives the tar formats. Everything else it opens is refused. */
const TAR_FORMATS = new Set(["POSIX pax interchange format", "POSIX ustar format", "GNU tar format", "tar (non-POSIX)"]);
/** The most text of the list that is read. */
const MAX_LIST = 64 * 1024 * 1024;
const TIMEOUT = 15 * 60_000;

/** The names a tar archive's file has, for a link or a file name: the compressions of tarCompression only. */
export const TAR_NAME_RE = /\.(?:tar\.(?:gz|bz2|xz)|tgz|tbz2?|txz)$/i;

/** The compression a file starts with, or null when it is none that format tar takes. */
export function tarCompression(head: Uint8Array): TarCompression | null {
  const b = Buffer.from(head.buffer, head.byteOffset, head.byteLength);
  if (b.length >= 2 && b[0] === 0x1f && b[1] === 0x8b) return "gzip";
  if (b.subarray(0, 3).toString("latin1") === "BZh") return "bzip2";
  if (b.subarray(0, 6).equals(Buffer.from([0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00]))) return "xz";
  return null;
}

function headOf(file: string): Buffer {
  const b = Buffer.alloc(6);
  const fd = openSync(file, "r");
  try {
    return b.subarray(0, readSync(fd, b, 0, b.length, 0));
  } finally {
    closeSync(fd);
  }
}

/** Throws unless `file` starts like a compressed archive that format tar takes. */
export function checkTarCompression(file: string): TarCompression {
  const c = tarCompression(headOf(file));
  if (!c) throw new Error("tar: the download is not a gzip, bzip2 or xz file");
  return c;
}

/**
 * Checks what `tar -tvv --numeric-owner` lists, by the rules at the top of this file, and throws with the first one it
 * breaks. One line per entry (the program writes a line end in a name as `\n`), then a line with the archive's format.
 */
export function checkTarList(list: string, compression: TarCompression): { entries: number; bytes: number } {
  let entries = 0;
  let bytes = 0;
  let format: string | null = null;
  if (!list.endsWith("\n")) throw new Error("tar: its list stops halfway");
  for (const line of list.slice(0, -1).split("\n")) {
    if (format !== null) throw new Error("tar: its list goes on after the archive's format");
    const f = /^Archive Format: ([^,]*), +Compression: (.*)$/.exec(line);
    if (f) {
      format = f[1]!;
      // The program must have taken off the very compression the file starts with: an uncompressed archive whose first
      // file is called "BZh..." starts with those bytes too.
      if (f[2] !== compression) throw new Error(`tar: the file starts like ${compression}, but its compression is ${f[2]!.slice(0, 60)}`);
      continue;
    }
    const m = /^(\S)(\S{9})\S* +\d+ +\d+ +\d+ +(\d+(?:, *\d+)?) +(.*)$/s.exec(line);
    if (!m) throw new Error(`tar: a line of its list cannot be read: ${line.slice(0, 120)}`);
    const [, kind, mode, size, rest] = m as unknown as [string, string, string, string, string];
    // By the first letter, not by "link to" behind the name: a file may be called that.
    if (kind === "h") throw new Error(`tar: it holds a hard link (${rest.slice(0, 120)})`);
    if (kind !== "-" && kind !== "d" && kind !== "l") throw new Error(`tar: it holds something that is not a file, folder or symbolic link (${rest.slice(0, 120)})`);
    if (kind !== "l" && (/[sS]/.test(mode[2]!) || /[sS]/.test(mode[5]!))) throw new Error(`tar: it holds an entry with the setuid or setgid bit (${rest.slice(0, 120)})`);
    if (++entries > MAX_TAR_ENTRIES) throw new Error(`tar: it holds more than ${MAX_TAR_ENTRIES} entries`);
    if ((bytes += Number(size)) > MAX_TAR_BYTES) throw new Error(`tar: it unpacks to more than ${MAX_TAR_BYTES / 1024 ** 3} GB`);
  }
  if (format === null) throw new Error("tar: its list does not end with the archive's format");
  if (!TAR_FORMATS.has(format)) throw new Error(`tar: it is no tar archive but ${format.slice(0, 60)}`);
  if (!entries) throw new Error("tar: it is empty");
  return { entries, bytes };
}

/**
 * Unpacks a download of format tar into the new folder `to`, after its list passed. Owners, access lists and file flags
 * of the archive are not taken over. Extended attributes are: some vendors keep code signatures in them (Sigil).
 * `--xattrs` has to come after `--no-same-permissions`, which leaves them out (measured on macOS 27.3.1).
 * `program` is a bsdtar: macOS's own by default.
 */
export function unpackTar(file: string, to: string, program = "/usr/bin/tar"): void {
  const compression = checkTarCompression(file);
  // UTF-8: with the C locale the program fails on a pax archive that names a file with a letter outside ASCII.
  const env = { PATH: "/usr/bin:/bin", LC_ALL: process.platform === "darwin" ? "en_US.UTF-8" : "C.UTF-8" };
  const run = (args: string[]): string => {
    try {
      return execFileSync(program, args, { encoding: "utf8", env, maxBuffer: MAX_LIST, timeout: TIMEOUT, stdio: ["ignore", "pipe", "pipe"] });
    } catch (e) {
      const err = e as { code?: string; stderr?: string; message: string };
      if (err.code === "ENOBUFS") throw new Error("tar: its list is larger than 64 MB");
      throw new Error(`tar: it could not be read: ${(err.stderr || err.message).replace(/\s+/g, " ").trim().slice(0, 200)}`);
    }
  };
  checkTarList(run(["-tvv", "--numeric-owner", "-f", file]), compression);
  mkdirSync(to, { mode: 0o700 });
  run(["-x", "--no-same-owner", "--no-same-permissions", "--no-acls", "--no-fflags", "--xattrs", "-f", file, "-C", to]);
}

/** Whether `relative` below `root` is a folder, reached only through real folders and never through a symbolic link. */
export function realFolder(root: string, relative: string): boolean {
  let at = root;
  for (const part of relative.split("/")) {
    at = join(at, part);
    if (!lstatSync(at, { throwIfNoEntry: false })?.isDirectory()) return false;
  }
  return true;
}

/**
 * One file of the archive, read on Linux without unpacking the rest: `path` below its root, which some archives write
 * with "./" in front. Only when exactly one entry has that name. The tar of Linux (GNU) finds the compression itself.
 */
export function readTarFile(file: string, path: string, max: number, program = "tar"): Buffer {
  checkTarCompression(file);
  const run = (args: string[], maxBuffer: number) => {
    try {
      return execFileSync(program, args, { env: { PATH: process.env.PATH ?? "/usr/bin:/bin", LC_ALL: "C.UTF-8" }, maxBuffer, timeout: TIMEOUT, stdio: ["ignore", "pipe", "pipe"] });
    } catch (e) {
      const err = e as { code?: string; stderr?: Buffer; message: string };
      if (err.code === "ENOBUFS") throw new Error(`tar: ${args[0] === "-tf" ? "its list" : path} is larger than ${maxBuffer / 1024 ** 2} MB`);
      throw new Error(`tar: it could not be read: ${(err.stderr?.toString("utf8") || err.message).replace(/\s+/g, " ").trim().slice(0, 200)}`);
    }
  };
  const names = run(["-tf", file], MAX_LIST).toString("utf8").split("\n").filter((n) => n === path || n === `./${path}`);
  if (names.length !== 1) throw new Error(`tar: ${names.length ? `${names.length} entries named ${path}` : `${path} not found`}`);
  return run(["-xOf", file, "--", names[0]!], max);
}
