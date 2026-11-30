import { randomUUID } from "node:crypto";

import {
  ConflictException,
  Injectable,
  Logger,
  ServiceUnavailableException,
} from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { Prisma } from "@prisma/client";

import type { AuthClaims } from "../auth/auth.types";
import type {
  ConnectionStage,
  ConnectionState,
} from "../common/channels/connection.types";
import { SecretBox } from "../common/crypto/secret-box";
import { PrismaService } from "../prisma/prisma.service";
import { WorkspacesService } from "../workspaces/workspaces.service";
import { ChannelJobsService } from "./channel-jobs.service";
import { InstagramEvents } from "./instagram.events";
import { InstagramGraph, InstagramGraphError } from "./instagram.graph";
import { authorizeUrl, newNonce, readState, signState } from "./instagram.oauth";

interface StageRow {
  status: "CONNECTED" | "TOKEN_EXPIRED" | "PERMISSION_MISSING" | "DISCONNECTED";
  lastEventAt: Date | null;
  webhookSubscribedAt: Date | null;
}

/** The same rule as `stageOf` in `whatsapp.service.ts`. */
export function stageOf(row: StageRow | null): ConnectionStage {
  if (!row) return "details";
  if (row.status === "TOKEN_EXPIRED" || row.status === "PERMISSION_MISSING") return "error";

  return row.lastEventAt !== null ? "live" : "webhook";
}

/** The same four words the sidebar dot reads. */
export function connectionStateOf(row: StageRow | null): ConnectionState {
  const stage = stageOf(row);

  return stage === "details" ? "none" : stage === "webhook" ? "pending" : stage;
}

const ACCOUNT_SELECT = {
  id: true,
  externalId: true,
  label: true,
  lastEventAt: true,
  eventCount: true,
  instagram: {
    select: {
      username: true,
      accountType: true,
      accessTokenCipher: true,
      tokenExpiresAt: true,
      webhookSubscribedAt: true,
      webhookVerifiedAt: true,
      status: true,
      statusReason: true,
      graphVersion: true,
    },
  },
} satisfies Prisma.ChannelAccountSelect;

type AccountRow = Prisma.ChannelAccountGetPayload<{ select: typeof ACCOUNT_SELECT }>;

/**
 * The Instagram connection surface, shaped exactly like the WhatsApp one.
 *
 * Every route resolves the workspace from the token and reads the single
 * Instagram account phase 1 supports; nothing here trusts an id from the
 * client. The two pure functions above are the parity contract — the stream
 * of words the connect screen renders must not diverge between channels.
 */
@Injectable()
export class InstagramService {
  private readonly logger = new Logger(InstagramService.name);
  private readonly stateSecret: string;
  private readonly appOrigin: string;
  private readonly graphVersion: string;

  constructor(
    private readonly prisma: PrismaService,
    private readonly workspaces: WorkspacesService,
    private readonly graph: InstagramGraph,
    private readonly jobs: ChannelJobsService,
    // Named for what it reads, not for the class it is: `events` is already
    // this service's own route.
    private readonly handshakes: InstagramEvents,
    private readonly box: SecretBox,
    private readonly env: ConfigService,
  ) {
    this.stateSecret = env.getOrThrow<string>("WHATSAPP_ENCRYPTION_KEY");
    // The app's own origin is already declared here for CORS; a second key
    // holding the same string is a second thing to get out of step.
    this.appOrigin = (env.get<string>("CORS_ORIGINS") ?? "").split(",")[0].trim();
    this.graphVersion = env.get<string>("META_GRAPH_VERSION") ?? "v23.0";
  }

  get redirectUri(): string | null {
    return this.env.get<string>("INSTAGRAM_OAUTH_REDIRECT_URL") ?? null;
  }

  get callbackUrl(): string | null {
    return this.env.get<string>("INSTAGRAM_WEBHOOK_PUBLIC_URL") ?? null;
  }

