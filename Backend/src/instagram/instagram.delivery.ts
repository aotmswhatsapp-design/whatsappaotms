import { Injectable, Logger } from "@nestjs/common";

import { ReplyIntake } from "../agents/reply.intake";
import { PrismaService } from "../prisma/prisma.service";
import type { ClaimedJob } from "./channel-jobs.service";
import { InstagramStore } from "./instagram.store";
import type { MessageEvent, PostbackEvent } from "./instagram.webhook";

/**
 * A stored inbound message, handed to the code that already answers WhatsApp.
 *
 * The one-line claim in the design holds because `ReplyIntake` resolves agents
 * by account id and `Agent.channelAccountId` now names a `ChannelAccount`:
 * nothing in the reply engine knows which channel it is answering on.
 */
@Injectable()
export class InstagramDelivery {
  private readonly logger = new Logger(InstagramDelivery.name);

  constructor(
    private readonly store: InstagramStore,
    private readonly intake: ReplyIntake,
    private readonly prisma: PrismaService,
  ) {}

  async deliver(job: ClaimedJob): Promise<void> {
    const account = await this.prisma.channelAccount.findUnique({
      where: { id: job.channelAccountId },
      select: { id: true, workspaceId: true, externalId: true },
    });

    if (!account) {
      this.logger.warn(`Job ${job.id} names an account that no longer exists.`);
      return;
    }

    const username = typeof job.payload.username === "string" ? job.payload.username : null;
    const at = new Date();
    const event = job.payload.event as MessageEvent | PostbackEvent;

    const stored =
      job.kind === "POSTBACK"
        ? await this.store.recordPostback(account, event as PostbackEvent, username, at)
        : await this.store.recordMessage(account, event as MessageEvent, username, at);

    if (stored.length === 0) return;

    // A failure here must not fail the job: the message is already visible in
    // the Inbox, and a retry cannot fix a failed enqueue.
    try {
      await this.intake.enqueue(
        { id: account.id, workspaceId: account.workspaceId },
        stored,
      );
    } catch (error) {
      this.logger.error(
        `Could not queue an AI reply for ${account.externalId}: ${
          error instanceof Error ? error.message : "unknown failure"
        }`,
      );
    }
  }
}