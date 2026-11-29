import { Module } from "@nestjs/common";

import { AgentsModule } from "../agents/agents.module";
import { AuthModule } from "../auth/auth.module";
import { SecretBox } from "../common/crypto/secret-box";
import { InboxModule } from "../inbox/inbox.module";
import { WorkspacesModule } from "../workspaces/workspaces.module";
import { ChannelJobsService } from "./channel-jobs.service";
import { InstagramController } from "./instagram.controller";
import { InstagramDelivery } from "./instagram.delivery";
import { InstagramEvents } from "./instagram.events";
import { InstagramGraphModule } from "./instagram.graph.module";
import { InstagramJobs } from "./instagram.jobs";
import { InstagramOAuthController } from "./instagram.oauth.controller";
import { InstagramRunner } from "./instagram.runner";
import { InstagramService } from "./instagram.service";
import { InstagramStore } from "./instagram.store";
import { InstagramWebhookController } from "./instagram.webhook.controller";

/**
 * The whole Instagram channel in one place.
 *
 * `AuthModule` supplies the guard, `WorkspacesModule` the tenant, and
 * `AgentsModule` the intake a stored message is handed to — the same intake
 * that answers WhatsApp, which is what makes one agent work on both channels.
 * The Graph client comes from its own leaf module: `InboxModule` needs it too,
 * and a provider exported straight from here would close that loop into a
 * circular import Nest refuses.
 *
 * `SecretBox` is declared locally, as in `CrmModule`: `InboxModule` keeps its
 * own for media and does not export it. One key, several instances is the house
 * pattern.
 */
@Module({
  imports: [
    AuthModule,
    WorkspacesModule,
    AgentsModule,
    InstagramGraphModule,
    InboxModule,
  ],
  controllers: [
    InstagramController,
    InstagramOAuthController,
    InstagramWebhookController,
  ],
  providers: [
    InstagramService,
    InstagramEvents,
    InstagramStore,
    InstagramDelivery,
    InstagramJobs,
    InstagramRunner,
    ChannelJobsService,
    SecretBox,
  ],
  // The client is re-exported from the leaf module, never re-declared: a second
  // provider would be a second instance with its own fetch defaults.
  exports: [InstagramGraphModule],
})
export class InstagramModule {}