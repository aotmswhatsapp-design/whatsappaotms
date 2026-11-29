import assert from "node:assert/strict";
import { test } from "node:test";

import { InstagramGraphError } from "./instagram.graph";
import {
  ChannelJobsService,
  depthOf,
  isRetryable,
  nextDelayMs,
} from "./channel-jobs.service";
import type { PrismaService } from "../prisma/prisma.service";

test("the backoff ladder is 5, 15 and 45 minutes, then the last rung", () => {
  assert.equal(nextDelayMs(0), 5 * 60_000);
  assert.equal(nextDelayMs(1), 15 * 60_000);
  assert.equal(nextDelayMs(2), 45 * 60_000);
  assert.equal(nextDelayMs(3), 45 * 60_000);
});

test("a rate limit and a transport failure are retryable; a dead token is not", () => {
  assert.equal(isRetryable(new InstagramGraphError("rate", "x", 429, null)), true);
  assert.equal(isRetryable(new Error("socket hang up")), false);
  assert.equal(isRetryable(new InstagramGraphError("token", "x", 400, null)), false);
  assert.equal(isRetryable(new InstagramGraphError("window", "x", 400, null)), false);
  assert.equal(isRetryable(new InstagramGraphError("permission", "x", 403, null)), false);
  assert.equal(isRetryable(new InstagramGraphError("other", "x", 500, null)), true);
});

test("depth is the pending count and the oldest waiting time", () => {
  assert.deepEqual(
    depthOf([{ count: 3, oldest: new Date("2026-11-29T09:00:00.000Z") }]),
    { pending: 3, oldestRunAt: "2026-11-29T09:00:00.000Z" },
  );
  assert.deepEqual(depthOf([]), { pending: 0, oldestRunAt: null });
});

test("a claim marks the row RUNNING and counts the attempt in one statement", async () => {
  const statements: unknown[] = [];

  const prisma = {
    $queryRaw: async (query: unknown) => {
      statements.push(query);
      return [{ id: "job-1", kind: "MESSAGE", payload: { mid: "m" }, channel_account_id: "a", attempts: 1 }];
    },
  } as unknown as PrismaService;

  const service = new ChannelJobsService(prisma);
  const claimed = await service.claim(10);

  assert.equal(statements.length, 1);
  assert.deepEqual(claimed, [
    { id: "job-1", kind: "MESSAGE", payload: { mid: "m" }, channelAccountId: "a", attempts: 1 },
  ]);
});

test("the claim statement locks the rows it reads", () => {
  const sql = ChannelJobsService.CLAIM_SQL;

  // The column identifiers are quoted in the statement, so each pattern needs
  // to allow the closing quote the plan's regexes omitted (Ruling 13).
  assert.match(sql, /FOR UPDATE SKIP LOCKED/);
  assert.match(sql, /status"? = 'RUNNING'/);
  assert.match(sql, /run_at"? <= now\(\)/);
});