import assert from "node:assert/strict";
import { test } from "node:test";

import {
  cleanReply,
  HANDOFF_MESSAGE,
  handoffLine,
  matchesEscalation,
} from "./reply.prompt";

const limit = (maxChars = 200) => ({ maxChars, context: "" });

test("Markdown bold becomes the bold WhatsApp reads", () => {
  assert.equal(cleanReply("**dosa** 80", limit()), "*dosa* 80");
});

test("a link the source material does not contain is removed", () => {
  const out = cleanReply("Order at https://squatter.example now.", {
    ...limit(),
    context: "Call 011 234 5678.",
  });

  assert.equal(out.includes("squatter"), false);
});

test("a link the source material contains survives, with its punctuation", () => {
  const reply = "The menu is at https://dosa.test/menu.";
  const out = cleanReply(reply, { ...limit(), context: "Menu: https://dosa.test/menu" });

  assert.equal(out, reply);
});

test("a reply over the limit is cut at a sentence, not mid-word", () => {
  assert.equal(
    cleanReply("Dosa 80. Idli 40. Coffee 30.", limit(12)),
    "Dosa 80.",
  );
});

test("a keyword fires on a whole word only", () => {
  assert.equal(matchesEscalation("I want a human", ["human"]), true);
  assert.equal(matchesEscalation("a humanitarian crisis", ["human"]), false);
});

test("the handoff line claims a notification only when one was made", () => {
  assert.equal(handoffLine("en"), HANDOFF_MESSAGE);
  assert.match(handoffLine("en"), /asked a member of the team/);
});

test("an un-notified handoff promises a reply, never that the team was asked", () => {
  const queued = handoffLine("en", false);

  // The customer is still owed the truth about who is coming; what they must
  // not be told is that somebody was already asked when nobody was.
  assert.match(queued, /team will reply/);
  assert.doesNotMatch(queued, /asked a member of the team/);
  assert.doesNotMatch(queued, /I've asked/);
});

test("no detected language falls back to English, notified or not", () => {
  assert.equal(handoffLine(undefined), handoffLine("en"));
  assert.equal(handoffLine(undefined, false), handoffLine("en", false));
});

test("every language says something different when nobody was told", () => {
  // A translation that forgot the distinction would be worse than no
  // translation: it would promise a person in the customer's own language.
  for (const code of ["en", "hi", "te", "te-en"] as const) {
    assert.notStrictEqual(handoffLine(code, true), handoffLine(code, false), code);
  }
});
