import {
  ConflictException,
  HttpException,
  Injectable,
  Logger,
  Optional,
} from "@nestjs/common";
import type { Agent } from "@prisma/client";

import { cardTurn, type CardTurn } from "../bots/bot.reply";
import type { BotCard, BotFlow } from "../bots/bot.card";
import { fallbackCard, staysQuiet } from "../bots/bot.route";
import { ruleReply } from "../bots/bot.rules";
import { BotStore } from "../bots/bot.store";
import { CrmSettingsService } from "../crm/crm.settings";
import { LeadAlerts } from "../crm/lead.alerts";
import { InboxSender, type SendTarget } from "../inbox/inbox.sender";
import { windowOpen, type MessageView } from "../inbox/inbox.view";
import { PrismaService } from "../prisma/prisma.service";
import { AgentRouter } from "./agent.router";
import { ChatModel } from "./ai.chat";
import { DocumentsService } from "./documents/documents.service";
import {
  detectLanguage,
  type DetectedLanguage,
  type LanguageCode,
} from "./language.detect";
import { mayLift } from "./pause.lifecycle";
import { answers } from "./reply.mode";
import { handoffLine, matchesEscalation, productAskLine, showsProduct } from "./reply.prompt";
import { RetrievalService } from "./retrieval.service";
import { answerFrom } from "./search/answer";
import { HISTORY_ROWS, historyOf, type HistoryTurn } from "./search/history";
import { RETURN_GAP_MS, WELCOME_BACK, welcomeBackFrom } from "./welcome.back";

/**
 * When a claim is old enough to be treated as abandoned. Answering is now
 * local retrieval plus one HTTP send, so a claim this old is far more likely to
 * belong to a dead process than to one still working.
 */
const STALE_MS = 600_000;

/** After this many interruptions the run is left FAILED rather than looped. */
const MAX_ATTEMPTS = 2;

/**
 * How many of our own messages a tap is matched against.
 *
 * Deep enough for a long conversation — several cards, several answers between
 * them — and still one indexed read. A card older than this is found through
 * the flow itself, so the number bounds the work, not which taps work.
 */
const OUTBOUND_DEPTH = 50;

export interface ClaimedRun {
  id: string;
  workspaceId: string;
  agentId: string;
  conversationId: string | null;
  inboundMessageId: string | null;
}

/**
 * What one run has cost so far. Only wall-clock is recorded: answering is
 * local, so there is no vendor spend to attribute, and the token columns on
 * `agent_runs` keep their defaults.
 */
export interface RunUsage {
  latencyMs?: number;
}

/**
 * Turns one queued run into one WhatsApp message, or into a recorded reason
 * why there is none.
 *
 * Every exit writes a terminal status, so the Activity tab can always say what
 * happened: `SENT`, or `SKIPPED` with `paused`, `superseded`, `window-closed`,
 * `no-agent`, `no-context`, `handoff` or `unavailable`. `FAILED` is left for a
 * run that could not be attempted at all — a failure while answering is a
 * handoff, because the customer is owed a person rather than silence.
 */
@Injectable()
export class ReplyService {
  private readonly logger = new Logger(ReplyService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly sender: InboxSender,
    private readonly retrieval: RetrievalService,
    private readonly router: AgentRouter,
    private readonly store: BotStore,
    private readonly documents: DocumentsService,
    private readonly settings: CrmSettingsService,
    private readonly alerts: LeadAlerts,
    /** Absent on a deployment with no key: the extractive answer is the reply. */
    @Optional() private readonly ai?: ChatModel,
  ) {}

  /**
   * One row at a time, atomically. `SKIP LOCKED` is what lets two ticks — or
   * two processes sharing the pooler — never claim the same run.
   */
  async claim(): Promise<ClaimedRun | null> {
    const rows = await this.prisma.$queryRaw<ClaimedRun[]>`
      UPDATE agent_runs
         SET status = 'CLAIMED', claimed_at = now()
       WHERE id = (
         SELECT id
           FROM agent_runs
          WHERE status = 'QUEUED'
          ORDER BY created_at
          LIMIT 1
          FOR UPDATE SKIP LOCKED
       )
      RETURNING id,
                workspace_id        AS "workspaceId",
                agent_id            AS "agentId",
                conversation_id     AS "conversationId",
                inbound_message_id  AS "inboundMessageId"
    `;

    return rows[0] ?? null;
  }

