# Instagram API with Unified Login — Technical Design

**Status:** Draft for review
**Date:** 2026-11-30
**Scope:** `Backend/src/instagram/*`, `Backend/src/config/env.ts`, `frontend/src/features/instagram/*`
**Companion plan:** this document (design + implementation plan in one file)

---

## 1. Summary

AOTMS connects tenants' Instagram professional accounts so that inbound DMs and
comments can trigger automations. The current implementation targets **Instagram
API with Instagram Login** — the endpoint family Meta used before it introduced
configurations. The app in production is registered for **Instagram API with
Unified Login**, a product built on Facebook Login for Business. The two are
incompatible: the first uses `instagram.com/oauth/authorize` with `scope` and
`graph.instagram.com`; the second uses `facebook.com/dialog/oauth` with
`config_id` and `graph.facebook.com`.

Because the code calls the first with credentials for the second, Meta rejects
the consent screen with `Invalid platform app` before any redirect reaches us.
No parameter adjustment can fix this; the endpoint family changes.

This design moves the integration onto Unified Login in five moves:

1. Consent moves to the Facebook Login for Business dialog, driven by `config_id`.
2. The code is exchanged at `graph.facebook.com/v23.0/oauth/access_token`.
3. Identity comes from `GET /me/assigned_instagram_accounts`, not `/me`.
4. The Graph host becomes `graph.facebook.com`.
5. The 60-day token refresh machinery is **deleted** — the token never expires.

No database migration is required. No credential storage model changes. The
multi-tenant isolation rule is preserved unchanged.

---

## 2. Confirmed facts

All of the following were verified against the live Meta API on 2026-11-30 using
the deployment's own app credentials and a dashboard-generated token. Tokens and
secrets were never printed.

| Fact | Value | How verified |
|---|---|---|
| Meta app id | `2169660783840617` | `debug_token` → `app_id` |
| Configuration id | `1491630586492240` | Provided by owner; accepted by the login URL |
| Instagram account id | `17841456254587340` | `GET /me/assigned_instagram_accounts` → `data[0].id` |
| Instagram username | `aotms_ai` | same response → `data[0].username` |
| Token type | `SYSTEM_USER` | `debug_token` → `type` |
| `is_valid` | `true` | `debug_token` |
| `expires_at` | `0` (never expires) | `debug_token` |
| `data_access_expires_at` | `0` (never expires) | `debug_token` |
| Granted scopes | `instagram_basic`, `instagram_manage_messages`, `instagram_manage_comments`, `instagram_manage_insights`, `instagram_content_publish`, `instagram_shopping_tag_products`, `instagram_branded_content_brand`, `instagram_branded_content_ads_brand`, `instagram_manage_contents`, `public_profile` | `debug_token` |
| Graph version | `v23.0` serves these endpoints | both probes returned HTTP 200 on `v23.0` |

Consequences that drive this design:

- `expires_at = 0` and `data_access_expires_at = 0` mean **there is nothing to
  refresh**. The entire `TOKEN_REFRESH` path becomes dead code.
- `SYSTEM_USER` means the token belongs to the tenant's business portfolio, not
  to the employee who clicked Connect. Staff turnover does not break a
  connection. This is the correct property for a multi-tenant product.
- `instagram_manage_messages` and `instagram_manage_comments` are granted, so
  sending DMs and comment replies is within the token's authority.
- The configuration does **not** request the linked Facebook Page (no
  `pages_show_list`, no `pages_read_engagement`). This activates Meta's
  documented messaging caveat — see §6.1. It is the single blocking risk.

---

## 3. Root cause

`Backend/src/instagram/instagram.oauth.ts:106` builds:

```
https://www.instagram.com/oauth/authorize?client_id=2169660783840617&…
```

`client_id` there must be an **Instagram platform app** identifier. The
deployment has a Meta app id and a Facebook Login for Business configuration —
it has no Instagram platform app, and the endpoint has no way to resolve one.
Meta therefore fails the request with `Invalid request: Request parameters are
invalid: Invalid platform app` before rendering a consent screen. Nothing about
`scope`, `redirect_uri`, or the state can change that outcome.

---

## 4. Design

### 4.1 Consent: Facebook Login for Business dialog

`authorizeUrl()` becomes:

```
GET https://www.facebook.com/dialog/oauth
      ?client_id=<INSTAGRAM_APP_ID>
      &config_id=<INSTAGRAM_CONFIG_ID>
      &redirect_uri=<INSTAGRAM_OAUTH_REDIRECT_URL>
      &response_type=code
      &display=page
      &state=<signed OAuthState>
```

| Parameter | Value | Note |
|---|---|---|
| `client_id` | Meta app id, not an Instagram app id | |
| `config_id` | The Facebook Login for Business configuration | Carries permissions and assets |
| `redirect_uri` | Must equal the URL saved **inside the configuration** | Not only the app-level OAuth list |
| `response_type` | `code` | Server-side exchange; the code never becomes a URL fragment |
| `display` | `page` | Full-page redirect from our button, not a popup |
| `state` | Existing HMAC-signed state | Unchanged |

**`scope` is removed.** Under Unified Login, permissions live in the
configuration. Requesting them in the URL either duplicates or contradicts the
configuration, and Meta rejects mismatches. `SCOPES`
(`instagram.oauth.ts:20-25`) is deleted.

**No `override_default_response_type`.** That flag belongs to the client-side JS
SDK path used by the WhatsApp flow
(`frontend/src/features/whatsapp/components/facebook-sdk.ts:282-284`). The
Instagram flow is a top-level navigation to a server route, and Meta's documented
form for that is plain `response_type=code`. The SDK is not involved, so
`facebook-sdk.ts` and the WhatsApp consent code are untouched.

**No `prompt=login`.** Omitting it lets a tenant already signed into Facebook
continue as that account; forcing re-authentication on every connect adds a
failure step for no benefit. If testing shows the Instagram option not appearing,
`prompt=login` is the single change to make.

