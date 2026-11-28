"use client";

import * as React from "react";
import Link from "next/link";
import { ArrowRight, CircleAlert, CircleCheck, LoaderCircle } from "lucide-react";

import { Button } from "@/components/ui/button";
import { signOutTo } from "@/features/auth/actions";

import {
  acceptInvitation,
  ApiError,
  fetchTeam,
  fetchWorkspaceRemoval,
  removeWorkspace,
  type WorkspaceContents,
  type WorkspaceRemoval,
} from "../api";

type State =
  | { kind: "joining" }
  | {
      kind: "joined";
      joined: boolean;
      /** The workspace the invitation named, which is the one worth landing in. */
      joinedId: string;
      /** True when the app will open a different workspace than that one. */
      elsewhere: boolean;
      /** The workspace that opens instead, as the remove panel needs it. */
      shadow: WorkspaceRemoval | null;
    }
  | { kind: "removed"; name: string; nowPrimary: boolean }
  | { kind: "failed"; message: string; code?: string };

/**
 * Accepts the link on arrival: the invitation is the intent, so a second
 * "Join" button would only ask the visitor to confirm what clicking already
 * said.
 *
 * The accept call is sent once per mount — the API marks the invitation used,
 * so a duplicate would report a link that has just worked as invalid.
 *
 * `signedInAs` is shown when the address is the reason it failed. A typo in the
 * invited address is invisible from this screen otherwise: the visitor believes
 * they are the person named, and "sign in with the address it was sent to"
 * names an address they cannot see.
 */