  /** A claim older than the timeout means the process died mid-call. */
  async releaseStale(): Promise<number> {
    const stale = await this.prisma.agentRun.findMany({
      where: {
        status: "CLAIMED",
        claimedAt: { lt: new Date(Date.now() - STALE_MS) },
      },
      select: { id: true, attempts: true, claimedAt: true },
    });

    let recovered = 0;

    for (const row of stale) {
      // Conditional on the exact claim that went stale: between the read above
      // and this write the sweep of another process can have requeued the row
      // and a worker can have claimed it again, and matching on `CLAIMED`
      // alone would drag that fresh claim back into the queue mid-answer.
      const result = await this.prisma.agentRun.updateMany({
        where: { id: row.id, status: "CLAIMED", claimedAt: row.claimedAt },
        data:
          row.attempts >= MAX_ATTEMPTS
            ? {
                status: "FAILED",
                error: "The reply was interrupted twice and will not be retried.",
              }
            : { status: "QUEUED", claimedAt: null, attempts: { increment: 1 } },
      });

      recovered += result.count;
    }

    return recovered;
  }

  /**
   * Never throws: the runner's only job is to keep ticking.
   *
   * `attempt` records a terminal status on every path it controls, but the
   * reads and early skips before it are unguarded — a rejected `findUnique`
   * would leave the run `CLAIMED` until the sweep, and the sweep is minutes
   * away. This boundary turns any such rejection into a recorded failure.
   */
  async answer(run: ClaimedRun): Promise<void> {
    try {
      await this.attempt(run);
    } catch (error) {
      await this.prisma.agentRun
        .update({
          where: { id: run.id },
          data: { status: "FAILED", error: sentenceOf(error) },
        })
        .catch(() => undefined);
    }
  }

