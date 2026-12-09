import crypto from 'node:crypto';
import argon2 from 'argon2';
import { and, desc, eq, gt, isNull, sql } from 'drizzle-orm';
import type { Response } from 'express';
import type { AppEnv } from '../../config/env.js';
import type { SubVaultDb } from '../../db/index.js';
import {
  categories,
  sessions,
  users,
  workspaceMembers,
  workspaces,
  workspaceSettings,
} from '../../db/schema/index.js';
import {
  ACCESS_COOKIE_NAME,
  CSRF_COOKIE_NAME,
  generateCsrfToken,
  REFRESH_COOKIE_NAME,
} from '../../middleware/csrf.js';
import { signAccessToken } from '../../middleware/auth.js';
import { getRolePermissions, type WorkspaceRole } from '../../rbac/permissions.js';
import { writeAuditLog, writeGlobalAuditLog } from '../../shared/audit.js';
import { DEFAULT_WORKSPACE_CATEGORIES } from '../../shared/defaultCategories.js';
import { AppError, conflict, notFound, unauthorized } from '../../shared/errors.js';

export interface RequestMeta {
  ipAddress: string | null;
  userAgent: string | null;
  requestId: string;
}

const ARGON2_OPTIONS: argon2.Options = {
  type: argon2.argon2id,
  memoryCost: 65536,
  timeCost: 3,
  parallelism: 1,
};

export function hashOpaqueToken(token: string): string {
  return crypto.createHash('sha256').update(token, 'utf8').digest('hex');
}

export function generateOpaqueToken(): string {
  return crypto.randomBytes(32).toString('base64url');
}

export function makeUniqueSlug(baseName: string): string {
  const cleaned = baseName
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  const suffix = crypto.randomBytes(4).toString('hex');
  return `${cleaned || 'workspace'}-${suffix}`;
}

export function setAuthCookies(
  res: Response,
  env: AppEnv,
  tokens: { accessToken: string; refreshToken: string; csrfToken: string }
): void {
  const refreshMaxAgeMs = env.REFRESH_TOKEN_TTL_DAYS * 24 * 60 * 60 * 1000;
  const accessSameSite = env.COOKIE_SAME_SITE ?? 'lax';
  const refreshSameSite = env.COOKIE_SAME_SITE === 'none' ? 'none' : (env.COOKIE_SAME_SITE ?? 'strict');

  res.cookie(ACCESS_COOKIE_NAME, tokens.accessToken, {
    httpOnly: true,
    secure: env.COOKIE_SECURE,
    sameSite: accessSameSite,
    path: '/',
    maxAge: env.ACCESS_TOKEN_TTL_SECONDS * 1000,
  });

  res.cookie(REFRESH_COOKIE_NAME, tokens.refreshToken, {
    httpOnly: true,
    secure: env.COOKIE_SECURE,
    sameSite: refreshSameSite,
    path: '/api/v1/auth',
    maxAge: refreshMaxAgeMs,
  });

  res.cookie(CSRF_COOKIE_NAME, tokens.csrfToken, {
    httpOnly: false,
    secure: env.COOKIE_SECURE,
    sameSite: accessSameSite,
    path: '/',
    maxAge: refreshMaxAgeMs,
  });
}

export function clearAuthCookies(res: Response, env: AppEnv): void {
  const accessSameSite = env.COOKIE_SAME_SITE ?? 'lax';
  const refreshSameSite = env.COOKIE_SAME_SITE === 'none' ? 'none' : (env.COOKIE_SAME_SITE ?? 'strict');

  res.clearCookie(ACCESS_COOKIE_NAME, {
    httpOnly: true,
    secure: env.COOKIE_SECURE,
    sameSite: accessSameSite,
    path: '/',
  });
  res.clearCookie(REFRESH_COOKIE_NAME, {
    httpOnly: true,
    secure: env.COOKIE_SECURE,
    sameSite: refreshSameSite,
    path: '/api/v1/auth',
  });
  res.clearCookie(CSRF_COOKIE_NAME, {
    httpOnly: false,
    secure: env.COOKIE_SECURE,
    sameSite: accessSameSite,
    path: '/',
  });
}

