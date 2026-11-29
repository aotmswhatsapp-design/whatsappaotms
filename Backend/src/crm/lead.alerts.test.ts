import assert from "node:assert/strict";
import { test } from "node:test";

import type { SecretBox } from "../common/crypto/secret-box";
import type { InboxGraph } from "../inbox/inbox.graph";
import type { PrismaService } from "../prisma/prisma.service";
import { MetaRequestError, MetaShapeError } from "../whatsapp/meta-graph";
import type { RoutingPlan } from "./crm.settings";
import {
  ALERT_COOLDOWN_MS,
  HANDOFF_COOLDOWN_MS,
  LeadAlerts,
  questionKind,
} from "./lead.alerts";

const plan = (overrides: Partial<RoutingPlan> = {}): RoutingPlan => ({
  designation: "Sales",
  storedDesignation: "Sales",
  autoAssign: true,
  autoTask: true,
  taskDueHours: 24,
  alertTemplateName: "lead_alert",
  alertTemplateLanguage: "en",
  alertOnPrice: true,
  alertOnDetails: true,
  ...overrides,
});

/* ------------------------------------------------------------------ */
/* The classifier                                                      */
/* ------------------------------------------------------------------ */

test("a price question is a price question", () => {
  for (const body of [
    "what is the price?",
    "PRICING for baffles",
    "how much is the R50-M",
    "send me a quotation",
    "rate per sqft please",
    "any discount on 200 panels",
    "₹ kitna hai",
    "ధర ఎంత",
  ]) {
    assert.equal(questionKind(body), "price", body);
  }
});

test("a details question is a details question", () => {
  for (const body of [
    "send me the details",
    "need more information about INNOV+",
    "specifications please",
    "share the catalogue",
    "what thickness do you have",
    "which finishes are available",
    "వివరాలు పంపండి",
  ]) {
    assert.equal(questionKind(body), "details", body);
  }
});

test("a whole-word match, not a substring", () => {
  // "separate" contains "rate" and "corporate" contains neither a whole word
  // nor a boundary; matching inside them would alert on unrelated messages.
  assert.equal(questionKind("can we separate the two orders"), null);
  assert.equal(questionKind("corporate office in Hyderabad"), null);
});

test("a message that asks both is a price question", () => {
  // The price is the part somebody has to answer; the alert carries the whole
  // sentence either way, so one kind is enough.
  assert.equal(questionKind("price and details for EASY+"), "price");
});

test("a greeting, an order status or an empty body asks nothing", () => {
  assert.equal(questionKind("hello"), null);
  assert.equal(questionKind("where is my order"), null);
  assert.equal(questionKind("   "), null);
});

/* ------------------------------------------------------------------ */
/* The send                                                            */
/* ------------------------------------------------------------------ */

