import assert from "node:assert/strict";
import { test } from "node:test";

import type { BotCard, BotFlow } from "./bot.card";
import { flowIn, snapshotIn, snapshotOf } from "./bot.snapshot";

const card = (patch: Partial<BotCard> = {}): BotCard => ({
  id: "c-menu",
  name: "Menu",
  title: "Menu",
  imageUrls: [],
  files: [],
  info: "Please choose.",
  buttons: [],
  ...patch,
});

const flow = (cards: BotCard[]): BotFlow => ({
  id: "agent-1",
  rootCardId: "c-menu",
  cards,
  rules: [],
});

/** Through JSON, the way the column stores it. */
const stored = (value: unknown): unknown => JSON.parse(JSON.stringify(value));

test("a card keeps its numbered choices through a saved flow", () => {
  const read = flowIn(stored(flow([card({ numberedChoices: true })])));

  assert.equal(read?.cards[0].numberedChoices, true);
});

test("a card without the option reads back without it, so old flows are unchanged", () => {
  const read = flowIn(stored(flow([card()])));

  assert.equal(read?.cards[0].numberedChoices, undefined);
});

test("the option travels with a sent card, not only with a saved one", () => {
  const payload = snapshotOf(flow([card({ numberedChoices: true })]), "c-menu");

  assert.equal(snapshotIn(stored(payload))?.flow.cards[0].numberedChoices, true);
});