  /** The gates, the model call and the send, in cheapest-first order. */
  private async attempt(run: ClaimedRun): Promise<void> {
    const started = Date.now();

    const row = await this.prisma.agentRun.findUnique({
      where: { id: run.id },
      include: { agent: true },
    });

    if (!row?.conversationId) {
      await this.skip(run.id, "no-agent");
      return;
    }

    const conversation = await this.prisma.conversation.findUnique({
      where: { id: row.conversationId },
      select: {
        id: true,
        workspaceId: true,
        accountId: true,
        agentId: true,
        aiPausedAt: true,
        aiPauseReason: true,
        lastInboundAt: true,
        contact: { select: { waId: true } },
        // Who may be answered at all, read with the thread so the decision
        // needs no second query and cannot straddle a settings change.
        workspace: { select: { replyMode: true, allowedNumbers: true } },
        account: {
          select: {
            channel: true,
            externalId: true,
            whatsapp: {
              select: { phoneNumberId: true, graphVersion: true, accessTokenCipher: true },
            },
            instagram: { select: { graphVersion: true, accessTokenCipher: true } },
          },
        },
      },
    });

    if (!conversation) {
      await this.skip(run.id, "no-agent");
      return;
    }

    // First gate, and the cheapest: whether this workspace is talking to
    // everyone or only to the numbers a person listed. A refused message is
    // not lost — it is stored, unread and answerable by hand like any other.
    // The refusal is recorded rather than dropped, so the Activity tab can
    // say why a customer got no answer instead of leaving it a mystery.
    //
    // It sits above the pause gate on purpose: an unlisted thread must not be
    // left looking paused, and a pause it never had is not this gate's to lift.
    if (
      !answers(
        conversation.workspace.replyMode,
        conversation.workspace.allowedNumbers,
        conversation.contact.waId,
      )
    ) {
      await this.skip(run.id, "test-mode");
      return;
    }

    // The account's row survives a disconnect so the thread stays readable, but
    // its token does not. Answering through it is impossible, and failing here
    // keeps the run's record honest instead of letting the sender throw.
    const { account } = conversation;
    const credentials =
      account.channel === "INSTAGRAM" ? account.instagram : account.whatsapp;

    if (!credentials?.accessTokenCipher) {
      await this.skip(run.id, "no-channel");
      return;
    }

    const target: SendTarget = {
      workspaceId: conversation.workspaceId,
      conversationId: conversation.id,
      waId: conversation.contact.waId,
      account: {
        channel: account.channel,
        phoneNumberId: account.whatsapp?.phoneNumberId ?? null,
        instagramId: account.channel === "INSTAGRAM" ? account.externalId : null,
        graphVersion: credentials.graphVersion,
        accessTokenCipher: credentials.accessTokenCipher,
      },
    };

    // Cheapest first: two of these are one column and a comparison. The agent
    // gate is not one of them — who answers is decided below, and a run queued
    // with an agent that has since been switched off can still be routed to
    // one that is answering.
    if (conversation.aiPausedAt) {
      // A handoff is not a verdict on the thread, only on one message: its
      // pause runs out, and the customer's next question is answered normally.
      // A pause a person set is theirs to clear, so the lift refuses it.
      if (!(await this.liftExpiredPause(conversation))) {
        await this.skip(run.id, "paused");
        return;
      }
    }

    // A burst of three messages is one answer, for the last of them. A newer
    // sibling suppresses this run while it is waiting, being worked on, or
    // already answered — `SENT` included, or a newest message that finished
    // first would let every older sibling answer too. `FAILED` is left out, so
    // a newest run that failed does not suppress siblings that have not looked
    // yet — but a sibling that already skipped stays skipped, so the burst can
    // end up unanswered when the newest run fails after the others are done.
    // That is the vendor failing, which would have failed the older runs too.
    // The `id` tie-break covers one delivery whose rows share a `createdAt`.
    const newer = await this.prisma.agentRun.count({
      where: {
        conversationId: conversation.id,
        status: { in: ["QUEUED", "CLAIMED", "SENT"] },
        OR: [
          { createdAt: { gt: row.createdAt } },
          { createdAt: row.createdAt, id: { gt: row.id } },
        ],
      },
    });

    if (newer > 0) {
      await this.skip(run.id, "superseded");
      return;
    }

    if (!windowOpen(conversation.lastInboundAt)) {
      await this.skip(run.id, "window-closed");
      return;
    }

    const inbound = row.inboundMessageId
      ? await this.prisma.message.findUnique({
          where: { id: row.inboundMessageId },
          select: { body: true, payload: true, kind: true },
        })
      : null;

    const question = (inbound?.body ?? "").trim();

    if (!question) {
      // A picture, a video or a file with nothing typed under it is a question
      // the customer has not put into words. There is no text to search the
      // knowledge base with, so the only useful reply is to ask which product
      // it shows — without this the run was recorded `no-context` and nobody
      // ever answered. What they type back, "DURA+", is a keyword like any
      // other, and that card carries the pictures and the brochure.
      //
      // A switched-off agent keeps its silence: the question would be asked by
      // an assistant the business has turned off.
      if (showsProduct(inbound?.kind) && row.agent.isActive) {
        await this.askForProduct(
          run.id,
          conversation.id,
          target,
          row.agent.id,
          row.inboundMessageId,
          started,
        );
        return;
      }

      await this.skip(run.id, "no-context");
      return;
    }

    // Decided once, from the message itself, and carried into every line that
    // could be sent: the reply, and the handoff if there is to be one. A
    // customer who wrote Telugu is answered in Telugu or not at all — an
    // English apology is the same as no apology.
    const language = detectLanguage(question);

    // Who answers. A thread keeps the agent that already owns it — the common
    // path, and it asks nobody — and only a thread that is new, or whose agent
    // was switched off, is decided here. A question the word overlap settles
    // is decided by it; one it cannot is put to the model, which is the only
    // case where a model can read it better.
    const routing = await this.router.chooseSmart({
      channelAccountId: conversation.accountId,
      agentId: conversation.agentId,
      question,
    });

    if (!routing.agentId) {
      await this.skip(run.id, "no-agent");
      return;
    }

    let agent: Agent = row.agent;

    if (routing.agentId !== agent.id) {
      const next = await this.prisma.agent.findUnique({
        where: { id: routing.agentId },
      });

      if (!next) {
        await this.skip(run.id, "no-agent");
        return;
      }

      agent = next;

      // The run records the agent that answered, not the one it was queued
      // with: the Activity tab is the record of what actually happened.
      await this.prisma.agentRun
        .update({ where: { id: run.id }, data: { agentId: next.id } })
        .catch(() => undefined);
    }

    // Bind the thread, but never over another answer's decision: the write is
    // conditional on the owner this attempt read, so a concurrent first reply
    // cannot be overwritten by a later one.
    if (conversation.agentId !== agent.id) {
      await this.prisma.conversation
        .updateMany({
          where: { id: conversation.id, agentId: conversation.agentId },
          data: { agentId: agent.id },
        })
        .catch(() => undefined);
    }

    // The router only names active agents, but one can still be switched off
    // between its read and this line.
    if (!agent.isActive) {
      await this.skip(run.id, "no-agent");
      return;
    }

    // The flow is read before the tap because the tap needs it: the id is looked
    // up in what we already sent, and — for a card that has scrolled past the
    // window we read — in the business's wording as it stands now.
    const flow = await this.flowOf(agent.id);

    // A tap is answered by the card it came from, not by a search for the words
    // printed on the button. This waits until after routing because a tap can
    // be the first thing a customer ever says — a template quick reply — and
    // then the thread still needs an agent. Anything the card does not claim —
    // "do you deliver?" typed under a menu — falls through to the answer below.
    //
    // Which card it came from is not decided by the newest message: a customer
    // can scroll back to a menu from last week and tap it, and that tap means
    // what it meant then.
    const turn = cardTurn({
      body: inbound?.body ?? null,
      payload: inbound?.payload ?? null,
      outbound: await this.sentPayloads(conversation.id),
      flow,
    });

    if (turn.kind !== "none") {
      await this.act(
        run.id,
        conversation.id,
        target,
        agent.id,
        turn,
        started,
        language.code,
      );
      return;
    }

    // After the cards, because a card's own action is the business's answer and
    // cannot be overruled by a keyword that happens to appear on its button: a
    // "Talk to staff" button hands off because its action says so, and a
    // "Pricing" button sends the price list even where "price" is a keyword. A
    // complaint typed under a menu still escalates. Before the model, because a
    // complaint must never depend on what a model decides to say about it.
    if (matchesEscalation(question, agent.escalateKeywords)) {
      await this.handoff(run.id, conversation.id, target, agent.id, "handoff", {
        language: language.code,
      });
      return;
    }

    // A keyword rule answers before the knowledge base is searched: the business
    // wrote both the trigger and the card, so the sentence is theirs and cannot
    // be contradicted by a retrieval miss. After the tap check on purpose — a
    // customer picking a button meant exactly that button, not a keyword.
    const ruled = flow ? ruleReply(flow, question) : null;

    if (flow && ruled) {
      // The one card whose wording cannot be the same for everybody. A rule
      // that answers "linea" replies with what was asked about; only a
      // greeting gets the returning-customer treatment.
      const card = await this.greetingFor({
        flow,
        card: ruled.card,
        conversationId: conversation.id,
        currentId: row.inboundMessageId,
        agent,
        language,
        question,
      });

      await this.act(
        run.id,
        conversation.id,
        target,
        agent.id,
        { kind: "card", flow, card },
        started,
        language.code,
      );
      return;
    }

    // A file the customer asked for by name leaves as the file itself. After the
    // business's own cards and keyword rules, because those are sentences the
    // owner wrote for exactly this question, and before retrieval, because no
    // chunk can hand over a PDF. A request that names no file — or one the agent
    // does not have, or one too large to send — is not an error here: the answer
    // below is the reply, exactly as it would have been.
    const document = await this.documents.deliver({
      workspaceId: conversation.workspaceId,
      agentId: agent.id,
      question,
      target,
    });

    if (document.sent) {
      // Deliberately not swallowed, unlike the writes below. If this one fails
      // the run must end FAILED: left CLAIMED, the sweep would requeue it and
      // the customer would receive the same file twice.
      await this.prisma.agentRun.update({
        where: { id: run.id },
        data: {
          status: "SENT",
          outboundMessageId: document.messageId,
          latencyMs: Date.now() - started,
          reason: null,
          error: null,
        },
      });
      return;
    }

    // A bot with no training material has nothing true to say about a message
    // that names no card, so its own menu is the answer. Here — after the
    // business's cards, keywords and files, which all know better — and before
    // retrieval, which would otherwise put the thread in the team's queue and
    // pause it over a sentence a catalogue bot was never able to answer.
    if (flow) {
      const trained = await this.hasReadySource(agent.id);
      const menu = fallbackCard(flow, trained);

      if (menu) {
        await this.act(
          run.id,
          conversation.id,
          target,
          agent.id,
          { kind: "card", flow, card: menu },
          started,
          language.code,
        );
        return;
      }

      // The owner deleted the entry card, and there is no material to search:
      // this bot answers what its cards, keywords and files name, and nothing
      // else. A sentence none of them know is the customer thinking aloud, and
      // the one reply it must not get is a promise of a person who was never
      // asked — so the run is closed here, unanswered, rather than handed off.
      if (staysQuiet(flow, trained)) {
        await this.skip(run.id, "no-match", {
          latencyMs: Date.now() - started,
        });
        return;
      }
    }

    try {
      // Cosmetic and already failure-tolerant; it must never stop a reply.
      await this.sender.typing(target);
    } catch {
      // ignore
    }

    // Set once the customer actually has the answer. A failure after this
    // point is bookkeeping, and must never become a handoff — the customer
    // would read a real reply followed by "I can't answer that".
    let delivered: string | null = null;

    try {
      const { chunks } = await this.retrieval.search(
        { agentId: agent.id, workspaceId: conversation.workspaceId },
        question,
      );

      // Read here rather than with the conversation: it is one indexed query,
      // and every gate above — test mode, pause, a burst, a closed window, a
      // tap, a keyword — has already returned without needing it.
      const history = await this.earlierTurns(
        conversation.id,
        row.inboundMessageId,
      );

      // Two engines in one decision: the model writes the reply from the
      // material, and the business's own sentences answer when it cannot. Both
      // are cleaned, length-capped and link-stripped inside `answerFrom`, so
      // this call site never learns which one spoke — and never has to.
      const answer = await answerFrom({
        agent: {
          name: agent.name,
          systemPrompt: agent.systemPrompt,
          model: agent.model,
          maxReplyChars: agent.maxReplyChars,
        },
        question,
        chunks,
        language,
        history,
        chatter: this.ai,
      });

      // Neither engine found an answer: nothing was retrieved, or nothing in
      // it speaks to the question. One fixed line in the customer's own
      // language, a paused thread, and a place in the team's queue.
      if (!answer.ok) {
        // A picture, a video or a file that answered nothing is a design the
        // customer showed without naming. "Is this model available" typed
        // under a photograph is exactly that, and the useful reply is the
        // question back rather than a handoff: what they type next, "DURA+",
        // is a keyword like any other, and its card carries the media.
        if (showsProduct(inbound?.kind)) {
          await this.askForProduct(
            run.id,
            conversation.id,
            target,
            agent.id,
            row.inboundMessageId,
            started,
            language.code,
          );
          return;
        }

        await this.handoff(
          run.id,
          conversation.id,
          target,
          agent.id,
          "no-context",
          { usage: { latencyMs: Date.now() - started }, language: language.code },
        );
        return;
      }

      const sent = await this.sender.text({
        ...target,
        body: answer.body,
        quote: null,
        agentId: agent.id,
      });

      delivered = sent.id;

      await this.prisma.agentRun.update({
        where: { id: run.id },
        data: {
          status: "SENT",
          outboundMessageId: sent.id,
          latencyMs: Date.now() - started,
          reason: null,
          error: null,
        },
      });
    } catch (error) {
      // The reply is already in the customer's thread. Record that it went out
      // and why the write failed, rather than sending a second, contradictory
      // message as a handoff.
      if (delivered) {
        await this.prisma.agentRun
          .update({
            where: { id: run.id },
            data: {
              status: "SENT",
              outboundMessageId: delivered,
              error: sentenceOf(error),
              latencyMs: Date.now() - started,
            },
          })
          .catch(() => undefined);
        return;
      }

      // The window can close between the gate and the send.
      if (error instanceof ConflictException) {
        await this.skip(run.id, "window-closed", {
          latencyMs: Date.now() - started,
        });
        return;
      }

      // Nothing answered, so worse than a wrong answer would have been: the
      // customer gets the fixed line and the thread becomes a person's work.
      // The failure's sentence is kept on the run — that is the only place it
      // will be read.
      await this.handoff(
        run.id,
        conversation.id,
        target,
        agent.id,
        "unavailable",
        {
          usage: { latencyMs: Date.now() - started },
          note: sentenceOf(error),
          language: language.code,
        },
      );
    }
  }

