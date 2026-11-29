import {
  Controller,
  Get,
  Headers,
  HttpCode,
  Post,
  Query,
  Req,
  Res,
  type RawBodyRequest,
} from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { SkipThrottle } from "@nestjs/throttler";
import type { Prisma } from "@prisma/client";
import type { Request, Response } from "express";

import { PrismaService } from "../prisma/prisma.service";
import { ChannelJobsService } from "./channel-jobs.service";
import { InstagramEvents } from "./instagram.events";
import { verifySignature } from "./instagram.signature";
import {
  objectIsInstagram,
  parseCommentEvents,
  parseMessageEvents,
  parsePostbackEvents,
} from "./instagram.webhook";

function first(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (Array.isArray(value) && typeof value[0] === "string") return value[0];
  return undefined;
}

/**
 * Meta's side of the connection: no bearer token, no session, no CSRF.
 *
 * Throttling is skipped because the bucket is per-IP and Meta's egress is a
 * handful of addresses serving every customer.
 */
@Controller("v1/instagram/webhook")
@SkipThrottle()
export class InstagramWebhookController {
  constructor(
    private readonly events: InstagramEvents,
    private readonly jobs: ChannelJobsService,
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
  ) {}

  @Get()
  async verify(
    @Query() query: Record<string, unknown>,
    @Res() res: Response,
  ): Promise<void> {
    const outcome = await this.events.handshake({
      mode: first(query["hub.mode"]),
      token: first(query["hub.verify_token"]),
      challenge: first(query["hub.challenge"]),
      expected: this.config.get<string>("INSTAGRAM_WEBHOOK_VERIFY_TOKEN"),
    });

    if (!outcome.ok) {
      res.status(403).type("text/plain").send("Verification failed.");
      return;
    }

    res.setHeader("Cache-Control", "no-store");
    res.status(200).type("text/plain").send(outcome.challenge);
  }

  @Post()
  @HttpCode(200)
  async receive(
    @Req() req: RawBodyRequest<Request>,
    @Headers("x-hub-signature-256") signature: string | undefined,
    @Res() res: Response,
  ): Promise<void> {
    const raw = req.rawBody?.toString("utf8") ?? "";
    const secrets = [
      this.config.get<string>("INSTAGRAM_APP_SECRET"),
      this.config.get<string>("FACEBOOK_APP_SECRET"),
    ];

    if (!verifySignature(raw, signature, secrets)) {
      await this.events.record({
        field: "unverified",
        payload: { reason: "signature" },
      });
      res.status(401).type("text/plain").send("Invalid signature.");
      return;
    }

    let body: Record<string, unknown>;

    try {
      body = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      // The signature was good, so this is our bug, not Meta's — but a 500 only
      // earns a retry of the same unparseable body. Answer and record it.
      await this.events.record({ field: "unparseable", payload: { reason: "json" } });
      res.status(200).type("text/plain").send("EVENT_RECEIVED");
      return;
    }

    if (!objectIsInstagram(body)) {
      await this.events.record({
        field: String(body.object ?? "unknown"),
        payload: { reason: "object" },
      });
      res.status(200).type("text/plain").send("EVENT_RECEIVED");
      return;
    }

    const comments = parseCommentEvents(body);
    const messages = parseMessageEvents(body);
    const postbacks = parsePostbackEvents(body);

    // One lookup per entry id, not per event: a batch of ten DMs from one
    // account is one read.
    const resolved = new Map<string, { id: string; workspaceId: string } | null>();

    const accountFor = async (
      igId: string,
    ): Promise<{ id: string; workspaceId: string } | null> => {
      const cached = resolved.get(igId);

      if (cached !== undefined) return cached;

      const row = await this.prisma.channelAccount.findUnique({
        where: { channel_externalId: { channel: "INSTAGRAM", externalId: igId } },
        select: { id: true, workspaceId: true },
      });

      resolved.set(igId, row);

      return row;
    };

    for (const entryId of new Set([
      ...comments.map((event) => event.igId),
      ...messages.map((event) => event.igId),
      ...postbacks.map((event) => event.igId),
    ])) {
      const account = await accountFor(entryId);

      if (!account) {
        // A delivery naming an account nobody connected is the one failure that
        // is invisible everywhere else: no thread, no job, no error.
        await this.events.record({ field: "unknown-account", payload: { entryId } });
        continue;
      }

      await this.prisma.channelAccount.update({
        where: { id: account.id },
        data: { lastEventAt: new Date(), eventCount: { increment: 1 } },
      });
    }

    for (const event of messages) {
      const account = await accountFor(event.igId);

      if (!account) continue;

      await this.jobs.enqueue({
        workspaceId: account.workspaceId,
        channelAccountId: account.id,
        kind: "MESSAGE",
        // base64url because real mids contain ":", and substituting characters
        // would let two mids collapse onto one key and silently drop a reply.
        dedupeKey: `message_${account.id}_${Buffer.from(event.mid).toString("base64url")}`,
        payload: { event, username: null } as unknown as Prisma.InputJsonValue,
      });
    }

    for (const event of postbacks) {
      const account = await accountFor(event.igId);

      if (!account) continue;

      await this.jobs.enqueue({
        workspaceId: account.workspaceId,
        channelAccountId: account.id,
        kind: "POSTBACK",
        // Colons stripped rather than base64-encoded, so a key is still
        // readable in the table. A postback without a mid falls back to the
        // clock: dropping a real tap to keep the key tidy is the worse trade.
        dedupeKey: `postback_${account.id}_${event.userId}_${
          event.mid ? event.mid.replace(/[:]/g, "") : `t${Date.now()}`
        }`,
        payload: { event, username: null } as unknown as Prisma.InputJsonValue,
      });
    }

    for (const event of comments) {
      const account = await accountFor(event.igId);

      if (!account) continue;

      await this.jobs.enqueue({
        workspaceId: account.workspaceId,
        channelAccountId: account.id,
        kind: "COMMENT",
        dedupeKey: `comment_${account.id}_${event.commentId}`,
        payload: { event } as unknown as Prisma.InputJsonValue,
      });
    }

    res.status(200).type("text/plain").send("EVENT_RECEIVED");
  }
}