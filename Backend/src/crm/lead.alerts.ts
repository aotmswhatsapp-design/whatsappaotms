import { Injectable, Logger } from "@nestjs/common";

import { SecretBox } from "../common/crypto/secret-box";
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

function reasonOf(error: unknown): string {
  return error instanceof Error ? error.message : "unknown failure";
}

/**
 * Tells a person, on their own WhatsApp, that a customer is asking about money
 * or about the product.
 *
 * Bound by three rules, all of them deliberate:
 *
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
      await this.send(workspaceId, conversationId, text, kind, plan);
    } catch (error) {
      this.logger.error(
        `Could not alert the team about conversation ${conversationId}: ${reasonOf(error)}`,
      );
    }
  }

  private async send(
    workspaceId: string,
    conversationId: string,
    text: string,
    kind: QuestionKind,
    plan: RoutingPlan,
  ): Promise<void> {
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

    if (!conversation || conversation.contact === null) return;

    const recent = await this.prisma.leadAlert.findFirst({
      where: {
        conversationId,
        createdAt: { gt: new Date(Date.now() - ALERT_COOLDOWN_MS) },
      },
      select: { id: true },
    });

    if (recent) return;

    const recipient = await this.recipientOf(workspaceId, conversation.assignedToUserId);

    // Nobody to tell is not a failure: the follow-up task strip already carries
    // the lead, and an owner who has set no number simply gets no alert.
    if (!recipient) return;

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
      return;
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
    if (!account?.accessTokenCipher) return;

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
      return;
    }

    await this.prisma.leadAlert
      .create({ data: { ...row, status: "SENT" } })
      .catch(() => undefined);
  }

  /**
   * The person who owns the lead, or the owner of the workspace.
   *
   * An assignment is the answer when that member has a number on file. Falling
   * back to the owner rather than skipping keeps a lead from going silent when
   * the assignee has not filled their number in yet — the owner runs the
   * workspace and can hand it on.
   */
  private async recipientOf(
    workspaceId: string,
    assignedToUserId: string | null,
  ): Promise<Recipient | null> {
    if (assignedToUserId) {
      const assigned = await this.memberWithNumber(workspaceId, assignedToUserId);
      if (assigned) return assigned;
    }

    const workspace = await this.prisma.workspace.findUnique({
      where: { id: workspaceId },
      select: { ownerId: true },
    });

    if (!workspace || workspace.ownerId === assignedToUserId) return null;

    return this.memberWithNumber(workspaceId, workspace.ownerId);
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

    const phone = member?.personalWhatsApp?.trim() ?? "";

    // The same rule the follow-up link uses: digits, country code first. A
    // number Meta cannot dial is not an alert, it is a failed send in the log.
    if (!/^\d{8,15}$/.test(phone)) return null;

    return {
      userId,
      phone,
      firstName: member?.user.fullName?.trim().split(/\s+/)[0] || "there",
    };
  }
}