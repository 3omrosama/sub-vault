import React, { useEffect, useRef, useState } from 'react';
import { Bell, Check, CheckCheck, Clock } from 'lucide-react';
import { AnimatePresence, motion } from 'motion/react';
import { useSubVault } from '../../context/SubVaultContext';
import { LanguageCode, NotificationItem } from '../../types/subvault';
import { formatCurrency, formatDate } from '../../utils/calculations';

export interface NotificationPopoverViewProps {
  notifications: NotificationItem[];
  unreadCount: number;
  lang: LanguageCode;
  titleLabel: string;
  markAllLabel: string;
  markReadLabel: string;
  emptyLabel: string;
  unreadLabel: string;
  readLabel: string;
  getProviderName: (providerId: string) => string;
  onMarkRead: (id: string) => void | Promise<void>;
  onMarkAllRead: () => void | Promise<void>;
  onNavigateToNotification: (item: NotificationItem) => void;
}

export function buildNotificationMessage(
  item: NotificationItem,
  providerName: string,
  lang: LanguageCode
): string {
  const amountText = formatCurrency(item.amount, item.currency, lang);
  let timingText: string;
  if (item.daysRemaining < 0) {
    const overdueDays = Math.abs(item.daysRemaining);
    timingText =
      lang === 'ar'
        ? `متأخر منذ ${overdueDays} يوم`
        : `Overdue by ${overdueDays}d`;
  } else if (item.daysRemaining === 0) {
    timingText = lang === 'ar' ? 'يستحق اليوم' : 'Due today';
  } else {
    timingText =
      lang === 'ar'
        ? `يستحق خلال ${item.daysRemaining} يوم`
        : `Due in ${item.daysRemaining}d`;
  }

  return providerName ? `${timingText} · ${providerName} · ${amountText}` : `${timingText} · ${amountText}`;
}

