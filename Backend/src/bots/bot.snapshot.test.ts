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

test("a card keeps its bullet choices through a saved flow", () => {
  const read = flowIn(stored(flow([card({ bulletChoices: true })])));

  assert.equal(read?.cards[0].bulletChoices, true);
});

test("a card without the option reads back without it, so old flows are unchanged", () => {
  const read = flowIn(stored(flow([card()])));

  assert.equal(read?.cards[0].bulletChoices, undefined);
});

test("the owner's hand-off line survives a saved flow", () => {
  const line = "My team will connect with you shortly.";

  const read = flowIn(stored({ ...flow([card()]), handoffMessage: line }));

  assert.equal(read?.handoffMessage, line);
});

test("a flow written before the field reads back without a line", () => {
  // Null rather than "": the reply path asks whether anyone wrote one, and an
  // empty string would have to be asked about twice.
  assert.equal(flowIn(stored(flow([card()])))?.handoffMessage, null);
});

test("the option travels with a sent card, not only with a saved one", () => {
  const payload = snapshotOf(flow([card({ bulletChoices: true })]), "c-menu");

  assert.equal(snapshotIn(stored(payload))?.flow.cards[0].bulletChoices, true);
});

test("a card keeps its list opener through a saved flow", () => {
  const read = flowIn(stored(flow([card({ openLabel: "Select Collection" })])));

  assert.equal(read?.cards[0].openLabel, "Select Collection");
});

test("a card without an opener reads back without it, so old flows are unchanged", () => {
  const read = flowIn(stored(flow([card()])));

  assert.equal(read?.cards[0].openLabel, undefined);
});

test("an opener of spaces is dropped, so Meta is never sent an empty one", () => {
  const read = flowIn(stored(flow([card({ openLabel: "   " })])));

  assert.equal(read?.cards[0].openLabel, undefined);
});

test("the opener travels with a sent card, not only with a saved one", () => {
  const payload = snapshotOf(flow([card({ openLabel: "Select Collection" })]), "c-menu");

  assert.equal(
    snapshotIn(stored(payload))?.flow.cards[0].openLabel,
    "Select Collection",
  );
});