**The state mechanism is unchanged.** `signState`/`readState`, the ten-minute
window, and the `WHATSAPP_ENCRYPTION_KEY`-derived signing key all stay exactly as
they are. Facebook Login echoes `state` back; only the origin endpoint changes.

### 4.2 Code exchange

```
GET https://graph.facebook.com/v23.0/oauth/access_token
      ?client_id=<INSTAGRAM_APP_ID>
      &client_secret=<INSTAGRAM_APP_SECRET>
      &code=<code>
```

Differences from today's call:

| Today | Now |
|---|---|
| `POST https://api.instagram.com/oauth/access_token` | `GET https://graph.facebook.com/{version}/oauth/access_token` |
| `application/x-www-form-urlencoded` body | query string |
| `grant_type=authorization_code` | omitted |
| `redirect_uri` in the exchange | omitted — bound during consent |
| Response includes `user_id` | **no `user_id`** |
| Returns a short-lived user token | Returns a **Business Integration System User Access Token** |

`exchangeCode()` consequently returns `{ accessToken }` only. Meta documents
`redirect_uri` as absent from this call; if the live exchange ever returns a
`redirect_uri` mismatch, adding it back verbatim is the remedy (recorded as
R-3).

### 4.3 Identity: `/me/assigned_instagram_accounts`

For a SUAT, `/me` is the **business integration system user**, not the Instagram
account. It has no `user_id`, no `username`, and no `account_type`. The old
`me()` call must be deleted, not adapted.

```
GET https://graph.facebook.com/v23.0/me/assigned_instagram_accounts?fields=id,username
Authorization: Bearer <SUAT>
```

Returns:

```json
{ "data": [ { "id": "17841456254587340", "username": "aotms_ai" } ], "paging": { … } }
```

`InstagramGraph` gains:

```ts
accounts(token: string): Promise<{ id: string; username: string | null }[]>
```

— a paged list flattened to the accounts that carry a non-empty `id`. A tenant may
share more than one account (see D-1).

### 4.4 Credential storage and tenant isolation

**Unchanged.** This is a deliberate non-change.

- The token is sealed with `SecretBox` (`accessTokenCipher`) and never leaves the
  server.
- One `channel_accounts` row per connection, scoped by `workspaceId` from
  `WorkspacesService.primaryFor(claims)` — never from the client.
- The global unique key `(channel, externalId)` still means adopting another
  workspace's row is a cross-tenant takeover. The existing guard
  (`instagram.service.ts:203-205`) returns `?s=failed` and is preserved verbatim.
- Reconnect updates the existing row instead of delete-and-create, because
  `conversations.account_id` cascades (`instagram.service.ts:219-246`).
- `externalId` becomes the Instagram account id from the assigned-accounts list.
  For the known tenant that is `17841456254587340`, which is what the table
  already expects.

The one new fact stored is nothing: `client_business_id` is **not** persisted,
because it exists only to refresh a BISU token and there is nothing to refresh
(D-6).

### 4.5 Graph host and messaging

`INSTAGRAM_GRAPH_BASE_URL` default changes from `https://graph.instagram.com` to
`https://graph.facebook.com` (`env.ts:260-263`,
`instagram.graph.ts:66-67`). Meta is explicit that Instagram user tokens and
`graph.instagram.com` do not work with Unified Login.

Request paths are already correct and do not change:

- `POST /{ig-id}/messages` — send
- `POST /{ig-id}/subscribed_apps?subscribed_fields=messages,comments` — subscribe
- `DELETE /{ig-id}/subscribed_apps` — unsubscribe

Webhook field names are unchanged: `messages` requires
`instagram_manage_messages`, `comments` requires `instagram_manage_comments` —
both granted. The parser and webhook controller therefore need no changes.

One verification item: `subscribe()` currently sends `subscribed_fields` in the
query string with a `Bearer` header, while Meta's Unified Login sample sends it
as a form body with `access_token`. Bearer authentication is standard on
`graph.facebook.com` and is expected to work; the first live subscribe proves it
(R-4). If it fails, the change is one line.

### 4.6 Deletions

Because `expires_at = 0`:

| Delete | Location |
|---|---|
| `exchangeLongLived()` | `instagram.graph.ts:98-101` |
| `refresh()` | `instagram.graph.ts:103-105` |
| `tokenCall()` | `instagram.graph.ts:173-198` |
| `me()` | `instagram.graph.ts:107-122` |
| `refreshToken()` + `TOKEN_REFRESH` branch | `instagram.jobs.ts:30-33, 46-77` |
| `InstagramRunner` (whole file) | `instagram.runner.ts` |
| `InstagramRunner` test (whole file) | `instagram.runner.test.ts` |
| `InstagramRunner` provider | `instagram.module.ts:53` |
| `INSTAGRAM_TOKEN_REFRESH_DAYS` | `env.ts:264-265` |
| `SCOPES` constant | `instagram.oauth.ts:20-25` |
| `PERSONAL_TYPES` guard | `instagram.service.ts:46, 192-194` |

This removes an entire scheduler, an enum branch, an env key, and 60 lines of
token-exchange code. It is the largest simplification in the change and it is
safe only because the token provably never expires.

`tokenExpiresAt` is written as `null` from now on. `accountType` is written as
`null`. Both columns stay (D-4).

### 4.7 `check()` and `profile()` semantics

`check()` currently proves liveness with `me()`. With a SUAT that call returns
the system user and **succeeds even if the tenant has stopped sharing the
Instagram account** — a false green on a broken connection. Both methods
therefore switch to `accounts()` and match `row.externalId`:

- `check()`: if the stored `externalId` is absent from the response, write
  `PERMISSION_MISSING` with the reason "The account is no longer shared with
  this app." and return `state: "error"`. Transport failures still leave the
  stored verdict alone, exactly as today.
- `profile()`: resolves the account from the same response; absence is a `409`
  with code `INSTAGRAM_ACCOUNT_NOT_SHARED`.

