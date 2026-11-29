# Instagram channel, phase 1 — implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Connect a Professional Instagram account through the same connection surface as WhatsApp — same four stage words, same route names, same owner gate — receive Meta's webhooks, and answer inbound DMs with the existing AI agent.

**Architecture:** One hand-written Prisma migration introduces a `ChannelAccount` parent whose rows copy existing `whatsapp_accounts` ids, so `Conversation`, `Agent`, the Inbox, the CRM and the alerts all key off one id and no existing row is rewritten. A new `Backend/src/instagram/` Nest module owns OAuth, the public webhook, a Postgres-backed job queue, a Graph client and a store that writes Instagram traffic into the existing `Conversation`/`Message`/`Contact` tables. The frontend gets `/workspace/instagram`, a server-rendered role gate and a read-only member card, mirroring `/workspace/whatsapp`.

**Tech Stack:** NestJS 11, Prisma 6.19.3 on Supabase Postgres (transaction pooler), `node:test` + `node:assert/strict` with a stubbed Prisma, Next.js 16 App Router, Tailwind with the existing design tokens.

**Spec:** `Docs/superpowers/specs/2026-11-29-instagram-channel-design.md`

## Global Constraints

- **Do not commit, do not push, do not deploy.** Every task ends with a verification checkpoint, never a `git commit`.
- **Never run `prisma migrate dev`, `prisma db push` or `prisma migrate deploy`.** The migration is authored as SQL and applied by the owner at deploy time. `npx prisma validate` and `npx prisma generate` are the only Prisma commands this plan runs.
- **No interactive `$transaction`.** The runtime URL goes through Supabase's transaction pooler, which cannot carry one. Every write is individually idempotent instead; the queue claim is one `UPDATE … RETURNING`.
- **Every query is scoped by the `workspaceId` from `WorkspacesService.primaryFor(claims)`.** A workspace id or user id from a request body is never trusted as a tenant scope.
- **The public surface is exactly two controllers with no guard:** `instagram.oauth.controller.ts` (the redirect target) and `instagram.webhook.controller.ts` (Meta). Nothing else leaves the `SupabaseAuthGuard`.
- **Never send a real Instagram message, comment reply or OAuth exchange during tests.** Every Graph call is stubbed through `globalThis.fetch`, the way `Backend/src/whatsapp/meta-graph.sync.test.ts` does it.
- **New backend tests** are `node:test` + `node:assert/strict`, in a `*.test.ts` file beside the source they cover.
- **Backend gates:** `npm run typecheck`, `npm test`, `npx nest build`. **Frontend gates:** `npx tsc --noEmit`, `npx eslint . --max-warnings=0`, `npm run build`.
- **PowerShell:** separate statements with `;`, never `&&`.
- Copy these strings exactly: module key `instagram`; table names `channel_accounts`, `instagram_accounts`, `channel_jobs`, `instagram_events`, `webhook_handshakes`; stage words `details | webhook | live | error`; state words `none | pending | live | error`; error codes `INSTAGRAM_NOT_CONFIGURED`, `INSTAGRAM_PERSONAL_ACCOUNT`, `INSTAGRAM_TOKEN_EXPIRED`, `INSTAGRAM_WINDOW_CLOSED`; scopes `instagram_business_basic,instagram_business_manage_messages,instagram_business_manage_comments,instagram_business_manage_insights`.
- Column names are snake_case and table names are the `@@map` values, because the migration is written by hand.

## Rulings this plan fixes

The spec is the authority; these twenty-three points were fixed while turning it into steps, and each is visible rather than silent.

1. **The agent's column rename lands in Task 1, with the migration, in one change.** A rename migration and the TypeScript that reads the column cannot be committed apart — between them the repository does not compile. Task 1 is therefore bigger than a schema task, and its gate is the full suite, not `prisma validate` alone.
2. **`ConnectionStage` and `ConnectionState` move to a shared file and are re-exported by `whatsapp.service.ts`.** Two copies of the same four words is precisely the drift the parity requirement exists to prevent. `WebhookFacts` does **not** move: the two channels fill different fields (`lastUnmatched*` there, `lastAttempt*` here) and one interface would force each to carry a lie.
3. **The spec names four Graph error classes; the plan uses one class with a `kind` discriminant.** `window | token | rate | permission | other` carries the same five outcomes with one `catch`, one test table and no five-way `instanceof` chain. It reuses `MetaErrorBody` from `meta-graph.ts`, so the code/subcode/fbtrace fields are preserved exactly as the spec requires.
4. **`GET /v1/instagram/config` returns `redirectUri`, not a "signup config id".** Instagram Login has no configuration object to name; the value the browser needs is the same string the API sends to Meta, and it is shown so a mismatch is visible rather than inferred.
5. **`InstagramGraph` is provided by its own leaf `InstagramGraphModule`, not by `InstagramModule`.** `InboxSender` must send Instagram text from Task 8 onward, and `InstagramModule` imports `AgentsModule`, which imports `InboxModule` — a provider exported straight from `InstagramModule` closes that loop into a circular import Nest refuses. A module with no `imports` of its own cannot. Task 8 creates the leaf module in `Backend/src/instagram/instagram.graph.module.ts`, and Task 9's `InstagramModule` imports it instead of declaring the provider.
6. **Between Task 1 and Task 8, `reply.service.ts` reads its send target through `account.whatsapp` and treats anything else as `no-channel`.** Retargeting `Conversation.account` to `ChannelAccount` removes `phoneNumberId`, `graphVersion` and `accessTokenCipher` from that relation, so the old select stops compiling the moment Task 1 lands — and no Instagram conversation can exist before Task 9 to be skipped. Task 1 therefore ships the one-line scoping shown in its Step 3, and Task 8 replaces it with the real channel-aware read. The interim state changes no behaviour on any row that exists today.
7. **`DELETE connection` disconnects; it does not delete.** The spec's first draft deleted the parent and relied on the cascade through `conversations.account_id` — which would destroy every thread that account ever held, while `whatsapp.service.disconnect` explicitly keeps history ("The chat history is kept, and connecting this number again brings it back"). The parity requirement the owner approved settles the contradiction in favour of the update, and the spec now says so: `accessTokenCipher` is nullable, the status becomes `DISCONNECTED`, and `stageOf` falls back to `webhook`. If a future phase adds a true delete, it needs a confirmation screen and a retention policy, neither of which is in phase 1.
8. **`TOKEN_REFRESH` is implemented, not deferred: the handler lives in Task 8 and a daily runner in Task 9 enqueues it.** The application has no scheduler — `campaigns.runner.ts` is a `setInterval` with `unref()` — so a handler with no producer would be dead code, and a producer with a stub handler would mark jobs `DONE` while the token quietly lapses. Both halves are written in phase 1 because a 60-day token is shorter than the gap between releases this project ships on.
9. **`inbox.sender.ts` needs the same interim read as `reply.service.ts`.** The Step 3 list named one reader of `conversation.account`; `InboxSender.attachment()` is a second, selecting `accessTokenCipher` and `graphVersion` through `message.conversation.account` to fetch an inbound file. Retargeting the relation breaks it the same way, so Task 1 scopes that select through `account.whatsapp` and refuses a non-WhatsApp thread with the `NO_CHANNEL` conflict the method already throws for a disconnected row. Task 8 rewrites the block once `AccountCredentials` carries a channel. Cost if wrong: one select shape Task 8 was going to replace regardless.
10. **The shared vocabulary is imported *and* re-exported, not re-exported alone.** `export type { … } from "…"` publishes the names without binding them in the file that writes it, and `whatsapp.service.ts` uses both types in its own signatures — a bare re-export fails `typecheck` with `Cannot find name 'ConnectionStage'`. The file therefore carries `import type { … }` beside the `export type { … }`, which is the only shape that keeps every existing importer working. Cost if wrong: none; this is strictly the compiling form of the same intent.
11. **Task 5's webhook-test helper must build Meta's envelope, not a bare array.** The plan's `entry` helper emitted `[{ id, time, changes }]`, while `entriesOf` reads the delivery Meta actually posts — `{ entry: [ … ] }`. Loosening `entriesOf` to also accept a bare array would make the test pass against a payload that never arrives, so the helper was corrected instead: `{ entry: [{ id, time, changes }] }`. A parser tested on the wrong envelope is a parser nobody has tested. Cost if wrong: none; the corrected helper is the real wire shape.
12. **`assert.equal` cannot compare the `{ increment: 1 }` shape.** Under `node:assert/strict` it is `strictEqual`, so two structurally identical objects are two different references and the assertion fails whatever the store does. Task 6's unread-counter test uses `assert.deepEqual`. Cost if wrong: none — the assertion now tests the value.
13. **Task 7's claim-SQL regexes must allow the quoted identifier.** The statement writes `"status" = 'RUNNING'` and `"run_at" <= now()`, so the plan's `/status = 'RUNNING'/` and `/run_at <= now\(\)/` can never match — the closing quote sits between the name and the operator. The patterns became `/status"? = 'RUNNING'/` and `/run_at"? <= now\(\)/`. Quoting the identifiers is the repository's SQL style; the regex was the wrong side. Cost if wrong: none.
14. **`AccountCredentials` has two more constructors than Task 8 listed: `inbox.service.ts` and `campaigns.delivery.ts`.** `InboxService.sendTarget()` read the conversation's account through `whatsAppAccount.findFirst`, keyed on `conversation.accountId` — the same uuid, but a table that has no Instagram rows, so every Instagram thread would have answered `NO_CHANNEL` to the composer. It now reads `ChannelAccount` with both children, picks the credential per channel, and words the refusal for the channel it found. `CampaignsDelivery.send()` passes a narrower `SendAccount` straight through, so it now builds the WhatsApp-shaped target at the boundary; campaigns are templates and Instagram has none. Cost if wrong: an Instagram thread an agent could open but not answer.
15. **`typing` and `read` are silent no-ops on Instagram, not refusals.** Both contracts are "never surface an error" — a banner over a reply that will send fine is worse than a bubble that never appeared — and Instagram has neither a typing indicator nor a read-receipt API. They return `{ sent: false, reason: null }` for a non-WhatsApp account instead of calling `refuseOnInstagram`, which would turn a courtesy into a 400 on a working thread. Cost if wrong: none; no request is sent either way.
16. **Task 8's webhook snippet had three defects, fixed in the write.** (a) It selected `instagram: { select: { lastEventAt: true } }`, but `lastEventAt` and `eventCount` live on `channel_accounts`, not `instagram_accounts` — the stamp is a `ChannelAccount.update`, as written. (b) It called `this.accountFor(...)` before defining it: the cache is a `Map` closed over inside `receive`, so a batch of DMs from one account is one lookup rather than an N+1. (c) The postback key `postback_<acct>_<user>_<mid>` collapses to the same string for every postback from one user when Meta omits the mid, and `skipDuplicates` would then drop the second tap forever — the key falls back to the clock when there is no mid, trading a rare duplicate for a silent drop. Cost if wrong: one duplicate job in a case Meta does not normally produce.
17. **`callback` reconnects by updating the account row, never by deleting it.** The plan's `deleteMany` + `create` guarded the `(channel, externalId)` collision by removing the row and minting a fresh uuid — but `conversations.account_id` is `onDelete: Cascade`, so every reconnection would have taken the account's whole inbox with it and landed the owner on an empty screen. That is the exact failure `whatsapp.service.disconnect` records in its own comment ("reconnecting a number used to land on an empty inbox"), and it contradicts Ruling 7. The row is therefore found first: an existing row in the same workspace is updated in place (credentials, label, status back to `CONNECTED`, `webhookSubscribedAt` reset to null before the new subscribe attempt) so its uuid — and its threads — survive; no row means create. A row owned by a *different* workspace is refused (`?s=failed`) rather than adopted, because the unique key is global and the plan's original `deleteMany` scoped to one workspace relied on the unique violation to refuse exactly that. Cost if wrong: none — this is the shape the WhatsApp connect path already uses.
18. **Two type errors in Task 9's own snippet, fixed in the write.** (a) `ACCOUNT_SELECT` did not select `label`, yet `status()` returns `display: row.label ?? …` — `label: true` added. (b) The nested child create passed `id`, but for a one-to-one relation whose foreign key *is* the primary key Prisma derives it from the parent and excludes it from `InstagramAccountCreateWithoutAccountInput`; the nested `create` now carries the credential fields only. Cost if wrong: none; both are the compiling form of the same intent.
19. **Three facts the screen needs were not on any route, so three fields were added.** Task 10 renders a verify token, Meta's last handshake attempt and an event count, but Task 9 shipped no way to read them: `config()` gained `verifyToken` (the deployment's `INSTAGRAM_WEBHOOK_VERIFY_TOKEN`, owner-only like the rest of `GET config`), `connection()` gained `webhook` from `InstagramEvents.facts()`, and `publicAccount()` gained `eventCount`. Without the first, the `webhook` stage can say "paste the verify token into Meta" and then not show it — the one screen where a 403 has to be diagnosed by comparison. Without the second, "Meta never called" and "Meta called with an older token" are the same picture, which is exactly the distinction that stage exists to draw. Cost if wrong: one additive field per route, and the verify token is a deployment-wide string now visible to every workspace owner — the same audience that can already read `appId` and rewrite the connection.
20. **`CopyField` moved to `src/components/workspace/` rather than being imported across features.** The Instagram card needs the same copy-to-clipboard field the WhatsApp card uses, and `features/instagram` importing `features/whatsapp` (or a second copy of the component) would break the layering rule that keeps features independent. It is one `git mv` and one import update in `webhook-fields.tsx`, against a permanent cross-feature edge. Cost if wrong: none; the file's contents are unchanged.
21. **The nav and heading icons are `Camera`, because this `lucide-react` build has no brand icons.** `import { Instagram }` fails `tsc` with `has no exported member` — the package ships 7061 exports and none of them is a Meta or Instagram mark. `Camera` is the nearest generic glyph that reads as photography; adding a branded SVG would mean a new icon component for one nav item. Cost if wrong: a logo instead of a camera in two places, replaceable in one import each.
22. **The backend module registry had no `instagram` key, so Task 10's screen was unreachable.** Task 10 added the key to the frontend's `config/modules.ts` and left the backend alone — but `useModule()` reads `access.modules`, which the API derives from `Backend/src/workspaces/modules.ts`. Without the key there, an owner's module list did not contain `instagram`, so the panel rendered `ModuleUnavailable` and the nav item hid itself; the page existed and nobody could open it. `"instagram"` is now in `MODULE_KEYS` and `MODULE_LABELS` and in none of the `MODULE_DEFAULTS` lists, which is what makes it owner-only — the owner sees `ALL_MODULES` by definition, and Task 11's test is what pins that down for the other three roles. Cost if wrong: an extra row on the permissions screen, which is the point of adding a channel.
23. **Task 11's three premises about the agent surface were all stale; the requirement was met where the binding actually happens.** (a) There is no `whatsappAccountId` field in either agent DTO — `AgentsService.create` bound every agent to `defaultAccount(...)` server-side, so nothing was renamed; an optional `channelAccountId` was added instead, checked with `channelAccount.findFirst({ id, workspaceId })`, answered with 404 `CHANNEL_NOT_FOUND` when it is not this workspace's and 409 `NO_CHANNEL` when the child status is `DISCONNECTED`, and omitting it keeps today's WhatsApp default so every existing client creates exactly what it did. (b) The `agent.router.test.ts` test would have asserted nothing new: all eighteen tests in that file already call `router.choose({ channelAccountId, … })`, so the type the plan wanted proven is proven by the file it sits in; the three tests went to the new path instead (`agents.binding.test.ts`: an Instagram id binds; a foreign id is 404 and creates nothing; a disconnected id is 409) — which is why the suite ends at **732**, not the 730 the plan predicted. (c) There is no "WhatsApp number select" in the agent form, and `agent-form.tsx` does not (and should not) rebind an agent after creation; the picker sits in the "New agent" creator, appears only when the workspace has more than one open account, preselects the first, and the header's "Answering on" now names the *selected agent's* bound account with a `WhatsApp` / `Instagram` badge instead of the workspace's default number — which was wrong the moment two accounts existed. The empty state keyed off that same default, so an Instagram-only workspace was told to connect a WhatsApp number and shown no creator; it now keys off the account list. Cost if wrong: an agent can be pointed at the wrong account at creation and has no way to be moved afterwards — phase 2's problem, and the badge makes the mistake visible immediately.

## File structure

