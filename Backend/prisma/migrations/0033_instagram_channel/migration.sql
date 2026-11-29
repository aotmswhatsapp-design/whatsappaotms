-- One identity row per channel account, so Conversation, Agent and everything
-- downstream keep a single foreign key whichever channel answers.
--
-- The parents are created by copying `whatsapp_accounts` with the SAME uuid.
-- That is why no row in conversations, messages, contacts or agents is
-- rewritten: a UUID that does not change cannot break a foreign key.
--
-- Hand-written like every migration here: the SQL is the source of truth and
-- is applied with `prisma migrate deploy`, never `migrate dev` or `db push`.

CREATE TYPE "Channel" AS ENUM ('WHATSAPP', 'INSTAGRAM');
CREATE TYPE "InstagramStatus" AS ENUM ('CONNECTED', 'TOKEN_EXPIRED', 'PERMISSION_MISSING', 'DISCONNECTED');
CREATE TYPE "ChannelJobKind" AS ENUM ('COMMENT', 'MESSAGE', 'POSTBACK', 'TOKEN_REFRESH');
CREATE TYPE "ChannelJobStatus" AS ENUM ('PENDING', 'RUNNING', 'DONE', 'FAILED');
CREATE TYPE "InstagramEventStatus" AS ENUM ('RECEIVED', 'FORWARDED', 'IGNORED', 'FAILED');

CREATE TABLE "channel_accounts" (
    "id" UUID NOT NULL,
    "workspace_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "channel" "Channel" NOT NULL,
    "external_id" TEXT NOT NULL,
    "label" TEXT,
    "last_event_at" TIMESTAMP(3),
    "event_count" INTEGER NOT NULL DEFAULT 0,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "channel_accounts_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "channel_accounts_channel_external_id_key"
    ON "channel_accounts"("channel", "external_id");
CREATE INDEX "channel_accounts_workspace_id_channel_idx"
    ON "channel_accounts"("workspace_id", "channel");

ALTER TABLE "channel_accounts" ADD CONSTRAINT "channel_accounts_workspace_id_fkey"
    FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id")
    ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "instagram_accounts" (
    "id" UUID NOT NULL,
    "username" TEXT,
    "account_type" TEXT,
    "access_token_cipher" TEXT,
    "token_expires_at" TIMESTAMP(3),
    "webhook_subscribed_at" TIMESTAMP(3),
    "webhook_verified_at" TIMESTAMP(3),
    "status" "InstagramStatus" NOT NULL DEFAULT 'CONNECTED',
    "status_reason" TEXT,
    "graph_version" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "instagram_accounts_pkey" PRIMARY KEY ("id")
);

ALTER TABLE "instagram_accounts" ADD CONSTRAINT "instagram_accounts_id_fkey"
    FOREIGN KEY ("id") REFERENCES "channel_accounts"("id")
    ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "channel_jobs" (
    "id" UUID NOT NULL,
    "workspace_id" UUID NOT NULL,
    "channel_account_id" UUID NOT NULL,
    "kind" "ChannelJobKind" NOT NULL,
    "payload" JSONB NOT NULL,
    "dedupe_key" TEXT NOT NULL,
    "status" "ChannelJobStatus" NOT NULL DEFAULT 'PENDING',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "run_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "locked_at" TIMESTAMP(3),
    "last_error" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "channel_jobs_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "channel_jobs_dedupe_key_key" ON "channel_jobs"("dedupe_key");
CREATE INDEX "channel_jobs_status_run_at_idx" ON "channel_jobs"("status", "run_at");
CREATE INDEX "channel_jobs_workspace_id_created_at_idx" ON "channel_jobs"("workspace_id", "created_at");

ALTER TABLE "channel_jobs" ADD CONSTRAINT "channel_jobs_channel_account_id_fkey"
    FOREIGN KEY ("channel_account_id") REFERENCES "channel_accounts"("id")
    ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "instagram_events" (
    "id" UUID NOT NULL,
    "channel_account_id" UUID,
    "workspace_id" UUID,
    "field" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "status" "InstagramEventStatus" NOT NULL DEFAULT 'RECEIVED',
    "reason" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "instagram_events_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "instagram_events_workspace_id_created_at_idx"
    ON "instagram_events"("workspace_id", "created_at");
CREATE INDEX "instagram_events_status_created_at_idx"
    ON "instagram_events"("status", "created_at");

CREATE TABLE "webhook_handshakes" (
    "channel" "Channel" NOT NULL,
    "verified_at" TIMESTAMP(3),
    "last_attempt_at" TIMESTAMP(3),
    "last_attempt_hint" TEXT,
    "last_attempt_ok" BOOLEAN,
    "updated_at" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "webhook_handshakes_pkey" PRIMARY KEY ("channel")
);

-- One parent per existing number, with the SAME id. Nothing downstream moves.
INSERT INTO "channel_accounts" ("id", "workspace_id", "user_id", "channel",
                                "external_id", "label", "created_at", "updated_at")
SELECT "id", "workspace_id", "user_id", 'WHATSAPP'::"Channel", "phone_number_id",
       "label", "created_at", "updated_at"
FROM "whatsapp_accounts";

-- The child keeps its primary key and becomes the foreign key.
ALTER TABLE "whatsapp_accounts" ADD CONSTRAINT "whatsapp_accounts_id_fkey"
    FOREIGN KEY ("id") REFERENCES "channel_accounts"("id")
    ON DELETE CASCADE ON UPDATE CASCADE;

-- The two relations that used to name whatsapp_accounts directly.
ALTER TABLE "conversations" DROP CONSTRAINT "conversations_account_id_fkey";
ALTER TABLE "conversations" ADD CONSTRAINT "conversations_account_id_fkey"
    FOREIGN KEY ("account_id") REFERENCES "channel_accounts"("id")
    ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "agents" RENAME COLUMN "whatsapp_account_id" TO "channel_account_id";
ALTER TABLE "agents" DROP CONSTRAINT "agents_whatsapp_account_id_fkey";
ALTER TABLE "agents" ADD CONSTRAINT "agents_channel_account_id_fkey"
    FOREIGN KEY ("channel_account_id") REFERENCES "channel_accounts"("id")
    ON DELETE CASCADE ON UPDATE CASCADE;
-- Postgres does not rename an index with its column, so this one would diverge
-- from the Prisma model on the next `migrate diff`.
ALTER INDEX "agents_whatsapp_account_id_is_active_idx"
    RENAME TO "agents_channel_account_id_is_active_idx";

ALTER TABLE "contacts" ADD COLUMN "handle" TEXT;

-- Verify after deploy:
--   SELECT (SELECT count(*) FROM whatsapp_accounts) AS children,
--          (SELECT count(*) FROM channel_accounts WHERE channel = 'WHATSAPP') AS parents;
--   -- children must equal parents
--   SELECT count(*) FROM conversations;  -- unchanged from before the deploy