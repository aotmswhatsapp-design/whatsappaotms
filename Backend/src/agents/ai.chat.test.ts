import assert from "node:assert/strict";
import { test } from "node:test";

import { ChatModel } from "./ai.chat";

const OPENAI_KEY = "sk-test-openai-key-0123456789";
const ROUTED_KEY = "sk-or-v1-test-key-0123456789";

/** Just the one method this class reads from ConfigService. */
const config = (values: Record<string, unknown>) =>
  ({
    get: (key: string) => values[key],
  }) as never;

/** A deployment whose key is OpenAI's. */
const openai = (values: Record<string, unknown> = {}) =>
  new ChatModel(config({ OPENAI_API_KEY: OPENAI_KEY, ...values }));

/** A deployment whose only key is the router's. */
const routed = (values: Record<string, unknown> = {}) =>
  new ChatModel(config({ OPEN_ROUTER_API_KEY: ROUTED_KEY, ...values }));

/** Swap `fetch` for the length of one test, and put it back however it ends. */
async function withFetch<T>(
  fake: (input: unknown, init?: RequestInit) => Promise<Response>,
  run: () => Promise<T>,
): Promise<T> {
  const original = globalThis.fetch;

  globalThis.fetch = fake as typeof fetch;

  try {
    return await run();
  } finally {
    globalThis.fetch = original;
  }
}

const answer = (body: unknown, status = 200): Response =>
  ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  }) as Response;

const reply = { choices: [{ message: { content: "  Dosa is 80.  " } }] };

test("no key is an outcome, not an error, and nothing is called", async () => {
  let called = false;

  await withFetch(
    async () => {
      called = true;
      return answer(reply);
    },
    async () => {
      const ai = new ChatModel(config({}));

      const outcome = await ai.chat({
        messages: [{ role: "user", content: "hi" }],
      });

      assert.equal(ai.configured, false);
      assert.equal(ai.vendor, null);
      assert.equal(outcome.ok, false);
      if (outcome.ok) return;

      assert.equal(outcome.reason, "not-configured");
    },
  );

  assert.equal(called, false);
});

test("the first choice's text is the answer, trimmed", async () => {
  await withFetch(
    async () => answer(reply),
    async () => {
      const outcome = await openai().chat({
        messages: [{ role: "user", content: "how much is a dosa?" }],
      });

      assert.ok(outcome.ok);
      if (!outcome.ok) return;

      assert.equal(outcome.text, "Dosa is 80.");
    },
  );
});

test("OpenAI is the vendor whenever its key is set, and it is called there", async () => {
  const urls: string[] = [];

  await withFetch(
    async (input) => {
      urls.push(String(input));
      return answer(reply);
    },
    async () => {
      const ai = openai({ OPEN_ROUTER_API_KEY: ROUTED_KEY });

      assert.equal(ai.vendor, "openai");

      await ai.chat({ messages: [] });
    },
  );

  // Both keys are present; the router must not be the one answering.
  assert.deepEqual(urls, ["https://api.openai.com/v1/chat/completions"]);
});

test("an OpenAI deployment sends a bare id and replaces a router id", async () => {
  const seen: { model?: string }[] = [];

  await withFetch(
    async (_input, init) => {
      seen.push(JSON.parse(String(init?.body)) as { model?: string });
      return answer(reply);
    },
    async () => {
      const ai = openai({ OPENAI_MODEL: "gpt-4.1" });

      await ai.chat({ messages: [], model: "gpt-4o-mini" });
      // A router id this deployment cannot serve: replaced rather than sent,
      // because a 404 there costs a reply that has already spent its latency.
      await ai.chat({ messages: [], model: "openai/gpt-4o" });
      await ai.chat({ messages: [], model: null });
    },
  );

  assert.deepEqual(
    seen.map((row) => row.model),
    ["gpt-4o-mini", "gpt-4.1", "gpt-4.1"],
  );
});

test("a router deployment sends a routed id and replaces a bare one", async () => {
  const seen: { model?: string }[] = [];

  await withFetch(
    async (_input, init) => {
      seen.push(JSON.parse(String(init?.body)) as { model?: string });
      return answer(reply);
    },
    async () => {
      const ai = routed({ OPENROUTER_MODEL: "openai/gpt-4o" });

      // The database's own default is not a router id, so it is replaced
      // rather than sent.
      await ai.chat({ messages: [], model: "gpt-5.4-mini" });
      await ai.chat({ messages: [], model: "anthropic/claude-3.5-sonnet" });
      await ai.chat({ messages: [], model: null });
    },
  );

  assert.deepEqual(
    seen.map((row) => row.model),
    ["openai/gpt-4o", "anthropic/claude-3.5-sonnet", "openai/gpt-4o"],
  );
});

test("a call that never answers is a timeout, not a crash", async () => {
  await withFetch(
    async () => {
      throw Object.assign(new Error("timed out"), { name: "TimeoutError" });
    },
    async () => {
      const outcome = await openai().chat({ messages: [] });

      assert.equal(outcome.ok, false);
      if (outcome.ok) return;

      assert.equal(outcome.reason, "timeout");
      assert.match(outcome.detail, /OpenAI/);
    },
  );
});

test("a refusal keeps the vendor's own sentence", async () => {
  await withFetch(
    async () => answer({ error: { message: "Insufficient quota" } }, 429),
    async () => {
      const outcome = await openai().chat({ messages: [] });

      assert.equal(outcome.ok, false);
      if (outcome.ok) return;

      // "402" and "429" are one status line apart and a different fix each.
      assert.equal(outcome.reason, "refused");
      assert.match(outcome.detail, /OpenAI answered 429/);
      assert.match(outcome.detail, /Insufficient quota/);
    },
  );
});

test("an empty choice is empty, so the caller falls back", async () => {
  await withFetch(
    async () => answer({ choices: [{ message: { content: "   " } }] }),
    async () => {
      const outcome = await openai().chat({ messages: [] });

      assert.equal(outcome.ok, false);
      if (outcome.ok) return;

      assert.equal(outcome.reason, "empty");
    },
  );
});

test("attribution headers travel only to the router", async () => {
  const headers: Record<string, string>[] = [];

  await withFetch(
    async (_input, init) => {
      headers.push(init?.headers as Record<string, string>);
      return answer(reply);
    },
    async () => {
      await routed().chat({ messages: [] });
      await routed({ OPENROUTER_SITE_URL: "https://aotms.test" }).chat({
        messages: [],
      });
      await openai().chat({ messages: [] });
    },
  );

  assert.equal(headers[0]?.["authorization"], `Bearer ${ROUTED_KEY}`);
  assert.equal(headers[0]?.["X-Title"], "AOTMS");
  assert.equal(headers[0]?.["HTTP-Referer"], undefined);
  assert.equal(headers[1]?.["HTTP-Referer"], "https://aotms.test");

  // OpenAI reads none of these, so none are sent there.
  assert.equal(headers[2]?.["authorization"], `Bearer ${OPENAI_KEY}`);
  assert.equal(headers[2]?.["X-Title"], undefined);
  assert.equal(headers[2]?.["HTTP-Referer"], undefined);
});
