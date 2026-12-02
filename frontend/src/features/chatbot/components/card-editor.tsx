"use client";

import * as React from "react";
import { Plus, Trash2 } from "lucide-react";

import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { cn } from "@/lib/utils";
import {
  cardLabel,
  newButton,
  shownButtons,
  type BotAction,
  type BotActionKind,
  type BotButton,
  type BotCard,
  type BotFlow,
} from "@/lib/bots/card";
import {
  BODY_CHARS,
  BUTTON_TITLE,
  HEADER_CHARS,
  LIST_BUTTON_LABEL,
  MAX_BUTTONS,
  MAX_LIST_ROWS,
  MAX_TAP_CARDS,
  TEXT_CHARS,
} from "@/lib/bots/limits";
import { CardFileField } from "./card-file-field";
import { CardImageField } from "./card-image-field";

const FIELD =
  "w-full rounded-lg border border-input bg-background px-2.5 py-1.5 text-[12.5px] text-foreground shadow-xs outline-none transition-shadow placeholder:text-muted-foreground/70 focus-visible:border-ring focus-visible:ring-ring/30 focus-visible:ring-[3px] disabled:cursor-not-allowed disabled:opacity-60";

const KIND_LABEL: Record<BotActionKind, string> = {
  card: "Open another card",
  cards: "Send several cards",
  link: "Open a link",
  handoff: "Hand off to a person",
  text: "Answer with a sentence",
};

/**
 * One card, as a form.
 *
 * Every change produces a whole new card, so the parent keeps one copy of the
 * flow and nothing here can leave half a card behind. The ids are never
 * editable: a tap is routed by the id, and a renamed label must not break a
 * flow that already points at it.
 */
