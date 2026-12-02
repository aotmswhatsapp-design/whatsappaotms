import {
  shownButtons,
  type BotAction,
  type BotButton,
  type BotCard,
  type BotFlow,
} from "./bot.card";
import type { TapEvidence } from "./bot.tap";

/**
 * The button this card offers under this id, or null.
 *
 * One definition, because two lookups have to agree: the id half of
 * `routeTap`, and the search that finds which card a tap came from when it is
 * no longer the newest message. A blank-labelled button is not one the
 * customer was shown, so an id can never point at one.
 */
export function buttonWith(card: BotCard, id: string): BotButton | null {
  return shownButtons(card).find((button) => button.id === id) ?? null;
}

/**
 * Which button of this card the customer picked.
 *
 * The id wins whenever it still exists, and only then the number and the words.
 * That order is what makes a card editable: a business can rename "Drinks" to
 * "Beverages", and a customer's tap — which travels with the id — still lands on
 * the same action. A tap on a button that has since been deleted falls through to
 * the weaker evidence rather than dead-ending the conversation.
 *
 * Two buttons with the same label are legal; the first one in the card wins.
 */
export function routeTap(card: BotCard, tap: TapEvidence): BotAction | null {
  const buttons = shownButtons(card);

  if (tap.id) {
    const byId = buttonWith(card, tap.id);
    if (byId) return byId.action;
  }

  if (tap.number !== null) {
    const byNumber = buttons[tap.number - 1];
    if (byNumber) return byNumber.action;
  }

  const wanted = tap.label?.trim().toLowerCase() ?? "";
  if (wanted.length === 0) return null;

  return (
    buttons.find((button) => button.label.trim().toLowerCase() === wanted)?.action ??
    null
  );
}

/** The card a `card` action points at, or null when the flow no longer holds it. */
export function targetOf(
  cards: BotCard[],
  action: BotAction,
): BotCard | null {
  if (action.kind !== "card") return null;

  return cards.find((card) => card.id === action.cardId) ?? null;
}

/**
 * The card an unrecognised message falls back to, or null when it falls back to
 * nobody.
 *
 * A bot with training material answers from it, and an answer it could not
 * find belongs in the team's queue. A bot with none has nothing true to say
 * about a word that names no card, so its own entry card is the only honest
 * reply — the alternative is a thread paused by "I can't answer that" every
 * time a customer types something off-menu, in a catalogue bot that has no
 * knowledge to search in the first place.
 *
 * `trained` is the caller's to read because it does not live in the flow:
 * sources hang off the agent, and the cards know nothing about them.
 */
export function fallbackCard(
  flow: BotFlow | null,
  trained: boolean,
): BotCard | null {
  if (!flow || trained) return null;

  const root = flow.rootCardId;

  if (!root) return null;

  return flow.cards.find((card) => card.id === root) ?? null;
}

/**
 * Whether this bot should answer an unrecognised message with nothing at all.
 *
 * `fallbackCard` returning null covers two situations the caller must not
 * confuse. A bot with material is on its way to searching it, and must not be
 * stopped. A catalogue bot whose owner deleted the entry card has no card to
 * answer with and no material to search: anything it said would be invented,
 * and the one thing it must never say is that a person is coming. That second
 * situation is this predicate — the owner chose it by removing the entry card.
 */
export function staysQuiet(flow: BotFlow | null, trained: boolean): boolean {
  if (!flow || trained) return false;

  return fallbackCard(flow, trained) === null;
}

/**
 * Every card a `cards` action sends, in order, or null when even one is gone.
 *
 * All-or-nothing on purpose. A tap that sends two of the three ranges it
 * promised reads as a catalogue with a product missing, and the owner would
 * never learn it happened; a refused tap answers "that option is no longer
 * available" and someone fixes it.
 */
export function targetsOf(
  cards: BotCard[],
  action: BotAction,
): [BotCard, ...BotCard[]] | null {
  if (action.kind !== "cards") return null;

  const found: BotCard[] = [];

  for (const id of action.cardIds) {
    const card = cards.find((row) => row.id === id);

    if (!card) return null;

    found.push(card);
  }

  const [first, ...rest] = found;

  return first ? [first, ...rest] : null;
}
