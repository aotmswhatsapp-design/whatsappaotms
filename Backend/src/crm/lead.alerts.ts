import { Injectable, Logger } from "@nestjs/common";

import { SecretBox } from "../common/crypto/secret-box";
import { isDialable } from "../common/phone";
import { InboxGraph } from "../inbox/inbox.graph";
import type { ParsedStatus } from "../inbox/inbox.payload";
import { statusAdvances, statusFor } from "../inbox/inbox.status";
import { windowOpen } from "../inbox/inbox.view";
import { PrismaService } from "../prisma/prisma.service";
import { MetaRequestError } from "../whatsapp/meta-graph";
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
 * How an alert travelled, and therefore what it was allowed to say.
 *
 * `TEXT` is free-form: legal only inside the 24-hour window that the employee
 * opened by writing to the business number first, and unbilled. `TEMPLATE` is
 * Meta-approved wording — the only message a business may start outside that
 * window, and the one Meta charges for.
 */
export type AlertChannel = "TEMPLATE" | "TEXT";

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

/**
 * The text an employee receives inside an open window.
 *
 * A template can carry the same facts, but only in the order and bracket the
 * approved wording dictates; a text can lay them out so the number is a phone
 * number to tap and the question reads as the customer wrote it. That is the
 * point of this path, and the `+` is deliberate: WhatsApp makes a leading-plus
 * number dialable.
 */
export function alertMessage(input: {
  recipient: string;
  designation: string | null;
  customer: string;
  customerWaId: string;
  question: string;
}): string {
  const role = input.designation?.trim()
    ? `${input.recipient} (${input.designation.trim()})`
    : input.recipient;

  return [
    `New lead for ${role}`,
    "",
    `Customer: ${input.customer}`,
    `Phone: +${input.customerWaId}`,
    `Asked: ${input.question.trim().slice(0, MAX_QUESTION_CHARS)}`,
    "",
    `Assigned to: ${input.recipient}`,
  ].join("\n");
}

interface Recipient {
  userId: string;
  phone: string;
  firstName: string;
}

/** What every `lead_alerts` row must say, whichever channel carried it. */
interface AlertRow {
  workspaceId: string;
  conversationId: string;
  recipientUserId: string;
  recipientPhone: string;
  kind: AlertKind;
  channel: AlertChannel;
  templateName: string | null;
  templateLanguage: string | null;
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

/** Meta's numeric code, for a refusal that named one. */
function codeOf(error: unknown): string | null {
  return error instanceof MetaRequestError && error.code !== undefined
    ? String(error.code)
    : null;
}

/** How many alerts the delivery log reads at once. */
const RECENT_LIMIT = 20;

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
 * - **A text when the window is open, a template when it is not.** An employee
 *   who has written to this business number from the same phone has opened the
 *   24-hour window for it, and inside that window a plain text carries the lead
 *   details with no approved wording and no per-message charge — the only route
 *   that still works while Meta withholds billable messages (131042). Outside
 *   it nothing but an approved template may be started, so that path remains.
 *   A text Meta refuses (131047: the window closed between the read and the
 *   send) falls straight back to the template, and the row records which of the
 *   two went so the log never presents one as the other.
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

    // An employee who writes to the business number is a customer of it, and
    // production has exactly that case: the Sales member's own thread asks
    // prices. Alerting somebody about their own question is noise — the log
    // would read "New lead for Jayaveer — Customer: Jayaveer" — and the answer
    // is already in front of them.
    if (recipient.phone === conversation.contact.waId) return false;

    const account = await this.prisma.whatsAppAccount.findFirst({
      where: { id: conversation.accountId, status: { not: "DISCONNECTED" } },
      select: {
        phoneNumberId: true,
        graphVersion: true,
        accessTokenCipher: true,
      },
    });

    // A disconnected number has had its credentials erased; there is nothing to
    // send with, so neither channel is worth pricing the window for. The inbox
    // already tells the owner to reconnect it.
    if (!account?.accessTokenCipher) return false;

    const contact = conversation.contact;
    const customer = contact.profileName?.trim() || contact.waId;
    const question = text.trim().slice(0, MAX_QUESTION_CHARS);
    const token = this.box.open(account.accessTokenCipher);

    const base = {
      workspaceId,
      conversationId,
      recipientUserId: recipient.userId,
      recipientPhone: recipient.phone,
      kind,
    };