export async function listUserWorkspaces(db: SubVaultDb, userId: string) {
  const rows = await db
    .select({
      id: workspaces.id,
      organizationId: workspaces.organizationId,
      name: workspaces.name,
      slug: workspaces.slug,
      type: workspaces.type,
      archivedAt: workspaces.archivedAt,
      role: workspaceMembers.role,
      joinedAt: workspaceMembers.joinedAt,
    })
    .from(workspaceMembers)
    .innerJoin(workspaces, eq(workspaceMembers.workspaceId, workspaces.id))
    .where(eq(workspaceMembers.userId, userId))
    .orderBy(workspaces.createdAt);

  return rows.map((row) => ({
    ...row,
    permissions: getRolePermissions(row.role as WorkspaceRole),
  }));
}

export async function registerUser(
  db: SubVaultDb,
  env: AppEnv,
  input: {
    email: string;
    password: string;
    fullName: string;
    preferredLanguage?: 'en' | 'ar';
    preferredTheme?: 'dark' | 'light';
  },
  meta: RequestMeta
) {
  const normalizedEmail = input.email.trim().toLowerCase();

  const existing = await db
    .select({ id: users.id })
    .from(users)
    .where(eq(users.email, normalizedEmail))
    .limit(1);

  if (existing.length > 0) {
    throw conflict('EMAIL_ALREADY_REGISTERED', 'An account with this email already exists.');
  }

  const passwordHash = await argon2.hash(input.password, ARGON2_OPTIONS);
  const refreshToken = generateOpaqueToken();
  const refreshTokenHash = hashOpaqueToken(refreshToken);
  const tokenFamilyId = crypto.randomUUID();
  const expiresAt = new Date(Date.now() + env.REFRESH_TOKEN_TTL_DAYS * 24 * 60 * 60 * 1000);
  const now = new Date();

  const result = await db.transaction(async (tx) => {
    const [createdUser] = await tx
      .insert(users)
      .values({
        email: normalizedEmail,
        passwordHash,
        fullName: input.fullName.trim(),
        preferredLanguage: input.preferredLanguage ?? 'en',
        preferredTheme: input.preferredTheme ?? 'dark',
        lastLoginAt: now,
      })
      .returning();

    const workspaceName = `${createdUser!.fullName}'s Personal Vault`.slice(0, 120);
    const [personalWs] = await tx
      .insert(workspaces)
      .values({
        name: workspaceName,
        slug: makeUniqueSlug(`${createdUser!.fullName}-personal`),
        type: 'personal',
        createdBy: createdUser!.id,
      })
      .returning();

    await tx.insert(workspaceMembers).values({
      workspaceId: personalWs!.id,
      userId: createdUser!.id,
      role: 'owner',
    });

    // Establish RLS workspace context inside the same transaction to seed workspace defaults
    await tx.execute(sql`SELECT set_config('app.current_workspace_id', ${personalWs!.id}, true)`);

    await tx.insert(workspaceSettings).values({
      workspaceId: personalWs!.id,
      defaultCurrency: 'USD',
      exchangeBaseCurrency: 'USD',
      updatedBy: createdUser!.id,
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
        userId: createdUser!.id,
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
      actorUserId: createdUser!.id,
      action: 'auth.registered',
      entityType: 'user',
      entityId: createdUser!.id,
      afterState: { email: createdUser!.email, workspaceId: personalWs!.id },
      ipAddress: meta.ipAddress,
      userAgent: meta.userAgent,
      requestId: meta.requestId,
    });

    return { user: createdUser!, workspace: personalWs!, session: session! };
  });

  const accessToken = signAccessToken(
    { sub: result.user.id, sid: result.session.id },
    env
  );
  const csrfToken = generateCsrfToken();
  const userWorkspaces = await listUserWorkspaces(db, result.user.id);

  return {
    user: sanitizeUser(result.user),
    workspaces: userWorkspaces,
    activeWorkspaceId: result.workspace.id,
    tokens: { accessToken, refreshToken, csrfToken },
  };
}

