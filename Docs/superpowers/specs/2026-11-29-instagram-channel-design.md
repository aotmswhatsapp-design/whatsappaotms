# Instagram channel — design

Status: awaiting review. Scope: connect a Professional Instagram account through
Instagram Login, receive its webhooks, answer DMs with the existing AI agent,
run keyword comment-to-DM campaigns, render the thread in the existing Inbox and
push commenters into the existing CRM. WhatsApp is not modified except for the
account identity it shares.

## Goal

A workspace that already answers WhatsApp from this product connects an
Instagram Business or Creator account once, and from then on:

- a comment matching a campaign keyword receives a private reply;
- an inbound DM is answered by the same AI agent, from the same knowledge
  material, that answers its WhatsApp number;
- every thread appears in the Inbox it already uses, on the same screen, with
  the same assignment, interest stage and follow-up task;
- a commenter becomes a Contact and, when their words say something about
  buying, a lead in the CRM with an alert to the team.

The customer experience must be "the same product, one more channel", not "a
second product bolted on".

## What this is not

Not a second application, a second login or a second database. Not Facebook
Pages — `object: "page"` deliveries are out of scope and rejected with a log
line. Not scraping, browser automation or password storage: every byte goes
through Meta's official Graph API. Not a bulk-broadcast engine — Instagram has
no approved template system, so `campaigns/` stays WhatsApp-only. Not a
replacement for the opening-DM → button → reveal chain or tracked-link CTR;
both are deliberately deferred. Not a rework of `whatsapp/`, which keeps its
existing columns and endpoints.

Phases: 1 foundation + AI replies, 2 Inbox, 3 automations, 4 CRM. This document
designs all four; only phase 1 is planned for implementation first.

## Decisions taken

| Decision | Choice | Why |
| --- | --- | --- |
| Where the code lives | A new `Backend/src/instagram/` module in the existing Nest app | No second runtime, no second auth, no Prisma major mismatch. The reference project's worker (1,767 lines) is read for its rules, never imported |
| Account identity | New `ChannelAccount` parent, `WhatsAppAccount` and `InstagramAccount` as shared-primary-key children | `Conversation.accountId`, `Agent` and everything downstream key off one id. Parallel tables would force a channel branch into the Inbox, CRM, analytics and alerts forever |
| Migration shape | Insert-only: parent rows created from `whatsapp_accounts` with the **same uuid**, then the FK repointed | No row in `conversations`, `messages` or `agents` is rewritten. A UUID that does not change cannot break a foreign key |
| The channel address | `ChannelAccount.externalId` = `phone_number_id` for WhatsApp, `instagram_id` for Instagram | One column with one meaning. Call sites that read `account.phoneNumberId` switch to `account.externalId` — the value is identical for existing rows |
| Agent binding | `Agent.whatsappAccountId` renamed to `Agent.channelAccountId` | The rename plus the shared uuid makes `ReplyIntake` channel-agnostic with no logic change, which is what makes feature 3 one line |
| Job queue | Postgres table claimed with `FOR UPDATE SKIP LOCKED`, consumed in-process | Meta requires a fast 200, so sends cannot be inline. BullMQ would add Redis, native TCP and a second service for volume this product does not have |
| Job identity | `dedupeKey` derived from Meta's own ids, `comment_<acct>_<commentId>` and `message_<acct>_<base64url(mid)>` | base64url because real mids contain `:`, which BullMQ-style ids reject; substituting characters would let two mids collapse onto one key and silently drop a reply |
| 24-hour window | Derived from `Conversation.lastInboundAt` via the existing `windowOpen()` | Already auditable, already the value every other module reads. A second copy in Redis would be a second truth |
| OAuth flow | Instagram Login (`instagram_business_*` scopes) | No Facebook Page required, which is the flow that makes onboarding one click. Facebook Login stays available later without changing the schema |
| Connection workflow | The WhatsApp surface, mirrored: same four stage words, same route names wherever the concept exists, same three-layer owner gate, same read-only member view | A customer who connected one channel must recognise the second. A second vocabulary for the same five states is how two screens drift apart until neither is trustworthy |
| State parameter | HMAC over `{workspaceId, userId, nonce, ts}`, 10-minute TTL, signed with a key **derived from** `WHATSAPP_ENCRYPTION_KEY` under the label `instagram-oauth-state` | The callback is public and has no session cookie; a signed state is the authorisation. Deriving avoids reusing the encryption key for a second purpose, which is how one leak becomes two |
| Token storage | Existing `SecretBox` (AES-256-GCM) | One envelope format, one key, one rotation story. The reference project's separate `ENCRYPTION_KEY` is not adopted |
| Token lifetime | Long-lived token, refreshed by a `TOKEN_REFRESH` job 7 days before expiry | Instagram long-lived tokens last 60 days; a silent expiry is the failure the reference project lists as an open bug and must not be inherited |
| Reply priority | Campaign keyword → AI agent → account fallback | Keyword is free and deterministic, so it wins; the AI covers what keywords miss; the fallback means no DM is ever met with silence |
| Comment authors | Upserted as `Contact` (`waId` = IGSID) with a new `handle` field | The Inbox, CRM and alerts all assume a Contact. A parallel "InstagramContact" would fork every read |
| Model comparison | `mid` stored in the existing unique `wamid` column | Free idempotency on retried deliveries, no new unique index, no change to `inbox.status` |
| Deferred | Opening DM + postback reveal + follow-up chain, tracked links and CTR, story replies, comment moderation, Facebook Pages | Each is additive later; none is needed for the four agreed features |
| Module key | New `instagram`, owner-only by default like `whatsapp` | Connecting a channel is an owner act. Agents reach the threads through `inbox`, which they already have |

## Data model — migration `0033_instagram_channel`