| Path | Responsibility |
| --- | --- |
| `Backend/prisma/schema.prisma` | `Channel`, four Instagram enums, `ChannelAccount`, `InstagramAccount`, `ChannelJob`, `InstagramEvent`, `WebhookHandshake`, `Contact.handle`, `Agent.channelAccountId`, retargeted relations |
| `Backend/prisma/migrations/0033_instagram_channel/migration.sql` | The same change as hand-written SQL: create, copy parents with the same uuid, repoint two foreign keys |
| `Backend/src/common/channels/connection.types.ts` | `ConnectionStage`, `ConnectionState` — the shared vocabulary |
| `Backend/src/config/env.ts` | Seven `INSTAGRAM_*` keys |
| `Backend/src/instagram/instagram.oauth.ts` | `signState`, `readState`, `authorizeUrl` — pure |
| `Backend/src/instagram/instagram.oauth.test.ts` | Round-trip, tamper, expiry, URL parameters |
| `Backend/src/instagram/instagram.graph.ts` | `InstagramGraph` + `classifyInstagramError` |
| `Backend/src/instagram/instagram.graph.test.ts` | Every error code, every send shape, the subscribe call |
| `Backend/src/instagram/instagram.graph.module.ts` | Leaf module exporting `InstagramGraph` — no `imports`, so `InboxModule` can depend on it without a cycle |
| `Backend/src/instagram/instagram.signature.ts` | `verifySignature` over the raw body, both secrets |
| `Backend/src/instagram/instagram.signature.test.ts` | Valid, tampered, missing header, UTF-8 body |
| `Backend/src/instagram/instagram.webhook.ts` | `parseCommentEvents`, `parseMessageEvents`, `parsePostbackEvents`, `parseInteractions` — pure |
| `Backend/src/instagram/instagram.webhook.test.ts` | Every anti-loop rule from the spec's parser table |
| `Backend/src/instagram/instagram.webhook.controller.ts` | Public GET handshake and POST delivery |
| `Backend/src/instagram/instagram.events.ts` | `record()` / `mark()` for `InstagramEvent`, plus handshake facts |
| `Backend/src/instagram/channel-jobs.service.ts` | Claim loop, handlers, backoff, reaper |
| `Backend/src/instagram/channel-jobs.test.ts` | Claim once, backoff, permanent failure, reaper |
| `Backend/src/instagram/instagram.store.ts` | Inbound message → `Conversation` / `Message` / `Contact` |
| `Backend/src/instagram/instagram.store.test.ts` | `mid` idempotency, postback, `lastInboundAt` |
| `Backend/src/instagram/instagram.service.ts` | `connection`, `status`, `check`, `config`, `connectUrl`, `callback`, `repair`, `disconnect`, `profile`, `queue` |
| `Backend/src/instagram/instagram.connection.test.ts` | The parity contract: stage and state derivation |
| `Backend/src/instagram/instagram.controller.ts` | Nine guarded routes, decorators copied from `whatsapp.controller.ts` |
| `Backend/src/instagram/instagram.oauth.controller.ts` | The public callback, no guard |
| `Backend/src/instagram/instagram.delivery.ts` | `MESSAGE` job: store, then `ReplyIntake`, then send |
| `Backend/src/instagram/instagram.delivery.test.ts` | Stored message → agent selected → reply sent once |
| `Backend/src/inbox/inbox.sender.ts`, `inbox.module.ts` | `AccountCredentials` gains `channel` and `instagramId`; `text()` branches to Graph; `InboxModule` imports `InstagramGraphModule` |
| `Backend/src/instagram/instagram.module.ts` | Wiring; imports `InstagramGraphModule` rather than declaring `InstagramGraph` |
| `Backend/src/instagram/instagram.runner.ts` | Daily pass: enqueue `TOKEN_REFRESH` for accounts inside `INSTAGRAM_TOKEN_REFRESH_DAYS` |
| `Backend/src/app.module.ts` | Import `InstagramModule` |
| `frontend/src/config/modules.ts` | `instagram` key and label |
| `frontend/src/config/workspace-nav.ts` | `/workspace/instagram` beside WhatsApp |
| `frontend/src/features/instagram/api.ts` | The connection contract |
| `frontend/src/features/instagram/components/instagram-panel.tsx` | Owner wizard vs read-only card |
| `frontend/src/features/instagram/components/connection-card.tsx` | The four stages |
| `frontend/src/app/(app)/workspace/instagram/page.tsx` | Server-rendered role gate |
| `Backend/src/agents/dto/*.ts`, `agents.service.ts` | Bind an agent to a `channelAccountId` |

---

### Task 1: `0033_instagram_channel` — schema, SQL, and the agent column rename

**Files:**
- Modify: `Backend/prisma/schema.prisma` (enums, `Workspace`, `WhatsAppAccount`, `Conversation`, `Contact`, `Agent`, new models at the end)
- Create: `Backend/prisma/migrations/0033_instagram_channel/migration.sql`
- Modify: `Backend/src/agents/agent.router.ts`, `agent.router.test.ts`, `agents.service.ts`, `knowledge.service.ts`, `knowledge.lease.test.ts`, `reply.service.ts`, `reply.intake.ts`
- Modify: `Backend/src/inbox/inbox.sender.ts` (`attachment()` reads its token through the relation — see Ruling 9)

**Interfaces:**
- Consumes: nothing.
- Produces: Prisma types `Channel`, `InstagramStatus`, `ChannelJobKind`, `ChannelJobStatus`, `InstagramEventStatus`, `ChannelAccount`, `InstagramAccount`, `ChannelJob`, `InstagramEvent`, `WebhookHandshake`; `Agent.channelAccountId`; `Contact.handle`.

- [ ] **Step 1: Add the enums and the five models to `schema.prisma`**

Append a section at the end of the file, exactly as the spec's data model reads:

```prisma
// ---------------------------------------------------------------------------
// Channels: one identity that every conversation and agent points at.
// ---------------------------------------------------------------------------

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

model ChannelAccount {
  id          String   @id @default(uuid()) @db.Uuid
  workspaceId String   @map("workspace_id") @db.Uuid
  /// Who connected it. Audit trail; tenancy is `workspaceId`.
  userId      String   @map("user_id") @db.Uuid
  channel     Channel
  /// `phone_number_id` for WhatsApp, `instagram_id` for Instagram.
  externalId  String   @map("external_id")
  label       String?
  lastEventAt DateTime? @map("last_event_at")
  eventCount  Int       @default(0) @map("event_count")
  createdAt   DateTime  @default(now()) @map("created_at")
  updatedAt   DateTime  @updatedAt @map("updated_at")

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

model InstagramAccount {
  id                  String          @id @db.Uuid
  username            String?
  accountType         String?         @map("account_type")
  /// Null after a disconnect: the row and its threads survive, the credential
  /// does not. Same rule as `whatsapp_accounts`.
  accessTokenCipher   String?         @map("access_token_cipher")
  tokenExpiresAt      DateTime?       @map("token_expires_at")
  webhookSubscribedAt DateTime?       @map("webhook_subscribed_at")
  webhookVerifiedAt   DateTime?       @map("webhook_verified_at")
  status              InstagramStatus @default(CONNECTED)
  statusReason        String?         @map("status_reason")
  graphVersion        String          @map("graph_version")
  createdAt           DateTime        @default(now()) @map("created_at")
  updatedAt           DateTime        @updatedAt @map("updated_at")

  account ChannelAccount @relation(fields: [id], references: [id], onDelete: Cascade)

  @@map("instagram_accounts")
}

model ChannelJob {
  id               String           @id @default(uuid()) @db.Uuid
  workspaceId      String           @map("workspace_id") @db.Uuid
  channelAccountId String           @map("channel_account_id") @db.Uuid
  kind             ChannelJobKind
  payload          Json
  dedupeKey        String           @unique @map("dedupe_key")
  status           ChannelJobStatus @default(PENDING)
  attempts         Int              @default(0)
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

model InstagramEvent {
  id               String               @id @default(uuid()) @db.Uuid
  channelAccountId String?              @map("channel_account_id") @db.Uuid
  workspaceId      String?              @map("workspace_id") @db.Uuid
  field            String
  payload          Json
  status           InstagramEventStatus @default(RECEIVED)
  reason           String?
  createdAt        DateTime             @default(now()) @map("created_at")

  @@index([workspaceId, createdAt])
  @@index([status, createdAt])
  @@map("instagram_events")
}

model WebhookHandshake {
  channel         Channel   @id
  verifiedAt      DateTime? @map("verified_at")
  lastAttemptAt   DateTime? @map("last_attempt_at")
  lastAttemptHint String?   @map("last_attempt_hint")
  lastAttemptOk   Boolean?  @map("last_attempt_ok")
  updatedAt       DateTime  @updatedAt @map("updated_at")

  @@map("webhook_handshakes")
}
```

- [ ] **Step 2: Retarget the three relations and add the two columns**

In `model Workspace`, beside `whatsappAccounts`:

```prisma
  channelAccounts ChannelAccount[]
```

In `model WhatsAppAccount`, beside `agents Agent[]`:

```prisma
  /// The shared identity row. Same id, one-to-one. Deleting the parent deletes
  /// this row, which is what the migration's foreign key encodes.
  channel ChannelAccount @relation(fields: [id], references: [id], onDelete: Cascade)
```

In `model Conversation`, change the relation **type only** — the field and the column stay:

```prisma
  account    ChannelAccount @relation(fields: [accountId], references: [id], onDelete: Cascade)
```

In `model Contact`, beside `tags`:

```prisma
  /// The `@username` for an Instagram contact. `waId` holds the IGSID.
  handle String?
```

In `model Agent`, rename the field, the column and the relation target:

```prisma
  channelAccountId String   @map("channel_account_id") @db.Uuid
  …
  account       ChannelAccount   @relation(fields: [channelAccountId], references: [id], onDelete: Cascade)
  …
  @@index([channelAccountId, isActive])
```

- [ ] **Step 3: Rename the 15 TypeScript call sites, and keep `reply.service.ts` compiling**

`Agent.whatsappAccountId` becomes `channelAccountId` in exactly these places. `Campaign`, `TemplateDailyStat`, `PricingDailyStat` and `AnalyticsSyncState` also own a `whatsappAccountId`; **they are not touched** — a mechanical repository-wide replace is the bug this list exists to prevent.

| File | Occurrences |
| --- | --- |
| `Backend/src/agents/agent.router.ts` | `choose` input, `chooseSmart` input, `shortlist` parameter, `where`, and the two `decide()` reads |
| `Backend/src/agents/agent.router.test.ts` | two `choose({ … })` calls |
| `Backend/src/agents/agents.service.ts` | three writes/reads |
| `Backend/src/agents/knowledge.service.ts` | one agent lookup |
| `Backend/src/agents/knowledge.lease.test.ts` | one fixture |
| `Backend/src/agents/reply.service.ts` | one routing call, plus the send-target read below |
| `Backend/src/agents/reply.intake.ts` | agent filter by `whatsappAccountId` |

