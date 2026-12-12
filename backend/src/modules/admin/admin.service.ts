import { and, desc, eq, gt, ilike, inArray, isNotNull, isNull, lte, or, sql } from 'drizzle-orm';
import { validatePublicAppUrl, type AppEnv } from '../../config/env.js';
import type { SubVaultDb } from '../../db/index.js';
import {
  sessions,
  systemSettings,
  userInvitations,
  users,
  workspaceMembers,
  workspaces,
} from '../../db/schema/index.js';
import type { PlatformRole } from '../../middleware/auth.js';
import {
  getRolePermissions,
  INVITABLE_WORKSPACE_ROLES,
  isWorkspaceRole,
  WORKSPACE_ROLES,
  type Permission,
  type WorkspaceRole,
} from '../../rbac/permissions.js';
import { writeAuditLog, writePlatformAuditLog, type RequestMeta } from '../../shared/audit.js';
import { AppError, badRequest, conflict, forbidden, notFound } from '../../shared/errors.js';
import { escapeHtml } from '../../shared/html.js';
import { logger } from '../../shared/logger.js';
import { sendSmtpMail } from '../../shared/smtpTransport.js';
import { generateOpaqueToken, hashOpaqueToken } from '../auth/auth.service.js';
import { resolveSystemSmtpConfig } from '../notifications/smtp.service.js';
import { computeEffectiveInvitePermissions } from '../onboarding/onboarding.service.js';

export type InvitationLifecycleStatus = 'pending' | 'accepted' | 'expired' | 'revoked';

export interface AdminSystemSettingsDto {
  installationCompleted: boolean;
  installationCompletedAt: string | null;
  publicRegistrationEnabled: boolean;
  smtpConfigured: boolean;
  publicAppUrlConfigured: boolean;
  updatedAt: string;
}

export interface AdminUserWorkspaceMembershipDto {
  workspaceId: string;
  workspaceName: string;
  workspaceType: 'personal' | 'company';
  role: WorkspaceRole;
  permissions: Permission[];
}

export function getAdminRolePermissionMatrix(): Record<WorkspaceRole, Permission[]> {
  return {
    owner: getRolePermissions('owner'),
    admin: getRolePermissions('admin'),
    editor: getRolePermissions('editor'),
    finance: getRolePermissions('finance'),
    member: getRolePermissions('member'),
    viewer: getRolePermissions('viewer'),
  };
}

export interface AdminUserDto {
  id: string;
  email: string;
  fullName: string;
  avatarUrl: string | null;
  platformRole: PlatformRole;
  isActive: boolean;
  status: 'active' | 'inactive';
  emailVerifiedAt: string | null;
  lastLoginAt: string | null;
  createdAt: string;
  workspaces: AdminUserWorkspaceMembershipDto[];
}

export interface AdminInvitationDto {
  id: string;
  email: string;
  platformRole: PlatformRole;
  workspaceId: string | null;
  workspaceName: string | null;
  workspaceRole: WorkspaceRole | null;
  permissions: string[];
  status: InvitationLifecycleStatus;
  invitedByName: string;
  invitedByEmail: string;
  expiresAt: string;
  acceptedAt: string | null;
  revokedAt: string | null;
  createdAt: string;
}

interface PgErrorLike {
  code?: string;
  message?: string;
  cause?: {
    code?: string;
    message?: string;
  };
}

function extractPgError(err: unknown): { code?: string; message: string } {
  const e = err as PgErrorLike | null | undefined;
  return {
    code: e?.code ?? e?.cause?.code,
    message: e?.cause?.message ?? e?.message ?? '',
  };
}

function escapeIlikePattern(raw: string): string {
  return raw.replace(/[\\%_]/g, (char) => `\\${char}`);
}

export function resolveTrustedPublicAppBaseUrl(env: AppEnv): string {
  if (env.PUBLIC_APP_URL) {
    const validated = validatePublicAppUrl(env.PUBLIC_APP_URL);
    if (!validated.ok) {
      throw new AppError({
        statusCode: 500,
        code: 'PUBLIC_APP_URL_INVALID',
        message: 'PUBLIC_APP_URL is misconfigured on the server.',
      });
    }
    return validated.normalized;
  }

  // Staging and production strictly require PUBLIC_APP_URL; dev/test may fall back to validated CORS_ORIGIN
  if (env.NODE_ENV === 'production' || env.NODE_ENV === 'staging') {
    throw new AppError({
      statusCode: 500,
      code: 'PUBLIC_APP_URL_NOT_CONFIGURED',
      message: 'PUBLIC_APP_URL must be configured to generate invitation links.',
    });
  }

  const firstOrigin = env.CORS_ORIGIN.split(',')
    .map((o) => o.trim())
    .find(Boolean);
  if (firstOrigin) {
    const validated = validatePublicAppUrl(firstOrigin);
    if (validated.ok) {
      return validated.normalized;
    }
  }

  return 'http://localhost:3000';
}

