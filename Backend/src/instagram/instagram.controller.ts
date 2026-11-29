import { Controller, Delete, Get, HttpCode, Post, UseGuards } from "@nestjs/common";
import { Throttle } from "@nestjs/throttler";

import type { AuthClaims } from "../auth/auth.types";
import { CurrentUser } from "../auth/current-user.decorator";
import { SupabaseAuthGuard } from "../auth/supabase-auth.guard";
import { Roles } from "../workspaces/workspace-roles.decorator";
import { WorkspaceRolesGuard } from "../workspaces/workspace-roles.guard";
import { InstagramService } from "./instagram.service";

/**
 * The guarded half of the connection: everything the screen calls, and nothing
 * Meta calls.
 *
 * The shapes are the WhatsApp controller's, route for route, because the same
 * screen logic is meant to drive both channels. `@RequiresModule` is absent for
 * the same reason it is absent there: the channel is reached from the nav, not
 * gated as an add-on.
 */
@Controller("v1/instagram")
@UseGuards(SupabaseAuthGuard, WorkspaceRolesGuard)
export class InstagramController {
  constructor(private readonly instagram: InstagramService) {}

  /** Whether this deployment can run Instagram Login at all, plus the two ids. */
  @Get("config")
  @Roles("OWNER")
  config() {
    return this.instagram.config();
  }

  /** The authorisation URL. A tighter ceiling because each visit is a consent screen. */
  @Get("connect")
  @Roles("OWNER")
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  connectUrl(@CurrentUser() claims: AuthClaims) {
    return this.instagram.connectUrl(claims);
  }

  @Get("connection")
  @Roles("OWNER")
  connection(@CurrentUser() claims: AuthClaims) {
    return this.instagram.connection(claims);
  }

  /** Re-run `subscribed_apps` without a second consent screen. */
  @Post("connection/repair")
  @Roles("OWNER")
  @HttpCode(200)
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  repair(@CurrentUser() claims: AuthClaims) {
    return this.instagram.repair(claims);
  }

  @Get("profile")
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  profile(@CurrentUser() claims: AuthClaims) {
    return this.instagram.profile(claims);
  }

  @Get("status")
  status(@CurrentUser() claims: AuthClaims) {
    return this.instagram.status(claims);
  }

  /** A forced read of `me`, so a revoked token is found before a reply fails. */
  @Post("check")
  @HttpCode(200)
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  check(@CurrentUser() claims: AuthClaims) {
    return this.instagram.check(claims);
  }

  /** A disconnect, not a delete: the chat history is kept. */
  @Delete("connection")
  @Roles("OWNER")
  disconnect(@CurrentUser() claims: AuthClaims) {
    return this.instagram.disconnect(claims);
  }

  @Get("events")
  @Roles("OWNER")
  events(@CurrentUser() claims: AuthClaims) {
    return this.instagram.events(claims);
  }

  @Get("queue")
  @Roles("OWNER")
  queue() {
    return this.instagram.queue();
  }
}