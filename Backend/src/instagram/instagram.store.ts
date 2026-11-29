import { Injectable } from "@nestjs/common";

import type { StoredInbound } from "../inbox/inbox.store";
import { PrismaService } from "../prisma/prisma.service";
import type { MessageEvent, PostbackEvent } from "./instagram.webhook";

/** The two columns every write here needs, and nothing else. */
export interface StoreAccount {
  id: string;
  workspaceId: string;
  externalId: string;
}

/**
 * Instagram traffic written as ordinary inbox rows.
 *
 * Deliberately not a `$transaction`: the runtime URL goes through Supabase's
 * transaction pooler, where Prisma's interactive transactions are unreliable.
 * Every write is individually idempotent instead — `wamid` is unique, and the
 * two upserts key on natural identity — so a retried delivery converges.
 *
 * The contact's `waId` is the IGSID. It cannot collide with a phone number:
 * an IGSID is 16 to 17 digits and E.164 allows at most 15.
 */
@Injectable()
export class InstagramStore {
  constructor(private readonly prisma: PrismaService) {}

  async recordMessage(
    account: StoreAccount,
    event: MessageEvent,
    username: string | null,
    at: Date,
  ): Promise<StoredInbound[]> {
    return this.record(account, {
      waId: event.senderId,
      username,
      at,
      wamid: event.mid,
      body: event.text,
      kind: "TEXT",
      payload: null,
    });
  }

  async recordPostback(
    account: StoreAccount,
    event: PostbackEvent,
    username: string | null,
    at: Date,
  ): Promise<StoredInbound[]> {
    return this.record(account, {
      waId: event.userId,
      username,
      at,
      wamid: event.mid,
      body: event.payload,
      kind: "BUTTON",
      payload: { payload: event.payload },
    });
  }

  private async record(
    account: StoreAccount,
    input: {
      waId: string;
      username: string | null;
      at: Date;
      wamid: string | null;
      body: string;
      kind: "TEXT" | "BUTTON";
      payload: { payload: string } | null;
    },
  ): Promise<StoredInbound[]> {
    // Read before write: a redelivered mid must change nothing at all, not just
    // skip the insert. `wamid` is unique, so this is the same check the
    // database would make — but doing it first keeps the unread counter honest.
    if (input.wamid) {
      const seen = await this.prisma.message.findUnique({
        where: { wamid: input.wamid },
        select: { id: true },
      });

      if (seen) return [];
    }

    const contact = await this.prisma.contact.upsert({
      where: { workspaceId_waId: { workspaceId: account.workspaceId, waId: input.waId } },
      create: {
        workspaceId: account.workspaceId,
        waId: input.waId,
        handle: input.username,
        lastSeenAt: input.at,
      },
      update: {
        lastSeenAt: input.at,
        ...(input.username ? { handle: input.username } : {}),
      },
      select: { id: true },
    });

    const conversation = await this.prisma.conversation.upsert({
      where: { accountId_contactId: { accountId: account.id, contactId: contact.id } },
      create: { workspaceId: account.workspaceId, accountId: account.id, contactId: contact.id },
      update: {},
      select: { id: true },
    });

    const message = await this.prisma.message.create({
      data: {
        workspaceId: account.workspaceId,
        conversationId: conversation.id,
        direction: "INBOUND",
        kind: input.kind,
        status: "DELIVERED",
        wamid: input.wamid,
        body: input.body,
        ...(input.payload ? { payload: input.payload } : {}),
      },
      select: { id: true },
    });

    await this.prisma.conversation.update({
      where: { id: conversation.id },
      data: {
        lastInboundAt: input.at,
        lastMessageAt: input.at,
        lastMessagePreview: input.body.slice(0, 120),
        unreadCount: { increment: 1 },
      },
    });

    return [
      {
        conversationId: conversation.id,
        messageId: message.id,
        kind: input.kind,
        body: input.body,
      },
    ];
  }
}