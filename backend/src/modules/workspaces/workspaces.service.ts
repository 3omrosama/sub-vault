import { and, desc, eq, gt, isNull, ne, notLike, sql } from 'drizzle-orm';
import { withWorkspaceTx, type SubVaultDb } from '../../db/index.js';
import {
  auditLogs,
  categories,
  organizations,
  sessions,
  users,
  workspaceInvitations,
  workspaceMembers,
  workspaces,
  workspaceSettings,
} from '../../db/schema/index.js';
import {
  getRolePermissions,
  hasPermission,
  requiresOwnerPrivilegeForMemberAction,
  type WorkspaceRole,
} from '../../rbac/permissions.js';
import { writeAuditLog } from '../../shared/audit.js';
import { DEFAULT_WORKSPACE_CATEGORIES } from '../../shared/defaultCategories.js';
import { badRequest, conflict, forbidden, notFound } from '../../shared/errors.js';
import {
  generateOpaqueToken,
  hashOpaqueToken,
  makeUniqueSlug,
  type RequestMeta,
} from '../auth/auth.service.js';

export async function createCompanyWorkspace(
  db: SubVaultDb,
  actorUserId: string,
  input: {
    name: string;
    slug?: string;
    organizationId?: string;
    defaultCurrency?: 'USD' | 'EUR' | 'EGP' | 'SAR' | 'GBP';
  },
  meta: RequestMeta
) {
  if (input.organizationId) {
    const [org] = await db
      .select({ id: organizations.id })
      .from(organizations)
      .where(eq(organizations.id, input.organizationId))
      .limit(1);
    if (!org) {
      throw notFound('ORGANIZATION_NOT_FOUND', 'Organization not found.');
    }
  }

  const slug = input.slug ? input.slug.trim().toLowerCase() : makeUniqueSlug(input.name);

  const created = await db.transaction(async (tx) => {
    const [ws] = await tx
      .insert(workspaces)
      .values({
        name: input.name.trim(),
        slug,
        type: 'company',
        organizationId: input.organizationId ?? null,
        createdBy: actorUserId,
      })
      .returning();

    await tx.insert(workspaceMembers).values({
      workspaceId: ws!.id,
      userId: actorUserId,
      role: 'owner',
    });

    await tx.execute(sql`SELECT set_config('app.current_workspace_id', ${ws!.id}, true)`);

    const defaultCurrency = input.defaultCurrency ?? 'USD';
    await tx.insert(workspaceSettings).values({
      workspaceId: ws!.id,
      defaultCurrency,
      exchangeBaseCurrency: defaultCurrency,
      updatedBy: actorUserId,
    });

    await tx.insert(categories).values(
      DEFAULT_WORKSPACE_CATEGORIES.map((cat) => ({
        workspaceId: ws!.id,
        slug: cat.slug,
        name: cat.name,
        nameAr: cat.nameAr,
        description: cat.description,
        color: cat.color,
        icon: cat.icon,
        isDefault: true,
      }))
    );

    await writeAuditLog(tx, {
      workspaceId: ws!.id,
      actorUserId,
      action: 'workspace.created',
      entityType: 'workspace',
      entityId: ws!.id,
      afterState: { name: ws!.name, slug: ws!.slug, type: ws!.type },
      ipAddress: meta.ipAddress,
      userAgent: meta.userAgent,
      requestId: meta.requestId,
    });

    return ws!;
  });

  return {
    ...created,
    role: 'owner' as WorkspaceRole,
    permissions: getRolePermissions('owner'),
  };
}

export async function switchActiveWorkspace(
  db: SubVaultDb,
  userId: string,
  sessionId: string,
  workspaceId: string
) {
  await db
    .update(sessions)
    .set({ activeWorkspaceId: workspaceId })
    .where(and(eq(sessions.id, sessionId), eq(sessions.userId, userId), isNull(sessions.revokedAt)));
  return { activeWorkspaceId: workspaceId };
}