This is a behavioural improvement, not a side effect: it makes `check()` tell the
truth about the thing that actually matters — whether messaging can work.

### 4.8 Frontend contract

| Change | File |
|---|---|
| `ConfigPayload` gains `configId: string \| null` | `frontend/src/features/instagram/api.ts` |
| `enabled` now also requires `configId`; missing list adds `INSTAGRAM_CONFIG_ID` | `connection-card.tsx` `DetailsBody` |
| Word `personal` removed from `WORDS` | `connection-card.tsx:50-55` |
| Words `noaccount` and `ambiguous` added | same map |
| `Fact label="Token expires"` removed (4 occurrences) | `connection-card.tsx:560, 618, 676, 846` |
| `Fact label="Account type"` removed | `connection-card.tsx:617` |

Removed facts are not replaced with `—`. A permanent dash invites the reader to
look for a missing value; the absence of the row says the concept no longer
applies. `tokenExpiresAt` and `accountType` remain in the payload types for
compatibility but are no longer rendered.

The `noaccount` copy: *"That Instagram account was not shared with the app.
Connect again and select the account in Meta's window."*
The `ambiguous` copy: *"More than one Instagram account was shared. This version
connects one account per workspace."*

### 4.9 Database migration assessment

**No migration is required.** Verified line by line:

| Question | Answer | Evidence |
|---|---|---|
| New column needed for identity? | No — `externalId` already holds the IG account id | `schema.prisma:1312` |
| New column for the business id? | No — only used for BISU refresh, which is deleted | §4.6 |
| Can `tokenExpiresAt` be dropped? | Not necessary, and not worth a migration | D-4 |
| Can `accountType` be dropped? | Not necessary; written as null | D-4 |
| Must `ChannelJobKind.TOKEN_REFRESH` be removed? | No — see D-2 | `schema.prisma:1284-1289` |
| Does `InstagramStatus` need a new value? | No — `TOKEN_EXPIRED` still describes a revoked token (error 190) | `schema.prisma` |
| Any data backfill? | No — no account has ever completed a connection; OAuth failed before a row was written | §2 |

Removing an enum value in Postgres requires recreating the type and rewriting
every dependent column. Keeping one unused enum value costs nothing; dropping it
risks a live table. The value is retained and the handler deleted (D-2).

**Operational consequence:** the release is code-only. `prisma migrate deploy`
runs at boot as always and finds nothing to apply, so there is no DDL window and
no rollback migration.

---

## 5. Unresolved decisions

Each has a recommendation and the cost of being wrong. None blocks writing code
except D-1, which must be settled before Task 2.3.

| # | Decision | Recommendation | If wrong |
|---|---|---|---|
| **D-1** | A tenant shares **more than one** Instagram account | Return `?s=ambiguous` and write no row. Never silently pick. | A tenant with two accounts cannot connect until phase 2 adds a picker. Cost: one blocked tenant. The alternative — picking the first — sends a company's DMs from the wrong profile, which is a reputational bug and much worse. **Must be settled.** |
| **D-2** | Delete `ChannelJobKind.TOKEN_REFRESH` | Keep the value, delete the handler | Unused enum value remains; zero runtime cost, zero migration. |
| **D-3** | Keep the `?s=personal` path? | Delete it. The configuration only exposes professional accounts, so the state is unreachable | If a personal account somehow arrives, the first send returns a permission error and `check()` writes `PERMISSION_MISSING` — a visible error, not silence. |
| **D-4** | Drop `token_expires_at` / `account_type` columns | Keep them, stop writing | Two dead columns. A future setup (Instagram Login) could still populate them. |
| **D-5** | `display=page` vs `popup` | `page` | Popup would render a broken window in a full-page redirect. |
| **D-6** | Store `client_business_id` | Do not store | If Meta later requires BISU rotation, a re-connect is needed to obtain it. |
| **D-7** | Which secret verifies webhooks: `INSTAGRAM_APP_SECRET` or `FACEBOOK_APP_SECRET` | Keep both accepted (as today, `instagram.webhook.controller.ts:79-82`) and set both to the same value in Render | A wrong secret drops every delivery as 401, which reads as "Meta never called" — the hardest failure to diagnose. |
| **D-8** | Migrate existing rows? | Nothing to migrate | Confirmed: no `channel_accounts` row for Instagram exists, because consent never succeeded. |

---

## 6. Risk register

### 6.1 `messages` webhooks may not be delivered (blocking)

Meta documents a temporary limitation: if a client shares an Instagram
professional account but not its linked Facebook Page, `messages` notifications
may not arrive, and *"a successful subscription or a sample notification from the
App Dashboard doesn't confirm delivery."*

The confirmed scope set contains no `pages_show_list` and no
`pages_read_engagement`, so this configuration cannot see the Page. Two
possibilities remain, and only a live test distinguishes them:

- The account has no linked Page → nothing to share → delivery works.
- The account has a linked Page that was not shared → DMs may be silently lost.

**Mitigation:** Task 4.3 sends a real DM to `@aotms_ai` and requires a
`messages` row in `instagram_events` before this is called done. If it fails,
the remedy is a **second configuration** that requests the Page plus
`pages_show_list`, which forces tenants through a Facebook login screen and adds
a Page-selection step to onboarding. That is a product change, not a code
change, and it must be decided with the owner.

**Do not ship to tenants on the strength of a successful `subscribed_apps` call.**

### 6.2 App Review scope inflation

Six of the ten granted scopes serve no AOTMS feature
(`instagram_content_publish`, `instagram_shopping_tag_products`,
`instagram_branded_content_brand`, `instagram_branded_content_ads_brand`,
`instagram_manage_contents`, `public_profile`). Meta reviews each permission in a
configuration individually; a permission with no matching feature can be
rejected and delay the whole review. Trim the configuration to
`instagram_basic`, `instagram_manage_messages`, `instagram_manage_comments`, plus
`instagram_manage_insights` only if the insights screen ships.

