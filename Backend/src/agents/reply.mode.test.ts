import assert from "node:assert/strict";
import { test } from "node:test";

import {
  MIN_DIGITS,
  answers,
  normalizeNumber,
  normalizeNumbers,
  tooShort,
} from "./reply.mode";

const OWNER = "919876543210";

test("live answers everyone, listed or not", () => {
  assert.equal(answers("LIVE", [], OWNER), true);
  assert.equal(answers("LIVE", ["15550001111"], OWNER), true);
});

test("live ignores the list entirely, even with no contact id", () => {
  // A stale list from a finished test run must not silence a live number.
  assert.equal(answers("LIVE", [OWNER], null), true);
  assert.equal(answers("LIVE", [], undefined), true);
});

test("test answers a listed number", () => {
  assert.equal(answers("TEST", [OWNER], OWNER), true);
});

test("test stays silent for everyone else", () => {
  assert.equal(answers("TEST", [OWNER], "15550001111"), false);
});

test("test with nobody listed is silence, not everyone", () => {
  assert.equal(answers("TEST", [], OWNER), false);
});

test("test with no contact id is silence", () => {
  assert.equal(answers("TEST", [OWNER], null), false);
});

test("a number typed with punctuation still matches Meta's digits", () => {
  // What an operator types, against what a webhook delivers.
  assert.equal(answers("TEST", ["+91 98765-43210"], OWNER), true);
  assert.equal(answers("TEST", [OWNER], "+91 98765 43210"), true);
});

test("a hand-edited row compares digits-only too", () => {
  assert.equal(answers("TEST", ["+91 98765 43210"], OWNER), true);
});

test("matching is equality, never a prefix", () => {
  // A seven-digit entry must not vouch for a twelve-digit stranger.
  assert.equal(answers("TEST", ["9876543"], OWNER), false);
  assert.equal(answers("TEST", [OWNER], "919876543210999"), false);
});

test("an instagram id simply never matches a phone list", () => {
  const igsid = "17841400000000000";

  assert.equal(answers("TEST", [OWNER], igsid), false);
  assert.equal(answers("TEST", [igsid], igsid), true);
});

test("normalizeNumber strips everything but digits", () => {
  assert.equal(normalizeNumber("+91 98765 43210"), OWNER);
  assert.equal(normalizeNumber("(91) 98765-43210"), OWNER);
  assert.equal(normalizeNumber("   "), "");
});

test("normalizeNumbers keeps order and drops repeats", () => {
  assert.deepEqual(normalizeNumbers(["+91 98765 43210", "919876543210", "1555 000 1111"]), [
    OWNER,
    "15550001111",
  ]);
});

test("normalizeNumbers drops entries that are not numbers at all", () => {
  assert.deepEqual(normalizeNumbers(["", "n/a", "( )"]), []);
});

test("tooShort names the entries that could never match", () => {
  assert.deepEqual(tooShort(["12345", OWNER, "91-98765"]), ["12345"]);
});

test("the digit floor is inclusive", () => {
  assert.deepEqual(tooShort(["1".repeat(MIN_DIGITS)]), []);
  assert.deepEqual(tooShort(["1".repeat(MIN_DIGITS - 1)]), [
    "1".repeat(MIN_DIGITS - 1),
  ]);
});
