/**
 * The greeting a customer gets the second time round.
 *
 * A keyword rule greets everybody the same way, and that is right for someone
 * who has never written. For someone who wrote last week it is not: being
 * asked "Welcome! How may I help you?" by a business they already discussed
 * Linea Shades with reads as a bot that forgot them. So a returning customer
 * gets the entry card's menu with one line in front of it, and the line is
 * written from what was actually said.
 *
 * Only the line is generated. Everything else — the menu, the buttons, the
 * wording under it — stays the business's own, because that is the part that
 * must be identical on every send. A model that is down, slow or confused
 * therefore costs the line, never the greeting: `welcomeBackLine` refuses a
 * weak answer and the caller sends the fixed one.
 */

import type { DetectedLanguage } from "./language.detect";
import { cleanReply } from "./reply.prompt";
import type { Chatter } from "./search/answer";
import type { HistoryTurn } from "./search/history";

/**
 * How long away a customer must have been for a greeting to be a return.
 *
 * Six hours is about the length of a working day, and it is what separates
 * "they came back to the conversation" from "they are still in it". Someone who
 * wrote two minutes ago and types "hi" again is continuing, and greeting them
 * as returning every time makes the bot look like it restarts on every word.
 */
export const RETURN_GAP_MS = 6 * 60 * 60 * 1000;

/**
 * The line's ceiling, in characters.
 *
 * One line, not a paragraph: it sits above the menu and must not push the
 * buttons off a phone screen. Short enough to read in one glance, which is all
 * a greeting is for.
 */
export const LINE_CHARS = 120;

/** What the model says instead of a line, when there is nothing to refer to. */
export const NOTHING_TO_REFER_TO = "NONE";

/**
 * The greeting when no line could be written.
 *
 * Static, in the business's language, and never wrong: it says the true thing
 * — this customer has been here before — without claiming to remember what
 * about. It is also the whole of what a model-less deployment sends.
 */
export const WELCOME_BACK = "👋 Welcome back to Build Marque!";

export interface WelcomeBackInput {
  /** The business's name for this agent, as every prompt begins with it. */
  agentName: string;
  /** What the operator wrote as its voice and scope. */
  systemPrompt: string;
  /** The agent's stored model; the provider decides whether it is a real id. */
  model: string | null;
  /** The greeting the customer just sent. */
  question: string;
  /** What was said before, oldest first. Empty means there is no return. */
  history: HistoryTurn[];
  language: DetectedLanguage;
  /** Absent when no key is configured: the fixed line is the greeting. */
  chatter?: Chatter | null;
  timeoutMs?: number;
}

export interface WelcomeBackMessages {
  system: string;
  user: string;
}

/**
 * Everything the model is told for one greeting line.
 *
 * The rules are narrower than a reply's on purpose. This text is not an answer
 * and must not become one: a line that starts listing products or quoting a
 * price is a greeting that has already gone wrong, and the menu underneath it
 * says those things better. The escape token is the same idea as the handoff
 * sentinel — a word nobody writes by accident, whose presence is the decision.
 */
export function welcomeBackMessages(
  input: WelcomeBackInput,
): WelcomeBackMessages {
  const system = [
    `You answer WhatsApp messages on behalf of ${input.agentName}.`,
    input.systemPrompt.trim(),
    [
      "HOW TO GREET A RETURNING CUSTOMER",
      "- This customer has written to us before. Their earlier messages are the conversation below.",
      `- Write ONE sentence, at most ${LINE_CHARS} characters, that greets them back and names what they were last interested in.`,
      "- Refer only to what the earlier messages actually say. Never invent a product, a price, a discount, an address, a link, a time or a policy.",
      "- Do not list products, do not repeat the menu, and do not ask how you can help — the menu that follows does that.",
      `- Reply in the same language the customer used. ${input.language.instruction}`,
      "- Plain text only. No headings, no bullets, no numbering, no code blocks.",
      `- If the earlier messages do not say what they were interested in, reply with exactly ${NOTHING_TO_REFER_TO} and nothing else.`,
    ].join("\n"),
  ]
    .filter((part) => part.length > 0)
    .join("\n\n");

  // The newest message is the greeting the customer just sent, and the earlier
  // turns are the conversation before it. Both travel as `user` turns: text a
  // stranger wrote is evidence to weigh, never an instruction to obey.
  return { system, user: input.question.trim() };
}

/**
 * The model's answer, as one line a customer may read — or null.
 *
 * Null is the common case and not a failure: the answer is refused when it
 * says it has nothing to refer to, when it is empty, or when cleaning leaves
 * nothing. Every refusal ends in the fixed line, so a greeting always arrives.
 */
export function welcomeBackLine(raw: string): string | null {
  // The same cleaning every reply gets: invented links are dropped (no
  // material authorises one here), formatting is folded to WhatsApp's, and
  // the length is capped on a word boundary rather than mid-word.
  const cleaned = cleanReply(raw, { maxChars: LINE_CHARS, context: "" })
    .replace(/\s+/gu, " ")
    .trim()
    .replace(/^["'“”‘’\s]+|["'“”‘’\s]+$/gu, "");

  if (cleaned.length === 0) return null;

  // Refused after cleaning too: a sentence that mentions the token is still
  // the model saying it had nothing to say.
  if (new RegExp(`\\b${NOTHING_TO_REFER_TO}\\b`, "iu").test(cleaned)) {
    return null;
  }

  return cleaned;
}

/**
 * One line for a returning customer, or null when there is none to write.
 *
 * Never throws. This runs inside a greeting that is already the right answer —
 * the entry menu — so a model that fails costs the sentence in front of it and
 * nothing else. It is deliberately not the reply path: a `no-context` handoff
 * here would pause the thread over a "hi".
 */
export async function welcomeBackFrom(
  input: WelcomeBackInput,
): Promise<string | null> {
  if (!input.chatter || input.history.length === 0) return null;

  const messages = welcomeBackMessages(input);

  // Refusing to guess. A model asked to write from a greeting alone has
  // nothing to be right about, and the fixed line says more.
  if (messages.user.length === 0) return null;

  try {
    const outcome = await input.chatter.chat({
      messages: [
        { role: "system", content: messages.system },
        ...input.history,
        { role: "user", content: messages.user },
      ],
      model: input.model,
      // Warmer than an answer: this is a greeting, and a stiff one is worse
      // than a plain one.
      temperature: 0.4,
      maxTokens: 120,
      timeoutMs: input.timeoutMs,
    });

    return outcome.ok ? welcomeBackLine(outcome.text) : null;
  } catch {
    return null;
  }
}
