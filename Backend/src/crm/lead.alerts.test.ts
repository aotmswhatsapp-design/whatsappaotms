import assert from "node:assert/strict";
import { test } from "node:test";

import type { SecretBox } from "../common/crypto/secret-box";
import type { InboxGraph } from "../inbox/inbox.graph";
import type { PrismaService } from "../prisma/prisma.service";
import type { RoutingPlan } from "./crm.settings";
import { LeadAlerts, questionKind } from "./lead.alerts";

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
    recent?: boolean;
    approved?: boolean;
    refuse?: boolean;
    /** What Meta approved it in; `en_US` is the common real value. */
    language?: string;
    /**
     * The rotation pool, in the order the database would return it: longest
     * resting first. Defaults to the one employee on the roster.
     */
    roster?: { userId: string; personalWhatsApp: string | null; fullName: string | null }[];
  } = {},
) {
  const sent: Record<string, unknown>[] = [];
  const inserted: Record<string, unknown>[] = [];

  const prisma = {
    conversation: {
      findUnique: async () => ({
        accountId: "acct-1",
        assignedToUserId: options.assigned ?? null,
        contact: { profileName: "Dosa", waId: "919900000000" },
      }),
    },
    leadAlert: {
      findFirst: async () => (options.recent ? { id: "alert-0" } : null),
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
            personalWhatsApp: "919000000002",
            user: { fullName: "Rekha Menon" },
          };
        }

        if (userId === "owner-1") {
          return {
            personalWhatsApp: "919000000001",
            user: { fullName: "Nani Owner" },
          };
        }

        return { personalWhatsApp: null, user: { fullName: "No Number" } };
      },
      findMany: async () =>
        (options.roster ?? [
          { userId: "user-2", personalWhatsApp: "919000000002", fullName: "Rekha Menon" },
        ]).map((row) => ({
          userId: row.userId,
          personalWhatsApp: row.personalWhatsApp,
          user: { fullName: row.fullName },
        })),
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
      if (options.refuse) throw new Error("Template not found");
      sent.push(input);
      return "wamid.1";
    },
  } as unknown as InboxGraph;

  const box = { open: (value: string) => `open:${value}` } as unknown as SecretBox;

  return { alerts: new LeadAlerts(prisma, graph, box), sent, inserted };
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

  assert.equal(inserted[0].status, "SENT");
  assert.equal(inserted[0].recipientPhone, "919000000002");
});

test("with no template named nothing is sent — that is the off switch", async () => {
  const { alerts, sent, inserted } = build({ assigned: "user-2" });

  await alerts.consider("ws-1", "c-1", "price?", plan({ alertTemplateName: null }));

  assert.equal(sent.length, 0);
  assert.equal(inserted.length, 0);
});

test("a thread is not alerted twice inside the cooldown", async () => {
  const { alerts, sent } = build({ assigned: "user-2", recent: true });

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