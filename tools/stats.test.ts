import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { checkLine, countBytes, merge, parseLines, startApp, week, type StatLine } from "./stats.ts";

const line = (o: Partial<StatLine> = {}): StatLine => ({ at: "2026-12-15T06:00:00Z", run: "1", stream: "extract", app: "a-drive", outcome: "read", bytes: 10, ms: 5, ...o });

test("a step writes one line per app, with the bytes counted while it worked on it, only when OAR_STATS is set", () => {
  const file = join(mkdtempSync(join(tmpdir(), "stats-")), "s.jsonl");
  let t = 1_796_000_000_000;
  const clock = () => (t += 250);
  delete process.env.OAR_STATS;
  startApp("plan", "x")("kept");
  process.env.OAR_STATS = file;
  const done = startApp("extract", "a-drive", clock);
  countBytes(100);
  countBytes(23);
  done("read");
  startApp("plan", "b-viewer", clock)("kept");
  delete process.env.OAR_STATS;
  const lines = parseLines(readFileSync(file, "utf8"));
  assert.deepEqual(lines.map((l) => [l.stream, l.app, l.outcome, l.bytes, l.ms]), [["extract", "a-drive", "read", 123, 250], ["plan", "b-viewer", "kept", 0, 250]]);
});

test("a line that does not fit is left out", () => {
  assert.deepEqual(checkLine(line()), line());
  for (const bad of [{ app: "../x" }, { outcome: "Read now" }, { bytes: -1 }, { ms: 1.5 }, { stream: "other" }, { at: "yesterday" }, { run: "x" }]) assert.equal(checkLine(line(bad as Partial<StatLine>)), null, JSON.stringify(bad));
  assert.deepEqual(parseLines(`${JSON.stringify(line())}\nnot json\n{}\n`), [line()]);
});

test("merging keeps 8 weeks, oldest first, and the week sums it up", () => {
  const now = Date.parse("2026-12-15T07:00:00Z");
  const old = line({ at: "2026-10-01T00:00:00Z" });
  const merged = merge([line({ at: "2026-12-15T05:00:00Z" }), old], [line({ app: "b-viewer", bytes: 2 * 1024 ** 3 })], now);
  assert.deepEqual(merged.map((l) => l.at), ["2026-12-15T05:00:00Z", "2026-12-15T06:00:00Z"]);
  const md = week([...merged, line({ stream: "plan", outcome: "kept", bytes: 0 })], now);
  assert.match(md, /\| extract \| 2 \| 2 \| read 2 \| 2\.00 GB \|/);
  assert.match(md, /\| plan \| 1 \| 1 \| kept 1 \|/);
  assert.match(md, /Most read: `b-viewer` 2\.00 GB/);
});
