import type { NextFunction, Request, Response } from 'express';
import { describe, expect, it, vi } from 'vitest';
import type { SubVaultDb } from '../db/index.js';
import { workspaceRoleEnum } from '../db/schema/enums.js';
import { createRequirePermission } from '../middleware/auth.js';
import {
  getRolePermissions,
  hasPermission,
  INVITABLE_WORKSPACE_ROLES,
  isWorkspaceRole,
  requiresOwnerPrivilegeForMemberAction,
  ROLE_PERMISSIONS,
  WORKSPACE_ROLES,
  type Permission,
  type WorkspaceRole,
} from '../rbac/permissions.js';
import { AppError } from '../shared/errors.js';

const EXPECTED_EDITOR_PERMISSIONS: readonly Permission[] = [
  'workspace:read',
  'subscriptions:read',
  'subscriptions:write',
  'assets:read',
  'assets:write',
  'catalog:read',
  'providers:write',
  'finance:read',
];

const DENIED_EDITOR_PERMISSIONS: readonly Permission[] = [
  'workspace:manage_members',
  'workspace:manage_settings',
  'workspace:owner_ops',
  'subscriptions:delete',
  'assets:delete',
  'providers:delete',
  'categories:manage',
  'payment_methods:manage',
  'finance:write',
  'secrets:read_meta',
  'secrets:write',
  'secrets:reveal',
  'secrets:rotate_kek',
  'audit:read',
];

function createFakeMembershipDb(membershipRow: Record<string, unknown> | undefined): SubVaultDb {
  const limit = vi.fn(async () => (membershipRow ? [membershipRow] : []));
  const where = vi.fn(() => ({ limit }));
  const innerJoin = vi.fn(() => ({ where }));
  const from = vi.fn(() => ({ innerJoin }));
  const select = vi.fn(() => ({ from }));
  return { select } as unknown as SubVaultDb;
}