export function JoinView({
  token,
  signedInAs,
}: {
  token: string;
  signedInAs?: string | null;
}) {
  const [state, setState] = React.useState<State>({ kind: "joining" });
  const [attempt, setAttempt] = React.useState(0);
  const started = React.useRef(false);

  React.useEffect(() => {
    if (started.current) return;
    started.current = true;

    let active = true;

    acceptInvitation(token)
      .then(async (result) => {
        // An account that has opened the app before already owns a workspace,
        // and `primaryFor` pins to the oldest membership — so joining is not
        // the same as landing there. Read back which one the app will open and
        // say so rather than let the attempt look like it failed.
        const team = await fetchTeam().catch(() => null);

        if (!active) return;

        const elsewhere = team !== null && team.id !== result.workspaceId;

        // A second read only when there is something to offer. The preview is
        // what decides whether the remove control appears at all, so a button
        // that could not work is never drawn.
        const shadow =
          elsewhere && team
            ? await fetchWorkspaceRemoval(team.id).catch(() => null)
            : null;

        if (!active) return;

        setState({
          kind: "joined",
          joined: result.joined,
          joinedId: result.workspaceId,
          elsewhere,
          shadow,
        });
      })
      .catch((caught: unknown) => {
        if (!active) return;
        setState({
          kind: "failed",
          message:
            caught instanceof ApiError
              ? caught.message
              : "The invitation could not be accepted.",
          code: caught instanceof ApiError ? caught.code : undefined,
        });
      });

    return () => {
      active = false;
    };
  }, [token, attempt]);

  if (state.kind === "joining") {
    return (
      <div className="flex items-center gap-3 rounded-xl border border-border bg-card p-5">
        <LoaderCircle
          aria-hidden="true"
          className="size-5 shrink-0 animate-spin text-brand"
        />
        <div>
          <p className="text-sm font-semibold text-foreground">
            Joining the team…
          </p>
          <p className="mt-1 text-[13px] text-muted-foreground">
            Checking the invitation against your signed-in address.
          </p>
        </div>
      </div>
    );
  }

  if (state.kind === "failed") {
    // The invitation is tied to one address, so "sign in with the address it
    // was sent to" is only actionable if the visitor can see which address they
    // are on and switch accounts without losing the token.
    const wrongAccount = state.code === "INVITE_EMAIL";

    return (
      <div className="rounded-xl border border-border bg-card p-5">
        <div className="flex items-start gap-3">
          <span className="grid size-9 shrink-0 place-items-center rounded-lg bg-destructive/10 text-destructive">
            <CircleAlert aria-hidden="true" className="size-4" />
          </span>
          <div className="min-w-0">
            <h2 className="text-sm font-semibold text-foreground">
              This invitation could not be used
            </h2>
            <p className="mt-1 text-[13px] leading-relaxed text-muted-foreground">
              {state.message}
            </p>
            {wrongAccount && signedInAs ? (
              <p className="mt-2 text-[13px] leading-relaxed text-muted-foreground">
                You are signed in as{" "}
                <span className="font-medium text-foreground">
                  {signedInAs}
                </span>
                . Ask the owner to check the address they invited for a typing
                mistake, then sign in with the invited address and open this
                link again.
              </p>
            ) : (
              <p className="mt-2 text-[13px] leading-relaxed text-muted-foreground">
                An invitation only works for the address it was sent to, so sign
                in with that address and open the link again.
              </p>
            )}
          </div>
        </div>

        <div className="mt-4 flex flex-wrap gap-2">
          {wrongAccount ? (
            // Retrying would send the same request as the same person and fail
            // the same way; the only move is to come back as someone else.
            <form action={signOutTo}>
              <input
                type="hidden"
                name="next"
                value={`/workspace/join?token=${encodeURIComponent(token)}`}
              />
              <Button type="submit">Sign in with another account</Button>
            </form>
          ) : (
            <Button
              onClick={() => {
                started.current = false;
                setState({ kind: "joining" });
                setAttempt((n) => n + 1);
              }}
              variant="outline"
            >
              Try again
            </Button>
          )}
          <Button asChild variant="ghost">
            <Link href="/workspace">Open my workspace</Link>
          </Button>
        </div>
      </div>
    );
  }

  if (state.kind === "removed") {
    return (
      <div className="rounded-xl border border-border bg-card p-5">
        <div className="flex items-start gap-3">
          <span className="grid size-9 shrink-0 place-items-center rounded-lg bg-lime-soft text-lime">
            <CircleCheck aria-hidden="true" className="size-4" />
          </span>
          <div className="min-w-0">
            <h2 className="text-sm font-semibold text-foreground">
              Removed “{state.name}”
            </h2>
            <p className="mt-1 text-[13px] leading-relaxed text-muted-foreground">
              {state.nowPrimary
                ? "That workspace and everything inside it are gone. The team you joined is now the workspace that opens."
                : "That workspace and everything inside it are gone, but another workspace on this account is still older than the team, so it may open first."}
            </p>
          </div>
        </div>

        <div className="mt-4 flex flex-wrap gap-2">
          <Button asChild>
            <Link href="/workspace/inbox">
              Open the inbox
              <ArrowRight aria-hidden="true" />
            </Link>
          </Button>
          <Button asChild variant="ghost">
            <Link href="/workspace/team">See the team</Link>
          </Button>
        </div>
      </div>
    );
  }

  return (
    <div className="rounded-xl border border-border bg-card p-5">
      <div className="flex items-start gap-3">
        <span className="grid size-9 shrink-0 place-items-center rounded-lg bg-lime-soft text-lime">
          <CircleCheck aria-hidden="true" className="size-4" />
        </span>
        <div className="min-w-0">
          <h2 className="text-sm font-semibold text-foreground">
            {state.joined ? "You are on the team" : "You were already on the team"}
          </h2>
          <p className="mt-1 text-[13px] leading-relaxed text-muted-foreground">
            {state.joined
              ? "The workspace is shared with your account now. Conversations assigned to you, campaigns and the inbox are all in the sidebar."
              : "This invitation had already been accepted, so nothing changed. Your role is the one the owner set."}
          </p>
        </div>
      </div>

      {state.elsewhere ? (
        <div className="mt-4 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2.5">
          <p className="text-[13px] leading-relaxed text-foreground">
            You joined, but this account already belongs to a workspace of its
            own, and the app opens the oldest one. There is no workspace
            switcher yet, so the team you just joined may not be the one you
            land in.
          </p>

          {state.shadow ? (
            <RemoveShadowPanel
              joinedId={state.joinedId}
              onRemoved={(name, nowPrimary) =>
                setState({ kind: "removed", name, nowPrimary })
              }
              removal={state.shadow}
            />
          ) : null}
        </div>
      ) : null}

      <div className="mt-4 flex flex-wrap gap-2">
        <Button asChild>
          <Link href="/workspace/inbox">
            Open the inbox
            <ArrowRight aria-hidden="true" />
          </Link>
        </Button>
        <Button asChild variant="ghost">
          <Link href="/workspace/team">See the team</Link>
        </Button>
      </div>
    </div>
  );
}

