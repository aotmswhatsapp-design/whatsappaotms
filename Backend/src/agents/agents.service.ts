import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from "@nestjs/common";
import type { AgentRunKind, AgentRunStatus, Channel } from "@prisma/client";

import type { AuthClaims } from "../auth/auth.types";
import { BotStore } from "../bots/bot.store";
import { PrismaService } from "../prisma/prisma.service";
import { defaultAccount } from "../whatsapp/default-account";
import { WorkspacesService } from "../workspaces/workspaces.service";
import { MediaStorage } from "../inbox/media.storage";
import type { AskAgentDto } from "./dto/ask-agent.dto";
import type { CreateAgentDto } from "./dto/create-agent.dto";
import type { ListRunsDto } from "./dto/list-runs.dto";
import type { UpdateAgentDto } from "./dto/update-agent.dto";
import type { UpdateReplyModeDto } from "./dto/update-reply-mode.dto";
import { ChatModel } from "./ai.chat";
import { KnowledgeService, sourceView, type SourceView } from "./knowledge.service";
import { detectLanguage } from "./language.detect";
import {
  MIN_DIGITS,
  normalizeNumbers,
  tooShort,
  type ReplyMode,
} from "./reply.mode";
import { handoffLine } from "./reply.prompt";
import { RetrievalService } from "./retrieval.service";
import { answerFrom } from "./search/answer";

/** What a draft starts with, so an agent is usable before it is tuned. */
const DEFAULT_PROMPT =
  "You answer customer questions for this business in WhatsApp. Be brief, warm and specific.";

export interface AgentList {
  agents: AgentView[];
  /** The number every agent on this screen answers on. Null before one is connected. */
  channel: { display: string | null; phoneNumberId: string } | null;
  /**
   * Every account an agent may be pointed at, newest last. A workspace with only
   * an Instagram account has no `channel`, and this list is how the screen
   * knows it can still create an agent.
   */
  accounts: ChannelOption[];
}

/** One row of the account picker: what it is, and what it is called. */
export interface ChannelOption {
  id: string;
  channel: Channel;
  /** The number, or `@handle` — whatever the operator would recognise. */
  display: string;
  /** `CONNECTED`, `TOKEN_EXPIRED`, `DISCONNECTED`, …; the child row's own word. */
  status: string;
}

export interface AgentView {
  id: string;
  /** The account it answers on: WhatsApp, Instagram, or whichever comes next. */
  channelAccountId: string;
  name: string;
  description: string | null;
  systemPrompt: string;
  maxReplyChars: number;
  escalateKeywords: string[];
  isActive: boolean;
  sourceCount: number;
  readySourceCount: number;
  createdAt: string;
}

export interface RunView {
  id: string;
  kind: AgentRunKind;
  status: AgentRunStatus;
  reason: string | null;
  conversationId: string | null;
  latencyMs: number | null;
  error: string | null;
  createdAt: string;
}

export interface Usage {
  runs: number;
}

/** The reply-mode card's whole state: one word and one list. */
export interface ReplyModeView {
  mode: ReplyMode;
  /** Digits only, country code included, in the order they were saved. */
  allowedNumbers: string[];
}

export interface AgentDetail {
  agent: AgentView;
  sources: SourceView[];
  usage: Usage;
  runs: RunView[];
}

export interface AskResult {
  answer: string;
  citations: {
    sourceId: string;
    title: string;
    score: number;
    text: string;
    /** Where the retrieved slice came from; null when the extractor had none. */
    page: number | null;
    sheet: string | null;
    rowFrom: number | null;
    rowTo: number | null;
  }[];
  reason: string | null;
}

/**
 * The agent's own surface: what it is, whether it answers, and what it costs.
 *
 * Activation is a transaction because "one active per number" is two writes —
 * deactivate the sibling, activate this one — and the partial unique index
 * would refuse the second if the first had not happened.
 */
