import type { workspaceRoleEnum } from '../db/schema/enums.js';

export const WORKSPACE_ROLES = [
  'owner',
  'admin',
  'editor',
  'finance',
  'member',
  'viewer',
] as const;

export const INVITABLE_WORKSPACE_ROLES = [
  'admin',
  'editor',
  'finance',
  'member',
  'viewer',
] as const;

export type WorkspaceRole = (typeof WORKSPACE_ROLES)[number];

type SchemaWorkspaceRole = (typeof workspaceRoleEnum.enumValues)[number];
type WorkspaceRoleEnumSyncCheck =
  Exclude<WorkspaceRole, SchemaWorkspaceRole> extends never
    ? Exclude<SchemaWorkspaceRole, WorkspaceRole> extends never
      ? true
      : never
    : never;

// Compile-time guard: fails `tsc` if PostgreSQL `workspace_role` enum and RBAC `WORKSPACE_ROLES` diverge.
const _WORKSPACE_ROLE_ENUM_IN_SYNC: WorkspaceRoleEnumSyncCheck = true;
void _WORKSPACE_ROLE_ENUM_IN_SYNC;

export type Permission =
  | 'workspace:read'
  | 'workspace:manage_members'
  | 'workspace:manage_settings'
  | 'workspace:owner_ops'
  | 'subscriptions:read'
  | 'subscriptions:write'
  | 'subscriptions:delete'
  | 'assets:read'
  | 'assets:write'
  | 'assets:delete'
  | 'catalog:read'
  | 'providers:write'
  | 'providers:delete'
  | 'categories:manage'
  | 'payment_methods:manage'
  | 'finance:read'
  | 'finance:write'
  | 'secrets:read_meta'
  | 'secrets:write'
  | 'secrets:reveal'
  | 'secrets:rotate_kek'
  | 'audit:read';

const ALL_PERMISSIONS: readonly Permission[] = [
  'workspace:read',
  'workspace:manage_members',
  'workspace:manage_settings',
  'workspace:owner_ops',
  'subscriptions:read',
  'subscriptions:write',
  'subscriptions:delete',
  'assets:read',
  'assets:write',
  'assets:delete',
  'catalog:read',
  'providers:write',
  'providers:delete',
  'categories:manage',
  'payment_methods:manage',
  'finance:read',
  'finance:write',
  'secrets:read_meta',
  'secrets:write',
  'secrets:reveal',
  'secrets:rotate_kek',
  'audit:read',
];

const OPERATIONAL_EDITOR_PERMISSIONS: readonly Permission[] = [
  'workspace:read',
  'subscriptions:read',
  'subscriptions:write',
  'assets:read',
  'assets:write',
  'catalog:read',
  'providers:write',
  'finance:read',
];

/**
 * Authoritative Single-Source-of-Truth RBAC Role-Permission Matrix.
 * Must stay 1:1 aligned with every API endpoint guard across all phases.
 *
 * Initial least-privilege baseline (Option A): `editor` receives the same 8
 * operational read/write permissions as `member`, with no admin, settings/SMTP,
 * member-management, financial-ledger, secrets-vault, audit, or delete privileges.
 */
export const ROLE_PERMISSIONS: Record<WorkspaceRole, readonly Permission[]> = {
  owner: ALL_PERMISSIONS,
  admin: [
    'workspace:read',
    'workspace:manage_members',
    'workspace:manage_settings',
    'subscriptions:read',
    'subscriptions:write',
    'subscriptions:delete',
    'assets:read',
    'assets:write',
    'assets:delete',
    'catalog:read',
    'providers:write',
    'providers:delete',
    'categories:manage',
    'payment_methods:manage',
    'finance:read',
    'finance:write',
    'secrets:read_meta',
    'secrets:write',
    'secrets:reveal',
    'audit:read',
  ],
  editor: OPERATIONAL_EDITOR_PERMISSIONS,
  finance: [
    'workspace:read',
    'subscriptions:read',
    'assets:read',
    'catalog:read',
    'payment_methods:manage',
    'finance:read',
    'finance:write',
    'audit:read',
  ],
  member: OPERATIONAL_EDITOR_PERMISSIONS,
  viewer: [
    'workspace:read',
    'subscriptions:read',
    'assets:read',
    'catalog:read',
    'finance:read',
  ],
};

const WORKSPACE_ROLE_SET: ReadonlySet<string> = new Set(WORKSPACE_ROLES);

const ROLE_PERMISSION_SETS: ReadonlyMap<WorkspaceRole, ReadonlySet<Permission>> = new Map(
  WORKSPACE_ROLES.map((role) => [role, new Set(ROLE_PERMISSIONS[role])])
);

export function isWorkspaceRole(role: unknown): role is WorkspaceRole {
  return typeof role === 'string' && WORKSPACE_ROLE_SET.has(role);
}

/**
 * Fail-closed permission check. Unknown, nullish, or non-role values safely return `false`
 * without throwing at runtime.
 */
export function hasPermission(
  role: WorkspaceRole | string | null | undefined,
  permission: Permission
): boolean {
  if (!isWorkspaceRole(role)) {
    return false;
  }
  return ROLE_PERMISSION_SETS.get(role)?.has(permission) ?? false;
}

/**
 * Fail-closed permission list lookup. Unknown or nullish roles safely return `[]`
 * without throwing at runtime.
 */
export function getRolePermissions(
  role: WorkspaceRole | string | null | undefined
): Permission[] {
  if (!isWorkspaceRole(role)) {
    return [];
  }
  return [...ROLE_PERMISSIONS[role]];
}

/**
 * Governance rules for member role changes and removals:
 * - Only `owner` can modify an existing `owner`/`admin`, promote to `admin`/`owner`, or transfer ownership.
 * - `admin` can invite, modify, or remove `editor`, `finance`, `member`, and `viewer`.
 * - Unknown role values fail closed and require owner privilege.
 */
export function requiresOwnerPrivilegeForMemberAction(
  currentTargetRole: WorkspaceRole | string,
  newTargetRole?: WorkspaceRole | string
): boolean {
  if (!isWorkspaceRole(currentTargetRole)) {
    return true;
  }
  if (newTargetRole !== undefined && !isWorkspaceRole(newTargetRole)) {
    return true;
  }
  if (currentTargetRole === 'owner' || currentTargetRole === 'admin') {
    return true;
  }
  if (newTargetRole === 'owner' || newTargetRole === 'admin') {
    return true;
  }
  return false;
}
