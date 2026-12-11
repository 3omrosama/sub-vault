import { Router } from 'express';
import { z } from 'zod';
import type { AppEnv } from '../../config/env.js';
import type { SubVaultDb } from '../../db/index.js';
import { createAuthRateLimiter } from '../../middleware/rateLimit.js';
import { extractRequestMeta } from '../../shared/audit.js';
import { setAuthCookies } from '../auth/auth.service.js';
import {
  acceptOnboardingInvitation,
  completeFirstInstallation,
  getInvitationPreview,
  getPublicSetupStatus,
} from './onboarding.service.js';

const completeSetupSchema = z
  .object({
    email: z.string().trim().email().max(255),
    password: z.string().min(10, 'Password must be at least 10 characters').max(128),
    fullName: z.string().trim().min(2, 'Full name is required').max(120),
    workspaceName: z.string().trim().min(2).max(120).optional(),
    defaultCurrency: z.enum(['USD', 'EUR', 'EGP', 'SAR', 'GBP']).optional(),
    preferredLanguage: z.enum(['en', 'ar']).optional(),
    preferredTheme: z.enum(['dark', 'light']).optional(),
  })
  .strict();

const acceptInvitationSchema = z
  .object({
    fullName: z.string().trim().min(2, 'Full name is required').max(120),
    password: z.string().min(10, 'Password must be at least 10 characters').max(128),
    preferredLanguage: z.enum(['en', 'ar']).optional(),
    preferredTheme: z.enum(['dark', 'light']).optional(),
  })
  .strict();

export function createSetupRouter(db: SubVaultDb, env: AppEnv): Router {
  const router = Router();
  const authRateLimiter = createAuthRateLimiter(env);

  router.get('/status', async (_req, res, next) => {
    try {
      const status = await getPublicSetupStatus(db);
      res.status(200).json(status);
    } catch (err) {
      next(err);
    }
  });

  router.post('/complete', authRateLimiter, async (req, res, next) => {
    try {
      const body = completeSetupSchema.parse(req.body);
      const result = await completeFirstInstallation(db, env, body, extractRequestMeta(req));
      setAuthCookies(res, env, result.tokens);
      res.status(201).json({
        user: result.user,
        workspaces: result.workspaces,
        activeWorkspaceId: result.activeWorkspaceId,
      });
    } catch (err) {
      next(err);
    }
  });

  return router;
}

export function createOnboardingInvitationsRouter(db: SubVaultDb, env: AppEnv): Router {
  const router = Router();
  const authRateLimiter = createAuthRateLimiter(env);

  router.get('/:token', authRateLimiter, async (req, res, next) => {
    try {
      const rawToken = typeof req.params.token === 'string' ? req.params.token : '';
      const preview = await getInvitationPreview(db, rawToken);
      res.status(200).json(preview);
    } catch (err) {
      next(err);
    }
  });

  router.post('/:token/accept', authRateLimiter, async (req, res, next) => {
    try {
      const rawToken = typeof req.params.token === 'string' ? req.params.token : '';
      const body = acceptInvitationSchema.parse(req.body);
      const result = await acceptOnboardingInvitation(
        db,
        env,
        rawToken,
        body,
        extractRequestMeta(req)
      );
      setAuthCookies(res, env, result.tokens);
      res.status(201).json({
        user: result.user,
        workspaces: result.workspaces,
        activeWorkspaceId: result.activeWorkspaceId,
      });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