```prisma
enum Channel {
  WHATSAPP
  INSTAGRAM
}

enum InstagramStatus {
  CONNECTED
  TOKEN_EXPIRED
  PERMISSION_MISSING
  DISCONNECTED
}

enum ChannelJobKind {
  COMMENT
  MESSAGE
  POSTBACK
  TOKEN_REFRESH
}

enum ChannelJobStatus {
  PENDING
  RUNNING
  DONE
  FAILED
}

enum InstagramEventStatus {
  RECEIVED
  FORWARDED
  IGNORED
  FAILED
}

/// The row every conversation and agent points at.
///
/// Deliberately thin: identity and tenancy only. Channel-specific data lives on
/// the child, so nothing is stored twice and adding a third channel later adds
/// a child table rather than a column set.
///
/// `externalId` is Meta's own address for the channel — `phone_number_id` for
/// WhatsApp, `instagram_id` for Instagram. It is the key in every delivery and
/// every send, and the one column the sending code reads.
model ChannelAccount {
  id          String   @id @default(uuid()) @db.Uuid
  workspaceId String   @map("workspace_id") @db.Uuid
  /// Who connected it. Audit trail; tenancy is `workspaceId`.
  userId      String   @map("user_id") @db.Uuid
  channel     Channel
  externalId  String   @map("external_id")
  label       String?
  /// Stamped on every accepted delivery, including ignored ones. Answers
  /// "is the panel telling Meta the right URL?" without reading logs.
  lastEventAt DateTime? @map("last_event_at")
  /// Deliveries accepted for this account. Mirrors `WhatsAppAccount.eventCount`
  /// so the channel card can say "3 events" without counting rows.
  eventCount  Int       @default(0) @map("event_count")
  createdAt   DateTime @default(now()) @map("created_at")
  updatedAt   DateTime @updatedAt @map("updated_at")

  workspace     Workspace         @relation(fields: [workspaceId], references: [id], onDelete: Cascade)
  whatsapp      WhatsAppAccount?
  instagram     InstagramAccount?
  agents        Agent[]
  conversations Conversation[]
  channelJobs   ChannelJob[]

  @@unique([channel, externalId])
  @@index([workspaceId, channel])
  @@map("channel_accounts")
}

/// Instagram-only fields. The id is both primary key and the FK to
/// `ChannelAccount`, so the two rows are one identity.
///
/// `instagramId` is not repeated here: it is `ChannelAccount.externalId`. One
/// address, one place.
model InstagramAccount {
  id                  String          @id @db.Uuid
  username            String?
  /// Meta's `account_type`: BUSINESS or CREATOR. Stored for support, not for
  /// behaviour — a personal account is rejected before this row is written.
  accountType         String?         @map("account_type")
  /// AES-256-GCM envelope from `SecretBox`. Never logged, never selected by a
  /// route that returns JSON.
  /// Null after a disconnect. The row and its threads survive; the credential
  /// does not. Same rule as `whatsapp_accounts.access_token_cipher`.
  accessTokenCipher   String?         @map("access_token_cipher")
  tokenExpiresAt      DateTime?       @map("token_expires_at")
  /// Set when `POST /{ig-id}/subscribed_apps` succeeds. Without it Meta sends
  /// nothing, however correct the webhook URL is, so it is a diagnosable state
  /// rather than an assumption.
  webhookSubscribedAt DateTime?       @map("webhook_subscribed_at")
  /// Set by Meta's GET handshake. Deliberately separate from the line above:
  /// a verified dialog proves the URL and token are right, and a subscription
  /// proves Meta will deliver. Either can be true alone, and the screen has to
  /// tell the owner which one is missing.
  webhookVerifiedAt   DateTime?       @map("webhook_verified_at")
  status              InstagramStatus @default(CONNECTED)
  /// Why the status last changed, in words an owner can act on.
  statusReason        String?         @map("status_reason")
  graphVersion        String          @map("graph_version")
  createdAt           DateTime        @default(now()) @map("created_at")
  updatedAt           DateTime        @updatedAt @map("updated_at")

  account ChannelAccount @relation(fields: [id], references: [id], onDelete: Cascade)

  @@map("instagram_accounts")
}

/// A unit of work created by the webhook and claimed by the in-process loop.
///
/// The webhook inserts and returns 200. Every Meta call happens here, because a
/// slow webhook is a webhook Meta retries.
model ChannelJob {
  id               String           @id @default(uuid()) @db.Uuid
  workspaceId      String           @map("workspace_id") @db.Uuid
  channelAccountId String           @map("channel_account_id") @db.Uuid
  kind             ChannelJobKind
  /// The parsed event, exactly as the parser produced it.
  payload          Json
  /// Natural idempotency. A redelivered webhook cannot create a second job.
  dedupeKey        String           @unique @map("dedupe_key")
  status           ChannelJobStatus @default(PENDING)
  attempts         Int              @default(0)
  /// Delayed work (read fallback, token refresh) waits here.
  runAt            DateTime         @default(now()) @map("run_at")
  lockedAt         DateTime?        @map("locked_at")
  lastError        String?          @map("last_error")
  createdAt        DateTime         @default(now()) @map("created_at")
  updatedAt        DateTime         @updatedAt @map("updated_at")

  account ChannelAccount @relation(fields: [channelAccountId], references: [id], onDelete: Cascade)

  @@index([status, runAt])
  @@index([workspaceId, createdAt])
  @@map("channel_jobs")
}

/// The debugging surface for deliveries.
///
/// A delivery whose account cannot be resolved is recorded here instead of
/// being discarded. The WhatsApp webhook learned this the hard way: an event
/// naming only the WABA was dropped in silence and the feature looked broken.
model InstagramEvent {
  id               String               @id @default(uuid()) @db.Uuid
  /// Null when the entry id matched no connected account.
  channelAccountId String?              @map("channel_account_id") @db.Uuid
  workspaceId      String?              @map("workspace_id") @db.Uuid
  /// Meta's `object`, then the change field: `instagram.comments`, `instagram.messages`.
  field            String
  payload          Json
  status           InstagramEventStatus @default(RECEIVED)
  /// Why it was ignored or failed, in words. Null on the happy path.
  reason           String?
  createdAt        DateTime             @default(now()) @map("created_at")

  @@index([workspaceId, createdAt])
  @@index([status, createdAt])
  @@map("instagram_events")
}

/// The handshake facts for a channel whose callback is platform-level.
///
/// WhatsApp stores one verify token per account, because a customer may bring
/// their own Meta app — which is why `WebhookAttempt` is per attempt and
/// `matchedAccountId` can be null. Instagram is the other case: every account
/// connects through our app, so there is exactly one callback URL and one verify
/// token per deployment. A row per channel is the honest shape, and the same
/// lesson applies either way: a rejected handshake must be visible, so the last
/// four characters the caller presented are kept. That is what separates "Meta
/// never called" from "Meta called with an older token" — two states that look
/// identical if all you store is a verified timestamp.
model WebhookHandshake {
  channel         Channel   @id
  verifiedAt      DateTime? @map("verified_at")
  lastAttemptAt   DateTime? @map("last_attempt_at")
  /// Last four characters of the presented token, never the secret itself.
  lastAttemptHint String?   @map("last_attempt_hint")
  lastAttemptOk   Boolean?  @map("last_attempt_ok")
  updatedAt       DateTime  @updatedAt @map("updated_at")

  @@map("webhook_handshakes")
}

model Contact {
  // existing fields unchanged
  /// The `@username` from a comment or a profile call. `waId` holds the IGSID
  /// for an Instagram contact and the phone number for a WhatsApp one, because
  /// both are "the channel's id for this person" and every consumer reads it
  /// that way. This field is what the Inbox shows instead.
  handle String?
}

model Agent {
  // `whatsappAccountId` renamed; the uuid is unchanged, so no row moves
  channelAccountId String @map("channel_account_id") @db.Uuid
}
```

