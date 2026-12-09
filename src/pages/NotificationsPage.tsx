import React, { useMemo, useState } from 'react';
import { AlertCircle, Bell, Check, CheckCheck, Clock, History, X } from 'lucide-react';
import { useSubVault } from '../context/SubVaultContext';
import { REMINDER_DAY_OPTIONS } from '../types/subvault';
import { formatCurrency, formatDate } from '../utils/calculations';

type FilterTab = 'all' | 'overdue' | 'upcoming' | 'unread';

export const NotificationsPage: React.FC = () => {
  const {
    db,
    t,
    notifications,
    unreadNotificationsCount,
    markNotificationRead,
    markAllNotificationsRead,
    dismissNotification,
    setInspectedSubscriptionId,
    updateSubscription,
    getProviderById,
  } = useSubVault();

  const lang = db.settings.language;
  const [filter, setFilter] = useState<FilterTab>('all');

  const filtered = useMemo(() => {
    return notifications.filter((n) => {
      if (filter === 'overdue') return n.severity === 'overdue';
      if (filter === 'upcoming') return n.severity !== 'overdue';
      if (filter === 'unread') return !n.isRead;
      return true;
    });
  }, [notifications, filter]);

  const activeSubs = useMemo(
    () => db.subscriptions.filter((s) => !s.archived && s.status !== 'Cancelled'),
    [db.subscriptions]
  );

  const toggleSubReminder = (subId: string, currentDays: number[], day: number) => {
    const next = currentDays.includes(day)
      ? currentDays.filter((d) => d !== day)
      : [...currentDays, day].sort((a, b) => b - a);
    updateSubscription(subId, { reminderDays: next });
  };

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <h2 className="text-2xl font-bold tracking-tight text-zinc-900 dark:text-white">
            {t.notifications.title}
          </h2>
          <p className="mt-1 text-sm text-zinc-600 dark:text-zinc-400">
            {t.notifications.subtitle}
          </p>
        </div>

        {unreadNotificationsCount > 0 && (
          <button
            type="button"
            onClick={markAllNotificationsRead}
            className="inline-flex h-9 items-center gap-1.5 rounded-lg border border-zinc-200 dark:border-white/10 px-3.5 text-xs font-medium text-zinc-700 dark:text-zinc-200 hover:bg-zinc-100 dark:hover:bg-white/5 self-start sm:self-auto whitespace-nowrap"
          >
            <CheckCheck className="h-4 w-4 text-[#8B5CF6]" />
            <span>{t.actions.markAllRead}</span>
          </button>
        )}
      </div>

      {/* Filter Tabs */}
      <div className="inline-flex flex-wrap gap-1 rounded-lg bg-zinc-100 dark:bg-white/[0.04] p-1">
        {(
          [
            { id: 'all', label: `${t.notifications.filterAll} (${notifications.length})` },
            {
              id: 'overdue',
              label: `${t.notifications.filterOverdue} (${
                notifications.filter((n) => n.severity === 'overdue').length
              })`,
            },
            {
              id: 'upcoming',
              label: `${t.notifications.filterUpcoming} (${
                notifications.filter((n) => n.severity !== 'overdue').length
              })`,
            },
            { id: 'unread', label: `${t.notifications.filterUnread} (${unreadNotificationsCount})` },
          ] as { id: FilterTab; label: string }[]
        ).map((tab) => (
          <button
            key={tab.id}
            type="button"
            onClick={() => setFilter(tab.id)}
            className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap ${
              filter === tab.id
                ? 'bg-[#7C3AED] text-white'
                : 'text-zinc-600 dark:text-zinc-400 hover:text-zinc-900 dark:hover:text-white'
            }`}
          >
            {tab.label}
          </button>
        ))}
      </div>

      <div className="grid grid-cols-1 gap-6 xl:grid-cols-12">
        {/* Alerts Feed */}
        <section className="xl:col-span-7 rounded-2xl border border-zinc-200 dark:border-white/[0.08] bg-white dark:bg-[#141418] overflow-hidden">
          {filtered.length === 0 ? (
            <div className="flex flex-col items-center justify-center px-6 py-16 text-center">
              <Bell className="h-8 w-8 text-zinc-400 mb-3" />
              <p className="text-base font-semibold text-zinc-900 dark:text-white">
                {t.notifications.emptyTitle}
              </p>
              <p className="mt-1 max-w-md text-xs text-zinc-500 dark:text-zinc-400">
                {t.notifications.emptyDesc}
              </p>
            </div>
          ) : (
            <div className="divide-y divide-zinc-100 dark:divide-white/[0.06]">
              {filtered.map((n) => {
                const prov = getProviderById(n.providerId);
                const isOverdue = n.severity === 'overdue';
                const isUrgent = n.severity === 'urgent';

                return (
                  <div
                    key={n.id}
                    className={`flex flex-col sm:flex-row sm:items-center justify-between gap-4 p-4 sm:px-5 transition-colors ${
                      !n.isRead ? 'bg-[#8B5CF6]/[0.03] dark:bg-[#8B5CF6]/[0.06]' : ''
                    }`}
                  >
                    <div className="flex items-start gap-3 min-w-0">
                      <div
                        className={`mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg ${
                          isOverdue
                            ? 'bg-red-500/12 text-red-600 dark:text-red-400'
                            : isUrgent
                              ? 'bg-amber-500/12 text-amber-600 dark:text-amber-400'
                              : 'bg-[#8B5CF6]/12 text-[#8B5CF6]'
                        }`}
                      >
                        {isOverdue ? (
                          <AlertCircle className="h-4 w-4" />
                        ) : (
                          <Clock className="h-4 w-4" />
                        )}
                      </div>

                      <div className="min-w-0">
                        <button
                          type="button"
                          onClick={() => {
                            markNotificationRead(n.id);
                            setInspectedSubscriptionId(n.subscriptionId);
                          }}
                          className="text-start font-semibold text-sm text-zinc-900 dark:text-white hover:text-[#8B5CF6] truncate block max-w-full"
                        >
                          {n.subscriptionName}
                        </button>
                        <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-zinc-500 dark:text-zinc-400">
                          <span
                            className={`font-medium ${
                              isOverdue
                                ? 'text-red-600 dark:text-red-400'
                                : isUrgent
                                  ? 'text-amber-600 dark:text-amber-400'
                                  : 'text-[#8B5CF6]'
                            }`}
                          >
                            {isOverdue
                              ? `${t.notifications.overdueLabel} (${Math.abs(n.daysRemaining)} ${t.dashboard.days})`
                              : n.daysRemaining === 0
                                ? t.dashboard.dueToday
                                : `${n.daysRemaining} ${t.dashboard.daysLeft}`}
                          </span>
                          <span aria-hidden="true">·</span>
                          <span>{prov?.name}</span>
                          <span aria-hidden="true">·</span>
                          <span className="font-mono tabular-nums">
                            {formatDate(n.dueDate, lang)}
                          </span>
                          <span aria-hidden="true">·</span>
                          <span className="font-mono font-semibold tabular-nums text-zinc-800 dark:text-zinc-200">
                            {formatCurrency(n.amount, n.currency, lang)}
                          </span>
                        </div>
                      </div>
                    </div>

                    <div className="flex items-center gap-1.5 shrink-0 self-end sm:self-center">
                      <button
                        type="button"
                        onClick={() => {
                          markNotificationRead(n.id);
                          setInspectedSubscriptionId(n.subscriptionId);
                        }}
                        className="rounded-lg bg-[#7C3AED] px-3 py-1.5 text-xs font-medium text-white hover:bg-[#6D28D9] whitespace-nowrap"
                      >
                        {t.actions.viewDetails}
                      </button>
                      {!n.isRead && (
                        <button
                          type="button"
                          onClick={() => markNotificationRead(n.id)}
                          title="Mark read"
                          className="rounded-lg border border-zinc-200 dark:border-white/10 p-1.5 text-zinc-500 hover:text-zinc-900 dark:hover:text-white"
                        >
                          <Check className="h-3.5 w-3.5" />
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => dismissNotification(n.id)}
                        title={t.actions.dismiss}
                        className="rounded-lg border border-zinc-200 dark:border-white/10 p-1.5 text-zinc-500 hover:text-red-500"
                      >
                        <X className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </section>

        {/* Right column: Per-Subscription Reminder Matrix + Audit History */}
        <div className="xl:col-span-5 space-y-6">
          <section className="rounded-2xl border border-zinc-200 dark:border-white/[0.08] bg-white dark:bg-[#141418] p-5">
            <h3 className="text-sm font-semibold text-zinc-900 dark:text-white mb-3">
              {t.notifications.configureReminders}
            </h3>
            <div className="divide-y divide-zinc-100 dark:divide-white/[0.06] max-h-[300px] overflow-y-auto">
              {activeSubs.map((sub) => (
                <div key={sub.id} className="py-3 space-y-2">
                  <div className="flex items-center justify-between gap-2 text-xs">
                    <span className="font-medium text-zinc-800 dark:text-zinc-200 truncate">
                      {sub.name}
                    </span>
                    <span className="font-mono text-zinc-400 shrink-0">
                      {formatDate(sub.nextRenewalDate, lang)}
                    </span>
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {REMINDER_DAY_OPTIONS.map((day) => {
                      const active = (sub.reminderDays || []).includes(day);
                      return (
                        <button
                          key={day}
                          type="button"
                          onClick={() => toggleSubReminder(sub.id, sub.reminderDays || [], day)}
                          className={`rounded-md border px-2 py-0.5 text-[11px] font-mono tabular-nums transition-colors ${
                            active
                              ? 'border-[#8B5CF6] bg-[#8B5CF6]/12 text-[#8B5CF6] dark:text-[#C4B5FD]'
                              : 'border-zinc-200 dark:border-white/10 text-zinc-400 hover:text-zinc-700 dark:hover:text-zinc-200'
                          }`}
                        >
                          {day}d
                        </button>
                      );
                    })}
                  </div>
                </div>
              ))}
            </div>
          </section>

          <section className="rounded-2xl border border-zinc-200 dark:border-white/[0.08] bg-white dark:bg-[#141418] p-5">
            <div className="flex items-center gap-2 mb-3">
              <History className="h-4 w-4 text-zinc-400" />
              <h3 className="text-sm font-semibold text-zinc-900 dark:text-white">
                {t.notifications.renewalHistoryTitle}
              </h3>
            </div>
            <div className="divide-y divide-zinc-100 dark:divide-white/[0.06] max-h-[260px] overflow-y-auto">
              {db.renewalEvents.slice(0, 10).map((ev) => (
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
    </div>
  );
};
