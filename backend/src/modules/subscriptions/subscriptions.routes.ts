import { Router } from 'express';
import { z } from 'zod';
import type { AppEnv } from '../../config/env.js';
import type { SubVaultDb } from '../../db/index.js';
import { createRequireAuth, createRequirePermission } from '../../middleware/auth.js';
import { extractRequestMeta } from '../../shared/audit.js';
import { ISO_DATE_REGEX } from '../../shared/workspaceHelpers.js';
import {
  adjustRenewalDate,
  archiveSubscription,
  cancelSubscription,
  createSubscription,
  duplicateSubscription,
  getSubscriptionDetail,
  listSubscriptions,
  reactivateSubscription,
  recordRenewalPayment,
  softDeleteSubscription,
  updateSubscription,
} from './subscriptions.service.js';

const isoDateSchema = z.string().regex(ISO_DATE_REGEX, 'Expected YYYY-MM-DD date format.');

const subscriptionCreateSchema = z.object({
  name: z.string().trim().min(1).max(180),
  categoryId: z.string().trim().min(1).max(100),
  providerId: z.string().uuid(),
  providerWebsite: z.string().trim().max(500).optional(),
  description: z.string().trim().max(4000).optional(),
  status: z.enum(['Active', 'Pending', 'Expired', 'Cancelled']).optional(),
  accountEmail: z.string().trim().max(255).optional(),
  accountUsername: z.string().trim().max(160).optional().nullable(),
  price: z.coerce.number().min(0),
  taxAndFees: z.coerce.number().min(0).default(0),
  currency: z.enum(['USD', 'EUR', 'EGP', 'SAR', 'GBP']),
  billingCycle: z.enum([
    'Monthly',
    'Quarterly',
    'Semi-Annual',
    'Annually',
    'Biennially',
    'Custom',
  ]),
  customCycleDays: z.coerce.number().int().min(1).max(3650).optional().nullable(),
  purchaseDate: isoDateSchema,
  startDate: isoDateSchema,
  lastPaymentDate: z.union([isoDateSchema, z.literal('')]).optional().nullable(),
  nextRenewalDate: isoDateSchema,
  expirationDate: isoDateSchema,
  autoRenewal: z.boolean().default(true),
  paymentMethodId: z.string().trim().max(100).optional().nullable(),
  invoiceNumber: z.string().trim().max(100).optional(),
  notes: z.string().trim().max(4000).optional(),
  relatedAsset: z.string().trim().max(255).optional(),
  internalReference: z.string().trim().max(120).optional(),
  owner: z.enum(['Personal', 'Company']).default('Company'),
  reminderDays: z.array(z.coerce.number().int().min(0).max(365)).max(12).optional(),
});

const subscriptionUpdateSchema = subscriptionCreateSchema.partial().extend({
  archived: z.boolean().optional(),
});

const archiveSchema = z.object({
  archived: z.boolean(),
});

const recordPaymentSchema = z.object({
  paidDate: isoDateSchema,
  amount: z.coerce.number().min(0),
  taxAndFees: z.coerce.number().min(0).default(0),
  invoiceNumber: z.string().trim().max(100).optional(),
  paymentMethodId: z.string().trim().max(100).optional().nullable(),
  notes: z.string().trim().max(2000).optional(),
  customNextRenewalDate: isoDateSchema.optional(),
});

const adjustRenewalSchema = z.object({
  newDate: isoDateSchema,
  reason: z.string().trim().max(500).default(''),
});

function paramString(val: unknown): string {
  return typeof val === 'string' ? val : '';
}

