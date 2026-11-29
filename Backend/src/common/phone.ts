/**
 * The shape of a number the WhatsApp Cloud API can address: digits only, the
 * country code included, no `+` and no spaces — the same shape as
 * `Contact.waId`, and the shape `wa.me` links already assume.
 *
 * The floor is eleven digits, not eight, because a number without its country
 * code is not a smaller version of the same number: it is a different one.
 * Meta answers `200 OK` for `7995232673` and then delivers nothing, so a
 * ten-digit row does not fail loudly — it writes a `SENT` row in `lead_alerts`,
 * tells the customer a person was asked, and leaves that person never told.
 * Eleven digits is the shortest realistic E.164 length once a country code is
 * present (1 + 10 for North America, 2 + 9 for India and most of Europe).
 *
 * The cost of the floor, stated so nobody has to rediscover it: a country whose
 * full number is ten digits (for example Norway, +47) cannot be stored. Being
 * unable to save such a number is a visible error; being unable to deliver one
 * is silence, and silence is what this guards against.
 */
export const DIALABLE_PHONE = /^\d{11,15}$/;

/** Whether a stored personal number carries a country code and can be dialled. */
export function isDialable(value: string | null | undefined): boolean {
  return DIALABLE_PHONE.test(value?.trim() ?? "");
}