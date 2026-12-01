import type { Prisma } from "@prisma/client";

/**
 * The queue's pages, and where one ends.
 *
 * The list is newest-activity-first on a pair — `lastMessageAt`, then `id` —
 * because a timestamp is not unique: two threads can share a millisecond, and
 * an archive imported in one go can share a lot of them. Carrying both halves
 * is what keeps a page boundary that falls between two such rows from
 * repeating a row or stepping over one.
 *
 * Keyset, not `skip`. A chat that receives a message moves to the top while
 * the agent is still reading, and an offset would then shift every later page
 * down by one, handing back a row they already have. Comparing against the row
 * itself makes "page two" mean the same thing no matter what arrived in the
 * meantime.
 */

/** The position a page stopped at, in the order the list is built. */
export interface PageAnchor {
  at: Date;
  id: string;
}

/**
 * The cursor for one page's last row.
 *
 * Opaque on purpose: the client hands it back untouched, so the order can
 * change here without an older bundle having to understand the new shape.
 */
export function pageCursor(at: Date, id: string): string {
  return Buffer.from(`${at.toISOString()}|${id}`, "utf8").toString("base64url");
}

/**
 * The anchor a cursor names, or null when it did not come from `pageCursor`.
 *
 * A cursor is user input like any query string, so a malformed one is refused
 * rather than quietly read as "the first page" — that would look, on screen,
 * like the list jumping back to the top.
 */
export function pageAnchor(cursor: string): PageAnchor | null {
  const text = Buffer.from(cursor, "base64url").toString("utf8");

  // `lastIndexOf`: the id is a uuid and never holds a pipe, so the last one
  // is the separator even if an earlier decoder left rubbish in front of it.
  const split = text.lastIndexOf("|");

  if (split < 0) return null;

  const at = new Date(text.slice(0, split));
  const id = text.slice(split + 1);

  if (Number.isNaN(at.getTime()) || id.length === 0) return null;

  return { at, id };
}

/**
 * Everything strictly older than `anchor`, as one `where` clause.
 *
 * Callers add it to the list's `AND` rather than its `OR`: the search already
 * owns the top-level `OR`, and a cursor that replaced it would silently widen
 * a narrowed queue back out to the whole workspace.
 */
export function afterAnchor(anchor: PageAnchor): Prisma.ConversationWhereInput {
  return {
    OR: [
      { lastMessageAt: { lt: anchor.at } },
      { lastMessageAt: anchor.at, id: { lt: anchor.id } },
    ],
  };
}