function build(
  options: {
    assigned?: string | null;
    /**
     * Rows already in `lead_alerts`, as the database would return them. The
     * stub honours the `kind` and `createdAt` filters so a test can tell the
     * two cooldowns apart instead of asserting on a constant.
     */
    existing?: { kind: string; ageMs?: number }[];
    approved?: boolean;
    refuse?: boolean;
    /** The exact failure Meta replied with, for the error paths below. */
    refuseWith?: Error;
    /** The thread lives in another workspace, so the scoped read finds none. */
    outsideScope?: boolean;
    /** What Meta approved it in; `en_US` is the common real value. */
    language?: string;
    /**
     * The rotation pool, in the order the database would return it: longest
     * resting first. Defaults to the one employee on the roster.
     */
    roster?: { userId: string; personalWhatsApp: string | null; fullName: string | null }[];
    /** The last inbound message a handoff quotes. Null models none on file. */
    question?: string | null;
    /** The owner's own number; null models an owner who has none. */
    ownerNumber?: string | null;
    /** The assignee's stored number. The live failure was `7995232673`. */
    assigneeNumber?: string | null;
  } = {},
) {
  const sent: Record<string, unknown>[] = [];
  const inserted: Record<string, unknown>[] = [];
  const alertQueries: { kind?: string; createdAt?: { gt: Date } }[] = [];
  const messageQueries: Record<string, unknown>[] = [];
  const conversationQueries: Record<string, unknown>[] = [];
  const rosterQueries: Record<string, unknown>[] = [];

  const prisma = {
    conversation: {
      findUnique: async (args: { where: Record<string, unknown> }) => {
        conversationQueries.push(args.where);

        if (options.outsideScope) return null;

        return {
          accountId: "acct-1",
          assignedToUserId: options.assigned ?? null,
          contact: { profileName: "Dosa", waId: "919900000000" },
        };
      },
    },
    message: {
      findFirst: async (args: { where: Record<string, unknown> }) => {
        messageQueries.push(args.where);

        const body =
          options.question === undefined ? "where is my order" : options.question;

        return body === null ? null : { body };
      },
    },
    leadAlert: {
      findFirst: async (args: {
        where: { kind?: string; createdAt?: { gt: Date } };
      }) => {
        alertQueries.push(args.where);

        const cutoff = args.where.createdAt?.gt.getTime() ?? Number.NEGATIVE_INFINITY;

        const found = (options.existing ?? []).some((row) => {
          if (args.where.kind && args.where.kind !== row.kind) return false;

          return Date.now() - (row.ageMs ?? 0) > cutoff;
        });

        return found ? { id: "alert-0" } : null;
      },
      create: async (args: { data: Record<string, unknown> }) => {
        inserted.push(args.data);
        return args.data;
      },
    },
    workspace: { findUnique: async () => ({ ownerId: "owner-1" }) },
    workspaceMember: {
      findUnique: async (args: {
        where: { workspaceId_userId: { userId: string } };
      }) => {
        const userId = args.where.workspaceId_userId.userId;

        // One member with a number, one without, so both the happy path and
        // the fallback can be exercised from the same fixture.
        if (userId === "user-2") {
          return {
            personalWhatsApp:
              options.assigneeNumber === undefined
                ? "919000000002"
                : options.assigneeNumber,
            user: { fullName: "Rekha Menon" },
          };
        }

        if (userId === "owner-1") {
          return {
            personalWhatsApp:
              options.ownerNumber === undefined ? "919000000001" : options.ownerNumber,
            user: { fullName: "Nani Owner" },
          };
        }

        return { personalWhatsApp: null, user: { fullName: "No Number" } };
      },
      findMany: async (args: { where: Record<string, unknown> }) => {
        rosterQueries.push(args.where);

        return (options.roster ?? [
          { userId: "user-2", personalWhatsApp: "919000000002", fullName: "Rekha Menon" },
        ]).map((row) => ({
          userId: row.userId,
          personalWhatsApp: row.personalWhatsApp,
          user: { fullName: row.fullName },
        }));
      },
    },
    messageTemplate: {
      findMany: async () =>
        options.approved === false ? [] : [{ language: options.language ?? "en" }],
    },
    whatsAppAccount: {
      findFirst: async () => ({
        phoneNumberId: "p-1",
        graphVersion: "v23.0",
        accessTokenCipher: "sealed",
      }),
    },
  } as unknown as PrismaService;

  const graph = {
    sendTemplate: async (input: Record<string, unknown>) => {
      if (options.refuseWith) throw options.refuseWith;
      if (options.refuse) throw new Error("Template not found");
      sent.push(input);
      return "wamid.1";
    },
  } as unknown as InboxGraph;

  const box = { open: (value: string) => `open:${value}` } as unknown as SecretBox;

  return {
    alerts: new LeadAlerts(prisma, graph, box),
    sent,
    inserted,
    alertQueries,
    messageQueries,
    conversationQueries,
    rosterQueries,
  };
}

