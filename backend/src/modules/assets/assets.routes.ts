import { Router } from 'express';
import { z } from 'zod';
import type { AppEnv } from '../../config/env.js';
import type { SubVaultDb } from '../../db/index.js';
import { createRequireAuth, createRequirePermission } from '../../middleware/auth.js';
import { extractRequestMeta } from '../../shared/audit.js';
import { ISO_DATE_REGEX } from '../../shared/workspaceHelpers.js';
import {
  assignIpAddress,
  createAsset,
  linkAssetToSubscription,
  listAssetLifecycleEvents,
  listAssets,
  softDeleteAsset,
  unlinkAssetFromSubscription,
  type AssetType,
} from './assets.service.js';

const isoDate = z.string().regex(ISO_DATE_REGEX, 'Expected YYYY-MM-DD date format.');

const createAssetSchema = z.object({
  assetType: z.enum(['domain', 'server', 'ssl_certificate', 'other']),
  name: z.string().trim().min(1).max(180),
  status: z.enum(['active', 'expiring_soon', 'expired', 'decommissioned']).optional(),
  providerId: z.string().uuid().optional().nullable(),
  environment: z.string().trim().max(40).optional(),
  expirationDate: isoDate.optional().nullable(),
  autoRenewal: z.boolean().optional(),
  reminderDays: z.array(z.coerce.number().int().min(0).max(365)).max(12).optional(),
  notes: z.string().trim().max(4000).optional(),
  domain: z
    .object({
      domainName: z.string().trim().min(1).max(253),
      registrar: z.string().trim().min(1).max(140),
      registrationDate: isoDate.optional().nullable(),
      expirationDate: isoDate,
      dnsProvider: z.string().trim().max(140).optional(),
      nameservers: z.array(z.string().trim().min(1).max(255)).max(12).optional(),
      autoRenewal: z.boolean().optional(),
      whoisPrivacy: z.boolean().optional(),
      eppTransferLock: z.boolean().optional(),
    })
    .optional(),
  server: z
    .object({
      providerName: z.string().trim().max(140).optional(),
      hostname: z.string().trim().min(1).max(255),
      publicIp: z.string().trim().max(64).optional().nullable(),
      privateIp: z.string().trim().max(64).optional().nullable(),
      cpuCores: z.coerce.number().int().min(1).max(4096).optional().nullable(),
      ramGb: z.coerce.number().positive().optional().nullable(),
      storageGb: z.coerce.number().int().positive().optional().nullable(),
      specifications: z.string().trim().max(2000).optional(),
      operatingSystem: z.string().trim().max(140).optional(),
      location: z.string().trim().max(140).optional(),
      serviceExpiration: isoDate.optional().nullable(),
    })
    .optional(),
  ssl: z
    .object({
      domainAssetId: z.string().uuid().optional().nullable(),
      domainName: z.string().trim().min(1).max(253),
      sanDomains: z.array(z.string().trim().min(1).max(255)).max(50).optional(),
      issuer: z.string().trim().min(1).max(160),
      issueDate: isoDate,
      expirationDate: isoDate,
      autoRenewal: z.boolean().optional(),
      fingerprintSha256: z.string().trim().max(96).optional().nullable(),
    })
    .optional(),
  other: z
    .object({
      itemCategory: z.string().trim().min(1).max(100),
      identifier: z.string().trim().max(255).optional(),
      locationOrEndpoint: z.string().trim().max(255).optional(),
      expirationDate: isoDate.optional().nullable(),
      customAttributes: z.record(z.string(), z.unknown()).optional(),
    })
    .optional(),
});

const assignIpSchema = z.object({
  assetId: z.string().uuid().optional().nullable(),
  providerId: z.string().uuid().optional().nullable(),
  ipAddress: z.string().trim().min(3).max(64),
  ipVersion: z.union([z.literal(4), z.literal(6)]).default(4),
  cidrPrefix: z.coerce.number().int().min(0).max(128).optional().nullable(),
  assignmentType: z
    .enum(['public_static', 'private', 'floating', 'elastic', 'failover', 'vpn'])
    .optional(),
  ptrRecord: z.string().trim().max(255).optional(),
  isPrimary: z.boolean().optional(),
  notes: z.string().trim().max(2000).optional(),
});

const linkSubscriptionSchema = z.object({
  subscriptionId: z.string().uuid(),
  relationshipRole: z.string().trim().min(1).max(60).optional(),
});

function paramString(val: unknown): string {
  return typeof val === 'string' ? val : '';
}

export function createAssetsRouter(db: SubVaultDb, env: AppEnv): Router {
  const router = Router({ mergeParams: true });
  const requireAuth = createRequireAuth(db, env);

  router.get(
    '/',
    requireAuth,
    createRequirePermission(db, 'assets:read', { allowArchived: true }),
    async (req, res, next) => {
      try {
        const assetType =
          typeof req.query.assetType === 'string' ? (req.query.assetType as AssetType) : undefined;
        const providerId =
          typeof req.query.providerId === 'string' ? req.query.providerId : undefined;
        const data = await listAssets(db, req.workspace!.id, { assetType, providerId });
        res.status(200).json({ data });
      } catch (err) {
        next(err);
      }
    }
  );

  router.post(
    '/',
    requireAuth,
    createRequirePermission(db, 'assets:write'),
    async (req, res, next) => {
      try {
        const body = createAssetSchema.parse(req.body);
        const data = await createAsset(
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
    '/ips',
    requireAuth,
    createRequirePermission(db, 'assets:write'),
    async (req, res, next) => {
      try {
        const body = assignIpSchema.parse(req.body);
        const data = await assignIpAddress(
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
    '/:id/links',
    requireAuth,
    createRequirePermission(db, 'assets:write'),
    async (req, res, next) => {
      try {
        const body = linkSubscriptionSchema.parse(req.body);
        const data = await linkAssetToSubscription(
          db,
          req.workspace!.id,
          req.auth!.userId,
          paramString(req.params.id),
          body.subscriptionId,
          body.relationshipRole,
          extractRequestMeta(req)
        );
        res.status(201).json({ data });
      } catch (err) {
        next(err);
      }
    }
  );

  router.delete(
    '/:id/links/:subId',
    requireAuth,
    createRequirePermission(db, 'assets:write'),
    async (req, res, next) => {
      try {
        const data = await unlinkAssetFromSubscription(
          db,
          req.workspace!.id,
          req.auth!.userId,
          paramString(req.params.id),
          paramString(req.params.subId),
          extractRequestMeta(req)
        );
        res.status(200).json({ data });
      } catch (err) {
        next(err);
      }
    }
  );

  router.get(
    '/:id/events',
    requireAuth,
    createRequirePermission(db, 'assets:read', { allowArchived: true }),
    async (req, res, next) => {
      try {
        const data = await listAssetLifecycleEvents(
          db,
          req.workspace!.id,
          paramString(req.params.id)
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
    createRequirePermission(db, 'assets:delete'),
    async (req, res, next) => {
      try {
        const data = await softDeleteAsset(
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
