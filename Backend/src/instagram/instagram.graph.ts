import { Injectable, Logger } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";

import {
  MetaShapeError,
  MetaTransportError,
  type MetaErrorBody,
} from "../whatsapp/meta-graph";

const TIMEOUT_MS = 15_000;

/**
 * Meta's refusals, reduced to the five things a caller does differently.
 *
 * The spec names four classes; one class with a discriminant is the same four
 * outcomes with one `catch` site. `window` must be tested before the generic
 * `10`, because Meta reports "outside of allowed window" as code 10.
 */
export type InstagramErrorKind =
  | "window"
  | "token"
  | "rate"
  | "permission"
  | "other";

export class InstagramGraphError extends Error {
  constructor(
    readonly kind: InstagramErrorKind,
    message: string,
    readonly status: number,
    readonly body: MetaErrorBody | null,
  ) {
    super(message);
    this.name = "InstagramGraphError";
  }
}

export function classifyInstagramError(body: {
  message?: string;
  code?: number;
  error_subcode?: number;
}): InstagramErrorKind {
  const code = body.code;
  const text = body.message ?? "";

  if (code === 10 && (body.error_subcode === 2534022 || /outside of allowed window/i.test(text))) {
    return "window";
  }

  if (code === 190) return "token";
  if (code === 368 || code === 4 || code === 17) return "rate";
  if (code === 10 || code === 100 || code === 200) return "permission";

  return "other";
}

/** One Instagram account the tenant shared with the app. */
export interface InstagramAccountRef {
  id: string;
  username: string | null;
}

@Injectable()
export class InstagramGraph {
  private readonly logger = new Logger(InstagramGraph.name);
  private readonly baseUrl: string;
  private readonly graphVersion: string;
  private readonly appId: string | undefined;
  private readonly appSecret: string | undefined;

  constructor(config: ConfigService) {
    this.baseUrl =
      config.get<string>("INSTAGRAM_GRAPH_BASE_URL") ?? "https://graph.facebook.com";
    this.graphVersion = config.get<string>("META_GRAPH_VERSION") ?? "v23.0";
    this.appId = config.get<string>("INSTAGRAM_APP_ID");
    this.appSecret = config.get<string>("INSTAGRAM_APP_SECRET");
  }

  /**
   * `GET graph.facebook.com/{v}/oauth/access_token`.
   *
   * Unified Login returns a Business Integration System User Access Token and
   * no user id: the identity is resolved separately, in `accounts()`.
   */
  async exchangeCode(input: { code: string }): Promise<{ accessToken: string }> {
    const query = new URLSearchParams({
      client_id: this.appId ?? "",
      client_secret: this.appSecret ?? "",
      code: input.code,
    });

    const payload = await this.send(`${this.base()}/oauth/access_token?${query.toString()}`, {
      method: "GET",
    });

    if (typeof payload.access_token !== "string") {
      throw new MetaShapeError("The code exchange returned no access_token.");
    }

    return { accessToken: payload.access_token };
  }

  /**
   * The Instagram accounts the tenant shared.
   *
   * A system-user token's `/me` is the business integration system user, not an
   * Instagram account, so this is the only place the identity exists.
   */
  async accounts(token: string): Promise<InstagramAccountRef[]> {
    const payload = await this.send(
      `${this.base()}/me/assigned_instagram_accounts?fields=id,username`,
      { method: "GET", headers: { authorization: `Bearer ${token}` } },
    );

    const rows = Array.isArray(payload.data) ? payload.data : [];

    return rows
      .filter(
        (row): row is Record<string, unknown> =>
          typeof row === "object" && row !== null,
      )
      .map((row) => ({
        id: String(row.id ?? ""),
        username: typeof row.username === "string" ? row.username : null,
      }))
      .filter((row) => row.id !== "");
  }

  /** Without this call Meta delivers nothing, however right the URL is. */
  async subscribe(igId: string, token: string): Promise<void> {
    await this.send(
      `${this.base()}/${igId}/subscribed_apps?subscribed_fields=messages%2Ccomments`,
      { method: "POST", headers: { authorization: `Bearer ${token}` } },
    );
  }

  async unsubscribe(igId: string, token: string): Promise<void> {
    await this.send(`${this.base()}/${igId}/subscribed_apps`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${token}` },
    });
  }

  async sendText(
    igId: string,
    token: string,
    recipientId: string,
    text: string,
  ): Promise<{ mid: string | null }> {
    return this.sendMessage(igId, token, { id: recipientId }, text);
  }

  /** One per comment, within seven days. Meta enforces both. */
  async sendPrivateReply(
    igId: string,
    token: string,
    commentId: string,
    text: string,
  ): Promise<{ mid: string | null }> {
    return this.sendMessage(igId, token, { comment_id: commentId }, text);
  }

  private async sendMessage(
    igId: string,
    token: string,
    recipient: { id: string } | { comment_id: string },
    text: string,
  ): Promise<{ mid: string | null }> {
    const payload = await this.send(`${this.base()}/${igId}/messages`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ recipient, message: { text } }),
    });

    return { mid: typeof payload.message_id === "string" ? payload.message_id : null };
  }

  private base(): string {
    return `${this.baseUrl}/${this.graphVersion}`;
  }

  /** One place that turns a response into either data or a classified error. */
  private async send(url: string, init: RequestInit): Promise<Record<string, unknown>> {
    let response: Response;

    try {
      response = await fetch(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) });
    } catch (error) {
      throw new MetaTransportError(error instanceof Error ? error.message : "unknown");
    }

    const text = await response.text();
    let body: Record<string, unknown> = {};

    try {
      body = text ? (JSON.parse(text) as Record<string, unknown>) : {};
    } catch {
      throw new MetaShapeError(`Instagram answered ${response.status} with a non-JSON body.`);
    }

    if (!response.ok) {
      const error = (body.error ?? {}) as MetaErrorBody;
      const kind = classifyInstagramError({
        message: error.message,
        code: error.code,
        error_subcode: error.error_subcode,
      });

      this.logger.warn(
        `Instagram answered ${response.status} code ${error.code ?? "?"} subcode ${error.error_subcode ?? "?"} (${kind}).`,
      );

      throw new InstagramGraphError(
        kind,
        error.message || `Instagram answered HTTP ${response.status}.`,
        response.status,
        error,
      );
    }

    return body;
  }
}