describe('RBAC Permissions — Editor Compatibility, Enum Sync & Fail-Closed Protection', () => {
  it('keeps PostgreSQL workspace_role enum 1:1 synchronized with RBAC WORKSPACE_ROLES', () => {
    const dbEnumRoles = [...workspaceRoleEnum.enumValues];
    expect(new Set(WORKSPACE_ROLES)).toEqual(new Set(dbEnumRoles));
    expect(WORKSPACE_ROLES).toHaveLength(dbEnumRoles.length);

    expect(WORKSPACE_ROLES).toContain('editor');
    expect(INVITABLE_WORKSPACE_ROLES).toContain('editor');
    expect(INVITABLE_WORKSPACE_ROLES).not.toContain('owner');
    expect(new Set(INVITABLE_WORKSPACE_ROLES)).toEqual(
      new Set(WORKSPACE_ROLES.filter((role) => role !== 'owner'))
    );

    for (const role of dbEnumRoles) {
      expect(isWorkspaceRole(role)).toBe(true);
      expect(Array.isArray(ROLE_PERMISSIONS[role])).toBe(true);
      expect(getRolePermissions(role).length).toBeGreaterThan(0);
    }
  });

  it('enforces Option A least-privilege baseline for editor (identical 8 permissions as member)', () => {
    const editorPermissions = getRolePermissions('editor');
    const memberPermissions = getRolePermissions('member');

    expect(editorPermissions).toEqual(EXPECTED_EDITOR_PERMISSIONS);
    expect(editorPermissions).toEqual(memberPermissions);
    expect(editorPermissions).toHaveLength(8);

    // Every granted permission succeeds
    for (const perm of EXPECTED_EDITOR_PERMISSIONS) {
      expect(hasPermission('editor', perm)).toBe(true);
    }

    // Every admin, owner, delete, taxonomy, finance-write, secrets, and audit permission is denied
    for (const perm of DENIED_EDITOR_PERMISSIONS) {
      expect(hasPermission('editor', perm)).toBe(false);
    }

    // Sanity check: granted + denied covers all 22 permissions defined for owner
    expect(EXPECTED_EDITOR_PERMISSIONS.length + DENIED_EDITOR_PERMISSIONS.length).toBe(
      getRolePermissions('owner').length
    );

    // Defensive copy: mutating returned array cannot mutate ROLE_PERMISSIONS
    editorPermissions.push('workspace:owner_ops');
    expect(hasPermission('editor', 'workspace:owner_ops')).toBe(false);
    expect(getRolePermissions('editor')).toHaveLength(8);
  });

  it('fails closed without throwing on unknown, nullish, or prototype-key role values', () => {
    const invalidRoles: unknown[] = [
      'unknown_role',
      '',
      'EDITOR',
      'super_admin',
      'company_admin',
      '__proto__',
      'constructor',
      'toString',
      'hasOwnProperty',
      'valueOf',
      undefined,
      null,
      123,
      {},
    ];

    for (const invalidRole of invalidRoles) {
      expect(isWorkspaceRole(invalidRole)).toBe(false);
      expect(() =>
        hasPermission(invalidRole as WorkspaceRole, 'workspace:read')
      ).not.toThrow();
      expect(hasPermission(invalidRole as WorkspaceRole, 'workspace:read')).toBe(false);
      expect(() =>
        hasPermission(invalidRole as WorkspaceRole, 'workspace:owner_ops')
      ).not.toThrow();
      expect(hasPermission(invalidRole as WorkspaceRole, 'workspace:owner_ops')).toBe(false);
      expect(() => getRolePermissions(invalidRole as WorkspaceRole)).not.toThrow();
      expect(getRolePermissions(invalidRole as WorkspaceRole)).toEqual([]);
    }
  });

  it('applies correct member governance rules for editor and unknown roles', () => {
    // Admin may manage editor/viewer/member/finance transitions
    expect(requiresOwnerPrivilegeForMemberAction('editor')).toBe(false);
    expect(requiresOwnerPrivilegeForMemberAction('editor', 'viewer')).toBe(false);
    expect(requiresOwnerPrivilegeForMemberAction('editor', 'member')).toBe(false);
    expect(requiresOwnerPrivilegeForMemberAction('viewer', 'editor')).toBe(false);

    // Only owner may promote editor to admin/owner or demote admin/owner to editor
    expect(requiresOwnerPrivilegeForMemberAction('editor', 'admin')).toBe(true);
    expect(requiresOwnerPrivilegeForMemberAction('editor', 'owner')).toBe(true);
    expect(requiresOwnerPrivilegeForMemberAction('admin', 'editor')).toBe(true);
    expect(requiresOwnerPrivilegeForMemberAction('owner', 'editor')).toBe(true);

    // Unknown roles fail closed (require owner privilege)
    expect(requiresOwnerPrivilegeForMemberAction('unknown_role')).toBe(true);
    expect(requiresOwnerPrivilegeForMemberAction('editor', 'unknown_role')).toBe(true);
  });

  it('authorizes editor cleanly and fails closed on unknown roles inside createRequirePermission middleware', async () => {
    const workspaceId = '11111111-1111-4111-8111-111111111111';
    const baseMembership = {
      id: workspaceId,
      name: 'Staging Ops',
      slug: 'staging-ops',
      type: 'company' as const,
      archivedAt: null,
    };

    const runMiddleware = async (role: string, permission: Permission) => {
      const db = createFakeMembershipDb({ ...baseMembership, role });
      const middleware = createRequirePermission(db, permission);
      const req = {
        auth: {
          userId: '22222222-2222-4222-8222-222222222222',
          sessionId: '33333333-3333-4333-8333-333333333333',
          email: 'editor@subvault.test',
          fullName: 'Workspace Editor',
          lastReauthAt: null,
          activeWorkspaceId: workspaceId,
        },
        params: { wid: workspaceId },
      } as unknown as Request;
      const res = {} as Response;
      let capturedErr: unknown;
      const next: NextFunction = (err?: unknown) => {
        capturedErr = err;
      };

      await middleware(req, res, next);
      return { req, err: capturedErr };
    };

    // Allowed operational permission -> hydrates req.workspace cleanly
    const allowedRes = await runMiddleware('editor', 'subscriptions:write');
    expect(allowedRes.err).toBeUndefined();
    expect(allowedRes.req.workspace?.role).toBe('editor');
    expect(allowedRes.req.workspace?.permissions).toEqual(EXPECTED_EDITOR_PERMISSIONS);

    // Denied privileged permission -> clean 403 AppError (never throws)
    for (const deniedPerm of [
      'workspace:manage_settings',
      'workspace:manage_members',
      'workspace:owner_ops',
      'subscriptions:delete',
      'finance:write',
      'audit:read',
      'secrets:reveal',
    ] as const) {
      const deniedRes = await runMiddleware('editor', deniedPerm);
      expect(deniedRes.err).toBeInstanceOf(AppError);
      expect(deniedRes.err).toMatchObject({ statusCode: 403, code: 'FORBIDDEN' });
      expect(deniedRes.req.workspace).toBeUndefined();
    }

    // Unknown or prototype role strings from DB -> clean 403 AppError, never 500 crash
    for (const badRole of ['unrecognized_role', '__proto__', 'constructor', '']) {
      const unknownRes = await runMiddleware(badRole, 'workspace:read');
      expect(unknownRes.err).toBeInstanceOf(AppError);
      expect(unknownRes.err).toMatchObject({ statusCode: 403, code: 'FORBIDDEN' });
      expect(unknownRes.req.workspace).toBeUndefined();
    }
  });
});
