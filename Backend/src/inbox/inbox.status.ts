import type { ParsedDeliveryStatus } from "./inbox.payload";

/**
 * How far along the delivery chain a status is.
 *
 * `QUEUED` (a message) and `PENDING` (an alert) share a rank because they say
 * the same thing: our row exists and Meta has not spoken yet. The two tables
 * spell that state differently, and one ordering has to answer for both — a
 * repeated `sent` that could undo a `delivered` is the same bug wherever it is.
 */
const RANK: Record<string, number> = {
  QUEUED: 0,
  PENDING: 0,
  SENT: 1,
  DELIVERED: 2,
  READ: 3,
  FAILED: 4,
};

/**
 * Whether a webhook status may overwrite the one already stored.
 *
 * Meta delivers statuses at least once and promises no order, so the rule is
 * monotonic rather than last-write-wins:
 *
 * - a `read` is final; nothing follows it;
 * - a late `sent` must not undo a `delivered` or a `read`;
 * - `failed` is credible only while nothing confirmed a delivery, which is
 *   exactly the case this was written for — Meta accepted a template, returned
 *   a wamid, and refused it seconds later with a payment error.
 */
export function statusAdvances(
  current: string,
  next: ParsedDeliveryStatus,
): boolean {
  if (current === "READ") return false;
  if (next === "failed") {
    return current === "QUEUED" || current === "PENDING" || current === "SENT";
  }

  return RANK[statusFor(next)] > (RANK[current] ?? -1);
}

/** The stored state a confirmed status means. `failed` is handled apart. */
export function statusFor(
  next: Exclude<ParsedDeliveryStatus, "failed">,
): "SENT" | "DELIVERED" | "READ" {
  if (next === "sent") return "SENT";
  if (next === "delivered") return "DELIVERED";
  return "READ";
}