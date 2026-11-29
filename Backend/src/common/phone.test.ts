import assert from "node:assert/strict";
import { test } from "node:test";

import { isDialable } from "./phone";

test("a number with its country code is dialable", () => {
  assert.equal(isDialable("917995232673"), true);
});

test("a bare local number is not, whatever its length looks like", () => {
  // The live failure: Meta answers 200 for this and delivers nothing.
  assert.equal(isDialable("7995232673"), false);
  assert.equal(isDialable("9876543210"), false);
});

test("stored shape is digits only — the decorated DTO strips the rest", () => {
  assert.equal(isDialable("+91 79952 32673"), false);
  assert.equal(isDialable("  "), false);
  assert.equal(isDialable(null), false);
  assert.equal(isDialable(undefined), false);
});