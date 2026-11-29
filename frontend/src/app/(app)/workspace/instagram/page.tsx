import { Suspense } from "react";
import type { Metadata } from "next";

import { PageHeader } from "@/components/workspace/page-header";
import { getNavItem } from "@/config/workspace-nav";
import { InstagramPanel } from "@/features/instagram/components/instagram-panel";
import { fetchAccessRole } from "@/lib/api/server-access";

const nav = getNavItem("/workspace/instagram");

export const metadata: Metadata = { title: nav.title };

/**
 * The connection is the workspace's, so the wizard is the owner's alone. The
 * role is read on the server and passed down, exactly as the WhatsApp page does
 * it: the decision is made before a single element is serialised.
 *
 * The panel reads `?s=` — the one word the OAuth callback redirects with — and
 * `useSearchParams` needs a boundary of its own under `cacheComponents`.
 */
export default async function InstagramPage() {
  const role = await fetchAccessRole();

  return (
    <div className="space-y-6">
      <PageHeader
        description="Connect your Instagram professional account through Meta. Comments and messages are answered by the same agent and land in the same Inbox."
        eyebrow={nav.group}
        title={nav.title}
      />

      <Suspense fallback={null}>
        <InstagramPanel role={role} />
      </Suspense>
    </div>
  );
}