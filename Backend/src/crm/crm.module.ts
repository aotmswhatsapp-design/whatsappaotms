import { Module } from "@nestjs/common";

import { AuthModule } from "../auth/auth.module";
import { SecretBox } from "../common/crypto/secret-box";
import { InboxModule } from "../inbox/inbox.module";
import { WorkspacesModule } from "../workspaces/workspaces.module";
import { CrmController } from "./crm.controller";
import { CrmService } from "./crm.service";
import { CrmSettingsService } from "./crm.settings";
import { LeadAlerts } from "./lead.alerts";
import { LeadIntake } from "./lead.intake";
import { RoundRobin } from "./round.robin";
import { TasksService } from "./tasks.service";

/**
 * Leads, follow-up tasks and the routing settings.
 *
 * `AuthModule` supplies the guard and `WorkspacesModule` the tenant every route
 * resolves from the token. `LeadIntake` is exported because the WhatsApp
 * webhook — a different module — is the only caller: intake has no route of
 * its own, so it is the delivery that reads a message, not a cron.
 *
 * `InboxModule` is imported for the one Graph client, so an alert goes out over
 * the same path as every other message instead of a second sender drifting from
 * it. `SecretBox` is declared here rather than imported because `InboxModule`
 * keeps its own for the inbox's media and does not export it.
 */
@Module({
  imports: [AuthModule, WorkspacesModule, InboxModule],
  controllers: [CrmController],
  providers: [
    CrmService,
    CrmSettingsService,
    TasksService,
    LeadIntake,
    LeadAlerts,
    RoundRobin,
    SecretBox,
  ],
  exports: [CrmSettingsService, TasksService, LeadIntake, LeadAlerts],
})
export class CrmModule {}