`Workspace` gains `channelAccounts ChannelAccount[]`. `Conversation.account`
changes type from `WhatsAppAccount` to `ChannelAccount`, and so does
`Agent.account`; both keep the same foreign-key column and the same value.

`ChannelJob` has exactly one relation, to its account, with cascade: work that
has lost its account is garbage. Its `workspaceId` is a plain column, present
only so the queue-depth read is one index scan.

`InstagramEvent` and `InstagramDmLog` deliberately have **no** Prisma relations.
Both are append-only diagnostic records that must survive the deletion of the
account they mention, and a delivery that resolved to no account must still be
recordable. Neither ever appears in an `include`; both are read as flat filtered
lists.

### Migration statements

`0033_instagram_channel` is applied with `prisma migrate deploy`, never
`migrate dev` or `db push`. Order matters and is the whole safety argument:

```sql
CREATE TABLE channel_accounts (...);
CREATE TABLE instagram_accounts (...);
CREATE TABLE channel_jobs (...);
CREATE TABLE instagram_events (...);

-- One parent per existing number, with the SAME id. Nothing downstream moves.
INSERT INTO channel_accounts (id, workspace_id, user_id, channel, external_id,
                              label, created_at, updated_at)
SELECT id, workspace_id, user_id, 'WHATSAPP', phone_number_id,
       label, created_at, updated_at
FROM whatsapp_accounts;

-- The child keeps its primary key and becomes the FK.
ALTER TABLE whatsapp_accounts
  ADD CONSTRAINT whatsapp_accounts_id_fkey
  FOREIGN KEY (id) REFERENCES channel_accounts(id) ON DELETE CASCADE;

-- Repoint the two relations that used to name whatsapp_accounts directly.
ALTER TABLE conversations DROP CONSTRAINT conversations_account_id_fkey,
  ADD CONSTRAINT conversations_account_id_fkey
  FOREIGN KEY (account_id) REFERENCES channel_accounts(id) ON DELETE CASCADE;

ALTER TABLE agents RENAME COLUMN whatsapp_account_id TO channel_account_id;
ALTER TABLE agents DROP CONSTRAINT agents_whatsapp_account_id_fkey,
  ADD CONSTRAINT agents_channel_account_id_fkey
  FOREIGN KEY (channel_account_id) REFERENCES channel_accounts(id) ON DELETE CASCADE;

ALTER TABLE contacts ADD COLUMN handle TEXT;
```

The constraint names above are the ones Prisma generated; confirm them with a
schema dump of `conversations` and `agents` before applying, because a hand-typed
constraint name that does not exist fails the whole migration.

No `UPDATE` touches `conversations`, `messages`, `contacts` or `agents`. The
verification step after applying is a count check: `whatsapp_accounts` rows must
equal `channel_accounts` rows where `channel = 'WHATSAPP'`, and the conversation
count must be unchanged.

`unique (channel, external_id)` is the tenancy guard: one Instagram account
belongs to exactly one workspace, because two owners answering the same customer
is the same bug `whatsapp_accounts.phone_number_id` already prevents.

The parent deliberately has **no** `isDefault` flag. `WhatsAppAccount` already
owns that concept and a second copy would drift the first time somebody changed
one; Instagram instead resolves the account explicitly, or uses the single
connected one. Adding the flag later is a one-column migration; reconciling two
competing defaults is not.

## Connection workflow

Instagram connects through the same surface as WhatsApp, because a customer who
has connected one channel should recognise the second. Same four stage words,
same route names wherever the concept exists, same payload shapes, same
three-layer owner gate, same read-only member card. The one thing that differs
is the door: Meta's own authorisation page replaces the credentials form.

| WhatsApp (`v1/whatsapp`) | Instagram (`v1/instagram`) | Why it is the same shape |
| --- | --- | --- |
| `POST connect` | — | Instagram has no pasteable credentials. The route is absent rather than stubbed, so nothing calls it out of habit |
| `GET signup-config` | `GET config` | Tells the browser whether the one-click path exists on this deployment, and with which ids, before it paints a button |
| `POST embedded-signup` | `GET callback` (**public**) | Both finish the one-click path server-side. Instagram's is a browser redirect rather than a popup we open, and the signed `state` stands in for the session cookie |
| `GET connection` | `GET connection` | `{ account, stage, callbackUrl }`, identical. The verify token is platform-level here, so it rides on the account's `webhook` facts instead of being a per-account credential |
| `POST connection/sync` | `POST connection/repair` | Re-asks Meta for whatever is missing: the 24-hour sync there, `subscribed_apps` and a token re-read here |
| `GET profile` | `GET profile` | Business profile straight from Meta, same throttle, because every call is a Graph call |
| `POST verify-token/rotate` | — | One verify token per deployment, held in env. Minting one per tenant would be a secret nobody uses and a second thing to get out of step |
| `GET status` | `GET status` | `{ state, reason, number }`, the same `none`/`pending`/`live`/`error` words, the same cheap-by-default TTL |
| `POST check` | `POST check` | Forced re-check, past the TTL |
| `DELETE connection` | `DELETE connection` | Unsubscribe, then null the credentials and mark it `DISCONNECTED` — the row stays, so the threads stay readable, exactly as `whatsapp.service.disconnect` does |

`stage` is derived from Instagram's own columns with WhatsApp's exact rule:

