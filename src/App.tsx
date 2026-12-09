import React, { useState } from 'react';
import {
  AlertCircle,
  Database,
  Download,
  Languages,
  Loader2,
  Shield,
  X,
} from 'lucide-react';
import { Sidebar } from './components/layout/Sidebar';
import { TopBar } from './components/layout/TopBar';
import { SubscriptionDetailDrawer } from './components/subscriptions/SubscriptionDetailDrawer';
import { SubscriptionModal } from './components/subscriptions/SubscriptionModal';
import { SubVaultProvider, useSubVault } from './context/SubVaultContext';
import { CalendarPage } from './pages/CalendarPage';
import { CategoriesPage } from './pages/CategoriesPage';
import { DashboardPage } from './pages/DashboardPage';
import { InvoicesPage } from './pages/InvoicesPage';
import { NotificationsPage } from './pages/NotificationsPage';
import { PaymentMethodsPage } from './pages/PaymentMethodsPage';
import { ProvidersPage } from './pages/ProvidersPage';
import { ReportsPage } from './pages/ReportsPage';
import { SettingsPage } from './pages/SettingsPage';
import { SubscriptionsPage } from './pages/SubscriptionsPage';

const AuthScreen: React.FC = () => {
  const { db, t, login, register, authError, clearAuthError, isSyncing, updateSettings } =
    useSubVault();
  const lang = db.settings.language;

  const [mode, setMode] = useState<'login' | 'register'>('login');
  const [fullName, setFullName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [localError, setLocalError] = useState('');

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setLocalError('');
    clearAuthError();

    const trimmedEmail = email.trim();
    if (!trimmedEmail || !password) return;

    if (mode === 'register') {
      if (fullName.trim().length < 2) {
        setLocalError(
          lang === 'ar' ? 'الاسم الكامل مطلوب.' : 'Please enter your full name.'
        );
        return;
      }
      if (password.length < 10) {
        setLocalError(
          lang === 'ar'
            ? 'يجب أن تتكون كلمة المرور من 10 أحرف على الأقل.'
            : 'Password must be at least 10 characters.'
        );
        return;
      }
      await register({ email: trimmedEmail, password, fullName: fullName.trim() });
    } else {
      await login(trimmedEmail, password);
    }
  };

  const displayError = localError || authError;
  const inputClass =
    'w-full rounded-xl border border-zinc-200 dark:border-white/10 bg-zinc-50 dark:bg-[#1B1B21] px-3.5 py-2.5 text-sm text-zinc-900 dark:text-white placeholder:text-zinc-400 dark:placeholder:text-zinc-500 focus:border-[#8B5CF6] focus:outline-none focus:ring-2 focus:ring-[#8B5CF6]/20 transition-colors';

  return (
    <div className="flex min-h-screen items-center justify-center bg-[#F5F5F7] dark:bg-[#000000] p-6">
      <div className="w-full max-w-md rounded-2xl border border-zinc-200 dark:border-white/[0.08] bg-white dark:bg-[#141418] p-8 shadow-2xl">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-3">
            <div className="flex h-11 w-11 items-center justify-center rounded-2xl bg-gradient-to-br from-[#8B5CF6] to-[#6D28D9] text-white shadow-md shadow-[#8B5CF6]/20">
              <Shield className="h-5 w-5" />
            </div>
            <div>
              <h1 className="text-lg font-bold text-zinc-900 dark:text-white">{t.brand}</h1>
              <p className="text-xs text-zinc-500 dark:text-zinc-400">{t.brandTagline}</p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => updateSettings({ language: lang === 'en' ? 'ar' : 'en' })}
            className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-200 dark:border-white/10 px-2.5 py-1.5 text-xs font-medium text-zinc-600 dark:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-white/5"
          >
            <Languages className="h-3.5 w-3.5 text-[#8B5CF6]" />
            <span>{lang === 'en' ? 'العربية' : 'EN'}</span>
          </button>
        </div>

        <div className="mt-6 grid grid-cols-2 rounded-xl bg-zinc-100 dark:bg-white/[0.04] p-1">
          <button
            type="button"
            onClick={() => {
              setMode('login');
              setLocalError('');
              clearAuthError();
            }}
            className={`rounded-lg py-2 text-xs font-semibold transition-colors ${
              mode === 'login'
                ? 'bg-white dark:bg-[#24242C] text-zinc-900 dark:text-white shadow-xs'
                : 'text-zinc-600 dark:text-zinc-400'
            }`}
          >
            {lang === 'ar' ? 'تسجيل الدخول' : 'Sign In'}
          </button>
          <button
            type="button"
            onClick={() => {
              setMode('register');
              setLocalError('');
              clearAuthError();
            }}
            className={`rounded-lg py-2 text-xs font-semibold transition-colors ${
              mode === 'register'
                ? 'bg-white dark:bg-[#24242C] text-zinc-900 dark:text-white shadow-xs'
                : 'text-zinc-600 dark:text-zinc-400'
            }`}
          >
            {lang === 'ar' ? 'إنشاء حساب' : 'Create Account'}
          </button>
        </div>

        <p className="mt-4 text-xs leading-relaxed text-zinc-500 dark:text-zinc-400">
          {t.header.signedOutDesc}
        </p>

        {displayError && (
          <div className="mt-4 flex items-start gap-2 rounded-xl border border-red-500/30 bg-red-500/10 px-3.5 py-2.5 text-xs text-red-600 dark:text-red-400">
            <AlertCircle className="h-4 w-4 shrink-0 mt-0.5" />
            <span>{displayError}</span>
          </div>
        )}

        <form onSubmit={handleSubmit} className="mt-5 space-y-4">
          {mode === 'register' && (
            <div>
              <label className="block text-xs font-medium text-zinc-600 dark:text-zinc-300 mb-1.5">
                {lang === 'ar' ? 'الاسم الكامل' : 'Full Name'}
              </label>
              <input
                type="text"
                required
                value={fullName}
                onChange={(e) => setFullName(e.target.value)}
                placeholder="Alex Morgan"
                autoComplete="name"
                className={inputClass}
              />
            </div>
          )}

          <div>
            <label className="block text-xs font-medium text-zinc-600 dark:text-zinc-300 mb-1.5">
              {lang === 'ar' ? 'البريد الإلكتروني' : 'Email Address'}
            </label>
            <input
              type="email"
              required
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="name@company.com"
              autoComplete="email"
              className={inputClass}
            />
          </div>

          <div>
            <label className="block text-xs font-medium text-zinc-600 dark:text-zinc-300 mb-1.5">
              {lang === 'ar' ? 'كلمة المرور' : 'Password'}
            </label>
            <input
              type="password"
              required
              minLength={mode === 'register' ? 10 : 1}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder={mode === 'register' ? 'Min. 10 characters' : '••••••••••'}
              autoComplete={mode === 'register' ? 'new-password' : 'current-password'}
              className={inputClass}
            />
          </div>

          <button
            type="submit"
            disabled={isSyncing}
            className="flex w-full items-center justify-center gap-2 rounded-xl bg-[#7C3AED] px-4 py-2.5 text-sm font-semibold text-white hover:bg-[#6D28D9] disabled:opacity-60 transition-colors"
          >
            {isSyncing && <Loader2 className="h-4 w-4 animate-spin" />}
            <span>
              {mode === 'register'
                ? lang === 'ar'
                  ? 'إنشاء مساحة عمل SubVault'
                  : 'Create SubVault Account'
                : t.header.signBackIn}
            </span>
          </button>
        </form>
      </div>
    </div>
  );
};

