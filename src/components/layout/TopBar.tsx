import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Bell,
  CreditCard,
  FolderKanban,
  Languages,
  Menu,
  Plus,
  Search,
  Settings,
  X,
} from 'lucide-react';
import { useSubVault } from '../../context/SubVaultContext';
import { formatCurrency, getEffectiveCycleTotal } from '../../utils/calculations';

interface TopBarProps {
  onOpenMobileMenu: () => void;
}

const AVATAR_URL = '/src/assets/images/avatar_subvault_user_1796834376670.jpg';

export const TopBar: React.FC<TopBarProps> = ({ onOpenMobileMenu }) => {
  const {
    db,
    t,
    activeModule,
    setActiveModule,
    unreadNotificationsCount,
    openAddSubscription,
    setInspectedSubscriptionId,
    navigateToSubscriptionsWithFilter,
    updateSettings,
    getProviderById,
  } = useSubVault();

  const lang = db.settings.language;

  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [profileOpen, setProfileOpen] = useState(false);
  const [avatarFailed, setAvatarFailed] = useState(false);

  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const profileRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (searchOpen) {
      setTimeout(() => searchInputRef.current?.focus(), 40);
    }
  }, [searchOpen]);

  useEffect(() => {
    const onDocClick = (e: MouseEvent) => {
      if (profileRef.current && !profileRef.current.contains(e.target as Node)) {
        setProfileOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setSearchOpen((prev) => !prev);
      } else if (e.key === 'Escape') {
        setSearchOpen(false);
        setProfileOpen(false);
      }
    };
    document.addEventListener('mousedown', onDocClick);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onDocClick);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, []);

  const searchResults = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return { subscriptions: [], providers: [], invoices: [] };

    const subscriptions = db.subscriptions
      .filter((s) => {
        const prov = getProviderById(s.providerId)?.name.toLowerCase() || '';
        return (
          s.name.toLowerCase().includes(q) ||
          prov.includes(q) ||
          s.relatedAsset.toLowerCase().includes(q) ||
          s.accountEmail.toLowerCase().includes(q) ||
          s.invoiceNumber.toLowerCase().includes(q)
        );
      })
      .slice(0, 5);

    const providers = db.providers
      .filter(
        (p) =>
          p.name.toLowerCase().includes(q) ||
          p.website.toLowerCase().includes(q)
      )
      .slice(0, 3);

    const invoices = db.paymentRecords
      .filter(
        (r) =>
          r.invoiceNumber.toLowerCase().includes(q) ||
          r.subscriptionName.toLowerCase().includes(q)
      )
      .slice(0, 3);

    return { subscriptions, providers, invoices };
  }, [searchQuery, db.subscriptions, db.providers, db.paymentRecords, getProviderById]);

  const toggleLanguage = () => {
    updateSettings({ language: lang === 'en' ? 'ar' : 'en' });
  };

  const headingTitle =
    activeModule === 'dashboard' ? t.header.welcome : t.nav[activeModule];

  const headingSubtitle =
    activeModule === 'dashboard'
      ? t.header.subtitle
      : activeModule === 'invoices'
        ? t.invoices.subtitle
        : activeModule === 'providers'
          ? t.providers.subtitle
          : activeModule === 'calendar'
            ? t.calendar.subtitle
            : activeModule === 'reports'
              ? t.reports.subtitle
              : activeModule === 'notifications'
                ? t.notifications.subtitle
                : activeModule === 'settings'
                  ? t.settings.subtitle
                  : activeModule === 'categories'
                    ? t.categories.subtitle
                    : activeModule === 'payments'
                      ? t.payments.subtitle
                      : t.subscriptions.subtitle;

  return (
    <>
      <header className="sticky top-0 z-30 flex items-center justify-between gap-4 border-b border-zinc-200 dark:border-white/[0.06] bg-[#F5F5F7]/90 dark:bg-[#000000]/90 backdrop-blur-md px-4 py-4 sm:px-6 lg:px-8">
        {/* Left: Mobile Drawer Button + Welcome Message & Description */}
        <div className="flex items-center gap-3 min-w-0">
          <button
            type="button"
            onClick={onOpenMobileMenu}
            className="inline-flex h-10 w-10 items-center justify-center rounded-xl border border-zinc-200 dark:border-white/[0.08] bg-white dark:bg-[#141418] text-zinc-700 dark:text-zinc-200 hover:border-[#8B5CF6]/50 lg:hidden shrink-0"
            aria-label="Open navigation"
          >
            <Menu className="h-5 w-5" />
          </button>

          <div className="min-w-0">
            <h1 className="truncate text-lg sm:text-xl font-bold tracking-tight text-zinc-900 dark:text-white">
              {headingTitle}
            </h1>
            <p className="hidden sm:block truncate text-xs text-zinc-500 dark:text-zinc-400 mt-0.5">
              {headingSubtitle}
            </p>
          </div>
        </div>

        {/* Right: Global Search Icon, Notification Icon with Unread Indicator, Add CTA & Profile Avatar */}
        <div className="flex items-center gap-2.5 shrink-0">
          <button
            type="button"
            onClick={() => setSearchOpen(true)}
            className="inline-flex h-10 w-10 items-center justify-center rounded-xl border border-zinc-200 dark:border-white/[0.08] bg-white dark:bg-[#141418] text-zinc-600 dark:text-zinc-300 hover:border-[#8B5CF6]/60 hover:text-zinc-900 dark:hover:text-white transition-colors shrink-0"
            aria-label={lang === 'ar' ? 'بحث شامل' : 'Global Search'}
            title={lang === 'ar' ? 'بحث شامل (Ctrl+K)' : 'Global Search (Ctrl+K)'}
          >
            <Search className="h-4.5 w-4.5" />
          </button>

          <button
            type="button"
            onClick={() => setActiveModule('notifications')}
            className="relative inline-flex h-10 w-10 items-center justify-center rounded-xl border border-zinc-200 dark:border-white/[0.08] bg-white dark:bg-[#141418] text-zinc-600 dark:text-zinc-300 hover:border-[#8B5CF6]/60 hover:text-zinc-900 dark:hover:text-white transition-colors shrink-0"
            aria-label={t.nav.notifications}
            title={t.nav.notifications}
          >
            <Bell className="h-4.5 w-4.5" />
            {unreadNotificationsCount > 0 && (
              <span className="absolute -top-1 -end-1 flex h-4.5 min-w-[18px] items-center justify-center rounded-full bg-[#8B5CF6] px-1 text-[10px] font-mono font-semibold text-white tabular-nums ring-2 ring-[#F5F5F7] dark:ring-black">
                {unreadNotificationsCount}
              </span>
            )}
          </button>

          <button
            type="button"
            onClick={openAddSubscription}
            className="hidden md:inline-flex h-10 items-center gap-1.5 rounded-xl bg-[#7C3AED] px-4 text-xs font-semibold text-white hover:bg-[#6D28D9] transition-colors whitespace-nowrap shrink-0"
          >
            <Plus className="h-4 w-4 shrink-0" />
            <span>{t.actions.addSubscription}</span>
          </button>

          {/* User Profile Avatar & Quick Workspace Menu */}
          <div className="relative" ref={profileRef}>
            <button
              type="button"
              onClick={() => setProfileOpen((v) => !v)}
              className="flex h-10 w-10 items-center justify-center overflow-hidden rounded-full border-2 border-zinc-200 dark:border-[#8B5CF6]/50 bg-[#18181D] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#8B5CF6] transition-transform hover:scale-[1.03]"
              aria-label="Account menu"
            >
              {!avatarFailed ? (
                <img
                  src={AVATAR_URL}
                  alt="Workspace Administrator"
                  referrerPolicy="no-referrer"
                  onError={() => setAvatarFailed(true)}
                  className="h-full w-full object-cover"
                />
              ) : (
                <span className="text-xs font-bold text-[#C4B5FD]">OM</span>
              )}
            </button>

            {profileOpen && (
              <div className="absolute end-0 mt-2 w-60 rounded-2xl border border-zinc-200 dark:border-white/[0.09] bg-white dark:bg-[#141418] p-2 shadow-2xl z-40">
                <div className="border-b border-zinc-200 dark:border-white/[0.07] px-3 py-2.5 mb-1">
                  <p className="text-sm font-semibold text-zinc-900 dark:text-white truncate">
                    {db.settings.workspaceName}
                  </p>
                  <p className="text-xs text-zinc-500 dark:text-zinc-400 truncate">
                    omar.omarof95@gmail.com
                  </p>
                </div>

                <button
                  type="button"
                  onClick={() => {
                    toggleLanguage();
                    setProfileOpen(false);
                  }}
                  className="flex w-full items-center justify-between rounded-xl px-3 py-2 text-xs font-medium text-zinc-700 dark:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-white/[0.05]"
                >
                  <span className="flex items-center gap-2">
                    <Languages className="h-3.5 w-3.5 text-[#8B5CF6]" />
                    <span>{t.settings.language}</span>
                  </span>
                  <span className="font-mono text-zinc-400">
                    {lang === 'en' ? 'العربية' : 'EN'}
                  </span>
                </button>

                <button
                  type="button"
                  onClick={() => {
                    setActiveModule('categories');
                    setProfileOpen(false);
                  }}
                  className="flex w-full items-center gap-2 rounded-xl px-3 py-2 text-xs font-medium text-zinc-700 dark:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-white/[0.05]"
                >
                  <FolderKanban className="h-3.5 w-3.5 text-[#8B5CF6]" />
                  <span>{t.nav.categories}</span>
                </button>

                <button
                  type="button"
                  onClick={() => {
                    setActiveModule('payments');
                    setProfileOpen(false);
                  }}
                  className="flex w-full items-center gap-2 rounded-xl px-3 py-2 text-xs font-medium text-zinc-700 dark:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-white/[0.05]"
                >
                  <CreditCard className="h-3.5 w-3.5 text-[#8B5CF6]" />
                  <span>{t.nav.payments}</span>
                </button>

                <button
                  type="button"
                  onClick={() => {
                    setActiveModule('settings');
                    setProfileOpen(false);
                  }}
                  className="flex w-full items-center gap-2 rounded-xl px-3 py-2 text-xs font-medium text-zinc-700 dark:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-white/[0.05]"
                >
                  <Settings className="h-3.5 w-3.5 text-[#8B5CF6]" />
                  <span>{t.nav.settings}</span>
                </button>
              </div>
            )}
          </div>
        </div>
      </header>

      {/* Global Command Search Modal */}
      {searchOpen && (
        <div
          className="fixed inset-0 z-50 flex items-start justify-center bg-black/75 backdrop-blur-xs p-4 pt-[10vh]"
          role="dialog"
          aria-modal="true"
        >
          <div
            className="fixed inset-0"
            onClick={() => setSearchOpen(false)}
            aria-hidden="true"
          />
          <div className="relative z-10 w-full max-w-xl rounded-2xl border border-zinc-200 dark:border-white/10 bg-white dark:bg-[#141418] shadow-2xl overflow-hidden">
            <div className="flex items-center gap-3 border-b border-zinc-200 dark:border-white/[0.08] px-4 py-3.5">
              <Search className="h-4.5 w-4.5 text-[#8B5CF6] shrink-0" />
              <input
                ref={searchInputRef}
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder={t.header.searchPlaceholder}
                className="w-full bg-transparent text-sm text-zinc-900 dark:text-white placeholder:text-zinc-400 focus:outline-none"
              />
              <button
                type="button"
                onClick={() => setSearchOpen(false)}
                className="rounded-lg p-1 text-zinc-400 hover:text-zinc-900 dark:hover:text-white"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="max-h-[380px] overflow-y-auto p-3 space-y-4">
              {!searchQuery.trim() ? (
                <div className="px-3 py-6 text-center text-xs text-zinc-500 dark:text-zinc-400">
                  {t.header.searchPlaceholder}
                </div>
              ) : searchResults.subscriptions.length === 0 &&
                searchResults.providers.length === 0 &&
                searchResults.invoices.length === 0 ? (
                <div className="px-3 py-8 text-center text-xs text-zinc-500 dark:text-zinc-400">
                  {t.header.searchEmpty}
                </div>
              ) : (
                <>
                  {searchResults.subscriptions.length > 0 && (
                    <div>
                      <p className="px-2 pb-1.5 text-[11px] font-semibold text-zinc-400">
                        {t.nav.subscriptions}
                      </p>
                      <div className="space-y-1">
                        {searchResults.subscriptions.map((sub) => (
                          <button
                            key={sub.id}
                            type="button"
                            onClick={() => {
                              setInspectedSubscriptionId(sub.id);
                              setSearchOpen(false);
                              setSearchQuery('');
                            }}
                            className="flex w-full items-center justify-between gap-3 rounded-xl px-3 py-2 text-start hover:bg-zinc-100 dark:hover:bg-white/[0.05] transition-colors"
                          >
                            <div className="min-w-0">
                              <p className="truncate text-sm font-medium text-zinc-900 dark:text-white">
                                {sub.name}
                              </p>
                              <p className="truncate text-xs text-zinc-500 dark:text-zinc-400">
                                {getProviderById(sub.providerId)?.name}
                                {sub.relatedAsset ? ` · ${sub.relatedAsset}` : ''}
                              </p>
                            </div>
                            <span className="font-mono text-xs font-semibold tabular-nums text-[#8B5CF6] shrink-0">
                              {formatCurrency(getEffectiveCycleTotal(sub), sub.currency, lang)}
                            </span>
                          </button>
                        ))}
                      </div>
                    </div>
                  )}

                  {searchResults.providers.length > 0 && (
                    <div>
                      <p className="px-2 pb-1.5 text-[11px] font-semibold text-zinc-400">
                        {t.nav.providers}
                      </p>
                      <div className="space-y-1">
                        {searchResults.providers.map((prov) => (
                          <button
                            key={prov.id}
                            type="button"
                            onClick={() => {
                              navigateToSubscriptionsWithFilter({ providerId: prov.id });
                              setSearchOpen(false);
                              setSearchQuery('');
                            }}
                            className="flex w-full items-center justify-between gap-3 rounded-xl px-3 py-2 text-start hover:bg-zinc-100 dark:hover:bg-white/[0.05]"
                          >
                            <span className="text-sm font-medium text-zinc-900 dark:text-white">
                              {prov.name}
                            </span>
                            <span className="text-xs text-zinc-500">{prov.website}</span>
                          </button>
                        ))}
                      </div>
                    </div>
                  )}

                  {searchResults.invoices.length > 0 && (
                    <div>
                      <p className="px-2 pb-1.5 text-[11px] font-semibold text-zinc-400">
                        {t.nav.invoices}
                      </p>
                      <div className="space-y-1">
                        {searchResults.invoices.map((inv) => (
                          <button
                            key={inv.id}
                            type="button"
                            onClick={() => {
                              setActiveModule('invoices');
                              setSearchOpen(false);
                              setSearchQuery('');
                            }}
                            className="flex w-full items-center justify-between gap-3 rounded-xl px-3 py-2 text-start hover:bg-zinc-100 dark:hover:bg-white/[0.05]"
                          >
                            <span className="text-xs font-mono text-zinc-900 dark:text-white">
                              {inv.invoiceNumber} · {inv.subscriptionName}
                            </span>
                            <span className="font-mono text-xs tabular-nums text-zinc-400">
                              {formatCurrency(inv.totalAmount, inv.currency, lang)}
                            </span>
                          </button>
                        ))}
                      </div>
                    </div>
                  )}
                </>
              )}
            </div>
          </div>
        </div>
      )}
    </>
  );
};