```ts
function stageOf(row: InstagramRow): ConnectionStage {
  if (row.status === "TOKEN_EXPIRED" || row.status === "PERMISSION_MISSING") {
    return "error";
  }
  return row.lastEventAt !== null ? "live" : "webhook";
}
```

`details` when no row exists, returned by `connection()` as
`{ account: null, stage: "details", callbackUrl }` — the same object WhatsApp
returns. The four words keep their meanings: `details` = nothing stored,
`webhook` = stored but nothing delivered, `live` = a delivery arrived,
`error` = Meta rejected the credentials. `GET status` folds them into
`none`/`pending`/`live`/`error` for the sidebar dot and the read-only card.

The redirect, step by step, each failure visible:

1. `GET /v1/instagram/connect` (OWNER, `@Throttle` 10/60s) → `{ url }`, built as
   `https://www.instagram.com/oauth/authorize` with `client_id`,
   `redirect_uri`, `response_type=code`, the signed `state` and scopes
   `instagram_business_basic,instagram_business_manage_messages,instagram_business_manage_comments,instagram_business_manage_insights`.
   Insights is requested now because the channel card will want follower and
   post metrics later, and adding a scope after App Review means a second
   review.
2. The browser is sent to that URL. This is the one place the channels cannot
   match: WhatsApp opens Meta's Embedded Signup in a popup driven by the FB
   SDK, while Instagram Login is a full-page redirect we cannot wrap, because
   Meta owns the page and issues no SDK for it. The `state` is therefore the
   whole authorisation — the callback lands with no bearer token and no cookie.
3. `GET /v1/instagram/callback` (**public**) verifies the state signature and
   the 10-minute TTL. A bad state redirects to
   `/workspace/instagram?error=state` — never a JSON body, because a browser
   lands here.
4. `POST https://api.instagram.com/oauth/access_token`, form-encoded with
   `client_id`, `client_secret`, `grant_type=authorization_code`,
   `redirect_uri`, `code` → `{ access_token, user_id }`.
5. `GET https://graph.instagram.com/{version}/access_token?grant_type=ig_exchange_token&client_secret=…&access_token=…`
   → the 60-day token.
6. `GET /{version}/me?fields=user_id,username,account_type` → the display
   identity. A personal account is rejected here with a sentence naming the
   fix, because Graph would reject it later anyway and the customer needs to
   know now rather than after a silent month.
7. Upsert `ChannelAccount` (`channel: INSTAGRAM`, `externalId: user_id`) and
   `InstagramAccount` with the `SecretBox` ciphertext and `tokenExpiresAt`.
   `(channel, externalId)` keeps a second workspace from claiming the same
   account: the callback updates the row of the workspace that owns it and
   refuses to steal it from another.
8. `POST /{version}/{ig-id}/subscribed_apps?subscribed_fields=messages,comments`.
   A failure does **not** fail the connection: the row is stored with
   `webhookSubscribedAt: null`, `stage` stays `webhook`, and the screen says
   "Meta is not sending events yet" with a Repair button. Without this step a
   perfectly configured webhook URL receives nothing.
9. Redirect to `/workspace/instagram` — a 302 with no token in the query
   string, because a URL is the least private place in a browser.

`DELETE /v1/instagram/connection` calls `DELETE /subscribed_apps` and then
**updates** the rows rather than deleting them: `status: DISCONNECTED`,
`accessTokenCipher: null`, `webhookSubscribedAt: null`, `webhookVerifiedAt:
null`, and a `statusReason` that says the history is kept. A delete would
cascade through `conversations.account_id` and take the customer's threads with
it; `whatsapp.service.disconnect` already answered this question the other way,
and the parity rule settles it here. A failure at Meta is logged and does not
block the update: an owner who asked to disconnect must not be left looking at a
connection the product still claims to hold. `stage` falls back to `webhook`,
the same stage the WhatsApp screen shows after a disconnect.

Long-lived tokens are refreshed by a `TOKEN_REFRESH` job scheduled
`INSTAGRAM_TOKEN_REFRESH_DAYS` (default 7) before `tokenExpiresAt`, calling
`GET /{version}/refresh_access_token?grant_type=ig_refresh_token&access_token=…`.
The reference project lists unhandled token expiry as an open bug; scheduling
the refresh is how this design avoids inheriting it.

One connected account per workspace in phase 1, exactly as WhatsApp is one
number: `connection()`, `status()`, `check()` and `disconnect()` all resolve
"the" account. The unique index already permits several, so a picker later is
additive and changes no route.

## Webhook and parsing

`/api/v1/instagram/webhook` lives in its own **public, unguarded controller**,
mirroring `whatsapp-webhook.controller.ts`. This is not stylistic: a webhook in
a guarded controller answers 401 to Meta and the feature looks unimplemented.

- **GET** — `hub.mode=subscribe` and `hub.verify_token === INSTAGRAM_WEBHOOK_VERIFY_TOKEN`
  → echo `hub.challenge` with `Cache-Control: no-store`. Otherwise 403.
- **POST** — verify `X-Hub-Signature-256` against the HMAC of the **raw body**,
  accepting `INSTAGRAM_APP_SECRET` or `FACEBOOK_APP_SECRET`. Which secret Meta
  signs with depends on the app type, and guessing wrong produces a silent 401;
  accepting either is the behaviour the reference project settled on after the
  same problem. A failed signature writes an `InstagramEvent` with status
  `IGNORED` and `reason: "signature"` before answering 401.

`object` must be `"instagram"`. Anything else — including `"page"` — is recorded
and ignored. Note the general rule this design inherits from the WhatsApp
webhook: **never gate acceptance on one nested field.** For Instagram
`entry[].id` is the connected account id and is always present, so resolution is
`(channel: INSTAGRAM, externalId: entry[].id)`; an entry that resolves to no
account is recorded with `status: IGNORED, reason: "unknown-account"` rather
than dropped.

Parsers are pure functions in `instagram.webhook.ts`, ported as logic (not as
code) and each covered by its own test:

| Parser | Produces | Rules that must survive |
| --- | --- | --- |
| `parseCommentEvents` | `{ igId, commentId, text, authorId, authorName, mediaId }` | Skip `commenterId === entry.id` — a private reply to yourself is rejected by Meta and only produces a failed log and wasted retries |
| `parseMessageEvents` | `{ igId, mid, text, senderId }` | Drop `is_echo`, `is_deleted`, `is_unsupported` and `senderId === entry.id`. Without the echo rule an autoreply containing its own keyword triggers itself |
| `parsePostbackEvents` | `{ igId, userId, payload, mid }` | Drop `userId === accountId` |
| `parseInteractions` | `{ igId, userId, timestamp }` | Only inbound messages and postbacks may open a window. Comments and read receipts are not a user response |

