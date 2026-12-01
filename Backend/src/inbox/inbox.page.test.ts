import assert from "node:assert/strict";
import { test } from "node:test";
import { BadRequestException } from "@nestjs/common";
import type { PrismaService } from "../prisma/prisma.service";
import type { WorkspacesService } from "../workspaces/workspaces.service";
import type { AuthClaims } from "../auth/auth.types";
import type { ListConversationsDto } from "./dto/list-conversations.dto";
import { afterAnchor, pageAnchor, pageCursor } from "./inbox.page";
import { InboxService } from "./inbox.service";

const at = new Date("2026-11-30T11:51:54.001Z");
const id = "3f1c0d2a-8b44-4c1e-9a51-2d6e8f0b7c13";

test("a cursor reads back as the position it was made from", () => {
  const anchor = pageAnchor(pageCursor(at, id));

  assert.ok(anchor);
  assert.equal(anchor.at.getTime(), at.getTime());
  assert.equal(anchor.id, id);
});

test("two rows sharing a millisecond get different cursors", () => {
  const other = "11111111-2222-4333-8444-555555555555";

  assert.notEqual(pageCursor(at, id), pageCursor(at, other));
});

test("a cursor the queue never issued is refused", () => {
  const refused = [
    "",
    "nonsense",
    // Right separator, no date in front of it.
    Buffer.from(`not-a-date|${id}`).toString("base64url"),
    // Right date, nothing to compare the id against.
    Buffer.from(`${at.toISOString()}|`).toString("base64url"),
  ];

  for (const cursor of refused) {
    assert.equal(pageAnchor(cursor), null, `accepted "${cursor}"`);
  }
});

test("the page after a cursor starts strictly below it", () => {
  // Both halves, because a timestamp is not unique: `lastMessageAt` alone
  // would drop every other thread that shares the boundary millisecond.
  assert.deepEqual(afterAnchor({ at, id }), {
    OR: [
      { lastMessageAt: { lt: at } },
      { lastMessageAt: at, id: { lt: id } },
    ],
  });
});

const row = {
  id: "c-1",
  status: "OPEN" as const,
  interest: "UNKNOWN" as const,
  interestScore: null,
  interestReason: null,
  interestAt: null,
  followUpTasks: [],
  contact: {
    id: "contact-1",
    waId: "919900000000",
    profileName: "Dosa",
    phoneDisplay: "+91 99000 00000",
  },
  assignedTo: null,
  agent: null,
  lastMessageAt: at,
  lastMessagePreview: "Two dosas please",
  lastInboundAt: null,
  unreadCount: 0,
  aiPausedAt: null,
  aiPauseReason: null,
};

/** A row as the queue would hand it back, newest first. */
function thread(n: number) {
  return {
    ...row,
    id: `c-${n}`,
    lastMessageAt: new Date(at.getTime() - n * 60_000),
  };
}

/**
 * The service reads its page from Prisma, so these tests answer with rows and
 * read back the arguments: what matters is that one row past the page is
 * asked for, and that the cursor is the page's own last row.
 */
function service(rows: ReturnType<typeof thread>[], role: "AGENT" | "MANAGER" = "MANAGER") {
  const calls: { where: unknown; take: number }[] = [];

  const prisma = {
    conversation: {
      findMany: async (args: { where: unknown; take: number }) => {
        calls.push(args);
        return rows.slice(0, args.take);
      },
    },
  } as unknown as PrismaService;

  const workspaces = {
    primaryFor: async () => ({ userId: "user-1", workspaceId: "ws-1", role }),
  } as unknown as WorkspacesService;

  return {
    inbox: new InboxService(prisma, workspaces, null!, null!, null!),
    lastCall: () => calls[calls.length - 1],
  };
}

test("a page that has more behind it answers with its last row's cursor", async () => {
  const { inbox, lastCall } = service([thread(0), thread(1), thread(2)]);

  const page = await inbox.list({ id: "user-1" } as AuthClaims, {
    take: 2,
  } as ListConversationsDto);

  assert.equal(page.conversations.length, 2);
  assert.equal(lastCall().take, 3);

  const anchor = page.nextCursor && pageAnchor(page.nextCursor);
  assert.ok(anchor);
  assert.equal(anchor.id, "c-1");
  assert.equal(anchor.at.getTime(), thread(1).lastMessageAt.getTime());
});

test("the last page says there is nothing after it", async () => {
  const { inbox } = service([thread(0), thread(1)]);

  const page = await inbox.list({ id: "user-1" } as AuthClaims, {
    take: 2,
  } as ListConversationsDto);

  assert.equal(page.conversations.length, 2);
  assert.equal(page.nextCursor, null);
});

test("a cursor narrows an Agent's queue instead of replacing it", async () => {
  const { inbox, lastCall } = service([], "AGENT");

  await inbox.list({ id: "user-1" } as AuthClaims, {
    cursor: pageCursor(at, id),
  } as ListConversationsDto);

  // Both clauses, in that order: the queue first, then where the page starts.
  // A cursor that replaced the queue would hand an Agent the whole archive.
  assert.deepEqual(lastCall().where, {
    workspaceId: "ws-1",
    AND: [
      {
        OR: [
          { assignedToUserId: "user-1" },
          { assignedToUserId: null, status: { not: "CLOSED" } },
        ],
      },
      afterAnchor({ at, id }),
    ],
  });
});

test("a malformed cursor is refused, not answered with page one", async () => {
  const { inbox } = service([thread(0)]);

  await assert.rejects(
    inbox.list({ id: "user-1" } as AuthClaims, {
      cursor: "not-a-cursor",
    } as ListConversationsDto),
    BadRequestException,
  );
});
