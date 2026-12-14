import { and, eq, gt, isNull } from 'drizzle-orm';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import jwt from 'jsonwebtoken';
import type { AppEnv } from '../config/env.js';
import type { SubVaultDb } from '../db/index.js';
import { sessions, users, workspaceMembers, workspaces } from '../db/schema/index.js';
import {
  getRolePermissions,
  hasPermission,
  isWorkspaceRole,
  type Permission,
  type WorkspaceRole,
} from '../rbac/permissions.js';
import { AppError, forbidden, notFound, unauthorized } from '../shared/errors.js';
import { extractBearerToken } from './bearerToken.js';
import { ACCESS_COOKIE_NAME } from './csrf.js';

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export type PlatformRole = 'super_admin' | 'user';

export interface AuthContext {
  userId: string;
  sessionId: string;
  email: string;
  fullName: string;
  platformRole: PlatformRole;
  emailVerifiedAt: Date | null;
  lastReauthAt: Date | null;
  activeWorkspaceId: string | null;
}

export interface WorkspaceContext {
  id: string;
  name: string;
  slug: string;
  type: 'personal' | 'company';
  role: WorkspaceRole;
  permissions: Permission[];
  archivedAt: Date | null;
}

declare global {
  namespace Express {
    interface Request {
      auth?: AuthContext;
      workspace?: WorkspaceContext;
    }
  }
}

export interface AccessTokenPayload {
  sub: string;
  sid: string;
}

export function signAccessToken(payload: AccessTokenPayload, env: AppEnv): string {
  return jwt.sign(payload, env.JWT_SECRET, {
    algorithm: 'HS256',
    expiresIn: env.ACCESS_TOKEN_TTL_SECONDS,
    issuer: 'subvault-api',
    audience: 'subvault-client',
  });
}

export function verifyAccessToken(token: string, env: AppEnv): AccessTokenPayload | null {
  try {
    const decoded = jwt.verify(token, env.JWT_SECRET, {
      algorithms: ['HS256'],
      issuer: 'subvault-api',
      audience: 'subvault-client',
    }) as jwt.JwtPayload;

    if (typeof decoded.sub !== 'string' || typeof decoded.sid !== 'string') {
      return null;
    }
    return { sub: decoded.sub, sid: decoded.sid };
  } catch {
    return null;
  }
}

export function createRequireAuth(db: SubVaultDb, env: AppEnv): RequestHandler {
  return async (req: Request, _res: Response, next: NextFunction): Promise<void> => {
    try {
      const cookies = (req.cookies || {}) as Record<string, string | undefined>;
      const accessToken = cookies[ACCESS_COOKIE_NAME] || extractBearerToken(req);
      if (!accessToken) {
        next(unauthorized('Authentication required.'));
        return;
      }

      const payload = verifyAccessToken(accessToken, env);
      if (!payload) {
        next(unauthorized('Invalid or expired session token.'));
        return;
      }

      const now = new Date();
      const rows = await db
        .select({
          sessionId: sessions.id,
          userId: users.id,
          email: users.email,
          fullName: users.fullName,
          isActive: users.isActive,
          suspendedAt: users.suspendedAt,
          platformRole: users.platformRole,
          emailVerifiedAt: users.emailVerifiedAt,
          lastReauthAt: sessions.lastReauthAt,
          activeWorkspaceId: sessions.activeWorkspaceId,
        })
        .from(sessions)
        .innerJoin(users, eq(sessions.userId, users.id))
        .where(
          and(
            eq(sessions.id, payload.sid),
            eq(sessions.userId, payload.sub),
            isNull(sessions.revokedAt),
            gt(sessions.expiresAt, now)
          )
        )
        .limit(1);

      const record = rows[0];
      if (!record || !record.isActive || record.suspendedAt !== null) {
        next(unauthorized('Session has expired or been revoked.'));
        return;
      }

      const normalizedPlatformRole: PlatformRole =
        record.platformRole === 'super_admin' ? 'super_admin' : 'user';

      req.auth = {
        userId: record.userId,
        sessionId: record.sessionId,
        email: record.email,
        fullName: record.fullName,
        platformRole: normalizedPlatformRole,
        emailVerifiedAt: record.emailVerifiedAt,
        lastReauthAt: record.lastReauthAt,
        activeWorkspaceId: record.activeWorkspaceId,
      };

      next();
    } catch (err) {
      next(err);
    }
  };
}

