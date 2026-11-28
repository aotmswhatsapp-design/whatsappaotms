import assert from "node:assert/strict";
import { test } from "node:test";

import { AUTO_RESUME_MS, LIFTABLE_PAUSES, mayLift } from "./pause.lifecycle";

/** The stamp the pause was written with, so the boundary can be aimed at. */
const PAUSED_AT = new Date("2026-11-28T10:00:00.000Z");

test("a handoff pause is still a pause one millisecond early", () => {
  const now = PAUSED_AT.getTime() + AUTO_RESUME_MS - 1;

  assert.equal(mayLift("no-context", PAUSED_AT, now), false);
});

test("a handoff pause may be lifted on the two-minute mark", () => {
  const now = PAUSED_AT.getTime() + AUTO_RESUME_MS;

  assert.equal(mayLift("no-context", PAUSED_AT, now), true);
});

test("every reason but `manual` runs out", () => {
  const now = PAUSED_AT.getTime() + AUTO_RESUME_MS * 10;

  for (const reason of LIFTABLE_PAUSES) {
    assert.equal(mayLift(reason, PAUSED_AT, now), true, `${reason} should run out`);
  }

  assert.deepEqual(LIFTABLE_PAUSES.includes("manual" as never), false);
});

test("`manual` never runs out — a person switched the agent off", () => {
  const aYearLater = PAUSED_AT.getTime() + 365 * 24 * 60 * 60 * 1_000;

  assert.equal(mayLift("manual", PAUSED_AT, aYearLater), false);
});

test("no stamp and no reason are both a refusal", () => {
  const now = PAUSED_AT.getTime() + AUTO_RESUME_MS * 10;

  assert.equal(mayLift("no-context", null, now), false);
  assert.equal(mayLift(null, PAUSED_AT, now), false);
});

test("the elapsed time is read from the stamp, never from the reason", () => {
  // The same reason, two stamps: only the one that is old enough lifts.
  const young = new Date(PAUSED_AT.getTime() + AUTO_RESUME_MS / 2);

  assert.equal(mayLift("handoff", young, PAUSED_AT.getTime() + AUTO_RESUME_MS), false);
});