import assert from "node:assert/strict";
import { test } from "node:test";

import { InstagramDelivery } from "./instagram.delivery";

const job = {
  id: "job-1",
  kind: "MESSAGE" as const,
  attempts: 1,
  channelAccountId: "acct-1",
  payload: {
    event: { igId: "ig-1", mid: "mid-1", text: "price?", senderId: "igsid-9" },
    username: "ada",
  },
};

function build(overrides: { stored?: boolean } = {}) {
  const calls = { enqueued: 0, sent: 0 };

  const delivery = new InstagramDelivery(
    {
      recordMessage: async () => {
        if (overrides.stored === false) return [];
        return [{ conversationId: "conv-1", messageId: "msg-1", kind: "TEXT", body: "price?" }];
      },
      recordPostback: async () => [],
    } as never,
    {
      enqueue: async () => {
        calls.enqueued += 1;
        return 1;
      },
    } as never,
    {
      channelAccount: {
        findUnique: async () => ({ workspaceId: "ws-1", externalId: "ig-1" }),
      },
    } as never,
  );

  return { delivery, calls };
}

test("a stored DM hands the message to the existing agent intake", async () => {
  const { delivery, calls } = build();

  await delivery.deliver(job);

  assert.equal(calls.enqueued, 1);
});

test("a redelivered mid enqueues nothing", async () => {
  const { delivery, calls } = build({ stored: false });

  await delivery.deliver(job);

  assert.equal(calls.enqueued, 0);
});