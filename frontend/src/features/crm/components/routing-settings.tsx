"use client";

import * as React from "react";
import { Loader2 } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { useToast } from "@/components/ui/toast";

import { ApiError, saveCrmSettings, type CrmSettings } from "../api";

const FIELD =
  "mt-1.5 h-9 w-full rounded-lg border border-input bg-background px-3 text-[13.5px] text-foreground shadow-xs outline-none transition-shadow placeholder:text-muted-foreground/70 focus-visible:border-ring focus-visible:ring-ring/30 focus-visible:ring-[3px]";

/**
 * Who gets a new lead, and what they owe when they do.
 *
 * The designation is set per person on the Team screen; this card only chooses
 * which designation receives a lead. With exactly one designation on the
 * roster the choice is forced, and the line under the picker says so — a
 * control whose value the server overrides has to explain itself.
 */
export function RoutingSettings({
  settings,
  onSaved,
}: {
  settings: CrmSettings;
  onSaved: (next: CrmSettings) => void;
}) {
  const toast = useToast();
  const [designation, setDesignation] = React.useState(settings.leadDesignation ?? "");
  const [autoAssign, setAutoAssign] = React.useState(settings.autoAssign);
  const [autoTask, setAutoTask] = React.useState(settings.autoTask);
  const [dueHours, setDueHours] = React.useState(String(settings.taskDueHours));
  const [alertTemplate, setAlertTemplate] = React.useState(settings.alertTemplateName ?? "");
  const [alertLanguage, setAlertLanguage] = React.useState(settings.alertTemplateLanguage || "en");
  const [alertPrice, setAlertPrice] = React.useState(settings.alertOnPrice);
  const [alertDetails, setAlertDetails] = React.useState(settings.alertOnDetails);
  const [busy, setBusy] = React.useState(false);

  async function save(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();

    const hours = Number(dueHours);
    if (!Number.isInteger(hours) || hours < 1 || hours > 720) {
      toast.push({
        tone: "error",
        title: "Due hours must be a whole number from 1 to 720",
        duration: 0,
      });
      return;
    }

    // Meta's own naming rule. Checked here so a typo is a message beside the
    // field instead of a save that silently never sends anything.
    const name = alertTemplate.trim();
    if (name && !/^[a-z0-9_]{1,512}$/.test(name)) {
      toast.push({
        tone: "error",
        title: "Template names use lowercase letters, digits and underscores",
        description: "Copy the name exactly as it appears on the Templates screen.",
        duration: 0,
      });
      return;
    }

    setBusy(true);

    try {
      const next = await saveCrmSettings({
        leadDesignation: designation || null,
        autoAssign,
        autoTask,
        taskDueHours: hours,
        alertTemplateName: name || null,
        alertTemplateLanguage: alertLanguage.trim() || "en",
        alertOnPrice: alertPrice,
        alertOnDetails: alertDetails,
      });

      onSaved(next);
      setDesignation(next.leadDesignation ?? "");
      setAlertTemplate(next.alertTemplateName ?? "");
      setAlertLanguage(next.alertTemplateLanguage);
      setAlertPrice(next.alertOnPrice);
      setAlertDetails(next.alertOnDetails);
      toast.push({ tone: "success", title: "Lead routing saved" });
    } catch (caught) {
      toast.push({
        tone: "error",
        title: "Could not save the routing",
        description:
          caught instanceof ApiError ? caught.message : "The request failed.",
        duration: 0,
      });
    } finally {
      setBusy(false);
    }
  }

  const noRoster = settings.designations.length === 0;

  return (
    <form
      className="max-w-xl space-y-4 rounded-xl border border-border bg-card p-4"
      onSubmit={(event) => void save(event)}
    >
      <div>
        <Label htmlFor="lead-designation">New leads go to</Label>
        <select
          className={FIELD}
          disabled={noRoster || busy}
          id="lead-designation"
          onChange={(event) => setDesignation(event.target.value)}
          value={designation}
        >
          <option value="">Choose a designation</option>
          {settings.designations.map((row) => (
            <option key={row} value={row}>
              {row}
            </option>
          ))}
        </select>

        <p className="mt-1.5 text-[12px] leading-relaxed text-muted-foreground">
          {noRoster
            ? "Nobody on the roster has a designation yet. Set one for each person on Team & permissions, then come back."
            : settings.effectiveDesignation
              ? `Leads currently rotate to: ${settings.effectiveDesignation}.`
              : "Nothing rotates until a designation is chosen and someone on the roster carries it."}
        </p>
      </div>

      <div className="flex items-start justify-between gap-4">
        <div>
          <Label htmlFor="auto-assign">Assign the conversation</Label>
          <p className="mt-1 text-[12px] leading-relaxed text-muted-foreground">
            The lead is handed to the next person in rotation, so it appears in
            their inbox the moment it becomes interested.
          </p>
        </div>
        <Switch
          checked={autoAssign}
          disabled={busy}
          id="auto-assign"
          onCheckedChange={setAutoAssign}
        />
      </div>

      <div className="flex items-start justify-between gap-4">
        <div>
          <Label htmlFor="auto-task">Open a follow-up task</Label>
          <p className="mt-1 text-[12px] leading-relaxed text-muted-foreground">
            Every interested lead gets a task with a deadline, so nobody has to
            remember it.
          </p>
        </div>
        <Switch
          checked={autoTask}
          disabled={busy}
          id="auto-task"
          onCheckedChange={setAutoTask}
        />
      </div>

      <div>
        <Label htmlFor="due-hours">Close the follow-up within</Label>
        <div className="mt-1.5 flex items-center gap-2">
          <input
            className="h-9 w-24 rounded-lg border border-input bg-background px-3 text-[13.5px] text-foreground tabular-nums shadow-xs outline-none focus-visible:border-ring focus-visible:ring-ring/30 focus-visible:ring-[3px]"
            disabled={busy}
            id="due-hours"
            inputMode="numeric"
            max={720}
            min={1}
            onChange={(event) => setDueHours(event.target.value)}
            type="number"
            value={dueHours}
          />
          <span className="text-[12.5px] text-muted-foreground">hours</span>
        </div>
      </div>

      <div className="border-t border-border pt-4">
        <Label htmlFor="alert-template">Alert the team on personal WhatsApp</Label>
        <p className="mt-1 text-[12px] leading-relaxed text-muted-foreground">
          When a customer asks about a price or about the product, a message goes
          out from this business number to the WhatsApp of whoever the lead
          belongs to — its assignee, else the next employee in rotation, and only
          the owner once no employee can be reached. It is a plain text while the
          employee&apos;s own 24-hour window is open, and the approved template
          below otherwise. Leave the template empty to switch it off.
        </p>

        <div className="mt-2 grid gap-2 sm:grid-cols-[1fr_7rem]">
          <input
            className={FIELD}
            disabled={busy}
            id="alert-template"
            onChange={(event) => setAlertTemplate(event.target.value)}
            placeholder="lead_alert"
            spellCheck={false}
            value={alertTemplate}
          />
          <input
            aria-label="Template language"
            className={FIELD}
            disabled={busy}
            onChange={(event) => setAlertLanguage(event.target.value)}
            placeholder="en"
            spellCheck={false}
            value={alertLanguage}
          />
        </div>

        <p className="mt-1.5 text-[12px] leading-relaxed text-muted-foreground">
          Meta has to approve the template first, and its body needs four
          variables in this order: the employee&apos;s first name, the
          customer&apos;s name, the customer&apos;s number, and the question. It is
          the fallback outside the window, and the only message WhatsApp lets a
          business start then, so it is still required.
        </p>
      </div>

      <div className="flex items-start justify-between gap-4">
        <div>
          <Label htmlFor="alert-price">When they ask the price</Label>
          <p className="mt-1 text-[12px] leading-relaxed text-muted-foreground">
            &ldquo;Price&rdquo;, &ldquo;how much&rdquo;, &ldquo;quotation&rdquo;,
            &ldquo;rate&rdquo; and their equivalents in Hindi, Telugu and Tamil.
          </p>
        </div>
        <Switch
          checked={alertPrice}
          disabled={busy}
          id="alert-price"
          onCheckedChange={setAlertPrice}
        />
      </div>

      <div className="flex items-start justify-between gap-4">
        <div>
          <Label htmlFor="alert-details">When they ask for details</Label>
          <p className="mt-1 text-[12px] leading-relaxed text-muted-foreground">
            &ldquo;Details&rdquo;, &ldquo;specifications&rdquo;,
            &ldquo;catalogue&rdquo;, &ldquo;brochure&rdquo;, sizes, finishes and
            warranty.
          </p>
        </div>
        <Switch
          checked={alertDetails}
          disabled={busy}
          id="alert-details"
          onCheckedChange={setAlertDetails}
        />
      </div>

      <Button disabled={busy} size="sm" type="submit">
        {busy ? <Loader2 className="animate-spin" aria-hidden="true" /> : null}
        Save routing
      </Button>
    </form>
  );
}
