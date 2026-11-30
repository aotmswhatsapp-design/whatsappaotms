/**
 * The earlier messages a reply is allowed to remember.
 *
 * A follow-up is the commonest thing a customer sends — "and the price?",
 * "which one is cheaper?", "ok send it" — and a prompt carrying only the newest
 * line answers every one of them blind. So a handful of preceding turns ride
 * with the question, and the model reads them as conversation.
 *
 * Kept as a pure function over rows the caller already fetched: the picking
 * rule (which rows count, how many, how long) is the interesting part and it
 * is testable without a database.
 */

/** The one shape a chat endpoint needs. Declared here to keep this layer
 * vendor-free, exactly as `answer.ts` does. */
export interface HistoryTurn {
  role: "user" | "assistant";
  content: string;
}

/**
 * How many earlier messages a reply may see.
 *
 * Enough for a product question and its answer, an objection and its answer,
 * and one tangent. Every turn is prompt text the model pays for and reads
 * before the MATERIAL, so this stays small on purpose: a long memory is also a
 * long bill and a slower reply, and the retrieval is what carries the facts.
 */
export const MAX_HISTORY = 8;

/**
 * How many rows to read to find those turns.
 *
 * Not every message is a turn: a card menu and a sent brochure carry no body at
 * all, and a customer browsing a catalogue produces several of them in a row.
 * Reading twice as many rows as we need means a conversation of mostly cards
 * still remembers its last few sentences.
 */
export const HISTORY_ROWS = MAX_HISTORY * 2;

/**
 * One remembered message's ceiling, in characters.
 *
 * A customer can paste a page of text or forward a long chain, and that whole
 * wall would ride along in every reply for eight turns. The opening of it is
 * what a later question refers back to; the rest is dropped.
 */
export const MAX_TURN_CHARS = 400;

/** The columns this needs from a `messages` row. */
export interface HistoryRow {
  direction: "INBOUND" | "OUTBOUND";
  body: string | null;
}

/**
 * The turns to send, in the order they happened.
 *
 * `rows` arrive newest-first, which is how they are read — the newest eight,
 * not the oldest — so they are walked forward into a list and reversed at the
 * end. Inbound becomes `user` and outbound becomes `assistant`; the roles are
 * what lets the model tell its own words from the customer's, and both are
 * conversation rather than instruction, which is the same reason the current
 * question is a `user` turn and never part of the system prompt.
 */
export function historyOf(rows: HistoryRow[]): HistoryTurn[] {
  const turns: HistoryTurn[] = [];

  for (const row of rows) {
    const body = (row.body ?? "").replace(/\s+/gu, " ").trim();

    if (body.length === 0) continue;

    turns.push({
      role: row.direction === "INBOUND" ? "user" : "assistant",
      content:
        body.length > MAX_TURN_CHARS
          ? `${body.slice(0, MAX_TURN_CHARS).trimEnd()}…`
          : body,
    });

    if (turns.length === MAX_HISTORY) break;
  }

  return turns.reverse();
}
