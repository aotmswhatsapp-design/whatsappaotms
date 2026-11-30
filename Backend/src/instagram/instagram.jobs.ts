import { Injectable, Logger } from "@nestjs/common";

import type { ClaimedJob } from "./channel-jobs.service";
import { InstagramDelivery } from "./instagram.delivery";

/**
 * What each job kind does. The queue knows how to claim and retry; it does not
 * know what a comment is.
 */
@Injectable()
export class InstagramJobs {
  private readonly logger = new Logger(InstagramJobs.name);

  constructor(private readonly delivery: InstagramDelivery) {}

  async handle(job: ClaimedJob): Promise<void> {
    if (job.kind === "MESSAGE" || job.kind === "POSTBACK") {
      await this.delivery.deliver(job);
      return;
    }

    // COMMENT is phase 3. It is queued from phase 1 so the automation list has
    // history to show on the day it ships, and recorded as untouched here.
    this.logger.log(`Comment job ${job.id} left for phase 3.`);
  }
}