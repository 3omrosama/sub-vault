import { sql, type SQL } from 'drizzle-orm';
import {
  char,
  check,
  date,
  foreignKey,
  index,
  integer,
  numeric,
  pgTable,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
  varchar,
} from 'drizzle-orm/pg-core';
import { assets } from './assets.js';
import { categories, paymentMethods, providers } from './catalog.js';
import {
  currencyCodeEnum,
  obligationStatusEnum,
  obligationTypeEnum,
  paymentRecordStatusEnum,
} from './enums.js';
import { users, workspaces } from './identity.js';
import { subscriptions } from './subscriptions.js';

/**
 * Historical exchange rate retention per workspace and currency.
 * Non-overlapping effective date ranges enforced via PostgreSQL GiST exclusion constraint in SQL migration.
 */
export const workspaceExchangeRateHistory = pgTable(
  'workspace_exchange_rate_history',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    currency: currencyCodeEnum('currency').notNull(),
    ratePerUsd: numeric('rate_per_usd', { precision: 18, scale: 8 }).notNull(),
    effectiveFrom: date('effective_from', { mode: 'string' }).notNull(),
    effectiveTo: date('effective_to', { mode: 'string' }),
    source: varchar('source', { length: 32 }).notNull().default('manual'),
    createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check('chk_fx_rate_positive', sql`${t.ratePerUsd} > 0`),
    check(
      'chk_fx_date_range',
      sql`${t.effectiveTo} IS NULL OR ${t.effectiveTo} > ${t.effectiveFrom}`
    ),
    index('idx_fx_history_ws_currency_dates').on(t.workspaceId, t.currency, t.effectiveFrom),
  ]
);

/**
 * 1) Expected Expenses: Forward scheduled recurring commitments derived from active subscriptions.
 */
export const expectedExpenseSchedules = pgTable(
  'expected_expense_schedules',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    subscriptionId: uuid('subscription_id').notNull(),
    scheduledDueDate: date('scheduled_due_date', { mode: 'string' }).notNull(),
    expectedAmount: numeric('expected_amount', { precision: 14, scale: 2 }).notNull(),
    expectedTax: numeric('expected_tax', { precision: 14, scale: 2 }).notNull().default('0.00'),
    expectedTotal: numeric('expected_total', { precision: 14, scale: 2 }).generatedAlwaysAs(
      (): SQL => sql`expected_amount + expected_tax`
    ),
    currency: currencyCodeEnum('currency').notNull(),
    status: varchar('status', { length: 32 }).notNull().default('projected'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    foreignKey({
      name: 'fk_expected_expenses_sub_ws',
      columns: [t.subscriptionId, t.workspaceId],
      foreignColumns: [subscriptions.id, subscriptions.workspaceId],
    }).onDelete('cascade'),
    check('chk_expected_amount_nonneg', sql`${t.expectedAmount} >= 0`),
    check('chk_expected_tax_nonneg', sql`${t.expectedTax} >= 0`),
    check(
      'chk_expected_status',
      sql`${t.status} IN ('projected', 'converted_to_obligation', 'paid', 'skipped', 'cancelled')`
    ),
    uniqueIndex('uq_expected_expenses_sub_due').on(t.subscriptionId, t.scheduledDueDate),
    index('idx_expected_expenses_ws_due').on(t.workspaceId, t.scheduledDueDate),
  ]
);

/**
 * 4) Outstanding Financial Obligations: Concrete unpaid / partially-paid / overdue payables.
 */