@Injectable()
export class AgentsService {
  private readonly logger = new Logger(AgentsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly workspaces: WorkspacesService,
    private readonly knowledge: KnowledgeService,
    private readonly retrieval: RetrievalService,
    private readonly media: MediaStorage,
    /** The stored flow, so the playground quotes the owner's own hand-off line. */
    private readonly bots: BotStore,
    /** Absent on a deployment with no key: the extractive answer is the reply. */
    @Optional() private readonly ai?: ChatModel,
  ) {}

  async list(claims: AuthClaims): Promise<AgentList> {
    const { workspaceId } = await this.workspaces.primaryFor(claims);

    // The number travels with the list because the screen's header names it,
    // and a second request for it would be a second tenant lookup that could
    // disagree with this one.
    const [rows, account, accounts] = await Promise.all([
      this.prisma.agent.findMany({
        where: { workspaceId },
        orderBy: { createdAt: "asc" },
        include: { _count: { select: { sources: true } } },
      }),
      defaultAccount(this.prisma, workspaceId, {
        displayPhoneNumber: true,
        phoneNumberId: true,
      }),
      this.prisma.channelAccount.findMany({
        where: { workspaceId },
        orderBy: { createdAt: "asc" },
        select: {
          id: true,
          channel: true,
          label: true,
          whatsapp: { select: { displayPhoneNumber: true, status: true } },
          instagram: { select: { username: true, status: true } },
        },
      }),
    ]);

    const ready = await this.prisma.knowledgeSource.groupBy({
      by: ["agentId"],
      where: { agentId: { in: rows.map((row) => row.id) }, status: "READY" },
      _count: { _all: true },
    });

    const index = new Map(ready.map((row) => [row.agentId, row._count._all]));

    return {
      agents: rows.map((row) => agentView(row, index.get(row.id) ?? 0)),
      channel: account
        ? { display: account.displayPhoneNumber, phoneNumberId: account.phoneNumberId }
        : null,
      accounts: accounts.map(channelOptionOf),
    };
  }

  /**
   * Who the AI may answer here.
   *
   * Read in the same request that loads the screen, so the card cannot show a
   * mode that another tab has already changed.
   */
  async replyMode(claims: AuthClaims): Promise<ReplyModeView> {
    const { workspaceId } = await this.workspaces.primaryFor(claims);

    const row = await this.prisma.workspace.findUniqueOrThrow({
      where: { id: workspaceId },
      select: { replyMode: true, allowedNumbers: true },
    });

    return { mode: row.replyMode, allowedNumbers: row.allowedNumbers };
  }

  /**
   * The mode and the list it reads, written together.
   *
   * Two refusals, both aimed at the same mistake — a form that saves without
   * the list. A short entry could never match a real `wa_id`, so it would
   * silence the number it was meant to allow; a TEST that allows nobody would
   * silence the whole number while looking like it was working.
   */
  async setReplyMode(
    claims: AuthClaims,
    dto: UpdateReplyModeDto,
  ): Promise<ReplyModeView> {
    const { workspaceId } = await this.workspaces.primaryFor(claims);

    const short = tooShort(dto.allowedNumbers);

    if (short.length > 0) {
      throw new BadRequestException({
        code: "NUMBER_TOO_SHORT",
        message: `Include the country code — a number needs at least ${MIN_DIGITS} digits: ${short.join(", ")}.`,
      });
    }

    const allowedNumbers = normalizeNumbers(dto.allowedNumbers);

    if (dto.mode === "TEST" && allowedNumbers.length === 0) {
      throw new BadRequestException({
        code: "NO_TEST_NUMBERS",
        message:
          "Add at least one number before switching to test mode. An empty test list answers nobody.",
      });
    }

    const row = await this.prisma.workspace.update({
      where: { id: workspaceId },
      data: { replyMode: dto.mode, allowedNumbers },
      select: { replyMode: true, allowedNumbers: true },
    });

    this.logger.log(
      `Reply mode is now ${row.replyMode} with ${row.allowedNumbers.length} listed number(s).`,
    );

    return { mode: row.replyMode, allowedNumbers: row.allowedNumbers };
  }

