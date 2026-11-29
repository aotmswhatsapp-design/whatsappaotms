import { Injectable, Logger } from "@nestjs/common";

import { SecretBox } from "../common/crypto/secret-box";
import { isDialable } from "../common/phone";
import { InboxGraph } from "../inbox/inbox.graph";
import { PrismaService } from "../prisma/prisma.service";
import type { RoutingPlan } from "./crm.settings";

/**
 * Two alerts about one thread closer together than this are noise. A customer
 * who asks "price?" then "and for the baffle?" is one lead, not two, and the
 * person who has to answer will read the thread either way.
 */
export const ALERT_COOLDOWN_MS = 24 * 60 * 60 * 1000;

/**
 * A handoff is "somebody must answer this now", so it may repeat sooner than a
 * question alert — but not on every message. An hour is short enough that a
 * thread nobody has picked up is mentioned again, and long enough that a
 * customer typing three times is not three Graph calls.
 */
export const HANDOFF_COOLDOWN_MS = 60 * 60 * 1000;

/**
 * How many variables the alert template's body must carry, in this order:
 * employee's first name, the customer's name, the customer's number, the
 * question as written. Meta refuses a send whose count does not match the
 * approved wording, which is why this is stated once, here.
 */
export const ALERT_TEMPLATE_VARIABLES = 4;

/** The question the customer actually asked, long enough to be useful. */
const MAX_QUESTION_CHARS = 300;

/**
 * Asking what it costs, and asking what it is. Kept as data rather than a
 * cascade of `if`s so the list can be read, argued with, and extended without
 * touching the matching code — and so a test can pin each phrase.
 *
 * Every entry is a whole-word pattern: `rate` must not be found inside
 * "separate". The Devanagari, Telugu and Tamil words are the same two
 * questions in the languages this deployment's customers actually write.
 */
const PRICE_PATTERNS = [
  /\bpric(e|es|ing)\b/i,
  /\brates?\b/i,
  /\bcost(s|ing)?\b/i,
  /\bquot(e|es|ation|ations)\b/i,
  /\bhow\s+much\b/i,
  /\bbudget\b/i,
  /\bestimate\b/i,
  /\bdiscount\b/i,
  /\bper\s+(sq|square)\b/i,
  /\brupees?\b/i,
  /\binr\b/i,
  /₹/,
  /कीमत|किमत|दाम|रेट|कितना/,
  /ధర|ఎంత|రేటు/,
  /விலை|விகிதம்/,
];

const DETAILS_PATTERNS = [
  /\bdetails?\b/i,
  /\binformations?\b/i,
  /\binfo\b/i,
  /\bspecs?\b/i,
  /\bspecifications?\b/i,
  /\bcatalog(ue)?s?\b/i,
  /\bbrochures?\b/i,
  /\bsizes?\b/i,
  /\bthickness\b/i,
  /\bfinish(es)?\b/i,
  /\bcolou?rs?\b/i,
  /\bwarranty\b/i,
  /\bdescription\b/i,
  /जानकारी|विवरण|डिटेल/,
  /వివరాలు|వివరం|డీటెయిల్స్/,
  /விவரம்|விவரங்கள்/,
];

export type QuestionKind = "price" | "details";

/**
 * What a `lead_alerts` row was about. `handoff` is the agent admitting it
 * cannot answer a message: the same person, a different reason to speak.
 */
export type AlertKind = QuestionKind | "handoff";

/**
 * Which question a message asks about, or null.
 *
 * Price wins over details when a message asks both ("price and details"), which
 * is the common shape: the price is the part somebody has to answer, and the
 * alert carries the whole sentence either way.
 */
export function questionKind(text: string): QuestionKind | null {
  const body = text.trim();

  if (!body) return null;
  if (PRICE_PATTERNS.some((pattern) => pattern.test(body))) return "price";
  if (DETAILS_PATTERNS.some((pattern) => pattern.test(body))) return "details";

  return null;
}

interface Recipient {
  userId: string;
  phone: string;
  firstName: string;
}

/** The parts of a member an alert needs: enough to address and to greet them. */
interface MemberRow {
  userId: string;
  personalWhatsApp: string | null;
  fullName: string | null;
}

