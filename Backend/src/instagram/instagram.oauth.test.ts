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