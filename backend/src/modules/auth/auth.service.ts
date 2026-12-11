import crypto from 'node:crypto';
import argon2 from 'argon2';
import { and, desc, eq, gt, isNull, ne, sql } from 'drizzle-orm';
import type { Response } from 'express';
import { validatePublicAppUrl, type AppEnv } from '../../config/env.js';
import type { SubVaultDb } from '../../db/index.js';
import {
  categories,
  emailChangeRequests,
  passwordResetTokens,
  sessions,
  systemSettings,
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
import { AppError, badRequest, conflict, notFound, unauthorized } from '../../shared/errors.js';
import { escapeHtml } from '../../shared/html.js';
import { sendSmtpMail } from '../../shared/smtpTransport.js';
import type { ObjectStorageDriver } from '../../shared/storage.js';
import { resolveSystemSmtpConfig } from '../notifications/smtp.service.js';

export interface RequestMeta {
  ipAddress: string | null;
  userAgent: string | null;
  requestId: string;
}

export const ARGON2_OPTIONS: argon2.Options = {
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

  // Server-authoritative installation & public registration gate (disabled by default)
  const [sysSettings] = await db
    .select({
      installationCompleted: systemSettings.installationCompleted,
      publicRegistrationEnabled: systemSettings.publicRegistrationEnabled,
    })
    .from(systemSettings)
    .where(eq(systemSettings.id, 1))
    .limit(1);

  if (!sysSettings || !sysSettings.installationCompleted) {
    await writeGlobalAuditLog(db, {
      actorUserId: null,
      action: 'auth.register_blocked',
      entityType: 'system_settings',
      afterState: { email: normalizedEmail, reason: 'installation_required' },
      ipAddress: meta.ipAddress,
      userAgent: meta.userAgent,
      requestId: meta.requestId,
    });
    throw new AppError({
      statusCode: 403,
      code: 'INSTALLATION_REQUIRED',
      message: 'Initial system installation must be completed before registering accounts.',
    });
  }

  if (!sysSettings.publicRegistrationEnabled) {
    await writeGlobalAuditLog(db, {
      actorUserId: null,
      action: 'auth.register_blocked',
      entityType: 'system_settings',
      afterState: { email: normalizedEmail, reason: 'public_registration_disabled' },
      ipAddress: meta.ipAddress,
      userAgent: meta.userAgent,
      requestId: meta.requestId,
    });
    throw new AppError({
      statusCode: 403,
      code: 'PUBLIC_REGISTRATION_DISABLED',
      message: 'Public registration is disabled. Please ask an administrator for an invitation.',
    });
  }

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
  if (!user || !user.isActive || user.suspendedAt !== null) {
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
      updatedAt: new Date(),
    })
    .where(eq(users.id, userId))
    .returning();

  if (!updated) {
    throw unauthorized('User not found.');
  }
  return sanitizeUser(updated);
}

const DATA_IMAGE_URL_REGEX = /^data:image\/(png|jpeg|jpg|webp|gif);base64,([A-Za-z0-9+/=\s]+)$/i;
const MAX_AVATAR_BYTES = 2 * 1024 * 1024; // Strict 2 MB binary limit
const AVATAR_UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const AVATAR_FILENAME_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.(png|jpg|webp|gif)$/i;
const AVATAR_ROUTE_PREFIX = '/api/v1/auth/avatars/';

interface ParsedAvatarUpload {
  buffer: Buffer;
  mimeType: 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif';
  extension: 'png' | 'jpg' | 'webp' | 'gif';
}

function hasValidImageMagicBytes(
  buffer: Buffer,
  extension: 'png' | 'jpg' | 'webp' | 'gif'
): boolean {
  if (extension === 'png') {
    return (
      buffer.length >= 8 &&
      buffer
        .subarray(0, 8)
        .equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
    );
  }
  if (extension === 'jpg') {
    return buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
  }
  if (extension === 'webp') {
    return (
      buffer.length >= 12 &&
      buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
      buffer.subarray(8, 12).toString('ascii') === 'WEBP'
    );
  }
  if (extension === 'gif') {
    if (buffer.length < 6) return false;
    const header = buffer.subarray(0, 6).toString('ascii');
    return header === 'GIF87a' || header === 'GIF89a';
  }
  return false;
}