/**
 * The person, if they can be reached.
 *
 * The number must be digits with the country code first — the same rule the
 * follow-up link uses, and the one `DIALABLE_PHONE` states once. A number Meta
 * cannot dial is not an alert, it is a failed send in the log, so a member who
 * fails this is passed over. Passing over is the honest outcome: the customer
 * then hears that the team will reply when it can, rather than that somebody
 * was asked when the message was addressed to a number nobody owns.
 */
function reachable(row: MemberRow): Recipient | null {
  const phone = row.personalWhatsApp?.trim() ?? "";

  if (!isDialable(phone)) return null;

  return {
    userId: row.userId,
    phone,
    firstName: row.fullName?.trim().split(/\s+/)[0] || "there",
  };
}

function reasonOf(error: unknown): string {
  return error instanceof Error ? error.message : "unknown failure";
}

/**
 * Tells a person, on their own WhatsApp, that a customer is asking about money
 * or about the product — or that the agent could not answer and a human is now
 * needed.
 *
 * Bound by four rules, all of them deliberate:
 *
 * - **Two triggers, one channel.** `consider()` follows the customer's words;
 *   `escalate()` follows the agent's failure to answer. Both end here, because
 *   a second sender would drift from this one.
 * - **The business number sends it.** Only a number registered to the
 *   workspace's WABA can send through the Cloud API, so a template goes out
 *   from that number to the employee's personal one. Nothing is sent from the
 *   employee's phone.
 * - **A template, not a text.** The employee has not messaged the business, so
 *   no 24-hour window is open; a template is the one message WhatsApp lets a
 *   business start with. It has to exist, be approved, and carry exactly
 *   `ALERT_TEMPLATE_VARIABLES` variables.
 * - **Never throws.** Called beside the classifier for a message that is
 *   already stored; a Meta refusal or a missing template must not make the
 *   webhook fail, and must not stop the other messages in the same delivery.
 *
 * Rotation is not run here. `LeadIntake` has already picked and assigned the
 * lead by the time this runs, so reading the assignee is enough — picking
 * again would burn a second slot of the rotation for the same lead.
 */
@Injectable()
export class LeadAlerts {
  private readonly logger = new Logger(LeadAlerts.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly graph: InboxGraph,
    private readonly box: SecretBox,
  ) {}

  async consider(
    workspaceId: string,
    conversationId: string,
    text: string,
    plan: RoutingPlan,
  ): Promise<void> {
    const kind = questionKind(text);

    if (!kind) return;
    if (kind === "price" && !plan.alertOnPrice) return;
    if (kind === "details" && !plan.alertOnDetails) return;

    // No template named means the owner has not switched this on. Sending
    // requires wording Meta approved; there is no sensible default to guess.
    if (!plan.alertTemplateName) return;

    try {
      await this.send(workspaceId, conversationId, text, kind, plan, {
        cooldownMs: ALERT_COOLDOWN_MS,
        // Any alert on the thread counts: a person already told about this
        // conversation does not need telling again about the same one.
        sameKindOnly: false,
      });
    } catch (error) {
      this.logger.error(
        `Could not alert the team about conversation ${conversationId}: ${reasonOf(error)}`,
      );
    }
  }

  /**
   * A person is needed because the agent could not answer, not because of the
   * words the customer used.
   *
   * Reports whether the team was actually told, because the customer is about
   * to be told something: claiming "I've asked a member of the team" when Meta
   * refused the send is a promise nothing keeps.
   *
   * The customer's question is read here rather than passed in. Every handoff
   * site — an escalation keyword, an answer that failed, a refused card — has
   * the message already stored, and one reader cannot drift from another.
   *
   * The `alertOnPrice` / `alertOnDetails` switches are deliberately not read.
   * They decide which questions are worth a message; a thread the agent
   * abandoned is worth one whatever the words happened to be.
   */
  async escalate(
    workspaceId: string,
    conversationId: string,
    plan: RoutingPlan,
  ): Promise<boolean> {
    try {
      // The same off switch: no template named means the owner has not set
      // this up, and there is no wording to send.
      if (!plan.alertTemplateName) return false;

      const question = await this.questionOf(workspaceId, conversationId);

      if (!question) return false;

      return await this.send(workspaceId, conversationId, question, "handoff", plan, {
        cooldownMs: HANDOFF_COOLDOWN_MS,
        // Only another handoff blocks a handoff. A price alert an hour ago was
        // about a different thing, and this thread still has nobody on it.
        sameKindOnly: true,
      });
    } catch (error) {
      // Same contract as `consider`: the customer's message and the run are
      // already recorded, so a CRM failure must never reach the webhook.
      this.logger.error(
        `Could not escalate conversation ${conversationId} to the team: ${reasonOf(error)}`,
      );

      return false;
    }
  }

