import type { BotAction, BotCard, BotFlow, BotRule } from "./bot.card";
import {
  BODY_CHARS,
  MAX_CARD_FILES,
  MAX_CARD_IMAGES,
  MAX_TAP_CARDS,
  TEXT_CHARS,
} from "./bot.limits";
import { wordsOf } from "./bot.rules";

/**
 * The most cards one flow may hold.
 *
 * Not Meta's number, because Meta has none: a flow is browsed one card at a
 * time and a card is sent on its own, so the size of the document never reaches
 * a customer. It used to be `MAX_LIST_ROWS`, which conflated two unrelated
 * limits — ten is how many rows *one list message* may show, and a card with
 * eleven buttons falls back to numbered text rather than failing. Reusing it
 * here capped a real catalogue at ten cards and made every save past the tenth
 * refuse, which read as "deleting a card breaks the flow".
 *
 * Sixty is a working ceiling, not a vendor one: a catalogue of five categories
 * and ten models each is thirty-five cards, and a flow larger than this is one
 * nobody can find a card in.
 */
export const MAX_CARDS = 60;

/**
 * A flow that exists and holds nothing.
 *
 * The id is the agent's: one flow per agent is the storage rule (a unique index
 * on `agent_id`), so the flow's identity cannot drift from the agent's.
 */
export function emptyFlow(agentId: string): BotFlow {
  return { id: agentId, rootCardId: null, cards: [], rules: [] };
}

/**
 * The reason this flow cannot be saved, or `null` when it can.
 *
 * A sentence rather than an exception so the same check can be a form message
 * and a refusal. Everything here is a dead end a customer could walk into:
 * a button that points at a card nobody wrote, an entry card that is not in the
 * flow, two buttons whose ids route to different cards.
 */
export function flowProblem(flow: BotFlow): string | null {
  if (flow.cards.length > MAX_CARDS) {
    return `A flow holds at most ${MAX_CARDS} cards. Split the rest into another agent.`;
  }

  const cardIds = new Set<string>();

  for (const card of flow.cards) {
    if (cardIds.has(card.id)) {
      return `Two cards share the id ${card.id}.`;
    }

    cardIds.add(card.id);
  }

  if (flow.rootCardId !== null && !cardIds.has(flow.rootCardId)) {
    return "The entry card is not part of this flow.";
  }

  // A returning customer's card is checked exactly like the entry card: a
  // pointer at a card nobody wrote would send a greeting to nobody, and the
  // only place that can be noticed is here. Pointing it at the entry card is
  // refused too — it would greet a returning customer as a stranger twice.
  const returning = flow.returnCardId ?? null;

  if (returning !== null && !cardIds.has(returning)) {
    return "The returning-customer card is not part of this flow.";
  }

  if (returning !== null && returning === flow.rootCardId) {
    return "The returning-customer card is the entry card, so it greets nobody differently.";
  }

  // The hand-off line is sent as one plain text message, so Meta's own ceiling
  // for one is the limit. Refused here rather than at send time, where an over-
  // length sentence would leave the customer with nothing at all.
  const handoff = flow.handoffMessage?.trim() ?? "";

  if (handoff.length > TEXT_CHARS) {
    return `The hand-off message is longer than ${TEXT_CHARS} characters.`;
  }

  for (const card of flow.cards) {
    const problem = cardProblem(card, cardIds);

    if (problem) return problem;
  }

  const ruleIds = new Set<string>();

  for (const rule of flow.rules) {
    if (ruleIds.has(rule.id)) {
      return `Two rules share the id ${rule.id}.`;
    }

    ruleIds.add(rule.id);

    const problem = ruleProblem(rule, cardIds);

    if (problem) return problem;
  }

  return null;
}

/**
 * A rule nobody could ever fire, or one whose card was deleted.
 *
 * Both are silent in production — the rule simply never answers — which is
 * exactly the kind of dead configuration that is worth refusing at save time.
 */
function ruleProblem(rule: BotRule, cardIds: Set<string>): string | null {
  const triggers = rule.triggers.filter((trigger) => wordsOf(trigger).length > 0);

  if (triggers.length === 0) {
    return "A rule has no trigger, so no customer message can ever fire it.";
  }

  if (!cardIds.has(rule.replyCardId)) {
    return "A rule replies with a card that is not part of this flow.";
  }

  return null;
}