  config(): {
    enabled: boolean;
    appId: string | null;
    appSecretSet: boolean;
    configId: string | null;
    redirectUri: string | null;
    graphVersion: string;
    verifyToken: string | null;
  } {
    const appId = this.env.get<string>("INSTAGRAM_APP_ID") ?? null;
    // The code exchange signs with the secret, so an id and a redirect URI
    // without it produce a consent screen that always ends on `?s=failed` —
    // which reads as Meta refusing the account rather than as a value nobody
    // set. `config` reports the fact; the screen names the variable.
    const appSecretSet = Boolean(this.env.get<string>("INSTAGRAM_APP_SECRET"));
    // The configuration, not the URL, decides which permissions the tenant is
    // asked for. Without it the dialog has no `config_id` and Meta refuses it.
    const configId = this.env.get<string>("INSTAGRAM_CONFIG_ID") ?? null;

    return {
      enabled: Boolean(appId && appSecretSet && configId && this.redirectUri),
      appId,
      appSecretSet,
      configId,
      redirectUri: this.redirectUri,
      graphVersion: this.graphVersion,
      // One per deployment, not per workspace: the operator pastes it into
      // Meta's panel, and nobody can paste what the screen does not show.
      // Owner-only, like every route on this controller.
      verifyToken: this.env.get<string>("INSTAGRAM_WEBHOOK_VERIFY_TOKEN") ?? null,
    };
  }

  async connectUrl(claims: AuthClaims): Promise<{ url: string }> {
    const { workspaceId } = await this.workspaces.primaryFor(claims);

    const appId = this.env.get<string>("INSTAGRAM_APP_ID");
    const appSecret = this.env.get<string>("INSTAGRAM_APP_SECRET");
    const configId = this.env.get<string>("INSTAGRAM_CONFIG_ID");
    const redirectUri = this.redirectUri;

    if (!appId || !appSecret || !configId || !redirectUri) {
      throw new ServiceUnavailableException({
        message: "Instagram is not configured on this deployment.",
        code: "INSTAGRAM_NOT_CONFIGURED",
      });
    }

    return {
      url: authorizeUrl({
        appId,
        configId,
        redirectUri,
        state: signState(
          { workspaceId, userId: claims.id, nonce: newNonce(), ts: Date.now() },
          this.stateSecret,
        ),
      }),
    };
  }

  /**
   * The public door. No session, no JSON, no throw: the signed state is the
   * authorisation, and every ending is a 302 carrying one word the screen can
   * read. A thrown exception here would show Meta's reviewer an API error page.
   */
  async callback(query: Record<string, unknown>): Promise<string> {
    const home = (word: string): string =>
      `${this.appOrigin}/workspace/instagram?s=${word}`;

    // Meta refuses before it ever calls us: `?error=access_denied&error_reason=`.
    if (typeof query.error === "string" || typeof query.error_reason === "string") {
      return home("denied");
    }

    const state = readState(String(query.state ?? ""), this.stateSecret);
    const redirectUri = this.redirectUri;

    if (!state || typeof query.code !== "string" || !redirectUri) {
      return home("invalid");
    }

    try {
      const { accessToken } = await this.graph.exchangeCode({ code: query.code });
      const shared = await this.graph.accounts(accessToken);

      // Phase 1 connects one account per workspace. A shared set of two is not
      // something to guess at: picking one would send a tenant's messages from
      // a profile they did not choose.
      if (shared.length === 0) return home("noaccount");
      if (shared.length > 1) return home("ambiguous");

      const [chosen] = shared;

      const existing = await this.prisma.channelAccount.findUnique({
        where: { channel_externalId: { channel: "INSTAGRAM", externalId: chosen.id } },
        select: { id: true, workspaceId: true },
      });

      // The unique key is global, so adopting another workspace's row would be
      // a silent cross-tenant takeover: refused, and the owner sees `failed`.
      if (existing && existing.workspaceId !== state.workspaceId) {
        return home("failed");
      }

      const now = new Date();
      const id = existing?.id ?? randomUUID();
      const credential = {
        username: chosen.username,
        // Unified Login never offers a non-professional account, so the column
        // has no source. It stays null rather than inventing a value.
        accountType: null,
        accessTokenCipher: this.box.seal(accessToken),
        // The deployment's own SUAT was inspected: `expires_at` and
        // `data_access_expires_at` are both 0, so nothing schedules a refresh.
        tokenExpiresAt: null,
        graphVersion: this.graphVersion,
        status: "CONNECTED" as const,
        statusReason: null,
      };

      // Reconnecting updates its own row rather than replacing it: the uuid is
      // what `conversations.account_id` points at, and that relation cascades,
      // so a delete-and-create would land the owner on an empty inbox.
      if (existing) {
        await this.prisma.channelAccount.update({
          where: { id },
          data: {
            userId: state.userId,
            label: chosen.username,
            // We are about to subscribe again; a stale timestamp from the last
            // connection would claim a subscription this one may not have.
            instagram: { update: { ...credential, webhookSubscribedAt: null } },
          },
        });
      } else {
        await this.prisma.channelAccount.create({
          data: {
            id,
            workspaceId: state.workspaceId,
            userId: state.userId,
            channel: "INSTAGRAM",
            externalId: chosen.id,
            label: chosen.username,
            // The child's primary key is the parent's: Prisma fills it in.
            instagram: { create: credential },
          },
        });
      }

      try {
        await this.graph.subscribe(chosen.id, accessToken);
        await this.prisma.instagramAccount.update({
          where: { id },
          data: { webhookSubscribedAt: now },
        });
      } catch (error) {
        // Not a failed connection: the token works, and the screen offers
        // Repair. This is the difference between `webhook` and `error`.
        this.logger.warn(
          `subscribed_apps failed for ${chosen.id}: ${messageOf(error)}`,
        );
      }

      return home("connected");
    } catch (error) {
      this.logger.error(`Instagram callback failed: ${messageOf(error)}`);
      return home("failed");
    }
  }

