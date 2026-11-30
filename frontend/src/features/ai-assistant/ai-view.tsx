"use client";

import * as React from "react";
import { Bot, Loader2, Plus, RefreshCw } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { useToast } from "@/components/ui/toast";
import { EmptyState } from "@/components/workspace/empty-state";
import { PageHeader } from "@/components/workspace/page-header";
import { getNavItem } from "@/config/workspace-nav";
import { useWorkspaceRole } from "@/hooks/use-workspace-role";
import { cn } from "@/lib/utils";

import {
  activateAgent,
  ApiError,
  createAgent,
  deactivateAgent,
  fetchAgent,
  fetchAgents,
} from "./api";
import type { Agent, ChannelAccountOption } from "./types";
import { ActivityTable } from "./components/activity-table";
import { AgentForm } from "./components/agent-form";
import { Playground } from "./components/playground";
import { ReplyModeCard } from "./components/reply-mode-card";
import { TrainingPanel } from "./components/training-panel";

const nav = getNavItem("/workspace/ai");

type Tab = "PROMPT" | "TRAINING" | "PLAYGROUND" | "ACTIVITY";

const TABS: { value: Tab; label: string }[] = [
  { value: "PROMPT", label: "Prompt" },
  { value: "TRAINING", label: "Training" },
  { value: "PLAYGROUND", label: "Playground" },
  { value: "ACTIVITY", label: "Activity" },
];

/** The words a channel is named by, everywhere on this screen. */
const CHANNEL_LABEL: Record<ChannelAccountOption["channel"], string> = {
  WHATSAPP: "WhatsApp",
  INSTAGRAM: "Instagram",
};

/**
 * The agent screen: one number, one prompt, one knowledge base, and the
 * playground that proves it before a customer ever writes.
 *
 * Activation is the only stateful switch: an agent that is not active still
 * indexes material and still answers in the playground, it just never sends.
 *
 * Everything that changes the agent is the OWNER's, server-side. The role is
 * read here for the same reason the server checks it: controls that always
 * answer 403 are worse than no controls. While the role is unknown — loading,
 * or the read failed — the screen stays read-only, so an unknown role can
 * never reveal an owner's control.
 */
