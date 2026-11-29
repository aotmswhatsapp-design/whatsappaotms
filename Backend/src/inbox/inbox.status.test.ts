import assert from "node:assert/strict";
import { test } from "node:test";

import { statusAdvances, statusFor } from "./inbox.status";

/**
 * Meta delivers statuses at least once and in no promised order, so this one
 * function decides what a late or repeated receipt may do to a row. Both the
 * `messages` table and `lead_alerts` depend on it agreeing with itself.
 */

test("each confirmed status advances one step", () => {
  assert.equal(statusAdvances("QUEUED", "sent"), true);
  assert.equal(statusAdvances("PENDING", "sent"), true);
  assert.equal(statusAdvances("SENT", "delivered"), true);
  assert.equal(statusAdvances("DELIVERED", "read"), true);
  // A skipped middle event is normal: `read` may be the first thing we hear.
  assert.equal(statusAdvances("PENDING", "read"), true);
});

test("a repeated receipt changes nothing", () => {
  assert.equal(statusAdvances("SENT", "sent"), false);
  assert.equal(statusAdvances("DELIVERED", "delivered"), false);
  assert.equal(statusAdvances("READ", "read"), false);
});

test("a late lower status cannot undo a higher one", () => {
  assert.equal(statusAdvances("DELIVERED", "sent"), false);
  assert.equal(statusAdvances("READ", "sent"), false);
  assert.equal(statusAdvances("READ", "delivered"), false);
});

test("`read` is final", () => {
  assert.equal(statusAdvances("READ", "failed"), false);
});

test("`failed` is credible only before anything confirmed a delivery", () => {
  assert.equal(statusAdvances("QUEUED", "failed"), true);
  assert.equal(statusAdvances("PENDING", "failed"), true);
  assert.equal(statusAdvances("SENT", "failed"), true);
  assert.equal(statusAdvances("DELIVERED", "failed"), false);
  // And a failure is not undone by anything that arrives afterwards.
  assert.equal(statusAdvances("FAILED", "sent"), false);
  assert.equal(statusAdvances("FAILED", "delivered"), false);
});

test("an unknown stored value is treated as unconfirmed, not as delivered", () => {
  // Nothing in the schema produces this, but guessing "already delivered" would
  // be the one wrong answer: it hides a failed send.
  assert.equal(statusAdvances("SOMETHING", "sent"), true);
});

test("the stored state of a confirmed status is the obvious one", () => {
  assert.equal(statusFor("sent"), "SENT");
  assert.equal(statusFor("delivered"), "DELIVERED");
  assert.equal(statusFor("read"), "READ");
});