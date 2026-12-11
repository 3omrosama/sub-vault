import { Router } from 'express';
import { z } from 'zod';
import type { AppEnv } from '../../config/env.js';
import type { SubVaultDb } from '../../db/index.js';
import { createRequireAuth, createRequirePermission } from '../../middleware/auth.js';
import { INVITABLE_WORKSPACE_ROLES, WORKSPACE_ROLES } from '../../rbac/permissions.js';
import { extractRequestMeta } from '../../shared/audit.js';
import { badRequest } from '../../shared/errors.js';
import { listUserWorkspaces } from '../auth/auth.service.js';
import {
  acceptWorkspaceInvitation,
  archiveWorkspace,
  createCompanyWorkspace,
  createWorkspaceInvitation,
  listWorkspaceMembers,
  queryWorkspaceAuditLogs,
  removeWorkspaceMember,
  switchActiveWorkspace,
  updateMemberRole,
  updateWorkspaceDetails,
} from './workspaces.service.js';

const createWorkspaceSchema = z.object({
  name: z.string().trim().min(2).max(120),
  slug: z
    .string()
    .trim()
    .regex(/^[a-z0-9-]+$/, 'Slug must contain only lowercase letters, digits, and hyphens.')
    .min(3)
    .max(80)
    .optional(),
  organizationId: z.string().uuid().optional(),
  defaultCurrency: z.enum(['USD', 'EUR', 'EGP', 'SAR', 'GBP']).optional(),
});

const updateWorkspaceSchema = z.object({
  name: z.string().trim().min(2).max(120).optional(),
  slug: z
    .string()
    .trim()
    .regex(/^[a-z0-9-]+$/, 'Slug must contain only lowercase letters, digits, and hyphens.')
    .min(3)
    .max(80)
    .optional(),
});

const inviteSchema = z.object({
  email: z.string().email().max(255),
  role: z.enum(INVITABLE_WORKSPACE_ROLES),
  expiresInDays: z.coerce.number().int().min(1).max(30).optional(),
});

const updateMemberRoleSchema = z.object({
  role: z.enum(WORKSPACE_ROLES),
});

const auditQuerySchema = z.object({
  entityType: z.string().max(50).optional(),
  action: z.string().max(80).optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(25),
});

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function createWorkspacesRouter(db: SubVaultDb, env: AppEnv): Router {
  const router = Router();
  const requireAuth = createRequireAuth(db, env);

  router.get('/', requireAuth, async (req, res, next) => {
    try {
      const data = await listUserWorkspaces(db, req.auth!.userId);
      res.status(200).json({ data });
    } catch (err) {
      next(err);
    }
  });

  router.post('/', requireAuth, async (req, res, next) => {
    try {
      const body = createWorkspaceSchema.parse(req.body);
      const data = await createCompanyWorkspace(db, req.auth!.userId, body, extractRequestMeta(req));
      res.status(201).json({ data });
    } catch (err) {
      next(err);
    }
  });

  router.get(
    '/:wid',
    requireAuth,
    createRequirePermission(db, 'workspace:read', { allowArchived: true }),
    (req, res) => {
      res.status(200).json({ data: req.workspace });
    }
  );

  router.post(
    '/:wid/switch',
    requireAuth,
    createRequirePermission(db, 'workspace:read'),
    async (req, res, next) => {
      try {
        const data = await switchActiveWorkspace(
          db,
          req.auth!.userId,
          req.auth!.sessionId,
          req.workspace!.id
        );
        res.status(200).json({ data });
      } catch (err) {
        next(err);
      }
    }
  );

  router.patch(
    '/:wid',
    requireAuth,
    createRequirePermission(db, 'workspace:manage_settings'),
    async (req, res, next) => {
      try {
        const body = updateWorkspaceSchema.parse(req.body);
        const data = await updateWorkspaceDetails(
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

  router.post(
    '/:wid/archive',
    requireAuth,
    createRequirePermission(db, 'workspace:owner_ops'),
    async (req, res, next) => {
      try {
        const data = await archiveWorkspace(
          db,
          req.workspace!.id,
          req.auth!.userId,
          extractRequestMeta(req)
        );
        res.status(200).json({ data });
      } catch (err) {
        next(err);
      }
    }
  );

  router.get(
    '/:wid/members',
    requireAuth,
    createRequirePermission(db, 'workspace:read'),
    async (req, res, next) => {
      try {
        const data = await listWorkspaceMembers(db, req.workspace!.id);
        res.status(200).json({ data });
      } catch (err) {
        next(err);
      }
    }
  );

  router.post(
    '/:wid/invitations',
    requireAuth,
    createRequirePermission(db, 'workspace:manage_members'),
    async (req, res, next) => {
      try {
        const body = inviteSchema.parse(req.body);
        const data = await createWorkspaceInvitation(
          db,
          req.workspace!.id,
          req.auth!.userId,
          req.workspace!.role,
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
    '/:wid/members/:userId',
    requireAuth,
    createRequirePermission(db, 'workspace:manage_members'),
    async (req, res, next) => {
      try {
        const targetUserId = typeof req.params.userId === 'string' ? req.params.userId : '';
        if (!UUID_REGEX.test(targetUserId)) {
          throw badRequest('INVALID_USER_ID', 'Invalid target user identifier.');
        }
        const body = updateMemberRoleSchema.parse(req.body);
        const data = await updateMemberRole(
          db,
          req.workspace!.id,
          req.auth!.userId,
          req.workspace!.role,
          targetUserId,
          body.role,
          extractRequestMeta(req)
        );
        res.status(200).json({ data });
      } catch (err) {
        next(err);
      }
    }
  );

  router.delete(
    '/:wid/members/:userId',
    requireAuth,
    createRequirePermission(db, 'workspace:manage_members'),
    async (req, res, next) => {
      try {
        const targetUserId = typeof req.params.userId === 'string' ? req.params.userId : '';
        if (!UUID_REGEX.test(targetUserId)) {
          throw badRequest('INVALID_USER_ID', 'Invalid target user identifier.');
        }
        const data = await removeWorkspaceMember(
          db,
          req.workspace!.id,
          req.auth!.userId,
          req.workspace!.role,
          targetUserId,
          extractRequestMeta(req)
        );
        res.status(200).json({ data });
      } catch (err) {
        next(err);
      }
    }
  );

  router.get(
    '/:wid/audit-logs',
    requireAuth,
    createRequirePermission(db, 'audit:read', { allowArchived: true }),
    async (req, res, next) => {
      try {
        const query = auditQuerySchema.parse(req.query);
        const result = await queryWorkspaceAuditLogs(
          db,
          req.workspace!.id,
          req.workspace!.role,
          query
        );
        res.status(200).json(result);
      } catch (err) {
        next(err);
      }
    }
  );

  return router;
}

export function createInvitationsRouter(db: SubVaultDb, env: AppEnv): Router {
  const router = Router();
  const requireAuth = createRequireAuth(db, env);

  router.post('/:token/accept', requireAuth, async (req, res, next) => {
    try {
      const token = typeof req.params.token === 'string' ? req.params.token.trim() : '';
      if (token.length < 16) {
        throw badRequest('INVALID_INVITATION_TOKEN', 'Invalid invitation token.');
      }
      const data = await acceptWorkspaceInvitation(
        db,
        token,
        req.auth!.userId,
        req.auth!.email,
        extractRequestMeta(req)
      );
      res.status(200).json({ data });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
