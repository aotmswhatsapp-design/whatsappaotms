// Read-only: is the personal-WhatsApp alert wired for aotmswhatsapp@gmail.com,
// and is anything in the data stopping it?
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
/** Shows a string's exact bytes, so a trailing space or a "+" is visible. */
const show = (v) => (v === null || v === undefined ? "null" : JSON.stringify(v));

/* 1. Every workspace, and what is inside it ------------------------------- */
const workspaces = await prisma.workspace.findMany({
  orderBy: { createdAt: "asc" },
  select: {
    id: true,
    name: true,
    ownerId: true,
    createdAt: true,
    owner: { select: { email: true } },
    _count: {
      select: {
        members: true,
        contacts: true,
        conversations: true,
        agents: true,
        whatsapp: true,
      },
    },
  },
});

console.log("== Workspaces ==");
for (const ws of workspaces) {
  console.log(
    `  ${ws.createdAt.toISOString().slice(0, 19)} ${ws.id.slice(0, 8)} ` +
      `${show(ws.name)} owner=${ws.owner.email} ` +
      `members=${ws._count.members} numbers=${ws._count.whatsapp} ` +
      `contacts=${ws._count.contacts} convs=${ws._count.conversations} agents=${ws._count.agents}`,
  );
}

/* 2. The account in question, and every membership it holds --------------- */
console.log("\n== aotmswhatsapp@gmail.com ==");
const user = await prisma.user.findFirst({
  where: { email: { equals: "aotmswhatsapp@gmail.com", mode: "insensitive" } },
  select: {
    id: true,
    email: true,
    fullName: true,
    createdAt: true,
    memberships: {
      orderBy: { createdAt: "asc" },
      select: {
        workspaceId: true,
        role: true,
        designation: true,
        personalWhatsApp: true,
        createdAt: true,
        workspace: { select: { name: true } },
      },
    },
  },
});

if (!user) {
  console.log("  NO SUCH USER");
} else {
  console.log(`  id=${user.id} name=${show(user.fullName)}`);
  // The app opens the OLDEST membership; that is the one a profile edit hits.
  user.memberships.forEach((m, index) => {
    console.log(
      `  ${index === 0 ? "OPENS" : "     "} ${m.createdAt.toISOString().slice(0, 19)} ` +
        `${m.workspace.name} | ${m.role} | designation=${show(m.designation)} ` +
        `| number=${show(m.personalWhatsApp)}`,
    );
  });
}

/* 3. The alert switch, per workspace -------------------------------------- */
console.log("\n== crm_settings ==");
const settings = await prisma.crmSettings.findMany({
  include: { workspace: { select: { name: true } } },
});
if (settings.length === 0) {
  console.log("  NO ROWS — every workspace is on defaults, so alertTemplateName is null");
}
for (const row of settings) {
  console.log(
    `  ${row.workspace.name} | designation=${show(row.leadDesignation)} ` +
      `autoAssign=${row.autoAssign} alertTemplate=${show(row.alertTemplateName)} ` +
      `lang=${show(row.alertTemplateLanguage)} price=${row.alertOnPrice} details=${row.alertOnDetails}`,
  );
}

/* 4. Templates Meta has approved, per workspace --------------------------- */
console.log("\n== approved templates ==");
const templates = await prisma.messageTemplate.findMany({
  where: { status: "APPROVED" },
  select: { name: true, language: true, category: true, workspace: { select: { name: true } } },
});
if (templates.length === 0) console.log("  none");
for (const row of templates) {
  console.log(`  ${row.workspace.name} | ${row.name} | ${row.language} | ${row.category}`);
}

/* 5. Every alert ever written -------------------------------------------- */
console.log("\n== lead_alerts ==");
const alerts = await prisma.leadAlert.findMany({ orderBy: { createdAt: "desc" }, take: 10 });
if (alerts.length === 0) console.log("  none — nothing was ever attempted");
for (const row of alerts) {
  console.log(`  ${row.createdAt.toISOString().slice(0, 19)} ${JSON.stringify(row)}`);
}

