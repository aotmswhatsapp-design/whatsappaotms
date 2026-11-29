-- Which kind of message each lead alert actually was.
--
-- Every alert used to be a template, on the assumption that an employee had
-- never written to the business number and so no 24-hour window was open. That
-- assumption was wrong in production: an employee who messages the business
-- number opens a window in which a plain text is both legal and unbilled. That
-- text is the only way to tell someone about a lead while the account is
-- blocked from billable messages (131042 "Business eligibility payment issue").
--
-- `channel` records what went out, so the delivery log cannot present a free-form
-- text as if an approved template had carried it. Existing rows are templates by
-- definition — nothing else could have produced them — hence the default.
--
-- The template columns become nullable because a text alert has neither a name
-- nor a language. Writing '' there would be a lie dressed up as a value: it
-- would read as a template literally named "".
--
-- Hand-written like every migration here: the SQL is the source of truth and is
-- applied with `prisma migrate deploy` (never `migrate dev` or `db push`).

ALTER TABLE "lead_alerts"
    ADD COLUMN "channel" TEXT NOT NULL DEFAULT 'TEMPLATE',
    ALTER COLUMN "template_name" DROP NOT NULL,
    ALTER COLUMN "template_language" DROP NOT NULL;