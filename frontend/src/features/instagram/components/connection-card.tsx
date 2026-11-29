"use client";

import * as React from "react";
import { useSearchParams } from "next/navigation";
import { Camera, Lock, ShieldCheck } from "lucide-react";

import { StatusDot, type StatusDotTone } from "@/components/ui/status-dot";
import { Button } from "@/components/ui/button";
import { useToast } from "@/components/ui/toast";
import { CopyField } from "@/components/workspace/copy-field";
import type { AccessRole } from "@/lib/access/api";

import {
  ApiError,
  check,
  disconnect,
  fetchConfig,
  fetchConnection,
  fetchQueue,
  fetchStatus,
  repair,
  startConnect,
  type ConfigPayload,
  type ConnectionPayload,
  type QueuePayload,
  type StatusPayload,
} from "../api";

/**
 * What the callback's one-word redirect means, in the screen's words.
 *
 * The API never throws on this route — it hands the browser back with `?s=…` —
 * so the sentence has to be built here, from a fixed table rather than from a
 * payload the URL could forge into something worse than a notice.
 */
const OUTCOMES: Record<
  string,
  { tone: "success" | "error" | "info"; title: string; description: string }
> = {
  connected: {
    tone: "success",
    title: "Instagram connected",
    description: "Meta accepted the account. The app is subscribed to its events.",
  },
  denied: {
    tone: "info",
    title: "Permission was not granted",
    description: "Nothing changed. Press Continue with Instagram to try again.",
  },
  personal: {
    tone: "info",
    title: "That account is not a professional one",
    description:
      "Switch the account to Professional in the Instagram app, then connect again.",
  },
  invalid: {
    tone: "error",
    title: "That link expired",
    description:
      "A connection link is valid for ten minutes. Start again from this screen.",
  },
  failed: {
    tone: "error",
    title: "Meta did not complete the connection",
    description:
      "The token was refused, or the account is connected to a different workspace.",
  },
};

const TONES: Record<string, StatusDotTone> = {
  live: "live",
  error: "error",
  pending: "pending",
};

function messageOf(error: unknown): string {
  return error instanceof ApiError ? error.message : "The request failed.";
}

function when(iso: string | null | undefined): string {
  if (!iso) return "—";

  return new Date(iso).toLocaleString(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
  });
}

/**
 * The Instagram connection, in the four stages the API derives.
 *
 * The owner gets the wizard; everybody else gets the read-only card, and the
 * branch is taken from a role the server already resolved — a member's document
 * never carries the connect button, so there is nothing to mount and hide.
 */
