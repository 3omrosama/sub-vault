import { Router } from 'express';
import { z } from 'zod';
import type { AppEnv } from '../../config/env.js';
import type { SubVaultDb } from '../../db/index.js';
import { createRequireAuth, createRequireSuperAdmin } from '../../middleware/auth.js';
import { INVITABLE_WORKSPACE_ROLES, WORKSPACE_ROLES } from '../../rbac/permissions.js';
import { extractRequestMeta } from '../../shared/audit.js';
import { badRequest } from '../../shared/errors.js';
import {
  createAdminInvitation,
  getAdminRolePermissionMatrix,
  getAdminSystemSettings,
  getAdminUserDetail,
  listAdminInvitations,
  listAdminUsers,
  listAdminWorkspaces,
  revokeAdminInvitation,
  updateAdminSystemSettings,
  updateAdminUser,
} from './admin.service.js';

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const updateSystemSettingsSchema = z
  .object({
    publicRegistrationEnabled: z.boolean(),
  })
  .strict();

const listUsersQuerySchema = z.object({
  q: z.string().trim().max(120).optional(),
  role: z.enum(['all', 'super_admin', 'user']).default('all'),
  status: z.enum(['all', 'active', 'inactive']).default('all'),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
});

const workspaceMembershipUpdateSchema = z
  .object({
    workspaceId: z.string().uuid(),
    role: z.enum(WORKSPACE_ROLES),
  })
  .strict();

const setSingleWorkspaceRoleSchema = z
  .object({
    role: z.enum(WORKSPACE_ROLES),
    reason: z.string().trim().max(240).optional(),
  })
  .strict();

const updateUserSchema = z
  .object({
    fullName: z.string().trim().min(2).max(120).optional(),
    isActive: z.boolean().optional(),
    platformRole: z.enum(['super_admin', 'user']).optional(),
    workspaceMemberships: z.array(workspaceMembershipUpdateSchema).max(50).optional(),
    removeWorkspaceIds: z.array(z.string().uuid()).max(50).optional(),
    reason: z.string().trim().max(240).optional(),
  })
  .strict()
  .refine(
    (data) =>
      data.fullName !== undefined ||
      data.isActive !== undefined ||
      data.platformRole !== undefined ||
      (data.workspaceMemberships !== undefined && data.workspaceMemberships.length > 0) ||
      (data.removeWorkspaceIds !== undefined && data.removeWorkspaceIds.length > 0),
    {
      message:
        'At least one updatable field (fullName, isActive, platformRole, workspaceMemberships, removeWorkspaceIds) is required.',
    }
  );

const listInvitationsQuerySchema = z.object({
  q: z.string().trim().max(120).optional(),
  status: z.enum(['all', 'pending', 'accepted', 'expired', 'revoked']).default('all'),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
});

const createInvitationSchema = z
  .object({
    email: z.string().trim().email().max(255),
    platformRole: z.enum(['super_admin', 'user']).default('user'),
    workspaceId: z.string().uuid().nullable().optional(),
    workspaceRole: z.enum(INVITABLE_WORKSPACE_ROLES).nullable().optional(),
    expiresInDays: z.coerce.number().int().min(1).max(30).default(7),
  })
  .strict();