export async function loginUser(
  db: SubVaultDb,
  env: AppEnv,
  input: { email: string; password: string },
  meta: RequestMeta
) {
  const normalizedEmail = input.email.trim().toLowerCase();

  const rows = await db
    .select()
    .from(users)
    .where(eq(users.email, normalizedEmail))
    .limit(1);

  const user = rows[0];
  if (!user || !user.isActive) {
    await writeGlobalAuditLog(db, {
      actorUserId: user?.id ?? null,
      action: 'auth.login_failed',
      entityType: 'user',
      entityId: user?.id ?? null,
      afterState: { email: normalizedEmail, reason: 'invalid_credentials_or_inactive' },
      ipAddress: meta.ipAddress,
      userAgent: meta.userAgent,
      requestId: meta.requestId,
    });
    throw unauthorized('Invalid email or password.');
  }

  const valid = await argon2.verify(user.passwordHash, input.password);
  if (!valid) {
    await writeGlobalAuditLog(db, {
      actorUserId: user.id,
      action: 'auth.login_failed',
      entityType: 'user',
      entityId: user.id,
      afterState: { email: normalizedEmail, reason: 'invalid_password' },
      ipAddress: meta.ipAddress,
      userAgent: meta.userAgent,
      requestId: meta.requestId,
    });
    throw unauthorized('Invalid email or password.');
  }

  const userWorkspaces = await listUserWorkspaces(db, user.id);
  const defaultWorkspaceId = userWorkspaces[0]?.id ?? null;

  const refreshToken = generateOpaqueToken();
  const refreshTokenHash = hashOpaqueToken(refreshToken);
  const tokenFamilyId = crypto.randomUUID();
  const now = new Date();
  const expiresAt = new Date(now.getTime() + env.REFRESH_TOKEN_TTL_DAYS * 24 * 60 * 60 * 1000);

  const [session] = await db
    .insert(sessions)
    .values({
      userId: user.id,
      refreshTokenHash,
      tokenFamilyId,
      activeWorkspaceId: defaultWorkspaceId,
      ipAddress: meta.ipAddress,
      userAgent: meta.userAgent,
      lastReauthAt: now,
      expiresAt,
    })
    .returning();

  await db.update(users).set({ lastLoginAt: now }).where(eq(users.id, user.id));

  await writeGlobalAuditLog(db, {
    actorUserId: user.id,
    action: 'auth.login_succeeded',
    entityType: 'session',
    entityId: session!.id,
    afterState: { sessionId: session!.id, activeWorkspaceId: defaultWorkspaceId },
    ipAddress: meta.ipAddress,
    userAgent: meta.userAgent,
    requestId: meta.requestId,
  });

  const accessToken = signAccessToken({ sub: user.id, sid: session!.id }, env);
  const csrfToken = generateCsrfToken();

  return {
    user: sanitizeUser({ ...user, lastLoginAt: now }),
    workspaces: userWorkspaces,
    activeWorkspaceId: defaultWorkspaceId,
    tokens: { accessToken, refreshToken, csrfToken },
  };
}

/**
 * Rotates a refresh token inside its token family.
 * If an already-revoked refresh token is presented (replay attack), the ENTIRE token family
 * is immediately revoked and a security audit event is recorded.
 */
