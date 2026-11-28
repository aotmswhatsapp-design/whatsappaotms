/**
 * How long a paused thread stays paused while nobody is holding it.
 *
 * A handoff is the agent admitting it could not answer one message. Left
 * alone, that one miss silences the thread for good — the customer's next
 * question is a new question, and a number that never speaks again is worse
 * than one that says "not this one". Two minutes is short enough that the
 * customer's own follow-up is answered, and long enough that a teammate who
 * has just picked the thread up is not talked over mid-sentence.
 */
export const AUTO_RESUME_MS = 2 * 60_000;

/**
 * The pauses that run out. Every one of these was the agent stepping back on
 * its own, or a person answering a customer — neither is a decision to keep
 * the agent away.
 *
 * `manual` is deliberately absent: that is somebody switching the agent off
 * for this thread on purpose, and it is the one switch that means "do not
 * answer here". It is cleared by the resume control, never by a clock.
 */
export const LIFTABLE_PAUSES = [
  "human",
  "handoff",
  "no-context",
  "unavailable",
] as const;

const LIFTABLE = new Set<string>(LIFTABLE_PAUSES);

/**
 * Whether the agent may clear this pause by itself and answer again.
 *
 * Pure, and told the time rather than reading it, so the boundary is a test
 * rather than a wait. `now` is milliseconds since the epoch, matching
 * `Date.now()` and the value the caller already has.
 */
export function mayLift(
  reason: string | null,
  pausedAt: Date | null,
  now: number = Date.now(),
): boolean {
  if (!pausedAt) return false;
  if (!reason || !LIFTABLE.has(reason)) return false;

  return now - pausedAt.getTime() >= AUTO_RESUME_MS;
}