test("a price question goes to the assignee's own number, from the business number", async () => {
  const { alerts, sent, inserted } = build({ assigned: "user-2" });

  await alerts.consider("ws-1", "c-1", "what is the price of R50-M?", plan());

  assert.equal(sent.length, 1);

  const message = sent[0] as {
    to: string;
    name: string;
    language: string;
    token: string;
    phoneNumberId: string;
    components: { type: string; parameters: { text: string }[] }[];
  };

  // To the employee, from the workspace's own number — the only direction the
  // Cloud API allows.
  assert.equal(message.to, "919000000002");
  assert.equal(message.phoneNumberId, "p-1");
  assert.equal(message.token, "open:sealed");
  assert.equal(message.name, "lead_alert");
  assert.equal(message.language, "en");

  const params = message.components[0].parameters.map((row) => row.text);
  assert.deepEqual(params, ["Rekha", "Dosa", "919900000000", "what is the price of R50-M?"]);

  // Accepted, not delivered: the row says PENDING and carries the only key a
  // receipt can ever be matched on.
  assert.equal(inserted[0].status, "PENDING");
  assert.equal(inserted[0].wamid, "wamid.1");
  // The clock starts when Meta confirms, not when we asked.
  assert.equal(inserted[0].sentAt, undefined);
  assert.equal(inserted[0].recipientPhone, "919000000002");
});

test("with no template named nothing is sent — that is the off switch", async () => {
  const { alerts, sent, inserted } = build({ assigned: "user-2" });

  await alerts.consider("ws-1", "c-1", "price?", plan({ alertTemplateName: null }));

  assert.equal(sent.length, 0);
  assert.equal(inserted.length, 0);
});

test("a thread is not alerted twice inside the cooldown", async () => {
  const { alerts, sent } = build({ assigned: "user-2", existing: [{ kind: "price" }] });

  await alerts.consider("ws-1", "c-1", "and the price for EASY+?", plan());

  assert.equal(sent.length, 0);
});

test("the toggle for the kind that was asked stops the alert", async () => {
  const { alerts, sent } = build({ assigned: "user-2" });

  await alerts.consider("ws-1", "c-1", "send the brochure", plan({ alertOnDetails: false }));

  assert.equal(sent.length, 0);
});

test("an unclaimed lead reaches the employee rotation, not the owner", async () => {
  const { alerts, sent } = build();

  await alerts.consider("ws-1", "c-1", "send me the details", plan());

  // The owner runs the workspace; a lead belongs to the person with the
  // designation. Reading the roster must not claim a slot either, so this is
  // a read of the same order `RoundRobin.pick` walks.
  assert.equal(sent.length, 1);
  assert.equal((sent[0] as { to: string }).to, "919000000002");
});

test("an assignee with no number on file falls through to the employee", async () => {
  const { alerts, sent } = build({ assigned: "user-9" });

  await alerts.consider("ws-1", "c-1", "how much?", plan());

  assert.equal(sent.length, 1);
  assert.equal((sent[0] as { to: string }).to, "919000000002");
});

test("an employee whose number cannot be dialled is passed over", async () => {
  const { alerts, sent } = build({
    roster: [
      { userId: "user-3", personalWhatsApp: "98 7654 3210", fullName: "Typo Person" },
      { userId: "user-2", personalWhatsApp: "919000000002", fullName: "Rekha Menon" },
    ],
  });

  await alerts.consider("ws-1", "c-1", "how much?", plan());

  assert.equal(sent.length, 1);
  assert.equal((sent[0] as { to: string }).to, "919000000002");
});

test("the rotation passes over a number stored without its country code", async () => {
  const { alerts, sent } = build({
    roster: [
      { userId: "user-3", personalWhatsApp: "7995232673", fullName: "Local Only" },
      { userId: "user-2", personalWhatsApp: "919000000002", fullName: "Rekha Menon" },
    ],
  });

  await alerts.consider("ws-1", "c-1", "how much?", plan());

  assert.equal((sent[0] as { to: string }).to, "919000000002");
});

test("the owner is the last resort, once no employee can be reached", async () => {
  const { alerts, sent } = build({ roster: [] });

  await alerts.consider("ws-1", "c-1", "how much?", plan());

  // Better the person who runs the workspace than a lead nobody hears about.
  assert.equal(sent.length, 1);
  assert.equal((sent[0] as { to: string }).to, "919000000001");
});

test("an unapproved template is not sent, and costs no Graph call", async () => {
  const { alerts, sent, inserted } = build({ assigned: "user-2", approved: false });

  await alerts.consider("ws-1", "c-1", "how much?", plan());

  assert.equal(sent.length, 0);
  assert.equal(inserted.length, 0);
});

