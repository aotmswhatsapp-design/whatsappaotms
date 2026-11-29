import assert from "node:assert/strict";
import { test } from "node:test";

import type { PrismaService } from "../prisma/prisma.service";
import { InstagramStore } from "./instagram.store";

const account = { id: "acct-1", workspaceId: "ws-1", externalId: "ig-1" };
const at = new Date("2026-11-29T10:00:00.000Z");

function store(options: { messageExists?: boolean } = {}) {
  const calls = {
    contactUpsert: [] as unknown[],
    conversationUpsert: [] as unknown[],
    messageCreate: [] as unknown[],
    conversationUpdate: [] as unknown[],
  };

  const prisma = {
    contact: {
      upsert: async (args: unknown) => {
        calls.contactUpsert.push(args);
        return { id: "contact-1" };
      },
    },
    conversation: {
      upsert: async (args: unknown) => {
        calls.conversationUpsert.push(args);
        return { id: "conv-1" };
      },
      update: async (args: unknown) => {
        calls.conversationUpdate.push(args);
        return {};
      },
    },
    message: {
      findUnique: async () => (options.messageExists ? { id: "msg-existing" } : null),
      create: async (args: unknown) => {
        calls.messageCreate.push(args);
        return { id: "msg-1" };
      },
    },
  } as unknown as PrismaService;

  return { store: new InstagramStore(prisma), calls };
}

test("an inbound DM stores a Contact, a Conversation and one Message", async () => {
  const { store: subject, calls } = store();

  const stored = await subject.recordMessage(
    account,
    { igId: "ig-1", mid: "mid-1", text: "do you deliver?", senderId: "igsid-9" },
    "ada",
    at,
  );

  assert.equal(calls.contactUpsert.length, 1);
  assert.deepEqual(stored, [
    { conversationId: "conv-1", messageId: "msg-1", kind: "TEXT", body: "do you deliver?" },
  ]);

  const create = calls.messageCreate[0] as { data: Record<string, unknown> };
  assert.equal(create.data.wamid, "mid-1");
  assert.equal(create.data.direction, "INBOUND");
  assert.equal(create.data.kind, "TEXT");
  assert.equal(create.data.status, "DELIVERED");
});

test("the same mid stores nothing the second time", async () => {
  const { store: subject, calls } = store({ messageExists: true });

  const stored = await subject.recordMessage(
    account,
    { igId: "ig-1", mid: "mid-1", text: "again", senderId: "igsid-9" },
    null,
    at,
  );

  assert.deepEqual(stored, []);
  assert.equal(calls.messageCreate.length, 0);
  assert.equal(calls.conversationUpdate.length, 0);
});

test("only an inbound message advances lastInboundAt", async () => {
  const { store: subject, calls } = store();

  await subject.recordMessage(
    account,
    { igId: "ig-1", mid: "mid-2", text: "hi", senderId: "igsid-9" },
    null,
    at,
  );

  const update = calls.conversationUpdate[0] as { data: Record<string, unknown> };
  assert.deepEqual(update.data.lastInboundAt, at);
  // `assert.equal` is `strictEqual` here, which compares object identity — it
  // can never pass against a freshly built `{ increment: 1 }`.
  assert.deepEqual(update.data.unreadCount, { increment: 1 });
});

test("a postback is a BUTTON row and still opens the window", async () => {
  const { store: subject, calls } = store();

  const stored = await subject.recordPostback(
    account,
    { igId: "ig-1", userId: "igsid-9", payload: "GET_LINK", mid: "pb-1" },
    null,
    at,
  );

  assert.deepEqual(stored, [
    { conversationId: "conv-1", messageId: "msg-1", kind: "BUTTON", body: "GET_LINK" },
  ]);

  const create = calls.messageCreate[0] as { data: Record<string, unknown> };
  assert.equal(create.data.kind, "BUTTON");
  assert.equal(create.data.wamid, "pb-1");
  assert.deepEqual(create.data.payload, { payload: "GET_LINK" });
});