    // The window is the employee's, not the customer's: it belongs to whichever
    // thread holds the number being dialled. `null` means nobody on that phone
    // has written to this business number, which is the case the template is
    // for and by far the common one.
    const lastInboundAt = await this.employeeWindow(
      workspaceId,
      conversation.accountId,
      recipient.phone,
    );

    let textFailure: unknown = null;

    if (windowOpen(lastInboundAt)) {
      try {
        // No `contextWamid`: there is no customer message to quote, and a
        // context naming another thread would be refused.
        const wamid = await this.graph.sendText({
          version: account.graphVersion,
          token,
          phoneNumberId: account.phoneNumberId,
          to: recipient.phone,
          body: alertMessage({
            recipient: recipient.firstName,
            designation: plan.designation,
            customer,
            customerWaId: contact.waId,
            question,
          }),
          contextWamid: null,
        });

        await this.accepted(
          { ...base, channel: "TEXT", templateName: null, templateLanguage: null },
          wamid,
        );

        return true;
      } catch (error) {
        // 131047 means the window closed between the read and the send, but a
        // refusal of any kind earns the template's chance: a template is the
        // one message that needs no window, so it is the fallback for all of
        // them. The refusal is kept only if the template is refused too.
        textFailure = error;

        this.logger.warn(
          `The free-form lead alert for conversation ${conversationId} was refused (${reasonOf(error)}); falling back to the template.`,
        );
      }
    }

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
      // With no template to fall back on, the refusal that ended the text is
      // the whole story and the only thing worth recording. It is also what
      // holds the cooldown, so a refused window does not turn into one Graph
      // call per customer message.
      if (textFailure) {
        await this.failed(
          { ...base, channel: "TEXT", templateName: null, templateLanguage: null },
          { code: codeOf(textFailure), message: reasonOf(textFailure) },
        );

        return false;
      }