The window itself is not maintained here: a stored inbound message sets
`Conversation.lastInboundAt`, and `windowOpen()` reads it. One truth.

Each parsed event becomes one `ChannelJob`:
`kind: COMMENT | MESSAGE | POSTBACK`, `dedupeKey` as decided above. `createMany`
with `skipDuplicates: true` makes a redelivered webhook a no-op rather than a
second reply.

## Job queue

`ChannelJobsService` implements `OnModuleInit`/`OnModuleDestroy` and owns a
2-second claim loop. Claiming is one statement:

```sql
UPDATE channel_jobs SET status = 'RUNNING', locked_at = now(), attempts = attempts + 1
WHERE id IN (
  SELECT id FROM channel_jobs
  WHERE status = 'PENDING' AND run_at <= now()
  ORDER BY run_at
  LIMIT 10
  FOR UPDATE SKIP LOCKED
)
RETURNING id, kind, payload, channel_account_id, attempts;
```

`SKIP LOCKED` is what makes this correct if the API is ever run on two
instances: two loops never claim the same job, and they interleave instead of
blocking.

- **Success** → `DONE`.
- **Retryable** (rate limit, 5xx, network, window closed *and* a fallback exists)
  → `run_at = now() + [5, 15, 45 min][attempts]`, back to `PENDING`.
- **Permanent** (token expired, permission, personal account, comment already
  answered) → `FAILED` with Meta's message in `lastError`. Retrying a `190`
  cannot succeed and would only delay the reconnect banner.
- **Reaper** — every loop, rows `RUNNING` with `locked_at` older than 5 minutes
  return to `PENDING`, so a process restart mid-job does not strand work.

The loop is bounded per tick (10 jobs) so a burst cannot starve the HTTP event
loop. The queue size is visible on the channel screen: `PENDING` depth plus the
oldest `run_at`, which is the honest "is it working?" number.

## Graph client and sending

`instagram.graph.ts` is a third Graph client beside `meta-graph.ts` and
`inbox.graph.ts`, following the same discipline: wire format confined to one
class, no endpoint URL in a service, a `TIMEOUT_MS` constant, and **the full
Meta error body preserved** (`code`, `error_subcode`, `fbtrace_id`). A client
that rebuilt errors as `{ message }` once made a `131047` classifier unreachable
dead code; that mistake is not repeated.

Base URLs are configuration, not literals, so tests can point at a stub:

| Purpose | Value |
| --- | --- |
| Authorize | `https://www.instagram.com/oauth/authorize` |
| Code exchange | `https://api.instagram.com/oauth/access_token` |
| Everything else | `INSTAGRAM_GRAPH_BASE_URL` + `/{version}`, default `https://graph.instagram.com` |

Error map, in this order because the window case arrives as a generic `10`:

| Condition | Class | Handling |
| --- | --- | --- |
| `code 10` and (`subcode 2534022` or message *outside of allowed window*) | `MessagingWindowClosedError` | `SKIPPED_WINDOW_CLOSED`; no retry unless a fallback path exists |
| `code 190` | `TokenExpiredError` | status `TOKEN_EXPIRED`, banner, job `FAILED` |
| `code 368 / 4 / 17` | `RateLimitError` | requeue with backoff |
| `code 10 / 100 / 200` | `PermissionError` | status `PERMISSION_MISSING`, message names the missing scope and App Review |
| otherwise | `MetaApiError` | job `FAILED` with the body kept |

Three send shapes, all `POST /{ig-id}/messages`:

- **Private reply** — `recipient: { comment_id }` + `message: { text }`. One per
  comment, and only within 7 days of the comment. Meta enforces both; the log
  records the refusal rather than retrying it.
- **DM** — `recipient: { id: IGSID }` + `message: { text }`, or a `button`
  template when the automation has a link button (button title capped at 20
  chars, body at 640).
- **Follow prompt** — the same DM shape with a postback button, used when the
  follow gate is on and `is_user_follow_business` says no.

`getUserFollowStatus` returns `boolean | null` and **fails open on null**: Meta
does not always answer, and refusing to send because a check failed punishes the
customer for an infrastructure problem. The log records `follow: unknown`.

## Inbox

No second thread model. An inbound Instagram message is written by
`instagram.store.ts` into the existing `Conversation` and `Message` rows:

| Instagram | `Message` |
| --- | --- |
| text | `kind: TEXT` |
| postback | `kind: BUTTON`, `payload` carries the tap |
| attachment | the matching media kind, `mediaPath` from our own storage |
| `mid` | `wamid` (already unique — free idempotency) |
| reply/quote | `contextWamid` |

`Contact.waId` holds the IGSID and `Contact.handle` the `@username`, so the
thread header reads like a person rather than a numeric id. The existing
`(workspaceId, waId)` unique key cannot collide across channels: an IGSID is 16
to 17 digits and E.164 allows at most 15, so one contact row can never be both a
phone number and an Instagram user.

`inbox.view.ts` adds one field to each thread: `channel`. The composer then
hides what does not exist on Instagram — template picker, bot-card sends,
campaign send — and shows the window state instead ("open until 14:20" or
"closed — the customer must message first"). The send path refuses a template on
an Instagram account with a 400 that says why, because a silent downgrade to
text would be a lie in the log.

Everything else is unchanged by design: assignment, interest chips, follow-up
tasks, notes, media, unread counts.

## Automations — phase 3, migration `0034_instagram_automations`