function parseAndValidateAvatarPayload(rawDataUrl: string): ParsedAvatarUpload {
  const match = DATA_IMAGE_URL_REGEX.exec(rawDataUrl.trim());
  if (!match) {
    throw badRequest(
      'INVALID_AVATAR_FORMAT',
      'Profile picture must be a valid PNG, JPEG, WebP, or GIF image.'
    );
  }

  const subtype = (match[1] ?? '').toLowerCase();
  const base64Body = (match[2] ?? '').replace(/\s+/g, '');
  const buffer = Buffer.from(base64Body, 'base64');

  if (buffer.length === 0) {
    throw badRequest('INVALID_AVATAR_FORMAT', 'Profile picture image payload is empty.');
  }

  if (buffer.length > MAX_AVATAR_BYTES) {
    throw badRequest('AVATAR_TOO_LARGE', 'Profile picture must be 2 MB or smaller.');
  }

  const extension: 'png' | 'jpg' | 'webp' | 'gif' =
    subtype === 'png'
      ? 'png'
      : subtype === 'webp'
        ? 'webp'
        : subtype === 'gif'
          ? 'gif'
          : 'jpg';

  const mimeType: 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif' =
    extension === 'png'
      ? 'image/png'
      : extension === 'webp'
        ? 'image/webp'
        : extension === 'gif'
          ? 'image/gif'
          : 'image/jpeg';

  if (!hasValidImageMagicBytes(buffer, extension)) {
    throw badRequest(
      'INVALID_AVATAR_FORMAT',
      'Profile picture binary header does not match a valid PNG, JPEG, WebP, or GIF image.'
    );
  }

  return { buffer, mimeType, extension };
}

export function extractAvatarStorageKey(avatarUrl: string | null | undefined): string | null {
  if (!avatarUrl || avatarUrl.startsWith('data:')) {
    return null;
  }
  const trimmed = avatarUrl.trim();
  if (trimmed.startsWith(AVATAR_ROUTE_PREFIX)) {
    const rest = trimmed.slice(AVATAR_ROUTE_PREFIX.length);
    const parts = rest.split('/');
    if (
      parts.length === 2 &&
      AVATAR_UUID_REGEX.test(parts[0]!) &&
      AVATAR_FILENAME_REGEX.test(parts[1]!)
    ) {
      return `avatars/${parts[0]}/${parts[1]}`;
    }
  }
  if (trimmed.startsWith('avatars/')) {
    const parts = trimmed.split('/');
    if (
      parts.length === 3 &&
      AVATAR_UUID_REGEX.test(parts[1]!) &&
      AVATAR_FILENAME_REGEX.test(parts[2]!)
    ) {
      return `avatars/${parts[1]}/${parts[2]}`;
    }
  }
  return null;
}

export async function getUserAvatarObject(
  storage: ObjectStorageDriver,
  userId: string,
  fileName: string
): Promise<{
  data: Buffer;
  contentType: 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif';
  fileName: string;
}> {
  if (!AVATAR_UUID_REGEX.test(userId) || !AVATAR_FILENAME_REGEX.test(fileName)) {
    throw badRequest('INVALID_AVATAR_KEY', 'Invalid avatar identifier.');
  }

  const storageKey = `avatars/${userId}/${fileName}`;
  const data = await storage.getObject(storageKey);
  if (!data) {
    throw notFound('Profile picture not found.');
  }

  const lower = fileName.toLowerCase();
  const contentType: 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif' = lower.endsWith('.png')
    ? 'image/png'
    : lower.endsWith('.webp')
      ? 'image/webp'
      : lower.endsWith('.gif')
        ? 'image/gif'
        : 'image/jpeg';

  return { data, contentType, fileName };
}