      this.logger.warn(
        `No approved template "${name}" in workspace ${workspaceId}; the alert was not sent.`,
      );
      return false;
    }

    const components = [
      {
        type: "body",
        parameters: [
          { type: "text", text: recipient.firstName },
          { type: "text", text: customer },
          { type: "text", text: contact.waId },
          { type: "text", text: question },
        ],
      },
    ];

    const templateRow = {
      ...base,
      channel: "TEMPLATE" as const,
      templateName: name,
      templateLanguage: language,
    };

    try {
      // Accepted is not delivered, and the wamid is the only thing a delivery
      // receipt will ever name this send by. Capturing it is what lets the row
      // below stop claiming success the moment Meta says otherwise.
      const wamid = await this.graph.sendTemplate({
        version: account.graphVersion,
        token,
        phoneNumberId: account.phoneNumberId,
        to: recipient.phone,
        name,
        language,
        components,
      });

      await this.accepted(templateRow, wamid);
    } catch (error) {
      await this.failed(templateRow, {
        // The template's own code is the one that says which fix applies; the
        // text's is kept in the sentence when both attempts were refused.
        code: codeOf(error) ?? codeOf(textFailure),
        message: textFailure
          ? `text failed (${reasonOf(textFailure)}); template failed (${reasonOf(error)})`
          : reasonOf(error),
      });

      return false;
    }

    return true;
  }

  /**
   * When the employee last wrote to this business number, or null.
   *
   * Scoped to the account as well as the workspace, and to the phone being
   * dialled. A window belongs to a (business number, customer number) pair: the
   * same person may hold a thread with another business number and that inbound
   * opens nothing here, while a window on a different phone is not the window
   * Meta will honour for this send. Either mistake would be a 131047, so both
   * are excluded rather than discovered afterwards.
   */
  private async employeeWindow(
    workspaceId: string,
    accountId: string,
    phone: string,
  ): Promise<Date | null> {
    // One thread per account and contact, which is the unique index's promise.
    const thread = await this.prisma.conversation.findFirst({
      where: { workspaceId, accountId, contact: { waId: phone } },
      select: { lastInboundAt: true },
    });

    return thread?.lastInboundAt ?? null;
  }

  /**
   * The row a send Meta accepted leaves behind: `PENDING`, carrying the only
   * key a receipt can ever be matched on.
   */
  private async accepted(row: AlertRow, wamid: string): Promise<void> {
    await this.prisma.leadAlert
      .create({ data: { ...row, status: "PENDING", wamid } })
      .catch((error: unknown) => {
        // Without this row the receipt for this send has nowhere to land, so
        // losing it is worth a line in the log rather than a silent gap.
        this.logger.error(
          `Meta accepted the lead alert for conversation ${row.conversationId} but it could not be recorded: ${reasonOf(error)}`,
        );
      });
  }

  /**
   * The row a refusal leaves behind.
   *
   * Recorded rather than thrown: the row is the only place a refusal will be
   * read, and it also holds the cooldown so a refused alert cannot become one
   * Graph call per customer message.
   */
  private async failed(
    row: AlertRow,
    failure: { code: string | null; message: string },
  ): Promise<void> {
    await this.prisma.leadAlert
      .create({
        data: {
          ...row,
          status: "FAILED",
          errorCode: failure.code,
          error: failure.message,
        },
      })
      .catch(() => undefined);

    this.logger.error(
      `Meta refused the lead alert for conversation ${row.conversationId}: ${failure.message}`,
    );
  }

  /**
   * Meta's word on a template this class sent.
   *
   * The inbox store applies the same receipts, but a lead alert is not a
   * `messages` row — it is addressed to an employee and written here. Without
   * this, a send Meta refused stayed `SENT` for good, which is exactly how a
   * payment refusal went unnoticed while every customer was told the team had
   * been asked.
   *
   * Never throws: this runs inside a delivery webhook, and a receipt is not
   * worth a 500 that Meta would only retry.
   */
  async applyStatuses(
    workspaceId: string,
    statuses: ParsedStatus[],
  ): Promise<void> {
    for (const status of statuses) {
      try {
        await this.applyStatus(workspaceId, status);
      } catch (error) {
        this.logger.error(
          `Could not record a delivery status for workspace ${workspaceId}: ${reasonOf(error)}`,
        );
      }
    }
  }

  /**
   * The last few alerts this workspace sent, newest first.
   *
   * Read by the CRM's delivery log, which exists because a send Meta accepted
   * and then refused looked exactly like one that arrived. `trackable` says
   * whether the row ever stored a wamid: a row without one predates this and
   * its status is a claim, not a receipt.
   */
  async recent(workspaceId: string, take = RECENT_LIMIT) {
    const rows = await this.prisma.leadAlert.findMany({
      where: { workspaceId },
      orderBy: { createdAt: "desc" },
      take: Math.min(Math.max(take, 1), 50),
      select: {
        id: true,
        kind: true,
        channel: true,
        status: true,
        recipientPhone: true,
        templateName: true,
        templateLanguage: true,
        wamid: true,
        errorCode: true,
        error: true,
        createdAt: true,
        sentAt: true,
        deliveredAt: true,
        readAt: true,
        recipient: { select: { fullName: true } },
        conversation: {
          select: { contact: { select: { profileName: true, waId: true } } },
        },
      },
    });

    return rows.map((row) => ({
      id: row.id,
      kind: row.kind,
      channel: row.channel,
      status: row.status,
      recipientPhone: row.recipientPhone,
      recipientName: row.recipient?.fullName ?? null,
      customerName: row.conversation?.contact?.profileName ?? null,
      customerWaId: row.conversation?.contact?.waId ?? null,
      templateName: row.templateName,
      templateLanguage: row.templateLanguage,
      trackable: row.wamid !== null,
      errorCode: row.errorCode,
      error: row.error,
      createdAt: row.createdAt,
      sentAt: row.sentAt,
      deliveredAt: row.deliveredAt,
      readAt: row.readAt,
    }));
  }

  /** One receipt, applied only to the row it names and only forwards. */
  private async applyStatus(
    workspaceId: string,
    status: ParsedStatus,
  ): Promise<void> {
    const row = await this.prisma.leadAlert.findUnique({
      where: { wamid: status.wamid },
      select: { id: true, workspaceId: true, status: true, deliveredAt: true },
    });

    // The tenant check is what keeps one workspace's receipt from editing
    // another's row: the wamid is Meta's id, and this is the only place a
    // stored one is trusted to name a row.
    if (!row || row.workspaceId !== workspaceId) return;
    if (!statusAdvances(row.status, status.status)) return;

    const now = new Date();

    await this.prisma.leadAlert.update({
      where: { id: row.id },
      data:
        status.status === "failed"
          ? {
              status: "FAILED",
              error: status.error ?? "Meta rejected this message.",
              errorCode: status.code,
            }
          : {
              status: statusFor(status.status),
              ...(status.status === "sent" ? { sentAt: now } : {}),
              ...(status.status === "delivered" ? { deliveredAt: now } : {}),
              // A "read" implies "delivered": Meta may skip the middle event.
              ...(status.status === "read"
                ? { readAt: now, deliveredAt: row.deliveredAt ?? now }
                : {}),
            },
    });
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