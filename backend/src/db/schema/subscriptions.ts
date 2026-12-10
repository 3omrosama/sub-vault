import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  date,
  foreignKey,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  smallint,
  text,
  timestamp,
  unique,
  uuid,
  varchar,
} from 'drizzle-orm/pg-core';
import { categories, paymentMethods, providers } from './catalog.js';
import {
  billingCycleEnum,
  currencyCodeEnum,
  renewalEventTypeEnum,
  subscriptionOwnerScopeEnum,
  subscriptionStatusEnum,
} from './enums.js';
import { users, workspaces } from './identity.js';

export const subscriptions = pgTable(
  'subscriptions',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    ownerUserId: uuid('owner_user_id').references(() => users.id, { onDelete: 'set null' }),
    ownerScope: subscriptionOwnerScopeEnum('owner_scope').notNull().default('Company'),
    name: varchar('name', { length: 180 }).notNull(),
    categoryId: uuid('category_id').notNull(),
    providerId: uuid('provider_id').notNull(),
    paymentMethodId: uuid('payment_method_id'),
    providerWebsite: text('provider_website').notNull().default(''),
    description: text('description').notNull().default(''),
    status: subscriptionStatusEnum('status').notNull().default('Active'),
    accountEmail: varchar('account_email', { length: 255 }).notNull().default(''),
    accountUsername: varchar('account_username', { length: 160 }),
    price: numeric('price', { precision: 14, scale: 2 }).notNull(),
    taxAndFees: numeric('tax_and_fees', { precision: 14, scale: 2 }).notNull().default('0.00'),
    currency: currencyCodeEnum('currency').notNull(),
    billingCycle: billingCycleEnum('billing_cycle').notNull(),
    customCycleDays: integer('custom_cycle_days'),
    purchaseDate: date('purchase_date', { mode: 'string' }).notNull(),
    startDate: date('start_date', { mode: 'string' }).notNull(),
    lastPaymentDate: date('last_payment_date', { mode: 'string' }),
    nextRenewalDate: date('next_renewal_date', { mode: 'string' }).notNull(),
    expirationDate: date('expiration_date', { mode: 'string' }).notNull(),
    autoRenewal: boolean('auto_renewal').notNull().default(true),
    invoiceNumber: varchar('invoice_number', { length: 100 }).notNull().default(''),
    notes: text('notes').notNull().default(''),
    relatedAsset: varchar('related_asset', { length: 255 }).notNull().default(''),
    internalReference: varchar('internal_reference', { length: 120 }).notNull().default(''),
    reminderDays: smallint('reminder_days')
      .array()
      .notNull()
      .default(sql`ARRAY[30, 14, 7, 3, 1]::smallint[]`),
    reminderMode: varchar('reminder_mode', { length: 24 }).notNull().default('inherit'),
    reminderOverrides: jsonb('reminder_overrides')
      .$type<Record<string, 'enabled' | 'disabled'>>()
      .notNull()
      .default({}),
    archived: boolean('archived').notNull().default(false),
    deletedAt: timestamp('deleted_at', { withTimezone: true }),
    createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
    updatedBy: uuid('updated_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique('uq_subscriptions_id_ws').on(t.id, t.workspaceId),
    foreignKey({
      name: 'fk_subscriptions_category_ws',
      columns: [t.categoryId, t.workspaceId],
      foreignColumns: [categories.id, categories.workspaceId],
    }).onDelete('restrict'),
    foreignKey({
      name: 'fk_subscriptions_provider_ws',
      columns: [t.providerId, t.workspaceId],
      foreignColumns: [providers.id, providers.workspaceId],
    }).onDelete('restrict'),
    foreignKey({
      name: 'fk_subscriptions_pm_ws',
      columns: [t.paymentMethodId, t.workspaceId],
      foreignColumns: [paymentMethods.id, paymentMethods.workspaceId],
    }).onDelete('restrict'),
    check('chk_subscriptions_price_nonneg', sql`${t.price} >= 0`),
    check('chk_subscriptions_tax_nonneg', sql`${t.taxAndFees} >= 0`),
    check(
      'chk_subscriptions_reminder_mode',
      sql`${t.reminderMode} IN ('inherit', 'legacy_snapshot')`
    ),
    check(
      'chk_subscriptions_reminder_overrides_obj',
      sql`jsonb_typeof(${t.reminderOverrides}) = 'object'`
    ),
    check(
      'chk_subscriptions_legacy_no_overrides',
      sql`${t.reminderMode} <> 'legacy_snapshot' OR ${t.reminderOverrides} = '{}'::jsonb`
    ),
    check(
      'chk_subscriptions_custom_cycle',
      sql`(${t.billingCycle} <> 'Custom' AND ${t.customCycleDays} IS NULL) OR (${t.billingCycle} = 'Custom' AND ${t.customCycleDays} BETWEEN 1 AND 3650)`
    ),
    index('idx_subscriptions_ws_status_active')
      .on(t.workspaceId, t.archived, t.status)
      .where(sql`${t.deletedAt} IS NULL`),
    index('idx_subscriptions_ws_renewal')
      .on(t.workspaceId, t.nextRenewalDate)
      .where(sql`${t.deletedAt} IS NULL`),
    index('idx_subscriptions_ws_provider_name')
      .on(t.workspaceId, t.providerId, sql`LOWER(${t.name})`)
      .where(sql`${t.deletedAt} IS NULL`),
    index('idx_subscriptions_ws_category').on(t.workspaceId, t.categoryId),
  ]
);

export const renewalEvents = pgTable(
  'renewal_events',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    subscriptionId: uuid('subscription_id').notNull(),
    subscriptionNameSnapshot: varchar('subscription_name_snapshot', { length: 180 }).notNull(),
    paymentRecordId: uuid('payment_record_id'),
    eventDate: date('event_date', { mode: 'string' }).notNull(),
    type: renewalEventTypeEnum('type').notNull(),
    previousRenewalDate: date('previous_renewal_date', { mode: 'string' }),
    newRenewalDate: date('new_renewal_date', { mode: 'string' }),
    amount: numeric('amount', { precision: 14, scale: 2 }),
    currency: currencyCodeEnum('currency'),
    notes: text('notes').notNull().default(''),
    actorUserId: uuid('actor_user_id').references(() => users.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    foreignKey({
      name: 'fk_renewal_events_sub_ws',
      columns: [t.subscriptionId, t.workspaceId],
      foreignColumns: [subscriptions.id, subscriptions.workspaceId],
    }).onDelete('restrict'),
    check('chk_renewal_events_amount_nonneg', sql`${t.amount} IS NULL OR ${t.amount} >= 0`),
    index('idx_renewal_events_ws_date').on(t.workspaceId, t.eventDate),
    index('idx_renewal_events_sub').on(t.subscriptionId, t.createdAt),
  ]
);
