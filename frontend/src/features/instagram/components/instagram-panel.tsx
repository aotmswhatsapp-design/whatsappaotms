"use client";

import { ModuleUnavailable, useModule } from "@/components/workspace/access-provider";
import type { AccessRole } from "@/lib/access/api";

import { ConnectionCard } from "./connection-card";

/**
 * The Instagram screen, decided exactly like the WhatsApp one: the owner gets
 * the connect flow, everybody else gets the read-only card.
 *
 * The role arrives from the page, read on the server, so a member's document
 * never carries the wizard — there is nothing to mount and then hide.
 */
export function InstagramPanel({ role }: { role: AccessRole | null }) {
  const allowed = useModule("instagram");

  if (!allowed) return <ModuleUnavailable module="instagram" />;

  return <ConnectionCard canManage={role === "OWNER"} role={role} />;
}