  async connection(claims: AuthClaims) {
    const { workspaceId } = await this.workspaces.primaryFor(claims);
    const row = await this.current(workspaceId);
    const stage = stageOf(stageRowOf(row));

    return {
      account: row ? this.publicAccount(row) : null,
      stage,
      callbackUrl: this.callbackUrl,
      // "Meta never called" and "Meta called with an older token" are the same
      // picture without this: the one fact that tells them apart.
      webhook: await this.handshakes.facts(),
    };
  }

  async status(claims: AuthClaims) {
    const { workspaceId } = await this.workspaces.primaryFor(claims);
    const row = await this.current(workspaceId);
    const instagram = row?.instagram ?? null;

    return {
      state: connectionStateOf(stageRowOf(row)),
      reason: instagram?.statusReason ?? null,
      number: row
        ? {
            instagramId: row.externalId,
            username: instagram?.username ?? null,
            display: row.label ?? instagram?.username ?? null,
            receiving: Boolean(
              instagram?.webhookVerifiedAt ?? row.lastEventAt ?? null,
            ),
            tokenExpiresAt: instagram?.tokenExpiresAt?.toISOString() ?? null,
          }
        : null,
    };
  }

  /** A forced read of the assigned-accounts list. On a rejected token the
   *  verdict is written; on a transport failure it is left alone, because Meta
   *  being unreachable is not evidence that the token died. */
  async check(claims: AuthClaims) {
    const { workspaceId } = await this.workspaces.primaryFor(claims);
    const row = await this.current(workspaceId);

    if (!row?.instagram?.accessTokenCipher) {
      return {
        state: connectionStateOf(stageRowOf(row)),
        reason: row?.instagram?.statusReason ?? null,
      };
    }

    try {
      const token = this.box.open(row.instagram.accessTokenCipher);
      const shared = await this.graph.accounts(token);

      // A system-user token keeps working after the tenant stops sharing the
      // account, so a check that asked only whether the token is alive would be
      // a green light on a channel that cannot send. The assigned list is the
      // only source of truth; a missing id is reported through the same
      // `permission` branch the catch already writes.
      if (!shared.some((account) => account.id === row.externalId)) {
        throw new InstagramGraphError(
          "permission",
          "The Instagram account is no longer shared with this app.",
          403,
          null,
        );
      }

      if (row.instagram.status !== "CONNECTED") {
        await this.prisma.instagramAccount.update({
          where: { id: row.id },
          data: { status: "CONNECTED", statusReason: null },
        });
      }

      return {
        state: connectionStateOf({
          status: "CONNECTED",
          lastEventAt: row.lastEventAt,
          webhookSubscribedAt: row.instagram.webhookSubscribedAt,
        }),
        reason: null,
      };
    } catch (error) {
      const status =
        error instanceof InstagramGraphError && error.kind === "token"
          ? "TOKEN_EXPIRED"
          : error instanceof InstagramGraphError && error.kind === "permission"
            ? "PERMISSION_MISSING"
            : null;

      if (!status) {
        return {
          state: connectionStateOf(stageRowOf(row)),
          reason: row.instagram.statusReason,
        };
      }

      await this.prisma.instagramAccount.update({
        where: { id: row.id },
        data: { status, statusReason: messageOf(error) },
      });

      return { state: "error", reason: messageOf(error) };
    }
  }

  async repair(claims: AuthClaims) {
    const { workspaceId } = await this.workspaces.primaryFor(claims);
    const row = await this.current(workspaceId);

    if (!row?.instagram?.accessTokenCipher) {
      throw new ConflictException({
        message: "There is no token to subscribe with. Connect again.",
        code: "INSTAGRAM_TOKEN_EXPIRED",
      });
    }

    await this.graph.subscribe(
      row.externalId,
      this.box.open(row.instagram.accessTokenCipher),
    );

    await this.prisma.instagramAccount.update({
      where: { id: row.id },
      data: { webhookSubscribedAt: new Date() },
    });

    return { repaired: true };
  }

