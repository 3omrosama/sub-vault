import { and, desc, eq, isNull, lte, or, sql, gte } from 'drizzle-orm';
import type { SubVaultDb } from '../db/index.js';
import {
  expectedExpenseSchedules,
  subscriptions,
  workspaceExchangeRateHistory,
  workspaceSettings,
} from '../db/schema/index.js';
import { badRequest } from './errors.js';

export type WorkspaceTx = Parameters<Parameters<SubVaultDb['transaction']>[0]>[0];

export const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export const ISO_DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/;

export const SUPPORTED_CURRENCIES = ['USD', 'EUR', 'EGP', 'SAR', 'GBP'] as const;
export type CurrencyCode = (typeof SUPPORTED_CURRENCIES)[number];

export type BillingCycle =
  | 'Monthly'
  | 'Quarterly'
  | 'Semi-Annual'
  | 'Annually'
  | 'Biennially'
  | 'Custom';

export const DEFAULT_RATES_PER_USD: Record<CurrencyCode, number> = {
  USD: 1,
  EUR: 0.92,
  GBP: 0.79,
  SAR: 3.75,
  EGP: 48.5,
};

export function assertUuid(value: unknown, code: string, message: string): string {
  if (typeof value !== 'string' || !UUID_REGEX.test(value)) {
    throw badRequest(code, message);
  }
  return value;
}