export function ConnectionCard({
  canManage,
  role,
}: {
  canManage: boolean;
  role: AccessRole | null;
}) {
  const search = useSearchParams();
  const toast = useToast();
  const [payload, setPayload] = React.useState<ConnectionPayload | null>(null);
  const [status, setStatus] = React.useState<StatusPayload | null>(null);
  const [config, setConfig] = React.useState<ConfigPayload | null>(null);
  // `null` alone cannot say which of "this deployment has no Instagram app" and
  // "that read failed" is true, and the two need different sentences.
  const [configStatus, setConfigStatus] = React.useState<
    "loading" | "loaded" | "failed"
  >("loading");
  const [configAttempt, setConfigAttempt] = React.useState(0);
  const [queue, setQueue] = React.useState<QueuePayload | null>(null);
  const [loading, setLoading] = React.useState(true);
  const [loadError, setLoadError] = React.useState<string | null>(null);
  const [busy, setBusy] = React.useState<string | null>(null);
  const [confirmDisconnect, setConfirmDisconnect] = React.useState(false);

  const load = React.useCallback(async () => {
    try {
      const [next, nextStatus] = await Promise.all([
        fetchConnection(),
        fetchStatus(),
      ]);

      setPayload(next);
      setStatus(nextStatus);
      setLoadError(null);
    } catch (error) {
      setLoadError(messageOf(error));
    }
  }, []);

  // The first read, inline, so the state updates stay in the promise callbacks.
  React.useEffect(() => {
    let live = true;

    Promise.all([fetchConnection(), fetchStatus()])
      .then(([next, nextStatus]) => {
        if (!live) return;
        setPayload(next);
        setStatus(nextStatus);
        setLoadError(null);
      })
      .catch((error: unknown) => {
        if (live) setLoadError(messageOf(error));
      })
      .finally(() => {
        if (live) setLoading(false);
      });

    return () => {
      live = false;
    };
  }, []);

  // Whether the deployment has an Instagram app is a separate question with a
  // separate failure: the stored connection can be readable while this route
  // is not. It is retryable because the owner has no other way back in without
  // reloading the whole page.
  React.useEffect(() => {
    let live = true;

    fetchConfig()
      .then((next) => {
        if (!live) return;
        setConfig(next);
        setConfigStatus("loaded");
      })
      .catch(() => {
        if (!live) return;
        setConfig(null);
        setConfigStatus("failed");
      });

    return () => {
      live = false;
    };
  }, [configAttempt]);

  const accountKey = payload?.account?.instagramId ?? null;

  // Deployment-level and owner-only; a member's screen never asks for it.
  React.useEffect(() => {
    if (!accountKey || !canManage) return;

    let live = true;

    fetchQueue()
      .then((next) => {
        if (live) setQueue(next);
      })
      .catch(() => {
        if (live) setQueue(null);
      });

    return () => {
      live = false;
    };
  }, [accountKey, canManage]);

  const account = payload?.account ?? null;
  const stage = payload?.stage ?? "details";
  const callbackUrl = payload?.callbackUrl ?? null;
  const outcome = OUTCOMES[search.get("s") ?? ""];

  async function run(key: string, action: () => Promise<unknown>, done: string) {
    setBusy(key);

    try {
      await action();
      await load();
      toast.push({ tone: "success", title: done });
    } catch (error) {
      toast.push({
        tone: "error",
        title: "Instagram did not accept that",
        description: messageOf(error),
        duration: 0,
      });
    } finally {
      setBusy(null);
      setConfirmDisconnect(false);
    }
  }

  async function connectMeta() {
    setBusy("connect");

    try {
      const { url } = await startConnect();
      window.location.href = url;
    } catch (error) {
      toast.push({
        tone: "error",
        title: "Could not start the connection",
        description: messageOf(error),
        duration: 0,
      });
      setBusy(null);
    }
  }

  if (loading) {
    return (
      <section className="rounded-xl border border-border bg-card p-5" aria-busy="true">
        <div className="space-y-2" aria-hidden="true">
          {[0, 1, 2, 3].map((row) => (
            <div
              key={row}
              className="h-5 animate-pulse rounded bg-secondary"
              style={{ width: `${55 + row * 11}%` }}
            />
          ))}
        </div>
      </section>
    );
  }

  if (loadError && !payload) {
    return (
      <section className="rounded-xl border border-destructive/30 bg-card p-5">
        <h2 className="text-base font-semibold text-foreground">
          Could not read the stored connection
        </h2>
        <p className="mt-1 text-sm leading-relaxed text-muted-foreground">
          {loadError}
        </p>
      </section>
    );
  }

  if (!canManage) {
    return <ReadOnly status={status} role={role} />;
  }

  return (
    <div className="space-y-4">
      {outcome ? (
        <section
          className={
            outcome.tone === "error"
              ? "rounded-xl border border-destructive/30 bg-destructive/5 p-4"
              : "rounded-xl border border-border bg-card p-4"
          }
        >
          <p className="text-sm font-semibold text-foreground">{outcome.title}</p>
          <p className="mt-1 text-[13px] leading-relaxed text-muted-foreground">
            {outcome.description}
          </p>
        </section>
      ) : null}

      <section className="rounded-xl border border-border bg-card p-5">
        <StageHeading stage={stage} account={account} />

        {stage === "details" ? (
          <DetailsBody
            busy={busy}
            config={config}
            configStatus={configStatus}
            callbackUrl={callbackUrl}
            onConnect={connectMeta}
            onRetryConfig={() => {
              setConfigStatus("loading");
              setConfigAttempt((count) => count + 1);
            }}
          />
        ) : null}

        {stage === "webhook" && account && payload ? (
          <WebhookBody
            account={account}
            busy={busy}
            callbackUrl={callbackUrl}
            config={config}
            facts={payload.webhook}
            confirmDisconnect={confirmDisconnect}
            onToggleDisconnect={() => setConfirmDisconnect((value) => !value)}
            onCheck={() => void run("check", check, "Meta still accepts the token")}
            onDisconnect={() =>
              void run("disconnect", disconnect, "Disconnected. History kept.")
            }
            onRepair={() =>
              void run("repair", repair, "Meta is subscribed to this account")
            }
          />
        ) : null}

        {stage === "live" && account ? (
          <LiveBody
            account={account}
            busy={busy}
            queue={queue}
            confirmDisconnect={confirmDisconnect}
            onToggleDisconnect={() => setConfirmDisconnect((value) => !value)}
            onCheck={() => void run("check", check, "Meta still accepts the token")}
            onDisconnect={() =>
              void run("disconnect", disconnect, "Disconnected. History kept.")
            }
          />
        ) : null}

        {stage === "error" && account ? (
          <ErrorBody
            account={account}
            busy={busy}
            reason={status?.reason ?? account.status}
            confirmDisconnect={confirmDisconnect}
            onToggleDisconnect={() => setConfirmDisconnect((value) => !value)}
            onCheck={() => void run("check", check, "The token was re-checked")}
            onDisconnect={() =>
              void run("disconnect", disconnect, "Disconnected. History kept.")
            }
            onRepair={() =>
              void run("repair", repair, "Meta is subscribed to this account")
            }
          />
        ) : null}
      </section>
    </div>
  );
}