export async function updateUserProfile(
  db: SubVaultDb,
  storage: ObjectStorageDriver,
  userId: string,
  updates: {
    fullName?: string;
    avatarUrl?: string | null;
  },
  meta: RequestMeta
) {
  const [currentUser] = await db.select().from(users).where(eq(users.id, userId)).limit(1);
  if (!currentUser) {
    throw unauthorized('User not found.');
  }

  const previousStorageKey = extractAvatarStorageKey(currentUser.avatarUrl);
  let normalizedAvatarUrl: string | null | undefined = undefined;
  let shouldDeletePreviousObject = false;

  if (updates.avatarUrl !== undefined) {
    if (updates.avatarUrl === null || updates.avatarUrl.trim() === '') {
      normalizedAvatarUrl = null;
      shouldDeletePreviousObject = Boolean(previousStorageKey);
    } else {
      const trimmed = updates.avatarUrl.trim();
      const existingKey = extractAvatarStorageKey(trimmed);
      if (existingKey && existingKey === previousStorageKey) {
        normalizedAvatarUrl = `${AVATAR_ROUTE_PREFIX}${existingKey.slice('avatars/'.length)}`;
      } else {
        const parsed = parseAndValidateAvatarPayload(trimmed);
        const fileName = `${crypto.randomUUID()}.${parsed.extension}`;
        const storageKey = `avatars/${userId}/${fileName}`;
        await storage.putObject(storageKey, parsed.buffer, parsed.mimeType);
        normalizedAvatarUrl = `${AVATAR_ROUTE_PREFIX}${userId}/${fileName}`;
        shouldDeletePreviousObject = Boolean(
          previousStorageKey && previousStorageKey !== storageKey
        );
      }
    }
  }

  const now = new Date();
  const [updated] = await db
    .update(users)
    .set({
      ...(updates.fullName !== undefined ? { fullName: updates.fullName.trim() } : {}),
      ...(normalizedAvatarUrl !== undefined ? { avatarUrl: normalizedAvatarUrl } : {}),
      updatedAt: now,
    })
    .where(eq(users.id, userId))
    .returning();

  if (!updated) {
    throw unauthorized('User not found.');
  }

  if (shouldDeletePreviousObject && previousStorageKey) {
    await storage.deleteObject(previousStorageKey).catch(() => undefined);
  }

  await writeGlobalAuditLog(db, {
    actorUserId: userId,
    action: 'user.profile_updated',
    entityType: 'user',
    entityId: userId,
    afterState: {
      fullName: updated.fullName,
      hasAvatar: Boolean(updated.avatarUrl),
      avatarUrl: updated.avatarUrl,
    },
    ipAddress: meta.ipAddress,
    userAgent: meta.userAgent,
    requestId: meta.requestId,
  });

  return sanitizeUser(updated);
}

export async function changeUserPassword(
  db: SubVaultDb,
  userId: string,
  currentSessionId: string,
  input: {
    currentPassword: string;
    newPassword: string;
  },
  meta: RequestMeta
) {
  const [user] = await db.select().from(users).where(eq(users.id, userId)).limit(1);
  if (!user || !user.isActive) {
    throw unauthorized('Account is inactive.');
  }

  const validCurrent = await argon2.verify(user.passwordHash, input.currentPassword);
  if (!validCurrent) {
    await writeGlobalAuditLog(db, {
      actorUserId: userId,
      action: 'auth.password_change_failed',
      entityType: 'user',
      entityId: userId,
      afterState: { reason: 'invalid_current_password' },
      ipAddress: meta.ipAddress,
      userAgent: meta.userAgent,
      requestId: meta.requestId,
    });
    throw new AppError({
      statusCode: 401,
      code: 'INVALID_CURRENT_PASSWORD',
      message: 'Your current password is incorrect.',
    });
  }

  if (input.currentPassword === input.newPassword) {
    throw badRequest(
      'PASSWORD_UNCHANGED',
      'New password must be different from your current password.'
    );
  }

  const newPasswordHash = await argon2.hash(input.newPassword, ARGON2_OPTIONS);
  const now = new Date();

  const revokedOtherCount = await db.transaction(async (tx) => {
    await tx
      .update(users)
      .set({
        passwordHash: newPasswordHash,
        updatedAt: now,
      })
      .where(eq(users.id, userId));

    await tx
      .update(sessions)
      .set({ lastReauthAt: now })
      .where(and(eq(sessions.id, currentSessionId), eq(sessions.userId, userId)));

    const revoked = await tx
      .update(sessions)
      .set({ revokedAt: now })
      .where(
        and(
          eq(sessions.userId, userId),
          ne(sessions.id, currentSessionId),
          isNull(sessions.revokedAt)
        )
      )
      .returning({ id: sessions.id });

    return revoked.length;
  });

  await writeGlobalAuditLog(db, {
    actorUserId: userId,
    action: 'auth.password_changed',
    entityType: 'user',
    entityId: userId,
    afterState: { revokedOtherSessionsCount: revokedOtherCount },
    ipAddress: meta.ipAddress,
    userAgent: meta.userAgent,
    requestId: meta.requestId,
  });

  return {
    changed: true,
    revokedOtherSessionsCount: revokedOtherCount,
  };
}

