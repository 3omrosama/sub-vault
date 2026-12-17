import { Router } from 'express';
import { z } from 'zod';
import type { AppEnv } from '../../config/env.js';
import { withPlatformAuditTx, type SubVaultDb } from '../../db/index.js';
import { createRequireAuth, createRequireSuperAdmin } from '../../middleware/auth.js';
import { extractRequestMeta, writeAuditLog } from '../../shared/audit.js';
import { AppError, conflict } from '../../shared/errors.js';
import { createLogger } from '../../shared/logger.js';
import { buildUnknownUpdateStatus, getSystemUpdateStatus } from './system.service.js';
import { readRunnerState, requestUpdate } from './update-runner.service.js';

const applyUpdateBodySchema = z
  .object({
    targetSha: z
      .string()
      .regex(/^[0-9a-f]{40}$/i, 'targetSha must be a 40-character hex commit SHA.')
      .optional(),
  })
  .strict();

export function createSystemRouter(db: SubVaultDb, env: AppEnv): Router {
  const router = Router();
  const requireAuth = createRequireAuth(db, env);
  const requireSuperAdmin = createRequireSuperAdmin();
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

  router.post('/update/apply', requireAuth, requireSuperAdmin, async (req, res, next) => {
    try {
      const body = applyUpdateBodySchema.parse(req.body ?? {});
      const userId = req.auth!.userId;

      log.info(
        {
          requestId: req.requestId,
          userId,
          targetSha: body.targetSha ?? null,
        },
        'Super administrator requested system update'
      );

      const result = await requestUpdate(env, {
        requestedBy: userId,
        targetSha: body.targetSha,
      });

      if (!result.ok) {
        if (result.code === 'UPDATE_ALREADY_RUNNING') {
          next(conflict('UPDATE_ALREADY_RUNNING', result.message));
          return;
        }
        next(
          new AppError({
            statusCode: 503,
            code: 'UPDATE_RUNNER_UNAVAILABLE',
            message: result.message,
          })
        );
        return;
      }

      const meta = extractRequestMeta(req);
      await withPlatformAuditTx(db, async (tx) => {
        await writeAuditLog(tx, {
          workspaceId: null,
          auditScope: 'platform',
          actorUserId: userId,
          action: 'system.update_requested',
          entityType: 'system_update',
          afterState: {
            targetSha: result.data.targetSha,
            requestedAt: result.data.requestedAt,
          },
          ipAddress: meta.ipAddress,
          userAgent: meta.userAgent,
          requestId: meta.requestId,
        });
      });

      res.status(202).json({
        data: {
          state: 'running',
          targetSha: result.data.targetSha,
          requestedAt: result.data.requestedAt,
        },
      });
    } catch (err) {
      next(err);
    }
  });

  router.get('/update/apply', requireAuth, requireSuperAdmin, async (_req, res, next) => {
    try {
      const runnerState = await readRunnerState(env);
      res.setHeader('Cache-Control', 'no-store');
      res.status(200).json({ data: runnerState });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
