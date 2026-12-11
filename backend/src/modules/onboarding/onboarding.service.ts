import crypto from 'node:crypto';
import argon2 from 'argon2';
import { eq, sql } from 'drizzle-orm';
import type { AppEnv } from '../../config/env.js';
import type { SubVaultDb } from '../../db/index.js';
import {
  categories,
  sessions,
  systemSettings,
  userInvitations,
  users,
  workspaceMembers,
  workspaces,
  workspaceSettings,
} from '../../db/schema/index.js';
import { generateCsrfToken } from '../../middleware/csrf.js';
import { signAccessToken, type PlatformRole } from '../../middleware/auth.js';
import {
  getRolePermissions,
  isWorkspaceRole,
  type WorkspaceRole,
} from '../../rbac/permissions.js';
import { writeAuditLog } from '../../shared/audit.js';
import { DEFAULT_WORKSPACE_CATEGORIES } from '../../shared/defaultCategories.js';
import { AppError, conflict, forbidden, notFound } from '../../shared/errors.js';
import {
  ARGON2_OPTIONS,
  generateOpaqueToken,
  hashOpaqueToken,
  listUserWorkspaces,
  makeUniqueSlug,
  sanitizeUser,
  type RequestMeta,
} from '../auth/auth.service.js';

export interface PublicSetupStatus {
  installationCompleted: boolean;
  publicRegistrationEnabled: boolean;
}