/** The card's one-line state, in the same words for every stage. */
function StageHeading({
  stage,
  account,
}: {
  stage: ConnectionPayload["stage"];
  account: ConnectionPayload["account"];
}) {
  const title =
    stage === "details"
      ? "Connect Instagram"
      : stage === "webhook"
        ? "Saved — Meta is not sending events yet"
        : stage === "live"
          ? `@${account?.username ?? "instagram"}`
          : "Meta rejected the stored token";

  const tone: StatusDotTone =
    stage === "live" ? "live" : stage === "error" ? "error" : "pending";

  return (
    <div className="flex flex-wrap items-start justify-between gap-3">
      <div className="flex items-start gap-3">
        <span className="grid size-10 shrink-0 place-items-center rounded-lg bg-brand-soft text-brand">
          <Camera className="size-5" aria-hidden="true" />
        </span>
        <div>
          <h2 className="text-[15px] font-semibold text-foreground">{title}</h2>
          <p className="mt-0.5 flex items-center gap-2 text-sm text-muted-foreground">
            {stage === "details" ? (
              "Nothing is connected yet"
            ) : (
              <StatusDot label={stage} tone={tone} />
            )}
            {stage === "details" ? null : stage === "webhook" ? (
              "The account is stored; no delivery has arrived"
            ) : stage === "live" ? (
              "Meta events are arriving"
            ) : (
              "Check the token, then reconnect"
            )}
          </p>
        </div>
      </div>
    </div>
  );
}

/** Where the token lives, in the one sentence both branches owe the reader. */
function PrivacyNote() {
  return (
    <p className="flex items-start gap-2 text-[13px] leading-relaxed text-muted-foreground">
      <ShieldCheck className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
      The access token is stored encrypted and never leaves the API. Personal
      and creator accounts are refused: messages and comments can only be
      answered on a professional account.
    </p>
  );
}

/**
 * The details stage, in every shape it can arrive in.
 *
 * A deployment with no Instagram app cannot be connected by anybody, so the
 * screen must not offer a button whose only answer is 503: an owner reads that
 * as a broken product, not as a channel nobody has switched on. The missing
 * values still matter, but they are the operator's words rather than the
 * customer's, so they sit behind a disclosure nobody opens by accident.
 *
 * "Loading" and "that read failed" get their own shape for the same reason the
 * rest of this file does not reuse one sentence for several facts.
 */