export function createSubscriptionsRouter(db: SubVaultDb, env: AppEnv): Router {
  const router = Router({ mergeParams: true });
  const requireAuth = createRequireAuth(db, env);

  router.get(
    '/',
    requireAuth,
    createRequirePermission(db, 'subscriptions:read', { allowArchived: true }),
    async (req, res, next) => {
      try {
        const q = req.query;
        const data = await listSubscriptions(db, req.workspace!.id, {
          status: typeof q.status === 'string' ? q.status : undefined,
          categoryId: typeof q.categoryId === 'string' ? q.categoryId : undefined,
          providerId: typeof q.providerId === 'string' ? q.providerId : undefined,
          currency: typeof q.currency === 'string' ? q.currency : undefined,
          owner: typeof q.owner === 'string' ? q.owner : undefined,
          archived: typeof q.archived === 'string' ? q.archived : undefined,
          search: typeof q.search === 'string' ? q.search : undefined,
          page: typeof q.page === 'string' ? Number(q.page) : undefined,
          limit: typeof q.limit === 'string' ? Number(q.limit) : undefined,
        });
        res.status(200).json({ data });
      } catch (err) {
        next(err);
      }
    }
  );

  router.get(
    '/:id',
    requireAuth,
    createRequirePermission(db, 'subscriptions:read', { allowArchived: true }),
    async (req, res, next) => {
      try {
        const data = await getSubscriptionDetail(db, req.workspace!.id, paramString(req.params.id));
        res.status(200).json({ data });
      } catch (err) {
        next(err);
      }
    }
  );

  router.post(
    '/',
    requireAuth,
    createRequirePermission(db, 'subscriptions:write'),
    async (req, res, next) => {
      try {
        const body = subscriptionCreateSchema.parse(req.body);
        const data = await createSubscription(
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

  router.patch(
    '/:id',
    requireAuth,
    createRequirePermission(db, 'subscriptions:write'),
    async (req, res, next) => {
      try {
        const body = subscriptionUpdateSchema.parse(req.body);
        const data = await updateSubscription(
          db,
          req.workspace!.id,
          req.auth!.userId,
          paramString(req.params.id),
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
    '/:id/duplicate',
    requireAuth,
    createRequirePermission(db, 'subscriptions:write'),
    async (req, res, next) => {
      try {
        const data = await duplicateSubscription(
          db,
          req.workspace!.id,
          req.auth!.userId,
          paramString(req.params.id),
          extractRequestMeta(req)
        );
        res.status(201).json({ data });
      } catch (err) {
        next(err);
      }
    }
  );

  router.post(
    '/:id/archive',
    requireAuth,
    createRequirePermission(db, 'subscriptions:write'),
    async (req, res, next) => {
      try {
        const body = archiveSchema.parse(req.body);
        const data = await archiveSubscription(
          db,
          req.workspace!.id,
          req.auth!.userId,
          paramString(req.params.id),
          body.archived,
          extractRequestMeta(req)
        );
        res.status(200).json({ data });
      } catch (err) {
        next(err);
      }
    }
  );

  router.post(
    '/:id/cancel',
    requireAuth,
    createRequirePermission(db, 'subscriptions:write'),
    async (req, res, next) => {
      try {
        const data = await cancelSubscription(
          db,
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

  router.post(
    '/:id/reactivate',
    requireAuth,
    createRequirePermission(db, 'subscriptions:write'),
    async (req, res, next) => {
      try {
        const data = await reactivateSubscription(
          db,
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

  router.post(
    '/:id/payments',
    requireAuth,
    createRequirePermission(db, 'finance:write'),
    async (req, res, next) => {
      try {
        const body = recordPaymentSchema.parse(req.body);
        const data = await recordRenewalPayment(
          db,
          req.workspace!.id,
          req.auth!.userId,
          paramString(req.params.id),
          body,
          extractRequestMeta(req)
        );
        res.status(201).json({ data });
      } catch (err) {
        next(err);
      }
    }
  );

  router.post(
    '/:id/adjust-renewal',
    requireAuth,
    createRequirePermission(db, 'subscriptions:write'),
    async (req, res, next) => {
      try {
        const body = adjustRenewalSchema.parse(req.body);
        const data = await adjustRenewalDate(
          db,
          req.workspace!.id,
          req.auth!.userId,
          paramString(req.params.id),
          body.newDate,
          body.reason,
          extractRequestMeta(req)
        );
        res.status(200).json({ data });
      } catch (err) {
        next(err);
      }
    }
  );

  router.delete(
    '/:id',
    requireAuth,
    createRequirePermission(db, 'subscriptions:delete'),
    async (req, res, next) => {
      try {
        const data = await softDeleteSubscription(
          db,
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
