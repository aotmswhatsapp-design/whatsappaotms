import assert from "node:assert/strict";
import { test } from "node:test";

import type { PrismaService } from "../prisma/prisma.service";
import type { StoredInbound } from "../inbox/inbox.store";
import { CrmSettingsService } from "./crm.settings";
import { MANUAL_REASON } from "./interest.rules";
import type { LeadAlerts } from "./lead.alerts";
import { LeadIntake, tagsFor } from "./lead.intake";
import { RoundRobin } from "./round.robin";
import type { TasksService } from "./tasks.service";

const inbound: StoredInbound = {
  conversationId: "c-1",
  messageId: "m-1",
  kind: "TEXT",
  body: "how much is the price",
};

const conversation = {
  id: "c-1",
  interest: "UNKNOWN" as const,
  interestScore: null,
  interestReason: null,
  interestAt: null,
  assignedToUserId: null as string | null,
  contactId: "contact-1",
  contact: { tags: ["vip"], profileName: "Dosa", waId: "919900000000" },
};

function build(options: { assigned?: string | null; reason?: string | null } = {}) {
  const writes: Record<string, unknown>[] = [];
  const tasks: unknown[] = [];
  // What the stage column would hold after the writes so far: a read must see
  // the stage this pass wrote, exactly as the database would.
  let staged: string = conversation.interest;
  const row = () => ({
    ...conversation,
    interest: staged,
    assignedToUserId: options.assigned ?? null,
    interestReason: options.reason ?? null,
    // A manual override only freezes intake while it is fresh, so the row
    // has to carry the moment it was made: without it the test would run
    // with no override in place and prove nothing.
    interestAt: options.reason === MANUAL_REASON ? new Date() : null,
  });

  const prisma = {
    workspace: { findUniqueOrThrow: async () => ({ ownerId: "owner-1" }) },
    conversation: {
      findUnique: async () => row(),
      update: async (args: Record<string, unknown>) => {
        writes.push(args);
        return row();
      },
      updateMany: async (args: Record<string, unknown>) => {
        writes.push(args);
        const data = (args as { data?: { interest?: string } }).data;
        if (data?.interest) staged = data.interest;
        return { count: 1 };
      },
    },
    contact: {
      update: async (args: Record<string, unknown>) => {
        writes.push(args);
        return conversation.contact;
      },
    },
    message: { findFirst: async () => ({ body: "hello" }) },
    followUpTask: {
      updateMany: async (args: Record<string, unknown>) => {
        writes.push(args);
        return { count: 1 };
      },
    },
  } as unknown as PrismaService;

  const settings = {
    plan: async () => ({
      designation: "Sales",
      storedDesignation: "Sales",
      autoAssign: true,
      autoTask: true,
      taskDueHours: 24,
      alertTemplateName: "lead_alert",
      alertTemplateLanguage: "en",
      alertOnPrice: true,
      alertOnDetails: true,
    }),
  } as unknown as CrmSettingsService;

  let picks = 0;
  const robin = {
    pick: async () => {
      picks += 1;
      return "user-2";
    },
  } as unknown as RoundRobin;

  let creates = 0;
  const taskService = {
    create: async (input: unknown) => {
      creates += 1;
      tasks.push(input);
      return "task-1";
    },
  } as unknown as TasksService;

  let alerts = 0;
  const leadAlerts = {
    consider: async () => {
      alerts += 1;
    },
  } as unknown as LeadAlerts;

  return {
    intake: new LeadIntake(prisma, settings, robin, taskService, leadAlerts),
    writes,
    tasks,
    picks: () => picks,
    creates: () => creates,
    alerts: () => alerts,
  };
}

test("an interested lead is staged, tagged, assigned and given one task", async () => {
  const { intake, writes, tasks, picks, creates } = build();

  await intake.consider({ workspaceId: "ws-1" }, [inbound]);

  const stage = writes.find((row) => "data" in row && "interest" in (row.data as object));
  assert.equal((stage?.data as { interest: string }).interest, "INTERESTED");

  const tags = writes.find((row) => "data" in row && "tags" in (row.data as object));
  assert.deepEqual((tags?.data as { tags: string[] }).tags, ["vip", "interested"]);

  assert.equal(picks(), 1);
  assert.equal(creates(), 1);
  assert.equal((tasks[0] as { assignedToUserId: string }).assignedToUserId, "user-2");
});

test("each stored message is offered to the alert once, after the lead is routed", async () => {
  const { intake, alerts, picks } = build();

  await intake.consider({ workspaceId: "ws-1" }, [inbound]);

  // The alert runs after `apply`, so it reaches whoever the rotation just gave
  // the lead to; running it twice would double-alert one message.
  assert.equal(picks(), 1);
  assert.equal(alerts(), 1);
});

test("a refusal is still offered to the alert, because the question is what matters", async () => {
  const { intake, alerts } = build();

  await intake.consider({ workspaceId: "ws-1" }, [
    { ...inbound, body: "no thanks, what is the price though" },
  ]);

  // The stage decided NOT_INTERESTED, but the alert is not the classifier's
  // to suppress: the wording decides, and `LeadAlerts` owns that rule.
  assert.equal(alerts(), 1);
});

test("a refusal cancels the open task and assigns nobody", async () => {
  const { intake, writes, picks, creates } = build();

  await intake.consider({ workspaceId: "ws-1" }, [
    { ...inbound, body: "stop messaging me" },
  ]);

  assert.equal(picks(), 0);
  assert.equal(creates(), 0);
  assert.equal(
    writes.some((row) => "where" in row && (row.where as { status?: string }).status === "OPEN"),
    true,
  );
});

