import { sql } from 'drizzle-orm';
import {
  check,
  date,
  foreignKey,
  index,
  inet,
  integer,
  pgTable,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
  varchar,
} from 'drizzle-orm/pg-core';
import { assets } from './assets.js';
import { providers } from './catalog.js';
import { bytea } from './customTypes.js';
import { secretAccessActionEnum, secretTypeEnum } from './enums.js';
import { users, workspaces } from './identity.js';
import { subscriptions } from './subscriptions.js';

/**
 * Secrets Vault metadata table (safe to list for owner/admin; contains zero plaintext or ciphertext).
 */
export const secretEntries = pgTable(
  'secret_entries',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    name: varchar('name', { length: 160 }).notNull(),
    secretType: secretTypeEnum('secret_type').notNull(),
    providerId: uuid('provider_id'),
    subscriptionId: uuid('subscription_id'),
    assetId: uuid('asset_id'),
    usernameHint: varchar('username_hint', { length: 120 }),
    keyPrefixHint: varchar('key_prefix_hint', { length: 24 }),
    currentVersion: integer('current_version').notNull().default(1),
    expiresAt: date('expires_at', { mode: 'string' }),
    lastRotatedAt: timestamp('last_rotated_at', { withTimezone: true }).notNull().defaultNow(),
    deletedAt: timestamp('deleted_at', { withTimezone: true }),
    createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
    updatedBy: uuid('updated_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique('uq_secret_entries_id_ws').on(t.id, t.workspaceId),
    foreignKey({
      name: 'fk_secrets_provider_ws',
      columns: [t.providerId, t.workspaceId],
      foreignColumns: [providers.id, providers.workspaceId],
    }).onDelete('restrict'),
    foreignKey({
      name: 'fk_secrets_sub_ws',
      columns: [t.subscriptionId, t.workspaceId],
      foreignColumns: [subscriptions.id, subscriptions.workspaceId],
    }).onDelete('restrict'),
    foreignKey({
      name: 'fk_secrets_asset_ws',
      columns: [t.assetId, t.workspaceId],
      foreignColumns: [assets.id, assets.workspaceId],
    }).onDelete('restrict'),
    check('chk_secret_entries_version_pos', sql`${t.currentVersion} >= 1`),
    uniqueIndex('uq_secret_entries_ws_active_name')
      .on(t.workspaceId, sql`LOWER(${t.name})`)
      .where(sql`${t.deletedAt} IS NULL`),
    index('idx_secret_entries_ws_type').on(t.workspaceId, t.secretType),
  ]
);

/**
 * Envelope-encrypted secret payloads (AES-256-GCM DEK + external KEK wrap).
 * Plaintext secrets are NEVER stored in PostgreSQL.
 */
export const secretVersions = pgTable(
  'secret_versions',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    secretId: uuid('secret_id').notNull(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    version: integer('version').notNull(),
    kekVersion: varchar('kek_version', { length: 32 }).notNull(),
    wrappedDek: bytea('wrapped_dek').notNull(),
    dekIv: bytea('dek_iv').notNull(),
    dekAuthTag: bytea('dek_auth_tag').notNull(),
    encryptedPayload: bytea('encrypted_payload').notNull(),
    payloadIv: bytea('payload_iv').notNull(),
    payloadAuthTag: bytea('payload_auth_tag').notNull(),
    createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
    shreddedAt: timestamp('shredded_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    foreignKey({
      name: 'fk_secret_versions_entry_ws',
      columns: [t.secretId, t.workspaceId],
      foreignColumns: [secretEntries.id, secretEntries.workspaceId],
    }).onDelete('cascade'),
    uniqueIndex('uq_secret_versions_secret_ver').on(t.secretId, t.version),
    check('chk_secret_versions_ver_pos', sql`${t.version} >= 1`),
    index('idx_secret_versions_ws_kek').on(t.workspaceId, t.kekVersion),
  ]
);

/**
 * Immutable vault access audit trail recording every create, reveal, rotation, and shred operation.
 */
export const secretAccessLogs = pgTable(
  'secret_access_logs',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    secretId: uuid('secret_id').notNull(),
    secretNameSnapshot: varchar('secret_name_snapshot', { length: 160 }).notNull(),
    secretVersion: integer('secret_version').notNull(),
    actorUserId: uuid('actor_user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'restrict' }),
    action: secretAccessActionEnum('action').notNull(),
    reason: varchar('reason', { length: 240 }),
    ipAddress: inet('ip_address'),
    userAgent: text('user_agent'),
    requestId: varchar('request_id', { length: 64 }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    foreignKey({
      name: 'fk_secret_access_secret_ws',
      columns: [t.secretId, t.workspaceId],
      foreignColumns: [secretEntries.id, secretEntries.workspaceId],
    }).onDelete('restrict'),
    index('idx_secret_access_ws_created').on(t.workspaceId, t.createdAt),
    index('idx_secret_access_secret').on(t.secretId, t.createdAt),
  ]
);