export async function requestUserEmailChange(
  db: SubVaultDb,
  env: AppEnv,
  userId: string,
  input: {
    newEmail: string;
    currentPassword: string;
  },
  meta: RequestMeta
) {
  const [user] = await db.select().from(users).where(eq(users.id, userId)).limit(1);
  if (!user || !user.isActive || user.suspendedAt !== null) {
    throw unauthorized('Account is inactive.');
  }

  const validCurrent = await argon2.verify(user.passwordHash, input.currentPassword);
  if (!validCurrent) {
    throw new AppError({
      statusCode: 401,
      code: 'INVALID_CURRENT_PASSWORD',
      message: 'Your current password is incorrect.',
    });
  }

  const normalizedNewEmail = input.newEmail.trim().toLowerCase();
  if (normalizedNewEmail === user.email.toLowerCase()) {
    throw badRequest(
      'EMAIL_UNCHANGED',
      'The new email address is identical to your current email address.'
    );
  }

  const existing = await db
    .select({ id: users.id })
    .from(users)
    .where(eq(users.email, normalizedNewEmail))
    .limit(1);

  if (existing.length > 0) {
    throw conflict(
      'EMAIL_ALREADY_REGISTERED',
      'An account with this email address already exists.'
    );
  }

  const systemSmtp = resolveSystemSmtpConfig(env);
  if (!systemSmtp) {
    throw new AppError({
      statusCode: 503,
      code: 'SYSTEM_SMTP_NOT_CONFIGURED',
      message: 'System email delivery is not configured. Contact your administrator.',
    });
  }

  const verificationCode = crypto.randomInt(100000, 1000000).toString();
  const codeHash = hashOpaqueToken(`${userId}:${normalizedNewEmail}:${verificationCode}`);
  const now = new Date();
  const expiresAt = new Date(now.getTime() + 15 * 60 * 1000); // 15 minutes

  await db.transaction(async (tx) => {
    // Expire any previous pending requests for this user
    await tx
      .update(emailChangeRequests)
      .set({ expiresAt: now })
      .where(
        and(
          eq(emailChangeRequests.userId, userId),
          isNull(emailChangeRequests.verifiedAt),
          gt(emailChangeRequests.expiresAt, now)
        )
      );

    await tx.insert(emailChangeRequests).values({
      userId,
      newEmail: normalizedNewEmail,
      codeHash,
      attemptCount: 0,
      expiresAt,
      requestedIp: meta.ipAddress,
    });
  });

  try {
    await sendSmtpMail(systemSmtp, {
      to: normalizedNewEmail,
      subject: 'SubVault — Verify Your New Email Address',
      text: [
        `Hello ${user.fullName},`,
        '',
        'You requested to change the email address on your SubVault account.',
        `Your 6-digit verification code is: ${verificationCode}`,
        '',
        'This verification code expires in 15 minutes.',
        'If you did not request this change, please ignore this email.',
      ].join('\n'),
      html: [
        '<div style="font-family: Inter, -apple-system, BlinkMacSystemFont, sans-serif; max-width: 560px; margin: 0 auto; padding: 24px; background: #0f172a; color: #f8fafc; border-radius: 12px; border: 1px solid #1e293b;">',
        '<h2 style="margin: 0 0 12px; font-size: 18px; color: #38bdf8;">Verify Your New Email Address</h2>',
        `<p style="margin: 0 0 16px; font-size: 14px; line-height: 1.6; color: #cbd5e1;">Hello <strong>${escapeHtml(user.fullName)}</strong>, enter the 6-digit verification code below in SubVault to confirm your email change:</p>`,
        `<div style="padding: 16px; text-align: center; background: #1e293b; border-radius: 8px; font-family: monospace; font-size: 28px; font-weight: 700; letter-spacing: 6px; color: #f8fafc; margin-bottom: 16px;">${escapeHtml(verificationCode)}</div>`,
        '<p style="margin: 0; font-size: 12px; color: #94a3b8;">This code expires in 15 minutes. If you did not initiate this request, you can safely disregard this message.</p>',
        '</div>',
      ].join(''),
    });
  } catch {
    // Never expose internal system SMTP host, port, banner, or auth details to end users.
    throw badRequest(
      'SMTP_DELIVERY_FAILED',
      'Failed to send verification code email. Please try again later or contact your administrator.'
    );
  }

  await writeGlobalAuditLog(db, {
    actorUserId: userId,
    action: 'user.email_change_requested',
    entityType: 'user',
    entityId: userId,
    afterState: { pendingEmail: normalizedNewEmail },
    ipAddress: meta.ipAddress,
    userAgent: meta.userAgent,
    requestId: meta.requestId,
  });

  return {
    verificationSent: true,
    pendingEmail: normalizedNewEmail,
    expiresAt: expiresAt.toISOString(),
  };
}

