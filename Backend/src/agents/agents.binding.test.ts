import assert from "node:assert/strict";
import { test } from "node:test";

import { AgentsService } from "./agents.service";
import { CLAIMS, FakeWorkspaces } from "./testing/fakes";

/**
 * Only the calls `create` makes. The rest of the service is out of scope here,
 * and a stub that answers everything would hide which path was taken.
 */
function build(options: { account?: unknown } = {}) {
  const created: any[] = [];

  const prisma = {
    channelAccount: {
      findFirst: async () => options.account ?? null,
    },
    whatsAppAccount: {
      findFirst: async () => {
        throw new Error(
          "the WhatsApp default must not be read when an account is named",
        );
      },
    },
    agent: {
      create: async (args: any) => {
        created.push(args);

        return {
          id: "agent-new",
          channelAccountId: args.data.channelAccountId,
          name: args.data.name,
          description: null,
          systemPrompt: args.data.systemPrompt,
          maxReplyChars: args.data.maxReplyChars,
          escalateKeywords: [],
          isActive: false,
          createdAt: new Date(0),
          _count: { sources: 0 },
        };
      },
    },
  };

  const service = new AgentsService(
    prisma as never,
    new FakeWorkspaces() as never,
    {} as never,
    {} as never,
    {} as never,
    // The flow store: this suite never asks a question, so it is never read.
    {} as never,
  );

  return { service, created };
}

test("an agent can be pointed at an Instagram account", async () => {
  const { service, created } = build({
    account: { id: "acct-ig", whatsapp: null, instagram: { status: "CONNECTED" } },
  });

  const { agent } = await service.create(CLAIMS, {
    name: "Orders",
    channelAccountId: "acct-ig",
  });

  // The binding is the whole point: routing reads `channelAccountId`, so an
  // agent left on the WhatsApp account would never see an Instagram thread.
  assert.equal(agent.channelAccountId, "acct-ig");
  assert.equal(created[0]?.data.channelAccountId, "acct-ig");
});

test("an account belonging to another workspace is refused, not created", async () => {
  const { service, created } = build({ account: null });

  await assert.rejects(
    service.create(CLAIMS, { name: "Orders", channelAccountId: "acct-elsewhere" }),
    (error: { getStatus?: () => number }) => error.getStatus?.() === 404,
  );

  assert.equal(created.length, 0);
});

test("an account that was disconnected cannot have an agent pointed at it", async () => {
  const { service, created } = build({
    account: {
      id: "acct-ig",
      whatsapp: null,
      instagram: { status: "DISCONNECTED" },
    },
  });

  await assert.rejects(
    service.create(CLAIMS, { name: "Orders", channelAccountId: "acct-ig" }),
    (error: { getStatus?: () => number }) => error.getStatus?.() === 409,
  );

  assert.equal(created.length, 0);
});