test("an approved `en_US` template answers an owner who typed `en`", async () => {
  const { alerts, sent } = build({ assigned: "user-2", language: "en_US" });

  await alerts.consider("ws-1", "c-1", "how much?", plan({ alertTemplateLanguage: "en" }));

  assert.equal(sent.length, 1);
  assert.equal((sent[0] as { language: string }).language, "en_US");
});

test("a refusal from Meta is recorded and never thrown", async () => {
  const { alerts, inserted } = build({ assigned: "user-2", refuse: true });

  // The caller is the webhook path: throwing here would make Meta retry a
  // message that is already stored.
  await alerts.consider("ws-1", "c-1", "how much?", plan());

  assert.equal(inserted.length, 1);
  assert.equal(inserted[0].status, "FAILED");
  assert.match(String(inserted[0].error), /Template not found/);
});

/* ------------------------------------------------------------------ */
/* The handoff                                                         */
/* ------------------------------------------------------------------ */

test("a handoff reaches the assignee although the words ask nothing", async () => {
  const question = "my panel arrived cracked, what do I do";
  const { alerts, sent, inserted } = build({ assigned: "user-2", question });

  // `consider` reads the customer's words and stays silent here; a handoff is
  // about the agent failing, so the classifier must not be in this path.
  assert.equal(questionKind(question), null);

  const told = await alerts.escalate("ws-1", "c-1", plan());

  assert.equal(told, true);
  assert.equal(sent.length, 1);

  const message = sent[0] as {
    to: string;
    name: string;
    components: { type: string; parameters: { text: string }[] }[];
  };

  // The same approved template, to the person already holding the lead.
  assert.equal(message.to, "919000000002");
  assert.equal(message.name, "lead_alert");

  const params = message.components[0].parameters.map((row) => row.text);
  assert.deepEqual(params, ["Rekha", "Dosa", "919900000000", question]);

  assert.equal(inserted.length, 1);
  assert.equal(inserted[0].kind, "handoff");
  assert.equal(inserted[0].status, "PENDING");
  assert.equal(inserted[0].wamid, "wamid.1");
  assert.equal(inserted[0].recipientPhone, "919000000002");
});

test("the price and details switches do not silence a handoff", async () => {
  // Those switches decide which questions are worth a message. A thread the
  // agent walked away from is worth one whatever the customer typed.
  const { alerts, sent } = build({
    assigned: "user-2",
    question: "how soon can you deliver",
  });

  const told = await alerts.escalate(
    "ws-1",
    "c-1",
    plan({ alertOnPrice: false, alertOnDetails: false }),
  );

  assert.equal(told, true);
  assert.equal(sent.length, 1);
});

test("a price alert from earlier does not silence a handoff", async () => {
  const { alerts, sent, alertQueries } = build({
    assigned: "user-2",
    // Well inside the 24-hour question cooldown, which is exactly the window in
    // which a shared cooldown would have kept the handoff from being sent.
    existing: [{ kind: "price", ageMs: 2 * 60 * 60 * 1000 }],
  });

  const told = await alerts.escalate("ws-1", "c-1", plan());

  assert.equal(told, true);
  assert.equal(sent.length, 1);
  // The query itself asks only about handoffs.
  assert.equal(alertQueries[0].kind, "handoff");
});

test("a second handoff inside the hour is not sent again", async () => {
  const { alerts, sent, alertQueries } = build({
    assigned: "user-2",
    existing: [{ kind: "handoff", ageMs: 5 * 60 * 1000 }],
  });

  const told = await alerts.escalate("ws-1", "c-1", plan());

  assert.equal(told, false);
  assert.equal(sent.length, 0);

  const cutoff = alertQueries[0].createdAt?.gt.getTime() ?? 0;
  // One hour back, not one day: the two cooldowns share a table but not a window.
  assert.ok(Math.abs(Date.now() - HANDOFF_COOLDOWN_MS - cutoff) < 5_000);
});

test("a handoff older than the hour is worth repeating", async () => {
  const { alerts, sent } = build({
    assigned: "user-2",
    existing: [{ kind: "handoff", ageMs: HANDOFF_COOLDOWN_MS + 60 * 1000 }],
  });

  const told = await alerts.escalate("ws-1", "c-1", plan());

  // A thread nobody picked up for an hour should be mentioned again.
  assert.equal(told, true);
  assert.equal(sent.length, 1);
});

