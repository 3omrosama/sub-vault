import { sql } from 'drizzle-orm';
import {
  type AnyPgColumn,
  boolean,
  char,
  check,
  index,
  inet,
  pgTable,
  smallint,
  text,
  timestamp,
  uniqueIndex,
  uuid,
  varchar,
} from 'drizzle-orm/pg-core';
import { citext } from './customTypes.js';
import { workspaceRoleEnum, workspaceTypeEnum } from './enums.js';

export const organizations = pgTable(
  'organizations',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    name: varchar('name', { length: 160 }).notNull(),
    slug: varchar('slug', { length: 80 }).notNull().unique(),
    billingEmail: citext('billing_email'),
    status: varchar('status', { length: 24 }).notNull().default('active'),
    suspendedAt: timestamp('suspended_at', { withTimezone: true }),
    notes: text('notes').notNull().default(''),
    createdBy: uuid('created_by')
      .notNull()
      .references((): AnyPgColumn => users.id, { onDelete: 'restrict' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check('chk_organizations_status', sql`${t.status} IN ('active', 'suspended')`),
    index('idx_organizations_status').on(t.status),
  ]
);

export const users = pgTable(
  'users',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    email: citext('email').notNull().unique(),
    passwordHash: text('password_hash').notNull(),
    fullName: varchar('full_name', { length: 120 }).notNull(),
    avatarUrl: text('avatar_url'),
    preferredLanguage: varchar('preferred_language', { length: 5 }).notNull().default('en'),
    preferredTheme: varchar('preferred_theme', { length: 10 }).notNull().default('dark'),
    sidebarCollapsed: boolean('sidebar_collapsed').notNull().default(false),
    isActive: boolean('is_active').notNull().default(true),
    platformRole: varchar('platform_role', { length: 24 }).notNull().default('user'),
    organizationId: uuid('organization_id').references((): AnyPgColumn => organizations.id, {
      onDelete: 'set null',
    }),
    companyRole: varchar('company_role', { length: 24 }).notNull().default('member'),
    suspendedAt: timestamp('suspended_at', { withTimezone: true }),
    emailVerifiedAt: timestamp('email_verified_at', { withTimezone: true }),
    lastLoginAt: timestamp('last_login_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check('chk_users_preferred_language', sql`${t.preferredLanguage} IN ('en', 'ar')`),
    check('chk_users_preferred_theme', sql`${t.preferredTheme} IN ('dark', 'light')`),
    check('chk_users_platform_role', sql`${t.platformRole} IN ('super_admin', 'user')`),
    check('chk_users_company_role', sql`${t.companyRole} IN ('company_admin', 'member')`),
    index('idx_users_organization').on(t.organizationId),
    index('idx_users_platform_role')
      .on(t.platformRole)
      .where(sql`${t.platformRole} = 'super_admin'`),
  ]
);

export const workspaces = pgTable(
  'workspaces',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    organizationId: uuid('organization_id').references(() => organizations.id, {
      onDelete: 'set null',
    }),
    name: varchar('name', { length: 120 }).notNull(),
    slug: varchar('slug', { length: 80 }).notNull().unique(),
    type: workspaceTypeEnum('type').notNull(),
    createdBy: uuid('created_by')
      .notNull()
      .references(() => users.id, { onDelete: 'restrict' }),
    archivedAt: timestamp('archived_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('idx_workspaces_org').on(t.organizationId),
    index('idx_workspaces_type').on(t.type),
  ]
);

export const sessions = pgTable(
  'sessions',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    refreshTokenHash: char('refresh_token_hash', { length: 64 }).notNull().unique(),
    tokenFamilyId: uuid('token_family_id').notNull(),
    activeWorkspaceId: uuid('active_workspace_id').references(() => workspaces.id, {
      onDelete: 'set null',
    }),
    ipAddress: inet('ip_address'),
    userAgent: text('user_agent'),
    lastReauthAt: timestamp('last_reauth_at', { withTimezone: true }),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('idx_sessions_user_active').on(t.userId, t.expiresAt),
    index('idx_sessions_family').on(t.tokenFamilyId),
  ]
);

export const workspaceMembers = pgTable(
  'workspace_members',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    role: workspaceRoleEnum('role').notNull(),
    invitedBy: uuid('invited_by').references(() => users.id, { onDelete: 'set null' }),
    joinedAt: timestamp('joined_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('uq_workspace_members_ws_user').on(t.workspaceId, t.userId),
    index('idx_workspace_members_user').on(t.userId),
  ]
);

