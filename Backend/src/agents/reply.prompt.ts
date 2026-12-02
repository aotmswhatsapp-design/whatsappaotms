import { DEFAULT_LANGUAGE, type LanguageCode } from "./language.detect";

/** What a customer sees when no answer exists, or a human was asked for. */
export const HANDOFF_MESSAGE =
  "Thank you for your message. Our team will connect with you shortly.";

/**
 * The one word a model may say instead of an answer.
 *
 * A sentence asking the model to decline in prose would have to be recognised
 * afterwards, and recognising a refusal is guesswork. A token nobody would
 * write otherwise is not: its presence is the decision, and the customer never
 * sees it.
 */
export const HANDOFF_SENTINEL = "[handoff]";

/**
 * The same hand-off, in the language the customer wrote in.
 *
 * Telugu is the English sentence on purpose. Language detection answers Telugu
 * for a message with no letters in it — "shade code 33" is Telugu to it — so a
 * translated line reached customers who had written English, and read as the
 * wrong language rather than as courtesy. Telugu-English is the same sentence
 * for the same reason. Hindi keeps its own line: it is only chosen for
 * Devanagari.
 *
 * The line is static rather than generated: it is the one message that must
 * arrive even when the model is the thing that failed.
 */
const HANDOFF_LINES: Record<LanguageCode, string> = {
  te: HANDOFF_MESSAGE,
  "te-en": HANDOFF_MESSAGE,
  en: HANDOFF_MESSAGE,
  hi: "आपके संदेश के लिए धन्यवाद। हमारी टीम थोड़ी देर में आपसे संपर्क करेगी।",
};

/**
 * The same close when nobody was actually told.
 *
 * The line above promises that a person will connect. That is true only when
 * the alert reached Meta, and a customer who waits for a reply nobody was
 * asked for learns the difference the hard way. Same courtesy, no claim of a
 * notification — the thread is queued, and whoever works the queue answers.
 */
const QUEUED_MESSAGE =
  "Thank you for your message. Our team will reply here as soon as they are available.";

const QUEUED_LINES: Record<LanguageCode, string> = {
  te: QUEUED_MESSAGE,
  "te-en": QUEUED_MESSAGE,
  en: QUEUED_MESSAGE,
  hi: "आपके संदेश के लिए धन्यवाद। हमारी टीम का कोई सदस्य उपलब्ध होने पर आपसे संपर्क करेगा।",
};

/**
 * The hand-off line: the owner's own if they wrote one, otherwise the built-in.
 *
 * `notified` is whether the team's own phone actually received the alert. It
 * defaults to true because that is the case the sentence is written for.
 *
 * An owner's line wins in every language. They wrote a promise their team can
 * keep, and translating it — or swapping in the queued variant — would be
 * putting words in their mouth.
 */
export function handoffLine(
  language?: LanguageCode,
  notified = true,
  own?: string | null,
): string {
  const custom = own?.trim();

  if (custom) return custom;

  const lines = notified ? HANDOFF_LINES : QUEUED_LINES;

  return language ? lines[language] : lines.en;
}

/**
 * The answer to a picture nobody put into words.
 *
 * A customer photographs a design they liked and sends it on its own. There is
 * no text to search the catalogue with and nothing for a model to read, so the
 * only reply that can help is a question: which product is it? What they say
 * back — "DURA+" — is then a keyword like any other, and the card that answers
 * it carries the pictures and the brochure.
 *
 * It names examples because a customer who does not know the catalogue cannot
 * guess the wording the business gave its cards.
 */
const PRODUCT_ASK_LINES: Record<LanguageCode, string> = {
  te: "దయచేసి ప్రొడక్ట్ పేరు చెప్పండి — ఉదాహరణకు DURA+, Linea Shades లేదా SPC — ఆ ప్రొడక్ట్ ఫోటోలు మరియు బ్రోషర్ పంపుతాను.",
  "te-en":
    "Dayachesi product peru cheppandi — udaharanaku DURA+, Linea Shades leda SPC — aa product photos mariyu brochure pamputanu.",
  en: "Please tell me the product name — for example DURA+, Linea Shades or SPC — and I will send its pictures and brochure.",
  hi: "कृपया प्रोडक्ट का नाम बताइए — जैसे DURA+, Linea Shades या SPC — उस प्रोडक्ट के फोटो और ब्रोशर भेज दूंगा।",
};

/**
 * The product-name question in the customer's language.
 *
 * No language at all falls back to the business's own — the same answer
 * `detectLanguage` gives a message with no letters in it.
 */
export function productAskLine(language?: LanguageCode): string {
  return PRODUCT_ASK_LINES[language ?? DEFAULT_LANGUAGE];
}

/**
 * Whether this kind of message shows a product the customer has not named.
 *
 * Pictures, videos and files can all be a design someone wants priced. A voice
 * note cannot be read at all, and a sticker is not a product — asking either
 * one for a product name would be nonsense.
 */
