import assert from "node:assert/strict";
import test from "node:test";
import { formatCount } from "./count.mjs";

test("token counts stay compact and this-run sized", () => {
  assert.equal(formatCount(0), "0");
  assert.equal(formatCount(999), "999");
  assert.equal(formatCount(9999), "9999");
  assert.equal(formatCount(10000), "10k");
  assert.equal(formatCount(242910), "243k");
  assert.equal(formatCount(128290), "128k");
  assert.equal(formatCount(999999), "1000k");
  assert.equal(formatCount(1_000_000), "1M");
  assert.equal(formatCount(2_105_900), "2.1M");
  assert.equal(formatCount(1_284_300), "1.3M");
  const uncached = 188700;
  const output = 54210;
  const cached = 2105900;
  const fresh = uncached + output;
  assert.equal(formatCount(fresh), "243k");
  assert.notEqual(formatCount(fresh), formatCount(fresh + cached));
  assert.equal(formatCount(cached), "2.1M");
  assert.notEqual(formatCount(cached), formatCount(fresh));
});
