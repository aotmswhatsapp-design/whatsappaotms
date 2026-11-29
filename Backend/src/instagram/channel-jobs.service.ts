import { Injectable, Logger } from "@nestjs/common";
import { Prisma, type ChannelJobKind } from "@prisma/client";

import { PrismaService } from "../prisma/prisma.service";
import { InstagramGraphError } from "./instagram.graph";

export interface ClaimedJob {
  id: string;
  kind: ChannelJobKind;
  payload: Record<string, unknown>;
  channelAccountId: string;
  attempts: number;
}

/**
 * One statement, so two API instances interleave instead of claiming the same
 * job. `SKIP LOCKED` is the whole reason this is safe without Redis.
 */
const CLAIM_SQL = `
UPDATE "channel_jobs"
SET "status" = 'RUNNING', "locked_at" = now(), "attempts" = "attempts" + 1, "updated_at" = now()
WHERE "id" IN (
  SELECT "id" FROM "channel_jobs"
  WHERE "status" = 'PENDING' AND "run_at" <= now()
  ORDER BY "run_at"
  LIMIT $1
  FOR UPDATE SKIP LOCKED
)
RETURNING "id", "kind", "payload", "channel_account_id", "attempts"
`;

/** A job stuck in RUNNING for longer than this was interrupted, not slow. */
const REAP_AFTER_MS = 5 * 60 * 1000;

const BACKOFF_MINUTES = [5, 15, 45];

export function nextDelayMs(attempts: number): number {
  const minutes = BACKOFF_MINUTES[Math.min(attempts, BACKOFF_MINUTES.length - 1)];

  return minutes * 60_000;
}

/**
 * A retry only helps when trying again could succeed. A dead token or a closed
 * window cannot, and retrying them delays the banner that tells the owner what
 * to do.
 */
export function isRetryable(error: unknown): boolean {
  if (error instanceof InstagramGraphError) {
    return error.kind === "rate" || (error.kind === "other" && error.status >= 500);
  }

  return false;
}

export function depthOf(rows: { count: bigint | number; oldest: Date | null }[]): {
  pending: number;
  oldestRunAt: string | null;
} {
  const row = rows[0];

  return {
    pending: row ? Number(row.count) : 0,
    oldestRunAt: row?.oldest?.toISOString() ?? null,
  };
}

@Injectable()
export class ChannelJobsService {
  static readonly CLAIM_SQL = CLAIM_SQL;

  private readonly logger = new Logger(ChannelJobsService.name);

  constructor(private readonly prisma: PrismaService) {}

  /**
   * `skipDuplicates` is what makes a redelivered webhook a no-op: the dedupe
   * key is derived from Meta's own ids, so the same comment cannot queue two
   * replies.
   */
  async enqueue(input: {
    workspaceId: string;
    channelAccountId: string;
    kind: ChannelJobKind;
    dedupeKey: string;
    payload: Prisma.InputJsonValue;
    runAt?: Date;
  }): Promise<void> {
    await this.prisma.channelJob.createMany({
      data: [
        {
          workspaceId: input.workspaceId,
          channelAccountId: input.channelAccountId,
          kind: input.kind,
          dedupeKey: input.dedupeKey,
          payload: input.payload,
          ...(input.runAt ? { runAt: input.runAt } : {}),
        },
      ],
      skipDuplicates: true,
    });
  }

  async claim(limit = 10): Promise<ClaimedJob[]> {
    // The LIMIT is spliced as a literal because the statement is already raw;
    // clamping keeps that splice numeric whatever a caller passes.
    const take = Number.isFinite(limit) ? Math.max(1, Math.min(100, Math.trunc(limit))) : 10;

    const rows = await this.prisma.$queryRaw<
      {
        id: string;
        kind: ChannelJobKind;
        payload: Record<string, unknown>;
        channel_account_id: string;
        attempts: number;
      }[]
    >(Prisma.raw(`${CLAIM_SQL.replace("$1", String(take))}`));

    return rows.map((row) => ({
      id: row.id,
      kind: row.kind,
      payload: row.payload,
      channelAccountId: row.channel_account_id,
      attempts: row.attempts,
    }));
  }

  async finish(id: string): Promise<void> {
    await this.prisma.channelJob.update({
      where: { id },
      data: { status: "DONE", lockedAt: null, lastError: null },
    });
  }

  async fail(id: string, message: string): Promise<void> {
    await this.prisma.channelJob.update({
      where: { id },
      data: { status: "FAILED", lockedAt: null, lastError: message.slice(0, 500) },
    });
  }

  /** Back to PENDING with the next rung's delay. */
  async retry(id: string, attempts: number, message: string): Promise<void> {
    await this.prisma.channelJob.update({
      where: { id },
      data: {
        status: "PENDING",
        lockedAt: null,
        lastError: message.slice(0, 500),
        runAt: new Date(Date.now() + nextDelayMs(attempts)),
      },
    });
  }

  /** Rows a crashed process left RUNNING go back to PENDING. */
  async release(): Promise<number> {
    const result = await this.prisma.channelJob.updateMany({
      where: { status: "RUNNING", lockedAt: { lt: new Date(Date.now() - REAP_AFTER_MS) } },
      data: { status: "PENDING", lockedAt: null },
    });

    if (result.count > 0) {
      this.logger.warn(`Released ${result.count} stuck Instagram job(s).`);
    }

    return result.count;
  }

  async depth(): Promise<{ pending: number; oldestRunAt: string | null }> {
    const rows = await this.prisma.$queryRaw<{ count: bigint; oldest: Date | null }[]>(
      Prisma.sql`SELECT count(*)::bigint AS "count", min("run_at") AS "oldest"
                 FROM "channel_jobs" WHERE "status" = 'PENDING' AND "run_at" <= now()`,
    );

    return depthOf(rows);
  }
}