export function CardEditor({
  agentId,
  flow,
  card,
  disabled,
  onChange,
  onDelete,
}: {
  /**
   * The agent whose flow this is, from the screen rather than from the flow
   * document: the picture gallery is that agent's folder, and a flow that
   * named somebody else must never list their uploads here.
   */
  agentId: string;
  flow: BotFlow;
  card: BotCard;
  disabled: boolean;
  onChange: (next: BotCard) => void;
  onDelete: () => void;
}) {
  function patch(changes: Partial<BotCard>): void {
    onChange({ ...card, ...changes });
  }

  /** Every card but this one: a button that only reopens its own card is refused. */
  const otherCards = flow.cards.filter((row) => row.id !== card.id);

  function patchButton(id: string, changes: Partial<BotButton>): void {
    patch({
      buttons: card.buttons.map((button) =>
        button.id === id ? { ...button, ...changes } : button,
      ),
    });
  }

  function setKind(button: BotButton, kind: BotActionKind): void {
    const action: BotAction =
      kind === "card"
        ? { kind, cardId: otherCards[0]?.id ?? "" }
        : kind === "cards"
          ? { kind, cardIds: otherCards[0] ? [otherCards[0].id] : [] }
          : kind === "link"
            ? { kind, url: "" }
            : kind === "text"
              ? { kind, body: "" }
              : { kind: "handoff" };

    patchButton(button.id, { action });
  }

  const overInfo = card.info.length > BODY_CHARS;

  /**
   * How many options the customer will actually see. A blank label is not one
   * of them, so the toggle appears on the same count the server renders by.
   */
  const visible = shownButtons(card).length;

  return (
    <div className="space-y-4">
      <div className="min-w-0">
        <Label htmlFor="card-name">Card name</Label>
        <input
          id="card-name"
          className={cn(FIELD, "mt-1.5")}
          disabled={disabled}
          placeholder="Welcome"
          spellCheck
          value={card.name}
          onChange={(event) => patch({ name: event.target.value })}
        />
        <p className="mt-1 text-[11px] leading-relaxed text-muted-foreground">
          Only you see this. The card list, this screen and every button that
          opens the card call it by this name; it is never sent, so renaming it
          changes nothing the customer reads.
        </p>
      </div>

      <div className="min-w-0">
        <Label htmlFor="card-title">Heading</Label>
        <input
          id="card-title"
          className={cn(FIELD, "mt-1.5")}
          disabled={disabled}
          maxLength={HEADER_CHARS}
          placeholder="Menu"
          spellCheck
          value={card.title}
          onChange={(event) => patch({ title: event.target.value })}
        />
        <p className="mt-1 text-[11px] leading-relaxed text-muted-foreground">
          The header when there is no picture — or when the pictures travel
          separately. {card.title.length}/{HEADER_CHARS}
        </p>
      </div>

      <div>
        <p className="text-[13px] font-medium text-foreground">Pictures</p>
        <div className="mt-1.5">
          <CardImageField
            agentId={agentId}
            cardId={card.id}
            disabled={disabled}
            // This card is left out: removing a picture it sends is how the
            // card goes back to having fewer. The others are the ones a
            // delete would leave pointing at nothing.
            usedBy={(url) =>
              flow.cards
                .filter((other) => other.id !== card.id && other.imageUrls.includes(url))
                .map((other) => cardLabel(other))
            }
            value={card.imageUrls}
            onChange={(urls) => patch({ imageUrls: urls })}
          />
        </div>
      </div>

      <div>
        <p className="text-[13px] font-medium text-foreground">Files</p>
        <div className="mt-1.5">
          <CardFileField
            agentId={agentId}
            cardId={card.id}
            disabled={disabled}
            // This card is left out, for the same reason the picture field
            // leaves it out: taking a file off this card is how the card stops
            // sending it. The others are the ones a delete would break.
            usedBy={(url) =>
              flow.cards
                .filter(
                  (other) =>
                    other.id !== card.id &&
                    other.files.some((file) => file.url === url),
                )
                .map((other) => cardLabel(other))
            }
            value={card.files}
            onChange={(files) => patch({ files })}
          />
        </div>
      </div>

      <div>
        <Label htmlFor="card-info">Information</Label>
        <textarea
          id="card-info"
          className={cn(FIELD, "mt-1.5 min-h-28 resize-y leading-relaxed")}
          disabled={disabled}
          placeholder={"Dosa 80\nIdli 40\nFilter coffee 30"}
          value={card.info}
          onChange={(event) => patch({ info: event.target.value })}
        />
        <p
          className={cn(
            "mt-1 text-[11px] leading-relaxed",
            overInfo ? "text-destructive" : "text-muted-foreground",
          )}
        >
          The body of the message. {card.info.length}/{BODY_CHARS}
          {overInfo ? " — WhatsApp will not take a body this long." : ""}
        </p>
      </div>

      <div>
        <div className="flex items-center justify-between gap-2">
          <p className="text-[13px] font-medium text-foreground">Buttons</p>
          <button
            type="button"
            className="inline-flex h-7 items-center gap-1 rounded-full border border-border px-2.5 text-[11.5px] font-medium text-foreground transition-colors hover:bg-accent disabled:opacity-40"
            disabled={disabled}
            onClick={() =>
              patch({ buttons: [...card.buttons, newButton()] })
            }
          >
            <Plus aria-hidden="true" className="size-3.5" />
            Add
          </button>
        </div>

        {visible > MAX_BUTTONS ? (
          <div className="mt-2 flex items-start justify-between gap-3 rounded-lg border border-border bg-secondary/40 px-2.5 py-2.5">
            <div className="min-w-0">
              <p className="text-[12.5px] font-medium text-foreground">
                Show every option as a bullet list
              </p>
              <p className="mt-0.5 text-[11px] leading-relaxed text-muted-foreground">
                WhatsApp hides a list behind its opener button. On, these {visible}
                {" "}
                options are written one per line, and the customer answers with
                the name.
              </p>
            </div>
            <Switch
              aria-label="Show every option as a bullet list"
              checked={card.bulletChoices === true}
              className="mt-0.5 shrink-0"
              disabled={disabled}
              onCheckedChange={(on) => patch({ bulletChoices: on })}
            />
          </div>
        ) : null}

        {/* Only where a list is actually sent: bullets replace the list, and
            past ten options the fallback is numbered text. */}
        {visible > MAX_BUTTONS &&
        visible <= MAX_LIST_ROWS &&
        card.bulletChoices !== true ? (
          <div className="mt-2 min-w-0">
            <Label htmlFor="card-open-label">List opener</Label>
            <input
              id="card-open-label"
              className={cn(FIELD, "mt-1.5")}
              disabled={disabled}
              maxLength={LIST_BUTTON_LABEL}
              placeholder="More Options"
              spellCheck
              value={card.openLabel ?? ""}
              onChange={(event) => patch({ openLabel: event.target.value })}
            />
            <p className="mt-1 text-[11px] leading-relaxed text-muted-foreground">
              The button the customer taps to open these {visible} options. Blank
              sends the shared {"More Options"}. {(card.openLabel ?? "").length}/
              {LIST_BUTTON_LABEL}
            </p>
          </div>
        ) : null}

        {card.buttons.length === 0 ? (
          <p className="mt-2 rounded-lg border border-dashed border-border px-3 py-2.5 text-[11.5px] leading-relaxed text-muted-foreground">
            No buttons yet, so this card arrives as plain text. A button is what
            lets the customer choose. Pictures and files are still sent, each on
            its own, before it.
          </p>
        ) : null}

        <div className="mt-2 space-y-2">
          {card.buttons.map((button, at) => (
            <div
              className="rounded-lg border border-border bg-secondary/40 p-2.5"
              key={button.id}
            >
              <div className="flex items-start gap-2">
                <span className="mt-1.5 w-4 shrink-0 text-center text-[11px] tabular-nums text-muted-foreground">
                  {at + 1}
                </span>
                <input
                  aria-label={`Button ${at + 1} label`}
                  className={cn(FIELD, "min-w-0 flex-1")}
                  disabled={disabled}
                  maxLength={BUTTON_TITLE}
                  placeholder="Drinks"
                  value={button.label}
                  onChange={(event) =>
                    patchButton(button.id, { label: event.target.value })
                  }
                />
                <button
                  type="button"
                  aria-label={`Remove button ${at + 1}`}
                  className="mt-1 grid size-7 shrink-0 place-items-center rounded-full text-muted-foreground transition-colors hover:bg-destructive/10 hover:text-destructive disabled:opacity-40"
                  disabled={disabled}
                  onClick={() =>
                    patch({
                      buttons: card.buttons.filter((row) => row.id !== button.id),
                    })
                  }
                >
                  <Trash2 aria-hidden="true" className="size-3.5" />
                </button>
              </div>

              <div className="mt-1.5 grid gap-1.5 pl-6 sm:grid-cols-2">
                <label className="min-w-0">
                  <span className="sr-only">What button {at + 1} does</span>
                  <select
                    className={FIELD}
                    disabled={disabled}
                    value={button.action.kind}
                    onChange={(event) =>
                      setKind(button, event.target.value as BotActionKind)
                    }
                  >
                    {(Object.keys(KIND_LABEL) as BotActionKind[]).map((kind) => (
                      <option key={kind} value={kind}>
                        {KIND_LABEL[kind]}
                      </option>
                    ))}
                  </select>
                </label>

                {button.action.kind === "card" ? (
                  <label className="min-w-0">
                    <span className="sr-only">Which card</span>
                    <select
                      className={FIELD}
                      disabled={disabled || otherCards.length === 0}
                      value={button.action.cardId}
                      onChange={(event) =>
                        patchButton(button.id, {
                          action: { kind: "card", cardId: event.target.value },
                        })
                      }
                    >
                      {otherCards.length === 0 ? (
                        <option value="">Add another card first</option>
                      ) : (
                        otherCards.map((row) => (
                          <option key={row.id} value={row.id}>
                            {cardLabel(row)}
                          </option>
                        ))
                      )}
                    </select>
                  </label>
                ) : null}

                {button.action.kind === "cards" ? (
                  <CardsAction
                    action={button.action}
                    cards={otherCards}
                    disabled={disabled}
                    onChange={(cardIds) =>
                      patchButton(button.id, { action: { kind: "cards", cardIds } })
                    }
                  />
                ) : null}

                {button.action.kind === "link" ? (
                  <label className="min-w-0">
                    <span className="sr-only">The address</span>
                    <input
                      className={FIELD}
                      disabled={disabled}
                      inputMode="url"
                      placeholder="https://…"
                      spellCheck={false}
                      value={button.action.url}
                      onChange={(event) =>
                        patchButton(button.id, {
                          action: { kind: "link", url: event.target.value },
                        })
                      }
                    />
                  </label>
                ) : null}

                {button.action.kind === "text" ? (
                  <label className="min-w-0">
                    <span className="sr-only">The sentence</span>
                    <input
                      className={FIELD}
                      disabled={disabled}
                      maxLength={TEXT_CHARS}
                      placeholder="We are open until 10pm."
                      value={button.action.body}
                      onChange={(event) =>
                        patchButton(button.id, {
                          action: { kind: "text", body: event.target.value },
                        })
                      }
                    />
                  </label>
                ) : null}
              </div>

              {button.label.trim().length === 0 ? (
                <p className="mt-1.5 pl-6 text-[10.5px] leading-relaxed text-muted-foreground">
                  A button with no label is not shown to the customer.
                </p>
              ) : null}
            </div>
          ))}
        </div>
      </div>

      <div className="flex items-center justify-between gap-3 border-t border-border pt-3">
        <p className="text-[11px] leading-relaxed text-muted-foreground">
          Removing a card also clears any button that pointed at it.
        </p>
        <button
          type="button"
          className="inline-flex h-7 shrink-0 items-center gap-1 rounded-full border border-border px-2.5 text-[11.5px] font-medium text-muted-foreground transition-colors hover:border-destructive/40 hover:text-destructive disabled:opacity-40"
          disabled={disabled}
          onClick={onDelete}
        >
          <Trash2 aria-hidden="true" className="size-3.5" />
          Remove card
        </button>
      </div>
    </div>
  );
}