  // History is no longer read here: an extractive answer has no prompt to
  // carry turns into. The conversation engine reads them for repeat detection
  // and for the selected menu, which is a different question from "what did
  // the customer say three messages ago".

  /**
   * Whether this agent has anything indexed to answer from.
   *
   * Asked only by a message that reached the end of the flow without an
   * answer, so it costs one indexed count on the rare path — and it is what
   * separates a catalogue bot, whose menu is its whole answer, from an
   * assistant that must stay silent when its material says nothing.
   */
  private async hasReadySource(agentId: string): Promise<boolean> {
    const ready = await this.prisma.knowledgeSource.count({
      where: { agentId, status: "READY" },
    });

    return ready > 0;
  }

  /**
   * The agent's flow as it is stored now, or null.
   *
   * Read here rather than carried on the run because it is the business's
   * current wording: a card edited five seconds ago is the one that should
   * answer. A database that cannot be read (a missing table, a dropped
   * connection) means "no flow" rather than a handoff — every caller has a way
   * to answer without one.
   */
  private async flowOf(agentId: string): Promise<BotFlow | null> {
    try {
      return await this.store.read(agentId);
    } catch {
      return null;
    }
  }

  /**
   * The payloads of what we sent, newest first.
   *
   * A tap answers the card it was drawn on, whenever that card arrived: a
   * customer who scrolls back to last week's menu and taps "Drinks" means what
   * they meant then. Each card leaves its flow and its own id behind, so a
   * bounded read finds it — and a card sent before the window still routes,
   * through the flow the caller passes in.
   *
   * A message that carries no snapshot — an answer, a handoff line, a location
   * — is skipped by the lookup rather than ending it.
   */
  private async sentPayloads(conversationId: string): Promise<unknown[]> {
    const rows = await this.prisma.message.findMany({
      where: { conversationId, direction: "OUTBOUND" },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: OUTBOUND_DEPTH,
      select: { payload: true },
    });

    return rows.map((row) => row.payload);
  }

