import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * `X-Hub-Signature-256` over the raw body.
 *
 * Two secrets are accepted because which one Meta signs with depends on the
 * app type — an Instagram app and a Facebook app both deliver `object:
 * "instagram"` events — and guessing wrong produces a silent 401 that looks
 * like an unimplemented webhook.
 */
export function verifySignature(
  raw: string,
  header: string | undefined,
  secrets: readonly (string | undefined)[],
): boolean {
  if (!header?.startsWith("sha256=")) return false;

  const given = Buffer.from(header.slice("sha256=".length), "hex");

  if (given.length !== 32) return false;

  const body = Buffer.from(raw, "utf8");

  return secrets.some((secret) => {
    if (!secret) return false;

    const expected = createHmac("sha256", secret).update(body).digest();

    return expected.length === given.length && timingSafeEqual(expected, given);
  });
}