export const NotificationPopoverView: React.FC<NotificationPopoverViewProps> = ({
  notifications,
  unreadCount,
  lang,
  titleLabel,
  markAllLabel,
  markReadLabel,
  emptyLabel,
  unreadLabel,
  readLabel,
  getProviderName,
  onMarkRead,
  onMarkAllRead,
  onNavigateToNotification,
}) => {
  const [open, setOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) return;

    const handleMouseDown = (event: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
        setOpen(false);
      }
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setOpen(false);
      }
    };

    document.addEventListener('mousedown', handleMouseDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handleMouseDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [open]);

  const handleItemClick = (item: NotificationItem) => {
    if (!item.isRead) {
      void onMarkRead(item.id);
    }
    setOpen(false);
    onNavigateToNotification(item);
  };

  return (
    <div className="relative" ref={containerRef}>
      <button
        type="button"
        onClick={() => setOpen((prev) => !prev)}
        aria-label={titleLabel}
        aria-expanded={open}
        aria-haspopup="dialog"
        title={titleLabel}
        className={`relative inline-flex h-10 w-10 items-center justify-center rounded-xl border transition-colors shrink-0 ${
          open
            ? 'border-[#8B5CF6] bg-[#8B5CF6]/10 text-[#8B5CF6] dark:text-[#C4B5FD]'
            : 'border-zinc-200 dark:border-white/[0.08] bg-white dark:bg-[#141418] text-zinc-600 dark:text-zinc-300 hover:border-[#8B5CF6]/60 hover:text-zinc-900 dark:hover:text-white'
        }`}
      >
        <Bell className="h-4.5 w-4.5" />
        {unreadCount > 0 && (
          <span
            data-testid="notification-unread-badge"
            className="absolute -top-1 -end-1 flex h-4.5 min-w-[18px] items-center justify-center rounded-full bg-[#8B5CF6] px-1 text-[10px] font-mono font-semibold text-white tabular-nums ring-2 ring-[#F5F5F7] dark:ring-black"
          >
            {unreadCount > 99 ? '99+' : unreadCount}
          </span>
        )}
      </button>

      <AnimatePresence>
        {open && (
          <motion.div
            role="dialog"
            aria-label={titleLabel}
            data-testid="notification-popover"
            initial={{ opacity: 0, y: -6, scale: 0.98 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: -6, scale: 0.98 }}
            transition={{ duration: 0.14, ease: [0.16, 1, 0.3, 1] }}
            className="fixed inset-x-4 top-[72px] sm:absolute sm:inset-x-auto sm:top-auto sm:end-0 sm:mt-2 sm:w-[380px] rounded-2xl border border-zinc-200 dark:border-white/[0.09] bg-white dark:bg-[#141418] shadow-2xl z-50 overflow-hidden"
          >
            {/* Header */}
            <div className="flex items-center justify-between gap-3 border-b border-zinc-200 dark:border-white/[0.07] px-4 py-3">
              <div className="flex items-baseline gap-2 min-w-0">
                <h2 className="text-sm font-semibold text-zinc-900 dark:text-white truncate">
                  {titleLabel}
                </h2>
                {unreadCount > 0 && (
                  <span className="text-xs font-mono tabular-nums text-[#7C3AED] dark:text-[#C4B5FD]">
                    {unreadCount} {unreadLabel}
                  </span>
                )}
              </div>

              {unreadCount > 0 && (
                <button
                  type="button"
                  onClick={() => void onMarkAllRead()}
                  className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-xs font-medium text-[#7C3AED] dark:text-[#C4B5FD] hover:bg-[#8B5CF6]/10 transition-colors shrink-0"
                >
                  <CheckCheck className="h-3.5 w-3.5" />
                  <span>{markAllLabel}</span>
                </button>
              )}
            </div>

            {/* Adaptive vertical notification list */}
            {notifications.length === 0 ? (
              <div className="flex flex-col items-center justify-center px-5 py-8 text-center">
                <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-zinc-100 dark:bg-white/[0.05] text-zinc-400">
                  <Bell className="h-4.5 w-4.5" />
                </div>
                <p className="mt-2.5 text-xs font-medium text-zinc-600 dark:text-zinc-400">
                  {emptyLabel}
                </p>
              </div>
            ) : (
              <ul
                role="list"
                className="max-h-[min(60vh,380px)] divide-y divide-zinc-100 dark:divide-white/[0.06] overflow-y-auto"
              >
                {notifications.map((item) => {
                  const providerName = getProviderName(item.providerId);
                  const message = buildNotificationMessage(item, providerName, lang);
                  const severityDotClass =
                    item.severity === 'overdue'
                      ? 'bg-red-500'
                      : item.severity === 'urgent'
                        ? 'bg-amber-500'
                        : 'bg-[#8B5CF6]';

                  return (
                    <li
                      key={item.id}
                      className={`group flex items-start gap-2.5 px-4 py-3 transition-colors ${
                        item.isRead
                          ? 'bg-transparent hover:bg-zinc-50 dark:hover:bg-white/[0.03]'
                          : 'bg-[#8B5CF6]/[0.04] dark:bg-[#8B5CF6]/[0.06] hover:bg-[#8B5CF6]/[0.08] dark:hover:bg-[#8B5CF6]/[0.1]'
                      }`}
                    >
                      <span
                        aria-hidden="true"
                        className={`mt-1.5 h-2 w-2 shrink-0 rounded-full ${
                          item.isRead ? 'bg-zinc-300 dark:bg-zinc-600' : severityDotClass
                        }`}
                      />

                      <button
                        type="button"
                        onClick={() => handleItemClick(item)}
                        className="flex-1 min-w-0 text-start focus-visible:outline-none"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span
                            className={`truncate text-xs ${
                              item.isRead
                                ? 'font-medium text-zinc-600 dark:text-zinc-300'
                                : 'font-semibold text-zinc-900 dark:text-white'
                            }`}
                          >
                            {item.subscriptionName}
                          </span>
                          <span className="shrink-0 text-[10px] font-medium text-zinc-400 dark:text-zinc-500">
                            {item.isRead ? readLabel : unreadLabel}
                          </span>
                        </div>

                        <p className="mt-0.5 text-xs text-zinc-500 dark:text-zinc-400 line-clamp-2 tabular-nums">
                          {message}
                        </p>

                        <div className="mt-1 flex items-center gap-1 text-[11px] font-mono tabular-nums text-zinc-400 dark:text-zinc-500">
                          <Clock className="h-3 w-3 shrink-0" />
                          <span>{formatDate(item.dueDate, lang)}</span>
                        </div>
                      </button>

                      {!item.isRead && (
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            void onMarkRead(item.id);
                          }}
                          aria-label={`${markReadLabel}: ${item.subscriptionName}`}
                          title={markReadLabel}
                          className="mt-0.5 inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-zinc-400 hover:bg-zinc-200/70 hover:text-zinc-900 dark:hover:bg-white/10 dark:hover:text-white transition-colors"
                        >
                          <Check className="h-3.5 w-3.5" />
                        </button>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
};

export const NotificationPopover: React.FC = () => {
  const {
    db,
    t,
    notifications,
    unreadNotificationsCount,
    getProviderById,
    markNotificationRead,
    markAllNotificationsRead,
    setInspectedSubscriptionId,
  } = useSubVault();

  const lang = db.settings.language;

  return (
    <NotificationPopoverView
      notifications={notifications}
      unreadCount={unreadNotificationsCount}
      lang={lang}
      titleLabel={t.nav.notifications}
      markAllLabel={lang === 'ar' ? 'تحديد الكل كمقروء' : 'Mark all as read'}
      markReadLabel={lang === 'ar' ? 'تحديد كمقروء' : 'Mark as read'}
      emptyLabel={t.notifications.emptyTitle}
      unreadLabel={lang === 'ar' ? 'غير مقروء' : 'Unread'}
      readLabel={lang === 'ar' ? 'مقروء' : 'Read'}
      getProviderName={(providerId) => getProviderById(providerId)?.name || ''}
      onMarkRead={markNotificationRead}
      onMarkAllRead={markAllNotificationsRead}
      onNavigateToNotification={(item) => {
        if (item.subscriptionId) {
          setInspectedSubscriptionId(item.subscriptionId);
        }
      }}
    />
  );
};
