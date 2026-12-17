// Every macOS job runs on the same, newest hosted image, so apps are checked on the macOS a Mac gets now.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { parse } from "yaml";

const DIR = resolve(import.meta.dirname, "../.github/workflows");
/** GitHub's hosted macOS 27 image (arm64). Change it here and in the README when a newer macOS image is generally available. */
export const MACOS_RUNNER = "xcode-27";

test("every job runs on Linux or on the one macOS image", () => {
  const seen: string[] = [];
  for (const f of readdirSync(DIR).filter((n) => n.endsWith(".yml"))) {
    const wf = parse(readFileSync(join(DIR, f), "utf8")) as { jobs: Record<string, { "runs-on": unknown }> };
    for (const [name, job] of Object.entries(wf.jobs)) {
      const on = job["runs-on"];
      assert.ok(on === "ubuntu-latest" || on === MACOS_RUNNER, `${f}, job ${name}: runs-on ${JSON.stringify(on)}`);
      if (on === MACOS_RUNNER) seen.push(`${f}:${name}`);
    }
  }
  assert.ok(seen.length >= 4, `macOS jobs found: ${seen.join(", ")}`);
});
