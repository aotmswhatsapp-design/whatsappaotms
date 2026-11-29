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
// arrives.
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