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