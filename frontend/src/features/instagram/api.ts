import { request } from "@/lib/api/http";

export { ApiError } from "@/lib/api/http";

/** Where the flow stands, as the API computes it. `details` = nothing stored. */
export type ConnectionStage = "details" | "webhook" | "live" | "error";

/** The four signals the sidebar dot reads. */
export type ConnectionState = "none" | "pending" | "live" | "error";

export interface InstagramAccount {
  /** The professional account's id — the webhook names it. */
  instagramId: string;
  username: string | null;
  accountType: string | null;
  graphVersion: string | null;
  /** The last four characters of the stored token; the token itself never leaves the API. */
  accessTokenHint: string | null;
  tokenExpiresAt: string | null;
  /** Set once `subscribed_apps` succeeded; null means Meta is not delivering. */
  webhookSubscribedAt: string | null;
  /** Deliveries seen on `channel_accounts`, so "live" has a number behind it. */
  eventCount: number;
  status: string | null;
}

/**
 * The GET handshake, as a deployment fact.
 *
 * `lastAttemptOk: false` with a hint is the whole diagnosis for a 403 on Meta's
 * side: Meta is still calling with an older token than the one below.
 */
export interface WebhookFacts {
  verifiedAt: string | null;
  lastAttemptAt: string | null;
  lastAttemptHint: string | null;
  lastAttemptOk: boolean | null;
}

export interface ConnectionPayload {
  account: InstagramAccount | null;
  stage: ConnectionStage;
  callbackUrl: string | null;
  webhook: WebhookFacts;
}

export interface StatusPayload {
  state: ConnectionState;
  reason: string | null;
  number: {
    instagramId: string;
    username: string | null;
    display: string | null;
    /** True once Meta has proven the endpoint, or has delivered an event. */
    receiving: boolean;
    tokenExpiresAt: string | null;
  } | null;
}

/** What the operator needs to paste into Meta's panel, plus the app id. */
export interface ConfigPayload {
  enabled: boolean;
  appId: string | null;
  /** Whether the secret is set. The value itself never leaves the API. */
  appSecretSet: boolean;
  /** Present once Unified Login is configured; the screen names it when absent. */
  configId: string | null;
  redirectUri: string | null;
  graphVersion: string;
  verifyToken: string | null;
}

export interface QueuePayload {
  pending: number;
  oldestRunAt: string | null;
}

export function fetchConnection(): Promise<ConnectionPayload> {
  return request<ConnectionPayload>("/v1/instagram/connection", { method: "GET" });
}

export function fetchStatus(): Promise<StatusPayload> {
  return request<StatusPayload>("/v1/instagram/status", { method: "GET" });
}

export function fetchConfig(): Promise<ConfigPayload> {
  return request<ConfigPayload>("/v1/instagram/config", { method: "GET" });
}

export function fetchQueue(): Promise<QueuePayload> {
  return request<QueuePayload>("/v1/instagram/queue", { method: "GET" });
}

/** The consent screen's URL, signed with the caller's workspace. */
export function startConnect(): Promise<{ url: string }> {
  return request<{ url: string }>("/v1/instagram/connect", { method: "GET" });
}

/** Re-runs `subscribed_apps` without a second consent screen. */
export function repair(): Promise<{ repaired: boolean }> {
  return request<{ repaired: boolean }>("/v1/instagram/connection/repair", {
    method: "POST",
  });
}

/** One live read of `me`; writes the verdict the screen then shows. */
export function check(): Promise<{ state: ConnectionState; reason: string | null }> {
  return request("/v1/instagram/check", { method: "POST" });
}

/** A disconnect: credentials are erased, the chat history is kept. */
export function disconnect(): Promise<{ removed: boolean }> {
  return request<{ removed: boolean }>("/v1/instagram/connection", {
    method: "DELETE",
  });
}