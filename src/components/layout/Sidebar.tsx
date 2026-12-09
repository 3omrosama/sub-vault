import React, { useState } from 'react';
import {
  BarChart3,
  Building2,
  CalendarDays,
  ChevronLeft,
  ChevronRight,
  FileText,
  Globe,
  KeyRound,
  LayoutDashboard,
  Layers,
  LogOut,
  Moon,
  Server,
  Settings,
  Shield,
  Sun,
  X,
} from 'lucide-react';
import { AnimatePresence, motion } from 'motion/react';
import { useSubVault } from '../../context/SubVaultContext';
import { NavModuleId } from '../../types/subvault';
import { ConfirmDialog } from '../common/ConfirmDialog';

interface SidebarProps {
  mobileOpen: boolean;
  onCloseMobile: () => void;
}

const PRIMARY_NAV_ITEMS: {
  id: NavModuleId;
  icon: React.ComponentType<{ className?: string }>;
}[] = [
  { id: 'dashboard', icon: LayoutDashboard },
  { id: 'subscriptions', icon: Layers },
  { id: 'domains', icon: Globe },
  { id: 'servers', icon: Server },
  { id: 'software', icon: KeyRound },
  { id: 'providers', icon: Building2 },
  { id: 'invoices', icon: FileText },
  { id: 'calendar', icon: CalendarDays },
  { id: 'reports', icon: BarChart3 },
  { id: 'settings', icon: Settings },
];

