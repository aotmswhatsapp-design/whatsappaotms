import {
  Injectable,
  Logger,
  type OnModuleDestroy,
  type OnModuleInit,
} from "@nestjs/common";
import { ConfigService } from "@nestjs/config";

import { PrismaService } from "../prisma/prisma.service";
import { ChannelJobsService } from "./channel-jobs.service";

/** One pass a day: the window is measured in days, so the hour does not matter. */
const TICK_MS = 24 * 60 * 60 * 1000;

/**
 * Queues the refresh that keeps a 60-day token alive.
 *
 * `setInterval` in the process is the whole scheduler, exactly as
 * `campaigns.runner.ts` has it, and for the same reason: the database holds the
 * state, so a process that died is a late refresh rather than a lost one. One
 * pass also runs at boot — a daily interval in a process that redeploys more
 * often than that would otherwise never fire. The timer is `unref`'d so a
 * one-shot script that boots the app can still exit.
 */
@Injectable()
export class InstagramRunner implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(InstagramRunner.name);
  private readonly windowDays: number;
  private timer: NodeJS.Timeout | null = null;
  private busy = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly jobs: ChannelJobsService,
    config: ConfigService,
  ) {
    this.windowDays = config.get<number>("INSTAGRAM_TOKEN_REFRESH_DAYS") ?? 7;
  }

  onModuleInit(): void {
    this.timer = setInterval(() => void this.tick(), TICK_MS);
    this.timer.unref();
    void this.tick();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** One pass. Never throws: a failed tick must not kill the interval. */
  async tick(): Promise<void> {
    if (this.busy) return;

    this.busy = true;

    try {
      const cutoff = new Date(
        Date.now() + this.windowDays * 24 * 60 * 60 * 1000,
      );

      const due = await this.prisma.instagramAccount.findMany({
        where: {
          // An expired token is included on purpose: a refresh that succeeds
          // heals the account, and one that fails is cheap and permanent.
          status: { in: ["CONNECTED", "TOKEN_EXPIRED"] },
          tokenExpiresAt: { not: null, lte: cutoff },
        },
        select: { id: true, account: { select: { workspaceId: true } } },
      });

      for (const row of due) {
        await this.jobs.enqueue({
          workspaceId: row.account.workspaceId,
          channelAccountId: row.id,
          kind: "TOKEN_REFRESH",
          // One per account per day. A second tick is a no-op; tomorrow's key
          // is fresh, so a refresh that failed is attempted again.
          dedupeKey: `token_${row.id}_${new Date().toISOString().slice(0, 10)}`,
          payload: {},
        });
      }
    } catch (error) {
      this.logger.error(`Instagram token tick failed: ${String(error)}`);
    } finally {
      this.busy = false;
    }
  }
}