export async function rotateRefreshSession(
  db: SubVaultDb,
  env: AppEnv,
  rawRefreshToken: string,
  meta: RequestMeta
) {
  const tokenHash = hashOpaqueToken(rawRefreshToken);

  const rows = await db
    .select({
      session: sessions,
      user: users,
    })
    .from(sessions)
    .innerJoin(users, eq(sessions.userId, users.id))
    .where(eq(sessions.refreshTokenHash, tokenHash))
    .limit(1);

  const found = rows[0];
  if (!found) {
    throw unauthorized('Invalid refresh token.');
  }

  const { session, user } = found;
  const now = new Date();

  // Theft / Replay detection: token already used/revoked -> revoke entire token family!
  if (session.revokedAt !== null) {
    await db
      .update(sessions)
      .set({ revokedAt: now })
      .where(and(eq(sessions.tokenFamilyId, session.tokenFamilyId), isNull(sessions.revokedAt)));

    await writeGlobalAuditLog(db, {
      actorUserId: user.id,
      action: 'auth.refresh_replay_detected',
      entityType: 'session',
      entityId: session.id,
      afterState: { tokenFamilyId: session.tokenFamilyId, revokedEntireFamily: true },
      ipAddress: meta.ipAddress,
      userAgent: meta.userAgent,
      requestId: meta.requestId,
    });

    throw new AppError({
      statusCode: 401,
      code: 'REFRESH_TOKEN_REUSED',
      message: 'Session security alert: refresh token reuse detected. All related sessions revoked.',
    });
  }

  if (session.expiresAt <= now || !user.isActive) {
    await db.update(sessions).set({ revokedAt: now }).where(eq(sessions.id, session.id));
    throw unauthorized('Refresh session expired.');
  }

  const nextRefreshToken = generateOpaqueToken();
  const nextRefreshHash = hashOpaqueToken(nextRefreshToken);
  const nextExpiresAt = new Date(now.getTime() + env.REFRESH_TOKEN_TTL_DAYS * 24 * 60 * 60 * 1000);

  const nextSession = await db.transaction(async (tx) => {
    const revokedRows = await tx
      .update(sessions)
      .set({ revokedAt: now })
      .where(and(eq(sessions.id, session.id), isNull(sessions.revokedAt)))
      .returning({ id: sessions.id });

    // Guard against concurrent double-use race
    if (revokedRows.length === 0) {
      await tx
        .update(sessions)
        .set({ revokedAt: now })
        .where(and(eq(sessions.tokenFamilyId, session.tokenFamilyId), isNull(sessions.revokedAt)));
      throw new AppError({
        statusCode: 401,
        code: 'REFRESH_TOKEN_REUSED',
        message: 'Concurrent refresh token reuse detected. All related sessions revoked.',
      });
    }

    const [created] = await tx
      .insert(sessions)
      .values({
        userId: user.id,
        refreshTokenHash: nextRefreshHash,
        tokenFamilyId: session.tokenFamilyId,
        activeWorkspaceId: session.activeWorkspaceId,
        ipAddress: meta.ipAddress,
        userAgent: meta.userAgent,
        lastReauthAt: session.lastReauthAt,
        expiresAt: nextExpiresAt,
      })
      .returning();

    return created!;
  });

  const accessToken = signAccessToken({ sub: user.id, sid: nextSession.id }, env);
  const csrfToken = generateCsrfToken();

  return {
    sessionId: nextSession.id,
    tokens: { accessToken, refreshToken: nextRefreshToken, csrfToken },
  };
}

export async function reauthenticateSession(
  db: SubVaultDb,
  userId: string,
  sessionId: string,
  password: string,
  meta: RequestMeta
) {
  const [user] = await db.select().from(users).where(eq(users.id, userId)).limit(1);
  if (!user || !user.isActive) {
    throw unauthorized('Account is inactive.');
  }

  const valid = await argon2.verify(user.passwordHash, password);
  if (!valid) {
    await writeGlobalAuditLog(db, {
      actorUserId: userId,
      action: 'auth.reauth_failed',
      entityType: 'session',
      entityId: sessionId,
      ipAddress: meta.ipAddress,
      userAgent: meta.userAgent,
      requestId: meta.requestId,
    });
    throw unauthorized('Password confirmation failed.');
  }

  const now = new Date();
  await db
    .update(sessions)
    .set({ lastReauthAt: now })
    .where(and(eq(sessions.id, sessionId), eq(sessions.userId, userId), isNull(sessions.revokedAt)));

  await writeGlobalAuditLog(db, {
    actorUserId: userId,
    action: 'auth.reauthenticated',
    entityType: 'session',
    entityId: sessionId,
    ipAddress: meta.ipAddress,
    userAgent: meta.userAgent,
    requestId: meta.requestId,
  });

  return { reauthenticatedAt: now.toISOString() };
}

