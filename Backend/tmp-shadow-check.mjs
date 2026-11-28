// Read-only: who holds more than one membership, which workspace wins, and
// whether the join screen's remove control would remove that one.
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

const rows = await prisma.workspaceMember.findMany({
  orderBy: { createdAt: "asc" },
  select: {
    userId: true,
    role: true,
    createdAt: true,
    workspaceId: true,
    user: { select: { email: true } },
    workspace: { select: { name: true, ownerId: true } },
  },
});

const byUser = new Map();
for (const row of rows) {
  const list = byUser.get(row.userId) ?? [];
  list.push(row);
  byUser.set(row.userId, list);
}

const stacked = [...byUser.values()].filter((list) => list.length > 1);

console.log(`accounts: ${byUser.size}`);
console.log(`accounts holding more than one membership: ${stacked.length}\n`);

for (const list of stacked) {
  const [first] = list;
  console.log(`${first.user.email} — ${list.length} workspaces, oldest wins`);

  const others = await prisma.workspaceMember.count({
    where: { workspaceId: first.workspaceId, userId: { not: first.userId } },
  });

  const [numbers, contacts, conversations, messages] = await Promise.all([
    prisma.whatsAppAccount.count({ where: { workspaceId: first.workspaceId } }),
    prisma.contact.count({ where: { workspaceId: first.workspaceId } }),
    prisma.conversation.count({ where: { workspaceId: first.workspaceId } }),
    prisma.message.count({ where: { workspaceId: first.workspaceId } }),
  ]);

  list.forEach((row, index) => {
    console.log(
      `  ${index === 0 ? "OPENS" : "     "} ${row.createdAt.toISOString()} ` +
        `${row.role.padEnd(6)} ${row.workspace.name} ` +
        `(creator=${row.workspace.ownerId === row.userId ? "this account" : "someone else"})`,
    );
  });

  console.log(
    `  remove control: ${first.workspace.ownerId === first.userId && others === 0 ? "OFFERED" : "REFUSED"}` +
      ` — holds ${numbers} numbers, ${contacts} contacts, ${conversations} conversations, ${messages} messages, ${others} other members\n`,
  );
}

await prisma.$disconnect();