  /** The message that made a person necessary, inside the tenant. */
  private async questionOf(
    workspaceId: string,
    conversationId: string,
  ): Promise<string | null> {
    const row = await this.prisma.message.findFirst({
      where: {
        conversationId,
        workspaceId,
        direction: "INBOUND",
        // The kinds a customer writes; a TEMPLATE row is our own wording
        // echoed back and would alert the team about a question nobody asked.
        kind: { in: ["TEXT", "BUTTON", "INTERACTIVE"] },
        body: { not: null },
      },
      orderBy: { createdAt: "desc" },
      select: { body: true },
    });

    const body = row?.body?.trim() ?? "";

    return body || null;
  }

  private async send(
    workspaceId: string,
    conversationId: string,
    text: string,
    kind: AlertKind,
    plan: RoutingPlan,
    gate: { cooldownMs: number; sameKindOnly: boolean },
  ): Promise<boolean> {
    const conversation = await this.prisma.conversation.findUnique({
      // The thread id came from a row the store already scoped, but a lookup
      // that names the tenant too cannot be talked into another workspace.
      where: { id: conversationId, workspaceId },
      select: {
        accountId: true,
        assignedToUserId: true,
        contact: { select: { profileName: true, waId: true } },
      },
    });

    if (!conversation || conversation.contact === null) return false;

    const recent = await this.prisma.leadAlert.findFirst({
      where: {
        conversationId,
        createdAt: { gt: new Date(Date.now() - gate.cooldownMs) },
        ...(gate.sameKindOnly ? { kind } : {}),
      },
      select: { id: true },
    });

    if (recent) return false;

    const recipient = await this.recipientOf(
      workspaceId,
      conversation.assignedToUserId,
      plan,
    );

    // Nobody to tell is not a failure: the follow-up task strip already carries
    // the lead, and a workspace with no dialable number on the roster gets no
    // alert rather than a failed send in the log.
    if (!recipient) return false;

    const name = plan.alertTemplateName as string;

    // Meta is authoritative for what may be sent. A name that was never synced,
    // or one still awaiting approval, would be refused anyway — reading our own
    // copy first turns that into one line in the log instead of a Graph error.
    const candidates = await this.prisma.messageTemplate.findMany({
      where: { workspaceId, name, status: "APPROVED" },
      select: { language: true },
    });

    // The configured language wins, and otherwise the template in whatever
    // language Meta approved it: `en` against an approved `en_US` is a spelling
    // difference the owner should not have to get right to receive alerts.
    const language =
      candidates.find((row) => row.language === plan.alertTemplateLanguage)?.language ??
      candidates[0]?.language ??
      null;

    if (!language) {
      this.logger.warn(
        `No approved template "${name}" in workspace ${workspaceId}; the alert was not sent.`,
      );
      return false;
    }

    const account = await this.prisma.whatsAppAccount.findFirst({
      where: { id: conversation.accountId, status: { not: "DISCONNECTED" } },
      select: {
        phoneNumberId: true,
        graphVersion: true,
        accessTokenCipher: true,
      },
    });

    // A disconnected number has had its credentials erased; there is nothing to
    // send with. The inbox already tells the owner to reconnect it.
    if (!account?.accessTokenCipher) return false;

    const contact = conversation.contact;
    const customer = contact.profileName?.trim() || contact.waId;

    const components = [
      {
        type: "body",
        parameters: [
          { type: "text", text: recipient.firstName },
          { type: "text", text: customer },
          { type: "text", text: contact.waId },
          { type: "text", text: text.trim().slice(0, MAX_QUESTION_CHARS) },
        ],
      },
    ];

    const row = {
      workspaceId,
      conversationId,
      recipientUserId: recipient.userId,
      recipientPhone: recipient.phone,
      kind,
      templateName: name,
      templateLanguage: language,
    };

    try {
      await this.graph.sendTemplate({
        version: account.graphVersion,
        token: this.box.open(account.accessTokenCipher),
        phoneNumberId: account.phoneNumberId,
        to: recipient.phone,
        name,
        language,
        components,
      });
    } catch (error) {
      // Recorded rather than thrown: the row is the only place a refusal will
      // be read, and it also holds the cooldown so a rejected template cannot
      // become one Graph call per customer message.
      await this.prisma.leadAlert
        .create({ data: { ...row, status: "FAILED", error: reasonOf(error) } })
        .catch(() => undefined);

      this.logger.error(
        `Meta refused the lead alert for conversation ${conversationId}: ${reasonOf(error)}`,
      );
      return false;
    }

    await this.prisma.leadAlert
      .create({ data: { ...row, status: "SENT" } })
      .catch(() => undefined);

    return true;
  }