  /**
   * The card a keyword rule sends: the business's own, or — for the entry card
   * of a customer who has been away — the returning version with one remembered
   * line in front of it.
   *
   * Only the entry card is treated this way. Every other rule answers the
   * question that was asked, and a greeting stapled to it would be the bot
   * talking about itself instead of about the product.
   *
   * Nothing here can fail the greeting. A missing card, an unreadable thread or
   * a model that says nothing all leave the entry card, which is the answer
   * this customer would have got before any of this existed.
   */
  private async greetingFor(input: {
    flow: BotFlow;
    card: BotCard;
    conversationId: string;
    currentId: string | null;
    agent: Agent;
    language: DetectedLanguage;
    question: string;
  }): Promise<BotCard> {
    const { flow, card } = input;

    if (card.id !== flow.rootCardId) return card;

    const returning = flow.returnCardId
      ? flow.cards.find((row) => row.id === flow.returnCardId)
      : null;

    if (!returning) return card;

    if (!(await this.awayFor(input.conversationId, input.currentId))) return card;

    const line = await welcomeBackFrom({
      agentName: input.agent.name,
      systemPrompt: input.agent.systemPrompt,
      model: input.agent.model,
      question: input.question,
      history: await this.earlierTurns(input.conversationId, input.currentId),
      language: input.language,
      chatter: this.ai,
    });

    // The line in front of the business's own wording, never instead of it:
    // without one, the fixed sentence still tells the customer they are
    // remembered, and the menu under it is identical either way.
    return {
      ...returning,
      info: `${line ?? WELCOME_BACK}\n\n${returning.info}`.trim(),
    };
  }

