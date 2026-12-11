import { sql } from 'drizzle-orm';
import {
  boolean,
  char,
  check,
  date,
  foreignKey,
  index,
  inet,
  integer,
  jsonb,
  numeric,
  pgTable,
  primaryKey,
  smallint,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
  varchar,
} from 'drizzle-orm/pg-core';
import { assets } from './assets.js';
import { providers } from './catalog.js';
import {
  currencyCodeEnum,
  notificationChannelTypeEnum,
  notificationDeliveryStatusEnum,
  notificationSeverityEnum,
  notificationSourceEnum,
} from './enums.js';
import { financialObligations } from './finance.js';
import { organizations, users, workspaces } from './identity.js';
import { secretEntries } from './secrets.js';
import { subscriptions } from './subscriptions.js';

export const notifications = pgTable(
  'notifications',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    source: notificationSourceEnum('source').notNull(),
    subscriptionId: uuid('subscription_id'),
    assetId: uuid('asset_id'),
    obligationId: uuid('obligation_id'),
    providerId: uuid('provider_id'),
    dedupeKey: varchar('dedupe_key', { length: 220 }).notNull(),
    title: varchar('title', { length: 200 }).notNull(),
    dueDate: date('due_date', { mode: 'string' }).notNull(),
    reminderThreshold: smallint('reminder_threshold'),
    severity: notificationSeverityEnum('severity').notNull(),
    amount: numeric('amount', { precision: 14, scale: 2 }),
    currency: currencyCodeEnum('currency'),
    autoRenewal: boolean('auto_renewal').notNull().default(false),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique('uq_notifications_id_ws').on(t.id, t.workspaceId),
    foreignKey({
      name: 'fk_notifications_sub_ws',
      columns: [t.subscriptionId, t.workspaceId],
      foreignColumns: [subscriptions.id, subscriptions.workspaceId],
    }).onDelete('cascade'),
    foreignKey({
      name: 'fk_notifications_asset_ws',
      columns: [t.assetId, t.workspaceId],
      foreignColumns: [assets.id, assets.workspaceId],
    }).onDelete('cascade'),
    foreignKey({
      name: 'fk_notifications_obligation_ws',
      columns: [t.obligationId, t.workspaceId],
      foreignColumns: [financialObligations.id, financialObligations.workspaceId],
    }).onDelete('cascade'),
    foreignKey({
      name: 'fk_notifications_provider_ws',
      columns: [t.providerId, t.workspaceId],
      foreignColumns: [providers.id, providers.workspaceId],
    }).onDelete('restrict'),
    uniqueIndex('uq_notifications_ws_dedupe').on(t.workspaceId, t.dedupeKey),
    index('idx_notifications_ws_due').on(t.workspaceId, t.dueDate),
  ]
);

export const notificationUserStates = pgTable(
  'notification_user_states',
  {
    notificationId: uuid('notification_id')
      .notNull()
      .references(() => notifications.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    readAt: timestamp('read_at', { withTimezone: true }),
    dismissedAt: timestamp('dismissed_at', { withTimezone: true }),
  },
  (t) => [
    primaryKey({ name: 'pk_notification_user_states', columns: [t.notificationId, t.userId] }),
    index('idx_notification_user_states_user').on(t.userId),
  ]
);

/**
 * Provider-independent notification channels (In-App, Email, Telegram).
 * External provider credentials are referenced via Secrets Vault (`config_secret_id`), never plaintext.
 */
export const workspaceNotificationChannels = pgTable(
  'workspace_notification_channels',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    channelType: notificationChannelTypeEnum('channel_type').notNull(),
    displayName: varchar('display_name', { length: 120 }).notNull(),
    isEnabled: boolean('is_enabled').notNull().default(false),
    configSecretId: uuid('config_secret_id'),
    routingConfig: jsonb('routing_config').$type<Record<string, unknown>>().notNull().default({}),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique('uq_ws_notif_channels_id_ws').on(t.id, t.workspaceId),
    foreignKey({
      name: 'fk_notif_channels_secret_ws',
      columns: [t.configSecretId, t.workspaceId],
      foreignColumns: [secretEntries.id, secretEntries.workspaceId],
    }).onDelete('restrict'),
    index('idx_ws_notif_channels_ws_type').on(t.workspaceId, t.channelType),
  ]
);