  async disconnect(claims: AuthClaims) {
    const { workspaceId } = await this.workspaces.primaryFor(claims);
    const row = await this.current(workspaceId);

    if (!row) return { removed: false };

    if (row.instagram?.accessTokenCipher) {
      try {
        await this.graph.unsubscribe(
          row.externalId,
          this.box.open(row.instagram.accessTokenCipher),
        );
      } catch (error) {
        this.logger.warn(`unsubscribe failed for ${row.externalId}: ${messageOf(error)}`);
      }
    }

    // An update, never a delete — `whatsapp.service.disconnect` line for line.
    // Everything that could still reach Meta is nulled; the threads survive.
    await this.prisma.instagramAccount.updateMany({
      where: { id: row.id, account: { workspaceId } },
      data: {
        status: "DISCONNECTED",
        statusReason:
          "Disconnected. The chat history is kept, and connecting again brings it back.",
        accessTokenCipher: null,
        webhookSubscribedAt: null,
        webhookVerifiedAt: null,
      },
    });

    return { removed: true };
  }

  async profile(claims: AuthClaims) {
    const { workspaceId } = await this.workspaces.primaryFor(claims);
    const row = await this.current(workspaceId);

    if (!row?.instagram?.accessTokenCipher) {
      throw new ConflictException({
        message: "Connect an Instagram account first.",
        code: "INSTAGRAM_TOKEN_EXPIRED",
      });
    }

    const shared = await this.graph.accounts(
      this.box.open(row.instagram.accessTokenCipher),
    );
    const chosen = shared.find((account) => account.id === row.externalId);

    if (!chosen) {
      throw new ConflictException({
        message:
          "The Instagram account is no longer shared with this app. Connect again.",
        code: "INSTAGRAM_ACCOUNT_NOT_SHARED",
      });
    }

    return {
      instagramId: chosen.id,
      username: chosen.username,
      accountType: null,
    };
  }

  /** Deployment-level, like the webhook facts: the queue has no tenant. */
  async queue() {
    return this.jobs.depth();
  }

  /** The last deliveries, so "Meta never called" and "we dropped it" differ. */
  async events(claims: AuthClaims) {
    const { workspaceId } = await this.workspaces.primaryFor(claims);

    const rows = await this.prisma.instagramEvent.findMany({
      where: { workspaceId },
      orderBy: { createdAt: "desc" },
      take: 50,
      select: { id: true, field: true, status: true, reason: true, createdAt: true },
    });

    return {
      events: rows.map((row) => ({
        id: row.id,
        field: row.field,
        status: row.status,
        reason: row.reason,
        createdAt: row.createdAt.toISOString(),
      })),
    };
  }

  /** Phase 1 is one account, resolved the same way for every route. */
  private current(workspaceId: string): Promise<AccountRow | null> {
    return this.prisma.channelAccount.findFirst({
      where: { workspaceId, channel: "INSTAGRAM" },
      orderBy: { createdAt: "desc" },
      select: ACCOUNT_SELECT,
    });
  }

  private publicAccount(row: AccountRow) {
    const instagram = row.instagram;

    return {
      instagramId: row.externalId,
      username: instagram?.username ?? null,
      accountType: instagram?.accountType ?? null,
      graphVersion: instagram?.graphVersion ?? null,
      accessTokenHint: instagram?.accessTokenCipher
        ? this.hintOf(instagram.accessTokenCipher)
        : null,
      tokenExpiresAt: instagram?.tokenExpiresAt?.toISOString() ?? null,
      webhookSubscribedAt: instagram?.webhookSubscribedAt?.toISOString() ?? null,
      eventCount: row.eventCount,
      status: instagram?.status ?? null,
    };
  }

  /** A rotated key makes old ciphertext unreadable; the hint degrades. */
  private hintOf(cipher: string): string {
    try {
      return this.box.hint(this.box.open(cipher));
    } catch {
      return "••••";
    }
  }
}

/** The parent's event stamp plus the child's verdict — the shape `stageOf` reads. */
function stageRowOf(row: AccountRow | null): StageRow | null {
  if (!row?.instagram) return null;

  return {
    status: row.instagram.status,
    lastEventAt: row.lastEventAt,
    webhookSubscribedAt: row.instagram.webhookSubscribedAt,
  };
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : "unknown failure";
}