export async function verifyUserEmailChange(
  db: SubVaultDb,
  userId: string,
  input: { code: string },
  meta: RequestMeta
) {
  const cleanCode = input.code.trim();
  const now = new Date();

  const [pendingReq] = await db
    .select()
    .from(emailChangeRequests)
    .where(
      and(
        eq(emailChangeRequests.userId, userId),
        isNull(emailChangeRequests.verifiedAt),
        gt(emailChangeRequests.expiresAt, now)
      )
    )
    .orderBy(desc(emailChangeRequests.createdAt))
    .limit(1);

  if (!pendingReq) {
    throw badRequest(
      'NO_PENDING_EMAIL_CHANGE',
      'No active email verification request found, or your code has expired. Please request a new code.'
    );
  }

  if (pendingReq.attemptCount >= 5) {
    throw new AppError({
      statusCode: 429,
      code: 'EMAIL_CODE_MAX_ATTEMPTS',
      message: 'Maximum verification attempts exceeded. Please request a new verification code.',
    });
  }

  const candidateHash = hashOpaqueToken(`${userId}:${pendingReq.newEmail}:${cleanCode}`);
  const isMatch = crypto.timingSafeEqual(
    Buffer.from(candidateHash, 'hex'),
    Buffer.from(pendingReq.codeHash, 'hex')
  );

  if (!isMatch) {
    await db
      .update(emailChangeRequests)
      .set({ attemptCount: pendingReq.attemptCount + 1 })
      .where(eq(emailChangeRequests.id, pendingReq.id));

    throw badRequest('INVALID_VERIFICATION_CODE', 'The 6-digit verification code is incorrect.');
  }

  const updatedUser = await db.transaction(async (tx) => {
    const existing = await tx
      .select({ id: users.id })
      .from(users)
      .where(and(eq(users.email, pendingReq.newEmail), ne(users.id, userId)))
      .limit(1);

    if (existing.length > 0) {
      throw conflict(
        'EMAIL_ALREADY_REGISTERED',
        'An account with this email address already exists.'
      );
    }

    await tx
      .update(emailChangeRequests)
      .set({ verifiedAt: now })
      .where(eq(emailChangeRequests.id, pendingReq.id));

    const [updated] = await tx
      .update(users)
      .set({
        email: pendingReq.newEmail,
        emailVerifiedAt: now,
        updatedAt: now,
      })
      .where(eq(users.id, userId))
      .returning();

    if (!updated) {
      throw unauthorized('User not found.');
    }
    return updated;
  });

  await writeGlobalAuditLog(db, {
    actorUserId: userId,
    action: 'user.email_changed',
    entityType: 'user',
    entityId: userId,
    afterState: { email: updatedUser.email },
    ipAddress: meta.ipAddress,
    userAgent: meta.userAgent,
    requestId: meta.requestId,
  });

  return sanitizeUser(updatedUser);
}