const SubVaultShell: React.FC = () => {
  const {
    db,
    activeModule,
    authStatus,
    syncError,
    clearSyncError,
    legacyLocalBackup,
    importLegacyLocalData,
    dismissLegacyMigration,
    exportLegacyLocalBackup,
    isSyncing,
    t,
  } = useSubVault();
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [migrationStatus, setMigrationStatus] = useState<string | null>(null);
  const lang = db.settings.language;

  if (authStatus === 'loading') {
    return (
      <div className="flex min-h-screen items-center justify-center bg-[#F5F5F7] dark:bg-[#000000]">
        <div className="flex flex-col items-center gap-3">
          <div className="flex h-12 w-12 items-center justify-center rounded-2xl bg-gradient-to-br from-[#8B5CF6] to-[#6D28D9] text-white">
            <Shield className="h-6 w-6" />
          </div>
          <Loader2 className="h-5 w-5 animate-spin text-[#8B5CF6]" />
        </div>
      </div>
    );
  }

  if (authStatus === 'unauthenticated') {
    return <AuthScreen />;
  }

  const renderActivePage = () => {
    switch (activeModule) {
      case 'dashboard':
        return <DashboardPage />;
      case 'subscriptions':
        return <SubscriptionsPage key="all" />;
      case 'domains':
        return (
          <SubscriptionsPage
            key="domains"
            presetCategories={['cat_domains']}
            moduleHeading={t.nav.domains}
          />
        );
      case 'servers':
        return (
          <SubscriptionsPage
            key="servers"
            presetCategories={['cat_hosting_vps', 'cat_dedicated', 'cat_cloud']}
            moduleHeading={t.nav.servers}
          />
        );
      case 'software':
        return (
          <SubscriptionsPage
            key="software"
            presetCategories={[
              'cat_software',
              'cat_ai',
              'cat_design',
              'cat_productivity',
              'cat_ssl',
              'cat_security',
            ]}
            moduleHeading={t.nav.software}
          />
        );
      case 'categories':
        return <CategoriesPage />;
      case 'providers':
        return <ProvidersPage />;
      case 'invoices':
        return <InvoicesPage />;
      case 'calendar':
        return <CalendarPage />;
      case 'reports':
        return <ReportsPage />;
      case 'payments':
        return <PaymentMethodsPage />;
      case 'notifications':
        return <NotificationsPage />;
      case 'settings':
        return <SettingsPage />;
    }
  };

  return (
    <div className="flex min-h-screen bg-[#F5F5F7] text-[#09090B] dark:bg-[#000000] dark:text-[#FAFAFA] transition-colors duration-150">
      <Sidebar
        mobileOpen={mobileMenuOpen}
        onCloseMobile={() => setMobileMenuOpen(false)}
      />

      <div className="flex min-w-0 flex-1 flex-col">
        <TopBar onOpenMobileMenu={() => setMobileMenuOpen(true)} />

        <main className="flex-1 px-4 py-6 sm:px-6 lg:px-8">
          <div className="mx-auto max-w-[1440px] space-y-5">
            {syncError && (
              <div className="flex items-center justify-between gap-3 rounded-xl border border-red-500/30 bg-red-500/10 px-4 py-3 text-xs text-red-600 dark:text-red-400">
                <div className="flex items-center gap-2 min-w-0">
                  <AlertCircle className="h-4 w-4 shrink-0" />
                  <span className="truncate">{syncError}</span>
                </div>
                <button
                  type="button"
                  onClick={clearSyncError}
                  className="rounded p-1 hover:bg-red-500/10 shrink-0"
                  aria-label={t.actions.close}
                >
                  <X className="h-4 w-4" />
                </button>
              </div>
            )}

            {migrationStatus && (
              <div className="flex items-center justify-between gap-3 rounded-xl border border-emerald-500/30 bg-emerald-500/10 px-4 py-3 text-xs text-emerald-700 dark:text-emerald-300">
                <span>{migrationStatus}</span>
                <button
                  type="button"
                  onClick={() => setMigrationStatus(null)}
                  className="rounded p-1 hover:bg-emerald-500/10"
                  aria-label={t.actions.close}
                >
                  <X className="h-4 w-4" />
                </button>
              </div>
            )}

            {legacyLocalBackup && (
              <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between rounded-2xl border border-[#8B5CF6]/35 bg-[#8B5CF6]/[0.07] px-5 py-4">
                <div className="flex items-start gap-3">
                  <Database className="h-5 w-5 text-[#8B5CF6] shrink-0 mt-0.5" />
                  <div>
                    <p className="text-sm font-semibold text-zinc-900 dark:text-white">
                      {lang === 'ar'
                        ? 'تم العثور على بيانات متصفح سابقة قابلة للترحيل إلى PostgreSQL'
                        : 'Legacy browser storage data detected'}
                    </p>
                    <p className="mt-0.5 text-xs text-zinc-600 dark:text-zinc-300">
                      {lang === 'ar'
                        ? `${legacyLocalBackup.subscriptions.length} اشتراك و ${legacyLocalBackup.providers.length} مزود جاهزون للاستيراد الآمن لمرة واحدة.`
                        : `${legacyLocalBackup.subscriptions.length} subscriptions and ${legacyLocalBackup.providers.length} providers ready for safe one-time PostgreSQL import.`}
                    </p>
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-2 shrink-0">
                  <button
                    type="button"
                    disabled={isSyncing}
                    onClick={async () => {
                      const res = await importLegacyLocalData();
                      if (res.ok && res.summary) {
                        setMigrationStatus(
                          lang === 'ar'
                            ? `تم ترحيل ${res.summary.createdSubscriptions} اشتراك بنجاح إلى PostgreSQL.`
                            : `Migrated ${res.summary.createdSubscriptions} subscriptions and ${res.summary.createdProviders} providers to PostgreSQL.`
                        );
                      }
                    }}
                    className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-[#7C3AED] px-3.5 text-xs font-medium text-white hover:bg-[#6D28D9] disabled:opacity-60"
                  >
                    {lang === 'ar' ? 'ترحيل إلى PostgreSQL' : 'Migrate to PostgreSQL'}
                  </button>
                  <button
                    type="button"
                    onClick={exportLegacyLocalBackup}
                    className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-zinc-300 dark:border-white/15 px-3 text-xs font-medium text-zinc-700 dark:text-zinc-200 hover:bg-zinc-100 dark:hover:bg-white/5"
                  >
                    <Download className="h-3.5 w-3.5" />
                    <span>{lang === 'ar' ? 'تصدير JSON' : 'Download JSON'}</span>
                  </button>
                  <button
                    type="button"
                    onClick={dismissLegacyMigration}
                    className="inline-flex h-8 items-center rounded-lg px-2.5 text-xs text-zinc-500 hover:text-zinc-900 dark:text-zinc-400 dark:hover:text-white"
                  >
                    {t.actions.dismiss}
                  </button>
                </div>
              </div>
            )}

            {renderActivePage()}
          </div>
        </main>
      </div>

      {/* Global Subscription Add/Edit Modal & Inspection Drawer */}
      <SubscriptionModal />
      <SubscriptionDetailDrawer />
    </div>
  );
};

export default function App() {
  return (
    <SubVaultProvider>
      <SubVaultShell />
    </SubVaultProvider>
  );
}
