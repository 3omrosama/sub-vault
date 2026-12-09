import { Router } from 'express';
import { z } from 'zod';
import type { AppEnv } from '../../config/env.js';
import type { SubVaultDb } from '../../db/index.js';
import { createRequireAuth, createRequirePermission } from '../../middleware/auth.js';
import { extractRequestMeta } from '../../shared/audit.js';
import { ISO_DATE_REGEX } from '../../shared/workspaceHelpers.js';
import {
  createFinancialObligation,
  getActualExpensesSummary,
  getWorkspaceAppSettings,
  listExchangeRateHistory,
  listExpectedExpenses,
  listFinancialObligations,
  listPayments,
  listRenewalEvents,
  payFinancialObligation,
  refundPaymentRecord,
  updateWorkspaceAppSettings,
} from './finance.service.js';

const isoDate = z.string().regex(ISO_DATE_REGEX, 'Expected YYYY-MM-DD date format.');

const refundSchema = z.object({
  refundAmount: z.coerce.number().min(0).optional(),
  notes: z.string().trim().max(1000).optional(),
});

const createObligationSchema = z.object({
  subscriptionId: z.string().uuid().optional().nullable(),
  assetId: z.string().uuid().optional().nullable(),
  providerId: z.string().uuid().optional().nullable(),
  providerNameSnapshot: z.string().trim().max(140).optional(),
  title: z.string().trim().min(1).max(200),
  obligationType: z.enum(['renewal_due', 'overdue_renewal', 'unpaid_invoice', 'contract_commitment']),
  dueDate: isoDate,
  amountDue: z.coerce.number().min(0),
  taxAndFees: z.coerce.number().min(0).default(0),
  currency: z.enum(['USD', 'EUR', 'EGP', 'SAR', 'GBP']),
  invoiceNumber: z.string().trim().max(100).optional(),
  notes: z.string().trim().max(2000).optional(),
});

const payObligationSchema = z.object({
  paidDate: isoDate,
  amountPaid: z.coerce.number().positive(),
  paymentMethodId: z.string().uuid().optional().nullable(),
  invoiceNumber: z.string().trim().max(100).optional(),
  notes: z.string().trim().max(1000).optional(),
});

const updateSettingsSchema = z.object({
  workspaceName: z.string().trim().min(2).max(120).optional(),
  language: z.enum(['en', 'ar']).optional(),
  theme: z.enum(['dark', 'light']).optional(),
  sidebarCollapsed: z.boolean().optional(),
  defaultCurrency: z.enum(['USD', 'EUR', 'EGP', 'SAR', 'GBP']).optional(),
  defaultReminderDays: z.array(z.coerce.number().int().min(0).max(365)).max(12).optional(),
  exchangeRates: z
    .object({
      enabled: z.boolean().optional(),
      baseCurrency: z.enum(['USD', 'EUR', 'EGP', 'SAR', 'GBP']).optional(),
      ratesPerUSD: z
        .object({
          USD: z.coerce.number().positive().optional(),
          EUR: z.coerce.number().positive().optional(),
          EGP: z.coerce.number().positive().optional(),
          SAR: z.coerce.number().positive().optional(),
          GBP: z.coerce.number().positive().optional(),
        })
        .optional(),
    })
    .optional(),
});

function paramString(val: unknown): string {
  return typeof val === 'string' ? val : '';
}