function cardProblem(card: BotCard, cardIds: Set<string>): string | null {
  // The name is what the owner calls the card, so it is what an error should
  // say. The heading is the fallback for a card written before names existed,
  // and the id is the last resort: every message has to identify one card out
  // of ten.
  const named = card.name.trim() || card.title.trim() || card.id;

  if (card.info.length > BODY_CHARS) {
    return `"${named}" is longer than ${BODY_CHARS} characters.`;
  }

  // Each picture past the first is a message of its own, so the cap is what
  // keeps one card from becoming a wall of bubbles. Refused here rather than
  // clipped: silently dropping the eleventh picture would leave the owner
  // believing it was attached.
  if (card.imageUrls.length > MAX_CARD_IMAGES) {
    return `"${named}" shows ${card.imageUrls.length} pictures; a card can show at most ${MAX_CARD_IMAGES}.`;
  }

  const pictures = new Set<string>();

  for (const url of card.imageUrls) {
    // Trimmed for the same reason the reader trims: " one.jpg" and "one.jpg"
    // are one picture, and refusing that as a duplicate is honest about it.
    const clean = url.trim();

    if (pictures.has(clean)) {
      return `"${named}" shows the same picture twice.`;
    }

    pictures.add(clean);
  }

  // Each file is a message of its own before the card, so the cap is what keeps
  // one card from becoming a forwarding chain. Refused rather than clipped, for
  // the same reason as the pictures: a dropped attachment would leave the owner
  // believing it was sent.
  if (card.files.length > MAX_CARD_FILES) {
    return `"${named}" sends ${card.files.length} files; a card can send at most ${MAX_CARD_FILES}.`;
  }

  const files = new Set<string>();

  for (const file of card.files) {
    const clean = file.url.trim();

    if (files.has(clean)) {
      return `"${named}" sends the same file twice.`;
    }

    files.add(clean);
  }

  const buttonIds = new Set<string>();

  for (const button of card.buttons) {
    if (buttonIds.has(button.id)) {
      return `Two buttons on "${named}" share the id ${button.id}.`;
    }

    buttonIds.add(button.id);

    const problem = actionProblem(button.action, card, cardIds, named);

    if (problem) return problem;
  }

  return null;
}

/**
 * What is wrong with this button's action, if anything.
 *
 * One function for every kind, because a `cards` run has to answer the same
 * questions a single `card` does — is the target here, does it point back at
 * this card — plus its own: an empty run sends nothing, a run past the cap
 * turns one tap into a broadcast, and the same card twice is a duplicate.
 */
function actionProblem(
  action: BotAction,
  card: BotCard,
  cardIds: Set<string>,
  named: string,
): string | null {
  if (action.kind === "card") {
    if (!cardIds.has(action.cardId)) {
      return `"${named}" points at a card that is not in this flow.`;
    }

    // A card that only opens itself is a loop with no way out.
    if (action.cardId === card.id) {
      return `"${named}" has a button that opens itself.`;
    }

    return null;
  }

  if (action.kind === "cards") {
    if (action.cardIds.length === 0) {
      return `"${named}" has a button that sends no card.`;
    }

    if (action.cardIds.length > MAX_TAP_CARDS) {
      return `"${named}" sends ${action.cardIds.length} cards; one button can send at most ${MAX_TAP_CARDS}.`;
    }

    const sent = new Set<string>();

    for (const id of action.cardIds) {
      if (!cardIds.has(id)) {
        return `"${named}" points at a card that is not in this flow.`;
      }

      // The same card twice is a duplicate the customer reads as one more
      // range, so it is refused rather than silently de-duplicated.
      if (sent.has(id)) {
        return `"${named}" sends the same card twice from one button.`;
      }

      // The card this button sits on would arrive again as the next thing the
      // customer sees, which is the same trap as a self-opening button.
      if (id === card.id) {
        return `"${named}" has a button that sends itself.`;
      }

      sent.add(id);
    }

    return null;
  }

  if (action.kind === "text" && action.body.length > TEXT_CHARS) {
    return `A fixed reply on "${named}" is longer than ${TEXT_CHARS} characters.`;
  }

  return null;
}
