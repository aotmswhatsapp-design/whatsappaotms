"use client";

import * as React from "react";
import { Loader2, Save } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { useToast } from "@/components/ui/toast";
import { cn } from "@/lib/utils";

import { ApiError, fetchReplyMode, saveReplyMode } from "../api";
import type { ReplyMode, ReplyModeSetting } from "../types";

const FIELD =
  "w-full rounded-lg border border-input bg-background px-3 text-[13.5px] text-foreground shadow-xs outline-none transition-shadow placeholder:text-muted-foreground/70 focus-visible:border-ring focus-visible:ring-ring/30 focus-visible:ring-[3px]";

/** The server's floor, repeated here only to refuse before the round trip. */
const MIN_DIGITS = 7;

/** The server's cap, for the same reason. */
const MAX_NUMBERS = 50;

/**
 * What was typed, one number per line — or a pasted column, since a list of
 * numbers is what a spreadsheet hands you. Spaces inside an entry are kept and
 * stripped later: `+91 98765 43210` is one number, and splitting on whitespace
 * would turn it into three that each fail.
 */
function entriesOf(text: string): string[] {
  return text
    .split(/[\n,;]+/)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

function digitsOf(entry: string): string {
  return entry.replace(/\D/g, "");
}

/**
 * Testing or live: whether an automatic reply may reach a stranger.
 *
 * Workspace-wide, so it sits above the agent tabs rather than inside one
 * agent's settings — two agents on one number share the same answer, and the
 * switch that silences a real number has to be findable before any of them.
 *
 * The mode and the list are read and written together, because the only
 * dangerous state is one without the other: test mode with nobody listed
 * answers nobody, and a list saved without test mode does nothing at all.
 */
export function ReplyModeCard({ canManage }: { canManage: boolean }) {
  const toast = useToast();

  const [stored, setStored] = React.useState<ReplyModeSetting | null>(null);
  const [mode, setMode] = React.useState<ReplyMode>("LIVE");
  const [text, setText] = React.useState("");
  const [loading, setLoading] = React.useState(true);
  const [failed, setFailed] = React.useState<string | null>(null);
  const [saving, setSaving] = React.useState(false);
  const [attempt, setAttempt] = React.useState(0);

  React.useEffect(() => {
    let active = true;

    fetchReplyMode()
      .then((next) => {
        if (!active) return;

        setStored(next);
        setMode(next.mode);
        setText(next.allowedNumbers.join("\n"));
        setFailed(null);
      })
      .catch((caught: unknown) => {
        if (!active) return;

        setFailed(
          caught instanceof ApiError
            ? caught.message
            : "This setting could not be read.",
        );
      })
      .finally(() => {
        if (active) setLoading(false);
      });

    return () => {
      active = false;
    };
  }, [attempt]);

  const entries = entriesOf(text);
  const short = entries.filter((entry) => digitsOf(entry).length < MIN_DIGITS);
  const normalised = entries.map(digitsOf).filter((entry) => entry.length > 0);
  const tooMany = entries.length > MAX_NUMBERS;
  const empty = mode === "TEST" && entries.length === 0;

  const dirty =
    stored !== null &&
    (mode !== stored.mode ||
      normalised.join(",") !== stored.allowedNumbers.join(","));

  const locked = loading || saving || !canManage || stored === null;
  const blocked = short.length > 0 || tooMany || empty || !dirty;

  async function save() {
    if (locked || blocked) return;

    setSaving(true);

    try {
      const next = await saveReplyMode({ mode, allowedNumbers: entries });

      // The answer, not the request: the numbers land normalised, so the form
      // shows the digits that will be compared from now on.
      setStored(next);
      setMode(next.mode);
      setText(next.allowedNumbers.join("\n"));

      toast.push({
        title: next.mode === "TEST" ? "Test mode is on" : "Live mode is on",
        description:
          next.mode === "TEST"
            ? `Only ${next.allowedNumbers.length} listed number(s) are answered. Everyone else waits for your team.`
            : "Every customer who writes is answered automatically.",
        tone: "success",
      });
    } catch (caught) {
      toast.push({
        title: "Could not save",
        description:
          caught instanceof ApiError
            ? caught.message
            : "The setting did not change.",
        tone: "error",
      });
    } finally {
      setSaving(false);
    }
  }

  const note = failed
    ? failed
    : !canManage
      ? "Read-only. Only the workspace owner can change who is answered automatically."
      : short.length > 0
        ? `Needs the country code — at least ${MIN_DIGITS} digits: ${short.join(", ")}.`
        : tooMany
          ? `At most ${MAX_NUMBERS} numbers.`
          : empty
            ? "Add at least one number, or switch test mode off."
            : dirty
              ? "Unsaved changes."
              : "Saved. The next message obeys this setting.";

  return (
    <section className="rounded-xl border border-border bg-card px-4 py-3.5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="text-[13.5px] font-medium text-foreground">
            Who gets an automatic reply
          </p>
          <p className="mt-1 max-w-[46rem] text-[11.5px] leading-relaxed text-muted-foreground">
            {mode === "TEST"
              ? "Only the numbers below. Anyone else still lands in the Inbox, unread, for your team to answer by hand."
              : "Every customer who writes is answered. Turn test mode on to answer only the numbers you list."}
          </p>
        </div>

        <label
          className="flex shrink-0 items-center gap-2 text-[12.5px] font-medium text-foreground"
          title={
            !canManage
              ? "Only an owner can change who is answered."
              : mode === "TEST"
                ? "Turn off to answer every customer again."
                : "Turn on to answer only the numbers you list."
          }
        >
          <Switch
            aria-describedby="reply-mode-note"
            checked={mode === "TEST"}
            disabled={locked}
            onCheckedChange={(next) => setMode(next ? "TEST" : "LIVE")}
          />
          Test mode
        </label>
      </div>

      {mode === "TEST" ? (
        <div className="mt-3">
          <Label htmlFor="reply-mode-numbers">Allowed numbers</Label>
          <textarea
            className={cn(FIELD, "mt-1.5 h-24 resize-y py-2 leading-relaxed")}
            disabled={locked}
            id="reply-mode-numbers"
            onChange={(event) => setText(event.target.value)}
            placeholder={"919876543210\n919876543211"}
            spellCheck={false}
            value={text}
          />
          <p className="mt-1.5 text-[11px] leading-relaxed text-muted-foreground">
            One per line, country code included. Spaces, dashes and a leading
            plus are stripped before the number is compared. Instagram stays
            silent in test mode unless the account&apos;s numeric id is listed.
          </p>
        </div>
      ) : null}

      <div className="mt-3 flex flex-wrap items-center justify-between gap-3 border-t border-border pt-3">
        <p
          className={cn(
            "text-[11.5px] leading-relaxed",
            short.length > 0 || failed ? "text-destructive" : "text-muted-foreground",
          )}
          id="reply-mode-note"
          role={failed ? "alert" : undefined}
        >
          {note}
        </p>

        {canManage && failed ? (
          <Button
            disabled={loading}
            onClick={() => {
              setLoading(true);
              setAttempt((count) => count + 1);
            }}
            size="sm"
            type="button"
            variant="outline"
          >
            {loading ? <Loader2 className="animate-spin" /> : null}
            Try again
          </Button>
        ) : canManage ? (
          <Button
            disabled={locked || blocked}
            onClick={() => void save()}
            size="sm"
            type="button"
            variant="brand"
          >
            {saving ? <Loader2 className="animate-spin" /> : <Save />}
            Save
          </Button>
        ) : null}
      </div>
    </section>
  );
}