test("a message with no signal writes the stage and nothing else", async () => {
  const { intake, picks, creates } = build();

  await intake.consider({ workspaceId: "ws-1" }, [{ ...inbound, body: "hello there" }]);

  assert.equal(picks(), 0);
  assert.equal(creates(), 0);
});

test("a thread that already has an assignee is never reassigned", async () => {
  const { intake, picks, creates } = build({ assigned: "user-9" });

  await intake.consider({ workspaceId: "ws-1" }, [inbound]);

  assert.equal(picks(), 0);
  assert.equal(creates(), 1);
});

test("a stage write that loses a race stops the rest", async () => {
  const { intake, writes, picks, creates } = build();
  (intake as unknown as { prisma: { conversation: { updateMany: (args: unknown) => Promise<{ count: number }> } } }).prisma.conversation.updateMany =
    async (args) => {
      writes.push(args as Record<string, unknown>);
      return { count: 0 };
    };

  await intake.consider({ workspaceId: "ws-1" }, [inbound]);

  assert.equal(picks(), 0);
  assert.equal(creates(), 0);
  // The stage write is the only write attempted.
  assert.equal(writes.length, 1);
});

test("a lost assignment claim still gives the task to the real assignee", async () => {
  const { intake, tasks, picks } = build();
  const rows = (
    intake as unknown as {
      prisma: {
        conversation: {
          updateMany: (args: { where: { assignedToUserId?: unknown } }) => Promise<{ count: number }>;
          findUnique: () => Promise<unknown>;
        };
      };
    }
  ).prisma.conversation;

  rows.updateMany = async (args) =>
    "assignedToUserId" in args.where ? { count: 0 } : { count: 1 };

  let lookups = 0;
  rows.findUnique = async () => {
    lookups += 1;
    // Unassigned when the lead is read, somebody else's when the claim lands.
    return lookups === 1
      ? conversation
      : { ...conversation, interest: "INTERESTED" as const, assignedToUserId: "manual-agent" };
  };

  await intake.consider({ workspaceId: "ws-1" }, [inbound]);

  assert.equal(picks(), 1);
  assert.equal((tasks[0] as { assignedToUserId: string }).assignedToUserId, "manual-agent");
});

test("a refusal that lands while the task is inserted takes the task with it", async () => {
  const { intake, writes, tasks, creates } = build();
  const rows = (
    intake as unknown as {
      prisma: { conversation: { findUnique: () => Promise<unknown> } };
    }
  ).prisma.conversation;

  let lookups = 0;
  rows.findUnique = async () => {
    lookups += 1;
    // Interested when the pass read it, refused by the time the errand is
    // written: the refusal's own cancel ran before the task existed.
    return lookups === 1
      ? { ...conversation, interest: "INTERESTED" as const }
      : { interest: "NOT_INTERESTED" as const };
  };

  await intake.consider({ workspaceId: "ws-1" }, [inbound]);

  assert.equal(creates(), 1);
  assert.equal(
    writes.some(
      (row) =>
        "where" in row &&
        "data" in row &&
        (row.where as { id?: string }).id === "task-1" &&
        (row.data as { status?: string }).status === "CANCELLED",
    ),
    true,
  );
  assert.equal(tasks.length, 1);
});

test("a manual override is left alone", async () => {
  const { intake, writes, picks } = build({ reason: MANUAL_REASON });

  await intake.consider({ workspaceId: "ws-1" }, [inbound]);

  assert.equal(writes.length, 0);
  assert.equal(picks(), 0);
});

test("a failing write is swallowed, never raised at the webhook", async () => {
  const { intake } = build();
  (intake as unknown as { prisma: { conversation: { findUnique: () => Promise<never> } } }).prisma.conversation.findUnique =
    async () => {
      throw new Error("database is down");
    };

  await intake.consider({ workspaceId: "ws-1" }, [inbound]);
});

test("a workspace lookup that fails is swallowed too", async () => {
  const { intake, writes } = build();
  (intake as unknown as { prisma: { workspace: { findUniqueOrThrow: () => Promise<never> } } }).prisma.workspace.findUniqueOrThrow =
    async () => {
      throw new Error("database is down");
    };

  await intake.consider({ workspaceId: "ws-1" }, [inbound]);

  assert.equal(writes.length, 0);
});

test("a non-text message is skipped", async () => {
  const { intake, writes } = build();

  await intake.consider({ workspaceId: "ws-1" }, [{ ...inbound, kind: "IMAGE", body: null }]);

  assert.equal(writes.length, 0);
});

test("a tapped card button is the customer's words, not a non-text message", async () => {
  // The one kind of asking this filter used to drop: a customer who chose a
  // "Get Price" button asked the price, and left no lead behind at all.
  const { intake, writes, picks, alerts } = build();

  await intake.consider({ workspaceId: "ws-1" }, [
    { ...inbound, kind: "INTERACTIVE", body: "Get Price" },
  ]);

  const stage = writes.find((row) => "data" in row && "interest" in (row.data as object));
  assert.equal((stage?.data as { interest: string }).interest, "INTERESTED");
  assert.equal(picks(), 1);
  assert.equal(alerts(), 1);
});

test("the business's own template wording is never read as a question", async () => {
  // A TEMPLATE row carries what the business wrote, echoed back by Meta.
  // Reading it would alert the team about a question nobody asked.
  const { intake, writes, alerts } = build();

  await intake.consider({ workspaceId: "ws-1" }, [
    { ...inbound, kind: "TEMPLATE", body: "Our price is ₹200 per sheet" },
  ]);

  assert.equal(writes.length, 0);
  assert.equal(alerts(), 0);
});

test("tags keep what the contact already carried", () => {
  assert.deepEqual(tagsFor(["vip", "not-interested"], "INTERESTED"), ["vip", "interested"]);
  assert.deepEqual(tagsFor(["vip"], "UNKNOWN"), ["vip"]);
});