  async create(claims: AuthClaims, dto: CreateAgentDto): Promise<{ agent: AgentView }> {
    const { workspaceId, userId } = await this.workspaces.primaryFor(claims);

    const account = await this.bindableAccount(workspaceId, dto.channelAccountId);

    if (!account) {
      throw new ConflictException({
        code: "NO_CHANNEL",
        message: "Connect an Instagram or WhatsApp account before creating an agent.",
      });
    }

    const row = await this.prisma.agent.create({
      data: {
        workspaceId,
        channelAccountId: account.id,
        name: dto.name,
        description: dto.description ?? null,
        systemPrompt: dto.systemPrompt ?? DEFAULT_PROMPT,
        maxReplyChars: dto.maxReplyChars ?? 900,
        escalateKeywords: dto.escalateKeywords ?? [],
        createdByUserId: userId,
      },
      include: { _count: { select: { sources: true } } },
    });

    return { agent: agentView(row, 0) };
  }

  async detail(claims: AuthClaims, id: string): Promise<AgentDetail> {
    const { workspaceId } = await this.workspaces.primaryFor(claims);
    const agent = await this.knowledge.agentOf(workspaceId, id);

    // `agentOf` selects what most callers need; the detail screen needs the
    // whole row, so it is read again rather than widened for everyone.
    const [row, sources, totals, runs, ready] = await Promise.all([
      this.prisma.agent.findUniqueOrThrow({ where: { id: agent.id } }),
      this.prisma.knowledgeSource.findMany({
        where: { agentId: agent.id },
        orderBy: { createdAt: "desc" },
      }),
      this.prisma.agentRun.aggregate({
        where: { agentId: agent.id },
        _count: { _all: true },
      }),
      this.prisma.agentRun.findMany({
        where: { agentId: agent.id },
        orderBy: { createdAt: "desc" },
        take: 20,
      }),
      this.prisma.knowledgeSource.count({ where: { agentId: agent.id, status: "READY" } }),
    ]);

    return {
      agent: agentView({ ...row, _count: { sources: sources.length } }, ready),
      sources: sources.map(sourceView),
      usage: usageOf(totals),
      runs: runs.map(runView),
    };
  }

  async update(
    claims: AuthClaims,
    id: string,
    dto: UpdateAgentDto,
  ): Promise<{ agent: AgentView }> {
    const { workspaceId } = await this.workspaces.primaryFor(claims);
    const agent = await this.knowledge.agentOf(workspaceId, id);

    // Activation is its own route: a PATCH that could activate would bypass
    // the "one READY source" rule.
    const { isActive: _ignored, ...changes } = dto;

    // Clearing the description of an agent that is already on duty beside
    // another one would leave the router with nothing to tell them apart, so
    // the rule activation enforces also applies to the edit that removes it.
    if (agent.isActive && changes.description !== undefined) {
      await this.requireDescription(agent, changes.description);
    }

    const row = await this.prisma.agent.update({
      where: { id: agent.id },
      data: {
        ...(changes.name !== undefined ? { name: changes.name } : {}),
        ...(changes.description !== undefined ? { description: changes.description } : {}),
        ...(changes.systemPrompt !== undefined ? { systemPrompt: changes.systemPrompt } : {}),
        ...(changes.maxReplyChars !== undefined ? { maxReplyChars: changes.maxReplyChars } : {}),
        ...(changes.escalateKeywords !== undefined
          ? { escalateKeywords: changes.escalateKeywords }
          : {}),
      },
      include: { _count: { select: { sources: true } } },
    });

    const ready = await this.prisma.knowledgeSource.count({
      where: { agentId: agent.id, status: "READY" },
    });

    return { agent: agentView(row, ready) };
  }

  async remove(claims: AuthClaims, id: string): Promise<{ deleted: true }> {
    const { workspaceId } = await this.workspaces.primaryFor(claims);
    const agent = await this.knowledge.agentOf(workspaceId, id);

    const stored = await this.prisma.knowledgeSource.findMany({
      where: { agentId: agent.id, storagePath: { not: null } },
      select: { storagePath: true },
    });

    // Sources and runs go with the agent; the conversations it answered stay,
    // and `Message.agentId` is set null by the foreign key.
    await this.prisma.agent.delete({ where: { id: agent.id } });

    await this.storageRemove(stored.map((row) => row.storagePath).filter((path): path is string => path !== null));

    return { deleted: true };
  }