export function deriveInvitationStatus(
  row: { acceptedAt: Date | null; revokedAt: Date | null; expiresAt: Date },
  now: Date = new Date()
): InvitationLifecycleStatus {
  if (row.acceptedAt !== null) return 'accepted';
  if (row.revokedAt !== null) return 'revoked';
  if (row.expiresAt.getTime() <= now.getTime()) return 'expired';
  return 'pending';
}

export async function getAdminSystemSettings(
  db: SubVaultDb,
  env: AppEnv
): Promise<AdminSystemSettingsDto> {
  const [row] = await db
    .select()
    .from(systemSettings)
    .where(eq(systemSettings.id, 1))
    .limit(1);

  if (!row) {
    throw notFound('SYSTEM_SETTINGS_NOT_FOUND', 'System settings record was not found.');
  }

  return {
    installationCompleted: row.installationCompleted,
    installationCompletedAt: row.installationCompletedAt?.toISOString() ?? null,
    publicRegistrationEnabled: row.publicRegistrationEnabled,
    smtpConfigured: resolveSystemSmtpConfig(env) !== null,
    publicAppUrlConfigured: Boolean(env.PUBLIC_APP_URL),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export async function updateAdminSystemSettings(
  db: SubVaultDb,
  env: AppEnv,
  actorUserId: string,
  input: { publicRegistrationEnabled: boolean },
  meta: RequestMeta
): Promise<AdminSystemSettingsDto> {
  const [before] = await db
    .select()
    .from(systemSettings)
    .where(eq(systemSettings.id, 1))
    .limit(1);

  if (!before) {
    throw notFound('SYSTEM_SETTINGS_NOT_FOUND', 'System settings record was not found.');
  }

  const now = new Date();
  const [updated] = await db
    .update(systemSettings)
    .set({
      publicRegistrationEnabled: input.publicRegistrationEnabled,
      updatedByUserId: actorUserId,
      updatedAt: now,
    })
    .where(eq(systemSettings.id, 1))
    .returning();

  await writePlatformAuditLog(db, {
    actorUserId,
    action: 'system.settings_updated',
    entityType: 'system_settings',
    beforeState: { publicRegistrationEnabled: before.publicRegistrationEnabled },
    afterState: { publicRegistrationEnabled: updated!.publicRegistrationEnabled },
    ipAddress: meta.ipAddress,
    userAgent: meta.userAgent,
    requestId: meta.requestId,
  });

  return {
    installationCompleted: updated!.installationCompleted,
    installationCompletedAt: updated!.installationCompletedAt?.toISOString() ?? null,
    publicRegistrationEnabled: updated!.publicRegistrationEnabled,
    smtpConfigured: resolveSystemSmtpConfig(env) !== null,
    publicAppUrlConfigured: Boolean(env.PUBLIC_APP_URL),
    updatedAt: updated!.updatedAt.toISOString(),
  };
}

export async function listAdminUsers(
  db: SubVaultDb,
  query: {
    q?: string;
    role?: 'all' | PlatformRole;
    status?: 'all' | 'active' | 'inactive';
    page: number;
    pageSize: number;
  }
): Promise<{
  items: AdminUserDto[];
  pagination: { page: number; pageSize: number; total: number; totalPages: number };
}> {
  if (query.page < 1 || query.pageSize < 1 || query.pageSize > 100) {
    throw badRequest('INVALID_PAGINATION', 'page must be >= 1 and pageSize between 1 and 100.');
  }

  const conditions = [];
  const trimmedQ = query.q?.trim();
  if (trimmedQ) {
    const pattern = `%${escapeIlikePattern(trimmedQ)}%`;
    conditions.push(or(ilike(users.email, pattern), ilike(users.fullName, pattern)));
  }

  if (query.role && query.role !== 'all') {
    conditions.push(eq(users.platformRole, query.role));
  }

  if (query.status === 'active') {
    conditions.push(and(eq(users.isActive, true), isNull(users.suspendedAt)));
  } else if (query.status === 'inactive') {
    conditions.push(or(eq(users.isActive, false), isNotNull(users.suspendedAt)));
  }

  const whereClause = conditions.length > 0 ? and(...conditions) : undefined;
  const offset = (query.page - 1) * query.pageSize;

  const countRows = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(users)
    .where(whereClause);
  const total = countRows[0]?.count ?? 0;

  const userRows = await db
    .select({
      id: users.id,
      email: users.email,
      fullName: users.fullName,
      avatarUrl: users.avatarUrl,
      platformRole: users.platformRole,
      isActive: users.isActive,
      suspendedAt: users.suspendedAt,
      emailVerifiedAt: users.emailVerifiedAt,
      lastLoginAt: users.lastLoginAt,
      createdAt: users.createdAt,
    })
    .from(users)
    .where(whereClause)
    .orderBy(desc(users.createdAt))
    .limit(query.pageSize)
    .offset(offset);

  const userIds = userRows.map((u) => u.id);
  const membershipsByUser = new Map<string, AdminUserWorkspaceMembershipDto[]>();

  if (userIds.length > 0) {
    const memberRows = await db
      .select({
        userId: workspaceMembers.userId,
        workspaceId: workspaces.id,
        workspaceName: workspaces.name,
        workspaceType: workspaces.type,
        role: workspaceMembers.role,
      })
      .from(workspaceMembers)
      .innerJoin(workspaces, eq(workspaceMembers.workspaceId, workspaces.id))
      .where(inArray(workspaceMembers.userId, userIds))
      .orderBy(workspaces.createdAt);

    for (const row of memberRows) {
      if (!isWorkspaceRole(row.role)) continue;
      const list = membershipsByUser.get(row.userId) ?? [];
      list.push({
        workspaceId: row.workspaceId,
        workspaceName: row.workspaceName,
        workspaceType: row.workspaceType,
        role: row.role,
        permissions: getRolePermissions(row.role),
      });
      membershipsByUser.set(row.userId, list);
    }
  }

  const items: AdminUserDto[] = userRows.map((u) => {
    const isEffectivelyActive = u.isActive && u.suspendedAt === null;
    return {
      id: u.id,
      email: u.email,
      fullName: u.fullName,
      avatarUrl: u.avatarUrl,
      platformRole: u.platformRole === 'super_admin' ? 'super_admin' : 'user',
      isActive: isEffectivelyActive,
      status: isEffectivelyActive ? 'active' : 'inactive',
      emailVerifiedAt: u.emailVerifiedAt?.toISOString() ?? null,
      lastLoginAt: u.lastLoginAt?.toISOString() ?? null,
      createdAt: u.createdAt.toISOString(),
      workspaces: membershipsByUser.get(u.id) ?? [],
    };
  });

  return {
    items,
    pagination: {
      page: query.page,
      pageSize: query.pageSize,
      total,
      totalPages: Math.max(1, Math.ceil(total / query.pageSize)),
    },
  };
}

export async function getAdminUserDetail(db: SubVaultDb, userId: string): Promise<AdminUserDto> {
  const [u] = await db
    .select({
      id: users.id,
      email: users.email,
      fullName: users.fullName,
      avatarUrl: users.avatarUrl,
      platformRole: users.platformRole,
      isActive: users.isActive,
      suspendedAt: users.suspendedAt,
      emailVerifiedAt: users.emailVerifiedAt,
      lastLoginAt: users.lastLoginAt,
      createdAt: users.createdAt,
    })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);

  if (!u) {
    throw notFound('USER_NOT_FOUND', 'User account not found.');
  }

  const memberRows = await db
    .select({
      workspaceId: workspaces.id,
      workspaceName: workspaces.name,
      workspaceType: workspaces.type,
      role: workspaceMembers.role,
    })
    .from(workspaceMembers)
    .innerJoin(workspaces, eq(workspaceMembers.workspaceId, workspaces.id))
    .where(eq(workspaceMembers.userId, userId))
    .orderBy(workspaces.createdAt);

  const isEffectivelyActive = u.isActive && u.suspendedAt === null;

  return {
    id: u.id,
    email: u.email,
    fullName: u.fullName,
    avatarUrl: u.avatarUrl,
    platformRole: u.platformRole === 'super_admin' ? 'super_admin' : 'user',
    isActive: isEffectivelyActive,
    status: isEffectivelyActive ? 'active' : 'inactive',
    emailVerifiedAt: u.emailVerifiedAt?.toISOString() ?? null,
    lastLoginAt: u.lastLoginAt?.toISOString() ?? null,
    createdAt: u.createdAt.toISOString(),
    workspaces: memberRows
      .filter((m) => isWorkspaceRole(m.role))
      .map((m) => ({
        workspaceId: m.workspaceId,
        workspaceName: m.workspaceName,
        workspaceType: m.workspaceType,
        role: m.role as WorkspaceRole,
        permissions: getRolePermissions(m.role as WorkspaceRole),
      })),
  };
}

export interface AdminWorkspaceMembershipInput {
  workspaceId: string;
  role: WorkspaceRole;
}

export async function updateAdminUser(
  db: SubVaultDb,
  actorUserId: string,
  actorSessionId: string,
  targetUserId: string,
  input: {
    fullName?: string;
    isActive?: boolean;
    platformRole?: PlatformRole;
    workspaceMemberships?: AdminWorkspaceMembershipInput[];
    removeWorkspaceIds?: string[];
    reason?: string;
  },
  meta: RequestMeta
): Promise<{ user: AdminUserDto; revokedSessionsCount: number }> {
  const [target] = await db.select().from(users).where(eq(users.id, targetUserId)).limit(1);
  if (!target) {
    throw notFound('USER_NOT_FOUND', 'User account not found.');
  }

  const workspaceUpserts = input.workspaceMemberships ?? [];
  const removeWorkspaceIds = Array.from(new Set(input.removeWorkspaceIds ?? []));
  const seenUpsertIds = new Set<string>();
  for (const item of workspaceUpserts) {
    if (!WORKSPACE_ROLES.includes(item.role)) {
      throw badRequest('INVALID_WORKSPACE_ROLE', `Unrecognized workspace role "${item.role}".`);
    }
    if (seenUpsertIds.has(item.workspaceId)) {
      throw badRequest(
        'DUPLICATE_WORKSPACE_ASSIGNMENT',
        'Each workspace may appear at most once in workspaceMemberships.'
      );
    }
    seenUpsertIds.add(item.workspaceId);
    if (removeWorkspaceIds.includes(item.workspaceId)) {
      throw badRequest(
        'CONFLICTING_WORKSPACE_UPDATES',
        'A workspace cannot be updated and removed in the same request.'
      );
    }
  }

  const currentRole: PlatformRole = target.platformRole === 'super_admin' ? 'super_admin' : 'user';
  const nextRole: PlatformRole = input.platformRole ?? currentRole;
  const currentActive = target.isActive && target.suspendedAt === null;
  const nextActive = input.isActive ?? currentActive;

  // Never allow self-deactivation
  if (actorUserId === targetUserId && input.isActive === false) {
    throw conflict(
      'SELF_DEACTIVATION_BLOCKED',
      'You cannot deactivate your own administrator account.'
    );
  }

  // Last Super Admin protection checked proactively before DB transaction
  if (currentRole === 'super_admin' && (nextRole !== 'super_admin' || !nextActive)) {
    const otherSuperAdmins = await db
      .select({ id: users.id })
      .from(users)
      .where(
        and(
          eq(users.platformRole, 'super_admin'),
          eq(users.isActive, true),
          isNull(users.suspendedAt),
          isNotNull(users.emailVerifiedAt),
          sql`${users.id} <> ${targetUserId}`
        )
      );

    if (otherSuperAdmins.length === 0) {
      throw conflict(
        'LAST_SUPER_ADMIN_PROTECTED',
        'Cannot demote or deactivate the last active Super Administrator.'
      );
    }
  }

  // Database invariant from Migration 0005: active super_admin cannot be deactivated while holding super_admin
  if (nextRole === 'super_admin' && !nextActive) {
    throw conflict(
      'SUPER_ADMIN_DEACTIVATE_REQUIRES_DEMOTION',
      'Demote this Super Administrator to standard user before deactivating their account.'
    );
  }

  let revokedSessionsCount = 0;
  const now = new Date();
  const workspaceChangesSummary: Array<{
    workspaceId: string;
    operation: 'added' | 'role_updated' | 'removed';
    previousRole?: WorkspaceRole;
    newRole?: WorkspaceRole;
  }> = [];

  try {
    await db.transaction(async (tx) => {
      // 1. If promoting an inactive user while reactivating in the same request, activate first
      if (input.isActive === true && !currentActive) {
        await tx
          .update(users)
          .set({
            isActive: true,
            suspendedAt: null,
            updatedAt: now,
          })
          .where(eq(users.id, targetUserId));
      }

      // 2. Apply platform role change via audited internal DB procedure (enforces live session + advisory lock + last-SA guard)
      if (input.platformRole !== undefined && input.platformRole !== currentRole) {
        await tx.execute(
          sql`SELECT * FROM subvault_internal.admin_set_user_platform_role(
                ${actorUserId}::uuid,
                ${actorSessionId}::uuid,
                ${targetUserId}::uuid,
                ${input.platformRole},
                ${meta.requestId},
                ${input.reason?.trim() || 'settings_users_management'}
              )`
        );
      }

      // 3. Apply profile name and/or status updates
      const updates: Partial<typeof users.$inferInsert> = {};
      if (input.fullName !== undefined && input.fullName.trim() !== target.fullName) {
        updates.fullName = input.fullName.trim();
      }
      if (input.isActive === false && currentActive) {
        updates.isActive = false;
        updates.suspendedAt = now;
      }

      if (Object.keys(updates).length > 0) {
        updates.updatedAt = now;
        await tx.update(users).set(updates).where(eq(users.id, targetUserId));
      }

      // 4. Apply workspace membership additions and role updates
      for (const item of workspaceUpserts) {
        const [ws] = await tx
          .select({ id: workspaces.id, archivedAt: workspaces.archivedAt })
          .from(workspaces)
          .where(eq(workspaces.id, item.workspaceId))
          .limit(1);

        if (!ws || ws.archivedAt !== null) {
          throw notFound('WORKSPACE_NOT_FOUND', 'Target workspace was not found or is archived.');
        }

        const [existingMembership] = await tx
          .select()
          .from(workspaceMembers)
          .where(
            and(
              eq(workspaceMembers.workspaceId, item.workspaceId),
              eq(workspaceMembers.userId, targetUserId)
            )
          )
          .limit(1);

        if (existingMembership) {
          const prevRole = existingMembership.role as WorkspaceRole;
          if (prevRole === item.role) {
            continue;
          }

          if (prevRole === 'owner' && item.role !== 'owner') {
            const owners = await tx
              .select({ id: workspaceMembers.id })
              .from(workspaceMembers)
              .where(
                and(
                  eq(workspaceMembers.workspaceId, item.workspaceId),
                  eq(workspaceMembers.role, 'owner')
                )
              );
            if (owners.length <= 1) {
              throw conflict(
                'LAST_OWNER_PROTECTED',
                'Cannot demote the last remaining owner of a workspace.'
              );
            }
          }

          await tx
            .update(workspaceMembers)
            .set({ role: item.role })
            .where(eq(workspaceMembers.id, existingMembership.id));

          await tx.execute(
            sql`SELECT set_config('app.current_workspace_id', ${item.workspaceId}, true)`
          );
          await writeAuditLog(tx, {
            workspaceId: item.workspaceId,
            actorUserId,
            action: 'member.role_updated',
            entityType: 'workspace_member',
            entityId: existingMembership.id,
            beforeState: { userId: targetUserId, role: prevRole },
            afterState: {
              userId: targetUserId,
              role: item.role,
              source: 'admin_users_management',
            },
            ipAddress: meta.ipAddress,
            userAgent: meta.userAgent,
            requestId: meta.requestId,
          });

          workspaceChangesSummary.push({
            workspaceId: item.workspaceId,
            operation: 'role_updated',
            previousRole: prevRole,
            newRole: item.role,
          });
        } else {
          const [insertedMembership] = await tx
            .insert(workspaceMembers)
            .values({
              workspaceId: item.workspaceId,
              userId: targetUserId,
              role: item.role,
              invitedBy: actorUserId,
            })
            .returning();

          await tx.execute(
            sql`SELECT set_config('app.current_workspace_id', ${item.workspaceId}, true)`
          );
          await writeAuditLog(tx, {
            workspaceId: item.workspaceId,
            actorUserId,
            action: 'member.joined',
            entityType: 'workspace_member',
            entityId: insertedMembership!.id,
            afterState: {
              userId: targetUserId,
              role: item.role,
              source: 'admin_users_management',
            },
            ipAddress: meta.ipAddress,
            userAgent: meta.userAgent,
            requestId: meta.requestId,
          });

          workspaceChangesSummary.push({
            workspaceId: item.workspaceId,
            operation: 'added',
            newRole: item.role,
          });
        }
      }

      // 5. Apply workspace membership removals (with last-owner guard)
      for (const removeWsId of removeWorkspaceIds) {
        const [existingMembership] = await tx
          .select()
          .from(workspaceMembers)
          .where(
            and(
              eq(workspaceMembers.workspaceId, removeWsId),
              eq(workspaceMembers.userId, targetUserId)
            )
          )
          .limit(1);

        if (!existingMembership) {
          throw notFound('MEMBER_NOT_FOUND', 'User is not a member of the specified workspace.');
        }

        const prevRole = existingMembership.role as WorkspaceRole;
        if (prevRole === 'owner') {
          const owners = await tx
            .select({ id: workspaceMembers.id })
            .from(workspaceMembers)
            .where(
              and(eq(workspaceMembers.workspaceId, removeWsId), eq(workspaceMembers.role, 'owner'))
            );
          if (owners.length <= 1) {
            throw conflict(
              'LAST_OWNER_PROTECTED',
              'Cannot remove the last remaining owner of a workspace.'
            );
          }
        }

        await tx.delete(workspaceMembers).where(eq(workspaceMembers.id, existingMembership.id));

        await tx.execute(sql`SELECT set_config('app.current_workspace_id', ${removeWsId}, true)`);
        await writeAuditLog(tx, {
          workspaceId: removeWsId,
          actorUserId,
          action: 'member.removed',
          entityType: 'workspace_member',
          entityId: existingMembership.id,
          beforeState: {
            userId: targetUserId,
            role: prevRole,
            source: 'admin_users_management',
          },
          ipAddress: meta.ipAddress,
          userAgent: meta.userAgent,
          requestId: meta.requestId,
        });

        workspaceChangesSummary.push({
          workspaceId: removeWsId,
          operation: 'removed',
          previousRole: prevRole,
        });
      }

      // 6. Immediately revoke all active sessions when deactivating an account
      if (input.isActive === false && currentActive) {
        const revoked = await tx
          .update(sessions)
          .set({ revokedAt: now })
          .where(and(eq(sessions.userId, targetUserId), isNull(sessions.revokedAt)))
          .returning({ id: sessions.id });
        revokedSessionsCount = revoked.length;
      }
    });
  } catch (err) {
    if (err instanceof AppError) throw err;
    const { code, message } = extractPgError(err);
    if (code === '23514' && /last active super administrator/i.test(message)) {
      throw conflict(
        'LAST_SUPER_ADMIN_PROTECTED',
        'Cannot demote or deactivate the last active Super Administrator.'
      );
    }
    if (code === '23514' && /cross-company workspace membership/i.test(message)) {
      throw conflict(
        'CROSS_ORGANIZATION_MEMBERSHIP_PROHIBITED',
        'Cannot assign user to a workspace belonging to a different organization.'
      );
    }
    if (code === '23514' && /unverified|inactive|suspended/i.test(message)) {
      throw badRequest(
        'USER_NOT_ELIGIBLE_FOR_SUPER_ADMIN',
        'Only active, email-verified accounts can be promoted to Super Administrator.'
      );
    }
    if (code === '42501') {
      throw forbidden('Super Administrator privileges are required for this action.');
    }
    throw err;
  }

  if (
    input.fullName !== undefined ||
    input.isActive !== undefined ||
    workspaceChangesSummary.length > 0
  ) {
    await writePlatformAuditLog(db, {
      actorUserId,
      action:
        input.isActive !== undefined && input.isActive !== currentActive
          ? 'admin.user_status_changed'
          : workspaceChangesSummary.length > 0 &&
              input.fullName === undefined &&
              input.isActive === undefined &&
              input.platformRole === undefined
            ? 'admin.user_workspace_access_updated'
            : 'admin.user_updated',
      entityType: 'user',
      entityId: targetUserId,
      beforeState: {
        fullName: target.fullName,
        isActive: currentActive,
      },
      afterState: {
        fullName: input.fullName?.trim() ?? target.fullName,
        isActive: nextActive,
        revokedSessionsCount,
        workspaceChanges: workspaceChangesSummary,
      },
      ipAddress: meta.ipAddress,
      userAgent: meta.userAgent,
      requestId: meta.requestId,
    });
  }

  const updatedUser = await getAdminUserDetail(db, targetUserId);
  return { user: updatedUser, revokedSessionsCount };
}

export async function listAdminWorkspaces(db: SubVaultDb) {
  return db
    .select({
      id: workspaces.id,
      name: workspaces.name,
      slug: workspaces.slug,
      type: workspaces.type,
    })
    .from(workspaces)
    .where(isNull(workspaces.archivedAt))
    .orderBy(workspaces.createdAt);
}

export async function listAdminInvitations(
  db: SubVaultDb,
  query: {
    q?: string;
    status?: 'all' | InvitationLifecycleStatus;
    page: number;
    pageSize: number;
  }
): Promise<{
  items: AdminInvitationDto[];
  pagination: { page: number; pageSize: number; total: number; totalPages: number };
}> {
  if (query.page < 1 || query.pageSize < 1 || query.pageSize > 100) {
    throw badRequest('INVALID_PAGINATION', 'page must be >= 1 and pageSize between 1 and 100.');
  }

  const now = new Date();
  const conditions = [];

  const trimmedQ = query.q?.trim();
  if (trimmedQ) {
    conditions.push(ilike(userInvitations.email, `%${escapeIlikePattern(trimmedQ)}%`));
  }

  if (query.status === 'pending') {
    conditions.push(
      and(
        isNull(userInvitations.acceptedAt),
        isNull(userInvitations.revokedAt),
        gt(userInvitations.expiresAt, now)
      )
    );
  } else if (query.status === 'accepted') {
    conditions.push(isNotNull(userInvitations.acceptedAt));
  } else if (query.status === 'revoked') {
    conditions.push(isNotNull(userInvitations.revokedAt));
  } else if (query.status === 'expired') {
    conditions.push(
      and(
        isNull(userInvitations.acceptedAt),
        isNull(userInvitations.revokedAt),
        lte(userInvitations.expiresAt, now)
      )
    );
  }

  const whereClause = conditions.length > 0 ? and(...conditions) : undefined;
  const offset = (query.page - 1) * query.pageSize;

  const countRows = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(userInvitations)
    .where(whereClause);
  const total = countRows[0]?.count ?? 0;

  const rows = await db
    .select({
      id: userInvitations.id,
      email: userInvitations.email,
      platformRole: userInvitations.platformRole,
      workspaceId: userInvitations.workspaceId,
      workspaceName: workspaces.name,
      workspaceRole: userInvitations.workspaceRole,
      invitedByName: users.fullName,
      invitedByEmail: users.email,
      expiresAt: userInvitations.expiresAt,
      acceptedAt: userInvitations.acceptedAt,
      revokedAt: userInvitations.revokedAt,
      createdAt: userInvitations.createdAt,
    })
    .from(userInvitations)
    .innerJoin(users, eq(userInvitations.invitedBy, users.id))
    .leftJoin(workspaces, eq(userInvitations.workspaceId, workspaces.id))
    .where(whereClause)
    .orderBy(desc(userInvitations.createdAt))
    .limit(query.pageSize)
    .offset(offset);

  const items: AdminInvitationDto[] = rows.map((row) => {
    const platformRole: PlatformRole =
      row.platformRole === 'super_admin' ? 'super_admin' : 'user';
    const workspaceRole: WorkspaceRole | null =
      row.workspaceRole && isWorkspaceRole(row.workspaceRole) ? row.workspaceRole : null;

    return {
      id: row.id,
      email: row.email,
      platformRole,
      workspaceId: row.workspaceId,
      workspaceName: row.workspaceName ?? null,
      workspaceRole,
      permissions: computeEffectiveInvitePermissions(platformRole, workspaceRole),
      status: deriveInvitationStatus(row, now),
      invitedByName: row.invitedByName,
      invitedByEmail: row.invitedByEmail,
      expiresAt: row.expiresAt.toISOString(),
      acceptedAt: row.acceptedAt?.toISOString() ?? null,
      revokedAt: row.revokedAt?.toISOString() ?? null,
      createdAt: row.createdAt.toISOString(),
    };
  });

  return {
    items,
    pagination: {
      page: query.page,
      pageSize: query.pageSize,
      total,
      totalPages: Math.max(1, Math.ceil(total / query.pageSize)),
    },
  };
}

export async function createAdminInvitation(
  db: SubVaultDb,
  env: AppEnv,
  actorUserId: string,
  input: {
    email: string;
    platformRole: PlatformRole;
    workspaceId?: string | null;
    workspaceRole?: Exclude<WorkspaceRole, 'owner'> | null;
    expiresInDays?: number;
  },
  meta: RequestMeta
): Promise<{
  invitation: AdminInvitationDto;
  inviteUrl: string;
  emailDispatched: boolean;
  emailNotice: string | null;
}> {
  const normalizedEmail = input.email.trim().toLowerCase();
  const expiresInDays = input.expiresInDays ?? 7;

  // Validate workspace pairing
  const hasWorkspaceId = Boolean(input.workspaceId);
  const hasWorkspaceRole = Boolean(input.workspaceRole);
  if (hasWorkspaceId !== hasWorkspaceRole) {
    throw badRequest(
      'INVALID_WORKSPACE_ASSIGNMENT',
      'Both workspaceId and workspaceRole must be provided together when assigning a workspace.'
    );
  }

  let workspaceName: string | null = null;
  if (input.workspaceId && input.workspaceRole) {
    if (!INVITABLE_WORKSPACE_ROLES.includes(input.workspaceRole)) {
      throw badRequest('INVALID_WORKSPACE_ROLE', 'Selected workspace role cannot be assigned via invitation.');
    }
    const [ws] = await db
      .select({ id: workspaces.id, name: workspaces.name, archivedAt: workspaces.archivedAt })
      .from(workspaces)
      .where(eq(workspaces.id, input.workspaceId))
      .limit(1);

    if (!ws || ws.archivedAt !== null) {
      throw notFound('WORKSPACE_NOT_FOUND', 'Target workspace not found or is archived.');
    }
    workspaceName = ws.name;
  }

  // Ensure trusted base URL BEFORE creating token
  const publicBaseUrl = resolveTrustedPublicAppBaseUrl(env);

  // Reject if a user with this email already exists
  const existingUser = await db
    .select({ id: users.id })
    .from(users)
    .where(eq(users.email, normalizedEmail))
    .limit(1);
  if (existingUser.length > 0) {
    throw conflict('EMAIL_ALREADY_REGISTERED', 'A user account with this email already exists.');
  }

  const [actor] = await db
    .select({ fullName: users.fullName, email: users.email })
    .from(users)
    .where(eq(users.id, actorUserId))
    .limit(1);

  const rawToken = generateOpaqueToken();
  const tokenHash = hashOpaqueToken(rawToken);
  const now = new Date();
  const expiresAt = new Date(now.getTime() + expiresInDays * 24 * 60 * 60 * 1000);

  const created = await db.transaction(async (tx) => {
    // Revoke any prior open invitation for the same email so old links are invalidated atomically
    await tx
      .update(userInvitations)
      .set({
        revokedAt: now,
        revokedBy: actorUserId,
      })
      .where(
        and(
          eq(userInvitations.email, normalizedEmail),
          isNull(userInvitations.acceptedAt),
          isNull(userInvitations.revokedAt)
        )
      );

    const [inserted] = await tx
      .insert(userInvitations)
      .values({
        email: normalizedEmail,
        platformRole: input.platformRole,
        workspaceId: input.workspaceId ?? null,
        workspaceRole: input.workspaceRole ?? null,
        tokenHash,
        invitedBy: actorUserId,
        expiresAt,
      })
      .returning();

    return inserted!;
  });

  const inviteUrl = `${publicBaseUrl}/?inviteToken=${encodeURIComponent(rawToken)}`;

  await writePlatformAuditLog(db, {
    actorUserId,
    action: 'invitation.created',
    entityType: 'user_invitation',
    entityId: created.id,
    afterState: {
      email: normalizedEmail,
      platformRole: input.platformRole,
      workspaceId: input.workspaceId ?? null,
      workspaceRole: input.workspaceRole ?? null,
      expiresAt: expiresAt.toISOString(),
    },
    ipAddress: meta.ipAddress,
    userAgent: meta.userAgent,
    requestId: meta.requestId,
  });

  // Dispatch via dedicated System SMTP only when configured (never falls back to workspace SMTP)
  let emailDispatched = false;
  let emailNotice: string | null = null;
  const systemSmtp = resolveSystemSmtpConfig(env);

  if (systemSmtp) {
    const safeInviter = escapeHtml(actor?.fullName || 'An administrator');
    const safeRole = escapeHtml(
      input.platformRole === 'super_admin' ? 'Super Administrator' : 'Standard User'
    );
    const safeWorkspace = workspaceName
      ? `${escapeHtml(workspaceName)} (${escapeHtml(input.workspaceRole || 'member')})`
      : 'Personal Workspace';
    const safeInviteUrl = escapeHtml(inviteUrl);
    const safeExpiry = escapeHtml(expiresAt.toUTCString());

    try {
      await sendSmtpMail(systemSmtp, {
        to: normalizedEmail,
        subject: 'You have been invited to SubVault',
        text: [
          `${actor?.fullName || 'An administrator'} invited you to join SubVault.`,
          `Account role: ${input.platformRole === 'super_admin' ? 'Super Administrator' : 'Standard User'}`,
          `Workspace access: ${workspaceName ? `${workspaceName} (${input.workspaceRole})` : 'Personal Workspace'}`,
          '',
          `Complete your account setup here: ${inviteUrl}`,
          `This invitation expires on ${expiresAt.toUTCString()} and can only be used once.`,
        ].join('\n'),
        html: `<div style="font-family:Inter,system-ui,sans-serif;max-width:520px;margin:0 auto;padding:24px;background:#111115;color:#f4f4f5;border-radius:16px;border:1px solid #27272a;">
          <h2 style="margin:0 0 12px;font-size:18px;color:#ffffff;">You're invited to SubVault</h2>
          <p style="font-size:14px;color:#d4d4d8;line-height:1.6;">
            <strong>${safeInviter}</strong> has invited you to create your SubVault account.
          </p>
          <div style="margin:16px 0;padding:12px 14px;background:#1b1b21;border-radius:10px;border:1px solid #27272a;font-size:13px;color:#d4d4d8;">
            <div><strong>Account role:</strong> ${safeRole}</div>
            <div style="margin-top:4px;"><strong>Workspace:</strong> ${safeWorkspace}</div>
          </div>
          <div style="margin:22px 0;">
            <a href="${safeInviteUrl}" style="display:inline-block;padding:11px 20px;background:#7c3aed;color:#ffffff;text-decoration:none;border-radius:10px;font-size:14px;font-weight:600;">
              Accept Invitation
            </a>
          </div>
          <p style="font-size:12px;color:#a1a1aa;line-height:1.5;">
            This single-use link expires on ${safeExpiry}. If the button does not work, copy this URL into your browser:<br />
            <span style="word-break:break-all;color:#c4b5fd;">${safeInviteUrl}</span>
          </p>
        </div>`,
      });
      emailDispatched = true;
    } catch (err) {
      logger.warn(
        {
          requestId: meta.requestId,
          invitationId: created.id,
          errMessage: err instanceof Error ? err.message : 'smtp_error',
        },
        'System SMTP delivery failed for invitation email; returning copyable URL'
      );
      emailNotice = 'Invitation link created, but email delivery failed. Copy and share the link manually.';
    }
  } else {
    emailNotice = 'System SMTP is not configured. Copy and share the invitation link directly.';
  }

  const invitationDto: AdminInvitationDto = {
    id: created.id,
    email: created.email,
    platformRole: input.platformRole,
    workspaceId: created.workspaceId,
    workspaceName,
    workspaceRole: (created.workspaceRole as WorkspaceRole | null) ?? null,
    permissions: computeEffectiveInvitePermissions(
      input.platformRole,
      (created.workspaceRole as WorkspaceRole | null) ?? null
    ),
    status: 'pending',
    invitedByName: actor?.fullName ?? 'Administrator',
    invitedByEmail: actor?.email ?? '',
    expiresAt: created.expiresAt.toISOString(),
    acceptedAt: null,
    revokedAt: null,
    createdAt: created.createdAt.toISOString(),
  };

  return {
    invitation: invitationDto,
    inviteUrl,
    emailDispatched,
    emailNotice,
  };
}

export async function revokeAdminInvitation(
  db: SubVaultDb,
  actorUserId: string,
  invitationId: string,
  meta: RequestMeta
): Promise<{ id: string; status: 'revoked'; revokedAt: string }> {
  const [existing] = await db
    .select()
    .from(userInvitations)
    .where(eq(userInvitations.id, invitationId))
    .limit(1);

  if (!existing) {
    throw notFound('INVITATION_NOT_FOUND', 'Invitation not found.');
  }

  if (existing.acceptedAt !== null) {
    throw conflict('INVITATION_ALREADY_ACCEPTED', 'Accepted invitations cannot be revoked.');
  }

  if (existing.revokedAt !== null) {
    throw conflict('INVITATION_ALREADY_REVOKED', 'This invitation has already been revoked.');
  }

  const now = new Date();
  const [updated] = await db
    .update(userInvitations)
    .set({
      revokedAt: now,
      revokedBy: actorUserId,
    })
    .where(
      and(
        eq(userInvitations.id, invitationId),
        isNull(userInvitations.acceptedAt),
        isNull(userInvitations.revokedAt)
      )
    )
    .returning();

  if (!updated) {
    throw conflict('INVITATION_STATE_CHANGED', 'Invitation could not be revoked because its status changed.');
  }

  await writePlatformAuditLog(db, {
    actorUserId,
    action: 'invitation.revoked',
    entityType: 'user_invitation',
    entityId: invitationId,
    beforeState: { email: existing.email, status: deriveInvitationStatus(existing, now) },
    afterState: { email: existing.email, status: 'revoked' },
    ipAddress: meta.ipAddress,
    userAgent: meta.userAgent,
    requestId: meta.requestId,
  });

  return {
    id: updated.id,
    status: 'revoked',
    revokedAt: now.toISOString(),
  };
}
