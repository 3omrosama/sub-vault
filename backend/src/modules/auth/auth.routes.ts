import { Router } from 'express';
import { z } from 'zod';
import type { AppEnv } from '../../config/env.js';
import type { SubVaultDb } from '../../db/index.js';
import { createRequireAuth } from '../../middleware/auth.js';
import { isNativeClientRequest } from '../../middleware/bearerToken.js';
import { REFRESH_COOKIE_NAME } from '../../middleware/csrf.js';
import {
   createAuthRateLimiter,
  createPasswordRecoveryRateLimiter,
} from '../../middleware/rateLimit.js';
import { extractRequestMeta } from '../../shared/audit.js';
import { badRequest, unauthorized } from '../../shared/errors.js';
import type { ObjectStorageDriver } from '../../shared/storage.js';
import {
  changeUserPassword,
  clearAuthCookies,
  confirmPasswordReset,
  getUserAvatarObject,
  getUserProfile,
  listActiveUserSessions,
  listUserWorkspaces,
  loginUser,
  reauthenticateSession,
  registerUser,
  requestPasswordReset,
  requestUserEmailChange,
  revokeAllUserSessions,
  revokeSessionById,
  rotateRefreshSession,
  setAuthCookies,
  updateUserPreferences,
  updateUserProfile,
  verifyUserEmailChange,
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

const refreshBodySchema = z.object({
  refreshToken: z.string().min(8).max(4096).optional(),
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

const profileUpdateSchema = z.object({
  fullName: z.string().trim().min(2, 'Display name must be at least 2 characters.').max(120).optional(),
  avatarUrl: z.string().max(4_500_000).nullable().optional(),
});

const changePasswordSchema = z.object({
  currentPassword: z.string().min(1, 'Current password is required.').max(128),
  newPassword: z
    .string()
    .min(10, 'New password must be at least 10 characters long.')
    .max(128, 'New password must be at most 128 characters.'),
});

const requestEmailChangeSchema = z.object({
  newEmail: z.string().trim().email('Please enter a valid email address.').max(255),
  currentPassword: z.string().min(1, 'Current password is required.').max(128),
});

const verifyEmailChangeSchema = z.object({
  code: z
    .string()
    .trim()
    .regex(/^\d{6}$/, 'Verification code must be a 6-digit number.'),
});

const forgotPasswordSchema = z.object({
  email: z.string().trim().email('Please enter a valid email address.').max(255),
});

const resetPasswordSchema = z.object({
  token: z.string().trim().min(16, 'Invalid reset token.').max(256),
  newPassword: z
    .string()
    .min(10, 'Password must be at least 10 characters long.')
    .max(128, 'Password must be at most 128 characters.'),
});

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function createAuthRouter(
  db: SubVaultDb,
  env: AppEnv,
  storage: ObjectStorageDriver
): Router {
  const router = Router();
  const requireAuth = createRequireAuth(db, env);
  const authRateLimiter = createAuthRateLimiter(env);
  const passwordRecoveryLimiter = createPasswordRecoveryRateLimiter(env);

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
      const native = isNativeClientRequest(req);
      if (native) {
        res.status(200).json({
          data: {
            user: result.user,
            workspaces: result.workspaces,
            activeWorkspaceId: result.activeWorkspaceId,
            tokens: {
              accessToken: result.tokens.accessToken,
              tokenType: 'Bearer',
              expiresIn: env.ACCESS_TOKEN_TTL_SECONDS,
              refreshToken: result.tokens.refreshToken,
            },
          },
        });
      } else {
        setAuthCookies(res, env, result.tokens);
        res.status(200).json({
          data: {
            user: result.user,
            workspaces: result.workspaces,
            activeWorkspaceId: result.activeWorkspaceId,
          },
        });
      }
    } catch (err) {
      next(err);
    }
  });

  router.post('/forgot-password', passwordRecoveryLimiter, async (req, res, next) => {
    try {
      const body = forgotPasswordSchema.parse(req.body);
      const data = await requestPasswordReset(
        db,
        env,
        { email: body.email },
        extractRequestMeta(req)
      );
      res.status(200).json({ data });
    } catch (err) {
      next(err);
    }
  });

  router.post('/reset-password', passwordRecoveryLimiter, async (req, res, next) => {
    try {
      const body = resetPasswordSchema.parse(req.body);
      const data = await confirmPasswordReset(db, body, extractRequestMeta(req));
      clearAuthCookies(res, env);
      res.status(200).json({ data });
    } catch (err) {
      next(err);
    }
  });

  router.post('/refresh', async (req, res, next) => {
    try {
      const cookies = (req.cookies || {}) as Record<string, string | undefined>;
      const cookieRefresh = cookies[REFRESH_COOKIE_NAME];
      const fromCookie = Boolean(cookieRefresh);
      let rawRefresh = cookieRefresh;

      if (!rawRefresh) {
        const parsedBody = refreshBodySchema.parse(req.body ?? {});
        rawRefresh = parsedBody.refreshToken;
      }

      if (!rawRefresh) {
        clearAuthCookies(res, env);
        throw unauthorized('Refresh token cookie is required.');
      }

      const rotated = await rotateRefreshSession(db, env, rawRefresh, extractRequestMeta(req));
      if (fromCookie) {
        setAuthCookies(res, env, rotated.tokens);
        res.status(200).json({ data: { refreshed: true, sessionId: rotated.sessionId } });
      } else {
        res.status(200).json({
          data: {
            refreshed: true,
            sessionId: rotated.sessionId,
            tokens: {
              accessToken: rotated.tokens.accessToken,
              tokenType: 'Bearer',
              expiresIn: env.ACCESS_TOKEN_TTL_SECONDS,
              refreshToken: rotated.tokens.refreshToken,
            },
          },
        });
      }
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

  router.patch('/me/profile', requireAuth, async (req, res, next) => {
    try {
      const body = profileUpdateSchema.parse(req.body);
      const user = await updateUserProfile(
        db,
        storage,
        req.auth!.userId,
        body,
        extractRequestMeta(req)
      );
      res.status(200).json({ data: { user } });
    } catch (err) {
      next(err);
    }
  });

  router.get('/avatars/:userId/:fileName', requireAuth, async (req, res, next) => {
    try {
      const userId = typeof req.params.userId === 'string' ? req.params.userId : '';
      const fileName = typeof req.params.fileName === 'string' ? req.params.fileName : '';
      const avatar = await getUserAvatarObject(storage, userId, fileName);

      res.setHeader('Content-Type', avatar.contentType);
      res.setHeader('Content-Length', String(avatar.data.length));
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Content-Disposition', `inline; filename="${avatar.fileName}"`);
      res.setHeader(
        'Content-Security-Policy',
        "default-src 'none'; style-src 'unsafe-inline'; sandbox"
      );
      res.setHeader('Cache-Control', 'private, max-age=86400, immutable');
      res.status(200).send(avatar.data);
    } catch (err) {
      next(err);
    }
  });

  router.post('/me/password', requireAuth, authRateLimiter, async (req, res, next) => {
    try {
      const body = changePasswordSchema.parse(req.body);
      const data = await changeUserPassword(
        db,
        req.auth!.userId,
        req.auth!.sessionId,
        body,
        extractRequestMeta(req)
      );
      res.status(200).json({ data });
    } catch (err) {
      next(err);
    }
  });

  router.post('/me/email/request-change', requireAuth, authRateLimiter, async (req, res, next) => {
    try {
      const body = requestEmailChangeSchema.parse(req.body);
      const data = await requestUserEmailChange(
        db,
        env,
        req.auth!.userId,
        body,
        extractRequestMeta(req)
      );
      res.status(200).json({ data });
    } catch (err) {
      next(err);
    }
  });

  router.post('/me/email/verify-change', requireAuth, authRateLimiter, async (req, res, next) => {
    try {
      const body = verifyEmailChangeSchema.parse(req.body);
      const user = await verifyUserEmailChange(
        db,
        req.auth!.userId,
        body,
        extractRequestMeta(req)
      );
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
