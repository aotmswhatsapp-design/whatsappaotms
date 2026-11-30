import assert from "node:assert/strict";
import { test } from "node:test";

import {
  MAX_HISTORY,
  MAX_TURN_CHARS,
  historyOf,
  type HistoryRow,
} from "./history";

const inbound = (body: string | null): HistoryRow => ({
  direction: "INBOUND",
  body,
});

const outbound = (body: string | null): HistoryRow => ({
  direction: "OUTBOUND",
  body,
});

test("nothing to remember is no turns, not a broken array", () => {
  assert.deepEqual(historyOf([]), []);
});

test("rows are read newest-first and sent oldest-first", () => {
  // Three messages, as `prisma` would hand them over with `orderBy desc`.
  const turns = historyOf([
    inbound("and the price?"),
    outbound("The Evolv+ brochure is attached."),
    inbound("send me the Evolv+ brochure"),
  ]);

  assert.deepEqual(turns, [
    { role: "user", content: "send me the Evolv+ brochure" },
    { role: "assistant", content: "The Evolv+ brochure is attached." },
    { role: "user", content: "and the price?" },
  ]);
});

test("inbound is the customer and outbound is the business", () => {
  const turns = historyOf([outbound("hello"), inbound("hi")]);

  assert.deepEqual(
    turns.map((turn) => turn.role),
    ["user", "assistant"],
  );
});

test("a message with no body is not a turn", () => {
  // What a card menu and a sent brochure look like: the row exists, the words
  // are in the payload.
  const turns = historyOf([
    inbound("yes"),
    inbound(null),
    outbound(null),
    inbound("Wall panels"),
  ]);

  assert.deepEqual(
    turns.map((turn) => turn.content),
    ["Wall panels", "yes"],
  );
});

test("whitespace is not a turn either", () => {
  assert.deepEqual(historyOf([inbound("   \n\t ")]), []);
});

test("only the newest eight are remembered", () => {
  // Newest first, so "m12" is the latest thing said.
  const rows = Array.from({ length: 12 }, (_, i) =>
    inbound(`m${12 - i}`),
  );

  const turns = historyOf(rows);

  assert.equal(turns.length, MAX_HISTORY);
  assert.equal(turns[0]?.content, "m5");
  assert.equal(turns.at(-1)?.content, "m12");
});

test("a wall of text is cut to its opening", () => {
  const wall = "a".repeat(MAX_TURN_CHARS + 250);

  const [turn] = historyOf([inbound(wall)]);

  assert.ok(turn);
  assert.equal(turn.content.length, MAX_TURN_CHARS + 1);
  assert.ok(turn.content.endsWith("…"));
});

test("a message that fits is sent whole, newlines flattened", () => {
  const [turn] = historyOf([inbound("Line one\n\nLine two\t\tLine three")]);

  assert.equal(turn?.content, "Line one Line two Line three");
});