/**
 * Delivery status, idempotency keys, and exponential-backoff retry tracking for notification channels.
 */
export const notificationDeliveries = pgTable(
  'notification_deliveries',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    notificationId: uuid('notification_id').notNull(),
    channelId: uuid('channel_id').notNull(),
    channelType: notificationChannelTypeEnum('channel_type').notNull(),
    recipientTarget: varchar('recipient_target', { length: 255 }).notNull(),
    idempotencyKey: varchar('idempotency_key', { length: 160 }).notNull().unique(),
    status: notificationDeliveryStatusEnum('status').notNull().default('pending'),
    attemptCount: smallint('attempt_count').notNull().default(0),
    maxAttempts: smallint('max_attempts').notNull().default(5),
    nextRetryAt: timestamp('next_retry_at', { withTimezone: true }),
    lastError: text('last_error'),
    providerMessageId: varchar('provider_message_id', { length: 160 }),
    sentAt: timestamp('sent_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    foreignKey({
      name: 'fk_notif_deliveries_notif_ws',
      columns: [t.notificationId, t.workspaceId],
      foreignColumns: [notifications.id, notifications.workspaceId],
    }).onDelete('cascade'),
    foreignKey({
      name: 'fk_notif_deliveries_channel_ws',
      columns: [t.channelId, t.workspaceId],
      foreignColumns: [workspaceNotificationChannels.id, workspaceNotificationChannels.workspaceId],
    }).onDelete('cascade'),
    check('chk_notif_deliveries_attempts', sql`${t.attemptCount} >= 0 AND ${t.maxAttempts} >= 1`),
    uniqueIndex('uq_notif_deliveries_dedupe').on(t.notificationId, t.channelId, t.recipientTarget),
    index('idx_notif_deliveries_queue')
      .on(t.status, t.nextRetryAt)
      .where(sql`${t.status} IN ('pending', 'failed')`),
  ]
);

/**
 * Append-only workspace & security audit log (enforced immutable via PostgreSQL trigger).
 */
export const auditLogs = pgTable(
  'audit_logs',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    workspaceId: uuid('workspace_id').references(() => workspaces.id, { onDelete: 'set null' }),
    organizationId: uuid('organization_id').references(() => organizations.id, {
      onDelete: 'set null',
    }),
    auditScope: varchar('audit_scope', { length: 24 }).notNull().default('global'),
    actorUserId: uuid('actor_user_id').references(() => users.id, { onDelete: 'set null' }),
    action: varchar('action', { length: 80 }).notNull(),
    entityType: varchar('entity_type', { length: 50 }).notNull(),
    entityId: uuid('entity_id'),
    beforeState: jsonb('before_state').$type<Record<string, unknown> | null>(),
    afterState: jsonb('after_state').$type<Record<string, unknown> | null>(),
    ipAddress: inet('ip_address'),
    userAgent: text('user_agent'),
    requestId: varchar('request_id', { length: 64 }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('idx_audit_logs_ws_created').on(t.workspaceId, t.createdAt),
    index('idx_audit_logs_org_created').on(t.organizationId, t.createdAt),
    index('idx_audit_logs_entity').on(t.entityType, t.entityId),
  ]
);

export const migrationImports = pgTable(
  'migration_imports',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    initiatedBy: uuid('initiated_by')
      .notNull()
      .references(() => users.id, { onDelete: 'restrict' }),
    payloadSha256: char('payload_sha256', { length: 64 }).notNull(),
    sourceSchemaVersion: integer('source_schema_version').notNull(),
    status: varchar('status', { length: 24 }).notNull(),
    summaryJson: jsonb('summary_json').$type<Record<string, unknown>>().notNull().default({}),
    idMapJson: jsonb('id_map_json').$type<Record<string, unknown>>().notNull().default({}),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    committedAt: timestamp('committed_at', { withTimezone: true }),
  },
  (t) => [
    check(
      'chk_migration_imports_status',
      sql`${t.status} IN ('dry_run', 'committed', 'rolled_back', 'failed')`
    ),
    uniqueIndex('uq_migration_imports_committed_hash')
      .on(t.workspaceId, t.payloadSha256)
      .where(sql`${t.status} = 'committed'`),
    index('idx_migration_imports_ws').on(t.workspaceId, t.createdAt),
  ]
);
