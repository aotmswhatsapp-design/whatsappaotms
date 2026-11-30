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

test("the code exchange is a GET against the Facebook graph host", async () => {
  const calls = stub(200, { access_token: "suat", token_type: "bearer" });

  const result = await graph().exchangeCode({ code: "the-code" });

  const url = new URL(calls[0].url);

  assert.equal(url.origin + url.pathname, "https://graph.test/v23.0/oauth/access_token");
  assert.equal(url.searchParams.get("client_id"), "1234567890");
  assert.equal(url.searchParams.get("client_secret"), "secret-value");
  assert.equal(url.searchParams.get("code"), "the-code");
  // Neither belongs to the Unified Login exchange: the redirect is bound
  // during consent, and there is no grant type.
  assert.equal(url.searchParams.get("redirect_uri"), null);
  assert.equal(url.searchParams.get("grant_type"), null);
  assert.equal(calls[0].init.method, "GET");
  assert.deepEqual(result, { accessToken: "suat" });
});

test("assigned accounts are flattened and rows without an id are dropped", async () => {
  const calls = stub(200, {
    data: [
      { id: "17841456254587340", username: "aotms_ai" },
      { username: "no-id" },
      { id: "", username: "blank" },
    ],
    paging: { cursors: { before: "b", after: "a" } },
  });

  const accounts = await graph().accounts("a-suat");

  assert.equal(
    calls[0].url,
    "https://graph.test/v23.0/me/assigned_instagram_accounts?fields=id,username",
  );
  assert.equal(
    (calls[0].init.headers as Record<string, string>).authorization,
    "Bearer a-suat",
  );
  assert.deepEqual(accounts, [{ id: "17841456254587340", username: "aotms_ai" }]);
});