  /**
   * Has this customer been away long enough for a greeting to be a return?
   *
   * The newest inbound message before the one being answered is the measure: a
   * customer who wrote ten minutes ago is still in the conversation, and one
   * who wrote yesterday morning is not. An unreadable thread answers `false`,
   * because a wrong "welcome back" is worse than a plain welcome.
   */
  private async awayFor(
    conversationId: string,
    currentId: string | null,
  ): Promise<boolean> {
    try {
      const previous = await this.prisma.message.findFirst({
        where: {
          conversationId,
          direction: "INBOUND",
          ...(currentId ? { id: { not: currentId } } : {}),
        },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        select: { createdAt: true },
      });

      if (!previous) return false;

      return Date.now() - previous.createdAt.getTime() >= RETURN_GAP_MS;
    } catch {
      return false;
    }
  }

  /**
   * Asks a customer which product the picture they sent shows.
   *
   * The language is the last thing *they* typed: a photo carries no script of
   * its own, and a thread with nothing said in it falls back to the business's
   * own language, exactly as every other fixed line does. A caller that has
   * already read the language passes it, so a caption is not measured twice.
   *
   * Sent through `act`, so a refused send ends in a handoff rather than in
   * silence — a customer whose picture went unanswered is a person's work.
   */
  private async askForProduct(
    runId: string,
    conversationId: string,
    target: SendTarget,
    agentId: string,
    currentId: string | null,
    started: number,
    given?: LanguageCode,
  ): Promise<void> {
    let code = given;

    if (!code) {
      const spoken = await this.earlierTurns(conversationId, currentId);
      const last = spoken.filter((turn) => turn.role === "user").at(-1);
      code = detectLanguage(last?.content ?? "").code;
    }

    await this.act(
      runId,
      conversationId,
      target,
      agentId,
      { kind: "say", body: productAskLine(code) },
      started,
      code,
    );
  }