export function showsProduct(kind: string | null | undefined): boolean {
  return kind === "IMAGE" || kind === "VIDEO" || kind === "DOCUMENT";
}

/**
 * The answer as WhatsApp renders it, not as it was written.
 *
 * A support answer that invents `aotms-support.com` sends a customer to a
 * squatter, so any URL the source material does not contain is removed. The
 * rest is formatting: WhatsApp reads `*bold*`, not Markdown.
 */
export function cleanReply(
  text: string,
  input: { maxChars: number; context: string },
): string {
  let out = text.replace(/\r\n?/g, "\n").trim();

  out = out.replace(/^```[a-z]*\s*$/gim, "");
  out = out.replace(/^#{1,6}\s+/gm, "");
  out = out.replace(/\*\*(.+?)\*\*/g, "*$1*");
  out = out.replace(/__(.+?)__/g, "_$1_");
  out = out
    .split("\n")
    .map((line) => line.replace(/[ \t]+$/g, ""))
    .join("\n");
  out = out.replace(/\n{3,}/g, "\n\n");
  out = out.replace(/[ \t]{2,}/g, " ");
  out = stripUnknownLinks(out, input.context).trim();

  if (out.length > input.maxChars) out = truncateAtSentence(out, input.maxChars);

  return out;
}

/**
 * A link that might have been invented: with a scheme, with `www.`, an email
 * address, or a bare domain on a known suffix. A scheme covers any top-level
 * domain, which a whitelist cannot.
 */
const LINK =
  /\b(?:https?:\/\/|www\.)[^\s<>]+|[\w.+-]+@[\w-]+(?:\.[\w-]+)+|[\w-]+(?:\.[\w-]+)*\.(?:com|net|org|io|co|in|uk|lk|ae|de|fr|es|it|info|biz|shop|store|app|dev|me)\b[^\s<>]*/gi;

/** Punctuation a sentence leaves behind a link. */
const TRAIL = /[.,;:!?'"”’)\]]+$/;

/** A link reduced to the destination a customer would land on. */
function destinationOf(token: string): string {
  return token
    .toLowerCase()
    .replace(/^mailto:/, "")
    .replace(/^https?:\/\//, "")
    .replace(/^www\./, "")
    .replace(TRAIL, "");
}

function stripUnknownLinks(text: string, context: string): string {
  // Exact destinations, not substrings: `not-evil.com` in the material must
  // not authorise `evil.com`, and a path the material never names is invented
  // even when the host is real.
  const allowed = new Set<string>();

  for (const match of context.matchAll(LINK)) {
    const destination = destinationOf(match[0]);
    if (destination.length === 0) continue;

    allowed.add(destination);

    // A link to the bare host of a named page is that page's own site.
    const slash = destination.indexOf("/");
    if (slash > 0) allowed.add(destination.slice(0, slash));
  }

  return text
    .replace(LINK, (match) => {
      // A sentence that ends in a real link would otherwise be compared with
      // its full stop attached, fail, and lose the link.
      const trail = TRAIL.exec(match)?.[0] ?? "";
      const destination = destinationOf(match.slice(0, match.length - trail.length));

      return destination.length > 0 && allowed.has(destination) ? match : "";
    })
    .replace(/[ \t]{2,}/g, " ")
    .replace(/\(\s*\)/g, "")
    // A removed link leaves its full stop behind a space: "Email ." → "Email.".
    .replace(/\s+([.,;:!?])/g, "$1")
    .trim();
}

/** Cut on a sentence, then a line, then a space — never mid-word. */
function truncateAtSentence(text: string, maxChars: number): string {
  const head = text.slice(0, maxChars);
  const window = head.slice(Math.max(0, head.length - 200));

  const sentence = Math.max(
    window.lastIndexOf(". "),
    window.lastIndexOf("? "),
    window.lastIndexOf("! "),
  );

  if (sentence >= 0) {
    const at = head.length - window.length + sentence + 1;
    return head.slice(0, at).trim();
  }

  const line = head.lastIndexOf("\n");
  if (line > 0) return head.slice(0, line).trim();

  const space = head.lastIndexOf(" ");
  // No boundary anywhere before the limit means the whole reply is one
  // unbroken token; a fragment of it is not an answer.
  return space > 0 ? head.slice(0, space).trim() : "";
}

/** A keyword the operator said a human must see, matched whole-word. */
export function matchesEscalation(text: string, keywords: string[]): boolean {
  const lower = text.toLowerCase();

  return keywords.some((keyword) => {
    const needle = keyword.trim().toLowerCase();
    if (needle.length === 0) return false;

    // Bounded by "not a letter or digit" on both sides, so `human` does not
    // fire inside `humanitarian`, and a later occurrence is still seen —
    // checking only the first one let an embedded word hide a real request.
    const pattern = new RegExp(
      `(?<![\\p{L}\\p{N}])${escapeRegExp(needle)}(?![\\p{L}\\p{N}])`,
      "u",
    );

    return pattern.test(lower);
  });
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