### 6.3 Standard vs Advanced Access

Standard Access only works for people with a role on the app. `@aotms_ai` is an
Instagram Tester, so testing works today; every other tenant needs Advanced
Access **and** the app in Live mode. This is an App Review dependency, not a code
dependency, but it gates the first real customer.

### 6.4 `redirect_uri` must match the saved configuration value

Unified Login saves the redirect URL **inside the configuration** (Step 1 of
Meta's setup), separately from App Settings → Facebook Login → Valid OAuth
Redirect URIs. A mismatch fails *after* consent, with a different error, and looks
like a callback bug. `INSTAGRAM_OAUTH_REDIRECT_URL` must equal
`https://api.aotms.com/api/v1/instagram/callback` byte for byte, and the
configuration must hold the same string.

### 6.5 Signature secret mismatch

A Facebook app delivering `object: "instagram"` signs with the app secret. The
controller already accepts either `INSTAGRAM_APP_SECRET` or
`FACEBOOK_APP_SECRET`; both must be set to the Meta app secret. A failure here
looks identical to "Meta never called".

### 6.6 Token revocation is still possible

`expires_at = 0` means the token does not age out, not that it cannot be revoked.
A tenant removing the app, or moving the account to another portfolio, kills it.
Error `190` still maps to `TOKEN_EXPIRED` (`instagram.graph.ts:50`) and the
existing error screen still applies. This path is preserved and must keep a test.

### 6.7 No rollback for a connected account

Once an account is connected under Unified Login, the old code cannot use its
token — different type, different host. Rolling back means every tenant
reconnects. Since the old flow never worked, the practical exposure is zero, but
the rollback story is "revert the commit, no data to undo" precisely because no
migration runs.

---

## 7. Out of scope

- Comment automation (phase 3) — `COMMENT` jobs continue to be queued and logged
  untouched.
- An account picker for multi-account tenants (D-1 defers it).
- Storing or displaying `client_business_id`.
- Trimming `token_expires_at` / `account_type` from the schema.
- Any change to the WhatsApp channel, its consent flow, or its token handling.
- Any change to how SMS/email lead alerts work.

---

## 8. Environment variables

| Key | Before | After |
|---|---|---|
| `INSTAGRAM_APP_ID` | required for enablement | unchanged |
| `INSTAGRAM_APP_SECRET` | required for enablement | unchanged |
| `INSTAGRAM_CONFIG_ID` | — | **added**, required for enablement |
| `INSTAGRAM_OAUTH_REDIRECT_URL` | required | unchanged, must match the configuration |
| `INSTAGRAM_WEBHOOK_VERIFY_TOKEN` | used | unchanged |
| `INSTAGRAM_WEBHOOK_PUBLIC_URL` | used | unchanged |
| `INSTAGRAM_GRAPH_BASE_URL` | default `https://graph.instagram.com` | default **`https://graph.facebook.com`** |
| `INSTAGRAM_TOKEN_REFRESH_DAYS` | default `7` | **removed** |
| `FACEBOOK_APP_SECRET` | optional, webhook signature | unchanged; set it |
| `META_GRAPH_VERSION` | `v23.0` | unchanged — v23.0 verified live |

`enabled` becomes `Boolean(appId && appSecretSet && configId && redirectUri)`.
The connect screen already names missing variables, so a half-configured
deployment stays honest rather than showing a button that cannot work.

---

## 9. Implementation plan

### Global constraints (apply to every task)

- **No `scope` parameter** on the consent URL. Permissions live in the configuration.
- **No token refresh of any kind.** Nothing may call `ig_exchange_token`, `ig_refresh_token`, or `fb_exchange_token`.
- **`graph.facebook.com` only.** No request may reach `graph.instagram.com` or `api.instagram.com`.
- **Tenant scoping unchanged.** Every query derives `workspaceId` from `WorkspacesService.primaryFor(claims)`; the `(channel, externalId)` takeover guard is never weakened.
- **No migration.** `prisma migrate deploy` must find nothing to apply.
- **Never print a token.** Tests use literals; logs use ids.
- **PowerShell uses `;`, not `&&`.**
- Conventional commits; each task ends with one.

Commands (verified against `package.json`):

| Gate | Command |
|---|---|
| Backend types | `cd Backend; npm run typecheck` |
| Backend tests | `cd Backend; npm test` |
| Backend build | `cd Backend; npm run build` |
| Frontend types | `cd frontend; npx tsc --noEmit` |
| Frontend lint | `cd frontend; npm run lint` |
| Frontend build | `cd frontend; npm run build` |

---

### Phase 0 — Dashboard prerequisites (owner, no code)

These gate the release but block no task; tasks 1–4 can be written while they are
outstanding.

- [ ] **0.1 Trim the configuration.** Open the configuration `1491630586492240` →
      Edit permissions. Keep `instagram_basic`, `instagram_manage_messages`,
      `instagram_manage_comments`; keep `instagram_manage_insights` only if the
      insights screen ships. Remove `instagram_content_publish`,
      `instagram_shopping_tag_products`, `instagram_branded_content_brand`,
      `instagram_branded_content_ads_brand`, `instagram_manage_contents`.
- [ ] **0.2 Confirm the redirect URL inside the configuration** is exactly
      `https://api.aotms.com/api/v1/instagram/callback`.
- [ ] **0.3 Decide D-1** (multi-account behaviour). Task 2.1 assumes
      `?s=ambiguous`, no row written.
- [ ] **0.4 Set `FACEBOOK_APP_SECRET`** in Render to the same value as
      `INSTAGRAM_APP_SECRET`.

---

### Phase 1 — Configuration id and consent URL

#### Task 1.1: `INSTAGRAM_CONFIG_ID` in the env schema

**Files:** `Backend/src/config/env.ts`, `Backend/src/config/env.test.ts`

**Interfaces:** produces `INSTAGRAM_CONFIG_ID?: string` on the parsed env.

- [ ] **Step 1: Update the failing assertion**

In `env.test.ts`, change the default-base-URL assertion (line 16) and add a case:

```ts
test("a deployment with no Instagram app still boots", () => {
  const parsed = envSchema.parse(base);

  assert.equal(parsed.INSTAGRAM_APP_ID, undefined);
  assert.equal(parsed.INSTAGRAM_CONFIG_ID, undefined);
  assert.equal(parsed.INSTAGRAM_GRAPH_BASE_URL, "https://graph.facebook.com");
  assert.equal(parsed.INSTAGRAM_TOKEN_REFRESH_DAYS, 7);
});

test("a configuration id that is not numeric is rejected", () => {
  const parsed = envSchema.safeParse({ ...base, INSTAGRAM_CONFIG_ID: "cfg-1" });

  assert.equal(parsed.success, false);
});
```

- [ ] **Step 2: Run it and watch it fail**

`cd Backend; npm test -- --test-name-pattern="configuration id"` →
fails, `INSTAGRAM_CONFIG_ID` is not a known key and the base URL is still
`graph.instagram.com`.

- [ ] **Step 3: Change the schema**

In `env.ts`, after `INSTAGRAM_APP_SECRET` (line 236):

```ts
  /**
   * The Facebook Login for Business configuration that carries the scopes.
   * `config_id`, not `client_id`, is what decides which permissions the tenant
   * is asked for — so an id and a secret without it cannot produce a working
   * consent screen.
   */
  INSTAGRAM_CONFIG_ID: z
    .string()
    .regex(/^\d+$/, "INSTAGRAM_CONFIG_ID is a numeric configuration id")
    .optional()
    .or(z.literal("").transform(() => undefined)),
```

Change the base URL default (line 260-263):

```ts
  /** Unified Login serves everything from the Facebook graph host. */
  INSTAGRAM_GRAPH_BASE_URL: z
    .string()
    .url()
    .default("https://graph.facebook.com"),
```

Also correct the header comment at line 223 from `Instagram Login.` to
`Instagram (Unified Login).`

- [ ] **Step 4: Run it and watch it pass**

`cd Backend; npm test` → green, count unchanged (two assertions moved, one test added).

- [ ] **Step 5: Commit**

`git commit -m "feat(instagram): add configuration id and point the graph host at facebook.com"`

---

#### Task 1.2: Consent URL and the config surface

**Files:** `Backend/src/instagram/instagram.oauth.ts`,
`Backend/src/instagram/instagram.oauth.test.ts`,
`Backend/src/instagram/instagram.service.ts`,
`Backend/src/instagram/instagram.connection.test.ts`

**Interfaces:**
- Consumes: `INSTAGRAM_CONFIG_ID` from Task 1.1.
- Produces: `authorizeUrl({ appId, configId, redirectUri, state })`;
  `config()` returns `configId: string | null`.

- [ ] **Step 1: Rewrite the URL test**

Replace the last test in `instagram.oauth.test.ts` with:

```ts
test("the consent URL is Facebook Login for Business, not Instagram Login", () => {
  const url = new URL(
    authorizeUrl({
      appId: "2169660783840617",
      configId: "1491630586492240",
      redirectUri: "https://api.example.com/api/v1/instagram/callback",
      state: "signed",
    }),
  );

  assert.equal(url.origin + url.pathname, "https://www.facebook.com/dialog/oauth");
  assert.equal(url.searchParams.get("client_id"), "2169660783840617");
  assert.equal(url.searchParams.get("config_id"), "1491630586492240");
  assert.equal(url.searchParams.get("response_type"), "code");
  assert.equal(url.searchParams.get("display"), "page");
  assert.equal(url.searchParams.get("state"), "signed");
  assert.equal(
    url.searchParams.get("redirect_uri"),
    "https://api.example.com/api/v1/instagram/callback",
  );
  // Permissions live in the configuration; asking here contradicts it.
  assert.equal(url.searchParams.get("scope"), null);
});
```

- [ ] **Step 2: Run it and watch it fail**

`cd Backend; npm test` → fails on the origin, and TypeScript rejects the
unknown `configId` property.

- [ ] **Step 3: Replace `authorizeUrl` and delete `SCOPES`**

Delete lines 20-25 (`SCOPES`) and replace `authorizeUrl` with:

```ts
/**
 * Unified Login consent.
 *
 * `config_id` replaces `scope`: the configuration holds the permission list and
 * the asset list, so a URL that also asked for scopes would either duplicate or
 * contradict it. `display=page` because this is a full-page navigation, not the
 * JS SDK popup the WhatsApp flow uses.
 */
export function authorizeUrl(input: {
  appId: string;
  configId: string;
  redirectUri: string;
  state: string;
}): string {
  const url = new URL("https://www.facebook.com/dialog/oauth");

  url.searchParams.set("client_id", input.appId);
  url.searchParams.set("config_id", input.configId);
  url.searchParams.set("redirect_uri", input.redirectUri);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("display", "page");
  url.searchParams.set("state", input.state);

  return url.toString();
}
```

- [ ] **Step 4: Thread the id through the service**

In `instagram.service.ts`:

`config()` return type and body gain `configId`:

```ts
    const configId = this.env.get<string>("INSTAGRAM_CONFIG_ID") ?? null;

    return {
      enabled: Boolean(appId && appSecretSet && configId && this.redirectUri),
      appId,
      appSecretSet,
      configId,
      redirectUri: this.redirectUri,
      graphVersion: this.graphVersion,
      verifyToken: this.env.get<string>("INSTAGRAM_WEBHOOK_VERIFY_TOKEN") ?? null,
    };
```

`connectUrl()` adds the guard term and the argument:

```ts
    const configId = this.env.get<string>("INSTAGRAM_CONFIG_ID");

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
        state: signState(…unchanged…),
      }),
    };
```

- [ ] **Step 5: Update the connection tests**

In `instagram.connection.test.ts`, the test asserting that three values enable
the button now fails **by design**. Keep it as the negative case and add the
fourth value to a new positive case:

```ts
test("an app id, a secret and a redirect URI without the configuration do not enable the button", () => {
  const service = serviceWith({
    INSTAGRAM_APP_ID: "2169660783840617",
    INSTAGRAM_APP_SECRET: "secret",
    INSTAGRAM_OAUTH_REDIRECT_URL: "https://api.example.com/api/v1/instagram/callback",
  });

  assert.equal(service.config().enabled, false);
  assert.equal(service.config().configId, null);
});

test("the four values together enable it", () => {
  const service = serviceWith({
    INSTAGRAM_APP_ID: "2169660783840617",
    INSTAGRAM_APP_SECRET: "secret",
    INSTAGRAM_OAUTH_REDIRECT_URL: "https://api.example.com/api/v1/instagram/callback",
    INSTAGRAM_CONFIG_ID: "1491630586492240",
  });

  assert.equal(service.config().enabled, true);
  assert.equal(service.config().configId, "1491630586492240");
});
```

- [ ] **Step 6: Run the full gate**

`cd Backend; npm run typecheck; npm test; npm run build` → all green.

- [ ] **Step 7: Commit**

`git commit -m "feat(instagram): build the consent URL from the Unified Login configuration"`

---

### Phase 2 — Exchange, identity and callback

One task, deliberately atomic: `graph.ts` and `service.ts` cannot compile
separately once `me()` and `exchangeLongLived()` go.

#### Task 2.1: The onboarding pipeline

**Files:** `Backend/src/instagram/instagram.graph.ts`,
`Backend/src/instagram/instagram.graph.test.ts`,
`Backend/src/instagram/instagram.service.ts`,
`Backend/src/instagram/instagram.connection.test.ts`

**Interfaces:**
- Produces: `exchangeCode({ code }): Promise<{ accessToken: string }>`;
  `accounts(token): Promise<InstagramAccountRef[]>` where
  `InstagramAccountRef = { id: string; username: string | null }`.
- Removes: `me()`, `exchangeLongLived()`, `refresh()`, `tokenCall()`.

- [ ] **Step 1: Replace the exchange test**

In `instagram.graph.test.ts`, replace the test
`"the code exchange is form-encoded against api.instagram.com"` with:

```ts
test("the code exchange is a GET against the Facebook graph host", async () => {
  const calls = stub(200, { access_token: "suat", token_type: "bearer" });

  const result = await graph().exchangeCode({ code: "the-code" });

  const url = new URL(calls[0].url);

  assert.equal(
    url.origin + url.pathname,
    "https://graph.facebook.com/v23.0/oauth/access_token",
  );
  assert.equal(url.searchParams.get("code"), "the-code");
  assert.equal(url.searchParams.get("redirect_uri"), null);
  assert.equal(url.searchParams.get("grant_type"), null);
  assert.ok(url.searchParams.get("client_id"));
  assert.ok(url.searchParams.get("client_secret"));
  assert.equal(calls[0].init.method, "GET");
  assert.deepEqual(result, { accessToken: "suat" });
});
```

Add the identity test:

```ts
test("assigned accounts are flattened and rows without an id are dropped", async () => {
  const calls = stub(200, {
    data: [
      { id: "17841456254587340", username: "aotms_ai" },
      { username: "no-id" },
      { id: "", username: "blank" },
    ],
  });

  const accounts = await graph().accounts("a-suat");

  assert.equal(
    calls[0].url,
    "https://graph.facebook.com/v23.0/me/assigned_instagram_accounts?fields=id%2Cusername",
  );
  assert.deepEqual(accounts, [{ id: "17841456254587340", username: "aotms_ai" }]);
});
```

Delete every test asserting `me()`, `exchangeLongLived()` or `refresh()`.

- [ ] **Step 2: Run and watch it fail**

`cd Backend; npm test` → `exchangeCode` is not a function with that shape,
`accounts` does not exist.

- [ ] **Step 3: Rewrite the transport**

In `instagram.graph.ts`, add above the class:

```ts
/** One account the tenant shared with the app. */
export interface InstagramAccountRef {
  id: string;
  username: string | null;
}
```

Replace `exchangeCode` (lines 73-96):

```ts
  /**
   * `GET graph.facebook.com/{v}/oauth/access_token`.
   *
   * Unified Login returns a Business Integration System User Access Token and
   * no user id: the identity is resolved separately, in `accounts()`.
   */
  async exchangeCode(input: { code: string }): Promise<{ accessToken: string }> {
    const query = new URLSearchParams({
      client_id: this.appId ?? "",
      client_secret: this.appSecret ?? "",
      code: input.code,
    });

    const payload = await this.send(`${this.base()}/oauth/access_token?${query.toString()}`, {
      method: "GET",
    });

    if (typeof payload.access_token !== "string") {
      throw new MetaShapeError("The code exchange returned no access_token.");
    }

    return { accessToken: payload.access_token };
  }
```

Replace `exchangeLongLived`, `refresh` and `me` (lines 98-122) with:

```ts
  /**
   * The Instagram accounts the tenant shared.
   *
   * A system-user token's `/me` is the business integration system user, not an
   * Instagram account, so this is the only place the identity exists.
   */
  async accounts(token: string): Promise<InstagramAccountRef[]> {
    const payload = await this.send(
      `${this.base()}/me/assigned_instagram_accounts?fields=id,username`,
      { method: "GET", headers: { authorization: `Bearer ${token}` } },
    );

    const rows = Array.isArray(payload.data) ? payload.data : [];

    return rows
      .filter(
        (row): row is Record<string, unknown> =>
          typeof row === "object" && row !== null,
      )
      .map((row) => ({
        id: String(row.id ?? ""),
        username: typeof row.username === "string" ? row.username : null,
      }))
      .filter((row) => row.id !== "");
  }
```

Delete `tokenCall` (lines 173-198).

- [ ] **Step 4: Rewrite the callback**

In `instagram.service.ts`, replace lines 187-190 and the `me` usages:

```ts
    try {
      const { accessToken } = await this.graph.exchangeCode({ code: query.code });
      const shared = await this.graph.accounts(accessToken);

      // Phase 1 is one account per workspace. A shared set of two is not an
      // error to guess at: picking one sends a tenant's messages from a profile
      // they did not choose.
      if (shared.length === 0) return home("noaccount");
      if (shared.length > 1) return home("ambiguous");

      const [chosen] = shared;

      const existing = await this.prisma.channelAccount.findUnique({
        where: { channel_externalId: { channel: "INSTAGRAM", externalId: chosen.id } },
        select: { id: true, workspaceId: true },
      });
```

The credential block becomes:

```ts
      const credential = {
        username: chosen.username,
        // Unified Login never shows a non-professional account, so the type has
        // no source. The column stays null rather than inventing a value.
        accountType: null,
        accessTokenCipher: this.box.seal(accessToken),
        // A SUAT was inspected on this deployment: `expires_at` and
        // `data_access_expires_at` are both 0. Nothing schedules a refresh.
        tokenExpiresAt: null,
        graphVersion: this.graphVersion,
        status: "CONNECTED" as const,
        statusReason: null,
      };
```

The create branch uses `externalId: chosen.id` and
`label: chosen.username`; the subscribe call becomes
`await this.graph.subscribe(chosen.id, accessToken)`.

Delete `const PERSONAL_TYPES` (line 46) and the guard at 192-194.

- [ ] **Step 5: Rewrite `check()`**

Replace the `me()` call (line 321):

```ts
      const token = this.box.open(row.instagram.accessTokenCipher);
      const shared = await this.graph.accounts(token);

      // A system-user token keeps working after the tenant stops sharing the
      // account. Only the assigned list tells the truth, so a green check that
      // skipped it would be a green check on a channel that cannot send.
      if (!shared.some((account) => account.id === row.externalId)) {
        throw new InstagramGraphError(
          "permission",
          "The Instagram account is no longer shared with this app.",
          403,
          null,
        );
      }
```

The existing `catch` turns `kind: "permission"` into `PERMISSION_MISSING` and
writes `statusReason`; no change needed there.

- [ ] **Step 6: Rewrite `profile()`**

Replace lines 431-437:

```ts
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
```

- [ ] **Step 7: Add connection tests for the two new endings**

```ts
test("a shared set of two accounts is refused rather than guessed", async () => {
  // Callback is exercised through its pure ending: assert `home` words are the
  // contract. Use the existing stub style in this file for `graph.accounts`.
  // Expected: callback resolves to a redirect ending in `?s=ambiguous` and no
  // channel_accounts row is written.
});

test("an empty assigned list ends on noaccount", async () => {
  // Expected: callback resolves to `?s=noaccount` and no row is written.
});
```

Fill these with the file's existing fake-prisma / fake-graph helpers — the
assertions, not the scaffolding, are the contract:
`url.endsWith("?s=ambiguous")`, `url.endsWith("?s=noaccount")`,
`prisma.channelAccount.create` not called.

- [ ] **Step 8: Run the gate**

`cd Backend; npm run typecheck; npm test; npm run build` → green.

- [ ] **Step 9: Commit**

`git commit -m "feat(instagram): exchange the code on the Facebook graph and resolve identity from assigned accounts"`

---

### Phase 3 — Delete the refresh path

#### Task 3.1: No token expires, so nothing refreshes it

**Files:** delete `Backend/src/instagram/instagram.runner.ts` and
`instagram.runner.test.ts`; modify `instagram.jobs.ts`, `instagram.module.ts`,
`config/env.ts`, `config/env.test.ts`

- [ ] **Step 1: Remove the scheduler from the module**

`instagram.module.ts`: delete the `InstagramRunner` import (line 15) and its
provider entry (line 53).

- [ ] **Step 2: Remove the job branch**

`instagram.jobs.ts`: delete lines 30-33 (`TOKEN_REFRESH` branch) and the whole
`refreshToken` method (lines 40-77), including the imports it alone used
(`SecretBox` is also used elsewhere in the file — check before deleting the
import; `InstagramGraph` likewise). Compile is the arbiter.

- [ ] **Step 3: Delete the files**

```
git rm Backend/src/instagram/instagram.runner.ts
git rm Backend/src/instagram/instagram.runner.test.ts
```

- [ ] **Step 4: Remove the env key and its assertion**

`env.ts`: delete `INSTAGRAM_TOKEN_REFRESH_DAYS` (lines 264-265).
`env.test.ts`: delete the line `assert.equal(parsed.INSTAGRAM_TOKEN_REFRESH_DAYS, 7);`

- [ ] **Step 5: Prove no caller remains**

`grep -r "TOKEN_REFRESH" Backend/src` → only the Prisma enum in
`schema.prisma` (kept per D-2) and nothing in `src`.

- [ ] **Step 6: Run the gate**

`cd Backend; npm run typecheck; npm test; npm run build` → green, with the
runner's tests gone.

- [ ] **Step 7: Commit**

`git commit -m "refactor(instagram): delete the token refresh scheduler — the SUAT does not expire"`

---

### Phase 4 — Frontend contract

#### Task 4.1: The screen reflects the new shape

**Files:** `frontend/src/features/instagram/api.ts`,
`frontend/src/features/instagram/components/connection-card.tsx`

- [ ] **Step 1: Extend the payload**

`api.ts`, inside `ConfigPayload`:

```ts
  appId: string | null;
  appSecretSet: boolean;
  /** Present once Unified Login is configured; the screen names it when absent. */
  configId: string | null;
```

- [ ] **Step 2: Name the missing variable**

In `DetailsBody`'s `missing` array, after the secret line:

```tsx
        config.configId ? null : "INSTAGRAM_CONFIG_ID",
```

- [ ] **Step 3: Replace the words**

In `WORDS`, delete the `personal` entry (lines 50-55) and add:

```tsx
  noaccount: {
    tone: "info",
    title: "No Instagram account was shared",
    description:
      "Connect again and select your account in Meta's window.",
  },
  ambiguous: {
    tone: "info",
    title: "More than one account was shared",
    description:
      "This version connects one Instagram account per workspace. Connect again and share a single account.",
  },
```

- [ ] **Step 4: Remove the facts that no longer exist**

Delete the four `<Fact label="Token expires" … />` lines (560, 618, 676, 846)
and the one `<Fact label="Account type" … />` line (617). Do not replace them
with `—`: an empty row reads as a value that failed to load.

- [ ] **Step 5: Run the gate**

`cd frontend; npx tsc --noEmit; npm run lint; npm run build` → green, and
`/workspace/instagram` still in the route list.

- [ ] **Step 6: Commit**

`git commit -m "feat(instagram): show the configuration state and the new connection outcomes"`

---

### Phase 5 — Verification and rollout

#### Task 5.1: Automated gates

- [x] `cd Backend; npm run typecheck; npm test; npm run build`
- [x] `cd frontend; npx tsc --noEmit; npm run lint; npm run build`
- [x] Record the exact test count. The pre-change baseline was **734 passing**;
      the runner's tests are removed and the new graph/connection tests added, so
      the number will differ. **Record what it is; do not predict it.**
      Recorded 2026-11-30: **738 passing, 0 failing** (runner suite removed, two
      connection endings and one accounts test added).
- [x] Confirm the WhatsApp suites are untouched and green:
      `whatsapp-webhook.account`, `whatsapp-webhook.sync`, `whatsapp.service.embedded`,
      `whatsapp.soft-disconnect`, `coexistence`, `coexistence.starter`,
      `meta-graph.sync`, `account-events`. They share `env.ts` and
      `InstagramGraph` (through `InboxModule`) and nothing else in this change.
      Ran them alone the same day: **77 passing, 0 failing**.
- [x] Confirm `inbox.*` suites are green — they construct `InstagramGraph`.
      Included in the 77 above.

#### Task 5.2: Render configuration

- [ ] Add `INSTAGRAM_CONFIG_ID=1491630586492240`
- [ ] Set `FACEBOOK_APP_SECRET` to the Meta app secret
- [ ] Set `INSTAGRAM_GRAPH_BASE_URL=https://graph.facebook.com` **or** unset it
      (the code default is now correct; an explicit `graph.instagram.com` from an
      earlier deploy would override it)
- [ ] Remove `INSTAGRAM_TOKEN_REFRESH_DAYS` (harmless if left, ignored by the
      schema)
- [ ] Deploy. `ConfigService` snapshots at boot, so a redeploy is required for
      any env change to take effect.

#### Task 5.3: Live acceptance — the only proof that matters

- [ ] `GET /api/v1/instagram/config` → `enabled: true`, `appSecretSet: true`,
      `configId` present.
- [ ] Click **Continue with Instagram** → the Facebook dialog shows the
      Instagram login option → select `@aotms_ai` and the single Instagram
      account → land on `/workspace/instagram?s=connected`.
- [ ] Row check: `external_id = 17841456254587340`, `token_expires_at IS NULL`,
      `account_type IS NULL`, `webhook_subscribed_at` set.
- [ ] **Send a real DM to `@aotms_ai`** and confirm a row in `instagram_events`
      with `field = 'messages'`. **This is the release gate for §6.1.**
- [ ] Send a comment on one of the account's posts and confirm a `comments`
      event (queued as a `COMMENT` job and logged as untouched — that is the
      expected phase-1 behaviour).
- [ ] Confirm the automation replies in the DM thread.
- [ ] WhatsApp smoke: connect/reconnect, send and receive one message.

#### Task 5.4: Rollback

Revert the release commit and redeploy. There is no migration to undo and no
data to repair. The one caveat: a tenant connected under Unified Login must
reconnect if the release is rolled back, because the previous code cannot use a
SUAT.

---

## 10. Task order and dependencies

| Order | Task | Depends on | Independently reviewable |
|---|---|---|---|
| 1 | 1.1 env schema | — | yes |
| 2 | 1.2 consent URL + config | 1.1 | yes |
| 3 | 2.1 onboarding pipeline | 1.2, D-1 | yes |
| 4 | 3.1 delete refresh | 1.1 | yes |
| 5 | 4.1 frontend | 1.2 (payload), 2.1 (words) | yes |
| 6 | 5.x verification | 1–5 | — |

Phases 1–4 ship as **one release**. Splitting them for review is a workflow
choice, not a deployment option: a consent screen that works while messaging
still points at `graph.instagram.com` is a channel that connects and then fails
to send.

---

## 11. Summary

**Design in one paragraph.** Consent moves to the Facebook Login for Business
dialog driven by `config_id`; the code is exchanged on
`graph.facebook.com/v23.0/oauth/access_token` for a non-expiring system-user
token; identity comes from `/me/assigned_instagram_accounts`; all traffic moves
to `graph.facebook.com`; the 60-day refresh scheduler is deleted because there is
nothing to refresh. Tenant isolation, `SecretBox` storage, the takeover guard and
the webhook pipeline are untouched. No database migration is required.

**Implementation in five phases.** (0) Dashboard: trim scopes, confirm the
redirect URL, decide D-1. (1) Add `INSTAGRAM_CONFIG_ID` and rebuild the consent
URL. (2) Rewrite the exchange, identity lookup, callback, `check()` and
`profile()` in one atomic task. (3) Delete the runner, the `TOKEN_REFRESH`
handler and the refresh env key. (4) Point the screen at the new payload and
retire two facts that no longer exist. (5) Gates, Render, and the live DM test
that is the only real proof.

**One thing must be true before this ships to a tenant:** a DM sent to a
connected account must produce a `messages` webhook. Everything else is
verifiable in CI; that one is not.
