import assert from "node:assert/strict";
import { test } from "node:test";

import { InstagramService, connectionStateOf, stageOf } from "./instagram.service";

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

test("the three values together enable it", () => {
  const config = serviceWith({
    ...DEPLOYMENT,
    INSTAGRAM_APP_SECRET: "s".repeat(32),
  }).config();

  assert.equal(config.enabled, true);
  assert.equal(config.appSecretSet, true);
});