export async function updateWorkspaceDetails(
  db: SubVaultDb,
  workspaceId: string,
  actorUserId: string,
  updates: { name?: string; slug?: string },
  meta: RequestMeta
) {
  return withWorkspaceTx(db, workspaceId, async (tx) => {
    const [before] = await tx
      .select()
      .from(workspaces)
      .where(eq(workspaces.id, workspaceId))
      .limit(1);

    if (!before) {
      throw notFound('WORKSPACE_NOT_FOUND', 'Workspace not found.');
    }

    const [updated] = await tx
      .update(workspaces)
      .set({
        ...(updates.name !== undefined ? { name: updates.name.trim() } : {}),
        ...(updates.slug !== undefined ? { slug: updates.slug.trim().toLowerCase() } : {}),
      })
      .where(eq(workspaces.id, workspaceId))
      .returning();

    await writeAuditLog(tx, {
      workspaceId,
      actorUserId,
      action: 'workspace.updated',
      entityType: 'workspace',
      entityId: workspaceId,
      beforeState: { name: before.name, slug: before.slug },
      afterState: { name: updated!.name, slug: updated!.slug },
      ipAddress: meta.ipAddress,
      userAgent: meta.userAgent,
      requestId: meta.requestId,
    });

    return updated!;
  });
}

export async function archiveWorkspace(
  db: SubVaultDb,
  workspaceId: string,
  actorUserId: string,
  meta: RequestMeta
) {
  return withWorkspaceTx(db, workspaceId, async (tx) => {
    const now = new Date();
    const [updated] = await tx
      .update(workspaces)
      .set({ archivedAt: now })
      .where(and(eq(workspaces.id, workspaceId), isNull(workspaces.archivedAt)))
      .returning();

    if (!updated) {
      throw conflict('WORKSPACE_ALREADY_ARCHIVED', 'Workspace is already archived.');
    }

    await writeAuditLog(tx, {
      workspaceId,
      actorUserId,
      action: 'workspace.archived',
      entityType: 'workspace',
      entityId: workspaceId,
      afterState: { archivedAt: now.toISOString() },
      ipAddress: meta.ipAddress,
      userAgent: meta.userAgent,
      requestId: meta.requestId,
    });

    return updated;
  });
}

export async function listWorkspaceMembers(db: SubVaultDb, workspaceId: string) {
  return db
    .select({
      membershipId: workspaceMembers.id,
      userId: users.id,
      email: users.email,
      fullName: users.fullName,
      avatarUrl: users.avatarUrl,
      role: workspaceMembers.role,
      joinedAt: workspaceMembers.joinedAt,
    })
    .from(workspaceMembers)
    .innerJoin(users, eq(workspaceMembers.userId, users.id))
    .where(eq(workspaceMembers.workspaceId, workspaceId))
    .orderBy(workspaceMembers.joinedAt);
}

export async function createWorkspaceInvitation(
  db: SubVaultDb,
  workspaceId: string,
  actorUserId: string,
  actorRole: WorkspaceRole,
  input: { email: string; role: Exclude<WorkspaceRole, 'owner'>; expiresInDays?: number },
  meta: RequestMeta
) {
  // Only workspace owners can invite new admins
  if (input.role === 'admin' && !hasPermission(actorRole, 'workspace:owner_ops')) {
    throw forbidden('Only workspace owners can invite administrators.');
  }

  const normalizedEmail = input.email.trim().toLowerCase();

  // Check if user is already a member of this workspace
  const existingMember = await db
    .select({ id: workspaceMembers.id })
    .from(workspaceMembers)
    .innerJoin(users, eq(workspaceMembers.userId, users.id))
    .where(and(eq(workspaceMembers.workspaceId, workspaceId), eq(users.email, normalizedEmail)))
    .limit(1);

  if (existingMember.length > 0) {
    throw conflict('ALREADY_MEMBER', 'This user is already a member of the workspace.');
  }

  const rawToken = generateOpaqueToken();
  const tokenHash = hashOpaqueToken(rawToken);
  const expiresAt = new Date(
    Date.now() + (input.expiresInDays ?? 7) * 24 * 60 * 60 * 1000
  );

  const invitation = await withWorkspaceTx(db, workspaceId, async (tx) => {
    const [created] = await tx
      .insert(workspaceInvitations)
      .values({
        workspaceId,
        email: normalizedEmail,
        role: input.role,
        tokenHash,
        invitedBy: actorUserId,
        expiresAt,
      })
      .returning();

    await writeAuditLog(tx, {
      workspaceId,
      actorUserId,
      action: 'member.invited',
      entityType: 'workspace_invitation',
      entityId: created!.id,
      afterState: { email: normalizedEmail, role: input.role, expiresAt: expiresAt.toISOString() },
      ipAddress: meta.ipAddress,
      userAgent: meta.userAgent,
      requestId: meta.requestId,
    });

    return created!;
  });

  return {
    id: invitation.id,
    workspaceId: invitation.workspaceId,
    email: invitation.email,
    role: invitation.role,
    expiresAt: invitation.expiresAt,
    inviteToken: rawToken,
  };
}

