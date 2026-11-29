import { Injectable, Logger } from "@nestjs/common";

import { SecretBox } from "../common/crypto/secret-box";
import { PrismaService } from "../prisma/prisma.service";
import type { ClaimedJob } from "./channel-jobs.service";
import { InstagramDelivery } from "./instagram.delivery";
import { InstagramGraph } from "./instagram.graph";

/**
 * What each job kind does. The queue knows how to claim and retry; it does not
 * know what a comment is.
 */
@Injectable()
export class InstagramJobs {
  private readonly logger = new Logger(InstagramJobs.name);

  constructor(
    private readonly delivery: InstagramDelivery,
    private readonly graph: InstagramGraph,
    private readonly prisma: PrismaService,
    private readonly box: SecretBox,
  ) {}

  async handle(job: ClaimedJob): Promise<void> {
    if (job.kind === "MESSAGE" || job.kind === "POSTBACK") {
      await this.delivery.deliver(job);
      return;
    }

    if (job.kind === "TOKEN_REFRESH") {
      await this.refreshToken(job);
      return;
    }

    // COMMENT is phase 3. It is queued from phase 1 so the automation list has
    // history to show on the day it ships, and recorded as untouched here.
    this.logger.log(`Comment job ${job.id} left for phase 3.`);
  }

  /**
   * Meta's long-lived token lasts 60 days and nothing renews it on its own, so
   * a lapsed token takes the channel offline with no code change. A rejected
   * refresh is `kind: "token"`, which the queue treats as permanent — retrying
   * a revoked grant only delays the owner seeing the error state.
   */
  private async refreshToken(job: ClaimedJob): Promise<void> {
    const account = await this.prisma.channelAccount.findUnique({
      where: { id: job.channelAccountId },
      select: {
        id: true,
        instagram: { select: { accessTokenCipher: true } },
      },
    });

    if (!account?.instagram?.accessTokenCipher) {
      // A disconnected account keeps its row so its threads stay readable, but
      // it has no credential left to exchange.
      this.logger.warn(`Job ${job.id} names an account with no token.`);
      return;
    }

    const refreshed = await this.graph.refresh(
      this.box.open(account.instagram.accessTokenCipher),
    );

    await this.prisma.instagramAccount.update({
      where: { id: account.id },
      data: {
        accessTokenCipher: this.box.seal(refreshed.accessToken),
        tokenExpiresAt: new Date(Date.now() + refreshed.expiresIn * 1000),
        status: "CONNECTED",
        statusReason: null,
      },
    });

    this.logger.log(`Refreshed the Instagram token for ${account.id}.`);
  }
}