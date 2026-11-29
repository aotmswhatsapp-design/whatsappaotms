"use client";

import * as React from "react";
import { Bell, Loader2, RefreshCw } from "lucide-react";

import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/workspace/empty-state";
import { cn } from "@/lib/utils";

import {
  ApiError,
  fetchLeadAlerts,
  type AlertDelivery,
  type AlertKind,
} from "../api";
import { shortStamp } from "../format";

const KIND_LABELS: Record<AlertKind, string> = {
  price: "Price question",
  details: "Details request",
  handoff: "Handoff",
};

type Tone = "failed" | "waiting" | "done";

const TONES: Record<Tone, string> = {
  failed: "border-destructive/40 bg-destructive/10 text-destructive",
  waiting: "border-warning/40 bg-warning-soft text-warning",
  done: "border-lime/40 bg-lime-soft text-lime",
};

/** Meta keeps numbers in full international form; the leading + makes it read as one. */
function dialable(phone: string): string {
  const digits = phone.replace(/\D/g, "");

  return digits ? `+${digits}` : "no number";
}

/**
 * One row's verdict, and the sentence that stops it claiming too much.
 *
 * Only `DELIVERED` and `READ` are receipts from the employee's phone. Meta
 * accepting the request proves nothing about arrival, so `PENDING` says so in
 * words, and a row recorded before receipts were tracked is called unconfirmed
 * rather than delivered.
 */
function describe(alert: AlertDelivery): {
  label: string;
  tone: Tone;
  detail: string;
} {
  if (alert.status === "FAILED") {
    const reason = alert.error ?? "Meta refused this message.";
    return {
      label: "Not delivered",
      tone: "failed",
      detail: alert.errorCode ? `${reason} (code ${alert.errorCode})` : reason,
    };
  }

  if (alert.status === "READ") {
    const read = alert.readAt ? `Read ${shortStamp(alert.readAt)}` : "Read";
    return {
      label: "Read",
      tone: "done",
      detail: alert.deliveredAt
        ? `${read}, delivered ${shortStamp(alert.deliveredAt)}`
        : read,
    };
  }

  if (alert.status === "DELIVERED") {
    return {
      label: "Delivered",
      tone: "done",
      detail: alert.deliveredAt
        ? `Delivered ${shortStamp(alert.deliveredAt)}`
        : "Delivered to the employee's phone.",
    };
  }

  if (alert.status === "SENT") {
    // `SENT` is Meta's own "on its way" receipt, not an arrival.
    return alert.trackable
      ? {
          label: "Sent",
          tone: "waiting",
          detail: alert.sentAt
            ? `Sent ${shortStamp(alert.sentAt)}; delivery not confirmed yet.`
            : "Sent; delivery not confirmed yet.",
        }
      : {
          label: "Unconfirmed",
          tone: "waiting",
          detail:
            "Recorded before delivery receipts were tracked, so nothing can prove it arrived.",
        };
  }

  if (alert.status === "PENDING") {
    return alert.trackable
      ? {
          label: "Pending",
          tone: "waiting",
          detail: "Meta accepted it. No delivery receipt yet — it has not arrived.",
        }
      : {
          label: "Unconfirmed",
          tone: "waiting",
          detail: "No message id was stored, so no receipt can ever confirm it.",
        };
  }

  return {
    label: String(alert.status),
    tone: "waiting",
    detail: "An unfamiliar status; read it as unconfirmed.",
  };
}

/**
 * The delivery log: what the team was sent, and what Meta says became of it.
 *
 * Delivery is asynchronous — the row exists the moment Meta accepts it, and a
 * receipt lands minutes later — so the card re-reads on demand instead of
 * pretending its first answer is final.
 */