export async function acceptWorkspaceInvitation(
  db: SubVaultDb,
  rawToken: string,
  userId: string,
  userEmail: string,
  meta: RequestMeta
) {
  const tokenHash = hashOpaqueToken(rawToken);
  const now = new Date();

  const [invite] = await db
    .select()
    .from(workspaceInvitations)
    .where(
      and(
        eq(workspaceInvitations.tokenHash, tokenHash),
        isNull(workspaceInvitations.acceptedAt),
        gt(workspaceInvitations.expiresAt, now)
      )
    )
    .limit(1);

  if (!invite) {
    throw notFound('INVITATION_INVALID', 'Invitation token is invalid or has expired.');
  }

  if (invite.email.toLowerCase() !== userEmail.toLowerCase()) {
    throw forbidden('This invitation was issued for a different email address.');
  }

  return withWorkspaceTx(db, invite.workspaceId, async (tx) => {
    const marked = await tx
      .update(workspaceInvitations)
      .set({ acceptedAt: now })
      .where(and(eq(workspaceInvitations.id, invite.id), isNull(workspaceInvitations.acceptedAt)))
      .returning({ id: workspaceInvitations.id });

    if (marked.length === 0) {
      throw conflict('INVITATION_ALREADY_ACCEPTED', 'Invitation has already been accepted.');
    }

    const [membership] = await tx
      .insert(workspaceMembers)
      .values({
        workspaceId: invite.workspaceId,
        userId,
        role: invite.role,
        invitedBy: invite.invitedBy,
      })
      .returning();

    await writeAuditLog(tx, {
      workspaceId: invite.workspaceId,
      actorUserId: userId,
      action: 'member.joined',
      entityType: 'workspace_member',
      entityId: membership!.id,
      afterState: { userId, role: invite.role },
      ipAddress: meta.ipAddress,
      userAgent: meta.userAgent,
      requestId: meta.requestId,
    });

    return {
      workspaceId: invite.workspaceId,
      role: invite.role as WorkspaceRole,
      permissions: getRolePermissions(invite.role as WorkspaceRole),
    };
  });
}

export async function updateMemberRole(
  db: SubVaultDb,
  workspaceId: string,
  actorUserId: string,
  actorRole: WorkspaceRole,
  targetUserId: string,
  newRole: WorkspaceRole,
  meta: RequestMeta
) {
  return withWorkspaceTx(db, workspaceId, async (tx) => {
    const [target] = await tx
      .select()
      .from(workspaceMembers)
      .where(
        and(eq(workspaceMembers.workspaceId, workspaceId), eq(workspaceMembers.userId, targetUserId))
      )
      .limit(1);

    if (!target) {
      throw notFound('MEMBER_NOT_FOUND', 'Workspace member not found.');
    }

    const currentRole = target.role as WorkspaceRole;
    if (
      requiresOwnerPrivilegeForMemberAction(currentRole, newRole) &&
      !hasPermission(actorRole, 'workspace:owner_ops')
    ) {
      throw forbidden('Only workspace owners can modify owner or administrator roles.');
    }

    if (currentRole === 'owner' && newRole !== 'owner') {
      const owners = await tx
        .select({ id: workspaceMembers.id })
        .from(workspaceMembers)
        .where(and(eq(workspaceMembers.workspaceId, workspaceId), eq(workspaceMembers.role, 'owner')));
      if (owners.length <= 1) {
        throw conflict(
          'LAST_OWNER_PROTECTED',
          'Cannot demote the last remaining owner of a workspace.'
        );
      }
    }

    const [updated] = await tx
      .update(workspaceMembers)
      .set({ role: newRole })
      .where(eq(workspaceMembers.id, target.id))
      .returning();

    await writeAuditLog(tx, {
      workspaceId,
      actorUserId,
      action: 'member.role_updated',
      entityType: 'workspace_member',
      entityId: target.id,
      beforeState: { userId: targetUserId, role: currentRole },
      afterState: { userId: targetUserId, role: newRole },
      ipAddress: meta.ipAddress,
      userAgent: meta.userAgent,
      requestId: meta.requestId,
    });

    return {
      userId: updated!.userId,
      role: updated!.role as WorkspaceRole,
      permissions: getRolePermissions(updated!.role as WorkspaceRole),
    };
  });
}