/**
 * The workspace that shadows the team just joined, and the one action that
 * makes the team reachable: delete it.
 *
 * A delete, not a leave. Taking the membership away would leave the workspace
 * stranded — still owned by this account, reachable by nobody — so the row
 * goes instead, and everything hanging off it goes with it.
 *
 * Two clicks are deliberate. The first names the workspace and what is inside
 * it; the second is the one that destroys it.
 */
function RemoveShadowPanel({
  joinedId,
  removal,
  onRemoved,
}: {
  joinedId: string;
  removal: WorkspaceRemoval;
  onRemoved: (name: string, nowPrimary: boolean) => void;
}) {
  const [armed, setArmed] = React.useState(false);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  if (!removal.removable) {
    return (
      <p className="mt-2 text-[12.5px] leading-relaxed text-muted-foreground">
        {removal.reason}
      </p>
    );
  }

  async function remove() {
    if (busy) return;

    setBusy(true);
    setError(null);

    try {
      await removeWorkspace(removal.id);

      // Read back which workspace opens now. With more than two memberships
      // the team may still not be the oldest, and this screen must not
      // promise something it has not checked.
      const team = await fetchTeam().catch(() => null);

      onRemoved(removal.name, team !== null && team.id === joinedId);
    } catch (caught) {
      setError(
        caught instanceof ApiError
          ? caught.message
          : "The workspace could not be removed.",
      );
      setArmed(false);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="mt-3 rounded-lg border border-border bg-card/70 p-3">
      <p className="text-[12.5px] font-semibold text-foreground">
        “{removal.name}” is the workspace that opens today.
      </p>
      <p className="mt-1 text-[12.5px] leading-relaxed text-muted-foreground">
        {contentsSentence(removal.contents)} Removing it is permanent and
        cannot be undone.
      </p>

      {error ? (
        <p className="mt-2 text-[12.5px] leading-relaxed text-destructive">
          {error}
        </p>
      ) : null}

      {armed ? (
        <div className="mt-2.5 flex flex-wrap items-center gap-2">
          <Button
            disabled={busy}
            onClick={() => void remove()}
            size="sm"
            variant="destructive"
          >
            {busy ? (
              <LoaderCircle className="animate-spin" aria-hidden="true" />
            ) : null}
            Permanently remove “{removal.name}”
          </Button>
          <Button
            disabled={busy}
            onClick={() => setArmed(false)}
            size="sm"
            variant="ghost"
          >
            Keep it
          </Button>
        </div>
      ) : (
        <Button
          className="mt-2.5"
          onClick={() => setArmed(true)}
          size="sm"
          variant="outline"
        >
          Remove “{removal.name}”
        </Button>
      )}
    </div>
  );
}

/**
 * What the delete takes with it, in the words the panel shows.
 *
 * Empty is said plainly rather than as a row of zeroes: that is the case this
 * screen exists for, and it should read as safe.
 */
function contentsSentence(contents: WorkspaceContents): string {
  const parts: string[] = [];
  const add = (count: number, one: string, many: string) => {
    if (count > 0) parts.push(`${count} ${count === 1 ? one : many}`);
  };

  add(contents.numbers, "WhatsApp number", "WhatsApp numbers");
  add(contents.contacts, "contact", "contacts");
  add(contents.conversations, "conversation", "conversations");
  add(contents.messages, "message", "messages");
  add(contents.templates, "template", "templates");
  add(contents.campaigns, "campaign", "campaigns");
  add(contents.agents, "agent", "agents");

  if (parts.length === 0) {
    return "That workspace is empty, so only the workspace itself goes.";
  }

  return `That workspace holds ${joinWords(parts)} — all of it goes.`;
}

function joinWords(parts: string[]): string {
  if (parts.length === 1) return parts[0];

  return `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}`;
}