export async function requestPasswordReset(
  db: SubVaultDb,
  env: AppEnv,
  input: { email: string },
  meta: RequestMeta
) {
  const normalizedEmail = input.email.trim().toLowerCase();
  const genericResponse = {
    accepted: true,
    message:
      'If an account with that email address exists, a password reset link has been sent.',
  };

  const [user] = await db
    .select()
    .from(users)
    .where(eq(users.email, normalizedEmail))
    .limit(1);

  if (!user || !user.isActive || user.suspendedAt !== null) {
    await writeGlobalAuditLog(db, {
      actorUserId: null,
      action: 'auth.password_reset_requested',
      entityType: 'user',
      entityId: null,
      afterState: { accountFound: false },
      ipAddress: meta.ipAddress,
      userAgent: meta.userAgent,
      requestId: meta.requestId,
    });
    return genericResponse;
  }

  const systemSmtp = resolveSystemSmtpConfig(env);
  if (!systemSmtp) {
    // Fail safely without creating reset tokens or falling back to any tenant/workspace SMTP
    await writeGlobalAuditLog(db, {
      actorUserId: user.id,
      action: 'auth.password_reset_requested',
      entityType: 'user',
      entityId: user.id,
      afterState: {
        accountFound: true,
        smtpDispatched: false,
        reason: 'system_smtp_not_configured',
      },
      ipAddress: meta.ipAddress,
      userAgent: meta.userAgent,
      requestId: meta.requestId,
    });
    return genericResponse;
  }

  const publicAppUrlCheck = env.PUBLIC_APP_URL
    ? validatePublicAppUrl(env.PUBLIC_APP_URL)
    : ({ ok: false, message: 'PUBLIC_APP_URL is not configured.' } as const);

  if (!publicAppUrlCheck.ok) {
    // Fail closed before creating any reset token. Never trust request Origin headers or fall back to CORS_ORIGIN.
    await writeGlobalAuditLog(db, {
      actorUserId: user.id,
      action: 'auth.password_reset_requested',
      entityType: 'user',
      entityId: user.id,
      afterState: {
        accountFound: true,
        smtpDispatched: false,
        reason: 'public_app_url_not_configured',
      },
      ipAddress: meta.ipAddress,
      userAgent: meta.userAgent,
      requestId: meta.requestId,
    });
    return genericResponse;
  }

  const baseAppUrl = publicAppUrlCheck.normalized;

  const rawToken = generateOpaqueToken();
  const tokenHash = hashOpaqueToken(rawToken);
  const now = new Date();
  const expiresAt = new Date(now.getTime() + 30 * 60 * 1000); // 30 minutes

  await db.transaction(async (tx) => {
    // Invalidate any prior unused reset tokens for this user
    await tx
      .update(passwordResetTokens)
      .set({ usedAt: now })
      .where(and(eq(passwordResetTokens.userId, user.id), isNull(passwordResetTokens.usedAt)));

    await tx.insert(passwordResetTokens).values({
      userId: user.id,
      tokenHash,
      expiresAt,
      requestedIp: meta.ipAddress,
      userAgent: meta.userAgent,
    });
  });

  const resetUrl = `${baseAppUrl}/?resetToken=${encodeURIComponent(rawToken)}`;
  const safeFullName = escapeHtml(user.fullName);
  const safeResetUrl = escapeHtml(resetUrl);
  let smtpDispatched = false;

  try {
    await sendSmtpMail(systemSmtp, {
      to: user.email,
      subject: 'SubVault — Password Reset Request',
      text: [
        `Hello ${user.fullName},`,
        '',
        'We received a request to reset the password for your SubVault account.',
        'Open the link below to set a new password (valid for 30 minutes, single use only):',
        '',
        resetUrl,
        '',
        'If you did not request a password reset, you can safely ignore this email.',
      ].join('\n'),
      html: [
        '<div style="font-family: Inter, -apple-system, BlinkMacSystemFont, sans-serif; max-width: 560px; margin: 0 auto; padding: 24px; background: #0f172a; color: #f8fafc; border-radius: 12px; border: 1px solid #1e293b;">',
        '<h2 style="margin: 0 0 12px; font-size: 18px; color: #38bdf8;">Reset Your SubVault Password</h2>',
        `<p style="margin: 0 0 16px; font-size: 14px; line-height: 1.6; color: #cbd5e1;">Hello <strong>${safeFullName}</strong>, click the button below to choose a new password for your SubVault account. This link is valid for <strong>30 minutes</strong> and can only be used once.</p>`,
        `<div style="margin: 20px 0;"><a href="${safeResetUrl}" style="display: inline-block; padding: 12px 24px; background: #4f46e5; color: #ffffff; text-decoration: none; border-radius: 8px; font-weight: 600; font-size: 14px;">Reset Password</a></div>`,
        '<p style="margin: 0; font-size: 12px; color: #94a3b8;">If you did not request a password reset, no changes have been made to your account.</p>',
        '</div>',
      ].join(''),
    });
    smtpDispatched = true;
  } catch {
    smtpDispatched = false;
  }

  await writeGlobalAuditLog(db, {
    actorUserId: user.id,
    action: 'auth.password_reset_requested',
    entityType: 'user',
    entityId: user.id,
    afterState: { accountFound: true, smtpDispatched },
    ipAddress: meta.ipAddress,
    userAgent: meta.userAgent,
    requestId: meta.requestId,
  });

  return genericResponse;
}

