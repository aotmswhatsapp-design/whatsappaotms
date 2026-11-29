import { Module } from "@nestjs/common";

import { InstagramGraph } from "./instagram.graph";

/**
 * The Graph client on its own, with no imports.
 *
 * InboxModule needs it to send an Instagram reply; InstagramModule needs
 * InboxModule's sender through AgentsModule. Splitting the client into a
 * leaf module is what lets both depend on it without a cycle.
 */
@Module({
  providers: [InstagramGraph],
  exports: [InstagramGraph],
})
export class InstagramGraphModule {}