  /**
   * The last few things said in this thread, oldest first.
   *
   * Excludes the message being answered: it travels as the question, and a
   * prompt that carries it twice reads as a customer repeating themselves.
   * Deleted rows are left out — a bubble the team hid is not something the
   * reply should keep speaking about — and so is anything with no body, which
   * is every card menu and every brochure sent.
   *
   * A read that fails is no memory rather than no reply: the answer below still
   * has the material and the question, which is what it answered with before.
   */
  private async earlierTurns(
    conversationId: string,
    currentId: string | null,
  ): Promise<HistoryTurn[]> {
    try {
      const rows = await this.prisma.message.findMany({
        where: {
          conversationId,
          deletedAt: null,
          body: { not: null },
          ...(currentId ? { id: { not: currentId } } : {}),
        },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        take: HISTORY_ROWS,
        select: { direction: true, body: true },
      });

      return historyOf(rows);
    } catch {
      return [];
    }
  }

  /**
   * The effect of a tap. Every branch ends the run: a sentence and a card are
   * `SENT`, a handoff is `SKIPPED` with the thread paused.
   *
   * A refused send becomes a handoff rather than silence — Meta rejecting a
   * card means the customer's tap went nowhere, which is a person's problem to
   * pick up, exactly like a failed answer.
   */
  private async act(
    runId: string,
    conversationId: string,
    target: SendTarget,
    agentId: string,
    turn: Exclude<CardTurn, { kind: "none" }>,
    started: number,
    language: LanguageCode,
  ): Promise<void> {
    if (turn.kind === "handoff") {
      await this.handoff(runId, conversationId, target, agentId, "handoff", {
        usage: { latencyMs: Date.now() - started },
        language,
      });
      return;
    }

    // The read receipt and "typing…" before a card, not only before a written
    // answer: a tap used to be answered by a card that appeared with no sign
    // the customer had been seen. Its own catch, because the one below turns a
    // failed send into a handoff — a refused bubble must never cost a card that
    // would have arrived.
    try {
      await this.sender.typing(target);
    } catch {
      // ignore
    }

    try {
      // A tap can ask for several cards — a category whose ranges each carry
      // their own brochure — so what goes on the wire is decided in one place.
      const sent = await this.deliver(target, agentId, turn);

      await this.prisma.agentRun.update({
        where: { id: runId },
        data: {
          status: "SENT",
          outboundMessageId: sent.id,
          latencyMs: Date.now() - started,
          reason: null,
          error: null,
        },
      });
    } catch (error) {
      // The window can close between the gate above and this send.
      if (error instanceof ConflictException) {
        await this.skip(runId, "window-closed", {
          latencyMs: Date.now() - started,
        });
        return;
      }

      await this.handoff(
        runId,
        conversationId,
        target,
        agentId,
        "unavailable",
        { usage: { latencyMs: Date.now() - started }, note: sentenceOf(error), language },
      );
    }
  }

  /**
   * What a turn puts on the wire, and the message the run records.
   *
   * A card can leave as several messages — its files, then its pictures, then
   * the card — so "the message we sent" is the card's own, not the first
   * bubble. A run of cards is sent in the order the owner chose and recorded as
   * the last one: that is the copy the customer's next tap is nearest to.
   */
  private async deliver(
    target: SendTarget,
    agentId: string,
    /* A handoff is answered before this: it pauses the thread, it sends nothing. */
    turn: Extract<CardTurn, { kind: "say" | "card" | "cards" }>,
  ): Promise<MessageView> {
    if (turn.kind === "say") {
      return this.sender.text({ ...target, body: turn.body, quote: null, agentId });
    }

    if (turn.kind === "card") {
      return this.sendCard(target, agentId, turn.flow, turn.card);
    }

    const [first, ...rest] = turn.cards;

    let last = await this.sendCard(target, agentId, turn.flow, first);

    // Sequential on purpose: the order carries meaning, and Meta would
    // re-order two sends made at once. Each snapshot holds the whole flow, so a
    // tap under the first card still routes after the last one arrives.
    for (const card of rest) {
      last = await this.sendCard(target, agentId, turn.flow, card);
    }

    return last;
  }

  /** One card, however many messages it takes. */
  private async sendCard(
    target: SendTarget,
    agentId: string,
    flow: BotFlow,
    card: BotCard,
  ): Promise<MessageView> {
    const { message } = await this.sender.interactive({
      ...target,
      flow,
      card,
      quote: null,
      agentId,
    });

    return message;
  }

