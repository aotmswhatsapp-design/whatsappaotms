import assert from "node:assert/strict";
import { test } from "node:test";

import {
  cleanReply,
  HANDOFF_MESSAGE,
  handoffLine,
  matchesEscalation,
  productAskLine,
  showsProduct,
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
  assert.match(handoffLine("en"), /team will connect with you shortly/);
});

test("a Telugu thread is closed in English, as the owner asked", () => {
  // Language detection answers Telugu for a message with no letters in it, so
  // this is also the path a style code on its own takes.
  assert.equal(handoffLine("te"), HANDOFF_MESSAGE);
  assert.equal(handoffLine("te-en"), HANDOFF_MESSAGE);
  assert.equal(handoffLine("te", false), handoffLine("en", false));

  // Hindi was not part of the request and keeps its own line.
  assert.notEqual(handoffLine("hi"), HANDOFF_MESSAGE);
});

test("the owner's own hand-off line replaces the built-in one", () => {
  const own = "My team will connect with you shortly.";

  assert.equal(handoffLine("en", true, own), own);
  // Their words are not translated and not swapped for the queued variant.
  assert.equal(handoffLine("te", false, own), own);
  assert.equal(handoffLine("hi", true, `  ${own}  `), own);
});

test("an empty hand-off line is the built-in one, not silence", () => {
  assert.equal(handoffLine("en", true, "   "), HANDOFF_MESSAGE);
  assert.equal(handoffLine("en", true, null), HANDOFF_MESSAGE);
  assert.equal(handoffLine("en", true, undefined), HANDOFF_MESSAGE);
});

test("an un-notified handoff promises a reply, never that the team was asked", () => {
  const queued = handoffLine("en", false);

  // The customer is still owed the truth about who is coming; what they must
  // not be told is that somebody was already asked when nobody was.
  assert.match(queued, /team will reply/);
  assert.doesNotMatch(queued, /connect with you shortly/);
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

test("the product question asks for the name and promises the media", () => {
  const line = productAskLine("en");

  assert.match(line, /product name/);
  assert.match(line, /pictures and brochure/);
  // The examples are how a customer who does not know the catalogue answers.
  assert.match(line, /DURA\+/);
});

test("the product question is translated, not reused", () => {
  const codes = ["en", "hi", "te", "te-en"] as const;
  const lines = new Set(codes.map((code) => productAskLine(code)));

  assert.equal(lines.size, codes.length);
});

test("a message with no language falls back to the business's own", () => {
  // `detectLanguage` answers Telugu for a message with no letters at all, so a
  // picture and the question asked about it must not disagree.
  assert.equal(productAskLine(undefined), productAskLine("te"));
});

test("only a picture, a video or a file is asked which product it shows", () => {
  assert.equal(showsProduct("IMAGE"), true);
  assert.equal(showsProduct("VIDEO"), true);
  assert.equal(showsProduct("DOCUMENT"), true);

  // A voice note cannot be read, a sticker is not a product, and a text
  // message has its own words to answer.
  assert.equal(showsProduct("AUDIO"), false);
  assert.equal(showsProduct("STICKER"), false);
  assert.equal(showsProduct("TEXT"), false);
  assert.equal(showsProduct(null), false);
  assert.equal(showsProduct(undefined), false);
});
