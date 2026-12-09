import { Router } from 'express';
import { z } from 'zod';
import type { AppEnv } from '../../config/env.js';
import type { SubVaultDb } from '../../db/index.js';
import { createRequireAuth } from '../../middleware/auth.js';
import { REFRESH_COOKIE_NAME } from '../../middleware/csrf.js';
import { createAuthRateLimiter } from '../../middleware/rateLimit.js';
import { extractRequestMeta } from '../../shared/audit.js';
import { badRequest, unauthorized } from '../../shared/errors.js';
import {
  clearAuthCookies,
  getUserProfile,
  listActiveUserSessions,
  listUserWorkspaces,
  loginUser,
  reauthenticateSession,
  registerUser,
  revokeAllUserSessions,
  revokeSessionById,
  rotateRefreshSession,
  setAuthCookies,
  updateUserPreferences,
} from './auth.service.js';

const registerSchema = z.object({
  email: z.string().email().max(255),
  password: z
    .string()
    .min(10, 'Password must be at least 10 characters long.')
    .max(128, 'Password must be at most 128 characters.'),
  fullName: z.string().trim().min(2).max(120),
  preferredLanguage: z.enum(['en', 'ar']).optional(),
  preferredTheme: z.enum(['dark', 'light']).optional(),
});

const loginSchema = z.object({
  email: z.string().email().max(255),
  password: z.string().min(1).max(128),
});

const reauthSchema = z.object({
  password: z.string().min(1).max(128),
});

const preferencesSchema = z.object({
  preferredLanguage: z.enum(['en', 'ar']).optional(),
  preferredTheme: z.enum(['dark', 'light']).optional(),
  sidebarCollapsed: z.boolean().optional(),
  fullName: z.string().trim().min(2).max(120).optional(),
});

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function createAuthRouter(db: SubVaultDb, env: AppEnv): Router {
  const router = Router();
  const requireAuth = createRequireAuth(db, env);
  const authRateLimiter = createAuthRateLimiter(env);

  router.post('/register', authRateLimiter, async (req, res, next) => {
    try {
      const body = registerSchema.parse(req.body);
      const result = await registerUser(db, env, body, extractRequestMeta(req));
      setAuthCookies(res, env, result.tokens);
      res.status(201).json({
        data: {
          user: result.user,
          workspaces: result.workspaces,
          activeWorkspaceId: result.activeWorkspaceId,
        },
      });
    } catch (err) {
      next(err);
    }
  });

  router.post('/login', authRateLimiter, async (req, res, next) => {
    try {
      const body = loginSchema.parse(req.body);
      const result = await loginUser(db, env, body, extractRequestMeta(req));
      setAuthCookies(res, env, result.tokens);
      res.status(200).json({
        data: {
          user: result.user,
          workspaces: result.workspaces,
          activeWorkspaceId: result.activeWorkspaceId,
        },
      });
    } catch (err) {
      next(err);
    }
  });

  router.post('/refresh', async (req, res, next) => {
    try {
      const cookies = (req.cookies || {}) as Record<string, string | undefined>;
      const rawRefresh = cookies[REFRESH_COOKIE_NAME];
      if (!rawRefresh) {
        clearAuthCookies(res, env);
        throw unauthorized('Refresh token cookie is required.');
      }

      const rotated = await rotateRefreshSession(db, env, rawRefresh, extractRequestMeta(req));
      setAuthCookies(res, env, rotated.tokens);
      res.status(200).json({ data: { refreshed: true, sessionId: rotated.sessionId } });
    } catch (err) {
      clearAuthCookies(res, env);
      next(err);
    }
  });

  router.post('/reauthenticate', requireAuth, authRateLimiter, async (req, res, next) => {
    try {
      const body = reauthSchema.parse(req.body);
      const data = await reauthenticateSession(
        db,
        req.auth!.userId,
        req.auth!.sessionId,
        body.password,
        extractRequestMeta(req)
      );
      res.status(200).json({ data });
    } catch (err) {
      next(err);
    }
  });

  router.post('/logout', requireAuth, async (req, res, next) => {
    try {
      await revokeSessionById(db, req.auth!.userId, req.auth!.sessionId, extractRequestMeta(req));
      clearAuthCookies(res, env);
      res.status(200).json({ data: { loggedOut: true } });
    } catch (err) {
      next(err);
    }
  });

  router.post('/logout-all', requireAuth, async (req, res, next) => {
    try {
      const data = await revokeAllUserSessions(db, req.auth!.userId, extractRequestMeta(req));
      clearAuthCookies(res, env);
      res.status(200).json({ data });
    } catch (err) {
      next(err);
    }
  });

  router.get('/me', requireAuth, async (req, res, next) => {
    try {
      const [user, userWorkspaces] = await Promise.all([
        getUserProfile(db, req.auth!.userId),
        listUserWorkspaces(db, req.auth!.userId),
      ]);
      res.status(200).json({
        data: {
          user,
          workspaces: userWorkspaces,
          activeWorkspaceId: req.auth!.activeWorkspaceId,
          lastReauthAt: req.auth!.lastReauthAt,
        },
      });
    } catch (err) {
      next(err);
    }
  });

  router.patch('/me/preferences', requireAuth, async (req, res, next) => {
    try {
      const body = preferencesSchema.parse(req.body);
      const user = await updateUserPreferences(db, req.auth!.userId, body);
      res.status(200).json({ data: { user } });
    } catch (err) {
      next(err);
    }
  });

  router.get('/sessions', requireAuth, async (req, res, next) => {
    try {
      const data = await listActiveUserSessions(db, req.auth!.userId, req.auth!.sessionId);
      res.status(200).json({ data });
    } catch (err) {
      next(err);
    }
  });

  router.delete('/sessions/:sessionId', requireAuth, async (req, res, next) => {
    try {
      const targetId = typeof req.params.sessionId === 'string' ? req.params.sessionId : '';
      if (!UUID_REGEX.test(targetId)) {
        throw badRequest('INVALID_SESSION_ID', 'Invalid session identifier.');
      }
      await revokeSessionById(db, req.auth!.userId, targetId, extractRequestMeta(req));
      if (targetId === req.auth!.sessionId) {
        clearAuthCookies(res, env);
      }
      res.status(200).json({ data: { revoked: true, sessionId: targetId } });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