test("a question alert counts any earlier alert on the thread", async () => {
  const { alerts, sent, alertQueries } = build({
    assigned: "user-2",
    existing: [{ kind: "handoff", ageMs: 2 * 60 * 60 * 1000 }],
  });

  await alerts.consider("ws-1", "c-1", "what is the price?", plan());

  // The one place the two kinds do interact: somebody was told about this
  // conversation two hours ago, so a price question is not worth a second
  // message inside the day. The query names no kind, which is how it says so.
  assert.equal(sent.length, 0);
  assert.equal(alertQueries[0].kind, undefined);

  const cutoff = alertQueries[0].createdAt?.gt.getTime() ?? 0;
  assert.ok(Math.abs(Date.now() - ALERT_COOLDOWN_MS - cutoff) < 5_000);
});

test("an alert from yesterday does not silence today's question", async () => {
  const { alerts, sent } = build({
    assigned: "user-2",
    existing: [{ kind: "price", ageMs: ALERT_COOLDOWN_MS + 60 * 1000 }],
  });

  await alerts.consider("ws-1", "c-1", "what is the price?", plan());

  assert.equal(sent.length, 1);
});

test("a refused handoff is recorded FAILED and reports that nobody was told", async () => {
  const { alerts, sent, inserted } = build({ assigned: "user-2", refuse: true });

  const told = await alerts.escalate("ws-1", "c-1", plan());

  // `false` is what makes the customer's line drop the claim that the team was
  // asked; the row is what lets the owner see the refusal afterwards.
  assert.equal(told, false);
  assert.equal(sent.length, 0);
  assert.equal(inserted.length, 1);
  assert.equal(inserted[0].kind, "handoff");
  assert.equal(inserted[0].status, "FAILED");
  assert.match(String(inserted[0].error), /Template not found/);
});

test("with no template named a handoff is not attempted at all", async () => {
  const { alerts, sent, inserted, messageQueries } = build({ assigned: "user-2" });

  const told = await alerts.escalate("ws-1", "c-1", plan({ alertTemplateName: null }));

  assert.equal(told, false);
  assert.equal(sent.length, 0);
  assert.equal(inserted.length, 0);
  // The off switch answers before anything is read or sent.
  assert.equal(messageQueries.length, 0);
});

test("nobody reachable means the handoff reports false rather than throwing", async () => {
  const { alerts, sent, inserted } = build({ roster: [], ownerNumber: null });

  const told = await alerts.escalate("ws-1", "c-1", plan());

  assert.equal(told, false);
  assert.equal(sent.length, 0);
  assert.equal(inserted.length, 0);
});

test("the quoted question is read inside the tenant, and only from the customer", async () => {
  const { alerts, messageQueries } = build({ assigned: "user-2" });

  await alerts.escalate("ws-1", "c-1", plan());

  assert.equal(messageQueries.length, 1);
  assert.equal(messageQueries[0].workspaceId, "ws-1");
  assert.equal(messageQueries[0].conversationId, "c-1");
  assert.equal(messageQueries[0].direction, "INBOUND");
  // Our own template echoed back is not the customer asking anything.
  assert.deepEqual(messageQueries[0].kind, { in: ["TEXT", "BUTTON", "INTERACTIVE"] });
});

test("a thread with no inbound body is not escalated", async () => {
  const { alerts, sent, inserted } = build({ assigned: "user-2", question: null });

  const told = await alerts.escalate("ws-1", "c-1", plan());

  assert.equal(told, false);
  assert.equal(sent.length, 0);
  assert.equal(inserted.length, 0);
});

test("a handoff to a number with no country code sends nothing and says so", async () => {
  // The exact live failure: `7995232673` was saved on the member row, Meta
  // answered 200, no phone rang, and the customer was told the team was asked.
  // Passing the number over instead makes the customer's line the honest one.
  const { alerts, sent, inserted } = build({
    assigned: "user-2",
    assigneeNumber: "7995232673",
    roster: [],
    ownerNumber: null,
  });

  const told = await alerts.escalate("ws-1", "c-1", plan());

  assert.equal(told, false);
  assert.equal(sent.length, 0);
  assert.equal(inserted.length, 0);
});

