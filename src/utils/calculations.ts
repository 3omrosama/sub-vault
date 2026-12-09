import {
  BillingCycle,
  CurrencyCode,
  ExchangeRatesConfig,
  NotificationItem,
  PaymentRecord,
  Subscription,
  SUPPORTED_CURRENCIES,
} from '../types/subvault';

export const CURRENCY_META: Record<
  CurrencyCode,
  { symbol: string; nameEn: string; nameAr: string; decimals: number }
> = {
  USD: { symbol: '$', nameEn: 'US Dollar', nameAr: 'دولار أمريكي', decimals: 2 },
  EUR: { symbol: '€', nameEn: 'Euro', nameAr: 'يورو', decimals: 2 },
  GBP: { symbol: '£', nameEn: 'British Pound', nameAr: 'جنيه إسترليني', decimals: 2 },
  SAR: { symbol: 'SAR ', nameEn: 'Saudi Riyal', nameAr: 'ريال سعودي', decimals: 2 },
  EGP: { symbol: 'EGP ', nameEn: 'Egyptian Pound', nameAr: 'جنيه مصري', decimals: 2 },
};

export function getTodayISO(): string {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function parseISODate(dateStr: string): Date {
  if (!dateStr) return new Date();
  const [y, m, d] = dateStr.split('-').map(Number);
  return new Date(y, (m || 1) - 1, d || 1);
}

export function toISODate(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function addDaysISO(dateStr: string, days: number): string {
  const dt = parseISODate(dateStr);
  dt.setDate(dt.getDate() + days);
  return toISODate(dt);
}

export function addMonthsISO(dateStr: string, months: number): string {
  const dt = parseISODate(dateStr);
  const originalDay = dt.getDate();
  dt.setDate(1);
  dt.setMonth(dt.getMonth() + months);
  const maxDay = new Date(dt.getFullYear(), dt.getMonth() + 1, 0).getDate();
  dt.setDate(Math.min(originalDay, maxDay));
  return toISODate(dt);
}

/**
 * Automatically calculates the next renewal date from a base date and billing cycle.
 */
export function calculateNextRenewalDate(
  fromDate: string,
  cycle: BillingCycle,
  customCycleDays?: number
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

export function getEffectiveCycleTotal(sub: Pick<Subscription, 'price' | 'taxAndFees'>): number {
  return (Number(sub.price) || 0) + (Number(sub.taxAndFees) || 0);
}

export function normalizeToMonthly(
  amount: number,
  cycle: BillingCycle,
  customCycleDays?: number
): number {
  switch (cycle) {
    case 'Monthly':
      return amount;
    case 'Quarterly':
      return amount / 3;
    case 'Semi-Annual':
      return amount / 6;
    case 'Annually':
      return amount / 12;
    case 'Biennially':
      return amount / 24;
    case 'Custom': {
      const days = Math.max(1, Number(customCycleDays) || 30);
      return (amount / days) * 30.4375;
    }
  }
}

export function normalizeToAnnual(
  amount: number,
  cycle: BillingCycle,
  customCycleDays?: number
): number {
  switch (cycle) {
    case 'Monthly':
      return amount * 12;
    case 'Quarterly':
      return amount * 4;
    case 'Semi-Annual':
      return amount * 2;
    case 'Annually':
      return amount;
    case 'Biennially':
      return amount / 2;
    case 'Custom': {
      const days = Math.max(1, Number(customCycleDays) || 30);
      return (amount / days) * 365;
    }
  }
}

export function getDaysUntil(targetDateStr: string, referenceDateStr = getTodayISO()): number {
  const target = parseISODate(targetDateStr);
  const ref = parseISODate(referenceDateStr);
  const diffMs = target.getTime() - ref.getTime();
  return Math.round(diffMs / (1000 * 60 * 60 * 24));
}

export function formatCurrency(
  amount: number,
  currency: CurrencyCode,
  language: 'en' | 'ar' = 'en'
): string {
  const safeAmount = Number.isFinite(amount) ? amount : 0;
  try {
    return new Intl.NumberFormat(language === 'ar' ? 'ar-EG' : 'en-US', {
      style: 'currency',
      currency,
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    }).format(safeAmount);
  } catch {
    const meta = CURRENCY_META[currency];
    return `${meta.symbol}${safeAmount.toFixed(2)}`;
  }
}

export function formatDate(dateStr: string, language: 'en' | 'ar' = 'en'): string {
  if (!dateStr) return '—';
  const dt = parseISODate(dateStr);
  return new Intl.DateTimeFormat(language === 'ar' ? 'ar-EG' : 'en-US', {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
  }).format(dt);
}

export interface CurrencyTotals {
  currency: CurrencyCode;
  monthly: number;
  annual: number;
  activeCount: number;
}

/**
 * Strictly separates totals by currency. Never mixes different currencies into one number.
 */
export function aggregateRecurringByCurrency(subscriptions: Subscription[]): CurrencyTotals[] {
  const map = new Map<CurrencyCode, CurrencyTotals>();

  for (const sub of subscriptions) {
    if (sub.archived || sub.status !== 'Active') continue;
    const totalPerCycle = getEffectiveCycleTotal(sub);
    const monthly = normalizeToMonthly(totalPerCycle, sub.billingCycle, sub.customCycleDays);
    const annual = normalizeToAnnual(totalPerCycle, sub.billingCycle, sub.customCycleDays);

    const current = map.get(sub.currency) || {
      currency: sub.currency,
      monthly: 0,
      annual: 0,
      activeCount: 0,
    };
    current.monthly += monthly;
    current.annual += annual;
    current.activeCount += 1;
    map.set(sub.currency, current);
  }

  return SUPPORTED_CURRENCIES.map((code) => map.get(code)).filter(
    (entry): entry is CurrencyTotals => Boolean(entry && entry.activeCount > 0)
  );
}

/**
 * Converts an amount from one currency to another strictly via configured exchange rates.
 */
export function convertCurrency(
  amount: number,
  from: CurrencyCode,
  to: CurrencyCode,
  config: ExchangeRatesConfig
): number | null {
  if (from === to) return amount;
  if (!config.enabled) return null;
  const fromRate = config.ratesPerUSD[from];
  const toRate = config.ratesPerUSD[to];
  if (!fromRate || !toRate || fromRate <= 0 || toRate <= 0) return null;
  const inUsd = amount / fromRate;
  return inUsd * toRate;
}

export function calculateConvertedRecurringTotal(
  currencyTotals: CurrencyTotals[],
  config: ExchangeRatesConfig
): { monthly: number; annual: number; baseCurrency: CurrencyCode } | null {
  if (!config.enabled) return null;
  let monthly = 0;
  let annual = 0;
  for (const row of currencyTotals) {
    const convM = convertCurrency(row.monthly, row.currency, config.baseCurrency, config);
    const convA = convertCurrency(row.annual, row.currency, config.baseCurrency, config);
    if (convM === null || convA === null) return null;
    monthly += convM;
    annual += convA;
  }
  return {
    monthly,
    annual,
    baseCurrency: config.baseCurrency,
  };
}

/**
 * Generates dynamic notifications from actual subscription renewal dates & per-subscription reminderDays.
 */
export function buildNotifications(
  subscriptions: Subscription[],
  readIds: string[],
  dismissedIds: string[],
  referenceDateStr = getTodayISO()
): NotificationItem[] {
  const readSet = new Set(readIds);
  const dismissedSet = new Set(dismissedIds);
  const items: NotificationItem[] = [];

  for (const sub of subscriptions) {
    if (sub.archived || sub.status === 'Cancelled') continue;

    const daysRemaining = getDaysUntil(sub.nextRenewalDate, referenceDateStr);
    const totalAmount = getEffectiveCycleTotal(sub);

    // Overdue or expired
    if (sub.status === 'Expired' || daysRemaining < 0) {
      const id = `notif-overdue-${sub.id}-${sub.nextRenewalDate}`;
      items.push({
        id,
        subscriptionId: sub.id,
        subscriptionName: sub.name,
        providerId: sub.providerId,
        dueDate: sub.nextRenewalDate,
        daysRemaining,
        amount: totalAmount,
        currency: sub.currency,
        severity: 'overdue',
        autoRenewal: sub.autoRenewal,
        isRead: readSet.has(id),
        isDismissed: dismissedSet.has(id),
      });
      continue;
    }

    // Check configured reminder thresholds (sorted ascending so we match the closest threshold)
    const configured = [...(sub.reminderDays || [])].sort((a, b) => a - b);
    const matchedThreshold = configured.find((threshold) => daysRemaining <= threshold);

    if (matchedThreshold !== undefined) {
      const id = `notif-due-${sub.id}-${sub.nextRenewalDate}-${matchedThreshold}`;
      items.push({
        id,
        subscriptionId: sub.id,
        subscriptionName: sub.name,
        providerId: sub.providerId,
        dueDate: sub.nextRenewalDate,
        daysRemaining,
        amount: totalAmount,
        currency: sub.currency,
        severity: daysRemaining <= 3 ? 'urgent' : 'upcoming',
        reminderThreshold: matchedThreshold,
        autoRenewal: sub.autoRenewal,
        isRead: readSet.has(id),
        isDismissed: dismissedSet.has(id),
      });
    }
  }

  return items
    .filter((item) => !item.isDismissed)
    .sort((a, b) => a.daysRemaining - b.daysRemaining);
}

/**
 * Checks whether a candidate subscription likely duplicates an existing active/pending record.
 */
export function findPotentialDuplicate(
  candidate: {
    name: string;
    providerId: string;
    accountEmail?: string;
    relatedAsset?: string;
  },
  existing: Subscription[],
  excludeId?: string
): Subscription | undefined {
  const normName = candidate.name.trim().toLowerCase();
  const normEmail = (candidate.accountEmail || '').trim().toLowerCase();
  const normAsset = (candidate.relatedAsset || '').trim().toLowerCase();

  return existing.find((sub) => {
    if (sub.id === excludeId || sub.archived) return false;
    const sameNameAndProvider =
      sub.name.trim().toLowerCase() === normName && sub.providerId === candidate.providerId;
    if (sameNameAndProvider && (!normEmail || sub.accountEmail.trim().toLowerCase() === normEmail)) {
      return true;
    }
    if (normAsset && sub.relatedAsset.trim().toLowerCase() === normAsset && sub.providerId === candidate.providerId) {
      return true;
    }
    return false;
  });
}

/**
 * Computes monthly historical spend series over the last N months, either filtered to a single currency
 * or converted to baseCurrency if exchange rates are enabled.
 */
export function buildMonthlyExpenseSeries(
  paymentRecords: PaymentRecord[],
  monthsBack: number,
  currencyMode: CurrencyCode | 'CONVERTED',
  exchangeConfig: ExchangeRatesConfig,
  language: 'en' | 'ar' = 'en'
): { monthKey: string; label: string; amount: number; count: number }[] {
  const today = parseISODate(getTodayISO());
  const buckets: { monthKey: string; label: string; amount: number; count: number }[] = [];

  for (let i = monthsBack - 1; i >= 0; i--) {
    const dt = new Date(today.getFullYear(), today.getMonth() - i, 1);
    const y = dt.getFullYear();
    const m = String(dt.getMonth() + 1).padStart(2, '0');
    const monthKey = `${y}-${m}`;
    const label = new Intl.DateTimeFormat(language === 'ar' ? 'ar-EG' : 'en-US', {
      month: 'short',
      year: '2-digit',
    }).format(dt);
    buckets.push({ monthKey, label, amount: 0, count: 0 });
  }

  const bucketMap = new Map(buckets.map((b) => [b.monthKey, b]));

  for (const rec of paymentRecords) {
    if (rec.status !== 'Paid') continue;
    const key = rec.paidDate.slice(0, 7);
    const bucket = bucketMap.get(key);
    if (!bucket) continue;

    if (currencyMode === 'CONVERTED') {
      const converted = convertCurrency(
        rec.totalAmount,
        rec.currency,
        exchangeConfig.baseCurrency,
        exchangeConfig
      );
      if (converted !== null) {
        bucket.amount += converted;
        bucket.count += 1;
      }
    } else if (rec.currency === currencyMode) {
      bucket.amount += rec.totalAmount;
      bucket.count += 1;
    }
  }

  return buckets.map((b) => ({ ...b, amount: Number(b.amount.toFixed(2)) }));
}

/**
 * Computes annual / 12-month expense trajectory across quarters or years for the Yearly toggle
 * without ever combining different currencies unless exchange rates are explicitly enabled.
 */
export function buildYearlyExpenseSeries(
  subscriptions: Subscription[],
  paymentRecords: PaymentRecord[],
  currencyMode: CurrencyCode | 'CONVERTED',
  exchangeConfig: ExchangeRatesConfig
): { label: string; amount: number }[] {
  const today = parseISODate(getTodayISO());
  const currentYear = today.getFullYear();
  const years = [currentYear - 2, currentYear - 1, currentYear, currentYear + 1];

  // Historical sums by year from actual payment records
  const historicalByYear = new Map<number, number>();
  for (const rec of paymentRecords) {
    if (rec.status !== 'Paid') continue;
    const yr = Number(rec.paidDate.slice(0, 4));
    if (!yr) continue;

    let value: number | null = null;
    if (currencyMode === 'CONVERTED') {
      value = convertCurrency(
        rec.totalAmount,
        rec.currency,
        exchangeConfig.baseCurrency,
        exchangeConfig
      );
    } else if (rec.currency === currencyMode) {
      value = rec.totalAmount;
    }

    if (value !== null) {
      historicalByYear.set(yr, (historicalByYear.get(yr) || 0) + value);
    }
  }

  // Annualized run-rate for active subscriptions for current/next year projections
  let projectedAnnualRunRate = 0;
  for (const sub of subscriptions) {
    if (sub.archived || sub.status !== 'Active') continue;
    const annual = normalizeToAnnual(
      getEffectiveCycleTotal(sub),
      sub.billingCycle,
      sub.customCycleDays
    );
    if (currencyMode === 'CONVERTED') {
      const conv = convertCurrency(
        annual,
        sub.currency,
        exchangeConfig.baseCurrency,
        exchangeConfig
      );
      if (conv !== null) projectedAnnualRunRate += conv;
    } else if (sub.currency === currencyMode) {
      projectedAnnualRunRate += annual;
    }
  }

  return years.map((yr) => {
    const recorded = historicalByYear.get(yr) || 0;
    if (yr < currentYear) {
      // If older year had no recorded payments yet, show recorded amount cleanly
      return { label: String(yr), amount: Number(recorded.toFixed(2)) };
    }
    if (yr === currentYear) {
      return {
        label: String(yr),
        amount: Number(Math.max(recorded, projectedAnnualRunRate).toFixed(2)),
      };
    }
    return {
      label: `${yr} (Est)`,
      amount: Number(projectedAnnualRunRate.toFixed(2)),
    };
  });
}

/**
 * Dynamically calculates percentage change in active subscription count compared to 30 days ago.
 */
export function computeActiveSubscriptionMoM(subscriptions: Subscription[]): number {
  const today = getTodayISO();
  const thirtyDaysAgo = addDaysISO(today, -30);

  const currentActive = subscriptions.filter((s) => !s.archived && s.status === 'Active').length;
  const previousActive = subscriptions.filter((s) => {
    if (s.archived) return false;
    const existedThen = (s.startDate || s.createdAt) <= thirtyDaysAgo;
    if (!existedThen) return false;
    if (s.status === 'Active') return true;
    // If cancelled or expired within the last 30 days, it was active 30 days ago
    if (s.updatedAt >= thirtyDaysAgo && (s.status === 'Cancelled' || s.status === 'Expired')) {
      return true;
    }
    return false;
  }).length;

  if (previousActive === 0) {
    return currentActive > 0 ? 100 : 0;
  }
  return Number((((currentActive - previousActive) / previousActive) * 100).toFixed(1));
}

export function generateId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
}
