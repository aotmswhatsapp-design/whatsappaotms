import assert from "node:assert/strict";
import { test } from "node:test";

import { InstagramService, connectionStateOf, stageOf } from "./instagram.service";
import { signState } from "./instagram.oauth";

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

/** Only the reads `config()` makes; everything else is out of scope here. */
function serviceWith(values: Record<string, string>) {
  const env = {
    get: (key: string) => values[key],
    getOrThrow: (key: string) => {
      const value = values[key];
      if (value === undefined) throw new Error(`${key} is not set`);
      return value;
    },
  };

  return new InstagramService(
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    env as never,
  );
}

const DEPLOYMENT = {
  WHATSAPP_ENCRYPTION_KEY: "k".repeat(32),
  INSTAGRAM_APP_ID: "1234567890",
  INSTAGRAM_OAUTH_REDIRECT_URL:
    "https://api.example.test/api/v1/instagram/callback",
};

test("an app id and a redirect URI without the secret do not enable the button", () => {
  const config = serviceWith(DEPLOYMENT).config();

  // Without the secret the code exchange cannot sign, so every consent would
  // end on `?s=failed` — Meta apparently refusing rather than a value unset.
  assert.equal(config.enabled, false);
  assert.equal(config.appSecretSet, false);
});

test("an id, a secret and a redirect URI without the configuration do not enable it", () => {
  const config = serviceWith({
    ...DEPLOYMENT,
    INSTAGRAM_APP_SECRET: "s".repeat(32),
  }).config();

  // Without `config_id` the dialog cannot say which permissions to ask for, so
  // the button would open a screen Meta refuses.
  assert.equal(config.enabled, false);
  assert.equal(config.configId, null);
});

test("the four values together enable it", () => {
  const config = serviceWith({
    ...DEPLOYMENT,
    INSTAGRAM_APP_SECRET: "s".repeat(32),
    INSTAGRAM_CONFIG_ID: "1491630586492240",
  }).config();

  assert.equal(config.enabled, true);
  assert.equal(config.appSecretSet, true);
  assert.equal(config.configId, "1491630586492240");
});

const CALLBACK_DEPLOYMENT = {
  ...DEPLOYMENT,
  CORS_ORIGINS: "https://app.example.test",
};

function signedState(): string {
  return signState(
    {
      workspaceId: "11111111-1111-1111-1111-111111111111",
      userId: "22222222-2222-2222-2222-222222222222",
      nonce: "n-1",
      ts: Date.now(),
    },
    DEPLOYMENT.WHATSAPP_ENCRYPTION_KEY,
  );
}

/** Both endings under test return before Prisma is touched, so it is a dummy. */
function callbackService(
  accounts: { id: string; username: string | null }[],
  values: Record<string, string>,
) {
  const env = {
    get: (key: string) => values[key],
    getOrThrow: (key: string) => {
      const value = values[key];
      if (value === undefined) throw new Error(`${key} is not set`);
      return value;
    },
  };

  const graph = {
    exchangeCode: async () => ({ accessToken: "suat" }),
    accounts: async () => accounts,
  };

  return new InstagramService(
    {} as never,
    {} as never,
    graph as never,
    {} as never,
    {} as never,
    {} as never,
    env as never,
  );
}

test("an empty assigned list ends on noaccount", async () => {
  const ending = await callbackService([], CALLBACK_DEPLOYMENT).callback({
    code: "the-code",
    state: signedState(),
  });

  assert.equal(
    ending,
    "https://app.example.test/workspace/instagram?s=noaccount",
  );
});

test("a shared set of two accounts is refused rather than guessed", async () => {
  const ending = await callbackService(
    [
      { id: "17841400000000001", username: "one" },
      { id: "17841400000000002", username: "two" },
    ],
    CALLBACK_DEPLOYMENT,
  ).callback({ code: "the-code", state: signedState() });

  // Picking one would send a tenant's messages from a profile they did not
  // choose, so the screen asks them to share a single account.
  assert.equal(
    ending,
    "https://app.example.test/workspace/instagram?s=ambiguous",
  );
});