export function AlertDeliveryLog() {
  const [alerts, setAlerts] = React.useState<AlertDelivery[] | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const [attempt, setAttempt] = React.useState(0);
  const [busy, setBusy] = React.useState(false);

  React.useEffect(() => {
    let active = true;

    fetchLeadAlerts()
      .then(({ alerts: rows }) => {
        if (!active) return;
        setAlerts(rows);
        setError(null);
      })
      .catch((caught: unknown) => {
        if (!active) return;
        setError(
          caught instanceof ApiError
            ? caught.message
            : "The delivery log could not be read.",
        );
      })
      .finally(() => {
        if (active) setBusy(false);
      });

    return () => {
      active = false;
    };
  }, [attempt]);

  return (
    <section
      aria-labelledby="alert-delivery-heading"
      className="max-w-xl rounded-xl border border-border bg-card p-4"
    >
      <div className="flex items-start justify-between gap-4">
        <div>
          <h3
            className="text-[13.5px] font-semibold text-foreground"
            id="alert-delivery-heading"
          >
            Notification delivery
          </h3>
          <p className="mt-1 text-[12px] leading-relaxed text-muted-foreground">
            What Meta reports for each alert sent to the team. Meta accepting a
            message is not delivery; only a receipt from the employee&apos;s
            phone says delivered or read.
          </p>
        </div>

        <Button
          disabled={busy}
          onClick={() => {
            // The spinner belongs to the click that asked for it: setting it
            // inside the effect would cascade a render before the read starts.
            setBusy(true);
            setAttempt((value) => value + 1);
          }}
          size="sm"
          type="button"
          variant="outline"
        >
          {busy ? (
            <Loader2 className="animate-spin" aria-hidden="true" />
          ) : (
            <RefreshCw aria-hidden="true" />
          )}
          Check again
        </Button>
      </div>

      {error ? (
        <p
          className="mt-3 rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-2 text-[12.5px] text-destructive"
          role="alert"
        >
          {error}
        </p>
      ) : null}

      {alerts === null ? (
        error ? null : (
          <p className="mt-4 text-[12.5px] text-muted-foreground">
            Reading the log…
          </p>
        )
      ) : alerts.length === 0 ? (
        <EmptyState
          className="mt-4 px-4 py-8"
          description="A handoff, a price question or a details request sends one. Nothing has gone out yet."
          icon={Bell}
          title="No notifications yet"
        />
      ) : (
        <ul className="mt-3 divide-y divide-border">
          {alerts.map((alert) => (
            <AlertRow alert={alert} key={alert.id} />
          ))}
        </ul>
      )}
    </section>
  );
}

function AlertRow({ alert }: { alert: AlertDelivery }) {
  const { label, tone, detail } = describe(alert);
  const customer =
    alert.customerName ??
    (alert.customerWaId ? dialable(alert.customerWaId) : "a customer");

  return (
    <li className="flex flex-wrap items-start justify-between gap-x-4 gap-y-1 py-3">
      <div className="min-w-0">
        <p className="text-[13px] font-medium text-foreground">
          {KIND_LABELS[alert.kind] ?? alert.kind}
          <span className="font-normal text-muted-foreground"> · {customer}</span>
        </p>
        <p className="mt-0.5 text-[12px] leading-relaxed text-muted-foreground">
          To {alert.recipientName ?? "an employee"} at{" "}
          <span className="tabular-nums">{dialable(alert.recipientPhone)}</span>
          {" · "}
          {/* Which channel carried it: a free-form text needs no approved
              wording, so naming a template here would be a false claim. */}
          {alert.channel === "TEXT"
            ? "free-form text"
            : (alert.templateName ?? "template")}
          {" · "}
          {shortStamp(alert.createdAt)}
        </p>
        <p
          className={cn(
            "mt-1 text-[12px] leading-relaxed",
            tone === "failed" ? "text-destructive" : "text-muted-foreground",
          )}
        >
          {detail}
        </p>
      </div>

      <span
        className={cn(
          "mt-0.5 shrink-0 rounded-full border px-2 py-0.5 text-[11px] font-medium",
          TONES[tone],
        )}
      >
        {label}
      </span>
    </li>
  );
}