export const financialObligations = pgTable(
  'financial_obligations',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    subscriptionId: uuid('subscription_id'),
    assetId: uuid('asset_id'),
    providerId: uuid('provider_id'),
    providerNameSnapshot: varchar('provider_name_snapshot', { length: 140 }).notNull().default(''),
    title: varchar('title', { length: 200 }).notNull(),
    obligationType: obligationTypeEnum('obligation_type').notNull(),
    dueDate: date('due_date', { mode: 'string' }).notNull(),
    amountDue: numeric('amount_due', { precision: 14, scale: 2 }).notNull(),
    taxAndFees: numeric('tax_and_fees', { precision: 14, scale: 2 }).notNull().default('0.00'),
    totalDue: numeric('total_due', { precision: 14, scale: 2 }).generatedAlwaysAs(
      (): SQL => sql`amount_due + tax_and_fees`
    ),
    amountPaid: numeric('amount_paid', { precision: 14, scale: 2 }).notNull().default('0.00'),
    amountRemaining: numeric('amount_remaining', { precision: 14, scale: 2 }).generatedAlwaysAs(
      (): SQL => sql`(amount_due + tax_and_fees) - amount_paid`
    ),
    currency: currencyCodeEnum('currency').notNull(),
    status: obligationStatusEnum('status').notNull().default('open'),
    invoiceNumber: varchar('invoice_number', { length: 100 }).notNull().default(''),
    dedupeKey: varchar('dedupe_key', { length: 180 }),
    notes: text('notes').notNull().default(''),
    createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
    settledAt: timestamp('settled_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique('uq_financial_obligations_id_ws').on(t.id, t.workspaceId),
    foreignKey({
      name: 'fk_obligations_sub_ws',
      columns: [t.subscriptionId, t.workspaceId],
      foreignColumns: [subscriptions.id, subscriptions.workspaceId],
    }).onDelete('restrict'),
    foreignKey({
      name: 'fk_obligations_asset_ws',
      columns: [t.assetId, t.workspaceId],
      foreignColumns: [assets.id, assets.workspaceId],
    }).onDelete('restrict'),
    foreignKey({
      name: 'fk_obligations_provider_ws',
      columns: [t.providerId, t.workspaceId],
      foreignColumns: [providers.id, providers.workspaceId],
    }).onDelete('restrict'),
    check('chk_obligations_amount_due_nonneg', sql`${t.amountDue} >= 0`),
    check('chk_obligations_tax_nonneg', sql`${t.taxAndFees} >= 0`),
    check('chk_obligations_amount_paid_bounds', sql`${t.amountPaid} >= 0 AND ${t.amountPaid} <= (${t.amountDue} + ${t.taxAndFees})`),
    uniqueIndex('uq_obligations_ws_dedupe')
      .on(t.workspaceId, t.dedupeKey)
      .where(sql`${t.dedupeKey} IS NOT NULL`),
    index('idx_obligations_ws_status_due').on(t.workspaceId, t.status, t.dueDate),
  ]
);

/**
 * 2 & 3) Historical Payments (Immutable Transaction Ledger) & source for Actual Expenses.
 * Original transaction currency and historical FX snapshot are permanently preserved.
 */
