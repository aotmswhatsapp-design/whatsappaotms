// Boots the whole module graph without binding a port: proves every provider
// resolves (a DI cycle or a missing export fails here, at startup).
const { NestFactory } = require("@nestjs/core");
const { AppModule } = require("./dist/app.module");

(async () => {
  const app = await NestFactory.createApplicationContext(AppModule, {
    logger: ["error", "warn"],
  });

  console.log("module graph resolved");

  // Reach the new service through the container, so an unregistered provider
  // fails loudly instead of only failing on the first inbound message.
  const { LeadAlerts } = require("./dist/crm/lead.alerts");
  console.log("LeadAlerts registered:", Boolean(app.get(LeadAlerts)));

  await app.close();
  process.exit(0);
})().catch((error) => {
  console.error("BOOT FAILED:", error.message);
  process.exit(1);
});