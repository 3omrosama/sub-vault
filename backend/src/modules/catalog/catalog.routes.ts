import { Router } from 'express';
import { z } from 'zod';
import type { AppEnv } from '../../config/env.js';
import type { SubVaultDb } from '../../db/index.js';
import { createRequireAuth, createRequirePermission } from '../../middleware/auth.js';
import { extractRequestMeta } from '../../shared/audit.js';
import { paymentMethodInputSchema, safeLast4Schema, safePaymentTextSchema } from '../../shared/paymentSafety.js';
import {
  createCategory,
  createPaymentMethod,
  createProvider,
  deleteCategory,
  deletePaymentMethod,
  deleteProvider,
  listCategories,
  listPaymentMethods,
  listProviders,
  updateCategory,
  updatePaymentMethod,
  updateProvider,
} from './catalog.service.js';

const createCategorySchema = z.object({
  name: z.string().trim().min(1).max(100),
  nameAr: z.string().trim().max(100).optional(),
  description: z.string().trim().max(2000).optional(),
  color: z.string().trim().min(3).max(16).default('#8B5CF6'),
  icon: z.string().trim().min(1).max(40).default('Layers'),
});

const updateCategorySchema = createCategorySchema.partial();

const createProviderSchema = z.object({
  name: z.string().trim().min(1).max(140),
  logoText: z.string().trim().min(1).max(16).default('PR'),
  logoColor: z.string().trim().min(3).max(16).default('#7C3AED'),
  logoUrl: z.string().trim().max(500).optional().nullable(),
  website: z.string().trim().max(500).optional(),
  supportContact: z.string().trim().max(160).optional(),
  categoryId: z.string().trim().max(100).optional().nullable(),
  notes: z.string().trim().max(4000).optional(),
});

const updateProviderSchema = createProviderSchema.partial();

const updatePaymentMethodSchema = z.object({
  name: safePaymentTextSchema('name', 120).optional(),
  type: z.enum(['Credit Card', 'Debit Card', 'PayPal', 'Bank Transfer', 'Other']).optional(),
  reference: safePaymentTextSchema('reference', 120).optional(),
  last4: safeLast4Schema,
  cardBrand: z.enum(['Visa', 'Mastercard', 'Amex', 'Mada', 'Discover', 'Other']).optional().nullable(),
  currency: z.enum(['USD', 'EUR', 'EGP', 'SAR', 'GBP']).optional(),
  expiryHint: z
    .string()
    .max(16)
    .regex(/^(0[1-9]|1[0-2])\/[0-9]{2,4}$/, 'expiryHint must use MM/YY or MM/YYYY format')
    .optional()
    .nullable(),
  notes: safePaymentTextSchema('notes', 2000).optional(),
  isDefault: z.boolean().optional(),
});

function paramString(val: unknown): string {
  return typeof val === 'string' ? val : '';
}

export function createCatalogRouter(db: SubVaultDb, env: AppEnv): Router {
  const router = Router({ mergeParams: true });
  const requireAuth = createRequireAuth(db, env);

  // Categories
  router.get(
    '/categories',
    requireAuth,
    createRequirePermission(db, 'catalog:read', { allowArchived: true }),
    async (req, res, next) => {
      try {
        const data = await listCategories(db, req.workspace!.id);
        res.status(200).json({ data });
      } catch (err) {
        next(err);
      }
    }
  );

  router.post(
    '/categories',
    requireAuth,
    createRequirePermission(db, 'categories:manage'),
    async (req, res, next) => {
      try {
        const body = createCategorySchema.parse(req.body);
        const data = await createCategory(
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
    '/categories/:id',
    requireAuth,
    createRequirePermission(db, 'categories:manage'),
    async (req, res, next) => {
      try {
        const body = updateCategorySchema.parse(req.body);
        const data = await updateCategory(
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

  router.delete(
    '/categories/:id',
    requireAuth,
    createRequirePermission(db, 'categories:manage'),
    async (req, res, next) => {
      try {
        const data = await deleteCategory(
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

  // Providers
  router.get(
    '/providers',
    requireAuth,
    createRequirePermission(db, 'catalog:read', { allowArchived: true }),
    async (req, res, next) => {
      try {
        const search = typeof req.query.search === 'string' ? req.query.search : undefined;
        const data = await listProviders(db, req.workspace!.id, { search });
        res.status(200).json({ data });
      } catch (err) {
        next(err);
      }
    }
  );

  router.post(
    '/providers',
    requireAuth,
    createRequirePermission(db, 'providers:write'),
    async (req, res, next) => {
      try {
        const body = createProviderSchema.parse(req.body);
        const data = await createProvider(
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
    '/providers/:id',
    requireAuth,
    createRequirePermission(db, 'providers:write'),
    async (req, res, next) => {
      try {
        const body = updateProviderSchema.parse(req.body);
        const data = await updateProvider(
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

  router.delete(
    '/providers/:id',
    requireAuth,
    createRequirePermission(db, 'providers:delete'),
    async (req, res, next) => {
      try {
        const data = await deleteProvider(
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

  // Payment Methods
  router.get(
    '/payment-methods',
    requireAuth,
    createRequirePermission(db, 'catalog:read', { allowArchived: true }),
    async (req, res, next) => {
      try {
        const data = await listPaymentMethods(db, req.workspace!.id);
        res.status(200).json({ data });
      } catch (err) {
        next(err);
      }
    }
  );

  router.post(
    '/payment-methods',
    requireAuth,
    createRequirePermission(db, 'payment_methods:manage'),
    async (req, res, next) => {
      try {
        const body = paymentMethodInputSchema.parse(req.body);
        const data = await createPaymentMethod(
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
    '/payment-methods/:id',
    requireAuth,
    createRequirePermission(db, 'payment_methods:manage'),
    async (req, res, next) => {
      try {
        const body = updatePaymentMethodSchema.parse(req.body);
        const data = await updatePaymentMethod(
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

  router.delete(
    '/payment-methods/:id',
    requireAuth,
    createRequirePermission(db, 'payment_methods:manage'),
    async (req, res, next) => {
      try {
        const data = await deletePaymentMethod(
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