export const paymentRecords = pgTable(
  'payment_records',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    subscriptionId: uuid('subscription_id'),
    subscriptionNameSnapshot: varchar('subscription_name_snapshot', { length: 180 }).notNull(),
    obligationId: uuid('obligation_id'),
    providerId: uuid('provider_id'),
    providerNameSnapshot: varchar('provider_name_snapshot', { length: 140 }).notNull().default(''),
    categoryId: uuid('category_id'),
    categoryNameSnapshot: varchar('category_name_snapshot', { length: 100 }).notNull().default(''),
    paymentMethodId: uuid('payment_method_id'),
    paymentMethodSnapshot: varchar('payment_method_snapshot', { length: 120 }).notNull().default(''),
    amount: numeric('amount', { precision: 14, scale: 2 }).notNull(),
    taxAndFees: numeric('tax_and_fees', { precision: 14, scale: 2 }).notNull().default('0.00'),
    totalAmount: numeric('total_amount', { precision: 14, scale: 2 }).generatedAlwaysAs(
      (): SQL => sql`amount + tax_and_fees`
    ),
    refundAmount: numeric('refund_amount', { precision: 14, scale: 2 }).notNull().default('0.00'),
    /** Immutable original transaction currency. */
    currency: currencyCodeEnum('currency').notNull(),
    /** Historical FX snapshot captured at transaction date (paid_date). */
    fxBaseCurrencySnapshot: currencyCodeEnum('fx_base_currency_snapshot'),
    fxRateToBaseSnapshot: numeric('fx_rate_to_base_snapshot', { precision: 18, scale: 8 }),
    fxRateEffectiveDate: date('fx_rate_effective_date', { mode: 'string' }),
    baseAmountSnapshot: numeric('base_amount_snapshot', { precision: 14, scale: 2 }),
    paidDate: date('paid_date', { mode: 'string' }).notNull(),
    periodStart: date('period_start', { mode: 'string' }).notNull(),
    periodEnd: date('period_end', { mode: 'string' }).notNull(),
    invoiceNumber: varchar('invoice_number', { length: 100 }).notNull().default(''),
    status: paymentRecordStatusEnum('status').notNull().default('Paid'),
    notes: text('notes').notNull().default(''),
    recordedBy: uuid('recorded_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique('uq_payment_records_id_ws').on(t.id, t.workspaceId),
    foreignKey({
      name: 'fk_payment_records_sub_ws',
      columns: [t.subscriptionId, t.workspaceId],
      foreignColumns: [subscriptions.id, subscriptions.workspaceId],
    }).onDelete('restrict'),
    foreignKey({
      name: 'fk_payment_records_obligation_ws',
      columns: [t.obligationId, t.workspaceId],
      foreignColumns: [financialObligations.id, financialObligations.workspaceId],
    }).onDelete('restrict'),
    foreignKey({
      name: 'fk_payment_records_provider_ws',
      columns: [t.providerId, t.workspaceId],
      foreignColumns: [providers.id, providers.workspaceId],
    }).onDelete('restrict'),
    foreignKey({
      name: 'fk_payment_records_category_ws',
      columns: [t.categoryId, t.workspaceId],
      foreignColumns: [categories.id, categories.workspaceId],
    }).onDelete('restrict'),
    foreignKey({
      name: 'fk_payment_records_pm_ws',
      columns: [t.paymentMethodId, t.workspaceId],
      foreignColumns: [paymentMethods.id, paymentMethods.workspaceId],
    }).onDelete('restrict'),
    check('chk_payment_amount_nonneg', sql`${t.amount} >= 0`),
    check('chk_payment_tax_nonneg', sql`${t.taxAndFees} >= 0`),
    check(
      'chk_payment_refund_bounds',
      sql`${t.refundAmount} >= 0 AND ${t.refundAmount} <= (${t.amount} + ${t.taxAndFees})`
    ),
    check('chk_payment_period_order', sql`${t.periodEnd} >= ${t.periodStart}`),
    check(
      'chk_payment_fx_positive',
      sql`${t.fxRateToBaseSnapshot} IS NULL OR ${t.fxRateToBaseSnapshot} > 0`
    ),
    index('idx_payment_records_ws_paid_date').on(t.workspaceId, t.paidDate),
    index('idx_payment_records_ws_status_currency_date').on(
      t.workspaceId,
      t.status,
      t.currency,
      t.paidDate
    ),
    index('idx_payment_records_sub').on(t.subscriptionId, t.paidDate),
  ]
);

export const invoiceAttachments = pgTable(
  'invoice_attachments',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    subscriptionId: uuid('subscription_id'),
    paymentRecordId: uuid('payment_record_id'),
    fileName: varchar('file_name', { length: 255 }).notNull(),
    mimeType: varchar('mime_type', { length: 100 }).notNull(),
    sizeBytes: integer('size_bytes').notNull(),
    storageKey: text('storage_key').notNull().unique(),
    sha256Checksum: char('sha256_checksum', { length: 64 }).notNull(),
    uploadedBy: uuid('uploaded_by').references(() => users.id, { onDelete: 'set null' }),
    uploadedAt: timestamp('uploaded_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    foreignKey({
      name: 'fk_attachments_sub_ws',
      columns: [t.subscriptionId, t.workspaceId],
      foreignColumns: [subscriptions.id, subscriptions.workspaceId],
    }).onDelete('restrict'),
    foreignKey({
      name: 'fk_attachments_payment_ws',
      columns: [t.paymentRecordId, t.workspaceId],
      foreignColumns: [paymentRecords.id, paymentRecords.workspaceId],
    }).onDelete('restrict'),
    check('chk_attachments_size', sql`${t.sizeBytes} BETWEEN 1 AND 10485760`),
    check(
      'chk_attachments_mime',
      sql`${t.mimeType} IN ('application/pdf', 'image/png', 'image/jpeg', 'image/webp')`
    ),
    index('idx_attachments_ws_sub').on(t.workspaceId, t.subscriptionId),
    index('idx_attachments_ws_payment').on(t.workspaceId, t.paymentRecordId),
  ]
);
