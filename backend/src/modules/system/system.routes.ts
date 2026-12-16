import { Router } from 'express';
import type { AppEnv } from '../../config/env.js';
import type { SubVaultDb } from '../../db/index.js';
import { createRequireAuth } from '../../middleware/auth.js';
import { createLogger } from '../../shared/logger.js';
import { buildUnknownUpdateStatus, getSystemUpdateStatus } from './system.service.js';

export function createSystemRouter(db: SubVaultDb, env: AppEnv): Router {
  const router = Router();
  const requireAuth = createRequireAuth(db, env);
  const log = createLogger(env.NODE_ENV === 'test' ? 'silent' : env.LOG_LEVEL);

  router.get('/update', requireAuth, async (req, res) => {
    try {
      const data = await getSystemUpdateStatus(env, {
        requestId: req.requestId,
        log,
      });
      res.status(200).json({ data });
    } catch (err) {
      log.warn(
        {
          requestId: req.requestId,
          reason: 'github_error',
          errorMessage: err instanceof Error ? err.message : 'Unexpected update check failure',
        },
        'Unexpected error in system update check handler'
      );
      res.status(200).json({
        data: buildUnknownUpdateStatus(env, 'github_error'),
      });
    }
  });

  return router;
}
