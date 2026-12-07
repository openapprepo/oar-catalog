// The description check refuses descriptions copied from Homebrew and lets our own words through.
import assert from "node:assert/strict";
import { test } from "node:test";
import { copiedDescriptions, normalise } from "./descriptions.ts";

const casks = [
  { token: "x-app", desc: "Tool to keep track of the whole team's tasks" },
  { token: "browser", desc: "Web browser" },
  { token: "no-desc", desc: null },
];

test("case, punctuation and spacing do not hide a copy", () => {
  assert.equal(normalise("Tool to keep  track of the whole team's tasks."), normalise("tool to keep track of the whole team s tasks"));
});

test("a copy of any cask's description is refused, also with a full stop added", () => {
  const out = copiedDescriptions([{ id: "y-app", description: "Tool to keep track of the whole team's tasks." }], casks);
  assert.deepEqual(out.map((c) => [c.recipe, c.cask]), [["y-app", "x-app"]]);
});

test("the own cask's description with words added around it is refused", () => {
  const out = copiedDescriptions([{ id: "x-app", description: "X: tool to keep track of the whole team's tasks, for Mac.", homebrew: "x-app" }], casks);
  assert.deepEqual(out.map((c) => [c.cask, c.how]), [["x-app", "contains"]]);
});

test("a short generic cask description inside a longer text of our own is fine", () => {
  const short = [...casks, { token: "transcoder", desc: "Open-source video transcoder" }];
  const out = copiedDescriptions(
    [
      { id: "b", description: "Web browser built on Chromium that blocks ads and trackers.", homebrew: "browser" },
      { id: "t", description: "Open-source video transcoder that converts video files and discs to common formats.", homebrew: "transcoder" },
    ],
    short,
  );
  assert.deepEqual(out, []);
});

test("descriptions in our own words pass, also when the cask has none", () => {
  const out = copiedDescriptions(
    [
      { id: "x-app", description: "Shared task lists for teams, with due dates and reminders.", homebrew: "x-app" },
      { id: "no-desc", description: "An app that does something useful for its users.", homebrew: "no-desc" },
    ],
    casks,
  );
  assert.deepEqual(out, []);
});
