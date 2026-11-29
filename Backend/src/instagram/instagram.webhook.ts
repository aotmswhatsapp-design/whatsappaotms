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