function DetailsBody({
  config,
  configStatus,
  callbackUrl,
  busy,
  onConnect,
  onRetryConfig,
}: {
  config: ConfigPayload | null;
  configStatus: "loading" | "loaded" | "failed";
  callbackUrl: string | null;
  busy: string | null;
  onConnect: () => Promise<void>;
  onRetryConfig: () => void;
}) {
  if (configStatus === "loading") {
    return (
      <div className="mt-5 space-y-3" aria-hidden="true">
        <div className="h-4 w-3/4 animate-pulse rounded bg-secondary" />
        <div className="h-9 w-44 animate-pulse rounded bg-secondary" />
      </div>
    );
  }

  if (configStatus === "failed" || !config) {
    return (
      <div className="mt-5 space-y-4">
        <p className="text-[13.5px] leading-relaxed text-muted-foreground">
          The connection settings could not be read just now, so this screen
          cannot say whether Instagram is switched on for this workspace.
          Nothing is connected yet either way.
        </p>
        <Button variant="outline" onClick={onRetryConfig}>
          Retry
        </Button>
      </div>
    );
  }

  if (!config.enabled) {
    // Named rather than counted: an operator who sees the list can act on it,
    // and one of the three missing is a different fault from none being set.
    const missing = [
      config.appId ? null : "INSTAGRAM_APP_ID",
      config.appSecretSet ? null : "INSTAGRAM_APP_SECRET",
      config.redirectUri ? null : "INSTAGRAM_OAUTH_REDIRECT_URL",
    ].filter((key): key is string => key !== null);

    return (
      <div className="mt-5 space-y-5">
        <p className="text-[13.5px] leading-relaxed text-muted-foreground">
          Instagram messaging is not switched on for this workspace yet. It
          runs on one Meta app, owned by whoever operates this deployment, so
          there is no key for you to paste and nothing to install.
        </p>

        <details className="rounded-lg border border-border px-3.5 py-3">
          <summary className="cursor-pointer text-[12.5px] font-medium text-foreground">
            Setup details, for the platform team
          </summary>
          <p className="mt-2 text-[12.5px] leading-relaxed text-muted-foreground">
            {missing.length === 0
              ? "Both values are present, so the state reported here disagrees with the configuration. Check the API log."
              : `${missing.join(" and ")} ${missing.length === 1 ? "is" : "are"} still unset on the server.`}
          </p>
        </details>

        <PrivacyNote />
      </div>
    );
  }

  return (
    <div className="mt-5 space-y-5">
      <p className="text-[13.5px] leading-relaxed text-muted-foreground">
        Sign in to Meta and pick the Instagram professional account this
        workspace answers as. Meta verifies it and sends events straight back
        here, so there are no keys to copy.
      </p>

      <Button disabled={busy === "connect"} onClick={() => void onConnect()}>
        {busy === "connect" ? "Opening Meta…" : "Continue with Instagram"}
      </Button>

      <MetaFields callbackUrl={callbackUrl} config={config} />

      <PrivacyNote />
    </div>
  );
}

function WebhookBody({
  account,
  facts,
  config,
  callbackUrl,
  busy,
  confirmDisconnect,
  onToggleDisconnect,
  onCheck,
  onRepair,
  onDisconnect,
}: {
  account: NonNullable<ConnectionPayload["account"]>;
  facts: ConnectionPayload["webhook"];
  config: ConfigPayload | null;
  callbackUrl: string | null;
  busy: string | null;
  confirmDisconnect: boolean;
  onToggleDisconnect: () => void;
  onCheck: () => void;
  onRepair: () => void;
  onDisconnect: () => void;
}) {
  return (
    <div className="mt-5 space-y-5">
      <dl className="grid gap-4 sm:grid-cols-2">
        <Fact label="Account" value={`@${account.username ?? account.instagramId}`} />
        <Fact
          label="App subscribed"
          value={account.webhookSubscribedAt ? when(account.webhookSubscribedAt) : "Not subscribed"}
        />
        <Fact label="Token expires" value={when(account.tokenExpiresAt)} />
        <Fact label="Events received" value={String(account.eventCount)} />
      </dl>

      <p className="rounded-lg bg-secondary px-3 py-2.5 text-[13px] leading-relaxed text-foreground">
        {facts.lastAttemptOk === false
          ? `Meta is calling with a token ending ${facts.lastAttemptHint ?? "—"}. Paste the verify token below into Meta's panel and save it there.`
          : facts.lastAttemptAt
            ? `Meta last called this endpoint ${when(facts.lastAttemptAt)}. Nothing has been delivered since.`
            : "Meta has not called this endpoint yet, so the pair below is not saved in the app."}
      </p>

      <div className="flex flex-wrap gap-2">
        <Button disabled={busy === "repair"} onClick={onRepair} size="sm">
          {busy === "repair" ? "Asking Meta…" : "Repair subscription"}
        </Button>
        <Button disabled={busy === "check"} onClick={onCheck} size="sm" variant="ghost">
          {busy === "check" ? "Checking…" : "Check again"}
        </Button>
        <DisconnectControl
          busy={busy}
          confirm={confirmDisconnect}
          onToggle={onToggleDisconnect}
          onConfirm={onDisconnect}
        />
      </div>

      <MetaFields callbackUrl={callbackUrl} config={config} />
    </div>
  );
}