/* ------------------------------------------------------------------ */
/* What Meta refused, and how it is written down                       */
/* ------------------------------------------------------------------ */

test("a 200 with no wamid is a failure, not a delivery", async () => {
  // `wamidOf` throws exactly this when Meta answers without an id, so the
  // fixture throws what the client would. A row claiming success here would
  // have no key for any receipt and no evidence it was ever accepted.
  const { alerts, sent, inserted } = build({
    assigned: "user-2",
    refuseWith: new MetaShapeError("Meta accepted the message but returned no id."),
  });

  const told = await alerts.escalate("ws-1", "c-1", plan());

  assert.equal(told, false);
  assert.equal(sent.length, 0);
  assert.equal(inserted.length, 1);
  assert.equal(inserted[0].status, "FAILED");
  assert.match(String(inserted[0].error), /returned no id/);
  // No id was issued, so there is nothing to record and no code to name.
  assert.equal(inserted[0].wamid, undefined);
  assert.equal(inserted[0].errorCode, null);
});

test("a wrong number of parameters is recorded with Meta's own code", async () => {
  const { alerts, inserted } = build({
    assigned: "user-2",
    refuseWith: new MetaRequestError(400, {
      message:
        "(#132000) Number of parameters does not match the expected number of params",
      code: 132000,
    }),
  });

  await alerts.consider("ws-1", "c-1", "what is the price?", plan());

  assert.equal(inserted.length, 1);
  assert.equal(inserted[0].status, "FAILED");
  assert.equal(inserted[0].errorCode, "132000");
  assert.match(String(inserted[0].error), /parameters/);
  // Nothing was accepted, so nothing is pending a receipt either.
  assert.equal(inserted[0].wamid, undefined);
});

test("a template name Meta does not have is recorded with its code", async () => {
  const { alerts, inserted } = build({
    assigned: "user-2",
    refuseWith: new MetaRequestError(400, {
      message: "(#132001) Template name does not exist in the translation",
      code: 132001,
    }),
  });

  await alerts.consider("ws-1", "c-1", "send the details", plan());

  assert.equal(inserted[0].status, "FAILED");
  assert.equal(inserted[0].errorCode, "132001");
});

test("a language the template is not approved in is recorded with its code", async () => {
  const { alerts, inserted } = build({
    assigned: "user-2",
    refuseWith: new MetaRequestError(400, {
      message: "(#132001) Template name does not exist in the translation",
      error_data: { messaging_product: "whatsapp", details: "No approved translation in te" },
      code: 132001,
    }),
  });

  await alerts.consider("ws-1", "c-1", "how much?", plan({ alertTemplateLanguage: "te" }));

  assert.equal(inserted[0].status, "FAILED");
  assert.equal(inserted[0].templateLanguage, "en");
});

/* ------------------------------------------------------------------ */
/* Tenant scope                                                        */
/* ------------------------------------------------------------------ */

test("the thread is read with its tenant in the where clause", async () => {
  const { alerts, conversationQueries } = build({ assigned: "user-2" });

  await alerts.consider("ws-1", "c-1", "how much?", plan());

  // Ids come from rows the store already scoped, but a lookup that names the
  // tenant cannot be talked into another workspace by a malformed id.
  assert.deepEqual(conversationQueries[0], { id: "c-1", workspaceId: "ws-1" });
});

test("the rotation is read inside the tenant", async () => {
  const { alerts, rosterQueries } = build();

  await alerts.consider("ws-1", "c-1", "how much?", plan());

  assert.equal(rosterQueries[0].workspaceId, "ws-1");
  // Leads belong to employees, so the owner role is excluded from the pool.
  assert.deepEqual(rosterQueries[0].role, { not: "OWNER" });
});

test("a thread from another workspace sends nothing at all", async () => {
  const { alerts, sent, inserted } = build({ outsideScope: true });

  const told = await alerts.escalate("ws-1", "c-foreign", plan());

  assert.equal(told, false);
  assert.equal(sent.length, 0);
  assert.equal(inserted.length, 0);
});