export async function removeWorkspaceMember(
  db: SubVaultDb,
  workspaceId: string,
  actorUserId: string,
  actorRole: WorkspaceRole,
  targetUserId: string,
  meta: RequestMeta
) {
  return withWorkspaceTx(db, workspaceId, async (tx) => {
    const [target] = await tx
      .select()
      .from(workspaceMembers)
      .where(
        and(eq(workspaceMembers.workspaceId, workspaceId), eq(workspaceMembers.userId, targetUserId))
      )
      .limit(1);

    if (!target) {
      throw notFound('MEMBER_NOT_FOUND', 'Workspace member not found.');
    }

    const currentRole = target.role as WorkspaceRole;
    if (
      requiresOwnerPrivilegeForMemberAction(currentRole) &&
      !hasPermission(actorRole, 'workspace:owner_ops')
    ) {
      throw forbidden('Only workspace owners can remove owners or administrators.');
    }

    if (currentRole === 'owner') {
      const owners = await tx
        .select({ id: workspaceMembers.id })
        .from(workspaceMembers)
        .where(and(eq(workspaceMembers.workspaceId, workspaceId), eq(workspaceMembers.role, 'owner')));
      if (owners.length <= 1) {
        throw conflict(
          'LAST_OWNER_PROTECTED',
          'Cannot remove the last remaining owner of a workspace.'
        );
      }
    }

    await tx.delete(workspaceMembers).where(eq(workspaceMembers.id, target.id));

    await writeAuditLog(tx, {
      workspaceId,
      actorUserId,
      action: 'member.removed',
      entityType: 'workspace_member',
      entityId: target.id,
      beforeState: { userId: targetUserId, role: currentRole },
      ipAddress: meta.ipAddress,
      userAgent: meta.userAgent,
      requestId: meta.requestId,
    });

    return { removed: true, userId: targetUserId };
  });
}

export async function queryWorkspaceAuditLogs(
  db: SubVaultDb,
  workspaceId: string,
  callerRole: WorkspaceRole,
  query: { entityType?: string; action?: string; page: number; limit: number }
) {
  if (query.page < 1 || query.limit < 1 || query.limit > 100) {
    throw badRequest('INVALID_PAGINATION', 'Page must be >= 1 and limit between 1 and 100.');
  }

  return withWorkspaceTx(db, workspaceId, async (tx) => {
    const canSeeSecretAudits = hasPermission(callerRole, 'secrets:read_meta');
    const conditions = [eq(auditLogs.workspaceId, workspaceId)];

    if (!canSeeSecretAudits) {
      conditions.push(ne(auditLogs.entityType, 'secret'));
      conditions.push(notLike(auditLogs.action, 'secret.%'));
    }
    if (query.entityType) {
      conditions.push(eq(auditLogs.entityType, query.entityType));
    }
    if (query.action) {
      conditions.push(eq(auditLogs.action, query.action));
    }

    const offset = (query.page - 1) * query.limit;
    const rows = await tx
      .select()
      .from(auditLogs)
      .where(and(...conditions))
      .orderBy(desc(auditLogs.createdAt))
      .limit(query.limit)
      .offset(offset);

    const countRes = await tx
      .select({ count: sql<number>`count(*)::int` })
      .from(auditLogs)
      .where(and(...conditions));

    const total = countRes[0]?.count ?? 0;

    return {
      data: rows,
      meta: {
        page: query.page,
        limit: query.limit,
        total,
        totalPages: Math.max(1, Math.ceil(total / query.limit)),
      },
    };
  });
}
