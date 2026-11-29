-- Delivery proof for lead alerts.
--
-- `SENT` used to mean "Meta answered 200", which is not delivery. Meta accepts a
-- template, returns a wamid, and may refuse the message afterwards with a status
-- webhook — a webhook that had no row to land on, because the wamid was thrown
-- away. The alert then read `SENT` forever while nobody had been told anything.
--
-- Storing the wamid makes that status matchable, and `PENDING` replaces the
-- claim that a send with no receipt yet is a success.
--
-- Hand-written like every migration here: the SQL is the source of truth and is
-- applied with `prisma migrate deploy` (never `migrate dev` or `db push`).
--
-- No backfill. Rows written before this migration never stored a wamid, and Meta
-- exposes no lookup by recipient or time, so their true delivery state is
-- unknowable. They keep whatever they said, which is as much as was ever known —
-- the UI marks a row with no wamid as unconfirmed rather than delivered.

ALTER TABLE "lead_alerts"
    ADD COLUMN "wamid" TEXT,
    -- Meta's numeric code on a failure, beside its sentence.
    ADD COLUMN "error_code" TEXT,
    -- Stamped only by the webhook that reports each step.
    ADD COLUMN "sent_at" TIMESTAMP(3),
    ADD COLUMN "delivered_at" TIMESTAMP(3),
    ADD COLUMN "read_at" TIMESTAMP(3),
    ALTER COLUMN "status" SET DEFAULT 'PENDING';

-- One wamid belongs to one send, so a status webhook can address exactly one
-- row. Nullable and unique is deliberate: Postgres permits any number of nulls,
-- which is what a send Meta refused outright leaves behind.
CREATE UNIQUE INDEX "lead_alerts_wamid_key" ON "lead_alerts"("wamid");