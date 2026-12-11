import { Router } from 'express';
import { z } from 'zod';
import type { AppEnv } from '../../config/env.js';
import type { SubVaultDb } from '../../db/index.js';
import { createRequireAuth, createRequirePermission } from '../../middleware/auth.js';
import { extractRequestMeta } from '../../shared/audit.js';
import {
  createNotificationChannel,
  dismissNotification,
  listNotificationChannels,
  listNotificationDeliveries,
  listWorkspaceNotifications,
  markAllNotificationsRead,
  markNotificationRead,
} from './notifications.service.js';
import {
  getWorkspaceSmtpSettings,
  testWorkspaceSmtpSettings,
  upsertWorkspaceSmtpSettings,
} from './smtp.service.js';

const createChannelSchema = z.object({
  channelType: z.enum(['in_app', 'email', 'telegram']),
  displayName: z.string().trim().min(1).max(120),
  isEnabled: z.boolean().optional(),
  routingConfig: z.record(z.string(), z.unknown()).optional(),
});

const smtpSettingsSchema = z
  .object({
    isEnabled: z.boolean().default(true),
    host: z
      .string()
      .trim()
      .min(1, 'SMTP Host is required')
      .max(255)
      .refine((v) => !/[\s\r\n]/.test(v), 'SMTP Host must not contain whitespace'),
    port: z.coerce.number().int().min(1).max(65535),
    encryption: z.enum(['none', 'ssl_tls', 'starttls']),
    username: z.string().trim().max(255).optional().default(''),
    password: z.string().max(512).optional(),
    clearPassword: z.boolean().optional(),
    senderName: z.string().trim().min(1, 'Sender Name is required').max(120),
    senderEmail: z.string().trim().email('Sender Email must be a valid email address').max(255),
  })
  .superRefine((data, ctx) => {
    if (data.clearPassword && typeof data.password === 'string' && data.password.trim().length > 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['clearPassword'],
        message: 'Cannot set clearPassword=true while providing a non-empty SMTP password.',
      });
    }
  });

const testSmtpSchema = z.object({
  mode: z.enum(['verify', 'send_test']),
  recipientEmail: z.string().trim().email().max(255).optional(),
  draftConfig: z
    .object({
      host: z
        .string()
        .trim()
        .min(1)
        .max(255)
        .refine((v) => !/[\s\r\n]/.test(v), 'SMTP Host must not contain whitespace'),
      port: z.coerce.number().int().min(1).max(65535),
      encryption: z.enum(['none', 'ssl_tls', 'starttls']),
      username: z.string().trim().max(255).optional(),
      password: z.string().max(512).optional(),
      senderName: z.string().trim().min(1).max(120),
      senderEmail: z.string().trim().email().max(255),
    })
    .optional(),
});

function paramString(val: unknown): string {
  return typeof val === 'string' ? val : '';
}

export function createNotificationsRouter(db: SubVaultDb, env: AppEnv): Router {
  const router = Router({ mergeParams: true });
  const requireAuth = createRequireAuth(db, env);

  router.get(
    '/notifications',
    requireAuth,
    createRequirePermission(db, 'workspace:read', { allowArchived: true }),
    async (req, res, next) => {
      try {
        const data = await listWorkspaceNotifications(db, req.workspace!.id, req.auth!.userId);
        res.status(200).json({ data });
      } catch (err) {
        next(err);
      }
    }
  );

  router.post(
    '/notifications/read-all',
    requireAuth,
    createRequirePermission(db, 'workspace:read'),
    async (req, res, next) => {
      try {
        const data = await markAllNotificationsRead(db, req.workspace!.id, req.auth!.userId);
        res.status(200).json({ data });
      } catch (err) {
        next(err);
      }
    }
  );

  router.post(
    '/notifications/:id/read',
    requireAuth,
    createRequirePermission(db, 'workspace:read'),
    async (req, res, next) => {
      try {
        const data = await markNotificationRead(
          db,
          req.workspace!.id,
          req.auth!.userId,
          paramString(req.params.id)
        );
        res.status(200).json({ data });
      } catch (err) {
        next(err);
      }
    }
  );

  router.post(
    '/notifications/:id/dismiss',
    requireAuth,
    createRequirePermission(db, 'workspace:read'),
    async (req, res, next) => {
      try {
        const data = await dismissNotification(
          db,
          req.workspace!.id,
          req.auth!.userId,
          paramString(req.params.id)
        );
        res.status(200).json({ data });
      } catch (err) {
        next(err);
      }
    }
  );

  router.get(
    '/notification-channels',
    requireAuth,
    createRequirePermission(db, 'workspace:read'),
    async (req, res, next) => {
      try {
        const data = await listNotificationChannels(db, req.workspace!.id, req.auth!.userId);
        res.status(200).json({ data });
      } catch (err) {
        next(err);
      }
    }
  );

  router.post(
    '/notification-channels',
    requireAuth,
    createRequirePermission(db, 'workspace:manage_settings'),
    async (req, res, next) => {
      try {
        const body = createChannelSchema.parse(req.body);
        const data = await createNotificationChannel(
          db,
          req.workspace!.id,
          req.auth!.userId,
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
    '/notification-deliveries',
    requireAuth,
    createRequirePermission(db, 'audit:read', { allowArchived: true }),
    async (req, res, next) => {
      try {
        const data = await listNotificationDeliveries(db, req.workspace!.id);
        res.status(200).json({ data });
      } catch (err) {
        next(err);
      }
    }
  );

  router.get(
    '/smtp',
    requireAuth,
    createRequirePermission(db, 'workspace:manage_settings'),
    async (req, res, next) => {
      try {
        const data = await getWorkspaceSmtpSettings(db, req.workspace!.id, req.auth!.userId);
        res.status(200).json({ data });
      } catch (err) {
        next(err);
      }
    }
  );

  router.put(
    '/smtp',
    requireAuth,
    createRequirePermission(db, 'workspace:manage_settings'),
    async (req, res, next) => {
      try {
        const body = smtpSettingsSchema.parse(req.body);
        const data = await upsertWorkspaceSmtpSettings(
          db,
          env,
          req.workspace!.id,
          req.auth!.userId,
          body,
          extractRequestMeta(req)
        );
        res.status(200).json({ data });
      } catch (err) {
        next(err);
      }
    }
  );

  router.post(
    '/smtp/test',
    requireAuth,
    createRequirePermission(db, 'workspace:manage_settings'),
    async (req, res, next) => {
      try {
        const body = testSmtpSchema.parse(req.body);
        const data = await testWorkspaceSmtpSettings(
          db,
          env,
          req.workspace!.id,
          req.auth!.userId,
          body,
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
