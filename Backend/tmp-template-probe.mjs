// Read-only probe: which WhatsApp templates exist, and are they approved?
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

const rows = await prisma.messageTemplate.findMany({
  select: {
    workspaceId: true,
    name: true,
    language: true,
    status: true,
    category: true,
    components: true,
  },
  orderBy: [{ name: "asc" }],
});

console.log("templates:", rows.length);
for (const row of rows) {
  const body = JSON.stringify(row.components ?? null).slice(0, 240);
  console.log(
    `- ${row.status} | ${row.name} | ${row.language} | ${row.category} | ws=${row.workspaceId.slice(0, 8)} | ${body}`,
  );
}

const workspaces = await prisma.workspace.findMany({
  select: { id: true, name: true, slug: true },
  orderBy: { createdAt: "asc" },
});
console.log("\nworkspaces:", workspaces.length);
for (const ws of workspaces) {
  const members = await prisma.workspaceMember.findMany({
    where: { workspaceId: ws.id },
    select: {
      role: true,
      designation: true,
      personalWhatsApp: true,
      lastAssignedAt: true,
      user: { select: { fullName: true } },
    },
  });
  console.log(`\n${ws.name} (${ws.slug})`);
  for (const m of members) {
    console.log(
      `  ${m.role.padEnd(7)} | ${(m.designation ?? "-").padEnd(18)} | personal=${m.personalWhatsApp ?? "-"} | ${m.user.fullName}`,
    );
  }
}

await prisma.$disconnect();