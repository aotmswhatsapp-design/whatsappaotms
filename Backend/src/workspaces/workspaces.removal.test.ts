import assert from "node:assert/strict";
import { test } from "node:test";
import { ConflictException } from "@nestjs/common";

import type { AuthClaims } from "../auth/auth.types";
import { WorkspacesService } from "./workspaces.service";

/**
 * Removing a workspace is the only repair for an account whose oldest
 * membership shadows the team it just joined, and it is irreversible. The four
 * refusals and the delete itself are therefore pinned down here rather than
 * trusted to the screen that offers the button.
 */
const CALLER = "11111111-1111-1111-1111-111111111111";
const STRANGER = "22222222-2222-2222-2222-222222222222";

const SHELL = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
const TEAM = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb";

const claims = { id: CALLER, email: "owner@buildmarque.test" } as unknown as AuthClaims;

function harness(
  input: {
    ownerId?: string;
    memberships?: string[];
    others?: number;
    contacts?: number;
    conversations?: number;
  } = {},
) {
  /** Every `where` a delete was attempted with, in order. */
  const deleted: unknown[] = [];

  const prisma = {
    workspace: {
      findUnique: async () => ({
        id: SHELL,
        name: "ramanadham Jayaveer",
        ownerId: input.ownerId ?? CALLER,
      }),
      deleteMany: async (args: { where: unknown }) => {
        deleted.push(args.where);
        return { count: 1 };
      },
    },
    workspaceMember: {
      findMany: async () =>
        (input.memberships ?? [SHELL, TEAM]).map((workspaceId) => ({ workspaceId })),
      count: async () => input.others ?? 0,
    },
    whatsAppAccount: { count: async () => 0 },
    contact: { count: async () => input.contacts ?? 0 },
    conversation: { count: async () => input.conversations ?? 0 },
    message: { count: async () => 0 },
    messageTemplate: { count: async () => 0 },
    campaign: { count: async () => 0 },
    agent: { count: async () => 0 },
  };

  const users = { syncFromClaims: async () => ({ id: CALLER }) };

  return {
    service: new WorkspacesService(prisma as unknown as never, users as unknown as never),
    deleted,
  };
}

async function refusalOf(run: () => Promise<unknown>): Promise<unknown> {
  return run().then(
    () => null,
    (error: unknown) => error,
  );
}

function codeOf(error: unknown): string | undefined {
  return error instanceof ConflictException
    ? (error.getResponse() as { code: string }).code
    : undefined;
}

test("an empty workspace the account created can be removed", async () => {
  const { service, deleted } = harness();

  const preview = await service.removalPreview(claims, SHELL);

  assert.equal(preview.removable, true);
  assert.equal(preview.reasonCode, null);
  assert.equal(preview.name, "ramanadham Jayaveer");
  assert.equal(deleted.length, 0, "a preview must not delete anything");
});

test("removing deletes the row and keeps the ownership check in the statement", async () => {
  const { service, deleted } = harness();

  const { removed } = await service.removeOwn(claims, SHELL);

  assert.deepEqual(deleted, [{ id: SHELL, ownerId: CALLER }]);
  assert.equal(removed.name, "ramanadham Jayaveer");
});

test("a workspace somebody else created is refused, whatever the caller's role", async () => {
  const { service, deleted } = harness({ ownerId: STRANGER });

  const error = await refusalOf(() => service.removeOwn(claims, SHELL));

  assert.equal(codeOf(error), "WORKSPACE_NOT_MINE");
  assert.deepEqual(deleted, []);
});

test("the only workspace on the account is refused", async () => {
  const { service, deleted } = harness({ memberships: [SHELL] });

  const error = await refusalOf(() => service.removeOwn(claims, SHELL));

  assert.equal(codeOf(error), "WORKSPACE_LAST");
  assert.deepEqual(deleted, []);
});

test("a workspace with other people in it is refused", async () => {
  const { service, deleted } = harness({ others: 2 });

  const error = await refusalOf(() => service.removeOwn(claims, SHELL));

  assert.equal(codeOf(error), "WORKSPACE_SHARED");
  assert.match(
    ((error as ConflictException).getResponse() as { message: string }).message,
    /2 other people are on that team/,
  );
  assert.deepEqual(deleted, []);
});

test("a workspace that is not the caller's is refused", async () => {
  const { service } = harness({ memberships: [TEAM] });

  const preview = await service.removalPreview(claims, SHELL);

  assert.equal(preview.removable, false);
  assert.equal(preview.reasonCode, "WORKSPACE_FOREIGN");
});

test("a workspace holding data is still removable, and says what it holds", async () => {
  const { service, deleted } = harness({ contacts: 4, conversations: 12 });

  const preview = await service.removalPreview(claims, SHELL);

  assert.equal(preview.removable, true);
  assert.deepEqual(preview.contents, {
    members: 0,
    numbers: 0,
    contacts: 4,
    conversations: 12,
    messages: 0,
    templates: 0,
    campaigns: 0,
    agents: 0,
  });

  await service.removeOwn(claims, SHELL);

  assert.equal(deleted.length, 1);
});