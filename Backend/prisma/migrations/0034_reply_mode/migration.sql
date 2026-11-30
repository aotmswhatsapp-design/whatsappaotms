-- Whether the AI answers every customer, or only the numbers a person listed.
--
-- LIVE is the default, so applying this changes no behaviour: every thread a
-- workspace answers today it still answers. TEST is the operator saying "wire
-- this up for real, but only talk to me until I say otherwise".
--
-- The list lives on the workspace rather than on the agent because it is a
-- property of the account's willingness to talk to strangers, not of any one
-- prompt. Two agents on one number share it, exactly as they share the Inbox.
--
-- Hand-written like every migration here: the SQL is the source of truth and
-- is applied with `prisma migrate deploy`, never `migrate dev` or `db push`.

CREATE TYPE "ReplyMode" AS ENUM ('TEST', 'LIVE');

ALTER TABLE "workspaces"
    ADD COLUMN "reply_mode" "ReplyMode" NOT NULL DEFAULT 'LIVE',
    ADD COLUMN "allowed_numbers" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