export function AiView() {
  const toast = useToast();
  const {
    role,
    status: roleStatus,
    retry: retryRole,
  } = useWorkspaceRole();
  const canManage = role === "OWNER";

  /**
   * Why the screen is read-only, in the caller's own terms. "Loading" and
   * "the read failed" are not the same fact as "you are not the owner", and a
   * generic sentence for all three reads as a broken form to the owner who is
   * looking at it.
   */
  const roleNote =
    roleStatus === "loading"
      ? "Checking your permissions…"
      : roleStatus === "failed"
        ? "Your role could not be read just now. Use Retry permissions above; nothing on this screen is lost."
        : role === "ADMIN"
          ? "Read-only. You are a manager in this workspace; only its owner can change how an agent answers."
          : "Read-only. You are an employee in this workspace; only its owner can change how an agent answers.";

  const [accounts, setAccounts] = React.useState<ChannelAccountOption[]>([]);
  const [agents, setAgents] = React.useState<Agent[] | null>(null);
  const [selectedId, setSelectedId] = React.useState<string | null>(null);
  const [agent, setAgent] = React.useState<Agent | null>(null);
  const [tab, setTab] = React.useState<Tab>("PROMPT");
  const [loading, setLoading] = React.useState(true);
  const [error, setError] = React.useState<string | null>(null);
  const [attempt, setAttempt] = React.useState(0);
  const [creating, setCreating] = React.useState(false);
  const [name, setName] = React.useState("");
  const [boundTo, setBoundTo] = React.useState<string | null>(null);
  const [busy, setBusy] = React.useState(false);

  React.useEffect(() => {
    let active = true;

    fetchAgents()
      .then((next) => {
        if (!active) return;

        setAgents(next.agents);
        setAccounts(next.accounts);
        setError(null);

        // Chosen here rather than in a second effect: `current` is the state
        // this update is replacing, so the list can pick a default without
        // depending on the selection and re-fetching on every switch.
        setSelectedId((current) => {
          if (current && next.agents.some((row) => row.id === current)) {
            return current;
          }

          const preferred =
            next.agents.find((row) => row.isActive) ?? next.agents[0];

          return preferred?.id ?? null;
        });
      })
      .catch((caught: unknown) => {
        if (!active) return;

        setError(
          caught instanceof ApiError
            ? caught.message
            : "The agents could not be read.",
        );
      })
      .finally(() => {
        if (active) setLoading(false);
      });

    return () => {
      active = false;
    };
  }, [attempt]);

  // Nothing to fetch without a selection, and the previous agent is left in
  // state on purpose: `shown` already requires a matching id, so a removed
  // agent cannot render, and clearing it here would be a setState in an
  // effect body. `loading` is raised by `reload` for the same reason.
  React.useEffect(() => {
    if (!selectedId) return;

    let active = true;

    fetchAgent(selectedId)
      .then((next) => {
        if (active) setAgent(next.agent);
      })
      .catch((caught: unknown) => {
        if (!active) return;

        setError(
          caught instanceof ApiError
            ? caught.message
            : "This agent could not be read.",
        );
      });

    return () => {
      active = false;
    };
  }, [selectedId, attempt]);

  const reload = React.useCallback(() => {
    setLoading(true);
    setAttempt((count) => count + 1);
  }, []);

  // An agent answers on exactly one account, so the creator names it. A
  // disconnected row is still listed — the badge has to say "disconnected"
  // rather than the agent silently vanishing from the picker — but it cannot
  // be chosen, which is the same rule the server enforces.
  const openAccounts = accounts.filter((row) => row.status !== "DISCONNECTED");
  const preferred = openAccounts[0] ?? null;
  const target =
    boundTo && openAccounts.some((row) => row.id === boundTo)
      ? boundTo
      : (preferred?.id ?? null);

  async function create() {
    const trimmed = name.trim();
    if (!trimmed || busy || !canManage || !target) return;

    setBusy(true);

    try {
      const next = await createAgent({ name: trimmed, channelAccountId: target });

      setAgents((current) => (current ? [...current, next.agent] : [next.agent]));
      setSelectedId(next.agent.id);
      setAgent(next.agent);
      setTab("PROMPT");
      setName("");
      setCreating(false);
      reload();

      toast.push({
        title: "Agent created",
        description: "Add material on Training, then activate it.",
        tone: "success",
      });
    } catch (caught) {
      toast.push({
        title: "Could not create the agent",
        description:
          caught instanceof ApiError
            ? caught.message
            : "Nothing was created.",
        tone: "error",
      });
    } finally {
      setBusy(false);
    }
  }

  async function toggle(next: boolean) {
    if (!agent || busy || !canManage) return;

    setBusy(true);

    try {
      const result = next
        ? await activateAgent(agent.id)
        : await deactivateAgent(agent.id);

      setAgent(result.agent);
      reload();

      toast.push({
        title: next ? "Answering automatically" : "No longer answering",
        description: next
          ? "New conversations can be sent to this agent, answered from its own material."
          : "The material stays indexed. Turn it back on whenever you like.",
        tone: "success",
      });
    } catch (caught) {
      toast.push({
        title: "Could not change the switch",
        description:
          caught instanceof ApiError
            ? caught.message
            : "The agent did not change.",
        tone: "error",
      });
    } finally {
      setBusy(false);
    }
  }

  /** `/ask` is OWNER-only, so the playground tab is not offered to anyone
   * else — a tab that answers 403 is not a feature. */
  const tabs = canManage
    ? TABS
    : TABS.filter((entry) => entry.value !== "PLAYGROUND");

  // A tab can be left selected when the role arrives as a non-owner; the panel
  // and the tab strip both read this, so neither can show the playground.
  const tabShown = tabs.some((entry) => entry.value === tab) ? tab : "PROMPT";

  /**
   * Arrow keys move between tabs without taking the whole tablist out of the
   * Tab sequence: one tab is reachable, and the roving `tabIndex` follows the
   * selection.
   */
  function onTabKeyDown(event: React.KeyboardEvent<HTMLDivElement>) {
    const index = tabs.findIndex((entry) => entry.value === tabShown);
    let next: number | null = null;

    if (event.key === "ArrowLeft") {
      next = (index + tabs.length - 1) % tabs.length;
    } else if (event.key === "ArrowRight") {
      next = (index + 1) % tabs.length;
    } else if (event.key === "Home") {
      next = 0;
    } else if (event.key === "End") {
      next = tabs.length - 1;
    }

    if (next === null) return;

    event.preventDefault();

    const entry = tabs[next];
    if (!entry) return;

    setTab(entry.value);
    document.getElementById(`agent-tab-${entry.value}`)?.focus();
  }

  const shown = agent && agent.id === selectedId ? agent : null;
  // The account this agent is bound to. Not the workspace's default: an agent
  // pointed at Instagram answers there and nowhere else.
  const boundAccount = shown
    ? (accounts.find((row) => row.id === shown.channelAccountId) ?? null)
    : null;
  const untrained = (shown?.readySourceCount ?? 0) === 0;
  const blocked = shown !== null && untrained && !shown.isActive;
  // More than one on duty means every new conversation is routed by
  // description rather than answered by the same agent every time.
  const onDuty = agents?.filter((row) => row.isActive).length ?? 0;

  const creator = (
    <form
      className="flex flex-wrap items-center justify-center gap-2"
      onSubmit={(event) => {
        event.preventDefault();
        void create();
      }}
    >
      {openAccounts.length > 1 ? (
        <select
          aria-label="Account this agent answers on"
          className="h-9 max-w-[15rem] rounded-lg border border-input bg-background px-2 text-[13px] text-foreground shadow-xs outline-none transition-shadow focus-visible:border-ring focus-visible:ring-ring/30 focus-visible:ring-[3px]"
          disabled={busy}
          onChange={(event) => setBoundTo(event.target.value)}
          value={target ?? ""}
        >
          {openAccounts.map((row) => (
            <option key={row.id} value={row.id}>
              {CHANNEL_LABEL[row.channel]} — {row.display}
            </option>
          ))}
        </select>
      ) : null}
      <input
        aria-label="Agent name"
        className="h-9 w-48 rounded-lg border border-input bg-background px-3 text-[13px] text-foreground shadow-xs outline-none transition-shadow placeholder:text-muted-foreground/70 focus-visible:border-ring focus-visible:ring-ring/30 focus-visible:ring-[3px]"
        disabled={busy}
        maxLength={80}
        onChange={(event) => setName(event.target.value)}
        placeholder="Front desk"
        spellCheck={false}
        value={name}
      />
      <Button disabled={busy || !name.trim() || !target} size="sm" type="submit" variant="brand">
        {busy ? <Loader2 className="animate-spin" /> : <Plus />}
        Create
      </Button>
    </form>
  );

  return (
    <div className="space-y-5">
      <PageHeader
        actions={
          <>
            <Button
              disabled={loading}
              onClick={reload}
              size="sm"
              type="button"
              variant="outline"
            >
              <RefreshCw className={cn(loading && "animate-spin")} />
              Refresh
            </Button>
            {canManage && agents && agents.length > 0 ? (
              <Button
                disabled={busy}
                onClick={() => setCreating((open) => !open)}
                size="sm"
                type="button"
                variant="brand"
              >
                <Plus />
                New agent
              </Button>
            ) : null}
          </>
        }
        description="An agent reads your material and answers from it. Nothing is sent until it is active and a customer writes."
        eyebrow={nav.group}
        title={nav.title}
      />

      <p className="text-[12.5px] leading-relaxed text-muted-foreground">
        Training is indexing, not fine-tuning: the files are read, split and
        searched, and every reply quotes what the search returns. One active
        agent per number.
      </p>

      {roleStatus === "failed" ? (
        <div className="rounded-lg border border-warning/40 bg-warning/5 px-3 py-2.5">
          <p className="text-[12.5px] leading-relaxed text-foreground">
            Your role in this workspace could not be read, so the controls stay
            locked. This is usually a dropped request, not a permissions change.
          </p>
          <Button
            className="mt-2"
            onClick={retryRole}
            size="sm"
            type="button"
            variant="outline"
          >
            <RefreshCw />
            Retry permissions
          </Button>
        </div>
      ) : null}

      {error ? (
        <div className="rounded-lg border border-destructive/35 bg-destructive/5 px-3 py-2.5">
          <p className="text-[12.5px] leading-relaxed text-foreground" role="alert">
            {error}
          </p>
          <Button
            className="mt-2"
            onClick={reload}
            size="sm"
            type="button"
            variant="outline"
          >
            <RefreshCw />
            Try again
          </Button>
        </div>
      ) : null}

      <ReplyModeCard canManage={canManage} />

      {creating && canManage ? (
        <section className="rounded-xl border border-border bg-card p-4">
          <p className="mb-2 text-[13px] font-medium text-foreground">
            Name the new agent
          </p>
          {creator}
          <p className="mt-2 text-[11.5px] text-muted-foreground">
            {openAccounts.length === 1 && preferred
              ? `It answers on ${CHANNEL_LABEL[preferred.channel]} ${preferred.display}. `
              : ""}
            It starts inactive. You can rename it and change everything else on
            the Prompt tab.
          </p>
        </section>
      ) : null}

      {loading && agents === null ? (
        <div className="grid h-56 place-items-center rounded-xl border border-border bg-card">
          <Loader2 className="size-5 animate-spin text-muted-foreground" />
        </div>
      ) : agents === null || agents.length === 0 ? (
        <EmptyState
          action={openAccounts.length > 0 && canManage ? creator : undefined}
          description={
            openAccounts.length === 0
              ? "Connect a WhatsApp number or an Instagram account first — an agent answers on the account it is bound to."
              : canManage
                ? "An agent answers from the material you give it. Create one, add a price list or a policy, then ask it something in the playground."
                : "An owner creates the agent, gives it material and turns it on. Its answers appear in the Inbox."
          }
          icon={Bot}
          title={openAccounts.length > 0 ? "No agent yet" : "No account connected"}
        />
      ) : (
        <div className="grid gap-5 lg:grid-cols-[220px_1fr]">
          <nav aria-label="Agents" className="space-y-1">
            {agents.map((row) => (
              <button
                aria-current={row.id === selectedId ? "true" : undefined}
                className={cn(
                  "flex w-full items-start gap-2 rounded-lg px-3 py-2 text-left transition-colors focus-visible:ring-[3px] focus-visible:ring-ring/30 focus-visible:outline-none",
                  row.id === selectedId
                    ? "bg-secondary text-foreground"
                    : "text-muted-foreground hover:bg-accent hover:text-foreground",
                )}
                key={row.id}
                onClick={() => setSelectedId(row.id)}
                type="button"
              >
                <span
                  aria-hidden="true"
                  className={cn(
                    "mt-1.5 size-1.5 shrink-0 rounded-full",
                    row.isActive ? "bg-whatsapp" : "bg-muted-foreground/40",
                  )}
                />
                <span className="min-w-0">
                  <span className="block truncate text-[13px] font-medium">
                    {row.name}
                  </span>
                  <span className="block text-[11px] tabular-nums">
                    {row.isActive ? "on duty" : `${row.readySourceCount} ready`}
                  </span>
                </span>
              </button>
            ))}
          </nav>

          <div className="min-w-0 space-y-4">
            <section className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border bg-card px-4 py-3">
              <div className="min-w-0">
                <p className="text-[11.5px] text-muted-foreground">Answering on</p>
                <p className="flex items-center gap-2 truncate text-[13.5px] font-medium text-foreground">
                  {boundAccount ? (
                    <>
                      <span className="shrink-0 rounded-md bg-secondary px-1.5 py-0.5 text-[10.5px] font-medium text-muted-foreground">
                        {CHANNEL_LABEL[boundAccount.channel]}
                      </span>
                      <span className="truncate">{boundAccount.display}</span>
                    </>
                  ) : (
                    "Account disconnected"
                  )}
                </p>
                {onDuty > 1 ? (
                  <p className="mt-1 max-w-[22rem] text-[11px] leading-relaxed text-muted-foreground">
                    {onDuty} agents are on duty. A new conversation goes to the
                    one whose description fits it, and keeps that agent.
                  </p>
                ) : null}
              </div>

              <div className="flex flex-col items-end gap-1">
                <label
                  className="flex items-center gap-2 text-[12.5px] font-medium text-foreground"
                  title={
                    !canManage
                      ? "Only an owner can turn the agent on or off."
                      : untrained
                        ? "Add material on the Training tab and wait for it to be ready."
                        : shown?.isActive
                          ? "Turn off to stop automatic replies. The material stays indexed."
                          : "Turn on to answer new messages from the material."
                  }
                >
                  <Switch
                    aria-describedby={
                      !canManage
                        ? "agent-owner-note"
                        : blocked
                          ? "agent-untrained-note"
                          : undefined
                    }
                    checked={shown?.isActive ?? false}
                    disabled={!shown || busy || blocked || !canManage}
                    onCheckedChange={(next) => void toggle(next)}
                  />
                  {shown?.isActive ? "Answering automatically" : "Not answering"}
                </label>

                {!canManage ? (
                  <p
                    className="max-w-[15rem] text-right text-[11px] leading-relaxed text-muted-foreground"
                    id="agent-owner-note"
                  >
                    {roleNote} Everything on this screen stays readable.
                  </p>
                ) : blocked ? (
                  <p
                    className="max-w-[15rem] text-right text-[11px] leading-relaxed text-muted-foreground"
                    id="agent-untrained-note"
                  >
                    Add material on the Training tab. An agent with nothing
                    indexed would hand every message back.
                  </p>
                ) : null}
              </div>
            </section>

            <div
              aria-label="Agent sections"
              className="flex flex-wrap gap-1"
              onKeyDown={onTabKeyDown}
              role="tablist"
            >
              {tabs.map((entry) => (
                <button
                  aria-controls={
                    tabShown === entry.value ? `agent-panel-${entry.value}` : undefined
                  }
                  aria-selected={tabShown === entry.value}
                  className={cn(
                    "rounded-md px-2.5 py-1.5 text-[12.5px] font-medium transition-colors focus-visible:ring-[3px] focus-visible:ring-ring/30 focus-visible:outline-none",
                    tabShown === entry.value
                      ? "bg-secondary text-foreground shadow-xs"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                  id={`agent-tab-${entry.value}`}
                  key={entry.value}
                  onClick={() => setTab(entry.value)}
                  role="tab"
                  tabIndex={tabShown === entry.value ? 0 : -1}
                  type="button"
                >
                  {entry.label}
                </button>
              ))}
            </div>

            {shown === null ? (
              <div className="grid h-56 place-items-center rounded-xl border border-border bg-card">
                <Loader2 className="size-5 animate-spin text-muted-foreground" />
              </div>
            ) : (
              <div
                aria-labelledby={`agent-tab-${tabShown}`}
                id={`agent-panel-${tabShown}`}
                role="tabpanel"
              >
                {tabShown === "PROMPT" ? (
                  <AgentForm
                    agent={shown}
                    canManage={canManage}
                    key={shown.id}
                    onSaved={(next) => {
                      // A save that lands after the selection moved on must not
                      // replace the agent being looked at: `shown` would go null
                      // and nothing would re-fetch it.
                      setAgent((current) =>
                        current?.id === next.id ? next : current,
                      );
                      setAgents((current) =>
                        current
                          ? current.map((row) =>
                              row.id === next.id ? next : row,
                            )
                          : current,
                      );
                    }}
                    readOnlyNote={roleNote}
                  />
                ) : tabShown === "TRAINING" ? (
                  <TrainingPanel
                    agent={shown}
                    canManage={canManage}
                    key={shown.id}
                    onSourcesChanged={reload}
                  />
                ) : tabShown === "PLAYGROUND" ? (
                  <Playground agent={shown} key={shown.id} />
                ) : (
                  <ActivityTable agent={shown} key={shown.id} />
                )}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
