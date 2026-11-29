import { Injectable, Logger } from "@nestjs/common";

import { PrismaService } from "../prisma/prisma.service";
import type { EventPayload } from "./instagram.webhook";

/**
 * The debugging surface for deliveries, and the handshake facts.
 *
 * A delivery that resolved to no account is recorded rather than discarded:
 * the WhatsApp webhook learned this the hard way, when an event naming only the
 * WABA was dropped in silence and the feature looked unimplemented.
 */
@Injectable()
export class InstagramEvents {
  private readonly logger = new Logger(InstagramEvents.name);

  constructor(private readonly prisma: PrismaService) {}

  async record(input: {
    field: string;
    payload: EventPayload;
    channelAccountId?: string | null;
    workspaceId?: string | null;
  }): Promise<void> {
    try {
      await this.prisma.instagramEvent.create({
        data: {
          field: input.field,
          payload: input.payload,
          channelAccountId: input.channelAccountId ?? null,
          workspaceId: input.workspaceId ?? null,
        },
      });
    } catch (error) {
      // A diagnostic row must never turn a 200 into a 500: Meta would retry a
      // delivery that already succeeded for every other purpose.
      this.logger.error(
        `Could not record an Instagram event: ${
          error instanceof Error ? error.message : "unknown failure"
        }`,
      );
    }
  }

  async mark(input: {
    id: string;
    status: "FORWARDED" | "IGNORED" | "FAILED";
    reason?: string | null;
  }): Promise<void> {
    await this.prisma.instagramEvent.update({
      where: { id: input.id },
      data: { status: input.status, reason: input.reason ?? null },
    });
  }

  /**
   * Meta's GET handshake. The presented token is compared with the configured
   * one; either way the attempt is stamped, because "Meta never called" and
   * "Meta called with an older token" look identical if all we store is a
   * success timestamp.
   */
  async handshake(input: {
    mode: string | undefined;
    token: string | undefined;
    challenge: string | undefined;
    expected: string | undefined;
  }): Promise<{ ok: boolean; challenge: string }> {
    const ok =
      input.mode === "subscribe" &&
      Boolean(input.challenge) &&
      Boolean(input.expected) &&
      input.token === input.expected;

    await this.prisma.webhookHandshake.upsert({
      where: { channel: "INSTAGRAM" },
      create: {
        channel: "INSTAGRAM",
        verifiedAt: ok ? new Date() : null,
        lastAttemptAt: new Date(),
        lastAttemptHint: input.token ? `••••${input.token.slice(-4)}` : null,
        lastAttemptOk: ok,
      },
      update: {
        ...(ok ? { verifiedAt: new Date() } : {}),
        lastAttemptAt: new Date(),
        lastAttemptHint: input.token ? `••••${input.token.slice(-4)}` : null,
        lastAttemptOk: ok,
      },
    });

    return { ok, challenge: input.challenge ?? "" };
  }

  async facts(): Promise<{
    verifiedAt: string | null;
    lastAttemptAt: string | null;
    lastAttemptHint: string | null;
    lastAttemptOk: boolean | null;
  }> {
    const row = await this.prisma.webhookHandshake.findUnique({
      where: { channel: "INSTAGRAM" },
    });

    return {
      verifiedAt: row?.verifiedAt?.toISOString() ?? null,
      lastAttemptAt: row?.lastAttemptAt?.toISOString() ?? null,
      lastAttemptHint: row?.lastAttemptHint ?? null,
      lastAttemptOk: row?.lastAttemptOk ?? null,
    };
  }
}