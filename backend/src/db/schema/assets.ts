import { sql } from 'drizzle-orm';
import {
  boolean,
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
import { providers } from './catalog.js';
import { citext } from './customTypes.js';
import {
  assetLifecycleEventTypeEnum,
  assetStatusEnum,
  assetTypeEnum,
  ipAssignmentTypeEnum,
} from './enums.js';
import { users, workspaces } from './identity.js';
import { subscriptions } from './subscriptions.js';

export const assets = pgTable(
  'assets',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    assetType: assetTypeEnum('asset_type').notNull(),
    name: varchar('name', { length: 180 }).notNull(),
    /** Canonical unique identifier per asset type (domain name, server hostname, SSL domain:fingerprint). */
    canonicalIdentifier: citext('canonical_identifier'),
    status: assetStatusEnum('status').notNull().default('active'),
    providerId: uuid('provider_id'),
    ownerUserId: uuid('owner_user_id').references(() => users.id, { onDelete: 'set null' }),
    environment: varchar('environment', { length: 40 }).notNull().default('production'),
    expirationDate: date('expiration_date', { mode: 'string' }),
    autoRenewal: boolean('auto_renewal').notNull().default(false),
    reminderDays: smallint('reminder_days')
      .array()
      .notNull()
      .default(sql`ARRAY[30, 14, 7, 3, 1]::smallint[]`),
    reminderMode: varchar('reminder_mode', { length: 24 }).notNull().default('inherit'),
    reminderOverrides: jsonb('reminder_overrides')
      .$type<Record<string, 'enabled' | 'disabled'>>()
      .notNull()
      .default({}),
    notes: text('notes').notNull().default(''),
    deletedAt: timestamp('deleted_at', { withTimezone: true }),
    createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
    updatedBy: uuid('updated_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique('uq_assets_id_ws').on(t.id, t.workspaceId),
    foreignKey({
      name: 'fk_assets_provider_ws',
      columns: [t.providerId, t.workspaceId],
      foreignColumns: [providers.id, providers.workspaceId],
    }).onDelete('restrict'),
    check(
      'chk_assets_reminder_mode',
      sql`${t.reminderMode} IN ('inherit', 'legacy_snapshot')`
    ),
    check(
      'chk_assets_reminder_overrides_obj',
      sql`jsonb_typeof(${t.reminderOverrides}) = 'object'`
    ),
    check(
      'chk_assets_legacy_no_overrides',
      sql`${t.reminderMode} <> 'legacy_snapshot' OR ${t.reminderOverrides} = '{}'::jsonb`
    ),
    uniqueIndex('uq_assets_ws_type_canonical_active')
      .on(t.workspaceId, t.assetType, t.canonicalIdentifier)
      .where(sql`${t.deletedAt} IS NULL AND ${t.canonicalIdentifier} IS NOT NULL`),
    index('idx_assets_ws_type_status')
      .on(t.workspaceId, t.assetType, t.status)
      .where(sql`${t.deletedAt} IS NULL`),
    index('idx_assets_ws_expiration')
      .on(t.workspaceId, t.expirationDate)
      .where(sql`${t.deletedAt} IS NULL`),
    index('idx_assets_ws_provider').on(t.workspaceId, t.providerId),
  ]
);

export const assetDomains = pgTable(
  'asset_domains',
  {
    assetId: uuid('asset_id').primaryKey(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    domainName: citext('domain_name').notNull(),
    registrar: varchar('registrar', { length: 140 }).notNull(),
    registrationDate: date('registration_date', { mode: 'string' }),
    expirationDate: date('expiration_date', { mode: 'string' }).notNull(),
    dnsProvider: varchar('dns_provider', { length: 140 }).notNull().default(''),
    nameservers: text('nameservers')
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    autoRenewal: boolean('auto_renewal').notNull().default(true),
    whoisPrivacy: boolean('whois_privacy').notNull().default(true),
    eppTransferLock: boolean('epp_transfer_lock').notNull().default(true),
  },
  (t) => [
    foreignKey({
      name: 'fk_asset_domains_asset_ws',
      columns: [t.assetId, t.workspaceId],
      foreignColumns: [assets.id, assets.workspaceId],
    }).onDelete('cascade'),
    check(
      'chk_asset_domains_dates',
      sql`${t.registrationDate} IS NULL OR ${t.expirationDate} >= ${t.registrationDate}`
    ),
    index('idx_asset_domains_ws_name').on(t.workspaceId, t.domainName),
  ]
);

export const assetServers = pgTable(
  'asset_servers',
  {
    assetId: uuid('asset_id').primaryKey(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    providerName: varchar('provider_name', { length: 140 }).notNull().default(''),
    hostname: varchar('hostname', { length: 255 }).notNull(),
    publicIp: inet('public_ip'),
    privateIp: inet('private_ip'),
    cpuCores: smallint('cpu_cores'),
    ramGb: numeric('ram_gb', { precision: 8, scale: 2 }),
    storageGb: integer('storage_gb'),
    specifications: text('specifications').notNull().default(''),
    operatingSystem: varchar('operating_system', { length: 140 }).notNull().default(''),
    location: varchar('location', { length: 140 }).notNull().default(''),
    serviceExpiration: date('service_expiration', { mode: 'string' }),
  },
  (t) => [
    foreignKey({
      name: 'fk_asset_servers_asset_ws',
      columns: [t.assetId, t.workspaceId],
      foreignColumns: [assets.id, assets.workspaceId],
    }).onDelete('cascade'),
    check('chk_asset_servers_cpu', sql`${t.cpuCores} IS NULL OR ${t.cpuCores} > 0`),
    check('chk_asset_servers_ram', sql`${t.ramGb} IS NULL OR ${t.ramGb} > 0`),
    check('chk_asset_servers_storage', sql`${t.storageGb} IS NULL OR ${t.storageGb} > 0`),
    index('idx_asset_servers_ws_hostname').on(t.workspaceId, t.hostname),
  ]
);

export const assetSslCertificates = pgTable(
  'asset_ssl_certificates',
  {
    assetId: uuid('asset_id').primaryKey(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    domainAssetId: uuid('domain_asset_id'),
    domainName: citext('domain_name').notNull(),
    sanDomains: text('san_domains')
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    issuer: varchar('issuer', { length: 160 }).notNull(),
    issueDate: date('issue_date', { mode: 'string' }).notNull(),
    expirationDate: date('expiration_date', { mode: 'string' }).notNull(),
    autoRenewal: boolean('auto_renewal').notNull().default(false),
    fingerprintSha256: varchar('fingerprint_sha256', { length: 96 }),
  },
  (t) => [
    foreignKey({
      name: 'fk_asset_ssl_asset_ws',
      columns: [t.assetId, t.workspaceId],
      foreignColumns: [assets.id, assets.workspaceId],
    }).onDelete('cascade'),
    foreignKey({
      name: 'fk_asset_ssl_domain_asset_ws',
      columns: [t.domainAssetId, t.workspaceId],
      foreignColumns: [assets.id, assets.workspaceId],
    }).onDelete('restrict'),
    check('chk_asset_ssl_dates', sql`${t.expirationDate} >= ${t.issueDate}`),
    index('idx_asset_ssl_ws_domain').on(t.workspaceId, t.domainName),
  ]
);

export const assetOtherItems = pgTable(
  'asset_other_items',
  {
    assetId: uuid('asset_id').primaryKey(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    itemCategory: varchar('item_category', { length: 100 }).notNull(),
    identifier: varchar('identifier', { length: 255 }).notNull().default(''),
    locationOrEndpoint: varchar('location_or_endpoint', { length: 255 }).notNull().default(''),
    expirationDate: date('expiration_date', { mode: 'string' }),
    customAttributes: jsonb('custom_attributes').$type<Record<string, unknown>>().notNull().default({}),
  },
  (t) => [
    foreignKey({
      name: 'fk_asset_other_asset_ws',
      columns: [t.assetId, t.workspaceId],
      foreignColumns: [assets.id, assets.workspaceId],
    }).onDelete('cascade'),
  ]
);

/**
 * First-class multi-IP tracking: supports multiple IPv4/IPv6/floating/failover IPs per server or provider.
 */
export const assetIpAddresses = pgTable(
  'asset_ip_addresses',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    assetId: uuid('asset_id'),
    providerId: uuid('provider_id'),
    ipAddress: inet('ip_address').notNull(),
    ipVersion: smallint('ip_version').notNull().default(4),
    cidrPrefix: smallint('cidr_prefix'),
    assignmentType: ipAssignmentTypeEnum('assignment_type').notNull().default('public_static'),
    ptrRecord: varchar('ptr_record', { length: 255 }).notNull().default(''),
    isPrimary: boolean('is_primary').notNull().default(false),
    status: assetStatusEnum('status').notNull().default('active'),
    notes: text('notes').notNull().default(''),
    deletedAt: timestamp('deleted_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    foreignKey({
      name: 'fk_asset_ips_asset_ws',
      columns: [t.assetId, t.workspaceId],
      foreignColumns: [assets.id, assets.workspaceId],
    }).onDelete('restrict'),
    foreignKey({
      name: 'fk_asset_ips_provider_ws',
      columns: [t.providerId, t.workspaceId],
      foreignColumns: [providers.id, providers.workspaceId],
    }).onDelete('restrict'),
    check('chk_asset_ips_version', sql`${t.ipVersion} IN (4, 6)`),
    check(
      'chk_asset_ips_cidr',
      sql`${t.cidrPrefix} IS NULL OR (${t.ipVersion} = 4 AND ${t.cidrPrefix} BETWEEN 0 AND 32) OR (${t.ipVersion} = 6 AND ${t.cidrPrefix} BETWEEN 0 AND 128)`
    ),
    uniqueIndex('uq_asset_ips_ws_active')
      .on(t.workspaceId, t.ipAddress)
      .where(sql`${t.deletedAt} IS NULL`),
    index('idx_asset_ips_ws_asset').on(t.workspaceId, t.assetId),
    index('idx_asset_ips_ws_provider').on(t.workspaceId, t.providerId),
  ]
);

/**
 * Many-to-many association linking IT assets to one or more subscriptions.
 */
export const subscriptionAssets = pgTable(
  'subscription_assets',
  {
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    subscriptionId: uuid('subscription_id').notNull(),
    assetId: uuid('asset_id').notNull(),
    relationshipRole: varchar('relationship_role', { length: 60 }).notNull().default('primary'),
    linkedBy: uuid('linked_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ name: 'pk_subscription_assets', columns: [t.subscriptionId, t.assetId] }),
    foreignKey({
      name: 'fk_sub_assets_sub_ws',
      columns: [t.subscriptionId, t.workspaceId],
      foreignColumns: [subscriptions.id, subscriptions.workspaceId],
    }).onDelete('cascade'),
    foreignKey({
      name: 'fk_sub_assets_asset_ws',
      columns: [t.assetId, t.workspaceId],
      foreignColumns: [assets.id, assets.workspaceId],
    }).onDelete('cascade'),
    index('idx_sub_assets_ws_asset').on(t.workspaceId, t.assetId),
    index('idx_sub_assets_ws_sub').on(t.workspaceId, t.subscriptionId),
  ]
);

/**
 * Independent asset lifecycle history (separate from subscription renewal_events).
 */
export const assetLifecycleEvents = pgTable(
  'asset_lifecycle_events',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    assetId: uuid('asset_id').notNull(),
    eventType: assetLifecycleEventTypeEnum('event_type').notNull(),
    eventDate: date('event_date', { mode: 'string' }).notNull(),
    previousState: jsonb('previous_state').$type<Record<string, unknown> | null>(),
    newState: jsonb('new_state').$type<Record<string, unknown> | null>(),
    notes: text('notes').notNull().default(''),
    actorUserId: uuid('actor_user_id').references(() => users.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    foreignKey({
      name: 'fk_asset_lifecycle_asset_ws',
      columns: [t.assetId, t.workspaceId],
      foreignColumns: [assets.id, assets.workspaceId],
    }).onDelete('restrict'),
    index('idx_asset_lifecycle_ws_asset').on(t.workspaceId, t.assetId, t.eventDate),
  ]
);
