import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { alertFrame } from "../../.cursor/skills/verify-codex-live/alert-placement.mjs";

const cases = JSON.parse(readFileSync(new URL("./alert-placement.cases.json", import.meta.url)));
for (const sample of cases) {
  test(`alert placement — ${sample.name}`, () => {
    const frame = alertFrame(sample);
    assert.equal(frame.side, sample.expected.side);
    for (const key of ["x", "y"]) {
      assert.ok(Math.abs(frame[key] - sample.expected[key]) < 0.001, key);
    }
  });
}