export async function confirmPasswordReset(
  db: SubVaultDb,
  input: { token: string; newPassword: string },
  meta: RequestMeta
) {
  const cleanToken = input.token.trim();
  const tokenHash = hashOpaqueToken(cleanToken);
  const now = new Date();

  const [resetRow] = await db
    .select()
    .from(passwordResetTokens)
    .where(
      and(
        eq(passwordResetTokens.tokenHash, tokenHash),
        isNull(passwordResetTokens.usedAt),
        gt(passwordResetTokens.expiresAt, now)
      )
    )
    .limit(1);

  if (!resetRow) {
    throw badRequest(
      'INVALID_OR_EXPIRED_RESET_TOKEN',
      'This password reset link is invalid or has expired. Please request a new password reset link.'
    );
  }

  const newPasswordHash = await argon2.hash(input.newPassword, ARGON2_OPTIONS);

  const revokedSessionsCount = await db.transaction(async (tx) => {
    const claimed = await tx
      .update(passwordResetTokens)
      .set({ usedAt: now })
      .where(and(eq(passwordResetTokens.id, resetRow.id), isNull(passwordResetTokens.usedAt)))
      .returning({ id: passwordResetTokens.id });

    if (claimed.length === 0) {
      throw badRequest(
        'INVALID_OR_EXPIRED_RESET_TOKEN',
        'This password reset link has already been used.'
      );
    }

    // Invalidate any other open reset tokens for this user
    await tx
      .update(passwordResetTokens)
      .set({ usedAt: now })
      .where(
        and(eq(passwordResetTokens.userId, resetRow.userId), isNull(passwordResetTokens.usedAt))
      );

    await tx
      .update(users)
      .set({
        passwordHash: newPasswordHash,
        updatedAt: now,
      })
      .where(eq(users.id, resetRow.userId));

    const revoked = await tx
      .update(sessions)
      .set({ revokedAt: now })
      .where(and(eq(sessions.userId, resetRow.userId), isNull(sessions.revokedAt)))
      .returning({ id: sessions.id });

    return revoked.length;
  });

  await writeGlobalAuditLog(db, {
    actorUserId: resetRow.userId,
    action: 'auth.password_reset_completed',
    entityType: 'user',
    entityId: resetRow.userId,
    afterState: { revokedSessionsCount },
    ipAddress: meta.ipAddress,
    userAgent: meta.userAgent,
    requestId: meta.requestId,
  });

  return {
    reset: true,
    revokedSessionsCount,
  };
}

export function sanitizeUser(user: typeof users.$inferSelect) {
  return {
    id: user.id,
    email: user.email,
    fullName: user.fullName,
    avatarUrl: user.avatarUrl,
    platformRole: (user.platformRole === 'super_admin' ? 'super_admin' : 'user') as
      | 'super_admin'
      | 'user',
    isActive: user.isActive,
    suspendedAt: user.suspendedAt,
    preferredLanguage: user.preferredLanguage as 'en' | 'ar',
    preferredTheme: user.preferredTheme as 'dark' | 'light',
    sidebarCollapsed: user.sidebarCollapsed,
    emailVerifiedAt: user.emailVerifiedAt,
    lastLoginAt: user.lastLoginAt,
    createdAt: user.createdAt,
  };
}
