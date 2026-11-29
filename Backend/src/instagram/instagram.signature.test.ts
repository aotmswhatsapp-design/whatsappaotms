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