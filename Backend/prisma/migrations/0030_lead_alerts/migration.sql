-- Lead alerts: an approved template, sent from the business number to the
-- personal WhatsApp of the person who owns the lead, when a customer asks
-- about price or details.
--
-- Hand-written like every migration here: the SQL is the source of truth and
-- is applied with `prisma migrate deploy` (never `migrate dev` or `db push`).
--
-- The feature ships switched off. `alert_template_name` is null until an owner
-- names a template, and nothing is sent while it is null — which is also why
-- every existing row needs no backfill.

ALTER TABLE "crm_settings"
    ADD COLUMN "alert_template_name" TEXT,
    ADD COLUMN "alert_template_language" TEXT NOT NULL DEFAULT 'en',
    ADD COLUMN "alert_on_price" BOOLEAN NOT NULL DEFAULT true,
    ADD COLUMN "alert_on_details" BOOLEAN NOT NULL DEFAULT true;

CREATE TABLE "lead_alerts" (
    "id" UUID NOT NULL,
    "workspace_id" UUID NOT NULL,
    "conversation_id" UUID NOT NULL,
    "recipient_user_id" UUID,
    -- The digits the template was addressed to. Kept on the row so it still
    -- explains itself after the member's number is changed or cleared.
    "recipient_phone" TEXT NOT NULL,
    -- `price` or `details`: which question fired it.
    "kind" TEXT NOT NULL,
    "template_name" TEXT NOT NULL,
    "template_language" TEXT NOT NULL,
    -- `SENT`, or `FAILED` with Meta's own sentence in `error`.
    "status" TEXT NOT NULL DEFAULT 'SENT',
    "error" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "lead_alerts_pkey" PRIMARY KEY ("id")
);

-- The only read is the dedupe: the newest alert for one thread. The second
-- index is for reviewing a workspace's alerts, newest first.
CREATE INDEX "lead_alerts_conversation_id_created_at_idx"
    ON "lead_alerts" ("conversation_id", "created_at" DESC);
CREATE INDEX "lead_alerts_workspace_id_created_at_idx"
    ON "lead_alerts" ("workspace_id", "created_at");

-- Deleting a workspace or a thread takes its alerts with it, like every other
-- tenant row; an employee leaving keeps the audit trail and frees the name.
ALTER TABLE "lead_alerts"
    ADD CONSTRAINT "lead_alerts_workspace_id_fkey"
    FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id")
    ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "lead_alerts"
    ADD CONSTRAINT "lead_alerts_conversation_id_fkey"
    FOREIGN KEY ("conversation_id") REFERENCES "conversations"("id")
    ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "lead_alerts"
    ADD CONSTRAINT "lead_alerts_recipient_user_id_fkey"
    FOREIGN KEY ("recipient_user_id") REFERENCES "users"("id")
    ON DELETE SET NULL ON UPDATE CASCADE;