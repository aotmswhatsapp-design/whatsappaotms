// Read-only: what each agent can actually answer from.
import { readFileSync } from "node:fs";
import { PrismaClient } from "@prisma/client";

for (const line of readFileSync("./.env", "utf8").split(/\r?\n/)) {
  const at = line.indexOf("=");
  if (at < 1 || line.trimStart().startsWith("#")) continue;
  const key = line.slice(0, at).trim();
  let value = line.slice(at + 1).trim();
  if (value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1);
  if (!process.env[key]) process.env[key] = value;
}

const prisma = new PrismaClient();

const agents = await prisma.agent.findMany({
  orderBy: { createdAt: "desc" },
  select: {
    id: true,
    name: true,
    model: true,
    isActive: true,
    workspace: { select: { name: true } },
    sources: { select: { kind: true, status: true, title: true, chunkCount: true, error: true } },
    botFlow: { select: { id: true } },
  },
});

console.log(`agents: ${agents.length}`);
for (const agent of agents) {
  const chunks = agent.sources.reduce((sum, row) => sum + row.chunkCount, 0);
  const ready = agent.sources.filter((row) => row.status === "READY").length;
  console.log(
    `\n  ${agent.workspace.name} | ${agent.name} | ${agent.model} | ` +
      `active=${agent.isActive} | flow=${agent.botFlow ? "yes" : "no"}`,
  );
  console.log(
    `    sources=${agent.sources.length} ready=${ready} chunks=${chunks}`,
  );
  for (const row of agent.sources.slice(0, 12)) {
    console.log(
      `      ${row.status.padEnd(10)} ${row.kind.padEnd(5)} chunks=${String(row.chunkCount).padEnd(4)} ` +
        `${row.title.slice(0, 60)}${row.error ? ` ERR=${row.error.slice(0, 60)}` : ""}`,
    );
  }
}

const chatTotal = await prisma.knowledgeChunk.count();
console.log(`\nknowledge chunks in total: ${chatTotal}`);

// What the customers actually typed on the runs the AI gave up on. The text
// lives on the inbound message, not on the run, so the two are joined here.
const gaveUp = await prisma.agentRun.findMany({
  where: { status: "SKIPPED", reason: { in: ["no-context", "handoff", "unavailable"] } },
  orderBy: { createdAt: "desc" },
  take: 12,
  select: {
    createdAt: true,
    reason: true,
    error: true,
    agent: { select: { name: true } },
    inboundMessageId: true,
  },
});

console.log(`\nruns the AI gave up on: ${gaveUp.length}`);
for (const run of gaveUp) {
  const inbound = run.inboundMessageId
    ? await prisma.message.findUnique({
        where: { id: run.inboundMessageId },
        select: { body: true, kind: true },
      })
    : null;
  const said = inbound
    ? `${inbound.kind}: ${(inbound.body ?? "").replace(/\s+/g, " ").slice(0, 90)}`
    : "(message row not found)";
  console.log(
    `  ${run.createdAt.toISOString().slice(0, 19)} ${run.reason.padEnd(12)} ` +
      `${run.agent.name.slice(0, 28).padEnd(28)} | ${said}`,
  );
  if (run.error) console.log(`      note: ${run.error.slice(0, 110)}`);
}

await prisma.$disconnect();