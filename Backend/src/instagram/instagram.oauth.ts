import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

/**
 * The authorisation the callback carries.
 *
 * A browser lands on `/v1/instagram/callback` with no bearer token and no
 * session cookie — Meta owns that redirect — so the state is not a CSRF token
 * appended to a session, it *is* the session. Ten minutes is enough for a
 * consent screen and short enough that an abandoned tab is the only cost.
 */
export interface OAuthState {
  workspaceId: string;
  userId: string;
  nonce: string;
  ts: number;
}

export const STATE_MAX_AGE_MS = 10 * 60 * 1000;

/**
 * A signing key derived from the encryption secret under its own label.
 *
 * Reusing `WHATSAPP_ENCRYPTION_KEY` raw for a second purpose is how one leak
 * becomes two: an HMAC oracle and a GCM key must not be the same bytes. The
 * label makes the domains distinguishable while keeping one secret to rotate.
 */
function stateKey(secret: string): Buffer {
  return createHash("sha256")
    .update(`${secret}\u0000instagram-oauth-state`)
    .digest();
}

export function signState(input: OAuthState, secret: string): string {
  const payload = Buffer.from(JSON.stringify(input)).toString("base64url");
  const signature = createHmac("sha256", stateKey(secret))
    .update(payload)
    .digest("base64url");

  return `${payload}.${signature}`;
}

/** The state, or null. Never throws: a caller decides what a rejection looks like. */
export function readState(
  raw: string,
  secret: string,
  now: number = Date.now(),
): OAuthState | null {
  const [payload, signature] = raw.split(".");

  if (!payload || !signature) return null;

  const expected = createHmac("sha256", stateKey(secret))
    .update(payload)
    .digest("base64url");

  const given = Buffer.from(signature);
  const want = Buffer.from(expected);

  if (given.length !== want.length || !timingSafeEqual(given, want)) {
    return null;
  }

  let parsed: unknown;

  try {
    parsed = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  } catch {
    return null;
  }

  if (!isState(parsed)) return null;
  if (now - parsed.ts > STATE_MAX_AGE_MS) return null;

  return parsed;
}

function isState(value: unknown): value is OAuthState {
  if (typeof value !== "object" || value === null) return false;

  const row = value as Record<string, unknown>;

  return (
    typeof row.workspaceId === "string" &&
    typeof row.userId === "string" &&
    typeof row.nonce === "string" &&
    typeof row.ts === "number"
  );
}

export function newNonce(): string {
  return randomBytes(12).toString("base64url");
}

/**
 * Unified Login consent.
 *
 * `config_id` replaces `scope`: the configuration holds the permission list and
 * the asset list, so a URL that also asked for scopes would duplicate or
 * contradict it. `display=page` because this is a full-page navigation, not the
 * JS SDK popup the WhatsApp flow opens.
 */
export function authorizeUrl(input: {
  appId: string;
  configId: string;
  redirectUri: string;
  state: string;
}): string {
  const url = new URL("https://www.facebook.com/dialog/oauth");

  url.searchParams.set("client_id", input.appId);
  url.searchParams.set("config_id", input.configId);
  url.searchParams.set("redirect_uri", input.redirectUri);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("display", "page");
  url.searchParams.set("state", input.state);

  return url.toString();
}