function LiveBody({
  account,
  queue,
  busy,
  confirmDisconnect,
  onToggleDisconnect,
  onCheck,
  onDisconnect,
}: {
  account: NonNullable<ConnectionPayload["account"]>;
  queue: QueuePayload | null;
  busy: string | null;
  confirmDisconnect: boolean;
  onToggleDisconnect: () => void;
  onCheck: () => void;
  onDisconnect: () => void;
}) {
  return (
    <div className="mt-5 space-y-5">
      <p className="text-[13.5px] leading-relaxed text-muted-foreground">
        Messages and comments on this account reach the same agent and the same
        Inbox as WhatsApp. Nothing else is required.
      </p>

      <dl className="grid gap-4 sm:grid-cols-2">
        <Fact label="Account type" value={account.accountType ?? "—"} />
        <Fact label="Token expires" value={when(account.tokenExpiresAt)} />
        <Fact label="Events received" value={String(account.eventCount)} />
        <Fact
          label="Queue"
          value={
            queue
              ? `${queue.pending} pending${queue.oldestRunAt ? `, oldest ${when(queue.oldestRunAt)}` : ""}`
              : "—"
          }
        />
      </dl>

      <div className="flex flex-wrap gap-2">
        <Button disabled={busy === "check"} onClick={onCheck} size="sm" variant="ghost">
          {busy === "check" ? "Checking…" : "Check again"}
        </Button>
        <DisconnectControl
          busy={busy}
          confirm={confirmDisconnect}
          onToggle={onToggleDisconnect}
          onConfirm={onDisconnect}
        />
      </div>
    </div>
  );
}

function ErrorBody({
  account,
  reason,
  busy,
  confirmDisconnect,
  onToggleDisconnect,
  onCheck,
  onRepair,
  onDisconnect,
}: {
  account: NonNullable<ConnectionPayload["account"]>;
  reason: string | null;
  busy: string | null;
  confirmDisconnect: boolean;
  onToggleDisconnect: () => void;
  onCheck: () => void;
  onRepair: () => void;
  onDisconnect: () => void;
}) {
  return (
    <div className="mt-5 space-y-5">
      <p className="rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-2 text-sm leading-relaxed text-destructive">
        {reason ??
          (account.status === "PERMISSION_MISSING"
            ? "Meta no longer grants the permissions this app needs. Reconnect and approve every permission."
            : "Meta no longer accepts the stored token. Reconnect to issue a new one.")}
      </p>

      <dl className="grid gap-4 sm:grid-cols-2">
        <Fact label="Account" value={`@${account.username ?? account.instagramId}`} />
        <Fact label="Stored status" value={account.status ?? "—"} />
        <Fact label="Token expires" value={when(account.tokenExpiresAt)} />
        <Fact label="Events received" value={String(account.eventCount)} />
      </dl>

      <div className="flex flex-wrap gap-2">
        <Button disabled={busy === "check"} onClick={onCheck} size="sm">
          {busy === "check" ? "Checking…" : "Check again"}
        </Button>
        <Button disabled={busy === "repair"} onClick={onRepair} size="sm" variant="ghost">
          {busy === "repair" ? "Asking Meta…" : "Repair subscription"}
        </Button>
        <DisconnectControl
          busy={busy}
          confirm={confirmDisconnect}
          onToggle={onToggleDisconnect}
          onConfirm={onDisconnect}
        />
      </div>
    </div>
  );
}

/**
 * Disconnecting erases the credential, so it asks first — and says what is kept,
 * because "disconnect" reasonably reads as "delete everything".
 */
function DisconnectControl({
  busy,
  confirm,
  onToggle,
  onConfirm,
}: {
  busy: string | null;
  confirm: boolean;
  onToggle: () => void;
  onConfirm: () => void;
}) {
  if (!confirm) {
    return (
      <Button
        className="text-destructive"
        disabled={busy === "disconnect"}
        onClick={onToggle}
        size="sm"
        variant="ghost"
      >
        Disconnect
      </Button>
    );
  }

  return (
    <span className="flex flex-wrap items-center gap-2 text-[12.5px] text-muted-foreground">
      The token is erased; the chat history is kept.
      <Button disabled={busy === "disconnect"} onClick={onConfirm} size="sm">
        {busy === "disconnect" ? "Disconnecting…" : "Disconnect anyway"}
      </Button>
      <Button onClick={onToggle} size="sm" variant="ghost">
        Keep it
      </Button>
    </span>
  );
}

