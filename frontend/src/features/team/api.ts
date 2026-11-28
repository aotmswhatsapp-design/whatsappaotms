import { request } from "@/lib/api/http";

export { ApiError } from "@/lib/api/http";

// The permissions screen's two calls belong to the workspace access contract,
// not to this feature; re-exported so the team screens import one module.
export {
  fetchPermissions,
  savePermissions,
  type PermissionsView,
  type RolePermissions,
} from "@/lib/access/api";

/**
 * The PRD's three roles plus ownership, under the names the schema stores:
 * `OWNER` is the Business Owner, `ADMIN` the day-to-day admin, `MANAGER` the
 * PRD's Manager and `AGENT` the employee who answers customers. Only the label
 * says employee; the value the database holds stays `AGENT`.
 */
export type TeamRole = "OWNER" | "ADMIN" | "MANAGER" | "AGENT";

/** Ownership is not handed out by an invitation, so a link cannot grant it. */
export type InviteRole = Exclude<TeamRole, "OWNER">;

/** The order the invite form offers: least access first. */
export const INVITE_ROLES: readonly InviteRole[] = ["AGENT", "MANAGER", "ADMIN"];

/** Every role the team screen may set on somebody already on it. Ownership is
 *  last: it is the one role that sees every module. */
export type MemberRole = TeamRole;

/** The order the role pickers offer: least access first, ownership last. */
export const MEMBER_ROLES: readonly MemberRole[] = [
  "AGENT",
  "MANAGER",
  "ADMIN",
  "OWNER",
];

export const ROLE_LABELS: Record<TeamRole, string> = {
  OWNER: "Owner",
  ADMIN: "Admin",
  MANAGER: "Manager",
  AGENT: "Employee",
};

/** What each role may do, in the words the invite form uses. */
export const ROLE_HINTS: Record<TeamRole, string> = {
  OWNER: "Full control: the WhatsApp connection, permissions, team and roles.",
  ADMIN: "Runs campaigns, templates, the chatbot and the inbox, but cannot connect the number.",
  MANAGER: "Runs campaigns, owns contacts and reads analytics. Hands conversations to employees.",
  AGENT: "Answers conversations assigned to them and the unclaimed ones. Leaves notes.",
};

export interface Member {
  userId: string;
  role: TeamRole;
  name: string | null;
  email: string;
  avatarUrl: string | null;
  /** The account the workspace was created with: role immutable, membership
   *  irremovable. A second owner is a normal member holding OWNER. */
  owner: boolean;
  /**
   * The label lead rotation sorts by. Null means the owner has not set one,
   * and a person without one is never handed a lead.
   */
  designation: string | null;
  /** Digits only, country code first; null when unset. */
  personalWhatsApp: string | null;
}

/**
 * A pending invitation. The token left the API once, when it was created —
 * only its hash is stored, so a link cannot be shown again from this row.
 */
export interface Invitation {
  id: string;
  email: string;
  role: TeamRole;
  createdAt: string;
  expiresAt: string;
  invitedBy: string | null;
}

export interface TeamWorkspace {
  id: string;
  name: string;
  slug: string;
  plan: string;
  /** The caller's own role, which decides what the screen offers. */
  role: TeamRole;
  members: Member[];
  invitations: Invitation[];
}

/** The workspace, its members and its pending invites, in one read. */
export function fetchTeam(): Promise<TeamWorkspace> {
  return request<TeamWorkspace>("/v1/workspaces", { method: "GET" });
}

/**
 * Creates the invitation and returns its link token exactly once. Re-inviting
 * the same address replaces the pending row, so the older link stops working.
 */
export function inviteMember(input: {
  email: string;
  role: InviteRole;
}): Promise<{ invitation: Invitation; token: string }> {
  return request<{ invitation: Invitation; token: string }>(
    "/v1/workspaces/invitations",
    { method: "POST", body: JSON.stringify(input) },
  );
}

export function revokeInvitation(id: string): Promise<{ ok: true }> {
  return request<{ ok: true }>(
    `/v1/workspaces/invitations/${encodeURIComponent(id)}`,
    { method: "DELETE" },
  );
}

export function changeMemberRole(
  userId: string,
  role: MemberRole,
): Promise<{ member: Member }> {
  return request<{ member: Member }>(
    `/v1/workspaces/members/${encodeURIComponent(userId)}`,
    { method: "PATCH", body: JSON.stringify({ role }) },
  );
}

export function removeMember(userId: string): Promise<{ ok: true }> {
  return request<{ ok: true }>(
    `/v1/workspaces/members/${encodeURIComponent(userId)}`,
    { method: "DELETE" },
  );
}

/**
 * The parts of a person's profile the owner controls. Email is not among them:
 * it is the identity they sign in with, and changing it is a verified flow of
 * its own.
 */
export function updateMemberProfile(
  userId: string,
  input: {
    fullName?: string;
    designation?: string | null;
    personalWhatsApp?: string | null;
  },
): Promise<{ member: Member }> {
  return request<{ member: Member }>(
    `/v1/workspaces/members/${encodeURIComponent(userId)}/profile`,
    { method: "PATCH", body: JSON.stringify(input) },
  );
}

/**
 * Joins the workspace the link names. The signed-in address must be the
 * invited one, so a forwarded link cannot add the wrong person.
 */
export function acceptInvitation(
  token: string,
): Promise<{ workspaceId: string; joined: boolean }> {
  return request<{ workspaceId: string; joined: boolean }>(
    "/v1/workspaces/invitations/accept",
    { method: "POST", body: JSON.stringify({ token }) },
  );
}

/** What a workspace would take with it if it were removed. */
export interface WorkspaceContents {
  /** Other people on the team. Anything above zero blocks the removal. */
  members: number;
  numbers: number;
  contacts: number;
  conversations: number;
  messages: number;
  templates: number;
  campaigns: number;
  agents: number;
}

/**
 * The workspace that shadows the team just joined: whether this account may
 * remove it, and what that would destroy. When `removable` is false the reason
 * is the sentence to show in place of the button.
 */
export interface WorkspaceRemoval {
  id: string;
  name: string;
  removable: boolean;
  reasonCode: string | null;
  reason: string | null;
  contents: WorkspaceContents;
}

/**
 * Whether one of the caller's own workspaces may be deleted, and what is
 * inside it. Read before the control is offered, so a button that cannot work
 * is never drawn.
 */
export function fetchWorkspaceRemoval(id: string): Promise<WorkspaceRemoval> {
  return request<WorkspaceRemoval>(
    `/v1/workspaces/${encodeURIComponent(id)}/removal`,
    { method: "GET" },
  );
}

/** Deletes one of the caller's own workspaces, with everything inside it. */
export function removeWorkspace(
  id: string,
): Promise<{ removed: WorkspaceRemoval }> {
  return request<{ removed: WorkspaceRemoval }>(
    `/v1/workspaces/${encodeURIComponent(id)}`,
    { method: "DELETE" },
  );
}

/** The link the owner passes on; there is no mailer in this deployment. */
export function inviteUrl(token: string): string {
  const origin =
    typeof window === "undefined" ? "" : window.location.origin;
  return `${origin}/workspace/join?token=${encodeURIComponent(token)}`;
}