  async activate(claims: AuthClaims, id: string): Promise<{ agent: AgentView }> {
    const { workspaceId } = await this.workspaces.primaryFor(claims);
    const agent = await this.knowledge.agentOf(workspaceId, id);

    const ready = await this.prisma.knowledgeSource.count({
      where: { agentId: agent.id, status: "READY" },
    });

    if (ready === 0) {
      throw new ConflictException({
        code: "AGENT_UNTRAINED",
        message:
          "Add at least one source and wait for it to finish indexing before activating this agent.",
      });
    }

    // Several agents may work one number: a new thread is routed to the one
    // whose description fits it, and keeps that one.
    await this.requireDescription(agent, agent.description);

    await this.prisma.agent.update({
      where: { id: agent.id },
      data: { isActive: true },
    });

    const row = await this.prisma.agent.findUniqueOrThrow({
      where: { id: agent.id },
      include: { _count: { select: { sources: true } } },
    });

    return { agent: agentView(row, ready) };
  }

  /**
   * The switch's off position. A single update, not the two writes activation
   * needs: turning off can never violate the partial unique index.
   */
  async deactivate(claims: AuthClaims, id: string): Promise<{ agent: AgentView }> {
    const { workspaceId } = await this.workspaces.primaryFor(claims);
    const agent = await this.knowledge.agentOf(workspaceId, id);

    await this.prisma.agent.update({
      where: { id: agent.id },
      data: { isActive: false },
    });

    const ready = await this.prisma.knowledgeSource.count({
      where: { agentId: agent.id, status: "READY" },
    });

    const row = await this.prisma.agent.findUniqueOrThrow({
      where: { id: agent.id },
      include: { _count: { select: { sources: true } } },
    });

    return { agent: agentView(row, ready) };
  }

  /**
   * The playground. Nothing is sent, but the call is a run, so it appears in
   * Activity beside the replies.
   */
  async ask(claims: AuthClaims, id: string, dto: AskAgentDto): Promise<AskResult> {
    const { workspaceId } = await this.workspaces.primaryFor(claims);
    const agent = await this.knowledge.agentOf(workspaceId, id);

    const started = Date.now();

    try {
      const { chunks } = await this.retrieval.search(
        { agentId: agent.id, workspaceId },
        dto.question,
      );

      // The playground is the same composer as a real reply, so it is also the
      // same language decision: an operator who types English sees the English
      // answer a customer would get, and Telugu sees Telugu.
      const language = detectLanguage(dto.question);

      const full = await this.prisma.agent.findUniqueOrThrow({
        where: { id: agent.id },
        select: {
          name: true,
          systemPrompt: true,
          model: true,
          maxReplyChars: true,
        },
      });

      const answer = await answerFrom({
        agent: full,
        question: dto.question,
        chunks,
        language,
        chatter: this.ai,
      });

      // What the answer stands on. When there is no answer, the chunks that
      // were read are still shown — that is what tells an operator their
      // material was found but did not cover the question.
      const citations = (answer.ok ? answer.used : chunks).map((chunk) => ({
        sourceId: chunk.sourceId,
        title: chunk.title,
        score: Math.round(chunk.score * 1000) / 1000,
        text: chunk.text.slice(0, 400),
        page: chunk.page,
        sheet: chunk.sheet,
        rowFrom: chunk.rowFrom,
        rowTo: chunk.rowTo,
      }));

      // The playground has no thread to hand to a person, so a question the
      // material does not cover shows the fixed line and records the same
      // reason a real reply would.
      if (!answer.ok) {
        await this.record(agent.id, workspaceId, "SKIPPED", "no-context", {
          latencyMs: Date.now() - started,
        });

        // The line a live thread would send, so the playground does not show
        // the product's wording to an owner who replaced it.
        const flow = await this.bots.read(agent.id).catch(() => null);

        return {
          answer: handoffLine(language.code, true, flow?.handoffMessage),
          citations,
          reason: "no-context",
        };
      }

      await this.record(agent.id, workspaceId, "SENT", null, {
        latencyMs: Date.now() - started,
      });

      return { answer: answer.body, citations, reason: null };
    } catch (error) {
      await this.recordFailure(agent.id, workspaceId, {
        latencyMs: Date.now() - started,
        error: error instanceof Error ? error.message : "The lookup failed.",
      });

      throw error;
    }
  }