export function getTodayISO(): string {
  const now = new Date();
  const y = now.getUTCFullYear();
  const m = String(now.getUTCMonth() + 1).padStart(2, '0');
  const d = String(now.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function parseISODateUTC(dateStr: string): Date {
  const [y, m, d] = dateStr.split('-').map(Number);
  return new Date(Date.UTC(y || 1970, (m || 1) - 1, d || 1));
}

export function toISODateUTC(date: Date): string {
  const y = date.getUTCFullYear();
  const m = String(date.getUTCMonth() + 1).padStart(2, '0');
  const d = String(date.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function addDaysISO(dateStr: string, days: number): string {
  const dt = parseISODateUTC(dateStr);
  dt.setUTCDate(dt.getUTCDate() + days);
  return toISODateUTC(dt);
}

export function addMonthsISO(dateStr: string, months: number): string {
  const dt = parseISODateUTC(dateStr);
  const originalDay = dt.getUTCDate();
  dt.setUTCDate(1);
  dt.setUTCMonth(dt.getUTCMonth() + months);
  const maxDay = new Date(Date.UTC(dt.getUTCFullYear(), dt.getUTCMonth() + 1, 0)).getUTCDate();
  dt.setUTCDate(Math.min(originalDay, maxDay));
  return toISODateUTC(dt);
}

export function calculateNextRenewalDate(
  fromDate: string,
  cycle: BillingCycle,
  customCycleDays?: number | null
): string {
  if (!fromDate) return getTodayISO();
  switch (cycle) {
    case 'Monthly':
      return addMonthsISO(fromDate, 1);
    case 'Quarterly':
      return addMonthsISO(fromDate, 3);
    case 'Semi-Annual':
      return addMonthsISO(fromDate, 6);
    case 'Annually':
      return addMonthsISO(fromDate, 12);
    case 'Biennially':
      return addMonthsISO(fromDate, 24);
    case 'Custom': {
      const days = Math.max(1, Number(customCycleDays) || 30);
      return addDaysISO(fromDate, days);
    }
  }
}

export function getDaysUntil(targetDateStr: string, referenceDateStr = getTodayISO()): number {
  const target = parseISODateUTC(targetDateStr);
  const ref = parseISODateUTC(referenceDateStr);
  return Math.round((target.getTime() - ref.getTime()) / (1000 * 60 * 60 * 24));
}

export function toNumericString(value: number, scale = 2): string {
  const safe = Number.isFinite(value) ? value : 0;
  return safe.toFixed(scale);
}

/**
 * Reads the current active FX rates per USD for a workspace (`effective_to IS NULL`).
 */
export async function getCurrentWorkspaceRatesPerUsd(
  tx: WorkspaceTx,
  workspaceId: string
): Promise<Record<CurrencyCode, number>> {
  const rows = await tx
    .select({
      currency: workspaceExchangeRateHistory.currency,
      ratePerUsd: workspaceExchangeRateHistory.ratePerUsd,
    })
    .from(workspaceExchangeRateHistory)
    .where(
      and(
        eq(workspaceExchangeRateHistory.workspaceId, workspaceId),
        isNull(workspaceExchangeRateHistory.effectiveTo)
      )
    );

  const rates: Record<CurrencyCode, number> = { ...DEFAULT_RATES_PER_USD };
  for (const row of rows) {
    const c = row.currency as CurrencyCode;
    const parsed = Number(row.ratePerUsd);
    if (Number.isFinite(parsed) && parsed > 0) {
      rates[c] = parsed;
    }
  }
  rates.USD = 1;
  return rates;
}

/**
 * Upserts current FX rates into `workspace_exchange_rate_history` cleanly, closing any active
 * open-ended intervals whose effectiveFrom <= today before inserting the new non-overlapping interval.
 */
export async function updateWorkspaceFxRates(
  tx: WorkspaceTx,
  workspaceId: string,
  ratesPerUsd: Partial<Record<CurrencyCode, number>>,
  actorUserId: string,
  source = 'manual'
): Promise<void> {
  const today = getTodayISO();

  for (const currency of SUPPORTED_CURRENCIES) {
    if (currency === 'USD') continue;
    const nextRate = ratesPerUsd[currency];
    if (nextRate === undefined || !Number.isFinite(nextRate) || nextRate <= 0) continue;

    const [active] = await tx
      .select()
      .from(workspaceExchangeRateHistory)
      .where(
        and(
          eq(workspaceExchangeRateHistory.workspaceId, workspaceId),
          eq(workspaceExchangeRateHistory.currency, currency),
          isNull(workspaceExchangeRateHistory.effectiveTo)
        )
      )
      .orderBy(desc(workspaceExchangeRateHistory.effectiveFrom))
      .limit(1);

    if (active && Math.abs(Number(active.ratePerUsd) - nextRate) < 1e-8) {
      continue;
    }

    if (active) {
      if (active.effectiveFrom === today) {
        // Same effective date: remove today's unclosed interval before inserting updated rate
        await tx
          .delete(workspaceExchangeRateHistory)
          .where(eq(workspaceExchangeRateHistory.id, active.id));
      } else {
        await tx
          .update(workspaceExchangeRateHistory)
          .set({ effectiveTo: today })
          .where(eq(workspaceExchangeRateHistory.id, active.id));
      }
    }

    await tx.insert(workspaceExchangeRateHistory).values({
      workspaceId,
      currency,
      ratePerUsd: nextRate.toFixed(8),
      effectiveFrom: today,
      effectiveTo: null,
      source,
      createdBy: actorUserId,
    });
  }
}

/**
 * Resolves historical FX snapshot as of `paidDate` for accurate historical financial reporting.
 */
export async function resolveHistoricalFxSnapshot(
  tx: WorkspaceTx,
  workspaceId: string,
  txCurrency: CurrencyCode,
  paidDate: string,
  totalAmount: number
): Promise<{
  fxBaseCurrencySnapshot: CurrencyCode;
  fxRateToBaseSnapshot: string | null;
  fxRateEffectiveDate: string | null;
  baseAmountSnapshot: string | null;
}> {
  const [wsSet] = await tx
    .select({
      exchangeBaseCurrency: workspaceSettings.exchangeBaseCurrency,
    })
    .from(workspaceSettings)
    .where(eq(workspaceSettings.workspaceId, workspaceId))
    .limit(1);

  const baseCurrency = (wsSet?.exchangeBaseCurrency as CurrencyCode | undefined) ?? 'USD';

  if (txCurrency === baseCurrency) {
    return {
      fxBaseCurrencySnapshot: baseCurrency,
      fxRateToBaseSnapshot: '1.00000000',
      fxRateEffectiveDate: paidDate,
      baseAmountSnapshot: totalAmount.toFixed(2),
    };
  }

  const lookupRateAtDate = async (curr: CurrencyCode): Promise<{ rate: number; effectiveFrom: string }> => {
    if (curr === 'USD') {
      return { rate: 1, effectiveFrom: paidDate };
    }
    const [historical] = await tx
      .select()
      .from(workspaceExchangeRateHistory)
      .where(
        and(
          eq(workspaceExchangeRateHistory.workspaceId, workspaceId),
          eq(workspaceExchangeRateHistory.currency, curr),
          lte(workspaceExchangeRateHistory.effectiveFrom, paidDate),
          or(
            isNull(workspaceExchangeRateHistory.effectiveTo),
            gte(workspaceExchangeRateHistory.effectiveTo, paidDate)
          )
        )
      )
      .orderBy(desc(workspaceExchangeRateHistory.effectiveFrom))
      .limit(1);

    if (historical) {
      return { rate: Number(historical.ratePerUsd), effectiveFrom: historical.effectiveFrom };
    }

    // Fallback to earliest recorded rate or default table if payment predates rate configuration
    const [earliest] = await tx
      .select()
      .from(workspaceExchangeRateHistory)
      .where(
        and(
          eq(workspaceExchangeRateHistory.workspaceId, workspaceId),
          eq(workspaceExchangeRateHistory.currency, curr)
        )
      )
      .orderBy(workspaceExchangeRateHistory.effectiveFrom)
      .limit(1);

    if (earliest) {
      return { rate: Number(earliest.ratePerUsd), effectiveFrom: earliest.effectiveFrom };
    }

    return { rate: DEFAULT_RATES_PER_USD[curr], effectiveFrom: paidDate };
  };

  const fromFx = await lookupRateAtDate(txCurrency);
  const toFx = await lookupRateAtDate(baseCurrency);
  const rateToBase = toFx.rate / fromFx.rate;
  const converted = totalAmount * rateToBase;

  return {
    fxBaseCurrencySnapshot: baseCurrency,
    fxRateToBaseSnapshot: rateToBase.toFixed(8),
    fxRateEffectiveDate: fromFx.effectiveFrom,
    baseAmountSnapshot: converted.toFixed(2),
  };
}

/**
 * Synchronizes projected `expected_expense_schedules` for a subscription.
 */
export async function syncSubscriptionExpectedExpenses(
  tx: WorkspaceTx,
  sub: typeof subscriptions.$inferSelect
): Promise<void> {
  const isActive = !sub.deletedAt && !sub.archived && sub.status === 'Active';

  if (!isActive) {
    await tx
      .update(expectedExpenseSchedules)
      .set({ status: 'cancelled' })
      .where(
        and(
          eq(expectedExpenseSchedules.subscriptionId, sub.id),
          eq(expectedExpenseSchedules.status, 'projected')
        )
      );
    return;
  }

  // Cancel any stale projected schedules on different due dates
  await tx
    .update(expectedExpenseSchedules)
    .set({ status: 'cancelled' })
    .where(
      and(
        eq(expectedExpenseSchedules.subscriptionId, sub.id),
        eq(expectedExpenseSchedules.status, 'projected'),
        sql`${expectedExpenseSchedules.scheduledDueDate} <> ${sub.nextRenewalDate}`
      )
    );

  // Upsert projected schedule for current nextRenewalDate
  await tx
    .insert(expectedExpenseSchedules)
    .values({
      workspaceId: sub.workspaceId,
      subscriptionId: sub.id,
      scheduledDueDate: sub.nextRenewalDate,
      expectedAmount: sub.price,
      expectedTax: sub.taxAndFees,
      currency: sub.currency,
      status: 'projected',
    })
    .onConflictDoUpdate({
      target: [expectedExpenseSchedules.subscriptionId, expectedExpenseSchedules.scheduledDueDate],
      set: {
        expectedAmount: sub.price,
        expectedTax: sub.taxAndFees,
        currency: sub.currency,
        status: sql`CASE WHEN ${expectedExpenseSchedules.status} IN ('projected', 'cancelled') THEN 'projected' ELSE ${expectedExpenseSchedules.status} END`,
      },
    });
}
