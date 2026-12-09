import React, { useMemo, useState } from 'react';
import { ChevronLeft, ChevronRight, History } from 'lucide-react';
import { RenewalCountdownText, StatusLabel } from '../components/common/StatusText';
import { useSubVault } from '../context/SubVaultContext';
import { Subscription } from '../types/subvault';
import {
  calculateNextRenewalDate,
  formatCurrency,
  formatDate,
  getDaysUntil,
  getEffectiveCycleTotal,
  getTodayISO,
  parseISODate,
  toISODate,
} from '../utils/calculations';

interface CalendarEvent {
  date: string; // YYYY-MM-DD
  subscription: Subscription;
  isProjected: boolean;
}

export const CalendarPage: React.FC = () => {
  const { db, t, setInspectedSubscriptionId, getProviderById } = useSubVault();
  const lang = db.settings.language;
  const todayStr = getTodayISO();
  const todayDate = parseISODate(todayStr);

  const [viewMode, setViewMode] = useState<'monthly' | 'yearly'>('monthly');
  const [cursorYear, setCursorYear] = useState(todayDate.getFullYear());
  const [cursorMonth, setCursorMonth] = useState(todayDate.getMonth()); // 0-11
  const [selectedDate, setSelectedDate] = useState<string>(todayStr);

  // Build renewal occurrences for the visible year (exact nextRenewalDate + projected future occurrences for active subs)
  const yearEvents = useMemo(() => {
    const events: CalendarEvent[] = [];
    const yearStart = `${cursorYear}-01-01`;
    const yearEnd = `${cursorYear}-12-31`;

    for (const sub of db.subscriptions) {
      if (sub.archived) continue;
      if (!sub.nextRenewalDate) continue;

      if (sub.nextRenewalDate >= yearStart && sub.nextRenewalDate <= yearEnd) {
        events.push({ date: sub.nextRenewalDate, subscription: sub, isProjected: false });
      }

      // Project future cycles within the displayed year for Active subscriptions
      if (sub.status === 'Active') {
        let next = calculateNextRenewalDate(
          sub.nextRenewalDate,
          sub.billingCycle,
          sub.customCycleDays
        );
        let guard = 0;
        while (next <= yearEnd && guard < 400) {
          if (next >= yearStart) {
            events.push({ date: next, subscription: sub, isProjected: true });
          }
          next = calculateNextRenewalDate(next, sub.billingCycle, sub.customCycleDays);
          guard++;
        }
      }
    }

    return events.sort((a, b) => a.date.localeCompare(b.date));
  }, [db.subscriptions, cursorYear]);

  const eventsByDate = useMemo(() => {
    const map = new Map<string, CalendarEvent[]>();
    for (const ev of yearEvents) {
      const list = map.get(ev.date) || [];
      list.push(ev);
      map.set(ev.date, list);
    }
    return map;
  }, [yearEvents]);

  const eventsByMonth = useMemo(() => {
    const arr: CalendarEvent[][] = Array.from({ length: 12 }, () => []);
    for (const ev of yearEvents) {
      const m = Number(ev.date.slice(5, 7)) - 1;
      if (m >= 0 && m < 12) arr[m].push(ev);
    }
    return arr;
  }, [yearEvents]);

  const monthDays = useMemo(() => {
    const first = new Date(cursorYear, cursorMonth, 1);
    const startWeekday = first.getDay(); // 0=Sun
    const daysInMonth = new Date(cursorYear, cursorMonth + 1, 0).getDate();
    const cells: { dateStr: string | null; dayNum: number | null }[] = [];

    for (let i = 0; i < startWeekday; i++) {
      cells.push({ dateStr: null, dayNum: null });
    }
    for (let d = 1; d <= daysInMonth; d++) {
      const dt = new Date(cursorYear, cursorMonth, d);
      cells.push({ dateStr: toISODate(dt), dayNum: d });
    }
    while (cells.length % 7 !== 0) {
      cells.push({ dateStr: null, dayNum: null });
    }
    return cells;
  }, [cursorYear, cursorMonth]);

  const weekdayLabels = useMemo(() => {
    const base = new Date(2026, 0, 4); // Sunday
    return Array.from({ length: 7 }, (_, i) => {
      const d = new Date(base);
      d.setDate(base.getDate() + i);
      return new Intl.DateTimeFormat(lang === 'ar' ? 'ar-EG' : 'en-US', {
        weekday: 'short',
      }).format(d);
    });
  }, [lang]);

  const monthName = useMemo(
    () =>
      new Intl.DateTimeFormat(lang === 'ar' ? 'ar-EG' : 'en-US', {
        month: 'long',
        year: 'numeric',
      }).format(new Date(cursorYear, cursorMonth, 1)),
    [cursorYear, cursorMonth, lang]
  );

  const navigatePrev = () => {
    if (viewMode === 'yearly') {
      setCursorYear((y) => y - 1);
      return;
    }
    if (cursorMonth === 0) {
      setCursorMonth(11);
      setCursorYear((y) => y - 1);
    } else {
      setCursorMonth((m) => m - 1);
    }
  };

  const navigateNext = () => {
    if (viewMode === 'yearly') {
      setCursorYear((y) => y + 1);
      return;
    }
    if (cursorMonth === 11) {
      setCursorMonth(0);
      setCursorYear((y) => y + 1);
    } else {
      setCursorMonth((m) => m + 1);
    }
  };

  const jumpToday = () => {
    setCursorYear(todayDate.getFullYear());
    setCursorMonth(todayDate.getMonth());
    setSelectedDate(todayStr);
  };

  const getEventDotColor = (ev: CalendarEvent): string => {
    if (ev.subscription.status === 'Expired' || getDaysUntil(ev.date, todayStr) < 0) {
      return 'bg-red-500';
    }
    if (ev.subscription.status === 'Cancelled') return 'bg-zinc-400';
    const delta = getDaysUntil(ev.date, todayStr);
    if (delta <= 7) return 'bg-amber-500';
    return 'bg-[#7C3AED]';
  };

  const selectedDayEvents = eventsByDate.get(selectedDate) || [];
  const currentMonthPrefix = `${cursorYear}-${String(cursorMonth + 1).padStart(2, '0')}`;
  const currentMonthEvents = useMemo(
    () => yearEvents.filter((ev) => ev.date.startsWith(currentMonthPrefix)),
    [yearEvents, currentMonthPrefix]
  );

  return (
    <div className="space-y-6">
      {/* Header & View Switch */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <h2 className="text-2xl font-bold tracking-tight text-zinc-900 dark:text-white">
            {t.calendar.title}
          </h2>
          <p className="mt-1 text-sm text-zinc-600 dark:text-zinc-400">
            {t.calendar.subtitle}
          </p>
        </div>

        <div className="flex items-center gap-2 self-start sm:self-auto">
          <div className="inline-flex rounded-lg bg-zinc-100 dark:bg-white/[0.04] p-1">
            <button
              type="button"
              onClick={() => setViewMode('monthly')}
              className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap ${
                viewMode === 'monthly'
                  ? 'bg-[#7C3AED] text-white'
                  : 'text-zinc-600 dark:text-zinc-400 hover:text-zinc-900 dark:hover:text-white'
              }`}
            >
              {t.calendar.monthlyView}
            </button>
            <button
              type="button"
              onClick={() => setViewMode('yearly')}
              className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap ${
                viewMode === 'yearly'
                  ? 'bg-[#7C3AED] text-white'
                  : 'text-zinc-600 dark:text-zinc-400 hover:text-zinc-900 dark:hover:text-white'
              }`}
            >
              {t.calendar.yearlyView}
            </button>
          </div>
        </div>
      </div>

      {/* Calendar Controls & Status Legend */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between rounded-2xl border border-zinc-200 dark:border-white/[0.08] bg-white dark:bg-[#141418] px-5 py-3.5">
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={navigatePrev}
            className="inline-flex h-8 w-8 items-center justify-center rounded-lg border border-zinc-200 dark:border-white/10 text-zinc-600 dark:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-white/5"
          >
            <ChevronLeft className="h-4 w-4 rtl:rotate-180" />
          </button>
          <span className="min-w-[140px] text-center text-sm font-semibold text-zinc-900 dark:text-white">
            {viewMode === 'monthly' ? monthName : cursorYear}
          </span>
          <button
            type="button"
            onClick={navigateNext}
            className="inline-flex h-8 w-8 items-center justify-center rounded-lg border border-zinc-200 dark:border-white/10 text-zinc-600 dark:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-white/5"
          >
            <ChevronRight className="h-4 w-4 rtl:rotate-180" />
          </button>
          <button
            type="button"
            onClick={jumpToday}
            className="ms-1 rounded-lg border border-zinc-200 dark:border-white/10 px-3 py-1.5 text-xs font-medium text-zinc-700 dark:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-white/5"
          >
            {t.calendar.today}
          </button>
        </div>

        {/* Explicit text legend (never hue-only) */}
        <div className="flex flex-wrap items-center gap-4 text-xs text-zinc-600 dark:text-zinc-400">
          <span className="inline-flex items-center gap-1.5">
            <span className="h-2 w-2 rounded-full bg-red-500" />
            {t.calendar.overdue}
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="h-2 w-2 rounded-full bg-amber-500" />
            {t.calendar.dueSoon}
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="h-2 w-2 rounded-full bg-[#7C3AED]" />
            {t.calendar.scheduled}
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="h-2 w-2 rounded-full bg-zinc-400" />
            {t.calendar.cancelledExpired}
          </span>
        </div>
      </div>

      {viewMode === 'monthly' ? (
        <div className="grid grid-cols-1 gap-6 xl:grid-cols-12">
          {/* Monthly Grid */}
          <div className="xl:col-span-8 rounded-2xl border border-zinc-200 dark:border-white/[0.08] bg-white dark:bg-[#141418] p-4 sm:p-5">
            <div className="grid grid-cols-7 gap-1 mb-2 text-center text-xs font-medium text-zinc-500 dark:text-zinc-400">
              {weekdayLabels.map((wd) => (
                <div key={wd} className="py-1.5">
                  {wd}
                </div>
              ))}
            </div>

            <div className="grid grid-cols-7 gap-1.5">
              {monthDays.map((cell, idx) => {
                if (!cell.dateStr || cell.dayNum === null) {
                  return <div key={`empty-${idx}`} className="min-h-[82px] rounded-lg bg-zinc-50/40 dark:bg-white/[0.01]" />;
                }
                const dayEvents = eventsByDate.get(cell.dateStr) || [];
                const isToday = cell.dateStr === todayStr;
                const isSelected = cell.dateStr === selectedDate;

                return (
                  <button
                    key={cell.dateStr}
                    type="button"
                    onClick={() => setSelectedDate(cell.dateStr!)}
                    className={`flex min-h-[82px] flex-col items-start justify-between rounded-lg border p-2 text-start transition-colors ${
                      isSelected
                        ? 'border-[#8B5CF6] bg-[#8B5CF6]/[0.08]'
                        : isToday
                          ? 'border-zinc-300 dark:border-white/20 bg-zinc-50 dark:bg-white/[0.04]'
                          : 'border-zinc-100 dark:border-white/[0.05] hover:bg-zinc-50 dark:hover:bg-white/[0.03]'
                    }`}
                  >
                    <span
                      className={`text-xs font-mono tabular-nums ${
                        isToday
                          ? 'font-bold text-[#8B5CF6]'
                          : 'text-zinc-700 dark:text-zinc-300'
                      }`}
                    >
                      {cell.dayNum}
                    </span>

                    {dayEvents.length > 0 && (
                      <div className="w-full space-y-1 mt-1">
                        {dayEvents.slice(0, 2).map((ev) => (
                          <div
                            key={`${ev.subscription.id}-${ev.date}`}
                            className="flex items-center gap-1 truncate text-[10px] text-zinc-700 dark:text-zinc-200"
                          >
                            <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${getEventDotColor(ev)}`} />
                            <span className="truncate">{ev.subscription.name}</span>
                          </div>
                        ))}
                        {dayEvents.length > 2 && (
                          <span className="block text-[10px] font-mono text-zinc-400">
                            +{dayEvents.length - 2}
                          </span>
                        )}
                      </div>
                    )}
                  </button>
                );
              })}
            </div>
          </div>

          {/* Right Panel: Selected Day + Month List + Recent Renewal History */}
          <div className="xl:col-span-4 space-y-6">
            <section className="rounded-2xl border border-zinc-200 dark:border-white/[0.08] bg-white dark:bg-[#141418] p-5">
              <h3 className="text-sm font-semibold text-zinc-900 dark:text-white">
                {t.calendar.scheduledOn} · {formatDate(selectedDate, lang)}
              </h3>

              {selectedDayEvents.length === 0 ? (
                <p className="mt-4 text-xs text-zinc-500 dark:text-zinc-400">
                  {t.calendar.noEventsDay}
                </p>
              ) : (
                <div className="mt-4 divide-y divide-zinc-100 dark:divide-white/[0.06]">
                  {selectedDayEvents.map((ev) => {
                    const prov = getProviderById(ev.subscription.providerId);
                    return (
                      <button
                        key={`${ev.subscription.id}-${ev.date}`}
                        type="button"
                        onClick={() => setInspectedSubscriptionId(ev.subscription.id)}
                        className="flex w-full items-center justify-between gap-3 py-3 text-start hover:bg-zinc-50 dark:hover:bg-white/[0.03] px-2 -mx-2 rounded-lg transition-colors"
                      >
                        <div className="min-w-0">
                          <p className="truncate text-sm font-medium text-zinc-900 dark:text-white">
                            {ev.subscription.name}
                          </p>
                          <div className="mt-0.5 flex items-center gap-2 text-xs text-zinc-500 dark:text-zinc-400">
                            <span>{prov?.name}</span>
                            <span>·</span>
                            <StatusLabel status={ev.subscription.status} />
                          </div>
                        </div>
                        <div className="text-end shrink-0">
                          <p className="font-mono text-xs font-semibold tabular-nums text-zinc-900 dark:text-white">
                            {formatCurrency(
                              getEffectiveCycleTotal(ev.subscription),
                              ev.subscription.currency,
                              lang
                            )}
                          </p>
                          <RenewalCountdownText
                            daysRemaining={getDaysUntil(ev.date, todayStr)}
                            status={ev.subscription.status}
                          />
                        </div>
                      </button>
                    );
                  })}
                </div>
              )}

              {/* All events in current month */}
              <div className="mt-5 border-t border-zinc-200 dark:border-white/[0.07] pt-4">
                <p className="text-xs font-medium text-zinc-500 dark:text-zinc-400 mb-2">
                  {monthName} ({currentMonthEvents.length} {t.calendar.renewalsCount})
                </p>
                {currentMonthEvents.length === 0 ? (
                  <p className="text-xs text-zinc-400">{t.calendar.noEventsMonth}</p>
                ) : (
                  <div className="space-y-1.5 max-h-[210px] overflow-y-auto">
                    {currentMonthEvents.map((ev) => (
                      <button
                        key={`m-${ev.subscription.id}-${ev.date}`}
                        type="button"
                        onClick={() => {
                          setSelectedDate(ev.date);
                          setInspectedSubscriptionId(ev.subscription.id);
                        }}
                        className="flex w-full items-center justify-between text-xs py-1.5 px-2 -mx-2 rounded hover:bg-zinc-50 dark:hover:bg-white/[0.03]"
                      >
                        <span className="flex items-center gap-2 truncate pe-2">
                          <span className={`h-2 w-2 rounded-full shrink-0 ${getEventDotColor(ev)}`} />
                          <span className="truncate text-zinc-800 dark:text-zinc-200">
                            {ev.subscription.name}
                          </span>
                        </span>
                        <span className="font-mono text-zinc-500 dark:text-zinc-400 shrink-0">
                          {ev.date.slice(5)}
                        </span>
                      </button>
                    ))}
                  </div>
                )}
              </div>
            </section>

            {/* Recent Renewal History */}
            <section className="rounded-2xl border border-zinc-200 dark:border-white/[0.08] bg-white dark:bg-[#141418] p-5">
              <div className="flex items-center gap-2 mb-3">
                <History className="h-4 w-4 text-zinc-400" />
                <h3 className="text-sm font-semibold text-zinc-900 dark:text-white">
                  {t.calendar.recentHistory}
                </h3>
              </div>
              <div className="divide-y divide-zinc-100 dark:divide-white/[0.06]">
                {db.renewalEvents.slice(0, 5).map((ev) => (
                  <div key={ev.id} className="py-2.5 text-xs">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-medium text-zinc-900 dark:text-white truncate">
                        {ev.subscriptionName}
                      </span>
                      <span className="font-mono text-zinc-400 shrink-0">
                        {formatDate(ev.eventDate, lang)}
                      </span>
                    </div>
                    <p className="mt-0.5 text-zinc-500 dark:text-zinc-400">
                      {ev.type} · {ev.notes}
                    </p>
                  </div>
                ))}
              </div>
            </section>
          </div>
        </div>
      ) : (
        /* Yearly 12-Month Grid View */
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
          {eventsByMonth.map((mEvents, mIdx) => {
            const label = new Intl.DateTimeFormat(lang === 'ar' ? 'ar-EG' : 'en-US', {
              month: 'long',
            }).format(new Date(cursorYear, mIdx, 1));
            const isCurrentMonth =
              cursorYear === todayDate.getFullYear() && mIdx === todayDate.getMonth();

            return (
              <div
                key={mIdx}
                className={`rounded-xl border p-4 bg-white dark:bg-[#141418] flex flex-col justify-between ${
                  isCurrentMonth
                    ? 'border-[#8B5CF6]'
                    : 'border-zinc-200 dark:border-white/[0.08]'
                }`}
              >
                <div>
                  <div className="flex items-center justify-between mb-3">
                    <button
                      type="button"
                      onClick={() => {
                        setCursorMonth(mIdx);
                        setViewMode('monthly');
                      }}
                      className="text-sm font-semibold text-zinc-900 dark:text-white hover:text-[#8B5CF6]"
                    >
                      {label}
                    </button>
                    <span className="text-xs font-mono tabular-nums text-zinc-500 dark:text-zinc-400">
                      {mEvents.length} {t.calendar.renewalsCount}
                    </span>
                  </div>

                  {mEvents.length === 0 ? (
                    <p className="text-xs text-zinc-400 dark:text-zinc-500 py-4">
                      {t.calendar.noEventsMonth}
                    </p>
                  ) : (
                    <div className="space-y-1.5">
                      {mEvents.slice(0, 5).map((ev) => (
                        <button
                          key={`y-${ev.subscription.id}-${ev.date}`}
                          type="button"
                          onClick={() => setInspectedSubscriptionId(ev.subscription.id)}
                          className="flex w-full items-center justify-between gap-2 text-xs py-1 text-start hover:text-[#8B5CF6]"
                        >
                          <span className="flex items-center gap-1.5 truncate">
                            <span className={`h-1.5 w-1.5 rounded-full shrink-0 ${getEventDotColor(ev)}`} />
                            <span className="truncate text-zinc-700 dark:text-zinc-300">
                              {ev.subscription.name}
                            </span>
                          </span>
                          <span className="font-mono text-[11px] tabular-nums text-zinc-500 dark:text-zinc-400 shrink-0">
                            {ev.date.slice(8)} · {ev.subscription.currency}
                          </span>
                        </button>
                      ))}
                      {mEvents.length > 5 && (
                        <button
                          type="button"
                          onClick={() => {
                            setCursorMonth(mIdx);
                            setViewMode('monthly');
                          }}
                          className="text-[11px] font-medium text-[#8B5CF6] pt-1"
                        >
                          +{mEvents.length - 5} more
                        </button>
                      )}
                    </div>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};