  async runs(claims: AuthClaims, id: string, query: ListRunsDto): Promise<{
    runs: RunView[];
    nextCursor: string | null;
    usage: Usage;
  }> {
    const { workspaceId } = await this.workspaces.primaryFor(claims);
    const agent = await this.knowledge.agentOf(workspaceId, id);
    const limit = query.limit ?? 30;

    // One `where` for the page and for the totals: the number above the table
    // always describes the rows the table can show, even when a cursor has
    // only fetched the first of them.
    const where = {
      agentId: agent.id,
      ...(query.kind ? { kind: query.kind } : {}),
      ...(query.status ? { status: query.status } : {}),
    };

    const [rows, totals] = await Promise.all([
      this.prisma.agentRun.findMany({
        where,
        orderBy: { createdAt: "desc" },
        take: limit + 1,
        ...(query.cursor ? { cursor: { id: query.cursor }, skip: 1 } : {}),
      }),
      this.prisma.agentRun.aggregate({
        where,
        _count: { _all: true },
      }),
    ]);

    const page = rows.slice(0, limit);

    return {
      runs: page.map(runView),
      nextCursor: rows.length > limit ? (page[page.length - 1]?.id ?? null) : null,
      usage: usageOf(totals),
    };
  }

  /** A human pause, kept in the same three columns the takeover rule writes. */
  async pauseConversation(
    claims: AuthClaims,
    conversationId: string,
    reason: string,
  ): Promise<{ paused: true }> {
    const { workspaceId, userId } = await this.workspaces.primaryFor(claims);

    const updated = await this.prisma.conversation.updateMany({
      where: { id: conversationId, workspaceId },
      data: {
        aiPausedAt: new Date(),
        aiPausedByUserId: userId,
        aiPauseReason: reason,
      },
    });

    if (updated.count === 0) {
      throw new NotFoundException("That conversation does not exist.");
    }

    return { paused: true };
  }

  async resumeConversation(
    claims: AuthClaims,
    conversationId: string,
  ): Promise<{ paused: false }> {
    const { workspaceId } = await this.workspaces.primaryFor(claims);

    const updated = await this.prisma.conversation.updateMany({
      where: { id: conversationId, workspaceId },
      data: { aiPausedAt: null, aiPausedByUserId: null, aiPauseReason: null },
    });

    if (updated.count === 0) {
      throw new NotFoundException("That conversation does not exist.");
    }

    return { paused: false };
  }

  /**
   * A second agent on duty needs a description: it is the only thing the
   * router can match a message against, and two undescribed agents would be
   * chosen between at random.
   */
  private async requireDescription(
    agent: { id: string; channelAccountId: string },
    description: string | null,
  ): Promise<void> {
    if (description?.trim()) return;

    const onDuty = await this.prisma.agent.count({
      where: {
        channelAccountId: agent.channelAccountId,
        isActive: true,
        id: { not: agent.id },
      },
    });

    if (onDuty === 0) return;

    throw new ConflictException({
      code: "AGENT_UNDESCRIBED",
      message:
        "Describe what this agent handles before it shares a number with another one — that description is how new conversations are routed.",
    });
  }

  private async record(
    agentId: string,
    workspaceId: string,
    status: AgentRunStatus,
    reason: string | null,
    numbers: {
      latencyMs?: number;
      error?: string;
    },
  ): Promise<void> {
    await this.prisma.agentRun.create({
      data: {
        workspaceId,
        agentId,
        kind: "PLAYGROUND",
        status,
        reason,
        latencyMs: numbers.latencyMs ?? null,
        error: numbers.error ?? null,
      },
    });
  }

