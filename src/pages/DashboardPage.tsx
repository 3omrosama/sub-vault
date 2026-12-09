import React, { useMemo, useState } from 'react';
import {
  CartesianGrid,
  Cell,
  Line,
  LineChart,
  Pie,
  PieChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import {
  AlertTriangle,
  ArrowDownRight,
  ArrowRight,
  ArrowUpDown,
  ArrowUpRight,
  CalendarClock,
  Layers,
  Plus,
  Search,
} from 'lucide-react';
import { RenewalCountdownText, StatusLabel } from '../components/common/StatusText';
import { useSubVault } from '../context/SubVaultContext';
import { CurrencyCode, SubscriptionStatus } from '../types/subvault';
import {
  aggregateRecurringByCurrency,
  buildMonthlyExpenseSeries,
  buildYearlyExpenseSeries,
  calculateConvertedRecurringTotal,
  computeActiveSubscriptionMoM,
  formatCurrency,
  formatDate,
  getDaysUntil,
  getEffectiveCycleTotal,
} from '../utils/calculations';

type DateFilterOption = 'ALL' | '7D' | '30D' | 'OVERDUE';
type TableSortField = 'name' | 'amount' | 'nextRenewalDate' | 'status';

const DONUT_PALETTE = [
  '#8B5CF6',
  '#A78BFA',
  '#6366F1',
  '#C084FC',
  '#38BDF8',
  '#10B981',
  '#F59E0B',
  '#EC4899',
  '#64748B',
];

export const DashboardPage: React.FC = () => {
  const {
    db,
    t,
    setActiveModule,
    navigateToSubscriptionsWithFilter,
    setInspectedSubscriptionId,
    openAddSubscription,
    getCategoryById,
    getProviderById,
    getCategoryLabel,
  } = useSubVault();

  const lang = db.settings.language;
  const isDark = db.settings.theme === 'dark';
  const exchangeConfig = db.settings.exchangeRates;

  // Core non-archived subscription metrics
  const visibleSubs = useMemo(
    () => db.subscriptions.filter((s) => !s.archived),
    [db.subscriptions]
  );

  const activeSubs = useMemo(
    () => visibleSubs.filter((s) => s.status === 'Active'),
    [visibleSubs]
  );

  const momDelta = useMemo(
    () => computeActiveSubscriptionMoM(db.subscriptions),
    [db.subscriptions]
  );

  const overdueSubs = useMemo(
    () =>
      visibleSubs.filter(
        (s) =>
          s.status === 'Expired' ||
          (s.status !== 'Cancelled' && getDaysUntil(s.nextRenewalDate) < 0)
      ),
    [visibleSubs]
  );

  const upcoming30d = useMemo(
    () =>
      visibleSubs
        .filter((s) => s.status !== 'Cancelled')
        .map((sub) => ({ sub, days: getDaysUntil(sub.nextRenewalDate) }))
        .filter((item) => item.days >= 0 && item.days <= 30)
        .sort((a, b) => a.days - b.days),
    [visibleSubs]
  );

  // Quick Actions / Upcoming Renewals list (overdue first, then chronological upcoming)
  const renewalFeed = useMemo(
    () =>
      visibleSubs
        .filter((s) => s.status !== 'Cancelled')
        .map((sub) => ({ sub, days: getDaysUntil(sub.nextRenewalDate) }))
        .sort((a, b) => a.days - b.days),
    [visibleSubs]
  );

  // Multi-currency recurring summaries
  const currencyTotals = useMemo(
    () => aggregateRecurringByCurrency(db.subscriptions),
    [db.subscriptions]
  );

  const convertedTotals = useMemo(
    () => calculateConvertedRecurringTotal(currencyTotals, exchangeConfig),
    [currencyTotals, exchangeConfig]
  );

  const availableCurrencies = useMemo(() => {
    const set = new Set<CurrencyCode>();
    db.subscriptions.forEach((s) => set.add(s.currency));
    db.paymentRecords.forEach((p) => set.add(p.currency));
    return Array.from(set);
  }, [db.subscriptions, db.paymentRecords]);

  // Expenses Tracker controls
  const [timeframe, setTimeframe] = useState<'monthly' | 'yearly'>('monthly');
  const [selectedCurrency, setSelectedCurrency] = useState<CurrencyCode | 'CONVERTED'>(
    exchangeConfig.enabled ? 'CONVERTED' : availableCurrencies[0] || 'USD'
  );

  const effectiveCurrencyMode: CurrencyCode | 'CONVERTED' =
    selectedCurrency === 'CONVERTED'
      ? exchangeConfig.enabled
        ? 'CONVERTED'
        : availableCurrencies[0] || 'USD'
      : availableCurrencies.includes(selectedCurrency)
        ? selectedCurrency
        : availableCurrencies[0] || 'USD';

  const displayCurrencyCode: CurrencyCode =
    effectiveCurrencyMode === 'CONVERTED'
      ? exchangeConfig.baseCurrency
      : effectiveCurrencyMode;

  const expenseChartData = useMemo(() => {
    if (timeframe === 'monthly') {
      return buildMonthlyExpenseSeries(
        db.paymentRecords,
        6,
        effectiveCurrencyMode,
        exchangeConfig,
        lang
      );
    }
    return buildYearlyExpenseSeries(
      db.subscriptions,
      db.paymentRecords,
      effectiveCurrencyMode,
      exchangeConfig
    );
  }, [timeframe, db.paymentRecords, db.subscriptions, effectiveCurrencyMode, exchangeConfig, lang]);

  const currentModeTotal = useMemo(() => {
    if (effectiveCurrencyMode === 'CONVERTED' && convertedTotals) {
      return timeframe === 'monthly' ? convertedTotals.monthly : convertedTotals.annual;
    }
    const row = currencyTotals.find((c) => c.currency === displayCurrencyCode);
    if (!row) return 0;
    return timeframe === 'monthly' ? row.monthly : row.annual;
  }, [effectiveCurrencyMode, convertedTotals, currencyTotals, displayCurrencyCode, timeframe]);

  // Row 2 Left+Center: Subscription List state & filters
  const [tableSearch, setTableSearch] = useState('');
  const [dateFilter, setDateFilter] = useState<DateFilterOption>('ALL');
  const [categoryFilter, setCategoryFilter] = useState<string>('ALL');
  const [statusFilter, setStatusFilter] = useState<string>('ALL');
  const [sortField, setSortField] = useState<TableSortField>('nextRenewalDate');
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('asc');

  const filteredTableSubs = useMemo(() => {
    const q = tableSearch.trim().toLowerCase();
    return visibleSubs
      .filter((sub) => {
        if (categoryFilter !== 'ALL' && sub.categoryId !== categoryFilter) return false;
        if (statusFilter !== 'ALL' && sub.status !== statusFilter) return false;

        const days = getDaysUntil(sub.nextRenewalDate);
        if (dateFilter === '7D' && !(days >= 0 && days <= 7)) return false;
        if (dateFilter === '30D' && !(days >= 0 && days <= 30)) return false;
        if (dateFilter === 'OVERDUE' && !(days < 0 || sub.status === 'Expired')) return false;

        if (q) {
          const provName = getProviderById(sub.providerId)?.name.toLowerCase() || '';
          const catName = getCategoryLabel(getCategoryById(sub.categoryId)).toLowerCase();
          const match =
            sub.name.toLowerCase().includes(q) ||
            provName.includes(q) ||
            catName.includes(q) ||
            sub.relatedAsset.toLowerCase().includes(q);
          if (!match) return false;
        }
        return true;
      })
      .sort((a, b) => {
        let cmp = 0;
        if (sortField === 'name') cmp = a.name.localeCompare(b.name);
        else if (sortField === 'amount')
          cmp = getEffectiveCycleTotal(a) - getEffectiveCycleTotal(b);
        else if (sortField === 'nextRenewalDate')
          cmp = a.nextRenewalDate.localeCompare(b.nextRenewalDate);
        else if (sortField === 'status') cmp = a.status.localeCompare(b.status);
        return sortDir === 'asc' ? cmp : -cmp;
      });
  }, [
    visibleSubs,
    tableSearch,
    dateFilter,
    categoryFilter,
    statusFilter,
    sortField,
    sortDir,
    getProviderById,
    getCategoryById,
    getCategoryLabel,
  ]);

  const toggleTableSort = (field: TableSortField) => {
    if (sortField === field) {
      setSortDir((prev) => (prev === 'asc' ? 'desc' : 'asc'));
    } else {
      setSortField(field);
      setSortDir('asc');
    }
  };

  // Row 2 Right: Subscription Distribution Donut Chart by Category
  const distributionData = useMemo(() => {
    const counts = new Map<
      string,
      { categoryId: string; name: string; count: number; color: string }
    >();

    for (const sub of visibleSubs) {
      const cat = getCategoryById(sub.categoryId);
      const entry = counts.get(sub.categoryId) || {
        categoryId: sub.categoryId,
        name: getCategoryLabel(cat),
        count: 0,
        color: cat?.color || '#8B5CF6',
      };
      entry.count += 1;
      counts.set(sub.categoryId, entry);
    }

    const total = visibleSubs.length || 1;
    return Array.from(counts.values())
      .sort((a, b) => b.count - a.count)
      .map((item, index) => ({
        ...item,
        color: DONUT_PALETTE[index % DONUT_PALETTE.length],
        percent: Math.round((item.count / total) * 100),
      }));
  }, [visibleSubs, getCategoryById, getCategoryLabel]);

  const gridStroke = isDark ? 'rgba(255,255,255,0.06)' : 'rgba(24,24,27,0.08)';
  const axisTickColor = isDark ? '#71717A' : '#71717A';

  const cardClass =
    'rounded-2xl border border-zinc-200 dark:border-white/[0.08] bg-white dark:bg-[#141418] transition-colors';
  const selectClass =
    'h-8 rounded-xl border border-zinc-200 dark:border-white/[0.08] bg-zinc-50 dark:bg-[#1B1B21] px-2.5 text-xs text-zinc-700 dark:text-zinc-200 focus:border-[#8B5CF6] focus:outline-none';

  return (
    <div className="space-y-6">
      {/* FIRST ROW: 3-Column Reference Layout (Left Stacked KPIs | Center Expenses Tracker | Right Upcoming Renewals) */}
      <div className="grid grid-cols-1 gap-5 xl:grid-cols-12 items-stretch">
        {/* LEFT COLUMN (3 cols): Two Stacked Statistic Cards */}
        <div className="xl:col-span-3 flex flex-col gap-5">
          {/* Card 1: Total Subscriptions */}
          <button
            type="button"
            onClick={() => navigateToSubscriptionsWithFilter({ status: 'Active' })}
            className={`${cardClass} group flex-1 p-5 text-start flex flex-col justify-between hover:border-[#8B5CF6]/50`}
          >
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-medium text-zinc-500 dark:text-zinc-400">
                {t.dashboard.activeSubscriptions}
              </span>
              <span className="flex h-9 w-9 items-center justify-center rounded-xl bg-[#8B5CF6]/12 text-[#8B5CF6] group-hover:bg-[#8B5CF6] group-hover:text-white transition-colors">
                <Layers className="h-4.5 w-4.5" />
              </span>
            </div>

            <div className="mt-4">
              <div className="flex items-baseline gap-2.5">
                <span className="text-4xl font-bold font-mono tabular-nums tracking-tight text-zinc-900 dark:text-white">
                  {activeSubs.length}
                </span>
                <span className="text-xs text-zinc-500 dark:text-zinc-400">
                  / {visibleSubs.length}
                </span>
              </div>

              <div className="mt-3 flex items-center gap-1.5 text-xs">
                {momDelta >= 0 ? (
                  <ArrowUpRight className="h-3.5 w-3.5 text-emerald-500 shrink-0" />
                ) : (
                  <ArrowDownRight className="h-3.5 w-3.5 text-red-500 shrink-0" />
                )}
                <span
                  className={`font-mono font-semibold tabular-nums ${
                    momDelta >= 0
                      ? 'text-emerald-600 dark:text-emerald-400'
                      : 'text-red-600 dark:text-red-400'
                  }`}
                >
                  {momDelta > 0 ? `+${momDelta}%` : `${momDelta}%`}
                </span>
                <span className="text-zinc-500 dark:text-zinc-400 truncate">
                  {t.dashboard.vsLastMonth}
                </span>
              </div>
            </div>
          </button>

          {/* Card 2: Upcoming Renewals & Overdue */}
          <div className={`${cardClass} flex-1 p-5 flex flex-col justify-between hover:border-[#8B5CF6]/50`}>
            <button
              type="button"
              onClick={() => setActiveModule('calendar')}
              className="w-full text-start focus-visible:outline-none"
            >
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-medium text-zinc-500 dark:text-zinc-400">
                  {t.dashboard.upcomingRenewals}
                </span>
                <span className="flex h-9 w-9 items-center justify-center rounded-xl bg-amber-500/12 text-amber-500">
                  <CalendarClock className="h-4.5 w-4.5" />
                </span>
              </div>

              <div className="mt-4 flex items-baseline gap-2">
                <span className="text-4xl font-bold font-mono tabular-nums tracking-tight text-zinc-900 dark:text-white">
                  {upcoming30d.length}
                </span>
                <span className="text-xs text-zinc-500 dark:text-zinc-400">
                  {t.dashboard.dateFilter30d}
                </span>
              </div>
            </button>

            <div className="mt-3 pt-3 border-t border-zinc-200 dark:border-white/[0.06] flex items-center justify-between text-xs">
              <button
                type="button"
                onClick={() => navigateToSubscriptionsWithFilter({ status: 'Expired' })}
                className="inline-flex items-center gap-1.5 font-medium text-red-600 dark:text-red-400 hover:underline"
              >
                <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                <span className="font-mono tabular-nums">{overdueSubs.length}</span>
                <span>{t.dashboard.overdueSubscriptions}</span>
              </button>

              <button
                type="button"
                onClick={() => setActiveModule('calendar')}
                className="text-[#8B5CF6] hover:text-[#A78BFA] font-medium"
              >
                {t.nav.calendar}
              </button>
            </div>
          </div>
        </div>

        {/* CENTER COLUMN (6 cols): Expenses Tracker Line Chart */}
        <section className={`${cardClass} xl:col-span-6 p-5 sm:p-6 flex flex-col justify-between`}>
          <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
            <div>
              <h2 className="text-base font-semibold text-zinc-900 dark:text-white">
                {t.dashboard.expensesTracker}
              </h2>
              <div className="mt-1.5 flex flex-wrap items-baseline gap-2">
                <span className="text-2xl font-bold font-mono tabular-nums text-zinc-900 dark:text-white">
                  {formatCurrency(currentModeTotal, displayCurrencyCode, lang)}
                </span>
                <span className="text-xs text-zinc-500 dark:text-zinc-400">
                  / {timeframe === 'monthly' ? t.dashboard.monthlyLabel : t.dashboard.annualLabel}
                  {effectiveCurrencyMode === 'CONVERTED'
                    ? ` · ${t.dashboard.convertedEstimate}`
                    : ` · ${displayCurrencyCode}`}
                </span>
              </div>
            </div>

            {/* Right controls: Currency Switch + Monthly/Yearly Toggle */}
            <div className="flex flex-wrap items-center gap-2">
              <div className="inline-flex items-center rounded-xl bg-zinc-100 dark:bg-[#1B1B21] p-1">
                {availableCurrencies.map((code) => (
                  <button
                    key={code}
                    type="button"
                    onClick={() => setSelectedCurrency(code)}
                    className={`rounded-lg px-2 py-1 text-[11px] font-mono font-medium transition-colors whitespace-nowrap ${
                      effectiveCurrencyMode === code
                        ? 'bg-[#7C3AED] text-white'
                        : 'text-zinc-500 dark:text-zinc-400 hover:text-zinc-900 dark:hover:text-white'
                    }`}
                  >
                    {code}
                  </button>
                ))}
                {exchangeConfig.enabled && (
                  <button
                    type="button"
                    onClick={() => setSelectedCurrency('CONVERTED')}
                    className={`rounded-lg px-2 py-1 text-[11px] font-mono font-medium transition-colors whitespace-nowrap ${
                      effectiveCurrencyMode === 'CONVERTED'
                        ? 'bg-[#7C3AED] text-white'
                        : 'text-zinc-500 dark:text-zinc-400 hover:text-zinc-900 dark:hover:text-white'
                    }`}
                  >
                    ≈{exchangeConfig.baseCurrency}
                  </button>
                )}
              </div>

              <div className="inline-flex items-center rounded-xl bg-zinc-100 dark:bg-[#1B1B21] p-1">
                <button
                  type="button"
                  onClick={() => setTimeframe('monthly')}
                  className={`rounded-lg px-2.5 py-1 text-xs font-medium transition-colors whitespace-nowrap ${
                    timeframe === 'monthly'
                      ? 'bg-white dark:bg-[#272730] text-zinc-900 dark:text-white shadow-xs'
                      : 'text-zinc-500 dark:text-zinc-400 hover:text-zinc-900 dark:hover:text-white'
                  }`}
                >
                  {t.dashboard.monthlyToggle}
                </button>
                <button
                  type="button"
                  onClick={() => setTimeframe('yearly')}
                  className={`rounded-lg px-2.5 py-1 text-xs font-medium transition-colors whitespace-nowrap ${
                    timeframe === 'yearly'
                      ? 'bg-white dark:bg-[#272730] text-zinc-900 dark:text-white shadow-xs'
                      : 'text-zinc-500 dark:text-zinc-400 hover:text-zinc-900 dark:hover:text-white'
                  }`}
                >
                  {t.dashboard.yearlyToggle}
                </button>
              </div>
            </div>
          </div>

          <div className="mt-5 h-[240px] w-full" dir="ltr">
            <ResponsiveContainer width="100%" height="100%">
              <LineChart
                data={expenseChartData}
                margin={{ top: 10, right: 16, left: 0, bottom: 0 }}
              >
                <CartesianGrid strokeDasharray="3 3" stroke={gridStroke} vertical={false} />
                <XAxis
                  dataKey="label"
                  tick={{ fill: axisTickColor, fontSize: 12 }}
                  axisLine={false}
                  tickLine={false}
                />
                <YAxis
                  tick={{ fill: axisTickColor, fontSize: 12 }}
                  axisLine={false}
                  tickLine={false}
                  width={56}
                />
                <Tooltip
                  contentStyle={{
                    backgroundColor: isDark ? '#141418' : '#FFFFFF',
                    borderColor: isDark ? 'rgba(255,255,255,0.1)' : '#E4E4E7',
                    borderRadius: '12px',
                    fontSize: '12px',
                    color: isDark ? '#FAFAFA' : '#09090B',
                  }}
                  formatter={(value: unknown) => [
                    formatCurrency(Number(value) || 0, displayCurrencyCode, lang),
                    timeframe === 'monthly'
                      ? t.dashboard.monthlyLabel
                      : t.dashboard.annualLabel,
                  ]}
                />
                <Line
                  type="monotone"
                  dataKey="amount"
                  stroke="#8B5CF6"
                  strokeWidth={2.75}
                  dot={{ r: 3.5, fill: '#8B5CF6', strokeWidth: 0 }}
                  activeDot={{
                    r: 6,
                    fill: '#8B5CF6',
                    stroke: isDark ? '#141418' : '#FFFFFF',
                    strokeWidth: 2.5,
                  }}
                />
              </LineChart>
            </ResponsiveContainer>
          </div>

          {/* Native Multi-Currency Breakdown Footer */}
          <div className="mt-4 pt-3 border-t border-zinc-200 dark:border-white/[0.06] flex flex-wrap items-center justify-between gap-2 text-xs">
            <div className="flex flex-wrap items-center gap-3 text-zinc-500 dark:text-zinc-400">
              {currencyTotals.map((row) => (
                <span key={row.currency} className="font-mono tabular-nums">
                  <strong className="text-zinc-800 dark:text-zinc-200">{row.currency}:</strong>{' '}
                  {formatCurrency(
                    timeframe === 'monthly' ? row.monthly : row.annual,
                    row.currency,
                    lang
                  )}
                </span>
              ))}
            </div>
            {!exchangeConfig.enabled && currencyTotals.length > 1 && (
              <button
                type="button"
                onClick={() => setActiveModule('settings')}
                className="text-[#8B5CF6] hover:text-[#A78BFA] font-medium"
              >
                {t.reports.configureRates}
              </button>
            )}
          </div>
        </section>

        {/* RIGHT COLUMN (3 cols): Quick Actions / Upcoming Renewals */}
        <section className={`${cardClass} xl:col-span-3 p-5 flex flex-col`}>
          <div className="flex items-center justify-between gap-2 mb-4">
            <h2 className="text-base font-semibold text-zinc-900 dark:text-white truncate">
              {t.dashboard.quickActionsRenewals}
            </h2>
            <button
              type="button"
              onClick={openAddSubscription}
              title={t.actions.addSubscription}
              className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-[#8B5CF6]/15 text-[#8B5CF6] hover:bg-[#7C3AED] hover:text-white transition-colors"
            >
              <Plus className="h-4 w-4" />
            </button>
          </div>

          <div className="flex-1 overflow-y-auto max-h-[304px] space-y-2 pe-1">
            {renewalFeed.length === 0 ? (
              <p className="py-10 text-center text-xs text-zinc-500 dark:text-zinc-400">
                {t.dashboard.noUpcoming}
              </p>
            ) : (
              renewalFeed.map(({ sub, days }) => {
                const prov = getProviderById(sub.providerId);
                const isOverdue = days < 0 || sub.status === 'Expired';
                const isUrgent = !isOverdue && days <= 7;

                return (
                  <button
                    key={sub.id}
                    type="button"
                    onClick={() => setInspectedSubscriptionId(sub.id)}
                    className="flex w-full items-center justify-between gap-2.5 rounded-xl border border-transparent bg-zinc-50/80 dark:bg-[#1B1B21]/70 p-2.5 text-start hover:border-[#8B5CF6]/40 hover:bg-zinc-100 dark:hover:bg-[#202028] transition-colors"
                  >
                    <div className="flex items-center gap-2.5 min-w-0">
                      <span
                        className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl text-xs font-bold text-white"
                        style={{ backgroundColor: prov?.logoColor || '#8B5CF6' }}
                      >
                        {prov?.logoText || 'SV'}
                      </span>
                      <div className="min-w-0">
                        <p className="truncate text-xs font-semibold text-zinc-900 dark:text-white">
                          {sub.name}
                        </p>
                        <p className="truncate text-[11px] text-zinc-500 dark:text-zinc-400">
                          {prov?.name}
                        </p>
                      </div>
                    </div>

                    <div className="text-end shrink-0">
                      <p
                        className={`text-[11px] font-mono font-semibold tabular-nums whitespace-nowrap ${
                          isOverdue
                            ? 'text-red-600 dark:text-red-400'
                            : isUrgent
                              ? 'text-amber-600 dark:text-amber-400'
                              : 'text-[#8B5CF6] dark:text-[#C4B5FD]'
                        }`}
                      >
                        {isOverdue
                          ? `-${Math.abs(days)}d`
                          : days === 0
                            ? t.dashboard.dueToday
                            : `${days}d`}
                      </p>
                      <p className="text-[11px] font-mono tabular-nums text-zinc-500 dark:text-zinc-400">
                        {formatCurrency(getEffectiveCycleTotal(sub), sub.currency, lang)}
                      </p>
                    </div>
                  </button>
                );
              })
            )}
          </div>
        </section>
      </div>

      {/* SECOND ROW: Left & Center Subscription List Table (8 cols) | Right Subscription Distribution Donut (4 cols) */}
      <div className="grid grid-cols-1 gap-5 xl:grid-cols-12 items-stretch">
        {/* LEFT + CENTER (8 cols): Subscription List */}
        <section className={`${cardClass} xl:col-span-8 flex flex-col overflow-hidden`}>
          <div className="flex flex-col gap-3 border-b border-zinc-200 dark:border-white/[0.06] p-5">
            <div className="flex items-center justify-between gap-3">
              <h2 className="text-base font-semibold text-zinc-900 dark:text-white">
                {t.dashboard.subscriptionList}
              </h2>
              <button
                type="button"
                onClick={() => setActiveModule('subscriptions')}
                className="inline-flex items-center gap-1 text-xs font-medium text-[#8B5CF6] hover:text-[#A78BFA] whitespace-nowrap"
              >
                <span>{t.dashboard.viewAll}</span>
                <ArrowRight className="h-3.5 w-3.5 rtl:rotate-180" />
              </button>
            </div>

            {/* Search, Date Filter, Category Filter, Status Filter */}
            <div className="flex flex-wrap items-center gap-2">
              <div className="relative flex-1 min-w-[180px]">
                <Search className="pointer-events-none absolute start-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-zinc-400" />
                <input
                  type="text"
                  value={tableSearch}
                  onChange={(e) => setTableSearch(e.target.value)}
                  placeholder={t.subscriptions.searchPlaceholder}
                  className="h-8 w-full rounded-xl border border-zinc-200 dark:border-white/[0.08] bg-zinc-50 dark:bg-[#1B1B21] ps-8 pe-3 text-xs text-zinc-900 dark:text-white placeholder:text-zinc-400 focus:border-[#8B5CF6] focus:outline-none"
                />
              </div>

              <select
                value={dateFilter}
                onChange={(e) => setDateFilter(e.target.value as DateFilterOption)}
                className={selectClass}
                aria-label="Date filter"
              >
                <option value="ALL">{t.dashboard.dateFilterAll}</option>
                <option value="7D">{t.dashboard.dateFilter7d}</option>
                <option value="30D">{t.dashboard.dateFilter30d}</option>
                <option value="OVERDUE">{t.dashboard.dateFilterOverdue}</option>
              </select>

              <select
                value={categoryFilter}
                onChange={(e) => setCategoryFilter(e.target.value)}
                className={selectClass}
                aria-label={t.subscriptions.columns.category}
              >
                <option value="ALL">{t.subscriptions.allCategories}</option>
                {db.categories.map((cat) => (
                  <option key={cat.id} value={cat.id}>
                    {getCategoryLabel(cat)}
                  </option>
                ))}
              </select>

              <select
                value={statusFilter}
                onChange={(e) => setStatusFilter(e.target.value)}
                className={selectClass}
                aria-label={t.subscriptions.columns.status}
              >
                <option value="ALL">{t.subscriptions.allStatuses}</option>
                {(['Active', 'Pending', 'Expired', 'Cancelled'] as SubscriptionStatus[]).map(
                  (st) => (
                    <option key={st} value={st}>
                      {t.statuses[st]}
                    </option>
                  )
                )}
              </select>
            </div>
          </div>

          {/* Interactive Table */}
          <div className="overflow-x-auto flex-1">
            {filteredTableSubs.length === 0 ? (
              <div className="px-6 py-12 text-center text-xs text-zinc-500 dark:text-zinc-400">
                {t.subscriptions.emptyTitle}
              </div>
            ) : (
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-zinc-200 dark:border-white/[0.06] bg-zinc-50/70 dark:bg-[#18181E] text-xs font-medium text-zinc-500 dark:text-zinc-400">
                    <th className="px-4 py-3 text-start">
                      <button
                        type="button"
                        onClick={() => toggleTableSort('name')}
                        className="inline-flex items-center gap-1 hover:text-zinc-900 dark:hover:text-white"
                      >
                        <span>
                          {t.subscriptions.columns.subscription} / {t.subscriptions.columns.provider}
                        </span>
                        <ArrowUpDown className="h-3 w-3" />
                      </button>
                    </th>
                    <th className="px-4 py-3 text-start">{t.subscriptions.columns.category}</th>
                    <th className="px-4 py-3 text-end">
                      <button
                        type="button"
                        onClick={() => toggleTableSort('amount')}
                        className="inline-flex items-center gap-1 hover:text-zinc-900 dark:hover:text-white"
                      >
                        <span>{t.invoices.amount}</span>
                        <ArrowUpDown className="h-3 w-3" />
                      </button>
                    </th>
                    <th className="px-4 py-3 text-start">{t.subscriptions.form.billingCycle}</th>
                    <th className="px-4 py-3 text-start">
                      <button
                        type="button"
                        onClick={() => toggleTableSort('nextRenewalDate')}
                        className="inline-flex items-center gap-1 hover:text-zinc-900 dark:hover:text-white"
                      >
                        <span>{t.subscriptions.columns.nextRenewal}</span>
                        <ArrowUpDown className="h-3 w-3" />
                      </button>
                    </th>
                    <th className="px-4 py-3 text-start">
                      <button
                        type="button"
                        onClick={() => toggleTableSort('status')}
                        className="inline-flex items-center gap-1 hover:text-zinc-900 dark:hover:text-white"
                      >
                        <span>{t.dashboard.paymentStatus}</span>
                        <ArrowUpDown className="h-3 w-3" />
                      </button>
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-zinc-100 dark:divide-white/[0.05]">
                  {filteredTableSubs.slice(0, 7).map((sub) => {
                    const prov = getProviderById(sub.providerId);
                    const cat = getCategoryById(sub.categoryId);
                    const daysLeft = getDaysUntil(sub.nextRenewalDate);
                    const total = getEffectiveCycleTotal(sub);

                    return (
                      <tr
                        key={sub.id}
                        onClick={() => setInspectedSubscriptionId(sub.id)}
                        className="cursor-pointer hover:bg-zinc-50 dark:hover:bg-white/[0.03] transition-colors"
                      >
                        <td className="px-4 py-3 max-w-[230px]">
                          <div className="flex items-center gap-2.5 min-w-0">
                            <span
                              className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-[10px] font-bold text-white"
                              style={{ backgroundColor: prov?.logoColor || '#8B5CF6' }}
                            >
                              {prov?.logoText || 'SV'}
                            </span>
                            <div className="min-w-0">
                              <p className="truncate text-xs font-semibold text-zinc-900 dark:text-white">
                                {sub.name}
                              </p>
                              <p className="truncate text-[11px] text-zinc-500 dark:text-zinc-400">
                                {prov?.name}
                              </p>
                            </div>
                          </div>
                        </td>
                        <td className="px-4 py-3 whitespace-nowrap text-xs text-zinc-600 dark:text-zinc-400">
                          {getCategoryLabel(cat)}
                        </td>
                        <td className="px-4 py-3 text-end whitespace-nowrap font-mono text-xs font-semibold tabular-nums text-zinc-900 dark:text-white">
                          {formatCurrency(total, sub.currency, lang)}
                        </td>
                        <td className="px-4 py-3 whitespace-nowrap text-xs text-zinc-500 dark:text-zinc-400">
                          {t.cycles[sub.billingCycle]}
                        </td>
                        <td className="px-4 py-3 whitespace-nowrap">
                          <p className="font-mono text-xs tabular-nums text-zinc-800 dark:text-zinc-200">
                            {formatDate(sub.nextRenewalDate, lang)}
                          </p>
                          <RenewalCountdownText daysRemaining={daysLeft} status={sub.status} />
                        </td>
                        <td className="px-4 py-3 whitespace-nowrap">
                          <StatusLabel status={sub.status} />
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            )}
          </div>
        </section>

        {/* RIGHT COLUMN (4 cols): Subscription Distribution Donut Chart */}
        <section className={`${cardClass} xl:col-span-4 p-5 sm:p-6 flex flex-col justify-between`}>
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-base font-semibold text-zinc-900 dark:text-white">
              {t.dashboard.subscriptionDistribution}
            </h2>
            <button
              type="button"
              onClick={() => setActiveModule('categories')}
              className="text-xs font-medium text-[#8B5CF6] hover:text-[#A78BFA]"
            >
              {t.nav.categories}
            </button>
          </div>

          {/* Donut Chart with Centered Total */}
          <div className="relative my-3 h-[210px] w-full" dir="ltr">
            <ResponsiveContainer width="100%" height="100%">
              <PieChart>
                <Pie
                  data={distributionData}
                  dataKey="count"
                  nameKey="name"
                  cx="50%"
                  cy="50%"
                  innerRadius={62}
                  outerRadius={88}
                  paddingAngle={3}
                  stroke="none"
                >
                  {distributionData.map((entry) => (
                    <Cell
                      key={entry.categoryId}
                      fill={entry.color}
                      style={{ cursor: 'pointer' }}
                      onClick={() =>
                        navigateToSubscriptionsWithFilter({ categoryId: entry.categoryId })
                      }
                    />
                  ))}
                </Pie>
                <Tooltip
                  contentStyle={{
                    backgroundColor: isDark ? '#141418' : '#FFFFFF',
                    borderColor: isDark ? 'rgba(255,255,255,0.1)' : '#E4E4E7',
                    borderRadius: '10px',
                    fontSize: '12px',
                    color: isDark ? '#FAFAFA' : '#09090B',
                  }}
                />
              </PieChart>
            </ResponsiveContainer>

            {/* Center Donut Metric */}
            <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center">
              <span className="text-3xl font-bold font-mono tabular-nums text-zinc-900 dark:text-white">
                {visibleSubs.length}
              </span>
              <span className="text-xs text-zinc-500 dark:text-zinc-400">
                {t.dashboard.totalCenterLabel}
              </span>
            </div>
          </div>

          {/* Category Percentage Legend */}
          <div className="space-y-2 border-t border-zinc-200 dark:border-white/[0.06] pt-4 max-h-[210px] overflow-y-auto">
            {distributionData.map((item) => (
              <button
                key={item.categoryId}
                type="button"
                onClick={() =>
                  navigateToSubscriptionsWithFilter({ categoryId: item.categoryId })
                }
                className="flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1 text-xs hover:bg-zinc-100 dark:hover:bg-white/[0.04] transition-colors"
              >
                <span className="flex items-center gap-2 min-w-0">
                  <span
                    className="h-2.5 w-2.5 shrink-0 rounded-full"
                    style={{ backgroundColor: item.color }}
                  />
                  <span className="truncate text-zinc-700 dark:text-zinc-300">
                    {item.name}
                  </span>
                </span>
                <span className="flex items-center gap-2 shrink-0 font-mono tabular-nums">
                  <span className="text-zinc-400">{item.count}</span>
                  <span className="w-9 text-end font-semibold text-zinc-900 dark:text-white">
                    {item.percent}%
                  </span>
                </span>
              </button>
            ))}
          </div>
        </section>
      </div>
    </div>
  );
};