  /**
   * The person who owns the lead: its assignee, else the employee rotation
   * would hand it to, else the owner.
   *
   * Assignment first, because that is a decision somebody made. The rotation
   * next, so a customer who shares details before the thread is claimed still
   * reaches the person whose job it is — the fallback used to be the owner,
   * and on a workspace whose owner keeps no number of their own the alert died
   * there, with the one employee who could have answered never told anything.
   *
   * The owner is last: better the person who runs the workspace than a lead
   * nobody hears about, but only once no employee can be reached. Being last
   * is the whole point — leads belong to the people hired for them.
   */
  private async recipientOf(
    workspaceId: string,
    assignedToUserId: string | null,
    plan: RoutingPlan,
  ): Promise<Recipient | null> {
    if (assignedToUserId) {
      const assigned = await this.memberWithNumber(workspaceId, assignedToUserId);
      if (assigned) return assigned;
    }

    const rotated = await this.rotationOf(workspaceId, plan.designation, assignedToUserId);
    if (rotated) return rotated;

    const workspace = await this.prisma.workspace.findUnique({
      where: { id: workspaceId },
      select: { ownerId: true },
    });

    if (!workspace || workspace.ownerId === assignedToUserId) return null;

    return this.memberWithNumber(workspaceId, workspace.ownerId);
  }

  /**
   * The employee rotation would hand this lead to.
   *
   * The same roster and the same order `RoundRobin.pick` walks — not an owner,
   * the plan's designation, longest-resting first, ties by id — read instead of
   * claimed. Read, because this runs after the rotation already placed the
   * lead: a second claim would burn a slot and hand the next lead to the wrong
   * person. No designation means every employee is a candidate, which is also
   * what a workspace with no routing configured means.
   */
  private async rotationOf(
    workspaceId: string,
    designation: string | null,
    assignedToUserId: string | null,
  ): Promise<Recipient | null> {
    const members = await this.prisma.workspaceMember.findMany({
      where: {
        workspaceId,
        role: { not: "OWNER" },
        personalWhatsApp: { not: null },
        ...(designation ? { designation } : {}),
        ...(assignedToUserId ? { userId: { not: assignedToUserId } } : {}),
      },
      orderBy: [
        { lastAssignedAt: { sort: "asc", nulls: "first" } },
        { userId: "asc" },
      ],
      select: {
        userId: true,
        personalWhatsApp: true,
        user: { select: { fullName: true } },
      },
    });

    // Walked, not filtered in the query: the digit rule is the same one every
    // other recipient path applies, and the first member it rejects is skipped
    // rather than made the recipient of an alert that cannot be delivered.
    for (const member of members) {
      const reached = reachable({
        userId: member.userId,
        personalWhatsApp: member.personalWhatsApp,
        fullName: member.user.fullName,
      });

      if (reached) return reached;
    }

    return null;
  }

  private async memberWithNumber(
    workspaceId: string,
    userId: string,
  ): Promise<Recipient | null> {
    const member = await this.prisma.workspaceMember.findUnique({
      where: { workspaceId_userId: { workspaceId, userId } },
      select: {
        personalWhatsApp: true,
        user: { select: { fullName: true } },
      },
    });

    return reachable({
      userId,
      personalWhatsApp: member?.personalWhatsApp ?? null,
      fullName: member?.user.fullName ?? null,
    });
  }
}