  /**
   * One fixed line, then the thread is paused. A handoff is a success for the
   * customer even though the run is `SKIPPED`: nobody was answered wrongly.
   */
  private async handoff(
    runId: string,
    conversationId: string,
    target: SendTarget,
    agentId: string,
    reason: string,
    options: {
      usage?: RunUsage;
      /** Why the AI could not answer, when it failed rather than found nothing. */
      note?: string;
      /** The customer's language, so the apology is in it. */
      language?: LanguageCode;
    } = {},
  ): Promise<void> {
    const { usage = {}, note, language } = options;

    await this.pause(conversationId, reason);

    // Before the customer's line, because that line reports the outcome: the
    // handoff sentence claims a person was asked, and may only claim that when
    // Meta accepted the alert. The thread is already paused and queued, so a
    // refused or slow alert costs the wording, never the lead.
    const notified = await this.tellTheTeam(target.workspaceId, conversationId);

    try {
      const sent = await this.sender.text({
        ...target,
        body: handoffLine(language, notified),
        quote: null,
        agentId,
      });

      await this.prisma.agentRun.update({
        where: { id: runId },
        data: {
          status: "SKIPPED",
          reason,
          outboundMessageId: sent.id,
          error: note ?? null,
          ...usage,
        },
      });
    } catch (error) {
      // The reason still stands — a person has to answer — but the customer
      // never received the line, which is worth recording.
      await this.prisma.agentRun.update({
        where: { id: runId },
        data: {
          status: "SKIPPED",
          reason,
          error: note ? `${note}; ${sentenceOf(error)}` : sentenceOf(error),
          ...usage,
        },
      });
    }
  }

  /**
   * Tells the person who can answer, on their own WhatsApp.
   *
   * Reports whether they were told, because the customer's line says so. Never
   * throws: the run is already recorded and the thread already paused, so a
   * failed notification must not turn a handoff into a crash.
   *
   * The routing plan is read here rather than carried in, so a template the
   * owner names on the routing screen is used by the very next handoff.
   */
  private async tellTheTeam(
    workspaceId: string,
    conversationId: string,
  ): Promise<boolean> {
    try {
      return await this.alerts.escalate(
        workspaceId,
        conversationId,
        await this.settings.plan(workspaceId),
      );
    } catch (error) {
      this.logger.warn(
        `Could not read the routing plan for workspace ${workspaceId}: ${sentenceOf(error)}`,
      );

      return false;
    }
  }

  /**
   * A handoff is a person's work now, so the thread also moves to PENDING —
   * that is the filter a team works from, and the AI-paused chip alone assumes
   * somebody is scanning every open conversation. Resuming does not move it
   * back: a human turned the agent on again and keeps whatever status they set.
   */
  private async pause(conversationId: string, reason: string): Promise<void> {
    await this.prisma.conversation.update({
      where: { id: conversationId },
      data: {
        aiPausedAt: new Date(),
        aiPauseReason: reason,
        status: "PENDING",
      },
    });
  }

  /**
   * Clears a pause the agent set, once its two minutes are up, and reports
   * whether the thread is answerable now.
   *
   * The write is conditional on the stamp that was read. A teammate who
   * replied in between has a newer `aiPausedAt`, and their pause must not be
   * cleared by a read that happened before it — answering then would talk
   * over the person who took the thread. Losing that race means this message
   * is skipped, which is the same answer as "a person has it".
   */
  private async liftExpiredPause(conversation: {
    id: string;
    aiPausedAt: Date | null;
    aiPauseReason: string | null;
  }): Promise<boolean> {
    if (!mayLift(conversation.aiPauseReason, conversation.aiPausedAt)) {
      return false;
    }

    const lifted = await this.prisma.conversation.updateMany({
      where: {
        id: conversation.id,
        aiPausedAt: conversation.aiPausedAt,
        aiPauseReason: conversation.aiPauseReason,
      },
      data: { aiPausedAt: null, aiPausedByUserId: null, aiPauseReason: null },
    });

    return lifted.count > 0;
  }

  private async skip(
    runId: string,
    reason: string,
    usage: RunUsage = {},
  ): Promise<void> {
    await this.prisma.agentRun.update({
      where: { id: runId },
      data: { status: "SKIPPED", reason, ...usage },
    });
  }
}

function sentenceOf(error: unknown): string {
  if (error instanceof HttpException) return error.message;
  return error instanceof Error ? error.message : "The reply failed.";
}