```prisma
enum InstagramTriggerScope {
  ANY_POST
  SPECIFIC_POSTS
}

enum InstagramDmStatus {
  PENDING
  SENT
  FAILED
  SKIPPED_NO_MATCH
  SKIPPED_DEDUP
  SKIPPED_RATE_LIMIT
  SKIPPED_WINDOW_CLOSED
  SKIPPED_FOLLOW_REQUIRED
}

model InstagramAutomation {
  id                String                @id @default(uuid()) @db.Uuid
  workspaceId       String                @map("workspace_id") @db.Uuid
  channelAccountId  String                @map("channel_account_id") @db.Uuid
  name              String
  isActive          Boolean               @default(true) @map("is_active")
  keywords          String[]              @default([])
  /// Whole-word by default: "link" must not match "linking", which is the
  /// difference between answering a request and answering a conversation.
  wholeWordMatch    Boolean               @default(true) @map("whole_word_match")
  scope             InstagramTriggerScope @default(ANY_POST)
  mediaIds          String[]              @default([]) @map("media_ids")
  publicReplyEnabled Boolean              @default(false) @map("public_reply_enabled")
  publicReplyText   String?               @map("public_reply_text")
  dmMessage         String                @map("dm_message")
  linkButtonLabel   String?               @map("link_button_label")
  linkUrl           String?               @map("link_url")
  followGateEnabled Boolean               @default(false) @map("follow_gate_enabled")
  followPromptText  String?               @map("follow_prompt_text")
  createdAt         DateTime              @default(now()) @map("created_at")
  updatedAt         DateTime              @updatedAt @map("updated_at")

  @@index([channelAccountId, isActive])
  @@map("instagram_automations")
}

/// One row per decision, including the ones that sent nothing.
///
/// A silent skip is the single most common "it does not work" report; the
/// reason is the only thing that turns it into a one-line diagnosis.
model InstagramDmLog {
  id               String            @id @default(uuid()) @db.Uuid
  workspaceId      String            @map("workspace_id") @db.Uuid
  channelAccountId String            @map("channel_account_id") @db.Uuid
  automationId     String?           @map("automation_id") @db.Uuid
  status           InstagramDmStatus
  /// COMMENT, MESSAGE or POSTBACK: which pipeline produced this row.
  source           String
  commentId        String?           @map("comment_id")
  mediaId          String?           @map("media_id")
  recipientId      String?           @map("recipient_id")
  matchedKeyword   String?           @map("matched_keyword")
  /// Meta's `message_id` on success. The join key for a later status webhook.
  mid              String?
  errorCode        String?           @map("error_code")
  errorMessage     String?           @map("error_message")
  createdAt        DateTime          @default(now()) @map("created_at")

  @@index([workspaceId, status, createdAt])
  @@index([channelAccountId, createdAt])
  @@map("instagram_dm_logs")
}
```

`InstagramDmLog` is relation-free for the reason stated in `0033`: it is an
append-only record that must outlive the account it names.

Matching runs in the `COMMENT` job, before any Graph call:

1. Load active automations for the account.
2. Filter by scope — `ANY_POST`, or `mediaIds` containing the comment's media id.
3. Match keywords with `keyword-matcher` semantics: emoji and punctuation
   stripped, lower-cased, whole-word regex or substring, **first match wins** so
   two campaigns cannot both reply.
4. If nothing matches → `SKIPPED_NO_MATCH` and stop. Silence is a decision and
   is recorded as one.
5. Dedupe: a `COMMENT` job per `(account, commentId)` already exists in the
   queue as its `dedupeKey`; a second automation on the same comment logs
   `SKIPPED_DEDUP`.
6. Follow gate, when enabled: `is_user_follow_business`. `false` → send the
   follow prompt, log `SKIPPED_FOLLOW_REQUIRED`; `null` → send anyway and record
   `follow: unknown`.
7. Public reply, when enabled — plain text on the comment, independent of the
   DM.
8. Send the private reply, or the DM with a link button.
9. Rate limit: 750 private replies per hour per account counts `SENT` rows on
   `channelAccountId` in the last hour. Over the cap → `SKIPPED_RATE_LIMIT` and
   `run_at` = one hour after the oldest of those rows, so the reply is delayed
   rather than lost.

Inbound `MESSAGE` jobs run the same three-tier ladder as WhatsApp: campaign
keywords first, then `ReplyIntake` (the existing agent), then the account
fallback message. Because `Agent.channelAccountId` now names a `ChannelAccount`,
`ReplyIntake.enqueue()` needs no change beyond being called.

## CRM — phase 4

The wiring is deliberately trivial, because the hard part was storing Instagram
messages as ordinary `Message` rows:

```ts
await this.leads.consider({ workspaceId }, stored);
```

`LeadIntake` already takes `(account: { workspaceId }, stored: StoredInbound[])`
and needs nothing else. Interest classification, round-robin by designation,
follow-up tasks and `lead.alerts` therefore work on Instagram without a second
implementation — including the two-channel alert behaviour shipped in `0032`.

A comment that matches a keyword creates the `Contact`, the `Conversation` and
(if the words say so) a lead. So comment-to-DM is also the CRM's cheapest lead
source: the person never messaged first.

`lead.alerts` needs no change: it reads `conversation.id + workspaceId`, and an
Instagram conversation is a conversation. The only addition is that the alert
text names the channel, so an employee is not surprised by a thread they cannot
answer from their own Instagram app.

## API — `Backend/src/instagram/`

`instagram.controller.ts` mirrors `whatsapp.controller.ts` decorator for
decorator: `@UseGuards(SupabaseAuthGuard, WorkspaceRolesGuard)` on the class,
`@Roles("OWNER")` on everything that writes,
`@Throttle({ default: { limit: 10, ttl: 60_000 } })` on everything that reaches
Meta.

| Route | Guard | Purpose |
| --- | --- | --- |
| `GET /v1/instagram/config` | OWNER | `{ enabled, appId, redirectUri, graphVersion }` |
| `GET /v1/instagram/connect` | OWNER, throttled | `{ url }` for the browser |
| `GET /v1/instagram/connection` | OWNER | `{ account, stage, callbackUrl }` |
| `POST /v1/instagram/connection/repair` | OWNER, throttled | `subscribed_apps` + token re-read |
| `GET /v1/instagram/profile` | any role, throttled | business profile |
| `GET /v1/instagram/status` | any role | `{ state, reason, number }` |
| `POST /v1/instagram/check` | any role, throttled | forced re-check |
| `DELETE /v1/instagram/connection` | OWNER | unsubscribe, then disconnect (null the token, keep the row) |
| `GET /v1/instagram/events` | OWNER | recent `InstagramEvent` rows |
| `GET /v1/instagram/queue` | OWNER | `{ pending, running, oldestRunAt, failedLastHour }` |
| `GET /v1/instagram/callback` | **public, own controller** | OAuth completion, 302 |
| `GET /v1/instagram/automations` | phase 3 | list |
| `POST /v1/instagram/automations` | phase 3 | create, validated like `templates.payload.ts` |
| `PATCH /v1/instagram/automations/:id` | phase 3 | update, including `isActive`-only |
| `GET /v1/instagram/logs` | phase 3 | filterable `InstagramDmLog` |