export function createRequirePermission(
  db: SubVaultDb,
  permission: Permission,
  options?: { allowArchived?: boolean }
): RequestHandler {
  return async (req: Request, _res: Response, next: NextFunction): Promise<void> => {
    try {
      if (!req.auth) {
        next(unauthorized('Authentication required.'));
        return;
      }

      const rawWid = req.params.wid;
      const workspaceId = typeof rawWid === 'string' ? rawWid : '';
      if (!UUID_REGEX.test(workspaceId)) {
        next(notFound('WORKSPACE_NOT_FOUND', 'Workspace not found.'));
        return;
      }

      const rows = await db
        .select({
          id: workspaces.id,
          name: workspaces.name,
          slug: workspaces.slug,
          type: workspaces.type,
          archivedAt: workspaces.archivedAt,
          role: workspaceMembers.role,
        })
        .from(workspaceMembers)
        .innerJoin(workspaces, eq(workspaceMembers.workspaceId, workspaces.id))
        .where(
          and(
            eq(workspaceMembers.workspaceId, workspaceId),
            eq(workspaceMembers.userId, req.auth.userId)
          )
        )
        .limit(1);

      const membership = rows[0];
      if (!membership) {
        next(forbidden('You do not have access to this workspace.'));
        return;
      }

      if (membership.archivedAt && !options?.allowArchived) {
        next(
          new AppError({
            statusCode: 403,
            code: 'WORKSPACE_ARCHIVED',
            message: 'This workspace is archived and cannot be modified.',
          })
        );
        return;
      }

      if (!isWorkspaceRole(membership.role)) {
        next(forbidden('Unrecognized workspace role.'));
        return;
      }

      const role = membership.role;
      if (!hasPermission(role, permission)) {
        next(forbidden(`Missing required workspace permission: ${permission}`));
        return;
      }

      req.workspace = {
        id: membership.id,
        name: membership.name,
        slug: membership.slug,
        type: membership.type,
        role,
        permissions: getRolePermissions(role),
        archivedAt: membership.archivedAt,
      };

      next();
    } catch (err) {
      next(err);
    }
  };
}

/**
 * Step-up re-authentication guard (required for sensitive operations such as Secrets Vault reveal).
 */
export function createRequireRecentReauth(env: AppEnv): RequestHandler {
  return (req: Request, _res: Response, next: NextFunction): void => {
    if (!req.auth) {
      next(unauthorized('Authentication required.'));
      return;
    }

    const lastReauthAt = req.auth.lastReauthAt;
    const maxAgeMs = env.REAUTH_WINDOW_MINUTES * 60 * 1000;
    if (!lastReauthAt || Date.now() - lastReauthAt.getTime() > maxAgeMs) {
      next(
        new AppError({
          statusCode: 403,
          code: 'STEP_UP_REQUIRED',
          message: 'Recent password confirmation is required for this sensitive operation.',
        })
      );
      return;
    }

    next();
  };
}

/**
 * Authoritative server-side Super Administrator guard.
 * Fails closed unless the authenticated user is an active, non-suspended,
 * email-verified Super Administrator as verified from PostgreSQL.
 */
export function createRequireSuperAdmin(): RequestHandler {
  return (req: Request, _res: Response, next: NextFunction): void => {
    if (!req.auth) {
      next(unauthorized('Authentication required.'));
      return;
    }

    if (req.auth.platformRole !== 'super_admin' || req.auth.emailVerifiedAt === null) {
      next(forbidden('Super Administrator privileges are required for this action.'));
      return;
    }

    next();
  };
}
