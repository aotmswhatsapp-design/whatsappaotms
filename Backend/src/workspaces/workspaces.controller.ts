import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  Patch,
  Post,
  Put,
  UseGuards,
} from "@nestjs/common";
import { Throttle } from "@nestjs/throttler";

import type { AuthClaims } from "../auth/auth.types";
import { CurrentUser } from "../auth/current-user.decorator";
import { SupabaseAuthGuard } from "../auth/supabase-auth.guard";
import {
  AcceptInvitationDto,
  ChangeMemberRoleDto,
  InviteMemberDto,
  SetRolePermissionsDto,
  UpdateMemberProfileDto,
} from "./dto/team.dto";
import { Roles } from "./workspace-roles.decorator";
import { WorkspaceRolesGuard } from "./workspace-roles.guard";
import { WorkspacesService } from "./workspaces.service";

/**
 * The team module: who is on the workspace and who may join it.
 *
 * Reading the team is open to every member — an agent should know who they
 * work with. Changing it is the owner's alone, which is what the PRD gives the
 * Business Owner and withholds from the Manager.
 */
@Controller("v1/workspaces")
@UseGuards(SupabaseAuthGuard, WorkspaceRolesGuard)
export class WorkspacesController {
  constructor(private readonly workspaces: WorkspacesService) {}

  /** GET /api/v1/workspaces — the workspace, its members and pending invites. */
  @Get()
  view(@CurrentUser() claims: AuthClaims) {
    return this.workspaces.view(claims);
  }

  /**
   * GET /api/v1/workspaces/access — the modules the caller may open.
   *
   * What the shell builds its sidebar from. Every member may read their own:
   * it is the list of pages they are allowed to see, never anybody else's.
   */
  @Get("access")
  access(@CurrentUser() claims: AuthClaims) {
    return this.workspaces.access(claims);
  }

  /**
   * GET /api/v1/workspaces/permissions — every role's modules, for the owner's
   * screen. The registry comes with it so the screen needs no second read.
   */
  @Get("permissions")
  @Roles("OWNER")
  permissions(@CurrentUser() claims: AuthClaims) {
    return this.workspaces.permissions(claims);
  }

  /**
   * PUT /api/v1/workspaces/permissions — the owner's toggles.
   *
   * A role that is not named keeps its current modules. An OWNER is never
   * listed: ownership sees every module by definition, which is also what stops
   * the owner from locking themselves out of the workspace.
   */
  @Put("permissions")
  @Roles("OWNER")
  setPermissions(
    @CurrentUser() claims: AuthClaims,
    @Body() dto: SetRolePermissionsDto,
  ) {
    return this.workspaces.setPermissions(claims, dto.roles);
  }

  /**
   * POST /api/v1/workspaces/invitations — creates a link and returns its token
   * once. The screen shows it to the owner to pass on; the database keeps only
   * the hash, so this is the only time it exists.
   */
  @Post("invitations")
  @Roles("OWNER")
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  invite(@CurrentUser() claims: AuthClaims, @Body() dto: InviteMemberDto) {
    return this.workspaces.invite(claims, dto);
  }

  /** DELETE /api/v1/workspaces/invitations/:id — withdraws a pending invite. */
  @Delete("invitations/:id")
  @Roles("OWNER")
  revoke(@CurrentUser() claims: AuthClaims, @Param("id") id: string) {
    return this.workspaces.revoke(claims, id);
  }

  /**
   * POST /api/v1/workspaces/invitations/accept — joins the workspace the link
   * names. No role guard: the caller has no membership here yet, and the
   * invitation is the proof.
   */
  @Post("invitations/accept")
  @HttpCode(200)
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  accept(@CurrentUser() claims: AuthClaims, @Body() dto: AcceptInvitationDto) {
    return this.workspaces.accept(claims, dto.token);
  }

  /** PATCH /api/v1/workspaces/members/:userId — change a role between ADMIN, MANAGER and AGENT. */
  @Patch("members/:userId")
  @Roles("OWNER")
  changeRole(
    @CurrentUser() claims: AuthClaims,
    @Param("userId") userId: string,
    @Body() dto: ChangeMemberRoleDto,
  ) {
    return this.workspaces.changeRole(claims, userId, dto.role);
  }

  /**
   * PATCH /api/v1/workspaces/members/:userId/profile — the owner edits a
   * member's name, designation and personal WhatsApp number.
   *
   * Email is not in the body: it is the auth identity, and changing it from a
   * workspace screen would lock the member out until they verified it.
   */
  @Patch("members/:userId/profile")
  @Roles("OWNER")
  updateProfile(
    @CurrentUser() claims: AuthClaims,
    @Param("userId") userId: string,
    @Body() dto: UpdateMemberProfileDto,
  ) {
    return this.workspaces.updateProfile(claims, userId, dto);
  }

  /** DELETE /api/v1/workspaces/members/:userId — remove someone from the team. */
  @Delete("members/:userId")
  @Roles("OWNER")
  remove(@CurrentUser() claims: AuthClaims, @Param("userId") userId: string) {
    return this.workspaces.remove(claims, userId);
  }

  /**
   * GET /api/v1/workspaces/:id/removal — may this account delete one of its own
   * workspaces, and what would go with it?
   *
   * No role decorator on purpose. The workspace being asked about is usually
   * not the one the request acts in: it is the empty shell that shadows the
   * team the caller just joined, which is exactly the workspace `primaryFor`
   * would resolve anyway — but the ownership rule belongs in the service, not
   * in a role read against a workspace the caller is about to delete.
   */
  @Get(":id/removal")
  removal(@CurrentUser() claims: AuthClaims, @Param("id") id: string) {
    return this.workspaces.removalPreview(claims, id);
  }

  /**
   * DELETE /api/v1/workspaces/:id — deletes one of the caller's own
   * workspaces, with everything it holds. Irreversible, so the service
   * re-checks every refusal the preview reported.
   */
  @Delete(":id")
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  removeWorkspace(@CurrentUser() claims: AuthClaims, @Param("id") id: string) {
    return this.workspaces.removeOwn(claims, id);
  }
}
