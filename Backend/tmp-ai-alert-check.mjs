// Read-only: why the agent hands off, and why the personal-WhatsApp alert is
// silent. Neither query writes anything.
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

console.log("== CRM settings (the alert switch) ==");
const settings = await prisma.crmSettings.findMany();
console.log(`rows: ${settings.length}`);
for (const row of settings) {
  console.log(
    `  ws=${row.workspaceId.slice(0, 8)} template=${row.alertTemplateName ?? "(off)"} ` +
      `lang=${row.alertTemplateLanguage} price=${row.alertOnPrice} details=${row.alertOnDetails} ` +
      `designation=${row.leadDesignation ?? "-"} autoAssign=${row.autoAssign}`,
  );
}

console.log("\n== Members with a designation or personal number ==");
const members = await prisma.workspaceMember.findMany({
  where: {
    OR: [{ designation: { not: null } }, { personalWhatsApp: { not: null } }],
  },
  select: {
    role: true,
    designation: true,
    personalWhatsApp: true,
    workspace: { select: { name: true } },
    user: { select: { email: true } },
  },
});
console.log(`rows: ${members.length}`);
for (const row of members) {
  console.log(
    `  ${row.workspace.name} | ${row.user.email} | ${row.role} | ` +
      `designation=${row.designation ?? "-"} | number=${row.personalWhatsApp ?? "-"}`,
  );
}

console.log("\n== Templates Meta has approved ==");
const templates = await prisma.messageTemplate.findMany({
  where: { status: "APPROVED" },
  select: { name: true, language: true, category: true, workspaceId: true },
});
console.log(`rows: ${templates.length}`);
for (const row of templates) {
  console.log(
    `  ${row.name} | ${row.language} | ${row.category} | ws=${row.workspaceId.slice(0, 8)}`,
  );
}

console.log("\n== Lead alerts written so far ==");
const alerts = await prisma.leadAlert.findMany({
  orderBy: { createdAt: "desc" },
  take: 10,
  select: {
    createdAt: true,
    kind: true,
    status: true,
    error: true,
    recipientPhone: true,
    templateName: true,
  },
});
console.log(`rows: ${alerts.length}`);
for (const row of alerts) {
  console.log(
    `  ${row.createdAt.toISOString()} ${row.kind} ${row.status} ` +
      `to=${row.recipientPhone} tpl=${row.templateName} err=${row.error ?? "-"}`,
  );
}

console.log("\n== Last 15 agent runs (why the AI spoke or handed off) ==");
const runs = await prisma.agentRun.findMany({
  orderBy: { createdAt: "desc" },
  take: 15,
  select: {
    createdAt: true,
    status: true,
    reason: true,
    error: true,
    agent: { select: { name: true } },
  },
});
for (const row of runs) {
  console.log(
    `  ${row.createdAt.toISOString()} ${row.status.padEnd(7)} ` +
      `reason=${row.reason ?? "-"} agent=${row.agent?.name ?? "-"} ` +
      `err=${(row.error ?? "-").slice(0, 120)}`,
  );
}

console.log("\n== Threads the AI is paused on ==");
const paused = await prisma.conversation.groupBy({
  by: ["aiPauseReason"],
  where: { aiPausedAt: { not: null } },
  _count: { _all: true },
});
for (const row of paused) {
  console.log(`  ${row.aiPauseReason ?? "(none)"}: ${row._count._all}`);
}

await prisma.$disconnect();