export function createFinanceRouter(db: SubVaultDb, env: AppEnv): Router {
  const router = Router({ mergeParams: true });
  const requireAuth = createRequireAuth(db, env);

  router.get(
    '/payments',
    requireAuth,
    createRequirePermission(db, 'finance:read', { allowArchived: true }),
    async (req, res, next) => {
      try {
        const q = req.query;
        const data = await listPayments(db, req.workspace!.id, {
          currency: typeof q.currency === 'string' ? q.currency : undefined,
          subscriptionId: typeof q.subscriptionId === 'string' ? q.subscriptionId : undefined,
          status: typeof q.status === 'string' ? q.status : undefined,
          limit: typeof q.limit === 'string' ? Number(q.limit) : undefined,
        });
        res.status(200).json({ data });
      } catch (err) {
        next(err);
      }
    }
  );

  router.post(
    '/payments/:id/refund',
    requireAuth,
    createRequirePermission(db, 'finance:write'),
    async (req, res, next) => {
      try {
        const body = refundSchema.parse(req.body);
        const data = await refundPaymentRecord(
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

  router.get(
    '/renewal-events',
    requireAuth,
    createRequirePermission(db, 'subscriptions:read', { allowArchived: true }),
    async (req, res, next) => {
      try {
        const limit = typeof req.query.limit === 'string' ? Number(req.query.limit) : 200;
        const data = await listRenewalEvents(db, req.workspace!.id, limit);
        res.status(200).json({ data });
      } catch (err) {
        next(err);
      }
    }
  );

  router.get(
    '/finance/expected-expenses',
    requireAuth,
    createRequirePermission(db, 'finance:read', { allowArchived: true }),
    async (req, res, next) => {
      try {
        const q = req.query;
        const data = await listExpectedExpenses(db, req.workspace!.id, {
          from: typeof q.from === 'string' ? q.from : undefined,
          to: typeof q.to === 'string' ? q.to : undefined,
          status: typeof q.status === 'string' ? q.status : undefined,
        });
        res.status(200).json({ data });
      } catch (err) {
        next(err);
      }
    }
  );

  router.get(
    '/finance/actual-expenses',
    requireAuth,
    createRequirePermission(db, 'finance:read', { allowArchived: true }),
    async (req, res, next) => {
      try {
        const q = req.query;
        const data = await getActualExpensesSummary(db, req.workspace!.id, {
          from: typeof q.from === 'string' ? q.from : undefined,
          to: typeof q.to === 'string' ? q.to : undefined,
        });
        res.status(200).json({ data });
      } catch (err) {
        next(err);
      }
    }
  );

  router.get(
    '/finance/obligations',
    requireAuth,
    createRequirePermission(db, 'finance:read', { allowArchived: true }),
    async (req, res, next) => {
      try {
        const data = await listFinancialObligations(db, req.workspace!.id);
        res.status(200).json({ data });
      } catch (err) {
        next(err);
      }
    }
  );

  router.post(
    '/finance/obligations',
    requireAuth,
    createRequirePermission(db, 'finance:write'),
    async (req, res, next) => {
      try {
        const body = createObligationSchema.parse(req.body);
        const data = await createFinancialObligation(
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

  router.post(
    '/finance/obligations/:id/pay',
    requireAuth,
    createRequirePermission(db, 'finance:write'),
    async (req, res, next) => {
      try {
        const body = payObligationSchema.parse(req.body);
        const data = await payFinancialObligation(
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

  router.get(
    '/settings',
    requireAuth,
    createRequirePermission(db, 'workspace:read', { allowArchived: true }),
    async (req, res, next) => {
      try {
        const data = await getWorkspaceAppSettings(db, req.workspace!.id, req.auth!.userId);
        res.status(200).json({ data });
      } catch (err) {
        next(err);
      }
    }
  );

  router.patch(
    '/settings',
    requireAuth,
    createRequirePermission(db, 'workspace:read'),
    async (req, res, next) => {
      try {
        const body = updateSettingsSchema.parse(req.body);
        // Workspace-wide settings updates require workspace:manage_settings (personal preferences allowed for any member)
        const modifiesWorkspacePolicy =
          body.workspaceName !== undefined ||
          body.defaultCurrency !== undefined ||
          body.defaultReminderDays !== undefined ||
          body.exchangeRates !== undefined;

        if (
          modifiesWorkspacePolicy &&
          !req.workspace!.permissions.includes('workspace:manage_settings')
        ) {
          res.status(403).json({
            error: {
              code: 'FORBIDDEN',
              message: 'Missing required workspace permission: workspace:manage_settings',
            },
          });
          return;
        }

        const data = await updateWorkspaceAppSettings(
          db,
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

  router.get(
    '/exchange-rates/history',
    requireAuth,
    createRequirePermission(db, 'finance:read', { allowArchived: true }),
    async (req, res, next) => {
      try {
        const data = await listExchangeRateHistory(db, req.workspace!.id);
        res.status(200).json({ data });
      } catch (err) {
        next(err);
      }
    }
  );

  return router;
}
