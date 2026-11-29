import assert from "node:assert/strict";
import { test } from "node:test";

import type { SecretBox } from "../common/crypto/secret-box";
import type { InboxGraph } from "../inbox/inbox.graph";
import type { ParsedStatus } from "../inbox/inbox.payload";
import type { PrismaService } from "../prisma/prisma.service";
import { LeadAlerts } from "./lead.alerts";

/**
 * A delivery receipt is the only thing that can turn an accepted alert into a
 * delivered one — and the only thing that can report a refusal. All of these
 * fixtures start where a real send leaves off: Meta answered, the wamid was
 * stored, and nothing has been confirmed yet.
 */

interface Row {
  id: string;
  wamid: string;
  workspaceId: string;
  status: string;
  deliveredAt: Date | null;
}

function receipt(overrides: Partial<ParsedStatus> = {}): ParsedStatus {
  return {
    wamid: "wamid.1",
    status: "delivered",
    error: null,
    code: null,
    ...overrides,
  };
}

function build(rows: Row[], options: { fails?: boolean } = {}) {
  const updates: { where: { id: string }; data: Record<string, unknown> }[] = [];

  const prisma = {
    leadAlert: {
      findUnique: async (args: { where: { wamid: string } }) => {
        if (options.fails) throw new Error("connection reset");

        const row = rows.find((candidate) => candidate.wamid === args.where.wamid);

        return row
          ? {
              id: row.id,
              workspaceId: row.workspaceId,
              status: row.status,
              deliveredAt: row.deliveredAt,
            }
          : null;
      },
      update: async (args: {
        where: { id: string };
        data: Record<string, unknown>;
      }) => {
        updates.push(args);

        const row = rows.find((candidate) => candidate.id === args.where.id);
        if (row) Object.assign(row, args.data);

        return row ?? args.data;
      },
    },
  } as unknown as PrismaService;

  const alerts = new LeadAlerts(
    prisma,
    {} as InboxGraph,
    {} as SecretBox,
  );

  return { alerts, updates };
}

function pending(overrides: Partial<Row> = {}): Row {
  return {
    id: "alert-1",
    wamid: "wamid.1",
    workspaceId: "ws-1",
    status: "PENDING",
    deliveredAt: null,
    ...overrides,
  };
}

test("`sent` is the first thing Meta confirms, and it is stamped", async () => {
  const { alerts, updates } = build([pending()]);

  await alerts.applyStatuses("ws-1", [receipt({ status: "sent" })]);

  assert.equal(updates.length, 1);
  assert.equal(updates[0].data.status, "SENT");
  assert.ok(updates[0].data.sentAt instanceof Date);
  // Only the step that was reported is stamped.
  assert.equal(updates[0].data.deliveredAt, undefined);
});

test("`delivered` advances the row and stamps the moment", async () => {
  const { alerts, updates } = build([pending({ status: "SENT" })]);

  await alerts.applyStatuses("ws-1", [receipt()]);

  assert.equal(updates[0].data.status, "DELIVERED");
  assert.ok(updates[0].data.deliveredAt instanceof Date);
});

test("`read` implies delivered, because Meta may skip the middle event", async () => {
  const { alerts, updates } = build([pending({ status: "SENT" })]);

  await alerts.applyStatuses("ws-1", [receipt({ status: "read" })]);

  assert.equal(updates[0].data.status, "READ");
  assert.ok(updates[0].data.readAt instanceof Date);
  assert.ok(updates[0].data.deliveredAt instanceof Date);
});

test("a read receipt does not move a delivery stamp that already exists", async () => {
  const deliveredAt = new Date("2026-11-29T05:30:00.000Z");
  const { alerts, updates } = build([
    pending({ status: "DELIVERED", deliveredAt }),
  ]);

  await alerts.applyStatuses("ws-1", [receipt({ status: "read" })]);

  // The first delivery is the truthful one; a later event must not rewrite it.
  assert.equal(updates[0].data.deliveredAt, deliveredAt);
});

test("a failure keeps both Meta's code and its sentence", async () => {
  const { alerts, updates } = build([pending({ status: "SENT" })]);

  // The live refusal: accepted with a wamid, then failed on billing.
  await alerts.applyStatuses("ws-1", [
    receipt({
      status: "failed",
      error: "Business eligibility payment issue",
      code: "131042",
    }),
  ]);

  assert.equal(updates[0].data.status, "FAILED");
  assert.equal(updates[0].data.errorCode, "131042");
  assert.equal(updates[0].data.error, "Business eligibility payment issue");
});

test("a failure with no sentence still says something a person can read", async () => {
  const { alerts, updates } = build([pending({ status: "SENT" })]);

  await alerts.applyStatuses("ws-1", [receipt({ status: "failed" })]);

  assert.match(String(updates[0].data.error), /Meta rejected this message/);
});

test("the same receipt twice changes nothing the second time", async () => {
  const { alerts, updates } = build([pending({ status: "DELIVERED", deliveredAt: new Date() })]);

  await alerts.applyStatuses("ws-1", [receipt()]);

  assert.equal(updates.length, 0);
});

test("a late `sent` cannot undo a `delivered`", async () => {
  const { alerts, updates } = build([pending({ status: "DELIVERED", deliveredAt: new Date() })]);

  await alerts.applyStatuses("ws-1", [receipt({ status: "sent" })]);

  assert.equal(updates.length, 0);
});

test("`read` is final: nothing after it moves the row", async () => {
  const { alerts, updates } = build([pending({ status: "READ" })]);

  await alerts.applyStatuses("ws-1", [
    receipt({ status: "delivered" }),
    receipt({ status: "failed", error: "too late" }),
  ]);

  assert.equal(updates.length, 0);
});

test("a failure is final too: a later `delivered` does not erase the reason", async () => {
  const { alerts, updates } = build([pending({ status: "FAILED" })]);

  await alerts.applyStatuses("ws-1", [receipt()]);

  // The failure is what the owner has to act on; a contradictory receipt must
  // not quietly close it.
  assert.equal(updates.length, 0);
});

test("a receipt for another workspace's row is ignored", async () => {
  const { alerts, updates } = build([pending({ workspaceId: "ws-2" })]);

  await alerts.applyStatuses("ws-1", [receipt()]);

  // The wamid is Meta's id, so the tenant has to be checked here or one
  // workspace could rewrite another's delivery state.
  assert.equal(updates.length, 0);
});

test("a receipt for a wamid no row carries is ignored", async () => {
  const { alerts, updates } = build([pending()]);

  await alerts.applyStatuses("ws-1", [receipt({ wamid: "wamid.unknown" })]);

  assert.equal(updates.length, 0);
});

test("a database failure never escapes into the webhook", async () => {
  const { alerts } = build([pending()], { fails: true });

  // Answering Meta with a 500 would only earn a retry of a receipt that cannot
  // be stored either way.
  await assert.doesNotReject(() =>
    alerts.applyStatuses("ws-1", [receipt(), receipt({ status: "read" })]),
  );
});