import { Router } from 'express';
import { z } from 'zod';
import type { AppEnv } from '../../config/env.js';
import type { SubVaultDb } from '../../db/index.js';
import { createRequireAuth, createRequirePermission } from '../../middleware/auth.js';
import { extractRequestMeta } from '../../shared/audit.js';
import type { ObjectStorageDriver } from '../../shared/storage.js';
import {
  deleteAttachment,
  getAttachmentContent,
  listSubscriptionAttachments,
  uploadSubscriptionAttachment,
} from './attachments.service.js';

const uploadSchema = z.object({
  fileName: z.string().trim().min(1).max(255),
  mimeType: z.string().trim().max(100).optional(),
  dataBase64: z.string().min(1).max(14_500_000),
  paymentRecordId: z.string().uuid().optional().nullable(),
});

function paramString(val: unknown): string {
  return typeof val === 'string' ? val : '';
}

export function createAttachmentsRouter(
  db: SubVaultDb,
  env: AppEnv,
  storage: ObjectStorageDriver
): Router {
  const router = Router({ mergeParams: true });
  const requireAuth = createRequireAuth(db, env);

  router.get(
    '/subscriptions/:subId/attachments',
    requireAuth,
    createRequirePermission(db, 'subscriptions:read', { allowArchived: true }),
    async (req, res, next) => {
      try {
        const data = await listSubscriptionAttachments(
          db,
          req.workspace!.id,
          paramString(req.params.subId)
        );
        res.status(200).json({ data });
      } catch (err) {
        next(err);
      }
    }
  );

  router.post(
    '/subscriptions/:subId/attachments',
    requireAuth,
    createRequirePermission(db, 'subscriptions:write'),
    async (req, res, next) => {
      try {
        const body = uploadSchema.parse(req.body);
        const data = await uploadSubscriptionAttachment(
          db,
          storage,
          req.workspace!.id,
          req.auth!.userId,
          paramString(req.params.subId),
          body,
          extractRequestMeta(req)
        );
        res.status(201).json({ data });
      } catch (err) {
        next(err);
      }
    }
  );

  router.get(
    '/attachments/:id/content',
    requireAuth,
    createRequirePermission(db, 'subscriptions:read', { allowArchived: true }),
    async (req, res, next) => {
      try {
        const { attachment, data } = await getAttachmentContent(
          db,
          storage,
          req.workspace!.id,
          paramString(req.params.id)
        );
        res.setHeader('Content-Type', attachment.mimeType);
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader(
          'Content-Disposition',
          `attachment; filename="${attachment.fileName.replace(/"/g, '')}"`
        );
        res.status(200).send(data);
      } catch (err) {
        next(err);
      }
    }
  );

  router.delete(
    '/attachments/:id',
    requireAuth,
    createRequirePermission(db, 'subscriptions:write'),
    async (req, res, next) => {
      try {
        const data = await deleteAttachment(
          db,
          storage,
          req.workspace!.id,
          req.auth!.userId,
          paramString(req.params.id),
          extractRequestMeta(req)
        );
        res.status(200).json({ data });
      } catch (err) {
        next(err);
      }
    }
  );

  return router;
}