export async function revokeSessionById(
  db: SubVaultDb,
  userId: string,
  targetSessionId: string,
  meta: RequestMeta
) {
  const now = new Date();
  const updated = await db
    .update(sessions)
    .set({ revokedAt: now })
    .where(
      and(
        eq(sessions.id, targetSessionId),
        eq(sessions.userId, userId),
        isNull(sessions.revokedAt)
      )
    )
    .returning({ id: sessions.id });

  if (updated.length === 0) {
    throw notFound('SESSION_NOT_FOUND', 'Active session not found.');
  }

  await writeGlobalAuditLog(db, {
    actorUserId: userId,
    action: 'auth.session_revoked',
    entityType: 'session',
    entityId: targetSessionId,
    ipAddress: meta.ipAddress,
    userAgent: meta.userAgent,
    requestId: meta.requestId,
  });
}

export async function revokeAllUserSessions(db: SubVaultDb, userId: string, meta: RequestMeta) {
  const now = new Date();
  const revoked = await db
    .update(sessions)
    .set({ revokedAt: now })
    .where(and(eq(sessions.userId, userId), isNull(sessions.revokedAt)))
    .returning({ id: sessions.id });

  await writeGlobalAuditLog(db, {
    actorUserId: userId,
    action: 'auth.logout_all',
    entityType: 'user',
    entityId: userId,
    afterState: { revokedCount: revoked.length },
    ipAddress: meta.ipAddress,
    userAgent: meta.userAgent,
    requestId: meta.requestId,
  });

  return { revokedCount: revoked.length };
}

export async function listActiveUserSessions(db: SubVaultDb, userId: string, currentSessionId: string) {
  const now = new Date();
  const rows = await db
    .select({
      id: sessions.id,
      activeWorkspaceId: sessions.activeWorkspaceId,
      ipAddress: sessions.ipAddress,
      userAgent: sessions.userAgent,
      lastReauthAt: sessions.lastReauthAt,
      expiresAt: sessions.expiresAt,
      createdAt: sessions.createdAt,
    })
    .from(sessions)
    .where(and(eq(sessions.userId, userId), isNull(sessions.revokedAt), gt(sessions.expiresAt, now)))
    .orderBy(desc(sessions.createdAt));

  return rows.map((row) => ({
    ...row,
    isCurrent: row.id === currentSessionId,
  }));
}

export async function getUserProfile(db: SubVaultDb, userId: string) {
  const [user] = await db.select().from(users).where(eq(users.id, userId)).limit(1);
  if (!user) {
    throw unauthorized('User not found.');
  }
  return sanitizeUser(user);
}

export async function updateUserPreferences(
  db: SubVaultDb,
  userId: string,
  updates: {
    preferredLanguage?: 'en' | 'ar';
    preferredTheme?: 'dark' | 'light';
    sidebarCollapsed?: boolean;
    fullName?: string;
  }
) {
  const [updated] = await db
    .update(users)
    .set({
      ...(updates.preferredLanguage !== undefined
        ? { preferredLanguage: updates.preferredLanguage }
        : {}),
      ...(updates.preferredTheme !== undefined ? { preferredTheme: updates.preferredTheme } : {}),
      ...(updates.sidebarCollapsed !== undefined
        ? { sidebarCollapsed: updates.sidebarCollapsed }
        : {}),
      ...(updates.fullName !== undefined ? { fullName: updates.fullName.trim() } : {}),
    })
    .where(eq(users.id, userId))
    .returning();

  if (!updated) {
    throw unauthorized('User not found.');
  }
  return sanitizeUser(updated);
}

function sanitizeUser(user: typeof users.$inferSelect) {
  return {
    id: user.id,
    email: user.email,
    fullName: user.fullName,
    avatarUrl: user.avatarUrl,
    preferredLanguage: user.preferredLanguage as 'en' | 'ar',
    preferredTheme: user.preferredTheme as 'dark' | 'light',
    sidebarCollapsed: user.sidebarCollapsed,
    emailVerifiedAt: user.emailVerifiedAt,
    lastLoginAt: user.lastLoginAt,
    createdAt: user.createdAt,
  };
}
