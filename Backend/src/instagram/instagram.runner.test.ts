import assert from "node:assert/strict";
import { test } from "node:test";

import { InstagramRunner } from "./instagram.runner";

test("one due account is queued once, keyed by account and day", async () => {
  const enqueued: Record<string, unknown>[] = [];

  const prisma = {
    instagramAccount: {
      findMany: async () => [
        { id: "ig-1", account: { workspaceId: "ws-1" } },
      ],
    },
  };

  const jobs = {
    enqueue: async (input: Record<string, unknown>) => void enqueued.push(input),
  };

  const runner = new InstagramRunner(
    prisma as never,
    jobs as never,
    { get: () => 7 } as never,
  );

  await runner.tick();

  assert.equal(enqueued.length, 1);
  assert.equal(enqueued[0].kind, "TOKEN_REFRESH");
  assert.equal(enqueued[0].channelAccountId, "ig-1");
  assert.equal(enqueued[0].workspaceId, "ws-1");
  assert.match(String(enqueued[0].dedupeKey), /^token_ig-1_\d{4}-\d{2}-\d{2}$/);
});