// Read-only check: is the lead-alert feature installed, and is anything on?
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

const columns = await prisma.$queryRaw`
  SELECT table_name, column_name, data_type, is_nullable, column_default
    FROM information_schema.columns
   WHERE table_name IN ('crm_settings', 'lead_alerts')
   ORDER BY table_name, ordinal_position
`;

console.log(`columns: ${columns.length}`);
for (const row of columns) {
  console.log(
    `  ${row.table_name}.${row.column_name} ${row.data_type} ` +
      `null=${row.is_nullable} default=${row.column_default ?? "-"}`,
  );
}

const settings = await prisma.crmSettings.findMany({
  select: {
    workspaceId: true,
    alertTemplateName: true,
    alertTemplateLanguage: true,
    alertOnPrice: true,
    alertOnDetails: true,
  },
});
console.log(`\ncrm_settings rows: ${settings.length}`);
for (const row of settings) {
  console.log(
    `  ws=${row.workspaceId.slice(0, 8)} template=${row.alertTemplateName ?? "-"} ` +
      `${row.alertTemplateLanguage} price=${row.alertOnPrice} details=${row.alertOnDetails}`,
  );
}

const alerts = await prisma.leadAlert.count();
console.log(`\nlead_alerts rows: ${alerts}`);

const approved = await prisma.messageTemplate.count({ where: { status: "APPROVED" } });
const staffed = await prisma.workspaceMember.count({
  where: { role: { not: "OWNER" }, designation: { not: null } },
});
const withNumber = await prisma.workspaceMember.count({
  where: { personalWhatsApp: { not: null } },
});

console.log(`approved templates: ${approved}`);
console.log(`members (not owner) with a designation: ${staffed}`);
console.log(`members with a personal number: ${withNumber}`);

await prisma.$disconnect();