export const workspaceInvitations = pgTable(
  'workspace_invitations',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    email: citext('email').notNull(),
    role: workspaceRoleEnum('role').notNull(),
    tokenHash: char('token_hash', { length: 64 }).notNull().unique(),
    invitedBy: uuid('invited_by')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    acceptedAt: timestamp('accepted_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check('chk_workspace_invitations_non_owner', sql`${t.role} <> 'owner'`),
    uniqueIndex('uq_workspace_invitations_pending')
      .on(t.workspaceId, t.email)
      .where(sql`${t.acceptedAt} IS NULL`),
  ]
);

/**
 * Single-use, time-limited password recovery tokens.
 * Only SHA-256 hex (`token_hash`) is persisted; raw tokens are never stored.
 */
export const passwordResetTokens = pgTable(
  'password_reset_tokens',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    tokenHash: char('token_hash', { length: 64 }).notNull().unique(),
    requestedIp: inet('requested_ip'),
    userAgent: text('user_agent'),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    usedAt: timestamp('used_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('idx_password_reset_tokens_user_exp').on(t.userId, t.expiresAt),
  ]
);

/**
 * Pending email change requests verified by a single-use 6-digit code sent via SMTP.
 * Only SHA-256 hex (`code_hash`) is persisted; brute-force attempts are capped at 5.
 */
export const emailChangeRequests = pgTable(
  'email_change_requests',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    newEmail: citext('new_email').notNull(),
    codeHash: char('code_hash', { length: 64 }).notNull(),
    attemptCount: smallint('attempt_count').notNull().default(0),
    requestedIp: inet('requested_ip'),
    userAgent: text('user_agent'),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    verifiedAt: timestamp('verified_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check('chk_email_change_attempts', sql`${t.attemptCount} >= 0 AND ${t.attemptCount} <= 10`),
    index('idx_email_change_requests_user_created').on(t.userId, t.createdAt),
  ]
);

/**
 * Singleton system configuration controlling first-installation lock and public registration.
 */
export const systemSettings = pgTable(
  'system_settings',
  {
    id: smallint('id').default(1).primaryKey(),
    installationCompleted: boolean('installation_completed').notNull().default(false),
    installationCompletedAt: timestamp('installation_completed_at', { withTimezone: true }),
    installedByUserId: uuid('installed_by_user_id').references(() => users.id, {
      onDelete: 'restrict',
    }),
    publicRegistrationEnabled: boolean('public_registration_enabled').notNull().default(false),
    updatedByUserId: uuid('updated_by_user_id').references(() => users.id, {
      onDelete: 'set null',
    }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check('chk_system_settings_singleton', sql`${t.id} = 1`),
  ]
);

/**
 * Time-limited, single-use onboarding invitations issued by Super Administrators.
 * Only SHA-256 hex (`token_hash`) is persisted; raw tokens are never stored.
 */
export const userInvitations = pgTable(
  'user_invitations',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    email: citext('email').notNull(),
    platformRole: varchar('platform_role', { length: 24 }).notNull().default('user'),
    workspaceId: uuid('workspace_id').references(() => workspaces.id, {
      onDelete: 'cascade',
    }),
    workspaceRole: workspaceRoleEnum('workspace_role'),
    tokenHash: char('token_hash', { length: 64 }).notNull().unique(),
    invitedBy: uuid('invited_by')
      .notNull()
      .references(() => users.id, { onDelete: 'restrict' }),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    acceptedAt: timestamp('accepted_at', { withTimezone: true }),
    acceptedByUserId: uuid('accepted_by_user_id').references(() => users.id, {
      onDelete: 'set null',
    }),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    revokedBy: uuid('revoked_by').references(() => users.id, {
      onDelete: 'set null',
    }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check('chk_user_invitations_platform_role', sql`${t.platformRole} IN ('super_admin', 'user')`),
    check(
      'chk_user_invitations_workspace_pair',
      sql`(${t.workspaceId} IS NULL AND ${t.workspaceRole} IS NULL) OR (${t.workspaceId} IS NOT NULL AND ${t.workspaceRole} IS NOT NULL AND ${t.workspaceRole} <> 'owner')`
    ),
    check(
      'chk_user_invitations_state_exclusive',
      sql`NOT (${t.acceptedAt} IS NOT NULL AND ${t.revokedAt} IS NOT NULL)`
    ),
    index('idx_user_invitations_email').on(t.email),
    index('idx_user_invitations_created_at').on(t.createdAt),
    uniqueIndex('uq_user_invitations_pending_email')
      .on(t.email)
      .where(sql`${t.acceptedAt} IS NULL AND ${t.revokedAt} IS NULL`),
  ]
);

