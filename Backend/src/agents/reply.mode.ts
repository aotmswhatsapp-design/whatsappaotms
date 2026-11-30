/**
 * Who the AI is allowed to answer.
 *
 * Two modes, one list. LIVE is every workspace until a person says otherwise:
 * the setting exists for the handful of operators who want to wire up a real
 * number and hear it work before strangers do. TEST answers only the numbers
 * on the list, so the operator can message their own shop and read the reply.
 *
 * Nothing here is gated on the channel: on Instagram the contact id is an
 * IGSID rather than a phone number, and a list of phone numbers simply never
 * matches one. That is the honest outcome — a testing list cannot vouch for a
 * stranger's handle, so Instagram stays silent unless its numeric id is listed.
 */

export type ReplyMode = "TEST" | "LIVE";

/**
 * Shortest thing that could be a number with a country code. Seven digits is
 * the shortest national number in the world; below this a typo is far more
 * likely than a real entry, and a typo silently silences a thread.
 */
export const MIN_DIGITS = 7;

/** Matches the DTO's cap. The list is read on every run, not streamed. */
export const MAX_NUMBERS = 50;

/**
 * Digits only, whatever was typed. `+91 98765-43210` and `919876543210` are
 * the same number and must compare as such — Meta's `wa_id` carries no plus,
 * no spaces and no punctuation.
 */
export function normalizeNumber(raw: string): string {
  return raw.replace(/\D/g, "");
}

/**
 * A whole form's worth, in the order it arrived, without repeats.
 *
 * Duplicates are dropped rather than refused: an operator who pastes the same
 * number twice meant one entry, and a form is not the place to argue.
 */
export function normalizeNumbers(raw: readonly string[]): string[] {
  const seen = new Set<string>();

  for (const entry of raw) {
    const digits = normalizeNumber(entry);
    if (digits) seen.add(digits);
  }

  return [...seen];
}

/** The entries that could never match, so the form can say which. */
export function tooShort(raw: readonly string[]): string[] {
  return raw.filter((entry) => normalizeNumber(entry).length < MIN_DIGITS);
}

/**
 * Whether this contact may receive an automated reply.
 *
 * LIVE answers everyone — the list is ignored, not consulted, so a stale list
 * left over from a test run cannot silence anybody. TEST compares digits,
 * which makes a hand-edited row as correct as one saved through the API.
 */
export function answers(
  mode: ReplyMode,
  allowedNumbers: readonly string[],
  contactId: string | null | undefined,
): boolean {
  if (mode === "LIVE") return true;

  const digits = normalizeNumber(contactId ?? "");

  if (!digits) return false;

  return allowedNumbers.some((entry) => normalizeNumber(entry) === digits);
}
