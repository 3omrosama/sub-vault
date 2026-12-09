import { sql } from 'drizzle-orm';
import {
  boolean,
  char,
  check,
  foreignKey,
  index,
  pgTable,
  smallint,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
  varchar,
} from 'drizzle-orm/pg-core';
import { currencyCodeEnum, paymentMethodTypeEnum } from './enums.js';
import { users, workspaces } from './identity.js';

export const categories = pgTable(
  'categories',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    slug: varchar('slug', { length: 64 }),
    name: varchar('name', { length: 100 }).notNull(),
    nameAr: varchar('name_ar', { length: 100 }).notNull().default(''),
    description: text('description').notNull().default(''),
    color: varchar('color', { length: 16 }).notNull(),
    icon: varchar('icon', { length: 40 }).notNull(),
    isDefault: boolean('is_default').notNull().default(false),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique('uq_categories_id_ws').on(t.id, t.workspaceId),
    uniqueIndex('uq_categories_ws_slug')
      .on(t.workspaceId, t.slug)
      .where(sql`${t.slug} IS NOT NULL`),
    uniqueIndex('uq_categories_ws_lower_name').on(t.workspaceId, sql`LOWER(${t.name})`),
    index('idx_categories_ws').on(t.workspaceId),
  ]
);

export const providers = pgTable(
  'providers',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    name: varchar('name', { length: 140 }).notNull(),
    logoText: varchar('logo_text', { length: 16 }).notNull(),
    logoColor: varchar('logo_color', { length: 16 }).notNull(),
    logoUrl: text('logo_url'),
    website: text('website').notNull().default(''),
    supportContact: varchar('support_contact', { length: 160 }).notNull().default(''),
    defaultCategoryId: uuid('default_category_id'),
    notes: text('notes').notNull().default(''),
    deletedAt: timestamp('deleted_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique('uq_providers_id_ws').on(t.id, t.workspaceId),
    foreignKey({
      name: 'fk_providers_default_category_ws',
      columns: [t.defaultCategoryId, t.workspaceId],
      foreignColumns: [categories.id, categories.workspaceId],
    }).onDelete('restrict'),
    uniqueIndex('uq_providers_ws_active_name')
      .on(t.workspaceId, sql`LOWER(${t.name})`)
      .where(sql`${t.deletedAt} IS NULL`),
    index('idx_providers_ws_active').on(t.workspaceId, t.deletedAt),
  ]
);

export const paymentMethods = pgTable(
  'payment_methods',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    name: varchar('name', { length: 120 }).notNull(),
    type: paymentMethodTypeEnum('type').notNull(),
    /** Safe non-sensitive label only (e.g., "Corporate Visa"). Never full PAN or CVV. */
    reference: varchar('reference', { length: 120 }).notNull(),
    /** Optional masked card identifier: last 4 digits only. */
    last4: char('last4', { length: 4 }),
    cardBrand: varchar('card_brand', { length: 32 }),
    currency: currencyCodeEnum('currency').notNull(),
    expiryHint: varchar('expiry_hint', { length: 16 }),
    notes: text('notes').notNull().default(''),
    isDefault: boolean('is_default').notNull().default(false),
    deletedAt: timestamp('deleted_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique('uq_payment_methods_id_ws').on(t.id, t.workspaceId),
    check('chk_pm_last4_digits', sql`${t.last4} IS NULL OR ${t.last4} ~ '^[0-9]{4}$'`),
    check(
      'chk_pm_reference_no_pan',
      sql`regexp_replace(${t.reference}, '[\\s\\-]+', '', 'g') !~ '[0-9]{13,19}'`
    ),
    check(
      'chk_pm_name_no_pan',
      sql`regexp_replace(${t.name}, '[\\s\\-]+', '', 'g') !~ '[0-9]{13,19}'`
    ),
    check(
      'chk_pm_notes_no_pan',
      sql`regexp_replace(${t.notes}, '[\\s\\-]+', '', 'g') !~ '[0-9]{13,19}'`
    ),
    check(
      'chk_pm_reference_no_cvv',
      sql`${t.reference} !~* '\\y(cvv|cvc|cid|cvv2|security\\s*code|card\\s*pin)\\y\\s*[:=#-]?\\s*[0-9]{3,4}\\y'`
    ),
    check(
      'chk_pm_notes_no_cvv',
      sql`${t.notes} !~* '\\y(cvv|cvc|cid|cvv2|security\\s*code|card\\s*pin)\\y\\s*[:=#-]?\\s*[0-9]{3,4}\\y'`
    ),
    uniqueIndex('uq_payment_methods_ws_single_default')
      .on(t.workspaceId)
      .where(sql`${t.isDefault} = true AND ${t.deletedAt} IS NULL`),
    index('idx_payment_methods_ws_active').on(t.workspaceId, t.deletedAt),
  ]
);

export const workspaceSettings = pgTable('workspace_settings', {
  workspaceId: uuid('workspace_id')
    .primaryKey()
    .references(() => workspaces.id, { onDelete: 'cascade' }),
  defaultCurrency: currencyCodeEnum('default_currency').notNull().default('USD'),
  defaultReminderDays: smallint('default_reminder_days')
    .array()
    .notNull()
    .default(sql`ARRAY[30, 14, 7, 3, 1]::smallint[]`),
  exchangeRatesEnabled: boolean('exchange_rates_enabled').notNull().default(false),
  exchangeBaseCurrency: currencyCodeEnum('exchange_base_currency').notNull().default('USD'),
  exchangeRatesUpdatedAt: timestamp('exchange_rates_updated_at', { withTimezone: true }),
  updatedBy: uuid('updated_by').references(() => users.id, { onDelete: 'set null' }),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});
