import assert from "node:assert/strict";
import { test } from "node:test";

import { detectLanguage } from "./language.detect";
import type { Chatter } from "./search/answer";
import type { HistoryTurn } from "./search/history";
import {
  LINE_CHARS,
  RETURN_GAP_MS,
  WELCOME_BACK,
  welcomeBackFrom,
  welcomeBackLine,
  welcomeBackMessages,
} from "./welcome.back";

const history: HistoryTurn[] = [
  { role: "user", content: "linea shades price?" },
  { role: "assistant", content: "Linea Shades is a linear wall panel from the EASY+ range." },
];

/** A provider that answers what it is told to, and remembers what it was asked. */
function chatterOf(reply: Awaited<ReturnType<Chatter["chat"]>>) {
  const seen: Parameters<Chatter["chat"]>[0][] = [];

  const chatter: Chatter = {
    chat: async (request) => {
      seen.push(request);
      return reply;
    },
  };

  return { chatter, seen };
}

const ask = (over: {
  chatter?: Chatter | null;
  history?: HistoryTurn[];
  question?: string;
} = {}) =>
  welcomeBackFrom({
    agentName: "Build Marque",
    systemPrompt: "Be brief.",
    model: "gpt-4o-mini",
    question: over.question ?? "hi",
    history: over.history ?? history,
    language: detectLanguage(over.question ?? "hi"),
    chatter: over.chatter,
  });

test("six hours is the line between still talking and coming back", () => {
  assert.equal(RETURN_GAP_MS, 6 * 60 * 60 * 1000);
});

test("the prompt carries the earlier conversation, the greeting, and the escape", () => {
  const messages = welcomeBackMessages({
    agentName: "Build Marque",
    systemPrompt: "Be brief.",
    model: null,
    question: "hi",
    history,
    language: detectLanguage("hi"),
  });

  assert.match(messages.system, /Build Marque/);
  assert.match(messages.system, /Be brief\./);
  assert.match(messages.system, /ONE sentence/);
  assert.match(messages.system, /NONE/);
  assert.ok(messages.system.includes(String(LINE_CHARS)));
  // The greeting is the question, not the last thing in the history.
  assert.equal(messages.user, "hi");
});

test("the conversation rides as turns and the greeting comes last", async () => {
  const { chatter, seen } = chatterOf({
    ok: true,
    text: "Welcome back! Last time you asked about Linea Shades.",
  });

  const line = await ask({ chatter });

  assert.equal(line, "Welcome back! Last time you asked about Linea Shades.");
  assert.equal(seen.length, 1);

  const messages = seen[0].messages;
  assert.equal(messages[0].role, "system");
  assert.deepEqual(messages.slice(1), [
    ...history,
    { role: "user", content: "hi" },
  ]);
});

test("a model that has nothing to refer to leaves no line", async () => {
  const { chatter } = chatterOf({ ok: true, text: "NONE" });

  assert.equal(await ask({ chatter }), null);
});

test("a failed model call leaves no line and does not throw", async () => {
  const { chatter } = chatterOf({ ok: false, reason: "timeout" });

  assert.equal(await ask({ chatter }), null);
});

test("a model that throws is the same as one that failed", async () => {
  const chatter: Chatter = {
    chat: async () => {
      throw new Error("socket hang up");
    },
  };

  assert.equal(await ask({ chatter }), null);
});

test("no provider and no history each leave no line", async () => {
  assert.equal(await ask({ chatter: null }), null);
  assert.equal(await ask({ history: [] }), null);
});

test("a blank greeting is not worth a model call", async () => {
  const { chatter, seen } = chatterOf({ ok: true, text: "Welcome back!" });

  assert.equal(await ask({ chatter, question: "   " }), null);
  assert.equal(seen.length, 0);
});

test("the line is flattened to one line and stripped of its quotes", () => {
  assert.equal(
    welcomeBackLine('  "Welcome back!\n\nLast time: Linea Shades."  '),
    "Welcome back! Last time: Linea Shades.",
  );
});

test("a line mentioning the escape token is refused wherever it sits", () => {
  assert.equal(welcomeBackLine("NONE"), null);
  assert.equal(welcomeBackLine("none — nothing was said"), null);
  assert.equal(welcomeBackLine("Welcome back! (NONE)"), null);
});

test("an invented link never reaches the greeting", () => {
  assert.equal(
    welcomeBackLine("Welcome back, see buildmarque-offers.com for the price."),
    "Welcome back, see for the price.",
  );
});

test("an answer cut down to nothing is no line at all", () => {
  assert.equal(welcomeBackLine("   \n\n  "), null);
  assert.equal(welcomeBackLine('""'), null);
});

test("a long answer is cut at a word, never mid-word", () => {
  const raw = `${"Welcome back, glad you returned. ".repeat(10)}Linea Shades was the last one.`;
  const line = welcomeBackLine(raw);

  assert.ok(line);
  assert.ok(line.length <= LINE_CHARS);
  assert.doesNotMatch(line, /\s$/);
});

test("the fallback is a greeting, not an apology", () => {
  assert.match(WELCOME_BACK, /Welcome back/);
});