The callback lives in its own controller with **no** guard: a browser redirect
carries no session, and the signed state is the authorisation. The webhook is
the same shape of exception and lives in `instagram.webhook.controller.ts`.

Typed errors follow the existing shape: `{ message, code }` with
`INSTAGRAM_NOT_CONFIGURED` (503, names the missing variable),
`INSTAGRAM_PERSONAL_ACCOUNT` (400), `INSTAGRAM_TOKEN_EXPIRED` (409),
`INSTAGRAM_WINDOW_CLOSED` (409).

One existing surface must change: `POST /v1/agents` binds an agent to a number
today. It gains `channelAccountId`, and the AI assistant screen lists every
channel account with a channel badge, because feature 3 cannot work until an
agent can be pointed at an Instagram account. Nothing else in `agents/` changes —
`ReplyIntake` already resolves agents by account id, and after the rename that id
is channel-neutral.

## Screens

`/workspace/instagram` is `/workspace/whatsapp` with the channel word changed:

```tsx
export default async function InstagramPage() {
  const role = await fetchAccessRole();

  return (
    <div className="space-y-6">
      <PageHeader
        description="Connect your Instagram professional account through Meta. Comments and messages are answered by the same agent and land in the same Inbox."
        eyebrow={nav.group}
        title={nav.title}
      />
      <InstagramPanel role={role} />
    </div>
  );
}
```

The three layers, identical to WhatsApp:

1. **Server-rendered role.** `fetchAccessRole()` runs in the server component
   and the answer is passed as a prop, so the branch is taken before a single
   element is serialised. A member's document never carries the connect wizard
   and no client cache can put it back. `null` (unconfirmed) resolves to the
   read-only card, because the safe answer for an unconfirmed caller is the one
   with no controls.
2. **Route guard.** Every route that can change the connection is
   `@Roles("OWNER")` and `WorkspaceRolesGuard` answers 403. The hidden control
   and the refused call are the same rule, so the two cannot drift.
3. **Module gate.** `instagram` joins `MODULE_KEYS`/`MODULE_LABELS`, gets a nav
   entry with `module: "instagram"` in the Settings group beside WhatsApp, and
   is added to **no** `MODULE_DEFAULTS` role list. `moduleForPath()` then makes
   `workspace-shell` paint `ModuleUnavailable` for a role the owner did not
   grant it, and `effectiveModules()` already gives the OWNER every key. The
   controller adds no `@RequiresModule`, matching `whatsapp`: the write routes
   are owner-only already, and a second gate would only be two refusals to keep
   in step.

The owner's panel reuses the stage vocabulary:

- `details` — one button, "Continue with Instagram", plus the callback URL and
  verify token Meta asks for, read-only and copyable.
- `webhook` — stored but nothing delivered: `subscribed_apps` state, the last
  handshake attempt with the four characters Meta presented, and Repair.
- `live` — `@username`, avatar, token expiry, event count, queue depth.
- `error` — Meta's own sentence and the one action that fixes it: Reconnect for
  `TOKEN_EXPIRED`, the missing scope's name for `PERMISSION_MISSING`.

The member's card is the WhatsApp read-only card with `@username` where the
phone number was: the account, whether events arrive, token expiry, one
"Managed by the owner" badge, and nothing that would 403. The automation list
joins the panel in phase 3.

Inbox — one screen, both channels. A badge per thread, a composer that changes
shape for Instagram, and WhatsApp-only actions absent rather than disabled with
a tooltip nobody reads.

Settings → Permissions — `instagram` appears beside `whatsapp` with the same
owner-only default.

## Permissions

| Action | OWNER | ADMIN | MANAGER | AGENT |
| --- | --- | --- | --- | --- |
| See an Instagram thread | ✓ | ✓ | ✓ | ✓ |
| Reply in an Instagram thread | ✓ | ✓ | ✓ | ✓ |
| Connect / disconnect the account | ✓ | — | — | — |
| See queue and events | ✓ | — | — | — |
| Manage automations (phase 3) | ✓ | ✓ | ✓ | — |
| Read the DM log (phase 3) | ✓ | ✓ | ✓ | — |

`instagram` is added to `MODULE_KEYS` and `MODULE_LABELS` but **not** to any
`MODULE_DEFAULTS` role list, exactly like `whatsapp`: connecting a channel is an
owner act, and `effectiveModules()` already gives the OWNER every key. That
difference is recorded in `modules.test.ts` rather than left implicit.

Secrets follow the WhatsApp rule rather than inventing one. The access token
never appears in any payload — `accessTokenHint` is its last four characters,
and `SecretBox` is the only thing that holds it whole. `INSTAGRAM_APP_SECRET`
and the state-signing key never leave the API. The verify token is shown in full
to the owner, exactly as WhatsApp's is, because it is ours, it is typed into
Meta by hand, and a hint is useless for that job.

## Failure modes

- **Webhook slow.** The handler verifies, resolves, inserts and answers. No
  Graph call, no model, no loop over history.
- **Redelivery.** `dedupeKey` is unique; `skipDuplicates` makes the second
  delivery a no-op. The reply cannot be sent twice.
- **Worker crash mid-job.** The reaper returns `RUNNING` rows older than 5
  minutes to `PENDING`; the job is idempotent because the send is guarded by the
  log row, not by hope.
- **Token expired.** `190` → `TOKEN_EXPIRED` + reason on the account, banner in
  the channel screen and the Inbox, job `FAILED` (not retried).
- **App Review missing.** `100` → `PERMISSION_MISSING` naming the scope. This is
  the expected state during development and the message says so.
- **`subscribed_apps` failed.** Account is stored and usable for sending; the
  screen says Meta is not delivering events and offers Repair.
- **Window closed.** `10/2534022` → `SKIPPED_WINDOW_CLOSED`, the composer shows
  the state, and nothing is retried into a refusal.
- **Two campaigns match one comment.** The `dedupeKey` lets exactly one win;
  the other logs `SKIPPED_DEDUP`.
- **Personal account.** Rejected at OAuth, before any row exists.
- **Account connected twice.** `(channel, externalId)` unique. The callback
  updates the existing row inside the workspace that owns it and refuses to
  steal it from another.
