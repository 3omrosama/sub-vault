export type WorkspaceRole = 'owner' | 'admin' | 'finance' | 'member' | 'viewer';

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

/**
 * Authoritative Single-Source-of-Truth RBAC Role-Permission Matrix.
 * Must stay 1:1 aligned with every API endpoint guard across all phases.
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
  member: [
    'workspace:read',
    'subscriptions:read',
    'subscriptions:write',
    'assets:read',
    'assets:write',
    'catalog:read',
    'providers:write',
    'finance:read',
  ],
  viewer: [
    'workspace:read',
    'subscriptions:read',
    'assets:read',
    'catalog:read',
    'finance:read',
  ],
};

const ROLE_PERMISSION_SETS: Record<WorkspaceRole, ReadonlySet<Permission>> = {
  owner: new Set(ROLE_PERMISSIONS.owner),
  admin: new Set(ROLE_PERMISSIONS.admin),
  finance: new Set(ROLE_PERMISSIONS.finance),
  member: new Set(ROLE_PERMISSIONS.member),
  viewer: new Set(ROLE_PERMISSIONS.viewer),
};

export function hasPermission(role: WorkspaceRole, permission: Permission): boolean {
  return ROLE_PERMISSION_SETS[role].has(permission);
}

export function getRolePermissions(role: WorkspaceRole): Permission[] {
  return [...ROLE_PERMISSIONS[role]];
}

/**
 * Governance rules for member role changes and removals:
 * - Only `owner` can modify an existing `owner`/`admin`, promote to `admin`/`owner`, or transfer ownership.
 * - `admin` can invite, modify, or remove `finance`, `member`, and `viewer`.
 */
export function requiresOwnerPrivilegeForMemberAction(
  currentTargetRole: WorkspaceRole,
  newTargetRole?: WorkspaceRole
): boolean {
  if (currentTargetRole === 'owner' || currentTargetRole === 'admin') {
    return true;
  }
  if (newTargetRole === 'owner' || newTargetRole === 'admin') {
    return true;
  }
  return false;
}