/** The two values Meta's panel asks for, always in one place. */
function MetaFields({
  callbackUrl,
  config,
}: {
  callbackUrl: string | null;
  config: ConfigPayload | null;
}) {
  return (
    <div className="space-y-3 rounded-lg border border-border p-3.5">
      <p className="text-[12.5px] font-medium text-foreground">
        Meta app dashboard → Instagram → Webhooks
      </p>
      <CopyField
        hint="Paste this as the Callback URL. It is the address Meta calls."
        label="Callback URL"
        value={callbackUrl}
      />
      {config ? (
        <>
          <CopyField
            hint="Meta asks for the same string when you press Verify and save."
            label="Verify token"
            value={config.verifyToken}
          />
          <CopyField
            label="OAuth redirect URI"
            hint="Must match the value registered on this deployment exactly."
            value={config.redirectUri}
          />
        </>
      ) : null}
    </div>
  );
}

function Fact({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <dt className="text-[11px] font-semibold tracking-[0.1em] text-muted-foreground uppercase">
        {label}
      </dt>
      <dd className="mt-1 truncate text-sm text-foreground">{value}</dd>
    </div>
  );
}

/**
 * What an Admin, Manager or Agent sees: the account and whether Meta is
 * delivering, with one line saying who can change it. No controls — those
 * routes answer 403 for this role, so offering them would be a dead button.
 */
function ReadOnly({
  status,
  role,
}: {
  status: StatusPayload | null;
  role: AccessRole | null;
}) {
  const state = status?.state ?? "none";
  const number = status?.number ?? null;

  const tone: StatusDotTone = TONES[state] ?? "pending";

  const headline =
    state === "none"
      ? "No Instagram account connected yet"
      : state === "live"
        ? "Connected and receiving"
        : state === "pending"
          ? "Saved — waiting for Meta to deliver"
          : "Meta rejected the stored token";

  return (
    <div className="space-y-4">
      <section className="rounded-xl border border-border bg-card p-5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="flex items-start gap-3">
            <span className="grid size-10 shrink-0 place-items-center rounded-lg bg-brand-soft text-brand">
              <Camera className="size-5" aria-hidden="true" />
            </span>
            <div>
              <h2 className="text-[15px] font-semibold text-foreground">
                {number?.display ?? "The workspace's Instagram account"}
              </h2>
              <p className="mt-0.5 flex items-center gap-2 text-sm text-muted-foreground">
                {state === "none" ? null : <StatusDot label={headline} tone={tone} />}
                {headline}
              </p>
            </div>
          </div>
          <span className="inline-flex items-center gap-1.5 rounded-full border border-border bg-secondary px-2.5 py-1 text-[11px] font-medium text-muted-foreground">
            <Lock className="size-3" aria-hidden="true" />
            Managed by the owner
          </span>
        </div>

        {state === "error" && status?.reason ? (
          <p className="mt-4 rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-2 text-sm text-destructive">
            {status.reason}
          </p>
        ) : null}

        <dl className="mt-5 grid gap-4 sm:grid-cols-2">
          <Fact label="Username" value={number?.username ? `@${number.username}` : "—"} />
          <Fact label="Instagram ID" value={number?.instagramId ?? "—"} />
          <Fact label="Token expires" value={when(number?.tokenExpiresAt)} />
          <Fact
            label="Delivery"
            value={
              number?.receiving ? "Meta events are arriving" : "Not receiving events"
            }
          />
        </dl>

        <p className="mt-5 flex items-start gap-2 text-[13px] text-muted-foreground">
          <ShieldCheck className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
          Everyone in the workspace answers from this same account. Connecting,
          re-verifying or disconnecting it is the owner&apos;s alone — ask them if
          the status looks wrong.
        </p>
      </section>

      <p className="text-[13px] text-muted-foreground">
        {role
          ? `You are signed in as ${roleLabel(role)}. Your access to this screen is a workspace setting the owner can change.`
          : "Only the workspace owner can change this connection. Reload if you are the owner and this looks wrong."}
      </p>
    </div>
  );
}

function roleLabel(role: AccessRole): string {
  if (role === "ADMIN") return "an admin";
  if (role === "MANAGER") return "a manager";
  if (role === "AGENT") return "an employee";

  return "a member";
}