export interface InvitationPreview {
  email: string;
  platformRole: PlatformRole;
  workspaceName: string | null;
  workspaceRole: WorkspaceRole | null;
  permissions: string[];
  expiresAt: string;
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

export function computeEffectiveInvitePermissions(
  platformRole: PlatformRole,
  workspaceRole: WorkspaceRole | null
): string[] {
  const perms: string[] = [];
  if (platformRole === 'super_admin') {
    perms.push(
      'system:manage_settings',
      'system:manage_users',
      'system:manage_invitations',
      'system:view_platform_audit'
    );
  }
  if (workspaceRole && isWorkspaceRole(workspaceRole)) {
    perms.push(...getRolePermissions(workspaceRole));
  } else {
    perms.push(...getRolePermissions('owner'));
  }
  return Array.from(new Set(perms));
}

export async function getPublicSetupStatus(db: SubVaultDb): Promise<PublicSetupStatus> {
  const rows = await db
    .select({
      installationCompleted: systemSettings.installationCompleted,
      publicRegistrationEnabled: systemSettings.publicRegistrationEnabled,
    })
    .from(systemSettings)
    .where(eq(systemSettings.id, 1))
    .limit(1);

  const row = rows[0];
  if (!row) {
    return {
      installationCompleted: false,
      publicRegistrationEnabled: false,
    };
  }

  return {
    installationCompleted: row.installationCompleted,
    publicRegistrationEnabled: row.installationCompleted ? row.publicRegistrationEnabled : false,
  };
}

export async function completeFirstInstallation(
  db: SubVaultDb,
  env: AppEnv,
  input: {
    email: string;
    password: string;
    fullName: string;
    workspaceName?: string;
    defaultCurrency?: 'USD' | 'EUR' | 'EGP' | 'SAR' | 'GBP';
    preferredLanguage?: 'en' | 'ar';
    preferredTheme?: 'dark' | 'light';
  },
  meta: RequestMeta
) {
  const normalizedEmail = input.email.trim().toLowerCase();
  const trimmedName = input.fullName.trim();
  const preferredLanguage = input.preferredLanguage ?? 'en';
  const preferredTheme = input.preferredTheme ?? 'dark';
  const defaultCurrency = input.defaultCurrency ?? 'USD';

  const passwordHash = await argon2.hash(input.password, ARGON2_OPTIONS);
  const refreshToken = generateOpaqueToken();
  const refreshTokenHash = hashOpaqueToken(refreshToken);
  const tokenFamilyId = crypto.randomUUID();
  const now = new Date();
  const expiresAt = new Date(now.getTime() + env.REFRESH_TOKEN_TTL_DAYS * 24 * 60 * 60 * 1000);

  let result: {
    user: typeof users.$inferSelect;
    workspaceId: string;
    sessionId: string;
  };

  try {
    result = await db.transaction(async (tx) => {
      const procRes = await tx.execute<{
        user_id: string;
        email: string;
        full_name: string;
        platform_role: string;
      }>(
        sql`SELECT user_id, email, full_name, platform_role
            FROM subvault_internal.complete_first_installation(
              ${normalizedEmail}::public.citext,
              ${passwordHash},
              ${trimmedName},
              ${preferredLanguage},
              ${preferredTheme},
              ${meta.requestId}
            )`
      );

      const createdRow = procRes.rows[0];
      if (!createdRow?.user_id) {
        throw conflict(
          'INSTALLATION_ALREADY_COMPLETED',
          'Initial installation has already been completed and is permanently locked.'
        );
      }

      const [createdUser] = await tx
        .select()
        .from(users)
        .where(eq(users.id, createdRow.user_id))
        .limit(1);

      if (!createdUser) {
        throw new AppError({
          statusCode: 500,
          code: 'INSTALLATION_FAILED',
          message: 'Failed to load newly initialized administrator account.',
        });
      }

      const workspaceName = (
        input.workspaceName?.trim() || `${trimmedName}'s Personal Vault`
      ).slice(0, 120);

      const [personalWs] = await tx
        .insert(workspaces)
        .values({
          name: workspaceName,
          slug: makeUniqueSlug(`${trimmedName}-vault`),
          type: 'personal',
          createdBy: createdUser.id,
        })
        .returning();

      await tx.insert(workspaceMembers).values({
        workspaceId: personalWs!.id,
        userId: createdUser.id,
        role: 'owner',
      });

      await tx.execute(sql`SELECT set_config('app.current_workspace_id', ${personalWs!.id}, true)`);

      await tx.insert(workspaceSettings).values({
        workspaceId: personalWs!.id,
        defaultCurrency,
        exchangeBaseCurrency: defaultCurrency,
        updatedBy: createdUser.id,
      });

      await tx.insert(categories).values(
        DEFAULT_WORKSPACE_CATEGORIES.map((cat) => ({
          workspaceId: personalWs!.id,
          slug: cat.slug,
          name: cat.name,
          nameAr: cat.nameAr,
          description: cat.description,
          color: cat.color,
          icon: cat.icon,
          isDefault: true,
        }))
      );

      const [session] = await tx
        .insert(sessions)
        .values({
          userId: createdUser.id,
          refreshTokenHash,
          tokenFamilyId,
          activeWorkspaceId: personalWs!.id,
          ipAddress: meta.ipAddress,
          userAgent: meta.userAgent,
          lastReauthAt: now,
          expiresAt,
        })
        .returning();

      await writeAuditLog(tx, {
        workspaceId: personalWs!.id,
        actorUserId: createdUser.id,
        action: 'workspace.created',
        entityType: 'workspace',
        entityId: personalWs!.id,
        afterState: {
          name: personalWs!.name,
          type: personalWs!.type,
          source: 'first_installation',
        },
        ipAddress: meta.ipAddress,
        userAgent: meta.userAgent,
        requestId: meta.requestId,
      });

      return {
        user: createdUser,
        workspaceId: personalWs!.id,
        sessionId: session!.id,
      };
    });
  } catch (err) {
    if (err instanceof AppError) throw err;
    const { code, message } = extractPgError(err);
    if (code === '23514' || code === '23505' || /already.*completed|already exist/i.test(message)) {
      throw conflict(
        'INSTALLATION_ALREADY_COMPLETED',
        'Initial installation has already been completed and is permanently locked.'
      );
    }
    throw err;
  }

  const accessToken = signAccessToken(
    { sub: result.user.id, sid: result.sessionId },
    env
  );
  const csrfToken = generateCsrfToken();
  const userWorkspaces = await listUserWorkspaces(db, result.user.id);

  return {
    user: sanitizeUser(result.user),
    workspaces: userWorkspaces,
    activeWorkspaceId: result.workspaceId,
    tokens: { accessToken, refreshToken, csrfToken },
  };
}

export async function getInvitationPreview(
  db: SubVaultDb,
  rawToken: string
): Promise<InvitationPreview> {
  const trimmed = rawToken.trim();
  if (trimmed.length < 16 || trimmed.length > 256) {
    throw notFound('INVITATION_INVALID', 'This invitation link is invalid.');
  }

  const tokenHash = hashOpaqueToken(trimmed);
  const rows = await db
    .select({
      email: userInvitations.email,
      platformRole: userInvitations.platformRole,
      workspaceRole: userInvitations.workspaceRole,
      workspaceName: workspaces.name,
      expiresAt: userInvitations.expiresAt,
      acceptedAt: userInvitations.acceptedAt,
      revokedAt: userInvitations.revokedAt,
    })
    .from(userInvitations)
    .leftJoin(workspaces, eq(userInvitations.workspaceId, workspaces.id))
    .where(eq(userInvitations.tokenHash, tokenHash))
    .limit(1);

  const invite = rows[0];
  if (!invite) {
    throw notFound('INVITATION_INVALID', 'This invitation link is invalid or does not exist.');
  }

  if (invite.acceptedAt !== null) {
    throw new AppError({
      statusCode: 410,
      code: 'INVITATION_ALREADY_ACCEPTED',
      message: 'This invitation has already been used.',
    });
  }

  if (invite.revokedAt !== null) {
    throw new AppError({
      statusCode: 410,
      code: 'INVITATION_REVOKED',
      message: 'This invitation has been revoked by an administrator.',
    });
  }

  if (invite.expiresAt.getTime() <= Date.now()) {
    throw new AppError({
      statusCode: 410,
      code: 'INVITATION_EXPIRED',
      message: 'This invitation link has expired. Please request a new invitation.',
    });
  }

  const platformRole: PlatformRole =
    invite.platformRole === 'super_admin' ? 'super_admin' : 'user';
  const workspaceRole: WorkspaceRole | null =
    invite.workspaceRole && isWorkspaceRole(invite.workspaceRole) ? invite.workspaceRole : null;

  return {
    email: invite.email,
    platformRole,
    workspaceName: invite.workspaceName ?? null,
    workspaceRole,
    permissions: computeEffectiveInvitePermissions(platformRole, workspaceRole),
    expiresAt: invite.expiresAt.toISOString(),
  };
}

export async function acceptOnboardingInvitation(
  db: SubVaultDb,
  env: AppEnv,
  rawToken: string,
  input: {
    fullName: string;
    password: string;
    preferredLanguage?: 'en' | 'ar';
    preferredTheme?: 'dark' | 'light';
  },
  meta: RequestMeta
) {
  const trimmedToken = rawToken.trim();
  if (trimmedToken.length < 16 || trimmedToken.length > 256) {
    throw notFound('INVITATION_INVALID', 'This invitation link is invalid.');
  }

  const tokenHash = hashOpaqueToken(trimmedToken);
  const trimmedName = input.fullName.trim();
  const preferredLanguage = input.preferredLanguage ?? 'en';
  const preferredTheme = input.preferredTheme ?? 'dark';

  const passwordHash = await argon2.hash(input.password, ARGON2_OPTIONS);
  const refreshToken = generateOpaqueToken();
  const refreshTokenHash = hashOpaqueToken(refreshToken);
  const tokenFamilyId = crypto.randomUUID();
  const now = new Date();
  const expiresAt = new Date(now.getTime() + env.REFRESH_TOKEN_TTL_DAYS * 24 * 60 * 60 * 1000);

  let result: {
    user: typeof users.$inferSelect;
    activeWorkspaceId: string;
    sessionId: string;
  };

  try {
    result = await db.transaction(async (tx) => {
      const procRes = await tx.execute<{
        invitation_id: string;
        user_id: string;
        email: string;
        platform_role: string;
        workspace_id: string | null;
        workspace_role: string | null;
        invited_by: string;
      }>(
        sql`SELECT invitation_id, user_id, email, platform_role, workspace_id, workspace_role, invited_by
            FROM subvault_internal.accept_user_invitation(
              ${tokenHash}::char(64),
              ${trimmedName},
              ${passwordHash},
              ${preferredLanguage},
              ${preferredTheme},
              ${meta.requestId}
            )`
      );

      const accepted = procRes.rows[0];
      if (!accepted?.user_id) {
        throw notFound('INVITATION_INVALID', 'This invitation link is invalid.');
      }

      const [createdUser] = await tx
        .select()
        .from(users)
        .where(eq(users.id, accepted.user_id))
        .limit(1);

      if (!createdUser) {
        throw new AppError({
          statusCode: 500,
          code: 'INVITATION_ACCEPT_FAILED',
          message: 'Unable to load newly created user account.',
        });
      }

      let activeWorkspaceId: string;

      if (accepted.workspace_id && accepted.workspace_role && isWorkspaceRole(accepted.workspace_role)) {
        // Assign the user strictly to the server-stored workspace and role from the invitation
        const [membership] = await tx
          .insert(workspaceMembers)
          .values({
            workspaceId: accepted.workspace_id,
            userId: createdUser.id,
            role: accepted.workspace_role,
            invitedBy: accepted.invited_by,
          })
          .returning();

        await tx.execute(
          sql`SELECT set_config('app.current_workspace_id', ${accepted.workspace_id}, true)`
        );

        await writeAuditLog(tx, {
          workspaceId: accepted.workspace_id,
          actorUserId: createdUser.id,
          action: 'member.joined',
          entityType: 'workspace_member',
          entityId: membership!.id,
          afterState: {
            userId: createdUser.id,
            role: accepted.workspace_role,
            source: 'user_invitation',
          },
          ipAddress: meta.ipAddress,
          userAgent: meta.userAgent,
          requestId: meta.requestId,
        });

        activeWorkspaceId = accepted.workspace_id;
      } else {
        // Provision the user's personal workspace when no shared workspace was specified
        const workspaceName = `${trimmedName}'s Personal Vault`.slice(0, 120);
        const [personalWs] = await tx
          .insert(workspaces)
          .values({
            name: workspaceName,
            slug: makeUniqueSlug(`${trimmedName}-personal`),
            type: 'personal',
            createdBy: createdUser.id,
          })
          .returning();

        await tx.insert(workspaceMembers).values({
          workspaceId: personalWs!.id,
          userId: createdUser.id,
          role: 'owner',
        });

        await tx.execute(sql`SELECT set_config('app.current_workspace_id', ${personalWs!.id}, true)`);

        await tx.insert(workspaceSettings).values({
          workspaceId: personalWs!.id,
          defaultCurrency: 'USD',
          exchangeBaseCurrency: 'USD',
          updatedBy: createdUser.id,
        });

        await tx.insert(categories).values(
          DEFAULT_WORKSPACE_CATEGORIES.map((cat) => ({
            workspaceId: personalWs!.id,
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
          workspaceId: personalWs!.id,
          actorUserId: createdUser.id,
          action: 'workspace.created',
          entityType: 'workspace',
          entityId: personalWs!.id,
          afterState: { name: personalWs!.name, type: personalWs!.type, source: 'user_invitation' },
          ipAddress: meta.ipAddress,
          userAgent: meta.userAgent,
          requestId: meta.requestId,
        });

        activeWorkspaceId = personalWs!.id;
      }

      const [session] = await tx
        .insert(sessions)
        .values({
          userId: createdUser.id,
          refreshTokenHash,
          tokenFamilyId,
          activeWorkspaceId,
          ipAddress: meta.ipAddress,
          userAgent: meta.userAgent,
          lastReauthAt: now,
          expiresAt,
        })
        .returning();

      return {
        user: createdUser,
        activeWorkspaceId,
        sessionId: session!.id,
      };
    });
  } catch (err) {
    if (err instanceof AppError) throw err;
    const { code, message } = extractPgError(err);
    if (code === 'P0002' || message.includes('INVITATION_INVALID')) {
      throw notFound('INVITATION_INVALID', 'This invitation link is invalid.');
    }
    if (message.includes('INVITATION_ALREADY_ACCEPTED')) {
      throw conflict('INVITATION_ALREADY_ACCEPTED', 'This invitation has already been used.');
    }
    if (message.includes('EMAIL_ALREADY_REGISTERED') || code === '23505') {
      throw conflict('EMAIL_ALREADY_REGISTERED', 'An account with this email already exists.');
    }
    if (code === '22023' || message.includes('INVITATION_REVOKED')) {
      throw new AppError({
        statusCode: 410,
        code: 'INVITATION_REVOKED',
        message: 'This invitation has been revoked by an administrator.',
      });
    }
    if (code === '22007' || message.includes('INVITATION_EXPIRED')) {
      throw new AppError({
        statusCode: 410,
        code: 'INVITATION_EXPIRED',
        message: 'This invitation link has expired.',
      });
    }
    if (code === '42501') {
      throw forbidden('The issuer of this invitation is no longer authorized.');
    }
    throw err;
  }

  const accessToken = signAccessToken(
    { sub: result.user.id, sid: result.sessionId },
    env
  );
  const csrfToken = generateCsrfToken();
  const userWorkspaces = await listUserWorkspaces(db, result.user.id);

  return {
    user: sanitizeUser(result.user),
    workspaces: userWorkspaces,
    activeWorkspaceId: result.activeWorkspaceId,
    tokens: { accessToken, refreshToken, csrfToken },
  };
}