- **Instagram deauthorises the app** (there is a webhook for it). Recorded as an
  `InstagramEvent` and the account goes `DISCONNECTED`; phase 1 logs it, phase 2
  surfaces it.
- **Handshake answered by an older token.** `WebhookHandshake.lastAttemptOk` is
  false and `lastAttemptHint` names the four characters Meta sent, so the screen
  says "Meta is calling with a token ending `b3f1`" beside the current one
  instead of a bare "not verified". A mismatch is the single most common
  webhook complaint and the least self-explaining.
- **State expired or tampered with.** The callback redirects with
  `?error=state` and writes nothing. A 10-minute TTL on a signed payload is
  enough to stop a replay and short enough that an abandoned tab is the only
  cost.

## Configuration

New `Backend/src/config/env.ts` keys, all optional so a local API still boots
and the channel screen says what is missing instead of inventing a value:

| Variable | Purpose |
| --- | --- |
| `INSTAGRAM_APP_ID` | Instagram app id (numeric), same regex discipline as `META_APP_ID` |
| `INSTAGRAM_APP_SECRET` | Code exchange and webhook signature |
| `INSTAGRAM_WEBHOOK_VERIFY_TOKEN` | The `hub.verify_token` string entered in Meta's panel |
| `INSTAGRAM_OAUTH_REDIRECT_URL` | Must match Meta's panel **exactly**, including scheme and trailing path |
| `INSTAGRAM_WEBHOOK_PUBLIC_URL` | Shown to the owner to paste into Meta; captured at construction |
| `INSTAGRAM_GRAPH_BASE_URL` | Default `https://graph.instagram.com`; the test seam |
| `INSTAGRAM_TOKEN_REFRESH_DAYS` | Default `7` |

Both URLs are displayed, never derived. Deriving `api.aotms.com` from
`WHATSAPP_WEBHOOK_PUBLIC_URL` would break silently the first time one of them
changes, and Meta compares the callback string exactly.

Adding a key means updating `envSchema` and `Backend/.env.example` in the same
change — that is the existing rule and this design does not except itself.

## Prerequisites (yours, not code)

1. A **Professional** Instagram account (Business or Creator) for testing.
   Personal accounts cannot receive these webhooks at all.
2. A Meta app with the **Instagram** product added, `INSTAGRAM_APP_ID` and
   `INSTAGRAM_APP_SECRET` copied from it.
3. The webhook callback URL and verify token entered in Meta's panel — they must
   match the two environment variables character for character.
4. **App Review** for `instagram_business_manage_messages` and
   `instagram_business_manage_comments`, plus **Advanced Access** for
   `instagram_business_basic`. Until then, only accounts holding a role on your
   app can connect. This queue is measured in days to weeks and is the real
   schedule risk, so it should be submitted the same week phase 1 starts.

Until 1–4 exist I can build and unit-test every rule in this document, but I
cannot verify a single real DM. The phase 1 acceptance step is a real comment
and a real DM on the test account, not a passing test suite.

Note: migration `0032_lead_alert_channel` is written but **not applied**. A
deploy applies `0032` and then `0033` in order, which is correct; it does mean
the first deploy carrying this work also carries that pending change.

## Test plan

Backend tests are `node:test` + `node:assert/strict`, compiled to `.test-dist/`.

- `instagram.webhook.test.ts` — every parser against real recorded payloads:
  self-comment skipped, echo/deleted/unsupported dropped, self-sent postback
  dropped, attachment-only message produces no MESSAGE job, `object: "page"`
  ignored, unknown `entry.id` recorded as `IGNORED` and not enqueued.
- `instagram.signature.test.ts` — valid signature for each of the two secrets,
  tampered body rejected, missing header rejected, non-ASCII body hashed as
  UTF-8 bytes.
- `instagram.oauth.test.ts` — state round-trip, tampered state rejected, expired
  state rejected, `PERSONAL`/`MEDIA_CREATOR` rejected, `subscribed_apps` failure
  still stores the account with `webhookSubscribedAt: null`, and no token ever
  appears in the response body.
- `instagram.connection.test.ts` — the parity contract: no row returns
  `{ account: null, stage: "details" }`; a row with no delivery returns
  `webhook`; one delivery returns `live`; `TOKEN_EXPIRED` and
  `PERMISSION_MISSING` return `error`; and `status` folds the same columns into
  `none`/`pending`/`live`/`error`. This is the test that keeps the second
  channel from growing a vocabulary of its own.
- `instagram.graph.test.ts` — the error map, including `10 + 2534022`, `10` with
  the window text and no subcode, `190`, `368`, `100`, and an unknown code
  keeping its full body.
- `instagram.jobs.test.ts` — claim returns each row once under concurrent
  claims; retry writes `run_at` forward; a `190` failure is not retried; the
  reaper releases a stuck row.
- `instagram.comment.test.ts` — first keyword wins; scope filtering; no-match
  logs `SKIPPED_NO_MATCH`; second automation logs `SKIPPED_DEDUP`; follow gate
  `false` sends the prompt and `null` sends anyway; the hourly cap delays rather
  than drops.
- `instagram.store.test.ts` — a repeated `mid` stores one `Message`; a postback
  stores `kind: BUTTON`; `lastInboundAt` advances only on inbound.
- `agents`/`reply.intake` regression test — an agent bound to an Instagram
  `ChannelAccount` is selected for an Instagram conversation, and a WhatsApp
  agent is not.
- **Regression, and the real gate:** the full existing suite (683 tests) plus a
  manual WhatsApp smoke test after the migration, because phase 1 is the only
  phase that touches shared tables.
- Frontend gates: `tsc --noEmit`, `eslint src --max-warnings=0`, `next build`.
- Backend gates: `tsc`, `npm test`, `nest build`,
  `prisma migrate diff --from-schema-datasource --to-schema-datamodel --script`
  producing DDL identical to the hand-written migration — the only available
  proof that the SQL matches the model.

## Open questions

None blocking. Deferred by decision, each additive later: the opening-DM →
button → reveal → follow-up chain, tracked links and CTR, story replies, comment
moderation, Facebook Page support, and snapshotting Instagram media and follower
history for the channel screen. One thing to revisit after real traffic: whether
`InstagramDmLog` should be folded into a single channel-agnostic automation log,
which the shared `ChannelAccount` now makes possible.