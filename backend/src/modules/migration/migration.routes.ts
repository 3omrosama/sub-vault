import { Router } from 'express';
import { z } from 'zod';
import type { AppEnv } from '../../config/env.js';
import type { SubVaultDb } from '../../db/index.js';
import { createRequireAuth, createRequirePermission } from '../../middleware/auth.js';
import { extractRequestMeta } from '../../shared/audit.js';
import type { ObjectStorageDriver } from '../../shared/storage.js';
import {
  getWorkspaceFullState,
  importWorkspaceBackup,
  type LegacySubVaultBackup,
} from './migration.service.js';

const importPayloadSchema = z.object({
  schemaVersion: z.coerce.number().int().optional(),
  subscriptions: z.array(z.record(z.string(), z.unknown())),
  providers: z.array(z.record(z.string(), z.unknown())),
  categories: z.array(z.record(z.string(), z.unknown())).optional(),
  paymentMethods: z.array(z.record(z.string(), z.unknown())).optional(),
  paymentRecords: z.array(z.record(z.string(), z.unknown())).optional(),
  renewalEvents: z.array(z.record(z.string(), z.unknown())).optional(),
  readNotificationIds: z.array(z.string()).optional(),
  dismissedNotificationIds: z.array(z.string()).optional(),
  settings: z.record(z.string(), z.unknown()).optional(),
  allowDuplicatePayload: z.boolean().optional(),
});

export function createMigrationRouter(
  db: SubVaultDb,
  env: AppEnv,
  storage: ObjectStorageDriver
): Router {
  const router = Router({ mergeParams: true });
  const requireAuth = createRequireAuth(db, env);

  router.get(
    '/state',
    requireAuth,
    createRequirePermission(db, 'workspace:read', { allowArchived: true }),
    async (req, res, next) => {
      try {
        const data = await getWorkspaceFullState(db, req.workspace!.id, req.auth!.userId);
        res.status(200).json({ data, workspace: req.workspace });
      } catch (err) {
        next(err);
      }
    }
  );

  router.get(
    '/export',
    requireAuth,
    createRequirePermission(db, 'workspace:read', { allowArchived: true }),
    async (req, res, next) => {
      try {
        const data = await getWorkspaceFullState(db, req.workspace!.id, req.auth!.userId);
        res.status(200).json(data);
      } catch (err) {
        next(err);
      }
    }
  );

  router.post(
    '/import',
    requireAuth,
    createRequirePermission(db, 'workspace:manage_settings'),
    async (req, res, next) => {
      try {
        const parsed = importPayloadSchema.parse(req.body);
        const { allowDuplicatePayload, ...backup } = parsed;
        const result = await importWorkspaceBackup(
          db,
          storage,
          req.workspace!.id,
          req.auth!.userId,
          backup as unknown as LegacySubVaultBackup,
          { allowDuplicatePayload },
          extractRequestMeta(req)
        );
        res.status(200).json({ data: result });
      } catch (err) {
        next(err);
      }
    }
  );

  return router;
}