  /**
   * A run that has to be recorded, on a path that is already failing: an
   * insert that rejects must not replace the error the caller needs.
   */
  private async recordFailure(
    agentId: string,
    workspaceId: string,
    numbers: { latencyMs: number; error: string },
  ): Promise<void> {
    try {
      await this.record(agentId, workspaceId, "FAILED", null, numbers);
    } catch (failure) {
      this.logger.warn(
        `Could not record the failed run for agent ${agentId}: ${failure instanceof Error ? failure.message : "unknown error"}`,
      );
    }
  }

  /**
   * The account a new agent answers on.
   *
   * A named account is checked against this workspace, so a foreign id is a 404
   * with a sentence rather than a foreign-key violation surfacing as a 500. No
   * name at all keeps the old behaviour — the WhatsApp number that answered
   * before this screen offered a choice — so a client that never sends the
   * field creates exactly what it always did.
   */
  private async bindableAccount(
    workspaceId: string,
    id?: string,
  ): Promise<{ id: string } | null> {
    if (!id) return defaultAccount(this.prisma, workspaceId, { id: true });

    const found = await this.prisma.channelAccount.findFirst({
      where: { id, workspaceId },
      select: {
        id: true,
        whatsapp: { select: { status: true } },
        instagram: { select: { status: true } },
      },
    });

    if (!found) {
      throw new NotFoundException({
        code: "CHANNEL_NOT_FOUND",
        message: "That account is not connected to this workspace.",
      });
    }

    // A disconnected row still exists so its history survives; it cannot
    // answer, which is the same reason `defaultAccount` skips it.
    const status = found.whatsapp?.status ?? found.instagram?.status;

    if (status === "DISCONNECTED") {
      throw new ConflictException({
        code: "NO_CHANNEL",
        message:
          "That account is disconnected. Reconnect it before pointing an agent at it.",
      });
    }

    return found;
  }

  /** `MediaStorage` is injected by the module; this keeps the call site short. */
  private storageRemove(paths: string[]): Promise<void> {
    return this.media.remove(paths);
  }
}

function agentView(
  row: {
    id: string;
    channelAccountId: string;
    name: string;
    description: string | null;
    systemPrompt: string;
    maxReplyChars: number;
    escalateKeywords: string[];
    isActive: boolean;
    createdAt: Date;
    _count: { sources: number };
  },
  readySourceCount: number,
): AgentView {
  return {
    id: row.id,
    channelAccountId: row.channelAccountId,
    name: row.name,
    description: row.description,
    systemPrompt: row.systemPrompt,
    maxReplyChars: row.maxReplyChars,
    escalateKeywords: row.escalateKeywords,
    isActive: row.isActive,
    sourceCount: row._count.sources,
    readySourceCount,
    createdAt: row.createdAt.toISOString(),
  };
}

/**
 * One account, in the words the picker shows.
 *
 * `label` is what the operator typed when they connected it, so it wins; the
 * number or handle is the fallback, because that is what they see in Meta's
 * own console and can recognise.
 */
function channelOptionOf(row: {
  id: string;
  channel: Channel;
  label: string | null;
  whatsapp: { displayPhoneNumber: string | null; status: string } | null;
  instagram: { username: string | null; status: string } | null;
}): ChannelOption {
  const display =
    row.label ??
    row.whatsapp?.displayPhoneNumber ??
    (row.instagram?.username ? `@${row.instagram.username}` : row.channel);

  return {
    id: row.id,
    channel: row.channel,
    display,
    status: row.whatsapp?.status ?? row.instagram?.status ?? "UNKNOWN",
  };
}

/**
 * The one number every response that reports runs carries. Recorded, never
 * enforced.
 */
function usageOf(totals: { _count: { _all: number } }): Usage {
  return { runs: totals._count._all };
}

function runView(row: {
  id: string;
  kind: AgentRunKind;
  status: AgentRunStatus;
  reason: string | null;
  conversationId: string | null;
  latencyMs: number | null;
  error: string | null;
  createdAt: Date;
}): RunView {
  return {
    id: row.id,
    kind: row.kind,
    status: row.status,
    reason: row.reason,
    conversationId: row.conversationId,
    latencyMs: row.latencyMs,
    error: row.error,
    createdAt: row.createdAt.toISOString(),
  };
}