export function createAdminRouter(db: SubVaultDb, env: AppEnv): Router {
  const router = Router();
  const requireAuth = createRequireAuth(db, env);
  const requireSuperAdmin = createRequireSuperAdmin();

  // Enforce authenticated, active, email-verified Super Administrator on every route
  router.use(requireAuth, requireSuperAdmin);

  // System Settings (Public Registration Control)
  router.get('/settings', async (_req, res, next) => {
    try {
      const settings = await getAdminSystemSettings(db, env);
      res.status(200).json(settings);
    } catch (err) {
      next(err);
    }
  });

  router.patch('/settings', async (req, res, next) => {
    try {
      const body = updateSystemSettingsSchema.parse(req.body);
      const updated = await updateAdminSystemSettings(
        db,
        env,
        req.auth!.userId,
        body,
        extractRequestMeta(req)
      );
      res.status(200).json(updated);
    } catch (err) {
      next(err);
    }
  });

  // Authoritative RBAC role-permission matrix
  router.get('/rbac', (_req, res) => {
    res.status(200).json({
      permissionModel: 'role_derived',
      workspaceRoles: WORKSPACE_ROLES,
      rolePermissions: getAdminRolePermissionMatrix(),
      platformRoles: ['super_admin', 'user'],
    });
  });

  // Workspaces lookup + role-derived permission matrix for Super Admin access management
  router.get('/workspaces', async (_req, res, next) => {
    try {
      const items = await listAdminWorkspaces(db);
      res.status(200).json({
        items,
        permissionModel: 'role_derived',
        rolePermissions: getAdminRolePermissionMatrix(),
      });
    } catch (err) {
      next(err);
    }
  });

  // Users Management
  router.get('/users', async (req, res, next) => {
    try {
      const query = listUsersQuerySchema.parse(req.query);
      const result = await listAdminUsers(db, query);
      res.status(200).json(result);
    } catch (err) {
      next(err);
    }
  });

  router.get('/users/:userId', async (req, res, next) => {
    try {
      const userId = typeof req.params.userId === 'string' ? req.params.userId : '';
      if (!UUID_REGEX.test(userId)) {
        throw badRequest('INVALID_USER_ID', 'Invalid user ID format.');
      }
      const user = await getAdminUserDetail(db, userId);
      res.status(200).json({ user });
    } catch (err) {
      next(err);
    }
  });

  router.patch('/users/:userId', async (req, res, next) => {
    try {
      const userId = typeof req.params.userId === 'string' ? req.params.userId : '';
      if (!UUID_REGEX.test(userId)) {
        throw badRequest('INVALID_USER_ID', 'Invalid user ID format.');
      }
      const body = updateUserSchema.parse(req.body);
      const result = await updateAdminUser(
        db,
        req.auth!.userId,
        req.auth!.sessionId,
        userId,
        body,
        extractRequestMeta(req)
      );
      res.status(200).json(result);
    } catch (err) {
      next(err);
    }
  });

  router.put('/users/:userId/workspaces/:workspaceId', async (req, res, next) => {
    try {
      const userId = typeof req.params.userId === 'string' ? req.params.userId : '';
      const workspaceId = typeof req.params.workspaceId === 'string' ? req.params.workspaceId : '';
      if (!UUID_REGEX.test(userId)) {
        throw badRequest('INVALID_USER_ID', 'Invalid user ID format.');
      }
      if (!UUID_REGEX.test(workspaceId)) {
        throw badRequest('INVALID_WORKSPACE_ID', 'Invalid workspace ID format.');
      }
      const body = setSingleWorkspaceRoleSchema.parse(req.body);
      const result = await updateAdminUser(
        db,
        req.auth!.userId,
        req.auth!.sessionId,
        userId,
        {
          workspaceMemberships: [{ workspaceId, role: body.role }],
          reason: body.reason,
        },
        extractRequestMeta(req)
      );
      res.status(200).json(result);
    } catch (err) {
      next(err);
    }
  });

  router.delete('/users/:userId/workspaces/:workspaceId', async (req, res, next) => {
    try {
      const userId = typeof req.params.userId === 'string' ? req.params.userId : '';
      const workspaceId = typeof req.params.workspaceId === 'string' ? req.params.workspaceId : '';
      if (!UUID_REGEX.test(userId)) {
        throw badRequest('INVALID_USER_ID', 'Invalid user ID format.');
      }
      if (!UUID_REGEX.test(workspaceId)) {
        throw badRequest('INVALID_WORKSPACE_ID', 'Invalid workspace ID format.');
      }
      const result = await updateAdminUser(
        db,
        req.auth!.userId,
        req.auth!.sessionId,
        userId,
        {
          removeWorkspaceIds: [workspaceId],
        },
        extractRequestMeta(req)
      );
      res.status(200).json(result);
    } catch (err) {
      next(err);
    }
  });

  // Invitations Management
  router.get('/invitations', async (req, res, next) => {
    try {
      const query = listInvitationsQuerySchema.parse(req.query);
      const result = await listAdminInvitations(db, query);
      res.status(200).json(result);
    } catch (err) {
      next(err);
    }
  });

  router.post('/invitations', async (req, res, next) => {
    try {
      const body = createInvitationSchema.parse(req.body);
      const result = await createAdminInvitation(
        db,
        env,
        req.auth!.userId,
        body,
        extractRequestMeta(req)
      );
      res.status(201).json(result);
    } catch (err) {
      next(err);
    }
  });

  router.post('/invitations/:invitationId/revoke', async (req, res, next) => {
    try {
      const invitationId =
        typeof req.params.invitationId === 'string' ? req.params.invitationId : '';
      if (!UUID_REGEX.test(invitationId)) {
        throw badRequest('INVALID_INVITATION_ID', 'Invalid invitation ID format.');
      }
      const result = await revokeAdminInvitation(
        db,
        req.auth!.userId,
        invitationId,
        extractRequestMeta(req)
      );
      res.status(200).json(result);
    } catch (err) {
      next(err);
    }
  });

  return router;
}