export const Sidebar: React.FC<SidebarProps> = ({ mobileOpen, onCloseMobile }) => {
  const {
    db,
    t,
    isRtl,
    activeModule,
    setActiveModule,
    updateSettings,
    signOut,
  } = useSubVault();

  const [logoutConfirmOpen, setLogoutConfirmOpen] = useState(false);

  const collapsed = db.settings.sidebarCollapsed;
  const isDark = db.settings.theme === 'dark';

  const handleSelect = (id: NavModuleId) => {
    setActiveModule(id);
    onCloseMobile();
  };

  const toggleCollapse = () => {
    updateSettings({ sidebarCollapsed: !collapsed });
  };

  const toggleTheme = () => {
    updateSettings({ theme: isDark ? 'light' : 'dark' });
  };

  const CollapseIcon = isRtl
    ? collapsed
      ? ChevronLeft
      : ChevronRight
    : collapsed
      ? ChevronRight
      : ChevronLeft;

  const renderSidebarContent = (layoutScope: 'desktop' | 'mobile') => (
    <div className="flex h-full flex-col bg-white dark:bg-[#111115] border-e border-zinc-200 dark:border-white/[0.07]">
      {/* Brand header */}
      <div
        className={`flex h-[72px] items-center border-b border-zinc-200 dark:border-white/[0.06] ${
          collapsed ? 'justify-center px-3' : 'justify-between px-5'
        }`}
      >
        <button
          type="button"
          onClick={() => handleSelect('dashboard')}
          className="flex items-center gap-3 text-start focus-visible:outline-none"
        >
          <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-gradient-to-br from-[#8B5CF6] to-[#6D28D9] text-white shadow-sm shadow-[#8B5CF6]/20">
            <Shield className="h-4.5 w-4.5" />
          </div>
          {!collapsed && (
            <span className="text-[19px] font-bold tracking-tight text-zinc-900 dark:text-white whitespace-nowrap">
              {t.brand}
            </span>
          )}
        </button>

        <div className="flex items-center gap-1">
          {!collapsed && (
            <button
              type="button"
              onClick={toggleCollapse}
              className="hidden lg:inline-flex h-7 w-7 items-center justify-center rounded-lg text-zinc-400 hover:bg-zinc-100 hover:text-zinc-900 dark:hover:bg-white/[0.06] dark:hover:text-white transition-colors"
              aria-label={t.actions.collapseSidebar}
              title={t.actions.collapseSidebar}
            >
              <CollapseIcon className="h-4 w-4" />
            </button>
          )}
          <button
            type="button"
            onClick={onCloseMobile}
            className="rounded-lg p-1.5 text-zinc-500 hover:bg-zinc-100 dark:text-zinc-400 dark:hover:bg-white/[0.06] lg:hidden"
            aria-label={t.actions.close}
          >
            <X className="h-4.5 w-4.5" />
          </button>
        </div>
      </div>

      {/* Expand button when collapsed */}
      {collapsed && (
        <div className="hidden lg:flex justify-center pt-3">
          <button
            type="button"
            onClick={toggleCollapse}
            className="inline-flex h-8 w-8 items-center justify-center rounded-lg text-zinc-400 hover:bg-zinc-100 hover:text-zinc-900 dark:hover:bg-white/[0.06] dark:hover:text-white transition-colors"
            aria-label={t.actions.expandSidebar}
            title={t.actions.expandSidebar}
          >
            <CollapseIcon className="h-4 w-4" />
          </button>
        </div>
      )}

      {/* Primary Navigation List */}
      <nav className="flex-1 overflow-y-auto px-3 py-4 space-y-1" aria-label="Main Navigation">
        {PRIMARY_NAV_ITEMS.map(({ id, icon: Icon }) => {
          const isActive =
            activeModule === id ||
            (id === 'settings' &&
              (activeModule === 'categories' ||
                activeModule === 'payments' ||
                activeModule === 'profile'));
          const label = t.nav[id];

          return (
            <button
              key={id}
              type="button"
              onClick={() => handleSelect(id)}
              title={collapsed ? label : undefined}
              className={`group relative flex w-full items-center rounded-xl transition-colors duration-150 ${
                collapsed ? 'justify-center px-2 py-2.5' : 'gap-3 px-3.5 py-2.5'
              } ${
                isActive
                  ? 'text-[#7C3AED] dark:text-[#C4B5FD] font-semibold'
                  : 'text-zinc-600 dark:text-zinc-400 hover:bg-zinc-100 dark:hover:bg-white/[0.04] hover:text-zinc-900 dark:hover:text-zinc-100'
              }`}
            >
              {isActive && (
                <motion.span
                  layoutId={`sidebar-active-pill-${layoutScope}`}
                  transition={{ type: 'spring', stiffness: 420, damping: 34 }}
                  className="absolute inset-0 rounded-xl bg-[#8B5CF6]/15"
                />
              )}
              <Icon
                className={`relative z-10 h-[18px] w-[18px] shrink-0 transition-colors ${
                  isActive
                    ? 'text-[#8B5CF6]'
                    : 'text-zinc-400 dark:text-zinc-500 group-hover:text-zinc-700 dark:group-hover:text-zinc-200'
                }`}
              />
              {!collapsed && <span className="relative z-10 truncate text-sm">{label}</span>}
            </button>
          );
        })}
      </nav>

      {/* Bottom Zone: Theme Toggle & Logout */}
      <div className="border-t border-zinc-200 dark:border-white/[0.06] p-3 space-y-1.5">
        <button
          type="button"
          onClick={toggleTheme}
          title={isDark ? t.settings.lightMode : t.settings.darkMode}
          className={`flex w-full items-center rounded-xl text-sm text-zinc-600 dark:text-zinc-400 hover:bg-zinc-100 dark:hover:bg-white/[0.04] hover:text-zinc-900 dark:hover:text-zinc-100 transition-colors ${
            collapsed ? 'justify-center px-2 py-2.5' : 'justify-between px-3.5 py-2.5'
          }`}
        >
          <span className="flex items-center gap-3 min-w-0">
            {isDark ? (
              <Moon className="h-[18px] w-[18px] shrink-0 text-[#8B5CF6]" />
            ) : (
              <Sun className="h-[18px] w-[18px] shrink-0 text-amber-500" />
            )}
            {!collapsed && (
              <span className="truncate">
                {isDark ? t.settings.darkMode : t.settings.lightMode}
              </span>
            )}
          </span>
          {!collapsed && (
            <span
              className={`inline-flex h-5 w-9 shrink-0 items-center rounded-full p-0.5 transition-colors ${
                isDark ? 'bg-[#8B5CF6]' : 'bg-zinc-300'
              }`}
            >
              <span
                className={`h-4 w-4 rounded-full bg-white transition-transform ${
                  isDark ? 'translate-x-4 rtl:-translate-x-4' : 'translate-x-0'
                }`}
              />
            </span>
          )}
        </button>

        <button
          type="button"
          onClick={() => setLogoutConfirmOpen(true)}
          title={t.header.logout}
          className={`flex w-full items-center rounded-xl text-sm text-zinc-500 dark:text-zinc-400 hover:bg-red-500/10 hover:text-red-600 dark:hover:text-red-400 transition-colors ${
            collapsed ? 'justify-center px-2 py-2.5' : 'gap-3 px-3.5 py-2.5'
          }`}
        >
          <LogOut className="h-[18px] w-[18px] shrink-0" />
          {!collapsed && <span className="truncate">{t.header.logout}</span>}
        </button>
      </div>
    </div>
  );

  return (
    <>
      {/* Desktop persistent vertical sidebar */}
      <aside
        className={`hidden lg:block shrink-0 transition-[width] duration-200 ease-out ${
          collapsed ? 'w-[76px]' : 'w-[252px]'
        }`}
      >
        <div className="sticky top-0 h-screen">{renderSidebarContent('desktop')}</div>
      </aside>

      {/* Mobile overlay drawer */}
      <AnimatePresence>
        {mobileOpen && (
          <div className="fixed inset-0 z-50 flex lg:hidden">
            <motion.div
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              transition={{ duration: 0.16 }}
              className="fixed inset-0 bg-black/75 backdrop-blur-xs"
              onClick={onCloseMobile}
              aria-hidden="true"
            />
            <motion.div
              initial={{ x: isRtl ? 280 : -280, opacity: 0.9 }}
              animate={{ x: 0, opacity: 1 }}
              exit={{ x: isRtl ? 280 : -280, opacity: 0.9 }}
              transition={{ duration: 0.2, ease: [0.16, 1, 0.3, 1] }}
              className="relative z-10 h-full w-[268px] max-w-[82vw]"
            >
              {renderSidebarContent('mobile')}
            </motion.div>
          </div>
        )}
      </AnimatePresence>

      <ConfirmDialog
        open={logoutConfirmOpen}
        title={t.header.logoutTitle}
        body={t.header.logoutBody}
        confirmLabel={t.header.logout}
        danger={false}
        onCancel={() => setLogoutConfirmOpen(false)}
        onConfirm={() => {
          setLogoutConfirmOpen(false);
          signOut();
        }}
      />
    </>
  );
};