/**
 * Which cards a button sends, and in what order.
 *
 * Checkboxes rather than a multi-select, because the order is the order of the
 * card list and a second control that also reordered would be a second card
 * list. Ticking a box is therefore appending to the run in list order, which is
 * the order the customer receives them.
 */
function CardsAction({
  action,
  cards,
  disabled,
  onChange,
}: {
  action: Extract<BotAction, { kind: "cards" }>;
  cards: BotCard[];
  disabled: boolean;
  onChange: (cardIds: string[]) => void;
}) {
  const chosen = new Set(action.cardIds);
  const full = action.cardIds.length >= MAX_TAP_CARDS;

  function toggle(cardId: string, on: boolean): void {
    onChange(
      cards
        .map((card) => card.id)
        .filter((id) => (id === cardId ? on : chosen.has(id))),
    );
  }

  if (cards.length === 0) {
    return (
      <p className="min-w-0 text-[11.5px] text-muted-foreground">
        Add another card first.
      </p>
    );
  }

  return (
    <div className="min-w-0 space-y-1.5">
      <p className="text-[11px] leading-relaxed text-muted-foreground">
        Each card arrives on its own, with its own pictures and files, up to{" "}
        {MAX_TAP_CARDS} of them.
      </p>
      <ul className="space-y-1">
        {cards.map((row) => {
          const on = chosen.has(row.id);

          return (
            <li key={row.id}>
              <label className="flex items-center gap-2 text-[12.5px] text-foreground">
                <input
                  type="checkbox"
                  checked={on}
                  disabled={disabled || (full && !on)}
                  onChange={(event) => toggle(row.id, event.target.checked)}
                />
                <span className="truncate">{cardLabel(row)}</span>
              </label>
            </li>
          );
        })}
      </ul>
      {action.cardIds.length === 0 ? (
        <p className="text-[11px] text-destructive">Choose at least one card.</p>
      ) : null}
    </div>
  );
}