Two readers **outside** `agents/` query `whatsAppAccount` by `conversation.accountId` — `inbox.service.ts` (`SEND_ACCOUNT_SELECT`, the composer's send path) and `crm/lead.alerts.ts` (the WhatsApp alert). Both keep compiling untouched, because the parent's uuid *is* the child's uuid, and both already treat `null` as "no WhatsApp channel for this thread". Do not change either in this task.

Rename the *parameter* too, so nothing reads `whatsappAccountId` while holding an Instagram account:

```ts
async choose(input: {
  channelAccountId: string;
  agentId: string | null;
  question: string;
}): Promise<Routing>
```

Then, in the same file, the `conversation` select at `reply.service.ts:197` and the target built from it. `ChannelAccount` has no `phoneNumberId`, so the read moves one level down — and anything that is not WhatsApp is refused rather than sent through a WhatsApp call:

```ts
        account: {
          select: {
            channel: true,
            whatsapp: {
              select: { phoneNumberId: true, graphVersion: true, accessTokenCipher: true },
            },
          },
        },
```

```ts
    const { account } = conversation;
    const credentials = account.channel === "WHATSAPP" ? account.whatsapp : null;

    if (!credentials?.accessTokenCipher) {
      await this.skip(run.id, "no-channel");
      return;
    }

    const target: SendTarget = {
      workspaceId: conversation.workspaceId,
      conversationId: conversation.id,
      waId: conversation.contact.waId,
      account: {
        phoneNumberId: credentials.phoneNumberId,
        graphVersion: credentials.graphVersion,
        accessTokenCipher: credentials.accessTokenCipher,
      },
    };
```

`SendTarget` is still WhatsApp-shaped here on purpose: Task 8 widens `AccountCredentials` and rewrites this block once, rather than twice. Until then the branch above is unreachable — no code writes an `INSTAGRAM` conversation before Task 9.

- [ ] **Step 4: Write the migration SQL**

Create `Backend/prisma/migrations/0033_instagram_channel/migration.sql`. The order is the safety argument: create, copy with the same ids, then repoint.

```sql
-- One identity row per channel account, so Conversation, Agent and everything
-- downstream keep a single foreign key whichever channel answers.
--
-- The parents are created by copying `whatsapp_accounts` with the SAME uuid.
-- That is why no row in conversations, messages, contacts or agents is
-- rewritten: a UUID that does not change cannot break a foreign key.
--
-- Hand-written like every migration here: the SQL is the source of truth and
-- is applied with `prisma migrate deploy`, never `migrate dev` or `db push`.

CREATE TYPE "Channel" AS ENUM ('WHATSAPP', 'INSTAGRAM');
CREATE TYPE "InstagramStatus" AS ENUM ('CONNECTED', 'TOKEN_EXPIRED', 'PERMISSION_MISSING', 'DISCONNECTED');
CREATE TYPE "ChannelJobKind" AS ENUM ('COMMENT', 'MESSAGE', 'POSTBACK', 'TOKEN_REFRESH');
CREATE TYPE "ChannelJobStatus" AS ENUM ('PENDING', 'RUNNING', 'DONE', 'FAILED');
CREATE TYPE "InstagramEventStatus" AS ENUM ('RECEIVED', 'FORWARDED', 'IGNORED', 'FAILED');

CREATE TABLE "channel_accounts" (
    "id" UUID NOT NULL,
    "workspace_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "channel" "Channel" NOT NULL,
    "external_id" TEXT NOT NULL,
    "label" TEXT,
    "last_event_at" TIMESTAMP(3),
    "event_count" INTEGER NOT NULL DEFAULT 0,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "channel_accounts_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "channel_accounts_channel_external_id_key"
    ON "channel_accounts"("channel", "external_id");
CREATE INDEX "channel_accounts_workspace_id_channel_idx"
    ON "channel_accounts"("workspace_id", "channel");

ALTER TABLE "channel_accounts" ADD CONSTRAINT "channel_accounts_workspace_id_fkey"
    FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id")
    ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "instagram_accounts" (
    "id" UUID NOT NULL,
    "username" TEXT,
    "account_type" TEXT,
    "access_token_cipher" TEXT,
    "token_expires_at" TIMESTAMP(3),
    "webhook_subscribed_at" TIMESTAMP(3),
    "webhook_verified_at" TIMESTAMP(3),
    "status" "InstagramStatus" NOT NULL DEFAULT 'CONNECTED',
    "status_reason" TEXT,
    "graph_version" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "instagram_accounts_pkey" PRIMARY KEY ("id")
);

ALTER TABLE "instagram_accounts" ADD CONSTRAINT "instagram_accounts_id_fkey"
    FOREIGN KEY ("id") REFERENCES "channel_accounts"("id")
    ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "channel_jobs" (
    "id" UUID NOT NULL,
    "workspace_id" UUID NOT NULL,
    "channel_account_id" UUID NOT NULL,
    "kind" "ChannelJobKind" NOT NULL,
    "payload" JSONB NOT NULL,
    "dedupe_key" TEXT NOT NULL,
    "status" "ChannelJobStatus" NOT NULL DEFAULT 'PENDING',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "run_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "locked_at" TIMESTAMP(3),
    "last_error" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "channel_jobs_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "channel_jobs_dedupe_key_key" ON "channel_jobs"("dedupe_key");
CREATE INDEX "channel_jobs_status_run_at_idx" ON "channel_jobs"("status", "run_at");
CREATE INDEX "channel_jobs_workspace_id_created_at_idx" ON "channel_jobs"("workspace_id", "created_at");

ALTER TABLE "channel_jobs" ADD CONSTRAINT "channel_jobs_channel_account_id_fkey"
    FOREIGN KEY ("channel_account_id") REFERENCES "channel_accounts"("id")
    ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "instagram_events" (
    "id" UUID NOT NULL,
    "channel_account_id" UUID,
    "workspace_id" UUID,
    "field" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "status" "InstagramEventStatus" NOT NULL DEFAULT 'RECEIVED',
    "reason" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "instagram_events_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "instagram_events_workspace_id_created_at_idx"
    ON "instagram_events"("workspace_id", "created_at");
CREATE INDEX "instagram_events_status_created_at_idx"
    ON "instagram_events"("status", "created_at");

CREATE TABLE "webhook_handshakes" (
    "channel" "Channel" NOT NULL,
    "verified_at" TIMESTAMP(3),
    "last_attempt_at" TIMESTAMP(3),
    "last_attempt_hint" TEXT,
    "last_attempt_ok" BOOLEAN,
    "updated_at" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "webhook_handshakes_pkey" PRIMARY KEY ("channel")
);

-- One parent per existing number, with the SAME id. Nothing downstream moves.
INSERT INTO "channel_accounts" ("id", "workspace_id", "user_id", "channel",
                                "external_id", "label", "created_at", "updated_at")
SELECT "id", "workspace_id", "user_id", 'WHATSAPP'::"Channel", "phone_number_id",
       "label", "created_at", "updated_at"
FROM "whatsapp_accounts";

-- The child keeps its primary key and becomes the foreign key.
ALTER TABLE "whatsapp_accounts" ADD CONSTRAINT "whatsapp_accounts_id_fkey"
    FOREIGN KEY ("id") REFERENCES "channel_accounts"("id")
    ON DELETE CASCADE ON UPDATE CASCADE;

-- The two relations that used to name whatsapp_accounts directly.
ALTER TABLE "conversations" DROP CONSTRAINT "conversations_account_id_fkey";
ALTER TABLE "conversations" ADD CONSTRAINT "conversations_account_id_fkey"
    FOREIGN KEY ("account_id") REFERENCES "channel_accounts"("id")
    ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "agents" RENAME COLUMN "whatsapp_account_id" TO "channel_account_id";
ALTER TABLE "agents" DROP CONSTRAINT "agents_whatsapp_account_id_fkey";
ALTER TABLE "agents" ADD CONSTRAINT "agents_channel_account_id_fkey"
    FOREIGN KEY ("channel_account_id") REFERENCES "channel_accounts"("id")
    ON DELETE CASCADE ON UPDATE CASCADE;
-- Postgres does not rename an index with its column, so this one would diverge
-- from the Prisma model on the next `migrate diff`.
ALTER INDEX "agents_whatsapp_account_id_is_active_idx"
    RENAME TO "agents_channel_account_id_is_active_idx";

ALTER TABLE "contacts" ADD COLUMN "handle" TEXT;
```

- [ ] **Step 5: Verify the three constraint names against the live schema**

The migration aborts if a constraint is named differently. With read access to the database:

```sql
SELECT conrelid::regclass AS table, conname
FROM pg_constraint
WHERE conrelid IN ('conversations'::regclass, 'agents'::regclass)
  AND contype = 'f';
```

Expected: `conversations_account_id_fkey` and `agents_whatsapp_account_id_fkey`. If either differs, substitute the real name in the SQL before continuing — a hand-typed constraint name that does not exist fails the whole migration. If no database is reachable, leave the names as written and record the doubt in the task report; do not apply anything.

- [ ] **Step 6: Regenerate the client and prove the schema is valid**

```powershell
cd Backend; npx prisma validate; npx prisma generate; npm run typecheck
```

Expected: `The schema at prisma\schema.prisma is valid`, a client in `node_modules/.prisma/client`, and `tsc` exit 0. A `typecheck` failure naming `whatsappAccountId` means Step 3 missed a file.

- [ ] **Step 7: Run the full suite and the build**

```powershell
cd Backend; npm test; npx nest build
```

Expected: **683 tests pass** (the count before this work), `nest build` exit 0. This is the gate that proves the shared-uuid design did not change behaviour.

- [ ] **Step 8: Prove the SQL matches the model**

```powershell
cd Backend; npx prisma migrate diff --from-schema-datasource prisma/schema.prisma --to-schema-datamodel prisma/schema.prisma --script
```

Run it the other way round as the real check — datasource to datamodel — and diff the output against the hand-written file:

```powershell
cd Backend; npx prisma migrate diff --from-url $env:SUPABASE_POSTGRES_URL --to-schema-datamodel prisma/schema.prisma --script > .diff-check.sql; Get-Content .diff-check.sql
```

Expected: the DDL sections agree with Steps 4 — same tables, columns, types, indexes and foreign keys. The `INSERT … SELECT` is the one statement a diff cannot produce; that is why Step 9 exists. Delete `.diff-check.sql` afterwards.

- [ ] **Step 9: Write the post-apply verification query into the migration's notes**

Add this as the last comment block of `migration.sql`, so the owner runs it after `prisma migrate deploy`:

```sql
-- Verify after deploy:
--   SELECT (SELECT count(*) FROM whatsapp_accounts) AS children,
--          (SELECT count(*) FROM channel_accounts WHERE channel = 'WHATSAPP') AS parents;
--   -- children must equal parents
--   SELECT count(*) FROM conversations;  -- unchanged from before the deploy
```

**Checkpoint:** schema valid, client generated, `typecheck` clean, 683 tests pass, `nest build` clean, migration written and **not applied**. Report the constraint-name check result.

---

### Task 2: The shared vocabulary and the seven environment keys

**Files:**
- Create: `Backend/src/common/channels/connection.types.ts`
- Modify: `Backend/src/whatsapp/whatsapp.service.ts` (replace the two declarations with a re-export)
- Modify: `Backend/src/config/env.ts`
- Modify: `Backend/.env.example`
- Create: `Backend/src/config/env.test.ts`

**Interfaces:**
- Consumes: nothing.
- Produces: `ConnectionStage`, `ConnectionState` from `../common/channels/connection.types`; `Env` keys `INSTAGRAM_APP_ID`, `INSTAGRAM_APP_SECRET`, `INSTAGRAM_WEBHOOK_VERIFY_TOKEN`, `INSTAGRAM_OAUTH_REDIRECT_URL`, `INSTAGRAM_WEBHOOK_PUBLIC_URL`, `INSTAGRAM_GRAPH_BASE_URL`, `INSTAGRAM_TOKEN_REFRESH_DAYS`.

- [ ] **Step 1: Write the failing test for the environment keys**

Create `Backend/src/config/env.test.ts`:

```ts
import assert from "node:assert/strict";
import { test } from "node:test";

import { envSchema } from "./env";

const base = {
  SUPABASE_URL: "https://example.supabase.co",
  SUPABASE_POSTGRES_URL: "postgresql://user:pass@host:6543/postgres",
  WHATSAPP_ENCRYPTION_KEY: "x".repeat(40),
};

test("a deployment with no Instagram app still boots", () => {
  const parsed = envSchema.parse(base);

  assert.equal(parsed.INSTAGRAM_APP_ID, undefined);
  assert.equal(parsed.INSTAGRAM_GRAPH_BASE_URL, "https://graph.instagram.com");
  assert.equal(parsed.INSTAGRAM_TOKEN_REFRESH_DAYS, 7);
});

test("a blank Instagram app id is not a value", () => {
  const parsed = envSchema.parse({ ...base, INSTAGRAM_APP_ID: "" });

  assert.equal(parsed.INSTAGRAM_APP_ID, undefined);
});

test("an app id that is not numeric is rejected", () => {
  const parsed = envSchema.safeParse({ ...base, INSTAGRAM_APP_ID: "app-1" });

  assert.equal(parsed.success, false);
});
```

- [ ] **Step 2: Run it to see it fail**

```powershell
cd Backend; npm test
```

Expected: FAIL — `INSTAGRAM_GRAPH_BASE_URL` is undefined on the parsed object.

- [ ] **Step 3: Add the keys to `envSchema`**

Insert after the `WHATSAPP_STATUS_TTL_MS` entry, before `THROTTLE_TTL_MS`:

```ts
  /**
   * Instagram Login. Optional like the WhatsApp platform app, so a local API
   * still boots and the channel screen says which value is missing instead of
   * inventing one.
   */
  INSTAGRAM_APP_ID: z
    .string()
    .regex(/^\d+$/, "INSTAGRAM_APP_ID is a numeric app id")
    .optional()
    .or(z.literal("").transform(() => undefined)),
  INSTAGRAM_APP_SECRET: z
    .string()
    .min(10)
    .optional()
    .or(z.literal("").transform(() => undefined)),
  INSTAGRAM_WEBHOOK_VERIFY_TOKEN: z
    .string()
    .min(8)
    .optional()
    .or(z.literal("").transform(() => undefined)),
  /** Must match Meta's panel exactly, scheme and path included. */
  INSTAGRAM_OAUTH_REDIRECT_URL: z
    .string()
    .url()
    .optional()
    .or(z.literal("").transform(() => undefined)),
  INSTAGRAM_WEBHOOK_PUBLIC_URL: z
    .string()
    .url()
    .optional()
    .or(z.literal("").transform(() => undefined)),
  /** Test seam: point this at a local stub. */
  INSTAGRAM_GRAPH_BASE_URL: z
    .string()
    .url()
    .default("https://graph.instagram.com"),
  /** Refresh this many days before the 60-day token lapses. */
  INSTAGRAM_TOKEN_REFRESH_DAYS: z.coerce.number().int().min(1).max(30).default(7),
```

Add the same seven keys to `Backend/.env.example` with a one-line comment each, matching the file's existing style.

- [ ] **Step 4: Create the shared vocabulary file**

Create `Backend/src/common/channels/connection.types.ts`:

```ts
/**
 * The words every channel's connection screen speaks.
 *
 * They live here, not in `whatsapp.service.ts`, because the Instagram channel
 * is specified to mirror the WhatsApp one. Two declarations of four strings is
 * exactly how two screens drift apart until "live" means different things in
 * each.
 */

/** Where the connection stands. `details` means nothing is stored yet. */
export type ConnectionStage = "details" | "webhook" | "live" | "error";

/** The four signals the sidebar dot reads. `pending` is the amber one. */
export type ConnectionState = "none" | "pending" | "live" | "error";
```

- [ ] **Step 5: Replace the declarations in `whatsapp.service.ts` with a re-export**

Delete the two `export type` declarations (the comments move with them) and add, beside the other imports:

```ts
export type {
  ConnectionState,
  ConnectionStage,
} from "../common/channels/connection.types";
```

Nothing else in `whatsapp.service.ts` changes: every existing `import { ConnectionStage } from "./whatsapp.service"` keeps working, and `WebhookFacts` stays where it is because the two channels fill different fields.

- [ ] **Step 6: Run the tests and the typecheck**

```powershell
cd Backend; npm test; npm run typecheck
```

Expected: the three new env tests pass, **686 tests pass** in total, `tsc` exit 0.

**Checkpoint:** the shared vocabulary exists once; the API still boots without any Instagram variable.

---

### Task 3: OAuth state and the authorisation URL

**Files:**
- Create: `Backend/src/instagram/instagram.oauth.ts`
- Create: `Backend/src/instagram/instagram.oauth.test.ts`

**Interfaces:**
- Consumes: nothing (pure functions; the secret is a parameter so tests need no Nest container).
- Produces: `OAuthState`, `STATE_MAX_AGE_MS`, `signState(input, secret)`, `readState(raw, secret, now?)`, `authorizeUrl(input)`, `SCOPES`.

- [ ] **Step 1: Write the failing tests**

Create `Backend/src/instagram/instagram.oauth.test.ts`:

```ts
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  authorizeUrl,
  readState,
  signState,
  STATE_MAX_AGE_MS,
} from "./instagram.oauth";

const secret = "s".repeat(40);
const state = {
  workspaceId: "11111111-1111-1111-1111-111111111111",
  userId: "22222222-2222-2222-2222-222222222222",
  nonce: "n-1",
  ts: 1_700_000_000_000,
};

test("a signed state reads back exactly", () => {
  const raw = signState(state, secret);

  assert.deepEqual(readState(raw, secret, state.ts + 1_000), state);
});

test("a tampered payload is rejected", () => {
  const raw = signState(state, secret);
  const [payload, signature] = raw.split(".");
  const decoded = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  decoded.workspaceId = "33333333-3333-3333-3333-333333333333";
  const forged = `${Buffer.from(JSON.stringify(decoded)).toString("base64url")}.${signature}`;

  assert.equal(readState(forged, secret, state.ts), null);
});

test("a state older than ten minutes is rejected", () => {
  const raw = signState(state, secret);

  assert.equal(readState(raw, secret, state.ts + STATE_MAX_AGE_MS + 1), null);
});

test("another deployment's secret cannot read this state", () => {
  const raw = signState(state, secret);

  assert.equal(readState(raw, "o".repeat(40), state.ts), null);
});

test("garbage is not an error, it is a rejection", () => {
  assert.equal(readState("", secret, state.ts), null);
  assert.equal(readState("not-a-state", secret, state.ts), null);
  assert.equal(readState("a.b.c", secret, state.ts), null);
});

test("the authorisation URL carries every documented parameter", () => {
  const url = new URL(
    authorizeUrl({
      appId: "1234567890",
      redirectUri: "https://api.example.com/api/v1/instagram/callback",
      state: "signed",
    }),
  );

  assert.equal(url.origin + url.pathname, "https://www.instagram.com/oauth/authorize");
  assert.equal(url.searchParams.get("client_id"), "1234567890");
  assert.equal(url.searchParams.get("response_type"), "code");
  assert.equal(url.searchParams.get("state"), "signed");
  assert.equal(
    url.searchParams.get("redirect_uri"),
    "https://api.example.com/api/v1/instagram/callback",
  );
  assert.equal(
    url.searchParams.get("scope"),
    "instagram_business_basic,instagram_business_manage_messages,instagram_business_manage_comments,instagram_business_manage_insights",
  );
});
```

- [ ] **Step 2: Run it to see it fail**

```powershell
cd Backend; npm test
```

Expected: FAIL — `Cannot find module './instagram.oauth'`.

- [ ] **Step 3: Write the implementation**

Create `Backend/src/instagram/instagram.oauth.ts`:

```ts
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

/**
 * The authorisation the callback carries.
 *
 * A browser lands on `/v1/instagram/callback` with no bearer token and no
 * session cookie — Meta owns that redirect — so the state is not a CSRF token
 * appended to a session, it *is* the session. Ten minutes is enough for a
 * consent screen and short enough that an abandoned tab is the only cost.
 */
export interface OAuthState {
  workspaceId: string;
  userId: string;
  nonce: string;
  ts: number;
}

export const STATE_MAX_AGE_MS = 10 * 60 * 1000;

export const SCOPES = [
  "instagram_business_basic",
  "instagram_business_manage_messages",
  "instagram_business_manage_comments",
  "instagram_business_manage_insights",
].join(",");

/**
 * A signing key derived from the encryption secret under its own label.
 *
 * Reusing `WHATSAPP_ENCRYPTION_KEY` raw for a second purpose is how one leak
 * becomes two: an HMAC oracle and a GCM key must not be the same bytes. The
 * label makes the domains distinguishable while keeping one secret to rotate.
 */
function stateKey(secret: string): Buffer {
  return createHash("sha256")
    .update(`${secret}\u0000instagram-oauth-state`)
    .digest();
}

export function signState(input: OAuthState, secret: string): string {
  const payload = Buffer.from(JSON.stringify(input)).toString("base64url");
  const signature = createHmac("sha256", stateKey(secret))
    .update(payload)
    .digest("base64url");

  return `${payload}.${signature}`;
}

/** The state, or null. Never throws: a caller decides what a rejection looks like. */
export function readState(
  raw: string,
  secret: string,
  now: number = Date.now(),
): OAuthState | null {
  const [payload, signature] = raw.split(".");

  if (!payload || !signature) return null;

  const expected = createHmac("sha256", stateKey(secret))
    .update(payload)
    .digest("base64url");

  const given = Buffer.from(signature);
  const want = Buffer.from(expected);

  if (given.length !== want.length || !timingSafeEqual(given, want)) {
    return null;
  }

  let parsed: unknown;

  try {
    parsed = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  } catch {
    return null;
  }

  if (!isState(parsed)) return null;
  if (now - parsed.ts > STATE_MAX_AGE_MS) return null;

  return parsed;
}

function isState(value: unknown): value is OAuthState {
  if (typeof value !== "object" || value === null) return false;

  const row = value as Record<string, unknown>;

  return (
    typeof row.workspaceId === "string" &&
    typeof row.userId === "string" &&
    typeof row.nonce === "string" &&
    typeof row.ts === "number"
  );
}

export function newNonce(): string {
  return randomBytes(12).toString("base64url");
}

export function authorizeUrl(input: {
  appId: string;
  redirectUri: string;
  state: string;
}): string {
  const url = new URL("https://www.instagram.com/oauth/authorize");

  url.searchParams.set("client_id", input.appId);
  url.searchParams.set("redirect_uri", input.redirectUri);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("scope", SCOPES);
  url.searchParams.set("state", input.state);

  return url.toString();
}
```

- [ ] **Step 4: Run the tests**

```powershell
cd Backend; npm test
```

Expected: the six new tests pass, **692 tests pass** in total.

**Checkpoint:** a signed state round-trips, four rejection paths return `null`, and the URL matches Meta's documented parameters exactly.

---

### Task 4: The Instagram Graph client

**Files:**
- Create: `Backend/src/instagram/instagram.graph.ts`
- Create: `Backend/src/instagram/instagram.graph.test.ts`

**Interfaces:**
- Consumes: `MetaErrorBody`, `MetaShapeError`, `MetaTransportError` from `../whatsapp/meta-graph`; `INSTAGRAM_GRAPH_BASE_URL`, `INSTAGRAM_APP_ID`, `INSTAGRAM_APP_SECRET` from `ConfigService`.
- Produces: `InstagramGraphError` with `kind: "window" | "token" | "rate" | "permission" | "other"`; `classifyInstagramError(body)`; class `InstagramGraph` with `exchangeCode`, `exchangeLongLived`, `refresh`, `me`, `subscribe`, `unsubscribe`, `sendText`, `sendPrivateReply`.

- [ ] **Step 1: Write the failing tests**

Create `Backend/src/instagram/instagram.graph.test.ts`:

```ts
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";

import type { ConfigService } from "@nestjs/config";

import {
  classifyInstagramError,
  InstagramGraph,
  InstagramGraphError,
} from "./instagram.graph";

const realFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = realFetch;
});

const values: Record<string, string> = {
  INSTAGRAM_GRAPH_BASE_URL: "https://graph.test",
  INSTAGRAM_APP_ID: "1234567890",
  INSTAGRAM_APP_SECRET: "secret-value",
};

function graph() {
  const config = {
    get: (key: string) => values[key],
  } as unknown as ConfigService;

  return new InstagramGraph(config);
}

function stub(status: number, body: unknown) {
  const calls: { url: string; init: RequestInit }[] = [];

  globalThis.fetch = (async (url: string | URL, init: RequestInit) => {
    calls.push({ url: String(url), init });
    return new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;

  return calls;
}

test("the window case arrives as code 10 with subcode 2534022", () => {
  assert.equal(
    classifyInstagramError({ message: "x", code: 10, error_subcode: 2534022 }),
    "window",
  );
});

test("code 10 with the window sentence and no subcode is still a window", () => {
  assert.equal(
    classifyInstagramError({
      message: "This message is sent outside of allowed window",
      code: 10,
    }),
    "window",
  );
});

test("the other three codes classify, and anything else is other", () => {
  assert.equal(classifyInstagramError({ message: "x", code: 190 }), "token");
  assert.equal(classifyInstagramError({ message: "x", code: 368 }), "rate");
  assert.equal(classifyInstagramError({ message: "x", code: 4 }), "rate");
  assert.equal(classifyInstagramError({ message: "x", code: 100 }), "permission");
  assert.equal(classifyInstagramError({ message: "x", code: 200 }), "permission");
  assert.equal(classifyInstagramError({ message: "x", code: 1 }), "other");
});

test("a failed send throws with Meta's whole body kept", async () => {
  stub(400, {
    error: { message: "no window", code: 10, error_subcode: 2534022, fbtrace_id: "t-1" },
  });

  await assert.rejects(
    graph().sendText("ig-1", "tok", "igsid-1", "hello"),
    (error: unknown) => {
      assert.ok(error instanceof InstagramGraphError);
      assert.equal(error.kind, "window");
      assert.equal(error.body?.fbtrace_id, "t-1");
      return true;
    },
  );
});

test("a DM is one POST to /{ig-id}/messages with the documented body", async () => {
  const calls = stub(200, { message_id: "mid-1" });

  const result = await graph().sendText("17841400000000000", "tok-1", "igsid-9", "hi");

  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://graph.test/v23.0/17841400000000000/messages");
  assert.equal(calls[0].init.method, "POST");
  assert.equal(
    (calls[0].init.headers as Record<string, string>).authorization,
    "Bearer tok-1",
  );
  assert.deepEqual(JSON.parse(String(calls[0].init.body)), {
    recipient: { id: "igsid-9" },
    message: { text: "hi" },
  });
  assert.deepEqual(result, { mid: "mid-1" });
});

test("a private reply addresses the comment, not the person", async () => {
  const calls = stub(200, { message_id: "mid-2" });

  await graph().sendPrivateReply("ig-1", "tok-1", "comment-7", "here you go");

  assert.deepEqual(JSON.parse(String(calls[0].init.body)), {
    recipient: { comment_id: "comment-7" },
    message: { text: "here you go" },
  });
});

test("the subscription names both fields Meta must deliver", async () => {
  const calls = stub(200, { success: true });

  await graph().subscribe("ig-1", "tok-1");

  assert.equal(calls[0].url, "https://graph.test/v23.0/ig-1/subscribed_apps?subscribed_fields=messages%2Ccomments");
  assert.equal(calls[0].init.method, "POST");
});

test("the code exchange is form-encoded against api.instagram.com", async () => {
  const calls = stub(200, { access_token: "short", user_id: "42" });

  const result = await graph().exchangeCode({
    code: "the-code",
    redirectUri: "https://api.example.com/api/v1/instagram/callback",
  });

  assert.equal(calls[0].url, "https://api.instagram.com/oauth/access_token");
  assert.equal(
    (calls[0].init.headers as Record<string, string>)["content-type"],
    "application/x-www-form-urlencoded",
  );
  assert.equal(
    String(calls[0].init.body),
    "client_id=1234567890&client_secret=secret-value&grant_type=authorization_code&redirect_uri=https%3A%2F%2Fapi.example.com%2Fapi%2Fv1%2Finstagram%2Fcallback&code=the-code",
  );
  assert.deepEqual(result, { accessToken: "short", userId: "42" });
});
```

- [ ] **Step 2: Run it to see it fail**

```powershell
cd Backend; npm test
```

Expected: FAIL — `Cannot find module './instagram.graph'`.

- [ ] **Step 3: Write the client**

Create `Backend/src/instagram/instagram.graph.ts`. The wire format lives here and nowhere else; the error body is preserved whole, because a client that rebuilt errors as `{ message }` once made a `131047` classifier unreachable dead code.

```ts
import { Injectable, Logger } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";

import {
  MetaShapeError,
  MetaTransportError,
  type MetaErrorBody,
} from "../whatsapp/meta-graph";

const TIMEOUT_MS = 15_000;

/**
 * Meta's refusals, reduced to the five things a caller does differently.
 *
 * The spec names four classes; one class with a discriminant is the same four
 * outcomes with one `catch` site. `window` must be tested before the generic
 * `10`, because Meta reports "outside of allowed window" as code 10.
 */
export type InstagramErrorKind =
  | "window"
  | "token"
  | "rate"
  | "permission"
  | "other";

export class InstagramGraphError extends Error {
  constructor(
    readonly kind: InstagramErrorKind,
    message: string,
    readonly status: number,
    readonly body: MetaErrorBody | null,
  ) {
    super(message);
    this.name = "InstagramGraphError";
  }
}

export function classifyInstagramError(body: {
  message?: string;
  code?: number;
  error_subcode?: number;
}): InstagramErrorKind {
  const code = body.code;
  const text = body.message ?? "";

  if (code === 10 && (body.error_subcode === 2534022 || /outside of allowed window/i.test(text))) {
    return "window";
  }

  if (code === 190) return "token";
  if (code === 368 || code === 4 || code === 17) return "rate";
  if (code === 10 || code === 100 || code === 200) return "permission";

  return "other";
}

@Injectable()
export class InstagramGraph {
  private readonly logger = new Logger(InstagramGraph.name);
  private readonly baseUrl: string;
  private readonly graphVersion: string;
  private readonly appId: string | undefined;
  private readonly appSecret: string | undefined;

  constructor(config: ConfigService) {
    this.baseUrl =
      config.get<string>("INSTAGRAM_GRAPH_BASE_URL") ?? "https://graph.instagram.com";
    this.graphVersion = config.get<string>("META_GRAPH_VERSION") ?? "v23.0";
    this.appId = config.get<string>("INSTAGRAM_APP_ID");
    this.appSecret = config.get<string>("INSTAGRAM_APP_SECRET");
  }

  /** `POST https://api.instagram.com/oauth/access_token`, form-encoded. */
  async exchangeCode(input: {
    code: string;
    redirectUri: string;
  }): Promise<{ accessToken: string; userId: string }> {
    const body = new URLSearchParams({
      client_id: this.appId ?? "",
      client_secret: this.appSecret ?? "",
      grant_type: "authorization_code",
      redirect_uri: input.redirectUri,
      code: input.code,
    });

    const payload = await this.send(
      "https://api.instagram.com/oauth/access_token",
      { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: body.toString() },
    );

    if (typeof payload.access_token !== "string" || typeof payload.user_id !== "string") {
      throw new MetaShapeError("The code exchange returned no access_token or user_id.");
    }

    return { accessToken: payload.access_token, userId: payload.user_id };
  }

  /** The 60-day token. `ig_exchange_token` is not a refresh. */
  async exchangeLongLived(token: string): Promise<{ accessToken: string; expiresIn: number }> {
    return this.tokenCall("ig_exchange_token", token);
  }

  async refresh(token: string): Promise<{ accessToken: string; expiresIn: number }> {
    return this.tokenCall("ig_refresh_token", token);
  }

  async me(token: string): Promise<{
    userId: string;
    username: string | null;
    accountType: string | null;
  }> {
    const payload = await this.send(
      `${this.base()}/me?fields=user_id,username,account_type`,
      { method: "GET", headers: { authorization: `Bearer ${token}` } },
    );

    return {
      userId: String(payload.user_id ?? ""),
      username: typeof payload.username === "string" ? payload.username : null,
      accountType: typeof payload.account_type === "string" ? payload.account_type : null,
    };
  }

  /** Without this call Meta delivers nothing, however right the URL is. */
  async subscribe(igId: string, token: string): Promise<void> {
    await this.send(
      `${this.base()}/${igId}/subscribed_apps?subscribed_fields=messages%2Ccomments`,
      { method: "POST", headers: { authorization: `Bearer ${token}` } },
    );
  }

  async unsubscribe(igId: string, token: string): Promise<void> {
    await this.send(`${this.base()}/${igId}/subscribed_apps`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${token}` },
    });
  }

  async sendText(
    igId: string,
    token: string,
    recipientId: string,
    text: string,
  ): Promise<{ mid: string | null }> {
    return this.sendMessage(igId, token, { id: recipientId }, text);
  }

  /** One per comment, within seven days. Meta enforces both. */
  async sendPrivateReply(
    igId: string,
    token: string,
    commentId: string,
    text: string,
  ): Promise<{ mid: string | null }> {
    return this.sendMessage(igId, token, { comment_id: commentId }, text);
  }

  private async sendMessage(
    igId: string,
    token: string,
    recipient: { id: string } | { comment_id: string },
    text: string,
  ): Promise<{ mid: string | null }> {
    const payload = await this.send(`${this.base()}/${igId}/messages`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ recipient, message: { text } }),
    });

    return { mid: typeof payload.message_id === "string" ? payload.message_id : null };
  }

  private async tokenCall(
    grant: string,
    token: string,
  ): Promise<{ accessToken: string; expiresIn: number }> {
    const query = new URLSearchParams({
      grant_type: grant,
      access_token: token,
    });

    if (grant === "ig_exchange_token") {
      query.set("client_secret", this.appSecret ?? "");
    }

    const payload = await this.send(`${this.base()}/access_token?${query.toString()}`, {
      method: "GET",
    });

    if (typeof payload.access_token !== "string") {
      throw new MetaShapeError("The token endpoint returned no access_token.");
    }

    return {
      accessToken: payload.access_token,
      expiresIn: Number(payload.expires_in ?? 0),
    };
  }

  private base(): string {
    return `${this.baseUrl}/${this.graphVersion}`;
  }

  /** One place that turns a response into either data or a classified error. */
  private async send(url: string, init: RequestInit): Promise<Record<string, unknown>> {
    let response: Response;

    try {
      response = await fetch(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) });
    } catch (error) {
      throw new MetaTransportError(error instanceof Error ? error.message : "unknown");
    }

    const text = await response.text();
    let body: Record<string, unknown> = {};

    try {
      body = text ? (JSON.parse(text) as Record<string, unknown>) : {};
    } catch {
      throw new MetaShapeError(`Instagram answered ${response.status} with a non-JSON body.`);
    }

    if (!response.ok) {
      const error = (body.error ?? {}) as MetaErrorBody;
      const kind = classifyInstagramError({
        message: error.message,
        code: error.code,
        error_subcode: error.error_subcode,
      });

      this.logger.warn(
        `Instagram answered ${response.status} code ${error.code ?? "?"} subcode ${error.error_subcode ?? "?"} (${kind}).`,
      );

      throw new InstagramGraphError(
        kind,
        error.message || `Instagram answered HTTP ${response.status}.`,
        response.status,
        error,
      );
    }

    return body;
  }
}
```

- [ ] **Step 4: Run the tests**

```powershell
cd Backend; npm test
```

Expected: the eight new tests pass, **700 tests pass** in total.

- [ ] **Step 5: Typecheck**

```powershell
cd Backend; npm run typecheck
```

Expected: exit 0.

**Checkpoint:** five error kinds, four send shapes, the subscribe path, and the code exchange are all pinned by tests. No real request leaves the machine.

---

### Task 5: The webhook — signature, parsers, controller

**Files:**
- Create: `Backend/src/instagram/instagram.signature.ts`
- Create: `Backend/src/instagram/instagram.signature.test.ts`
- Create: `Backend/src/instagram/instagram.webhook.ts`
- Create: `Backend/src/instagram/instagram.webhook.test.ts`
- Create: `Backend/src/instagram/instagram.webhook.controller.ts`
- Create: `Backend/src/instagram/instagram.events.ts`

**Interfaces:**
- Consumes: `ConfigService` keys `INSTAGRAM_APP_SECRET`, `FACEBOOK_APP_SECRET`, `INSTAGRAM_WEBHOOK_VERIFY_TOKEN`; `PrismaService`.
- Produces: `verifySignature(raw, header, secret)`, `parseCommentEvents`, `parseMessageEvents`, `parsePostbackEvents`, `parseInteractions`, `InstagramEvents.handshake()`, `.record()`, `.facts()`.

- [ ] **Step 1: Write the failing signature tests**

Create `Backend/src/instagram/instagram.signature.test.ts`:

```ts
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { test } from "node:test";

import { verifySignature } from "./instagram.signature";

const secret = "app-secret";

function sign(raw: string, key = secret): string {
  return `sha256=${createHmac("sha256", key).update(Buffer.from(raw, "utf8")).digest("hex")}`;
}

test("a signature from either app secret is accepted", () => {
  const raw = JSON.stringify({ object: "instagram" });

  assert.equal(verifySignature(raw, sign(raw), [secret, "facebook-secret"]), true);
  assert.equal(verifySignature(raw, sign(raw, "facebook-secret"), [secret, "facebook-secret"]), true);
});

test("a tampered body is rejected", () => {
  const raw = JSON.stringify({ object: "instagram" });
  const signed = sign(raw);

  assert.equal(verifySignature(`${raw} `, signed, [secret]), false);
});

test("a missing or malformed header is rejected, not thrown", () => {
  const raw = "{}";

  assert.equal(verifySignature(raw, undefined, [secret]), false);
  assert.equal(verifySignature(raw, "deadbeef", [secret]), false);
  assert.equal(verifySignature(raw, "sha1=abcd", [secret]), false);
});

test("a non-ASCII body is hashed as UTF-8 bytes", () => {
  const raw = JSON.stringify({ text: "café ☕" });

  assert.equal(verifySignature(raw, sign(raw), [secret]), true);
});
```

- [ ] **Step 2: Write the failing parser tests**

Create `Backend/src/instagram/instagram.webhook.test.ts`:

```ts
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  parseCommentEvents,
  parseInteractions,
  parseMessageEvents,
  parsePostbackEvents,
  objectIsInstagram,
} from "./instagram.webhook";

// The envelope Meta actually posts. A bare array is not a delivery, and a
// parser that accepted one would pass tests against a payload that never
// arrives (Ruling 11).
const entry = (changes: unknown[]) => ({ entry: [{ id: "ig-account", time: 1, changes }] });

test("a comment by the account itself is skipped", () => {
  const events = parseCommentEvents(
    entry([
      {
        field: "comments",
        value: {
          id: "comment-1",
          text: "price?",
          media: { id: "media-1" },
          from: { id: "ig-account", username: "us" },
        },
      },
    ]),
  );

  assert.deepEqual(events, []);
});

test("a real comment produces one event with the author and the post", () => {
  const events = parseCommentEvents(
    entry([
      {
        field: "comments",
        value: {
          id: "comment-2",
          text: "price?",
          media: { id: "media-1" },
          from: { id: "igsid-5", username: "ada" },
        },
      },
    ]),
  );

  assert.deepEqual(events, [
    {
      igId: "ig-account",
      commentId: "comment-2",
      text: "price?",
      authorId: "igsid-5",
      authorName: "ada",
      mediaId: "media-1",
    },
  ]);
});

test("echo, deleted and unsupported messages are all dropped", () => {
  const events = parseMessageEvents(
    entry([
      { field: "messages", value: { sender: { id: "ig-account" }, message: { mid: "m1", text: "ours" } } },
      { field: "messages", value: { sender: { id: "igsid-5" }, message: { mid: "m2", is_deleted: true } } },
      { field: "messages", value: { sender: { id: "igsid-5" }, message: { mid: "m3", is_unsupported: true } } },
      { field: "messages", value: { sender: { id: "igsid-5" }, message: { mid: "m4", text: "hi" } } },
    ]),
  );

  assert.deepEqual(events, [
    { igId: "ig-account", mid: "m4", text: "hi", senderId: "igsid-5" },
  ]);
});

test("an echo flag alone is enough to drop a message", () => {
  const events = parseMessageEvents(
    entry([
      {
        field: "messages",
        value: { sender: { id: "igsid-5" }, message: { mid: "m1", text: "echo", is_echo: true } },
      },
    ]),
  );

  assert.deepEqual(events, []);
});

test("a postback from the account itself is dropped", () => {
  const events = parsePostbackEvents(
    entry([
      { field: "messaging_postbacks", value: { sender: { id: "ig-account" }, postback: { mid: "p1", payload: "GO" } } },
      { field: "messaging_postbacks", value: { sender: { id: "igsid-5" }, postback: { mid: "p2", payload: "GO" } } },
    ]),
  );

  assert.deepEqual(events, [
    { igId: "ig-account", userId: "igsid-5", payload: "GO", mid: "p2" },
  ]);
});

test("only messages and postbacks open a window", () => {
  const interactions = parseInteractions(
    entry([
      { field: "messages", value: { sender: { id: "igsid-5" }, message: { mid: "m1", text: "hi" } } },
      { field: "comments", value: { id: "c1", text: "hi", media: { id: "p" }, from: { id: "igsid-6" } } },
      { field: "message_reactions", value: { sender: { id: "igsid-7" } } },
      { field: "messaging_postbacks", value: { sender: { id: "igsid-8" }, postback: { mid: "p1", payload: "GO" } } },
    ]),
  );

  assert.deepEqual(interactions, [
    { igId: "ig-account", userId: "igsid-5" },
    { igId: "ig-account", userId: "igsid-8" },
  ]);
});

test("a Page delivery is not Instagram", () => {
  assert.equal(objectIsInstagram({ object: "page" }), false);
  assert.equal(objectIsInstagram({ object: "instagram" }), true);
});
```

- [ ] **Step 3: Run them to see them fail**

```powershell
cd Backend; npm test
```

Expected: FAIL — the two modules do not exist.

- [ ] **Step 4: Write the signature check**

Create `Backend/src/instagram/instagram.signature.ts`:

```ts
import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * `X-Hub-Signature-256` over the raw body.
 *
 * Two secrets are accepted because which one Meta signs with depends on the
 * app type — an Instagram app and a Facebook app both deliver `object:
 * "instagram"` events — and guessing wrong produces a silent 401 that looks
 * like an unimplemented webhook.
 */
export function verifySignature(
  raw: string,
  header: string | undefined,
  secrets: readonly (string | undefined)[],
): boolean {
  if (!header?.startsWith("sha256=")) return false;

  const given = Buffer.from(header.slice("sha256=".length), "hex");

  if (given.length !== 32) return false;

  const body = Buffer.from(raw, "utf8");

  return secrets.some((secret) => {
    if (!secret) return false;

    const expected = createHmac("sha256", secret).update(body).digest();

    return expected.length === given.length && timingSafeEqual(expected, given);
  });
}
```

- [ ] **Step 5: Write the parsers**

Create `Backend/src/instagram/instagram.webhook.ts`. Every rule here exists because Meta enforces it later with a refusal that costs a retry:

```ts
import type { Prisma } from "@prisma/client";

export interface CommentEvent {
  igId: string;
  commentId: string;
  text: string;
  authorId: string;
  authorName: string | null;
  mediaId: string;
}

export interface MessageEvent {
  igId: string;
  mid: string;
  text: string;
  senderId: string;
}

export interface PostbackEvent {
  igId: string;
  userId: string;
  payload: string;
  mid: string | null;
}

export interface Interaction {
  igId: string;
  userId: string;
}

interface Entry {
  id: string;
  changes?: { field: string; value: Record<string, unknown> }[];
}

export function objectIsInstagram(body: { object?: unknown }): boolean {
  return body.object === "instagram";
}

function entriesOf(body: unknown): Entry[] {
  const list = (body as { entry?: unknown } | null)?.entry;

  return Array.isArray(list) ? (list as Entry[]) : [];
}

function nested(value: unknown, key: string): Record<string, unknown> | null {
  const row = (value as Record<string, unknown> | null)?.[key];

  return typeof row === "object" && row !== null ? (row as Record<string, unknown>) : null;
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

/**
 * A comment by the account itself is skipped: a private reply to your own
 * comment is rejected by Meta, so it can only produce a failed log and wasted
 * retries.
 */
export function parseCommentEvents(body: unknown): CommentEvent[] {
  const events: CommentEvent[] = [];

  for (const entry of entriesOf(body)) {
    for (const change of entry.changes ?? []) {
      if (change.field !== "comments") continue;

      const value = change.value ?? {};
      const from = nested(value, "from");
      const media = nested(value, "media");
      const authorId = text(from?.id);

      if (!authorId || authorId === entry.id) continue;

      const commentId = text(value.id);

      if (!commentId) continue;

      events.push({
        igId: entry.id,
        commentId,
        text: text(value.text),
        authorId,
        authorName: from?.username ? text(from.username) : null,
        mediaId: text(media?.id),
      });
    }
  }

  return events;
}

/**
 * Inbound DMs. `is_echo` protects the loop that matters most: an autoreply
 * containing its own keyword would otherwise answer itself, forever.
 */
export function parseMessageEvents(body: unknown): MessageEvent[] {
  const events: MessageEvent[] = [];

  for (const entry of entriesOf(body)) {
    for (const change of entry.changes ?? []) {
      if (change.field !== "messages") continue;

      const value = change.value ?? {};
      const sender = nested(value, "sender");
      const message = nested(value, "message");

      if (!message) continue;
      if (message.is_echo || message.is_deleted || message.is_unsupported) continue;

      const senderId = text(sender?.id);
      const mid = text(message.mid);

      if (!senderId || !mid || senderId === entry.id) continue;

      events.push({
        igId: entry.id,
        mid,
        text: text(message.text),
        senderId,
      });
    }
  }

  return events;
}

export function parsePostbackEvents(body: unknown): PostbackEvent[] {
  const events: PostbackEvent[] = [];

  for (const entry of entriesOf(body)) {
    for (const change of entry.changes ?? []) {
      if (change.field !== "messaging_postbacks") continue;

      const value = change.value ?? {};
      const sender = nested(value, "sender");
      const postback = nested(value, "postback");
      const userId = text(sender?.id);

      if (!userId || userId === entry.id || !postback) continue;

      events.push({
        igId: entry.id,
        userId,
        payload: text(postback.payload),
        mid: postback.mid ? text(postback.mid) : null,
      });
    }
  }

  return events;
}

/**
 * Who opened a message window. Comments and read receipts are not a user
 * response, so they never extend the 24 hours.
 */
export function parseInteractions(body: unknown): Interaction[] {
  const users = new Map<string, Interaction>();

  for (const event of parseMessageEvents(body)) {
    users.set(`${event.igId}:${event.senderId}`, {
      igId: event.igId,
      userId: event.senderId,
    });
  }

  for (const event of parsePostbackEvents(body)) {
    users.set(`${event.igId}:${event.userId}`, {
      igId: event.igId,
      userId: event.userId,
    });
  }

  return [...users.values()];
}

/** The column value a raw body is stored as. */
export type EventPayload = Prisma.InputJsonValue;
```

- [ ] **Step 6: Write the event recorder**

Create `Backend/src/instagram/instagram.events.ts`:

```ts
import { Injectable, Logger } from "@nestjs/common";

import { PrismaService } from "../prisma/prisma.service";
import type { EventPayload } from "./instagram.webhook";

/**
 * The debugging surface for deliveries, and the handshake facts.
 *
 * A delivery that resolved to no account is recorded rather than discarded:
 * the WhatsApp webhook learned this the hard way, when an event naming only the
 * WABA was dropped in silence and the feature looked unimplemented.
 */
@Injectable()
export class InstagramEvents {
  private readonly logger = new Logger(InstagramEvents.name);

  constructor(private readonly prisma: PrismaService) {}

  async record(input: {
    field: string;
    payload: EventPayload;
    channelAccountId?: string | null;
    workspaceId?: string | null;
  }): Promise<void> {
    try {
      await this.prisma.instagramEvent.create({
        data: {
          field: input.field,
          payload: input.payload,
          channelAccountId: input.channelAccountId ?? null,
          workspaceId: input.workspaceId ?? null,
        },
      });
    } catch (error) {
      // A diagnostic row must never turn a 200 into a 500: Meta would retry a
      // delivery that already succeeded for every other purpose.
      this.logger.error(
        `Could not record an Instagram event: ${
          error instanceof Error ? error.message : "unknown failure"
        }`,
      );
    }
  }

  async mark(input: {
    id: string;
    status: "FORWARDED" | "IGNORED" | "FAILED";
    reason?: string | null;
  }): Promise<void> {
    await this.prisma.instagramEvent.update({
      where: { id: input.id },
      data: { status: input.status, reason: input.reason ?? null },
    });
  }

  /**
   * Meta's GET handshake. The presented token is compared with the configured
   * one; either way the attempt is stamped, because "Meta never called" and
   * "Meta called with an older token" look identical if all we store is a
   * success timestamp.
   */
  async handshake(input: {
    mode: string | undefined;
    token: string | undefined;
    challenge: string | undefined;
    expected: string | undefined;
  }): Promise<{ ok: boolean; challenge: string }> {
    const ok =
      input.mode === "subscribe" &&
      Boolean(input.challenge) &&
      Boolean(input.expected) &&
      input.token === input.expected;

    await this.prisma.webhookHandshake.upsert({
      where: { channel: "INSTAGRAM" },
      create: {
        channel: "INSTAGRAM",
        verifiedAt: ok ? new Date() : null,
        lastAttemptAt: new Date(),
        lastAttemptHint: input.token ? `••••${input.token.slice(-4)}` : null,
        lastAttemptOk: ok,
      },
      update: {
        ...(ok ? { verifiedAt: new Date() } : {}),
        lastAttemptAt: new Date(),
        lastAttemptHint: input.token ? `••••${input.token.slice(-4)}` : null,
        lastAttemptOk: ok,
      },
    });

    return { ok, challenge: input.challenge ?? "" };
  }

  async facts(): Promise<{
    verifiedAt: string | null;
    lastAttemptAt: string | null;
    lastAttemptHint: string | null;
    lastAttemptOk: boolean | null;
  }> {
    const row = await this.prisma.webhookHandshake.findUnique({
      where: { channel: "INSTAGRAM" },
    });

    return {
      verifiedAt: row?.verifiedAt?.toISOString() ?? null,
      lastAttemptAt: row?.lastAttemptAt?.toISOString() ?? null,
      lastAttemptHint: row?.lastAttemptHint ?? null,
      lastAttemptOk: row?.lastAttemptOk ?? null,
    };
  }
}
```

- [ ] **Step 7: Write the controller**

Create `Backend/src/instagram/instagram.webhook.controller.ts`. It is unguarded and skips throttling for the same reasons as the WhatsApp one:

```ts
import {
  Controller,
  Get,
  Headers,
  HttpCode,
  Post,
  Query,
  Req,
  Res,
  type RawBodyRequest,
} from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { SkipThrottle } from "@nestjs/throttler";
import type { Request, Response } from "express";

import { InstagramEvents } from "./instagram.events";
import { verifySignature } from "./instagram.signature";

function first(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (Array.isArray(value) && typeof value[0] === "string") return value[0];
  return undefined;
}

/**
 * Meta's side of the connection: no bearer token, no session, no CSRF.
 *
 * Throttling is skipped because the bucket is per-IP and Meta's egress is a
 * handful of addresses serving every customer.
 */
@Controller("v1/instagram/webhook")
@SkipThrottle()
export class InstagramWebhookController {
  constructor(
    private readonly events: InstagramEvents,
    private readonly config: ConfigService,
  ) {}

  @Get()
  async verify(
    @Query() query: Record<string, unknown>,
    @Res() res: Response,
  ): Promise<void> {
    const outcome = await this.events.handshake({
      mode: first(query["hub.mode"]),
      token: first(query["hub.verify_token"]),
      challenge: first(query["hub.challenge"]),
      expected: this.config.get<string>("INSTAGRAM_WEBHOOK_VERIFY_TOKEN"),
    });

    if (!outcome.ok) {
      res.status(403).type("text/plain").send("Verification failed.");
      return;
    }

    res.setHeader("Cache-Control", "no-store");
    res.status(200).type("text/plain").send(outcome.challenge);
  }

  @Post()
  @HttpCode(200)
  async receive(
    @Req() req: RawBodyRequest<Request>,
    @Headers("x-hub-signature-256") signature: string | undefined,
    @Res() res: Response,
  ): Promise<void> {
    const raw = req.rawBody?.toString("utf8") ?? "";
    const secrets = [
      this.config.get<string>("INSTAGRAM_APP_SECRET"),
      this.config.get<string>("FACEBOOK_APP_SECRET"),
    ];

    if (!verifySignature(raw, signature, secrets)) {
      await this.events.record({
        field: "unverified",
        payload: { reason: "signature" },
      });
      res.status(401).type("text/plain").send("Invalid signature.");
      return;
    }

    res.status(200).type("text/plain").send("EVENT_RECEIVED");
  }
}
```

The `receive` body is completed in Task 6, which is where the resolution, the dedupe and the enqueue live. Leave it answering 200 after the signature check so the controller compiles and the handshake is testable on its own.

- [ ] **Step 8: Run the tests and the typecheck**

```powershell
cd Backend; npm test; npm run typecheck
```

Expected: the eleven new tests pass, **711 tests pass** in total, `tsc` exit 0 — including `FACEBOOK_APP_SECRET`, which already exists in `envSchema`; if it does not, add it as an optional string beside `INSTAGRAM_APP_SECRET`.

**Checkpoint:** a Page delivery, a self-comment, an echo, a deleted message, an unsupported message, a self-postback and a comments-only interaction are all provably ignored; the handshake records both outcomes.

---

### Task 6: The store — Instagram traffic as ordinary inbox rows

**Files:**
- Create: `Backend/src/instagram/instagram.store.ts`
- Create: `Backend/src/instagram/instagram.store.test.ts`

**Interfaces:**
- Consumes: `PrismaService`; `StoredInbound` from `../inbox/inbox.store`; `MessageEvent`, `PostbackEvent` from `./instagram.webhook`.
- Produces: `InstagramStore.recordMessage(account, event, username, at)` and `.recordPostback(...)`, both returning `StoredInbound[]`.

- [ ] **Step 1: Write the failing tests**

Create `Backend/src/instagram/instagram.store.test.ts`. The Prisma stub follows `Backend/src/inbox/inbox.queue.test.ts`: one object per delegate, recording every call.

```ts
import assert from "node:assert/strict";
import { test } from "node:test";

import type { PrismaService } from "../prisma/prisma.service";
import { InstagramStore } from "./instagram.store";

const account = { id: "acct-1", workspaceId: "ws-1", externalId: "ig-1" };
const at = new Date("2026-11-29T10:00:00.000Z");

function store(options: { messageExists?: boolean } = {}) {
  const calls = {
    contactUpsert: [] as unknown[],
    conversationUpsert: [] as unknown[],
    messageCreate: [] as unknown[],
    conversationUpdate: [] as unknown[],
  };

  const prisma = {
    contact: {
      upsert: async (args: unknown) => {
        calls.contactUpsert.push(args);
        return { id: "contact-1" };
      },
    },
    conversation: {
      upsert: async (args: unknown) => {
        calls.conversationUpsert.push(args);
        return { id: "conv-1" };
      },
      update: async (args: unknown) => {
        calls.conversationUpdate.push(args);
        return {};
      },
    },
    message: {
      findUnique: async () => (options.messageExists ? { id: "msg-existing" } : null),
      create: async (args: unknown) => {
        calls.messageCreate.push(args);
        return { id: "msg-1" };
      },
    },
  } as unknown as PrismaService;

  return { store: new InstagramStore(prisma), calls };
}

test("an inbound DM stores a Contact, a Conversation and one Message", async () => {
  const { store: subject, calls } = store();

  const stored = await subject.recordMessage(
    account,
    { igId: "ig-1", mid: "mid-1", text: "do you deliver?", senderId: "igsid-9" },
    "ada",
    at,
  );

  assert.equal(calls.contactUpsert.length, 1);
  assert.deepEqual(stored, [
    { conversationId: "conv-1", messageId: "msg-1", kind: "TEXT", body: "do you deliver?" },
  ]);

  const create = calls.messageCreate[0] as { data: Record<string, unknown> };
  assert.equal(create.data.wamid, "mid-1");
  assert.equal(create.data.direction, "INBOUND");
  assert.equal(create.data.kind, "TEXT");
  assert.equal(create.data.status, "DELIVERED");
});

test("the same mid stores nothing the second time", async () => {
  const { store: subject, calls } = store({ messageExists: true });

  const stored = await subject.recordMessage(
    account,
    { igId: "ig-1", mid: "mid-1", text: "again", senderId: "igsid-9" },
    null,
    at,
  );

  assert.deepEqual(stored, []);
  assert.equal(calls.messageCreate.length, 0);
  assert.equal(calls.conversationUpdate.length, 0);
});

test("only an inbound message advances lastInboundAt", async () => {
  const { store: subject, calls } = store();

  await subject.recordMessage(
    account,
    { igId: "ig-1", mid: "mid-2", text: "hi", senderId: "igsid-9" },
    null,
    at,
  );

  const update = calls.conversationUpdate[0] as { data: Record<string, unknown> };
  assert.deepEqual(update.data.lastInboundAt, at);
  assert.deepEqual(update.data.unreadCount, { increment: 1 });
});

test("a postback is a BUTTON row and still opens the window", async () => {
  const { store: subject, calls } = store();

  const stored = await subject.recordPostback(
    account,
    { igId: "ig-1", userId: "igsid-9", payload: "GET_LINK", mid: "pb-1" },
    null,
    at,
  );

  assert.deepEqual(stored, [
    { conversationId: "conv-1", messageId: "msg-1", kind: "BUTTON", body: "GET_LINK" },
  ]);

  const create = calls.messageCreate[0] as { data: Record<string, unknown> };
  assert.equal(create.data.kind, "BUTTON");
  assert.equal(create.data.wamid, "pb-1");
  assert.deepEqual(create.data.payload, { payload: "GET_LINK" });
});
```

- [ ] **Step 2: Run it to see it fail**

```powershell
cd Backend; npm test
```

Expected: FAIL — `Cannot find module './instagram.store'`.

- [ ] **Step 3: Write the store**

Create `Backend/src/instagram/instagram.store.ts`:

```ts
import { Injectable } from "@nestjs/common";

import type { StoredInbound } from "../inbox/inbox.store";
import { PrismaService } from "../prisma/prisma.service";
import type { MessageEvent, PostbackEvent } from "./instagram.webhook";

/** The two columns every write here needs, and nothing else. */
export interface StoreAccount {
  id: string;
  workspaceId: string;
  externalId: string;
}

/**
 * Instagram traffic written as ordinary inbox rows.
 *
 * Deliberately not a `$transaction`: the runtime URL goes through Supabase's
 * transaction pooler, where Prisma's interactive transactions are unreliable.
 * Every write is individually idempotent instead — `wamid` is unique, and the
 * two upserts key on natural identity — so a retried delivery converges.
 *
 * The contact's `waId` is the IGSID. It cannot collide with a phone number:
 * an IGSID is 16 to 17 digits and E.164 allows at most 15.
 */
@Injectable()
export class InstagramStore {
  constructor(private readonly prisma: PrismaService) {}

  async recordMessage(
    account: StoreAccount,
    event: MessageEvent,
    username: string | null,
    at: Date,
  ): Promise<StoredInbound[]> {
    return this.record(account, {
      waId: event.senderId,
      username,
      at,
      wamid: event.mid,
      body: event.text,
      kind: "TEXT",
      payload: null,
    });
  }

  async recordPostback(
    account: StoreAccount,
    event: PostbackEvent,
    username: string | null,
    at: Date,
  ): Promise<StoredInbound[]> {
    return this.record(account, {
      waId: event.userId,
      username,
      at,
      wamid: event.mid,
      body: event.payload,
      kind: "BUTTON",
      payload: { payload: event.payload },
    });
  }

  private async record(
    account: StoreAccount,
    input: {
      waId: string;
      username: string | null;
      at: Date;
      wamid: string | null;
      body: string;
      kind: "TEXT" | "BUTTON";
      payload: { payload: string } | null;
    },
  ): Promise<StoredInbound[]> {
    // Read before write: a redelivered mid must change nothing at all, not just
    // skip the insert. `wamid` is unique, so this is the same check the
    // database would make — but doing it first keeps the unread counter honest.
    if (input.wamid) {
      const seen = await this.prisma.message.findUnique({
        where: { wamid: input.wamid },
        select: { id: true },
      });

      if (seen) return [];
    }

    const contact = await this.prisma.contact.upsert({
      where: { workspaceId_waId: { workspaceId: account.workspaceId, waId: input.waId } },
      create: {
        workspaceId: account.workspaceId,
        waId: input.waId,
        handle: input.username,
        lastSeenAt: input.at,
      },
      update: {
        lastSeenAt: input.at,
        ...(input.username ? { handle: input.username } : {}),
      },
      select: { id: true },
    });

    const conversation = await this.prisma.conversation.upsert({
      where: { accountId_contactId: { accountId: account.id, contactId: contact.id } },
      create: { workspaceId: account.workspaceId, accountId: account.id, contactId: contact.id },
      update: {},
      select: { id: true },
    });

    const message = await this.prisma.message.create({
      data: {
        workspaceId: account.workspaceId,
        conversationId: conversation.id,
        direction: "INBOUND",
        kind: input.kind,
        status: "DELIVERED",
        wamid: input.wamid,
        body: input.body,
        ...(input.payload ? { payload: input.payload } : {}),
      },
      select: { id: true },
    });

    await this.prisma.conversation.update({
      where: { id: conversation.id },
      data: {
        lastInboundAt: input.at,
        lastMessageAt: input.at,
        lastMessagePreview: input.body.slice(0, 120),
        unreadCount: { increment: 1 },
      },
    });

    return [
      {
        conversationId: conversation.id,
        messageId: message.id,
        kind: input.kind,
        body: input.body,
      },
    ];
  }
}
```

- [ ] **Step 4: Run the tests**

```powershell
cd Backend; npm test; npm run typecheck
```

Expected: the four new tests pass, **715 tests pass** in total, `tsc` exit 0.

**Checkpoint:** a repeated `mid` writes nothing, a postback is a `BUTTON`, and `lastInboundAt` moves only on inbound.

---

### Task 7: The Postgres job queue

**Files:**
- Create: `Backend/src/instagram/channel-jobs.service.ts`
- Create: `Backend/src/instagram/channel-jobs.test.ts`

**Interfaces:**
- Consumes: `PrismaService`; `Prisma.sql` from `@prisma/client`.
- Produces: `ChannelJobKind` (Prisma enum), `ClaimedJob`, `nextDelayMs(attempts)`, `isRetryable(error)`, `ChannelJobsService.enqueue(input)`, `.claim()`, `.finish()`, `.fail()`, `.release()`, `.depth()`.

- [ ] **Step 1: Write the failing tests**

Create `Backend/src/instagram/channel-jobs.test.ts`:

```ts
import assert from "node:assert/strict";
import { test } from "node:test";

import { InstagramGraphError } from "./instagram.graph";
import {
  ChannelJobsService,
  depthOf,
  isRetryable,
  nextDelayMs,
} from "./channel-jobs.service";
import type { PrismaService } from "../prisma/prisma.service";

test("the backoff ladder is 5, 15 and 45 minutes, then the last rung", () => {
  assert.equal(nextDelayMs(0), 5 * 60_000);
  assert.equal(nextDelayMs(1), 15 * 60_000);
  assert.equal(nextDelayMs(2), 45 * 60_000);
  assert.equal(nextDelayMs(3), 45 * 60_000);
});

test("a rate limit and a transport failure are retryable; a dead token is not", () => {
  assert.equal(isRetryable(new InstagramGraphError("rate", "x", 429, null)), true);
  assert.equal(isRetryable(new Error("socket hang up")), false);
  assert.equal(isRetryable(new InstagramGraphError("token", "x", 400, null)), false);
  assert.equal(isRetryable(new InstagramGraphError("window", "x", 400, null)), false);
  assert.equal(isRetryable(new InstagramGraphError("permission", "x", 403, null)), false);
  assert.equal(isRetryable(new InstagramGraphError("other", "x", 500, null)), true);
});

test("depth is the pending count and the oldest waiting time", () => {
  assert.deepEqual(
    depthOf([{ count: 3, oldest: new Date("2026-11-29T09:00:00.000Z") }]),
    { pending: 3, oldestRunAt: "2026-11-29T09:00:00.000Z" },
  );
  assert.deepEqual(depthOf([]), { pending: 0, oldestRunAt: null });
});

test("a claim marks the row RUNNING and counts the attempt in one statement", async () => {
  const statements: unknown[] = [];

  const prisma = {
    $queryRaw: async (query: unknown) => {
      statements.push(query);
      return [{ id: "job-1", kind: "MESSAGE", payload: { mid: "m" }, channel_account_id: "a", attempts: 1 }];
    },
  } as unknown as PrismaService;

  const service = new ChannelJobsService(prisma);
  const claimed = await service.claim(10);

  assert.equal(statements.length, 1);
  assert.deepEqual(claimed, [
    { id: "job-1", kind: "MESSAGE", payload: { mid: "m" }, channelAccountId: "a", attempts: 1 },
  ]);
});

test("the claim statement locks the rows it reads", () => {
  const sql = ChannelJobsService.CLAIM_SQL;

  assert.match(sql, /FOR UPDATE SKIP LOCKED/);
  assert.match(sql, /status"? = 'RUNNING'/);
  assert.match(sql, /run_at"? <= now\(\)/);
});
```

- [ ] **Step 2: Run it to see it fail**

```powershell
cd Backend; npm test
```

Expected: FAIL — `Cannot find module './channel-jobs.service'`.

- [ ] **Step 3: Write the queue**

Create `Backend/src/instagram/channel-jobs.service.ts`:

```ts
import { Injectable, Logger } from "@nestjs/common";
import { Prisma, type ChannelJobKind } from "@prisma/client";

import { PrismaService } from "../prisma/prisma.service";
import { InstagramGraphError } from "./instagram.graph";

export interface ClaimedJob {
  id: string;
  kind: ChannelJobKind;
  payload: Record<string, unknown>;
  channelAccountId: string;
  attempts: number;
}

/**
 * One statement, so two API instances interleave instead of claiming the same
 * job. `SKIP LOCKED` is the whole reason this is safe without Redis.
 */
const CLAIM_SQL = `
UPDATE "channel_jobs"
SET "status" = 'RUNNING', "locked_at" = now(), "attempts" = "attempts" + 1, "updated_at" = now()
WHERE "id" IN (
  SELECT "id" FROM "channel_jobs"
  WHERE "status" = 'PENDING' AND "run_at" <= now()
  ORDER BY "run_at"
  LIMIT $1
  FOR UPDATE SKIP LOCKED
)
RETURNING "id", "kind", "payload", "channel_account_id", "attempts"
`;

/** A job stuck in RUNNING for longer than this was interrupted, not slow. */
const REAP_AFTER_MS = 5 * 60 * 1000;

const BACKOFF_MINUTES = [5, 15, 45];

export function nextDelayMs(attempts: number): number {
  const minutes = BACKOFF_MINUTES[Math.min(attempts, BACKOFF_MINUTES.length - 1)];

  return minutes * 60_000;
}

/**
 * A retry only helps when trying again could succeed. A dead token or a closed
 * window cannot, and retrying them delays the banner that tells the owner what
 * to do.
 */
export function isRetryable(error: unknown): boolean {
  if (error instanceof InstagramGraphError) {
    return error.kind === "rate" || (error.kind === "other" && error.status >= 500);
  }

  return false;
}

export function depthOf(rows: { count: bigint | number; oldest: Date | null }[]): {
  pending: number;
  oldestRunAt: string | null;
} {
  const row = rows[0];

  return {
    pending: row ? Number(row.count) : 0,
    oldestRunAt: row?.oldest?.toISOString() ?? null,
  };
}

@Injectable()
export class ChannelJobsService {
  static readonly CLAIM_SQL = CLAIM_SQL;

  private readonly logger = new Logger(ChannelJobsService.name);

  constructor(private readonly prisma: PrismaService) {}

  /**
   * `skipDuplicates` is what makes a redelivered webhook a no-op: the dedupe
   * key is derived from Meta's own ids, so the same comment cannot queue two
   * replies.
   */
  async enqueue(input: {
    workspaceId: string;
    channelAccountId: string;
    kind: ChannelJobKind;
    dedupeKey: string;
    payload: Prisma.InputJsonValue;
    runAt?: Date;
  }): Promise<void> {
    await this.prisma.channelJob.createMany({
      data: [
        {
          workspaceId: input.workspaceId,
          channelAccountId: input.channelAccountId,
          kind: input.kind,
          dedupeKey: input.dedupeKey,
          payload: input.payload,
          ...(input.runAt ? { runAt: input.runAt } : {}),
        },
      ],
      skipDuplicates: true,
    });
  }

  async claim(limit = 10): Promise<ClaimedJob[]> {
    const rows = await this.prisma.$queryRaw<
      {
        id: string;
        kind: ChannelJobKind;
        payload: Record<string, unknown>;
        channel_account_id: string;
        attempts: number;
      }[]
    >(Prisma.raw(`${CLAIM_SQL.replace("$1", String(limit))}`));

    return rows.map((row) => ({
      id: row.id,
      kind: row.kind,
      payload: row.payload,
      channelAccountId: row.channel_account_id,
      attempts: row.attempts,
    }));
  }

  async finish(id: string): Promise<void> {
    await this.prisma.channelJob.update({
      where: { id },
      data: { status: "DONE", lockedAt: null, lastError: null },
    });
  }

  async fail(id: string, message: string): Promise<void> {
    await this.prisma.channelJob.update({
      where: { id },
      data: { status: "FAILED", lockedAt: null, lastError: message.slice(0, 500) },
    });
  }

  /** Back to PENDING with the next rung's delay. */
  async retry(id: string, attempts: number, message: string): Promise<void> {
    await this.prisma.channelJob.update({
      where: { id },
      data: {
        status: "PENDING",
        lockedAt: null,
        lastError: message.slice(0, 500),
        runAt: new Date(Date.now() + nextDelayMs(attempts)),
      },
    });
  }

  /** Rows a crashed process left RUNNING go back to PENDING. */
  async release(): Promise<number> {
    const result = await this.prisma.channelJob.updateMany({
      where: { status: "RUNNING", lockedAt: { lt: new Date(Date.now() - REAP_AFTER_MS) } },
      data: { status: "PENDING", lockedAt: null },
    });

    if (result.count > 0) {
      this.logger.warn(`Released ${result.count} stuck Instagram job(s).`);
    }

    return result.count;
  }

  async depth(): Promise<{ pending: number; oldestRunAt: string | null }> {
    const rows = await this.prisma.$queryRaw<{ count: bigint; oldest: Date | null }[]>(
      Prisma.sql`SELECT count(*)::bigint AS "count", min("run_at") AS "oldest"
                 FROM "channel_jobs" WHERE "status" = 'PENDING' AND "run_at" <= now()`,
    );

    return depthOf(rows);
  }
}
```

- [ ] **Step 4: Run the tests**

```powershell
cd Backend; npm test; npm run typecheck
```

Expected: the five new tests pass, **720 tests pass** in total, `tsc` exit 0.

**Checkpoint:** the claim is one statement, the ladder is exact, and a dead token is never retried.

---

### Task 8: Channel-aware replies — the send path, the jobs handler, the webhook body

**Files:**
- Create: `Backend/src/instagram/instagram.graph.module.ts`
- Create: `Backend/src/instagram/instagram.delivery.ts`
- Create: `Backend/src/instagram/instagram.jobs.ts`
- Create: `Backend/src/instagram/instagram.delivery.test.ts`
- Modify: `Backend/src/inbox/inbox.sender.ts` (`AccountCredentials`, the `text` branch, a guard on the other sends)
- Modify: `Backend/src/inbox/inbox.module.ts` (import `InstagramGraphModule`)
- Modify: `Backend/src/inbox/inbox.service.ts` (`sendTarget` reads `ChannelAccount` — see Ruling 14)
- Modify: `Backend/src/campaigns/campaigns.delivery.ts` (builds the WhatsApp-shaped target — see Ruling 14)
- Modify: `Backend/src/agents/reply.service.ts` (select through the children, build the discriminated target, drop the temporary skip)
- Modify: `Backend/src/instagram/instagram.webhook.controller.ts` (resolve, dedupe, enqueue)

**Interfaces:**
- Consumes: `InstagramGraph`; `InstagramStore`; `ChannelJobsService`; `ReplyIntake`; `InstagramEvents`; `SecretBox`.
- Produces: `InstagramGraphModule`; `InstagramDelivery.deliver(job)`; `InstagramJobs.handle(job)`; `AccountCredentials.channel`, `.instagramId`.

- [ ] **Step 1: Break the module cycle first**

`InboxSender` needs `InstagramGraph`, and the Instagram module needs `AgentsModule` (which imports `InboxModule`). Importing `InstagramModule` from `InboxModule` would close the loop. A one-provider module has no dependencies, so the cycle never forms:

Create `Backend/src/instagram/instagram.graph.module.ts`:

```ts
import { Module } from "@nestjs/common";

import { InstagramGraph } from "./instagram.graph";

/**
 * The Graph client on its own, with no imports.
 *
 * InboxModule needs it to send an Instagram reply; InstagramModule needs
 * InboxModule's sender through AgentsModule. Splitting the client into a
 * leaf module is what lets both depend on it without a cycle.
 */
@Module({
  providers: [InstagramGraph],
  exports: [InstagramGraph],
})
export class InstagramGraphModule {}
```

- [ ] **Step 2: Make `AccountCredentials` channel-aware**

In `Backend/src/inbox/inbox.sender.ts`, replace the interface:

```ts
export interface AccountCredentials {
  /** Which channel this thread answers on. */
  channel: "WHATSAPP" | "INSTAGRAM";
  /** WhatsApp only; null on Instagram. */
  phoneNumberId: string | null;
  /** Instagram only; null on WhatsApp. The IGSID is the recipient. */
  instagramId: string | null;
  graphVersion: string;
  accessTokenCipher: string;
}
```

- [ ] **Step 3: Branch once in `text`, and refuse what Instagram does not have**

In `text`, replace the `this.graph.sendText({ … })` call with:

```ts
      const wamid =
        input.account.channel === "INSTAGRAM"
          ? (
              await this.instagram.sendText(
                input.account.instagramId ?? "",
                this.tokenOf(input.account),
                input.waId,
                input.body,
              )
            ).mid
          : await this.graph.sendText({
              version: input.account.graphVersion,
              token: this.tokenOf(input.account),
              phoneNumberId: input.account.phoneNumberId ?? "",
              to: input.waId,
              body: input.body,
              contextWamid: input.quote?.wamid ?? null,
            });
```

`wamid` becomes `string | null`; the `message.update` accepts it either way. Add `private readonly instagram: InstagramGraph` to the constructor and `InstagramGraphModule` to `InboxModule`'s imports.

At the top of every other public send method (`interactive`, `media`, `document`, `location`, `contacts`, `reaction`, `template` — whichever exist in the file), add:

```ts
    refuseOnInstagram(input.account);
```

and beside `tokenOf`:

```ts
/**
 * Instagram has no templates, cards, locations, contact cards or reactions.
 * Refusing is honest; silently downgrading to text would put something in the
 * log that never reached the customer.
 */
function refuseOnInstagram(account: AccountCredentials): void {
  if (account.channel !== "WHATSAPP") {
    throw new BadRequestException({
      message: "Instagram has no cards, files, templates or locations. Send text instead.",
      code: "INSTAGRAM_TEXT_ONLY",
    });
  }
}
```

- [ ] **Step 4: Read the target through the children in `reply.service.ts`**

Replace the `account` select and the target construction:

```ts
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
```

```ts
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
```

- [ ] **Step 5: Write the failing delivery test**

Create `Backend/src/instagram/instagram.delivery.test.ts`:

```ts
import assert from "node:assert/strict";
import { test } from "node:test";

import { InstagramDelivery } from "./instagram.delivery";

const job = {
  id: "job-1",
  kind: "MESSAGE" as const,
  attempts: 1,
  channelAccountId: "acct-1",
  payload: {
    event: { igId: "ig-1", mid: "mid-1", text: "price?", senderId: "igsid-9" },
    username: "ada",
  },
};

function build(overrides: { stored?: boolean } = {}) {
  const calls = { enqueued: 0, sent: 0 };

  const delivery = new InstagramDelivery(
    {
      recordMessage: async () => {
        if (overrides.stored === false) return [];
        return [{ conversationId: "conv-1", messageId: "msg-1", kind: "TEXT", body: "price?" }];
      },
      recordPostback: async () => [],
    } as never,
    {
      enqueue: async () => {
        calls.enqueued += 1;
        return 1;
      },
    } as never,
    {
      channelAccount: {
        findUnique: async () => ({ workspaceId: "ws-1", externalId: "ig-1" }),
      },
    } as never,
  );

  return { delivery, calls };
}

test("a stored DM hands the message to the existing agent intake", async () => {
  const { delivery, calls } = build();

  await delivery.deliver(job);

  assert.equal(calls.enqueued, 1);
});

test("a redelivered mid enqueues nothing", async () => {
  const { delivery, calls } = build({ stored: false });

  await delivery.deliver(job);

  assert.equal(calls.enqueued, 0);
});
```

- [ ] **Step 6: Write the delivery and the jobs handler**

Create `Backend/src/instagram/instagram.delivery.ts`:

```ts
import { Injectable, Logger } from "@nestjs/common";

import { ReplyIntake } from "../agents/reply.intake";
import { PrismaService } from "../prisma/prisma.service";
import type { ClaimedJob } from "./channel-jobs.service";
import { InstagramStore } from "./instagram.store";
import type { MessageEvent, PostbackEvent } from "./instagram.webhook";

/**
 * A stored inbound message, handed to the code that already answers WhatsApp.
 *
 * The one-line claim in the design holds because `ReplyIntake` resolves agents
 * by account id and `Agent.channelAccountId` now names a `ChannelAccount`:
 * nothing in the reply engine knows which channel it is answering on.
 */
@Injectable()
export class InstagramDelivery {
  private readonly logger = new Logger(InstagramDelivery.name);

  constructor(
    private readonly store: InstagramStore,
    private readonly intake: ReplyIntake,
    private readonly prisma: PrismaService,
  ) {}

  async deliver(job: ClaimedJob): Promise<void> {
    const account = await this.prisma.channelAccount.findUnique({
      where: { id: job.channelAccountId },
      select: { id: true, workspaceId: true, externalId: true },
    });

    if (!account) {
      this.logger.warn(`Job ${job.id} names an account that no longer exists.`);
      return;
    }

    const username = typeof job.payload.username === "string" ? job.payload.username : null;
    const at = new Date();
    const event = job.payload.event as MessageEvent | PostbackEvent;

    const stored =
      job.kind === "POSTBACK"
        ? await this.store.recordPostback(account, event as PostbackEvent, username, at)
        : await this.store.recordMessage(account, event as MessageEvent, username, at);

    if (stored.length === 0) return;

    // A failure here must not fail the job: the message is already visible in
    // the Inbox, and a retry cannot fix a failed enqueue.
    try {
      await this.intake.enqueue(
        { id: account.id, workspaceId: account.workspaceId },
        stored,
      );
    } catch (error) {
      this.logger.error(
        `Could not queue an AI reply for ${account.externalId}: ${
          error instanceof Error ? error.message : "unknown failure"
        }`,
      );
    }
  }
}
```

Create `Backend/src/instagram/instagram.jobs.ts`:

```ts
import { Injectable, Logger } from "@nestjs/common";

import { SecretBox } from "../common/crypto/secret-box";
import { PrismaService } from "../prisma/prisma.service";
import type { ClaimedJob } from "./channel-jobs.service";
import { InstagramGraph } from "./instagram.graph";
import { InstagramDelivery } from "./instagram.delivery";

/**
 * What each job kind does. The queue knows how to claim and retry; it does not
 * know what a comment is.
 */
@Injectable()
export class InstagramJobs {
  private readonly logger = new Logger(InstagramJobs.name);

  constructor(
    private readonly delivery: InstagramDelivery,
    private readonly graph: InstagramGraph,
    private readonly prisma: PrismaService,
    private readonly box: SecretBox,
  ) {}

  async handle(job: ClaimedJob): Promise<void> {
    if (job.kind === "MESSAGE" || job.kind === "POSTBACK") {
      await this.delivery.deliver(job);
      return;
    }

    if (job.kind === "TOKEN_REFRESH") {
      await this.refreshToken(job);
      return;
    }

    // COMMENT is phase 3. It is queued from phase 1 so the automation list has
    // history to show on the day it ships, and recorded as untouched here.
    this.logger.log(`Comment job ${job.id} left for phase 3.`);
  }

  /**
   * Meta's long-lived token lasts 60 days and nothing renews it on its own, so
   * a lapsed token takes the channel offline with no code change. A rejected
   * refresh is `kind: "token"`, which the queue treats as permanent — retrying
   * a revoked grant only delays the owner seeing the error state.
   */
  private async refreshToken(job: ClaimedJob): Promise<void> {
    const account = await this.prisma.channelAccount.findUnique({
      where: { id: job.channelAccountId },
      select: {
        id: true,
        instagram: { select: { accessTokenCipher: true } },
      },
    });

    if (!account?.instagram?.accessTokenCipher) {
      // A disconnected account keeps its row so its threads stay readable, but
      // it has no credential left to exchange.
      this.logger.warn(`Job ${job.id} names an account with no token.`);
      return;
    }

    const refreshed = await this.graph.refresh(
      this.box.open(account.instagram.accessTokenCipher),
    );

    await this.prisma.instagramAccount.update({
      where: { id: account.id },
      data: {
        accessTokenCipher: this.box.seal(refreshed.accessToken),
        tokenExpiresAt: new Date(Date.now() + refreshed.expiresIn * 1000),
        status: "CONNECTED",
        statusReason: null,
      },
    });

    this.logger.log(`Refreshed the Instagram token for ${account.id}.`);
  }
}
```

- [ ] **Step 7: Complete the webhook's POST body**

In `instagram.webhook.controller.ts`, after the signature check, add resolution and enqueue. The controller gains `PrismaService`, `ChannelJobsService` and `InstagramEvents`; keep every Graph call out of this method, because a slow webhook is a webhook Meta retries.

```ts
    const body = JSON.parse(raw) as Record<string, unknown>;

    if (!objectIsInstagram(body)) {
      await this.events.record({ field: String(body.object ?? "unknown"), payload: { reason: "object" } });
      res.status(200).type("text/plain").send("EVENT_RECEIVED");
      return;
    }

    const comments = parseCommentEvents(body);
    const messages = parseMessageEvents(body);
    const postbacks = parsePostbackEvents(body);

    for (const entryId of new Set([
      ...comments.map((event) => event.igId),
      ...messages.map((event) => event.igId),
      ...postbacks.map((event) => event.igId),
    ])) {
      const account = await this.prisma.channelAccount.findUnique({
        where: { channel_externalId: { channel: "INSTAGRAM", externalId: entryId } },
        select: { id: true, workspaceId: true, instagram: { select: { lastEventAt: true } } },
      });

      if (!account) {
        await this.events.record({
          field: "unknown-account",
          payload: { entryId },
        });
        continue;
      }

      await this.prisma.channelAccount.update({
        where: { id: account.id },
        data: { lastEventAt: new Date(), eventCount: { increment: 1 } },
      });
    }
```

Then enqueue each parsed event with its dedupe key, derived exactly as the spec states:

```ts
      for (const event of messages) {
        const account = await this.accountFor(event.igId);
        if (!account) continue;

        await this.jobs.enqueue({
          workspaceId: account.workspaceId,
          channelAccountId: account.id,
          kind: "MESSAGE",
          // base64url because real mids contain ":", and substituting characters
          // would let two mids collapse onto one key and silently drop a reply.
          dedupeKey: `message_${account.id}_${Buffer.from(event.mid).toString("base64url")}`,
          payload: { event, username: null },
        });
      }
```

Repeat the shape for `postbacks` (`postback_<acct>_<user>_<mid with colons stripped>`) and `comments` (`comment_<acct>_<commentId>`). Extract a private `accountFor(igId)` that caches one lookup per entry id so the loop does not become N+1.

- [ ] **Step 8: Run the tests and both builds**

```powershell
cd Backend; npm test; npm run typecheck; npx nest build
```

Expected: the two new tests pass, **722 tests pass** in total, both builds exit 0.

**Checkpoint:** an Instagram conversation reaches the same agent as a WhatsApp one, a redelivered mid enqueues nothing, and every WhatsApp-only send is refused rather than downgraded.

---

### Task 9: The connection surface — service, routes, module

**Files:**
- Create: `Backend/src/instagram/instagram.service.ts`
- Create: `Backend/src/instagram/instagram.connection.test.ts`
- Create: `Backend/src/instagram/instagram.controller.ts`
- Create: `Backend/src/instagram/instagram.oauth.controller.ts`
- Create: `Backend/src/instagram/instagram.module.ts`
- Create: `Backend/src/instagram/instagram.runner.ts`
- Create: `Backend/src/instagram/instagram.runner.test.ts`
- Modify: `Backend/src/app.module.ts`

**Interfaces:**
- Consumes: `InstagramGraph`, `ChannelJobsService`, `SecretBox`, `WorkspacesService`, `PrismaService`, `ConfigService`.
- Produces: `stageOf(row)`, `connectionStateOf(row)`, `InstagramService.connection/status/check/config/connectUrl/callback/repair/disconnect/profile/events/queue`, `InstagramRunner.tick()`.

- [ ] **Step 1: Write the failing parity test**

Create `Backend/src/instagram/instagram.connection.test.ts`:

```ts
import assert from "node:assert/strict";
import { test } from "node:test";

import { connectionStateOf, stageOf } from "./instagram.service";

const base = {
  status: "CONNECTED" as const,
  lastEventAt: null as Date | null,
  webhookSubscribedAt: null as Date | null,
};

test("nothing stored is the details stage", () => {
  assert.equal(stageOf(null), "details");
});

test("stored with no delivery is the webhook stage", () => {
  assert.equal(stageOf(base), "webhook");
});

test("one delivery is live", () => {
  assert.equal(stageOf({ ...base, lastEventAt: new Date() }), "live");
});

test("a dead token or a missing scope is the error stage", () => {
  assert.equal(stageOf({ ...base, status: "TOKEN_EXPIRED" }), "error");
  assert.equal(stageOf({ ...base, status: "PERMISSION_MISSING" }), "error");
});

test("status folds the same columns into the four sidebar states", () => {
  assert.equal(connectionStateOf(null), "none");
  assert.equal(connectionStateOf(base), "pending");
  assert.equal(connectionStateOf({ ...base, lastEventAt: new Date() }), "live");
  assert.equal(connectionStateOf({ ...base, status: "TOKEN_EXPIRED" }), "error");
});
```

- [ ] **Step 2: Run it to see it fail**

```powershell
cd Backend; npm test
```

Expected: FAIL — `Cannot find module './instagram.service'`.

- [ ] **Step 3: Write the service**

Create `Backend/src/instagram/instagram.service.ts`. The stage and state rules are the parity contract; everything else is plumbing around them.

```ts
import { ConflictException, Injectable, Logger, ServiceUnavailableException } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";

import type { AuthClaims } from "../auth/auth.types";
import {
  type ConnectionStage,
  type ConnectionState,
} from "../common/channels/connection.types";
import { SecretBox } from "../common/crypto/secret-box";
import { PrismaService } from "../prisma/prisma.service";
import { WorkspacesService } from "../workspaces/workspaces.service";
import { ChannelJobsService } from "./channel-jobs.service";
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
```

Then the class itself, written out. `callback` is the one method worth reading twice: it is the whole of the connection workflow, and it never throws — every outcome is a redirect carrying one word.

```ts
const PERSONAL_TYPES = new Set(["PERSONAL", "MEDIA_CREATOR"]);

const ACCOUNT_SELECT = {
  id: true,
  externalId: true,
  lastEventAt: true,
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
    redirectUri: string | null;
    graphVersion: string;
  } {
    const appId = this.env.get<string>("INSTAGRAM_APP_ID") ?? null;

    return {
      enabled: Boolean(appId && this.redirectUri),
      appId,
      redirectUri: this.redirectUri,
      graphVersion: this.graphVersion,
    };
  }

  async connectUrl(claims: AuthClaims): Promise<{ url: string }> {
    const { workspaceId } = await this.workspaces.primaryFor(claims);

    const appId = this.env.get<string>("INSTAGRAM_APP_ID");
    const redirectUri = this.redirectUri;

    if (!appId || !redirectUri) {
      throw new ServiceUnavailableException({
        message: "Instagram is not configured on this deployment.",
        code: "INSTAGRAM_NOT_CONFIGURED",
      });
    }

    return {
      url: authorizeUrl({
        appId,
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
      const short = await this.graph.exchangeCode({ code: query.code, redirectUri });
      const long = await this.graph.exchangeLongLived(short.accessToken);
      const me = await this.graph.me(long.accessToken);

      if (me.accountType && PERSONAL_TYPES.has(me.accountType)) {
        return home("personal");
      }

      const now = new Date();
      const id = randomUUID();

      // The same account reconnecting must not collide on (channel,
      // externalId), so its own row goes first. Other Instagram rows in the
      // workspace are left alone: deleting one would cascade through
      // conversations.account_id and take a customer's history with it.
      await this.prisma.channelAccount.deleteMany({
        where: {
          channel: "INSTAGRAM",
          externalId: me.userId,
          workspaceId: state.workspaceId,
        },
      });

      await this.prisma.channelAccount.create({
        data: {
          id,
          workspaceId: state.workspaceId,
          userId: state.userId,
          channel: "INSTAGRAM",
          externalId: me.userId,
          label: me.username,
          instagram: {
            create: {
              id,
              username: me.username,
              accountType: me.accountType,
              accessTokenCipher: this.box.seal(long.accessToken),
              tokenExpiresAt: new Date(now.getTime() + long.expiresIn * 1000),
              graphVersion: this.graphVersion,
            },
          },
        },
      });

      try {
        await this.graph.subscribe(me.userId, long.accessToken);
        await this.prisma.instagramAccount.update({
          where: { id },
          data: { webhookSubscribedAt: now },
        });
      } catch (error) {
        // Not a failed connection: the token works, and the screen offers
        // Repair. This is the difference between `webhook` and `error`.
        this.logger.warn(
          `subscribed_apps failed for ${me.userId}: ${messageOf(error)}`,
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

  /** A forced read of `me`. On a rejected token the verdict is written; on a
   *  transport failure it is left alone, because Meta being unreachable is not
   *  evidence that the token died. */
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
      await this.graph.me(this.box.open(row.instagram.accessTokenCipher));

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

    const me = await this.graph.me(this.box.open(row.instagram.accessTokenCipher));

    return {
      instagramId: me.userId,
      username: me.username,
      accountType: me.accountType,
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
```

Add to the import list the two things this body needs beyond what the head of the file already has:

```ts
import { randomUUID } from "node:crypto";

import { Prisma } from "@prisma/client";
```

`TOKEN_REFRESH` is not handled here. The service owns the connection surface; the refresh is handled by `InstagramJobs` (Task 8) and produced by `InstagramRunner` in Step 4.

- [ ] **Step 4: Write the daily refresh runner**

Create `Backend/src/instagram/instagram.runner.test.ts`:

```ts
import assert from "node:assert/strict";
import { test } from "node:test";

import { InstagramRunner } from "./instagram.runner";

test("one due account is queued once, keyed by account and day", async () => {
  const enqueued: Record<string, unknown>[] = [];

  const prisma = {
    instagramAccount: {
      findMany: async () => [
        { id: "ig-1", account: { workspaceId: "ws-1" } },
      ],
    },
  };

  const jobs = {
    enqueue: async (input: Record<string, unknown>) => void enqueued.push(input),
  };

  const runner = new InstagramRunner(
    prisma as never,
    jobs as never,
    { get: () => 7 } as never,
  );

  await runner.tick();

  assert.equal(enqueued.length, 1);
  assert.equal(enqueued[0].kind, "TOKEN_REFRESH");
  assert.equal(enqueued[0].channelAccountId, "ig-1");
  assert.equal(enqueued[0].workspaceId, "ws-1");
  assert.match(String(enqueued[0].dedupeKey), /^token_ig-1_\d{4}-\d{2}-\d{2}$/);
});
```

Then create `Backend/src/instagram/instagram.runner.ts`:

```ts
import {
  Injectable,
  Logger,
  type OnModuleDestroy,
  type OnModuleInit,
} from "@nestjs/common";
import { ConfigService } from "@nestjs/config";

import { PrismaService } from "../prisma/prisma.service";
import { ChannelJobsService } from "./channel-jobs.service";

/** One pass a day: the window is measured in days, so the hour does not matter. */
const TICK_MS = 24 * 60 * 60 * 1000;

/**
 * Queues the refresh that keeps a 60-day token alive.
 *
 * `setInterval` in the process is the whole scheduler, exactly as
 * `campaigns.runner.ts` has it, and for the same reason: the database holds the
 * state, so a process that died is a late refresh rather than a lost one. One
 * pass also runs at boot — a daily interval in a process that redeploys more
 * often than that would otherwise never fire. The timer is `unref`'d so a
 * one-shot script that boots the app can still exit.
 */
@Injectable()
export class InstagramRunner implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(InstagramRunner.name);
  private readonly windowDays: number;
  private timer: NodeJS.Timeout | null = null;
  private busy = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly jobs: ChannelJobsService,
    config: ConfigService,
  ) {
    this.windowDays = config.get<number>("INSTAGRAM_TOKEN_REFRESH_DAYS") ?? 7;
  }

  onModuleInit(): void {
    this.timer = setInterval(() => void this.tick(), TICK_MS);
    this.timer.unref();
    void this.tick();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** One pass. Never throws: a failed tick must not kill the interval. */
  async tick(): Promise<void> {
    if (this.busy) return;

    this.busy = true;

    try {
      const cutoff = new Date(
        Date.now() + this.windowDays * 24 * 60 * 60 * 1000,
      );

      const due = await this.prisma.instagramAccount.findMany({
        where: {
          // An expired token is included on purpose: a refresh that succeeds
          // heals the account, and one that fails is cheap and permanent.
          status: { in: ["CONNECTED", "TOKEN_EXPIRED"] },
          tokenExpiresAt: { not: null, lte: cutoff },
        },
        select: { id: true, account: { select: { workspaceId: true } } },
      });

      for (const row of due) {
        await this.jobs.enqueue({
          workspaceId: row.account.workspaceId,
          channelAccountId: row.id,
          kind: "TOKEN_REFRESH",
          // One per account per day. A second tick is a no-op; tomorrow's key
          // is fresh, so a refresh that failed is attempted again.
          dedupeKey: `token_${row.id}_${new Date().toISOString().slice(0, 10)}`,
          payload: {},
        });
      }
    } catch (error) {
      this.logger.error(`Instagram token tick failed: ${String(error)}`);
    } finally {
      this.busy = false;
    }
  }
}
```

- [ ] **Step 5: Write the two controllers**

`instagram.controller.ts` copies `whatsapp.controller.ts` decorator for decorator:

```ts
@Controller("v1/instagram")
@UseGuards(SupabaseAuthGuard, WorkspaceRolesGuard)
export class InstagramController {
  constructor(private readonly instagram: InstagramService) {}

  @Get("config")
  @Roles("OWNER")
  config() {}

  @Get("connect")
  @Roles("OWNER")
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  connectUrl(@CurrentUser() claims: AuthClaims) {}

  @Get("connection")
  @Roles("OWNER")
  connection(@CurrentUser() claims: AuthClaims) {}

  @Post("connection/repair")
  @Roles("OWNER")
  @HttpCode(200)
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  repair(@CurrentUser() claims: AuthClaims) {}

  @Get("profile")
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  profile(@CurrentUser() claims: AuthClaims) {}

  @Get("status")
  status(@CurrentUser() claims: AuthClaims) {}

  @Post("check")
  @HttpCode(200)
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  check(@CurrentUser() claims: AuthClaims) {}

  @Delete("connection")
  @Roles("OWNER")
  disconnect(@CurrentUser() claims: AuthClaims) {}

  @Get("events")
  @Roles("OWNER")
  events(@CurrentUser() claims: AuthClaims) {}

  @Get("queue")
  @Roles("OWNER")
  queue() {}
}
```

Each method returns the matching service call. `@RequiresModule` is deliberately absent, matching `whatsapp.controller.ts`.

`instagram.oauth.controller.ts` has **no** `@UseGuards`:

```ts
@Controller("v1/instagram")
export class InstagramOAuthController {
  constructor(private readonly instagram: InstagramService) {}

  /** The browser lands here with no session; the signed state is the authorisation. */
  @Get("callback")
  async callback(
    @Query() query: Record<string, unknown>,
    @Res() res: Response,
  ): Promise<void> {
    const target = await this.instagram.callback(query);
    res.redirect(302, target);
  }
}
```

- [ ] **Step 6: Write the module and register it**

Create `Backend/src/instagram/instagram.module.ts`:

```ts
@Module({
  imports: [
    AuthModule,
    WorkspacesModule,
    AgentsModule,
    InstagramGraphModule,
    InboxModule,
  ],
  controllers: [
    InstagramController,
    InstagramOAuthController,
    InstagramWebhookController,
  ],
  providers: [
    InstagramService,
    InstagramEvents,
    InstagramStore,
    InstagramDelivery,
    InstagramJobs,
    InstagramRunner,
    ChannelJobsService,
    SecretBox,
  ],
  // The client is re-exported from the leaf module, never re-declared: a second
  // provider would be a second instance with its own fetch defaults.
  exports: [InstagramGraphModule],
})
export class InstagramModule {}
```

Add `InstagramModule` to `Backend/src/app.module.ts` beside `WhatsAppModule`.

- [ ] **Step 7: Run everything**

```powershell
cd Backend; npm test; npm run typecheck; npx nest build
```

Expected: the six new tests pass, **728 tests pass** in total, both builds exit 0.

**Checkpoint:** `GET /v1/instagram/connection` answers `{ account: null, stage: "details" }` on an empty workspace, the same object WhatsApp returns, the callback is the only unguarded route besides the webhook, and an account inside the refresh window is queued exactly once a day.

---

### Task 10: The screen

**Files:**
- Modify: `frontend/src/config/modules.ts`
- Modify: `frontend/src/config/workspace-nav.ts`
- Create: `frontend/src/features/instagram/api.ts`
- Create: `frontend/src/features/instagram/components/instagram-panel.tsx`
- Create: `frontend/src/features/instagram/components/connection-card.tsx`
- Create: `frontend/src/app/(app)/workspace/instagram/page.tsx`

**Interfaces:**
- Consumes: the routes from Task 9.
- Produces: `/workspace/instagram`.

- [ ] **Step 1: Add the module key and the nav entry**

In `frontend/src/config/modules.ts`, add `instagram` to the `MODULE_KEYS` union and its label to `MODULE_LABELS` — `"Instagram"`, hint `"Connect an Instagram professional account"`. **Do not** add it to any `MODULE_DEFAULTS` list.

In `frontend/src/config/workspace-nav.ts`, add beside WhatsApp:

```ts
      {
        title: "Instagram",
        href: "/workspace/instagram",
        description: "Connect your Instagram professional account",
        icon: Instagram,
        module: "instagram",
      },
```

- [ ] **Step 2: Write the API client**

Create `frontend/src/features/instagram/api.ts` with the same shape as `frontend/src/features/whatsapp/api.ts`: `ApiError`, a `request()` helper, and these types — `ConnectionStage`, `ConnectionState`, `InstagramAccount`, `ConnectionPayload`, `StatusPayload`, `ConfigPayload`. `fetchConnection()`, `fetchStatus()`, `fetchConfig()`, `startConnect()`, `repair()`, `check()`, `disconnect()`.

- [ ] **Step 3: Write the panel with the same three layers**

Create `frontend/src/features/instagram/components/instagram-panel.tsx`:

```tsx
"use client";

import type { AccessRole } from "@/lib/access/api";
import { useModule, ModuleUnavailable } from "@/components/workspace/access-provider";

import { ConnectionCard } from "./connection-card";

/**
 * The Instagram screen, decided exactly like the WhatsApp one: the owner gets
 * the connect flow, everybody else gets the read-only card. The role arrives
 * from the server, so a member's document never carries the wizard.
 */
export function InstagramPanel({ role }: { role: AccessRole | null }) {
  const allowed = useModule("instagram");

  if (!allowed) return <ModuleUnavailable module="instagram" />;

  return <ConnectionCard canManage={role === "OWNER"} role={role} />;
}
```

`connection-card.tsx` renders the four stages from `stage`:

- `details` — the sentence "Nothing is connected yet", the `Continue with Instagram` button that calls `startConnect()` and assigns `window.location.href`, and the callback URL plus verify token in the existing `CopyField` pattern, read-only.
- `webhook` — "Saved — Meta is not sending events yet", the `subscribed_apps` state, the last handshake attempt (`Meta is calling with a token ending b3f1` when `lastAttemptOk` is false), and `Repair`.
- `live` — `@username`, token expiry, event count, queue depth.
- `error` — Meta's `statusReason` and the action that fixes it.

For `canManage === false`, render the read-only card: the account, "Meta events are arriving / Not receiving events", token expiry, one `Managed by the owner` badge and no controls — the same card `WhatsAppStatusReadOnly` renders.

- [ ] **Step 4: Write the page**

Create `frontend/src/app/(app)/workspace/instagram/page.tsx`:

```tsx
import type { Metadata } from "next";

import { PageHeader } from "@/components/workspace/page-header";
import { getNavItem } from "@/config/workspace-nav";
import { InstagramPanel } from "@/features/instagram/components/instagram-panel";
import { fetchAccessRole } from "@/lib/api/server-access";

const nav = getNavItem("/workspace/instagram");

export const metadata: Metadata = { title: nav.title };

/**
 * The connection is the workspace's, so the wizard is the owner's alone. The
 * role is read on the server and passed down, exactly as the WhatsApp page
 * does it: the decision is made before a single element is serialised.
 */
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

- [ ] **Step 5: Run the frontend gates**

```powershell
cd frontend; npx tsc --noEmit; npx eslint . --max-warnings=0; npm run build
```

Expected: all three exit 0, and `/workspace/instagram` appears in the build output.

**Checkpoint:** the nav shows Instagram for the owner and not for a role without it; the member's HTML contains no connect button.

---

### Task 11: Bind an agent to an Instagram account

**Files:**
- Modify: `Backend/src/agents/dto/*.ts` (the create/update agent DTO)
- Modify: `Backend/src/agents/agents.service.ts`
- Modify: `frontend/src/features/agents/api.ts` and the agent form
- Modify: `Backend/src/workspaces/modules.test.ts` (record that `instagram` is owner-only)

**Interfaces:**
- Consumes: `ChannelAccount`.
- Produces: `POST /v1/agents` accepting `channelAccountId`; the assistant screen listing every channel account with a badge.

- [ ] **Step 1: Accept `channelAccountId` in the DTO**

Rename the DTO field from `whatsappAccountId` to `channelAccountId` and validate it as a UUID. In `agents.service.ts`, resolve it against `channelAccount.findFirst({ where: { id, workspaceId } })` and answer 404 with `ACTION_MISSING`-style wording if it is not this workspace's, rather than letting a foreign key reject it as a 500.

- [ ] **Step 2: Prove the routing is channel-neutral**

Add to `Backend/src/agents/agent.router.test.ts`:

```ts
test("an agent bound to an Instagram account answers an Instagram thread", async () => {
  const router = routerWith([
    { id: "agent-ig", name: "Orders", description: "delivery and orders", isActive: true },
  ]);

  const routing = await router.choose({
    channelAccountId: "acct-instagram",
    agentId: null,
    question: "do you deliver to Pune?",
  });

  assert.equal(routing.agentId, "agent-ig");
});
```

The test's value is the type: the same call signature serves both channels, which is the promise the rename made.

- [ ] **Step 3: Show the channel on the assistant screen**

In the agent form, replace the "WhatsApp number" select with a list of channel accounts, each row carrying a badge (`WhatsApp` / `Instagram`) from `ChannelAccount.channel`. Keep the existing empty state for a workspace with no account.

- [ ] **Step 4: Record the module default**

In `Backend/src/workspaces/modules.test.ts`, add:

```ts
test("instagram is owner-only, like whatsapp", () => {
  for (const role of ["ADMIN", "MANAGER", "AGENT"] as const) {
    assert.equal(MODULE_DEFAULTS[role].includes("instagram"), false);
  }
});
```

- [ ] **Step 5: Run every gate in the repository**

```powershell
cd Backend; npm test; npm run typecheck; npx nest build
cd ..\frontend; npx tsc --noEmit; npx eslint . --max-warnings=0; npm run build
```

Expected: **730 backend tests pass**, both builds clean.

**Checkpoint:** an agent can be pointed at an Instagram account, the form says which channel it answers on, and the module is owner-only in a test rather than in a comment.

---

## What this plan deliberately does not build

Comment-to-DM automations, the DM log, public replies, follow gates, rate limiting, CRM intake, the Inbox channel badge and composer changes, token rotation on a schedule, and CTR. Each is phase 2–4 in the spec and none is needed for the four things phase 1 promises: a connection that looks and behaves like the WhatsApp one, events that arrive and are recorded, a queue that retries correctly, and an inbound DM answered by the agent the workspace already trained.

## Manual acceptance (the real gate)

No test in this plan proves a real DM works, and none can. After the owner applies `0033` and sets the seven variables:

1. Open `/workspace/instagram` as the owner. Press **Continue with Instagram**, complete Meta's page, and land back on the screen at `webhook` or `live`.
2. The account card shows the `@username` and Meta is subscribed — check `webhook_subscribed_at` is not null.
3. In Meta's panel, **Verify and save** answers 200 with the challenge. If it 403s, compare `webhook_handshakes.last_attempt_hint` with the token in the screen: a difference is the whole diagnosis.
4. From a second Instagram account, send a DM. Expect: the thread appears in the Inbox, and within one tick an answer from the bound agent.
5. Send the same comment twice (or let Meta redeliver). Expect one job, one reply, and `channel_jobs` with a single `dedupe_key`.
6. Disconnect. Expect the card back at the `webhook` stage, the token gone (`access_token_cipher` null), the threads still readable in the Inbox, and `unsubscribe` attempted once.

Anything that fails here is a configuration problem before it is a code problem: App Review, the redirect URI string, or the verify token. Check those three before reading the diff.