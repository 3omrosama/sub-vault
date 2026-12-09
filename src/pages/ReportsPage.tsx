import React, { useMemo, useState } from 'react';
import {
  Bar,
  BarChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import { Download, FileSpreadsheet, Info, SlidersHorizontal } from 'lucide-react';
import { StatusLabel } from '../components/common/StatusText';
import { useSubVault } from '../context/SubVaultContext';
import { CurrencyCode } from '../types/subvault';
import {
  aggregateRecurringByCurrency,
  buildMonthlyExpenseSeries,
  calculateConvertedRecurringTotal,
  formatCurrency,
  formatDate,
  getDaysUntil,
  getEffectiveCycleTotal,
  getTodayISO,
  normalizeToAnnual,
  normalizeToMonthly,
} from '../utils/calculations';
import { ExportColumn, exportToCsv, exportToExcel } from '../utils/exporters';

type ReportTabId = 'monthly' | 'annual' | 'upcoming' | 'inventory' | 'provider' | 'expired';

export const ReportsPage: React.FC = () => {
  const {
    db,
    t,
    setActiveModule,
    getCategoryById,
    getProviderById,
    getPaymentMethodById,
    getCategoryLabel,
  } = useSubVault();

  const lang = db.settings.language;
  const isDark = db.settings.theme === 'dark';
  const exchangeConfig = db.settings.exchangeRates;
  const todayStr = getTodayISO();

  const [activeReport, setActiveReport] = useState<ReportTabId>('monthly');

  const activeSubs = useMemo(
    () => db.subscriptions.filter((s) => !s.archived && s.status === 'Active'),
    [db.subscriptions]
  );

  const currencyTotals = useMemo(
    () => aggregateRecurringByCurrency(db.subscriptions),
    [db.subscriptions]
  );

  const convertedTotals = useMemo(
    () => calculateConvertedRecurringTotal(currencyTotals, exchangeConfig),
    [currencyTotals, exchangeConfig]
  );

  // Upcoming 90-day financial obligations grouped strictly by currency
  const upcoming90dByCurrency = useMemo(() => {
    const map = new Map<CurrencyCode, { currency: CurrencyCode; amount: number; count: number }>();
    for (const sub of activeSubs) {
      const days = getDaysUntil(sub.nextRenewalDate, todayStr);
      if (days >= 0 && days <= 90) {
        const curr = map.get(sub.currency) || { currency: sub.currency, amount: 0, count: 0 };
        curr.amount += getEffectiveCycleTotal(sub);
        curr.count += 1;
        map.set(sub.currency, curr);
      }
    }
    return Array.from(map.values());
  }, [activeSubs, todayStr]);

  const availableCurrencies = useMemo(() => {
    const s = new Set<CurrencyCode>();
    db.paymentRecords.forEach((p) => s.add(p.currency));
    db.subscriptions.forEach((sub) => s.add(sub.currency));
    return Array.from(s);
  }, [db.paymentRecords, db.subscriptions]);

  const [chartCurrency, setChartCurrency] = useState<CurrencyCode | 'CONVERTED'>(
    exchangeConfig.enabled ? 'CONVERTED' : availableCurrencies[0] || 'USD'
  );
  const effectiveChartMode: CurrencyCode | 'CONVERTED' =
    chartCurrency === 'CONVERTED'
      ? exchangeConfig.enabled
        ? 'CONVERTED'
        : availableCurrencies[0] || 'USD'
      : availableCurrencies.includes(chartCurrency)
        ? chartCurrency
        : availableCurrencies[0] || 'USD';
  const effectiveChartCurrencyCode: CurrencyCode =
    effectiveChartMode === 'CONVERTED' ? exchangeConfig.baseCurrency : effectiveChartMode;

  const historicalSeries = useMemo(
    () =>
      buildMonthlyExpenseSeries(
        db.paymentRecords,
        6,
        effectiveChartMode,
        exchangeConfig,
        lang
      ),
    [db.paymentRecords, effectiveChartMode, exchangeConfig, lang]
  );

  // Build datasets for each of the 6 reports
  const monthlyExpenseRows = useMemo(
    () =>
      activeSubs.map((sub) => {
        const cycleTotal = getEffectiveCycleTotal(sub);
        return {
          id: sub.id,
          name: sub.name,
          provider: getProviderById(sub.providerId)?.name || '—',
          category: getCategoryLabel(getCategoryById(sub.categoryId)),
          billingCycle: t.cycles[sub.billingCycle],
          currency: sub.currency,
          cycleTotal,
          monthlyEquivalent: Number(
            normalizeToMonthly(cycleTotal, sub.billingCycle, sub.customCycleDays).toFixed(2)
          ),
          nextRenewalDate: sub.nextRenewalDate,
        };
      }),
    [activeSubs, getProviderById, getCategoryById, getCategoryLabel, t.cycles]
  );

  const annualExpenseRows = useMemo(
    () =>
      activeSubs.map((sub) => {
        const cycleTotal = getEffectiveCycleTotal(sub);
        return {
          id: sub.id,
          name: sub.name,
          provider: getProviderById(sub.providerId)?.name || '—',
          category: getCategoryLabel(getCategoryById(sub.categoryId)),
          billingCycle: t.cycles[sub.billingCycle],
          currency: sub.currency,
          cycleTotal,
          annualEquivalent: Number(
            normalizeToAnnual(cycleTotal, sub.billingCycle, sub.customCycleDays).toFixed(2)
          ),
          owner: t.owners[sub.owner],
        };
      }),
    [activeSubs, getProviderById, getCategoryById, getCategoryLabel, t.cycles, t.owners]
  );

  const upcomingRenewalRows = useMemo(
    () =>
      db.subscriptions
        .filter((s) => !s.archived && s.status !== 'Cancelled')
        .map((sub) => ({
          id: sub.id,
          name: sub.name,
          provider: getProviderById(sub.providerId)?.name || '—',
          nextRenewalDate: sub.nextRenewalDate,
          daysRemaining: getDaysUntil(sub.nextRenewalDate, todayStr),
          amount: Number(getEffectiveCycleTotal(sub).toFixed(2)),
          currency: sub.currency,
          autoRenewal: sub.autoRenewal ? 'Yes' : 'No',
          status: sub.status,
        }))
        .filter((r) => r.daysRemaining <= 90)
        .sort((a, b) => a.daysRemaining - b.daysRemaining),
    [db.subscriptions, getProviderById, todayStr]
  );

  const inventoryRows = useMemo(
    () =>
      db.subscriptions.map((sub) => ({
        id: sub.id,
        name: sub.name,
        provider: getProviderById(sub.providerId)?.name || '—',
        category: getCategoryLabel(getCategoryById(sub.categoryId)),
        status: sub.status,
        price: sub.price,
        taxAndFees: sub.taxAndFees,
        currency: sub.currency,
        billingCycle: sub.billingCycle,
        nextRenewalDate: sub.nextRenewalDate,
        accountEmail: sub.accountEmail,
        relatedAsset: sub.relatedAsset,
        internalReference: sub.internalReference,
        paymentMethod: getPaymentMethodById(sub.paymentMethodId)?.name || '—',
        owner: sub.owner,
        archived: sub.archived ? 'Yes' : 'No',
      })),
    [db.subscriptions, getProviderById, getCategoryById, getCategoryLabel, getPaymentMethodById]
  );

  const providerSpendingRows = useMemo(() => {
    const grouped: {
      key: string;
      provider: string;
      currency: CurrencyCode;
      activeCount: number;
      monthlyTotal: number;
      annualTotal: number;
      supportContact: string;
    }[] = [];

    for (const prov of db.providers) {
      const subs = activeSubs.filter((s) => s.providerId === prov.id);
      if (subs.length === 0) continue;
      const byCurr = new Map<CurrencyCode, { count: number; monthly: number; annual: number }>();
      for (const s of subs) {
        const tot = getEffectiveCycleTotal(s);
        const cur = byCurr.get(s.currency) || { count: 0, monthly: 0, annual: 0 };
        cur.count += 1;
        cur.monthly += normalizeToMonthly(tot, s.billingCycle, s.customCycleDays);
        cur.annual += normalizeToAnnual(tot, s.billingCycle, s.customCycleDays);
        byCurr.set(s.currency, cur);
      }
      for (const [currency, vals] of byCurr.entries()) {
        grouped.push({
          key: `${prov.id}-${currency}`,
          provider: prov.name,
          currency,
          activeCount: vals.count,
          monthlyTotal: Number(vals.monthly.toFixed(2)),
          annualTotal: Number(vals.annual.toFixed(2)),
          supportContact: prov.supportContact,
        });
      }
    }
    return grouped.sort((a, b) => b.annualTotal - a.annualTotal);
  }, [db.providers, activeSubs]);

  const expiredCancelledRows = useMemo(
    () =>
      db.subscriptions
        .filter((s) => s.status === 'Expired' || s.status === 'Cancelled')
        .map((sub) => ({
          id: sub.id,
          name: sub.name,
          provider: getProviderById(sub.providerId)?.name || '—',
          category: getCategoryLabel(getCategoryById(sub.categoryId)),
          status: sub.status,
          lastAmount: Number(getEffectiveCycleTotal(sub).toFixed(2)),
          currency: sub.currency,
          expirationDate: sub.expirationDate,
          notes: sub.notes,
        })),
    [db.subscriptions, getProviderById, getCategoryById, getCategoryLabel]
  );

  // Unified Export Dispatcher
  const handleExport = (format: 'csv' | 'xlsx') => {
    const stamp = todayStr;
    if (activeReport === 'monthly') {
      const cols: ExportColumn<(typeof monthlyExpenseRows)[number]>[] = [
        { header: 'Subscription', accessor: (r) => r.name },
        { header: 'Provider', accessor: (r) => r.provider },
        { header: 'Category', accessor: (r) => r.category },
        { header: 'Billing Cycle', accessor: (r) => r.billingCycle },
        { header: 'Currency', accessor: (r) => r.currency },
        { header: 'Cycle Total', accessor: (r) => r.cycleTotal },
        { header: 'Monthly Equivalent', accessor: (r) => r.monthlyEquivalent },
        { header: 'Next Renewal', accessor: (r) => r.nextRenewalDate },
      ];
      if (format === 'csv') exportToCsv(`subvault-monthly-expenses-${stamp}`, monthlyExpenseRows, cols);
      else exportToExcel(`subvault-monthly-expenses-${stamp}`, 'Monthly Expenses', monthlyExpenseRows, cols);
    } else if (activeReport === 'annual') {
      const cols: ExportColumn<(typeof annualExpenseRows)[number]>[] = [
        { header: 'Subscription', accessor: (r) => r.name },
        { header: 'Provider', accessor: (r) => r.provider },
        { header: 'Category', accessor: (r) => r.category },
        { header: 'Billing Cycle', accessor: (r) => r.billingCycle },
        { header: 'Currency', accessor: (r) => r.currency },
        { header: 'Cycle Total', accessor: (r) => r.cycleTotal },
        { header: 'Annual Equivalent', accessor: (r) => r.annualEquivalent },
        { header: 'Owner', accessor: (r) => r.owner },
      ];
      if (format === 'csv') exportToCsv(`subvault-annual-expenses-${stamp}`, annualExpenseRows, cols);
      else exportToExcel(`subvault-annual-expenses-${stamp}`, 'Annual Expenses', annualExpenseRows, cols);
    } else if (activeReport === 'upcoming') {
      const cols: ExportColumn<(typeof upcomingRenewalRows)[number]>[] = [
        { header: 'Subscription', accessor: (r) => r.name },
        { header: 'Provider', accessor: (r) => r.provider },
        { header: 'Renewal Date', accessor: (r) => r.nextRenewalDate },
        { header: 'Days Remaining', accessor: (r) => r.daysRemaining },
        { header: 'Amount', accessor: (r) => r.amount },
        { header: 'Currency', accessor: (r) => r.currency },
        { header: 'Auto-Renewal', accessor: (r) => r.autoRenewal },
        { header: 'Status', accessor: (r) => r.status },
      ];
      if (format === 'csv') exportToCsv(`subvault-upcoming-renewals-${stamp}`, upcomingRenewalRows, cols);
      else exportToExcel(`subvault-upcoming-renewals-${stamp}`, 'Upcoming Renewals', upcomingRenewalRows, cols);
    } else if (activeReport === 'inventory') {
      const cols: ExportColumn<(typeof inventoryRows)[number]>[] = [
        { header: 'Subscription', accessor: (r) => r.name },
        { header: 'Provider', accessor: (r) => r.provider },
        { header: 'Category', accessor: (r) => r.category },
        { header: 'Status', accessor: (r) => r.status },
        { header: 'Price', accessor: (r) => r.price },
        { header: 'Tax & Fees', accessor: (r) => r.taxAndFees },
        { header: 'Currency', accessor: (r) => r.currency },
        { header: 'Cycle', accessor: (r) => r.billingCycle },
        { header: 'Next Renewal', accessor: (r) => r.nextRenewalDate },
        { header: 'Account Email', accessor: (r) => r.accountEmail },
        { header: 'Related Asset', accessor: (r) => r.relatedAsset },
        { header: 'Internal Ref', accessor: (r) => r.internalReference },
        { header: 'Payment Method', accessor: (r) => r.paymentMethod },
        { header: 'Owner', accessor: (r) => r.owner },
        { header: 'Archived', accessor: (r) => r.archived },
      ];
      if (format === 'csv') exportToCsv(`subvault-inventory-${stamp}`, inventoryRows, cols);
      else exportToExcel(`subvault-inventory-${stamp}`, 'Subscription Inventory', inventoryRows, cols);
    } else if (activeReport === 'provider') {
      const cols: ExportColumn<(typeof providerSpendingRows)[number]>[] = [
        { header: 'Provider', accessor: (r) => r.provider },
        { header: 'Currency', accessor: (r) => r.currency },
        { header: 'Active Subscriptions', accessor: (r) => r.activeCount },
        { header: 'Monthly Spend', accessor: (r) => r.monthlyTotal },
        { header: 'Annual Spend', accessor: (r) => r.annualTotal },
        { header: 'Support Contact', accessor: (r) => r.supportContact },
      ];
      if (format === 'csv') exportToCsv(`subvault-provider-spending-${stamp}`, providerSpendingRows, cols);
      else exportToExcel(`subvault-provider-spending-${stamp}`, 'Provider Spending', providerSpendingRows, cols);
    } else {
      const cols: ExportColumn<(typeof expiredCancelledRows)[number]>[] = [
        { header: 'Subscription', accessor: (r) => r.name },
        { header: 'Provider', accessor: (r) => r.provider },
        { header: 'Category', accessor: (r) => r.category },
        { header: 'Status', accessor: (r) => r.status },
        { header: 'Last Amount', accessor: (r) => r.lastAmount },
        { header: 'Currency', accessor: (r) => r.currency },
        { header: 'Expiration Date', accessor: (r) => r.expirationDate },
        { header: 'Notes', accessor: (r) => r.notes },
      ];
      if (format === 'csv') exportToCsv(`subvault-expired-cancelled-${stamp}`, expiredCancelledRows, cols);
      else exportToExcel(`subvault-expired-cancelled-${stamp}`, 'Expired & Cancelled', expiredCancelledRows, cols);
    }
  };

  const gridStroke = isDark ? 'rgba(255,255,255,0.06)' : 'rgba(15,23,42,0.08)';
  const axisTickColor = isDark ? '#94A3B8' : '#64748B';

  const currentRowCount =
    activeReport === 'monthly'
      ? monthlyExpenseRows.length
      : activeReport === 'annual'
        ? annualExpenseRows.length
        : activeReport === 'upcoming'
          ? upcomingRenewalRows.length
          : activeReport === 'inventory'
            ? inventoryRows.length
            : activeReport === 'provider'
              ? providerSpendingRows.length
              : expiredCancelledRows.length;

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <h2 className="text-2xl font-bold tracking-tight text-zinc-900 dark:text-white">
            {t.reports.title}
          </h2>
          <p className="mt-1 text-sm text-zinc-600 dark:text-zinc-400">
            {t.reports.subtitle}
          </p>
        </div>

        <button
          type="button"
          onClick={() => setActiveModule('settings')}
          className="inline-flex h-9 items-center gap-1.5 rounded-lg border border-zinc-200 dark:border-white/10 px-3.5 text-xs font-medium text-zinc-700 dark:text-zinc-200 hover:bg-zinc-100 dark:hover:bg-white/5 self-start sm:self-auto whitespace-nowrap"
        >
          <SlidersHorizontal className="h-3.5 w-3.5 text-[#8B5CF6]" />
          <span>{t.reports.configureRates}</span>
        </button>
      </div>

      {/* Multi-Currency Integrity Banner */}
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between rounded-2xl border border-zinc-200 dark:border-white/[0.08] bg-white dark:bg-[#141418] px-4 py-3 text-xs">
        <div className="flex items-center gap-2.5 text-zinc-600 dark:text-zinc-300">
          <Info className="h-4 w-4 text-[#8B5CF6] shrink-0" />
          <span>{t.reports.currencyRuleNotice}</span>
        </div>
        <span className="font-mono text-zinc-500 dark:text-zinc-400 shrink-0">
          {exchangeConfig.enabled
            ? `${t.reports.exchangeRateActive} (${exchangeConfig.baseCurrency})`
            : t.reports.exchangeRateOff}
        </span>
      </div>

      {/* Top Financial Summary Cards */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
        {/* Recurring Totals by Currency */}
        <section className="rounded-2xl border border-zinc-200 dark:border-white/[0.08] bg-white dark:bg-[#141418] p-5">
          <h3 className="text-xs font-semibold text-zinc-500 dark:text-zinc-400 mb-3">
            {t.dashboard.spendingByCurrency}
          </h3>
          <div className="space-y-2.5">
            {currencyTotals.map((row) => (
              <div key={row.currency} className="flex items-center justify-between text-xs">
                <span className="font-mono font-semibold text-zinc-900 dark:text-white">
                  {row.currency} ({row.activeCount})
                </span>
                <span className="font-mono tabular-nums text-zinc-700 dark:text-zinc-300">
                  {formatCurrency(row.monthly, row.currency, lang)}/mo ·{' '}
                  <strong className="text-zinc-900 dark:text-white">
                    {formatCurrency(row.annual, row.currency, lang)}/yr
                  </strong>
                </span>
              </div>
            ))}
          </div>
          {convertedTotals && (
            <div className="mt-4 border-t border-zinc-200 dark:border-white/[0.07] pt-3 flex items-center justify-between text-xs">
              <span className="text-[#8B5CF6] font-medium">
                {t.dashboard.convertedEstimate} ({convertedTotals.baseCurrency})
              </span>
              <span className="font-mono font-semibold tabular-nums text-[#8B5CF6]">
                {formatCurrency(convertedTotals.monthly, convertedTotals.baseCurrency, lang)}/mo ·{' '}
                {formatCurrency(convertedTotals.annual, convertedTotals.baseCurrency, lang)}/yr
              </span>
            </div>
          )}
        </section>

        {/* Upcoming 90-Day Financial Obligations */}
        <section className="rounded-2xl border border-zinc-200 dark:border-white/[0.08] bg-white dark:bg-[#141418] p-5">
          <h3 className="text-xs font-semibold text-zinc-500 dark:text-zinc-400 mb-3">
            {t.reports.upcomingObligations}
          </h3>
          {upcoming90dByCurrency.length === 0 ? (
            <p className="text-xs text-zinc-400">—</p>
          ) : (
            <div className="space-y-2.5">
              {upcoming90dByCurrency.map((row) => (
                <div key={row.currency} className="flex items-center justify-between text-xs">
                  <span className="font-mono font-semibold text-zinc-900 dark:text-white">
                    {row.currency} · {row.count} {t.calendar.renewalsCount}
                  </span>
                  <span className="font-mono font-semibold tabular-nums text-amber-600 dark:text-amber-400">
                    {formatCurrency(row.amount, row.currency, lang)}
                  </span>
                </div>
              ))}
            </div>
          )}
        </section>

        {/* Historical Paid Expenses Chart */}
        <section className="rounded-2xl border border-zinc-200 dark:border-white/[0.08] bg-white dark:bg-[#141418] p-5">
          <div className="flex items-center justify-between gap-2 mb-3">
            <h3 className="text-xs font-semibold text-zinc-500 dark:text-zinc-400">
              {t.reports.historicalSpend}
            </h3>
            <div className="flex items-center gap-1">
              {availableCurrencies.map((c) => (
                <button
                  key={c}
                  type="button"
                  onClick={() => setChartCurrency(c)}
                  className={`rounded px-1.5 py-0.5 text-[10px] font-mono ${
                    effectiveChartMode === c
                      ? 'bg-[#7C3AED] text-white'
                      : 'text-zinc-500 hover:text-zinc-900 dark:hover:text-white'
                  }`}
                >
                  {c}
                </button>
              ))}
              {exchangeConfig.enabled && (
                <button
                  type="button"
                  onClick={() => setChartCurrency('CONVERTED')}
                  className={`rounded px-1.5 py-0.5 text-[10px] font-mono ${
                    effectiveChartMode === 'CONVERTED'
                      ? 'bg-[#7C3AED] text-white'
                      : 'text-zinc-500 hover:text-zinc-900 dark:hover:text-white'
                  }`}
                >
                  ≈{exchangeConfig.baseCurrency}
                </button>
              )}
            </div>
          </div>

          <div className="h-[125px] w-full" dir="ltr">
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={historicalSeries} margin={{ top: 4, right: 4, left: -18, bottom: 0 }}>
                <CartesianGrid strokeDasharray="3 3" stroke={gridStroke} vertical={false} />
                <XAxis
                  dataKey="label"
                  tick={{ fill: axisTickColor, fontSize: 10 }}
                  axisLine={false}
                  tickLine={false}
                />
                <YAxis
                  tick={{ fill: axisTickColor, fontSize: 10 }}
                  axisLine={false}
                  tickLine={false}
                />
                <Tooltip
                  contentStyle={{
                    backgroundColor: isDark ? '#141418' : '#FFFFFF',
                    borderColor: isDark ? 'rgba(255,255,255,0.1)' : '#E2E8F0',
                    borderRadius: '8px',
                    fontSize: '11px',
                  }}
                  formatter={(val: unknown) => [
                    formatCurrency(Number(val) || 0, effectiveChartCurrencyCode, lang),
                    effectiveChartCurrencyCode,
                  ]}
                />
                <Bar dataKey="amount" fill="#8B5CF6" radius={[4, 4, 0, 0]} />
              </BarChart>
            </ResponsiveContainer>
          </div>
        </section>
      </div>

      {/* Report Generator & Export Module */}
      <section className="rounded-2xl border border-zinc-200 dark:border-white/[0.08] bg-white dark:bg-[#141418] overflow-hidden">
        <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between border-b border-zinc-200 dark:border-white/[0.08] p-4">
          {/* 6 Report Tabs */}
          <div className="flex flex-wrap gap-1 rounded-lg bg-zinc-100 dark:bg-white/[0.04] p-1">
            {(
              [
                'monthly',
                'annual',
                'upcoming',
                'inventory',
                'provider',
                'expired',
              ] as ReportTabId[]
            ).map((tabId) => (
              <button
                key={tabId}
                type="button"
                onClick={() => setActiveReport(tabId)}
                className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap ${
                  activeReport === tabId
                    ? 'bg-[#7C3AED] text-white'
                    : 'text-zinc-600 dark:text-zinc-400 hover:text-zinc-900 dark:hover:text-white'
                }`}
              >
                {t.reports.reportTabs[tabId]}
              </button>
            ))}
          </div>

          {/* Export Buttons */}
          <div className="flex items-center gap-2 shrink-0">
            <span className="text-xs font-mono tabular-nums text-zinc-400 me-1">
              {currentRowCount} {t.reports.rowsCount}
            </span>
            <button
              type="button"
              onClick={() => handleExport('csv')}
              className="inline-flex h-9 items-center gap-1.5 rounded-lg border border-zinc-200 dark:border-white/10 px-3.5 text-xs font-medium text-zinc-700 dark:text-zinc-200 hover:bg-zinc-100 dark:hover:bg-white/5 whitespace-nowrap"
            >
              <Download className="h-3.5 w-3.5" />
              <span>{t.actions.exportCsv}</span>
            </button>
            <button
              type="button"
              onClick={() => handleExport('xlsx')}
              className="inline-flex h-9 items-center gap-1.5 rounded-lg bg-[#7C3AED] px-3.5 text-xs font-medium text-white hover:bg-[#6D28D9] whitespace-nowrap"
            >
              <FileSpreadsheet className="h-3.5 w-3.5" />
              <span>{t.actions.exportExcel}</span>
            </button>
          </div>
        </div>

        {/* Dynamic Report Preview Table */}
        <div className="overflow-x-auto">
          {currentRowCount === 0 ? (
            <div className="px-6 py-14 text-center text-sm text-zinc-500 dark:text-zinc-400">
              {t.reports.noReportRows}
            </div>
          ) : activeReport === 'monthly' ? (
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-zinc-200 dark:border-white/[0.07] bg-zinc-50/70 dark:bg-white/[0.02] text-xs text-zinc-500 dark:text-zinc-400">
                  <th className="px-4 py-3 text-start font-medium">{t.subscriptions.columns.subscription}</th>
                  <th className="px-4 py-3 text-start font-medium">{t.subscriptions.columns.provider}</th>
                  <th className="px-4 py-3 text-start font-medium">{t.subscriptions.columns.category}</th>
                  <th className="px-4 py-3 text-start font-medium">{t.subscriptions.form.billingCycle}</th>
                  <th className="px-4 py-3 text-end font-medium">{t.subscriptions.detail.cycleTotal}</th>
                  <th className="px-4 py-3 text-end font-medium">{t.subscriptions.detail.monthlyEquiv}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-zinc-100 dark:divide-white/[0.06]">
                {monthlyExpenseRows.map((row) => (
                  <tr key={row.id} className="hover:bg-zinc-50/70 dark:hover:bg-white/[0.02]">
                    <td className="px-4 py-3 font-medium text-zinc-900 dark:text-white">{row.name}</td>
                    <td className="px-4 py-3 text-zinc-600 dark:text-zinc-300">{row.provider}</td>
                    <td className="px-4 py-3 text-xs text-zinc-500 dark:text-zinc-400">{row.category}</td>
                    <td className="px-4 py-3 text-xs text-zinc-500 dark:text-zinc-400">{row.billingCycle}</td>
                    <td className="px-4 py-3 text-end font-mono tabular-nums text-zinc-700 dark:text-zinc-300">
                      {formatCurrency(row.cycleTotal, row.currency, lang)}
                    </td>
                    <td className="px-4 py-3 text-end font-mono font-semibold tabular-nums text-zinc-900 dark:text-white">
                      {formatCurrency(row.monthlyEquivalent, row.currency, lang)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : activeReport === 'annual' ? (
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-zinc-200 dark:border-white/[0.07] bg-zinc-50/70 dark:bg-white/[0.02] text-xs text-zinc-500 dark:text-zinc-400">
                  <th className="px-4 py-3 text-start font-medium">{t.subscriptions.columns.subscription}</th>
                  <th className="px-4 py-3 text-start font-medium">{t.subscriptions.columns.provider}</th>
                  <th className="px-4 py-3 text-start font-medium">{t.subscriptions.columns.owner}</th>
                  <th className="px-4 py-3 text-end font-medium">{t.subscriptions.detail.cycleTotal}</th>
                  <th className="px-4 py-3 text-end font-medium">{t.subscriptions.detail.annualEquiv}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-zinc-100 dark:divide-white/[0.06]">
                {annualExpenseRows.map((row) => (
                  <tr key={row.id} className="hover:bg-zinc-50/70 dark:hover:bg-white/[0.02]">
                    <td className="px-4 py-3 font-medium text-zinc-900 dark:text-white">{row.name}</td>
                    <td className="px-4 py-3 text-zinc-600 dark:text-zinc-300">{row.provider}</td>
                    <td className="px-4 py-3 text-xs text-zinc-500 dark:text-zinc-400">{row.owner}</td>
                    <td className="px-4 py-3 text-end font-mono tabular-nums text-zinc-700 dark:text-zinc-300">
                      {formatCurrency(row.cycleTotal, row.currency, lang)}
                    </td>
                    <td className="px-4 py-3 text-end font-mono font-semibold tabular-nums text-zinc-900 dark:text-white">
                      {formatCurrency(row.annualEquivalent, row.currency, lang)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : activeReport === 'upcoming' ? (
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-zinc-200 dark:border-white/[0.07] bg-zinc-50/70 dark:bg-white/[0.02] text-xs text-zinc-500 dark:text-zinc-400">
                  <th className="px-4 py-3 text-start font-medium">{t.subscriptions.columns.subscription}</th>
                  <th className="px-4 py-3 text-start font-medium">{t.subscriptions.columns.provider}</th>
                  <th className="px-4 py-3 text-start font-medium">{t.subscriptions.columns.nextRenewal}</th>
                  <th className="px-4 py-3 text-end font-medium">{t.subscriptions.detail.cycleTotal}</th>
                  <th className="px-4 py-3 text-start font-medium">{t.subscriptions.columns.status}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-zinc-100 dark:divide-white/[0.06]">
                {upcomingRenewalRows.map((row) => (
                  <tr key={row.id} className="hover:bg-zinc-50/70 dark:hover:bg-white/[0.02]">
                    <td className="px-4 py-3 font-medium text-zinc-900 dark:text-white">{row.name}</td>
                    <td className="px-4 py-3 text-zinc-600 dark:text-zinc-300">{row.provider}</td>
                    <td className="px-4 py-3 font-mono text-xs tabular-nums text-zinc-700 dark:text-zinc-300">
                      {formatDate(row.nextRenewalDate, lang)} ({row.daysRemaining}d)
                    </td>
                    <td className="px-4 py-3 text-end font-mono font-semibold tabular-nums text-zinc-900 dark:text-white">
                      {formatCurrency(row.amount, row.currency, lang)}
                    </td>
                    <td className="px-4 py-3">
                      <StatusLabel status={row.status} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : activeReport === 'provider' ? (
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-zinc-200 dark:border-white/[0.07] bg-zinc-50/70 dark:bg-white/[0.02] text-xs text-zinc-500 dark:text-zinc-400">
                  <th className="px-4 py-3 text-start font-medium">{t.subscriptions.columns.provider}</th>
                  <th className="px-4 py-3 text-start font-medium">{t.subscriptions.form.currency}</th>
                  <th className="px-4 py-3 text-end font-medium">{t.dashboard.activeSubscriptions}</th>
                  <th className="px-4 py-3 text-end font-medium">{t.dashboard.monthlyLabel}</th>
                  <th className="px-4 py-3 text-end font-medium">{t.dashboard.annualLabel}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-zinc-100 dark:divide-white/[0.06]">
                {providerSpendingRows.map((row) => (
                  <tr key={row.key} className="hover:bg-zinc-50/70 dark:hover:bg-white/[0.02]">
                    <td className="px-4 py-3 font-medium text-zinc-900 dark:text-white">{row.provider}</td>
                    <td className="px-4 py-3 font-mono text-xs text-zinc-500 dark:text-zinc-400">{row.currency}</td>
                    <td className="px-4 py-3 text-end font-mono tabular-nums text-zinc-700 dark:text-zinc-300">
                      {row.activeCount}
                    </td>
                    <td className="px-4 py-3 text-end font-mono tabular-nums text-zinc-700 dark:text-zinc-300">
                      {formatCurrency(row.monthlyTotal, row.currency, lang)}
                    </td>
                    <td className="px-4 py-3 text-end font-mono font-semibold tabular-nums text-zinc-900 dark:text-white">
                      {formatCurrency(row.annualTotal, row.currency, lang)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : activeReport === 'expired' ? (
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-zinc-200 dark:border-white/[0.07] bg-zinc-50/70 dark:bg-white/[0.02] text-xs text-zinc-500 dark:text-zinc-400">
                  <th className="px-4 py-3 text-start font-medium">{t.subscriptions.columns.subscription}</th>
                  <th className="px-4 py-3 text-start font-medium">{t.subscriptions.columns.provider}</th>
                  <th className="px-4 py-3 text-start font-medium">{t.subscriptions.columns.status}</th>
                  <th className="px-4 py-3 text-end font-medium">{t.subscriptions.detail.cycleTotal}</th>
                  <th className="px-4 py-3 text-start font-medium">{t.subscriptions.form.expirationDate}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-zinc-100 dark:divide-white/[0.06]">
                {expiredCancelledRows.map((row) => (
                  <tr key={row.id} className="hover:bg-zinc-50/70 dark:hover:bg-white/[0.02]">
                    <td className="px-4 py-3 font-medium text-zinc-900 dark:text-white">{row.name}</td>
                    <td className="px-4 py-3 text-zinc-600 dark:text-zinc-300">{row.provider}</td>
                    <td className="px-4 py-3">
                      <StatusLabel status={row.status} />
                    </td>
                    <td className="px-4 py-3 text-end font-mono tabular-nums text-zinc-700 dark:text-zinc-300">
                      {formatCurrency(row.lastAmount, row.currency, lang)}
                    </td>
                    <td className="px-4 py-3 font-mono text-xs text-zinc-500 dark:text-zinc-400">
                      {formatDate(row.expirationDate, lang)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : (
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-zinc-200 dark:border-white/[0.07] bg-zinc-50/70 dark:bg-white/[0.02] text-xs text-zinc-500 dark:text-zinc-400">
                  <th className="px-4 py-3 text-start font-medium">{t.subscriptions.columns.subscription}</th>
                  <th className="px-4 py-3 text-start font-medium">{t.subscriptions.columns.provider}</th>
                  <th className="px-4 py-3 text-start font-medium">{t.subscriptions.form.relatedAsset}</th>
                  <th className="px-4 py-3 text-start font-medium">{t.subscriptions.form.paymentMethod}</th>
                  <th className="px-4 py-3 text-end font-medium">{t.subscriptions.form.price}</th>
                  <th className="px-4 py-3 text-start font-medium">{t.subscriptions.columns.status}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-zinc-100 dark:divide-white/[0.06]">
                {inventoryRows.map((row) => (
                  <tr key={row.id} className="hover:bg-zinc-50/70 dark:hover:bg-white/[0.02]">
                    <td className="px-4 py-3 font-medium text-zinc-900 dark:text-white">{row.name}</td>
                    <td className="px-4 py-3 text-zinc-600 dark:text-zinc-300">{row.provider}</td>
                    <td className="px-4 py-3 font-mono text-xs text-zinc-500 dark:text-zinc-400">
                      {row.relatedAsset || '—'}
                    </td>
                    <td className="px-4 py-3 text-xs text-zinc-600 dark:text-zinc-400">
                      {row.paymentMethod}
                    </td>
                    <td className="px-4 py-3 text-end font-mono tabular-nums text-zinc-900 dark:text-white">
                      {formatCurrency(row.price + row.taxAndFees, row.currency, lang)}
                    </td>
                    <td className="px-4 py-3">
                      <StatusLabel status={row.status} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </section>
    </div>
  );
};
