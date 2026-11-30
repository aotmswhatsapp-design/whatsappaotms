-- The model an agent answers with: OpenAI's catalogue, not the router's.
--
-- `gpt-5.4-mini` was never a model anyone served. Sent to the router as stored
-- it 404'd on every reply, on a path that had already spent its latency, so the
-- guard in `ai.chat.ts` quietly replaced it with the deployment-wide default —
-- and every workspace answered from whatever model that happened to be.
--
-- So the default changes, and the rows that inherited the old one are rewritten
-- with it. Only that exact value is touched: a tenant who typed their own model
-- id keeps it, and a router id left over from the old provider is left alone
-- for the same guard to replace at call time rather than rewritten in place.
--
-- Hand-written like every migration here: the SQL is the source of truth and
-- is applied with `prisma migrate deploy`, never `migrate dev` or `db push`.

ALTER TABLE "agents" ALTER COLUMN "model" SET DEFAULT 'gpt-4o-mini';

UPDATE "agents" SET "model" = 'gpt-4o-mini' WHERE "model" = 'gpt-5.4-mini';