/* 6. Where the live threads sit, and who owns them ----------------------- */
console.log("\n== recent conversations ==");
const conversations = await prisma.conversation.findMany({
  orderBy: { lastMessageAt: "desc" },
  take: 12,
  select: {
    id: true,
    status: true,
    aiPausedAt: true,
    aiPauseReason: true,
    lastMessageAt: true,
    assignedToUserId: true,
    workspace: { select: { name: true } },
    contact: { select: { profileName: true, waId: true } },
    account: { select: { verifiedName: true, displayPhoneNumber: true } },
  },
});
for (const row of conversations) {
  console.log(
    `  ${row.lastMessageAt.toISOString().slice(0, 19)} ${row.workspace.name} ` +
      `${show(row.contact?.profileName)} ${show(row.contact?.waId)} | ${row.status} ` +
      `| assigned=${row.assignedToUserId ? row.assignedToUserId.slice(0, 8) : "nobody"} ` +
      `| number=${show(row.account?.displayPhoneNumber ?? row.account?.verifiedName)} ` +
      `| aiPaused=${row.aiPausedAt ? row.aiPauseReason : "no"}`,
  );
}

/* 7. Pending invitations ------------------------------------------------- */
console.log("\n== pending invitations ==");
const invites = await prisma.workspaceInvitation.findMany({
  where: { acceptedAt: null },
  orderBy: { createdAt: "desc" },
  take: 10,
  select: {
    email: true,
    role: true,
    createdAt: true,
    expiresAt: true,
    workspace: { select: { name: true } },
  },
});
if (invites.length === 0) console.log("  none");
for (const row of invites) {
  console.log(
    `  ${row.workspace.name} | ${row.email} | ${row.role} | ` +
      `sent=${row.createdAt.toISOString().slice(0, 10)} expires=${row.expiresAt.toISOString().slice(0, 10)}`,
  );
}

/* 8. The BUILD MARQUE roster, exactly as the alert reads it --------------- */
console.log("\n== BUILD MARQUE members (who the alert can reach) ==");
const marque = await prisma.workspace.findFirst({
  where: { name: "BUILD MARQUE" },
  select: {
    id: true,
    ownerId: true,
    members: {
      orderBy: { createdAt: "asc" },
      select: {
        role: true,
        designation: true,
        personalWhatsApp: true,
        lastAssignedAt: true,
        user: { select: { email: true, fullName: true } },
      },
    },
    whatsapp: {
      select: {
        label: true,
        displayPhoneNumber: true,
        verifiedName: true,
        isDefault: true,
        status: true,
      },
    },
    templates: { select: { name: true, language: true, category: true, status: true } },
  },
});

for (const row of marque.members) {
  console.log(
    `  ${row.user.email} | ${row.role}${row.user.email === marque.ownerId ? "" : ""} ` +
      `| designation=${show(row.designation)} | number=${show(row.personalWhatsApp)} ` +
      `| lastAssigned=${row.lastAssignedAt ? row.lastAssignedAt.toISOString().slice(0, 19) : "never"}`,
  );
}
console.log(`  owner user id = ${marque.ownerId}`);

console.log("\n== BUILD MARQUE numbers ==");
for (const row of marque.whatsapp) {
  console.log(
    `  ${show(row.displayPhoneNumber)} ${show(row.verifiedName)} default=${row.isDefault} status=${row.status}`,
  );
}

console.log("\n== BUILD MARQUE templates (every status) ==");
if (marque.templates.length === 0) console.log("  none synced");
for (const row of marque.templates) {
  console.log(`  ${row.name} | ${row.language} | ${row.category} | ${row.status}`);
}

/* 9. The one assigned thread, message by message -------------------------- */
console.log("\n== assigned thread in full ==");
const assigned = await prisma.conversation.findFirst({
  where: { workspaceId: marque.id, assignedToUserId: { not: null } },
  orderBy: { lastMessageAt: "desc" },
  select: {
    id: true,
    interest: true,
    interestReason: true,
    interestAt: true,
    assignedToUserId: true,
    contact: { select: { profileName: true, waId: true } },
    messages: {
      orderBy: { createdAt: "asc" },
      take: 20,
      select: { createdAt: true, direction: true, kind: true, body: true, agentId: true },
    },
  },
});
if (!assigned) {
  console.log("  no assigned thread");
} else {
  console.log(
    `  ${show(assigned.contact?.profileName)} ${assigned.contact?.waId} ` +
      `interest=${assigned.interest} (${show(assigned.interestReason)}) ` +
      `assignedTo=${assigned.assignedToUserId?.slice(0, 8)}`,
  );
  for (const m of assigned.messages) {
    const who = m.direction === "INBOUND" ? "customer" : m.agentId ? "ai" : "human";
    console.log(
      `    ${m.createdAt.toISOString().slice(11, 19)} ${who.padEnd(8)} ${m.kind.padEnd(11)} ` +
        `${(m.body ?? "").replace(/\s+/g, " ").slice(0, 70)}`,
    );
  }
}

await prisma.$disconnect();