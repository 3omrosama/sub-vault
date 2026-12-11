import React, { useEffect, useState } from 'react';
import {
  AlertCircle,
  ArrowLeft,
  CheckCircle2,
  Database,
  Download,
  Languages,
  Loader2,
  Shield,
  X,
} from 'lucide-react';
import { AnimatePresence, motion, MotionConfig } from 'motion/react';
import { Sidebar } from './components/layout/Sidebar';
import { TopBar } from './components/layout/TopBar';
import { InstallationWizard } from './components/onboarding/InstallationWizard';
import { InviteAcceptScreen } from './components/onboarding/InviteAcceptScreen';
import { SubscriptionDetailDrawer } from './components/subscriptions/SubscriptionDetailDrawer';
import { SubscriptionModal } from './components/subscriptions/SubscriptionModal';
import { SubVaultProvider, useSubVault } from './context/SubVaultContext';
import { CalendarPage } from './pages/CalendarPage';
import { CategoriesPage } from './pages/CategoriesPage';
import { DashboardPage } from './pages/DashboardPage';
import { InvoicesPage } from './pages/InvoicesPage';
import { NotificationsPage } from './pages/NotificationsPage';
import { PaymentMethodsPage } from './pages/PaymentMethodsPage';
import { ProfilePage } from './pages/ProfilePage';
import { ProvidersPage } from './pages/ProvidersPage';
import { ReportsPage } from './pages/ReportsPage';
import { SettingsPage } from './pages/SettingsPage';
import { SubscriptionsPage } from './pages/SubscriptionsPage';

function extractQueryParam(key: string): string {
  if (typeof window === 'undefined') return '';
  try {
    const params = new URLSearchParams(window.location.search);
    return params.get(key)?.trim() || '';
  } catch {
    return '';
  }
}

const AuthScreen: React.FC<{ initialResetToken?: string; onClearUrlToken?: () => void }> = ({
  initialResetToken = '',
  onClearUrlToken,
}) => {
  const {
    db,
    t,
    systemStatus,
    login,
    register,
    requestPasswordReset,
    confirmPasswordReset,
    authError,
    clearAuthError,
    isSyncing,
    updateSettings,
  } = useSubVault();
  const lang = db.settings.language;
  const publicRegistrationEnabled = systemStatus?.publicRegistrationEnabled === true;

  const [mode, setMode] = useState<'login' | 'register' | 'forgot' | 'reset'>(() =>
    initialResetToken ? 'reset' : 'login'
  );
  const [fullName, setFullName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [resetToken, setResetToken] = useState(initialResetToken);
  const [confirmNewPassword, setConfirmNewPassword] = useState('');
  const [localError, setLocalError] = useState('');
  const [successMessage, setSuccessMessage] = useState('');

  useEffect(() => {
    if (initialResetToken) {
      setResetToken(initialResetToken);
      setMode('reset');
    }
  }, [initialResetToken]);

  useEffect(() => {
    if (!publicRegistrationEnabled && mode === 'register') {
      setMode('login');
    }
  }, [publicRegistrationEnabled, mode]);

  const switchMode = (nextMode: 'login' | 'register' | 'forgot' | 'reset') => {
    if (nextMode === 'register' && !publicRegistrationEnabled) {
      return;
    }
    setMode(nextMode);
    setLocalError('');
    setSuccessMessage('');
    clearAuthError();
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setLocalError('');
    setSuccessMessage('');
    clearAuthError();

    if (mode === 'forgot') {
      const trimmedEmail = email.trim();
      if (!trimmedEmail) return;
      const res = await requestPasswordReset(trimmedEmail);
      if (res.ok) {
        setSuccessMessage(
          res.message ||
            'If an account with that email address exists, a password reset link has been sent.'
        );
      } else {
        setLocalError(res.error || 'Failed to request password reset.');
      }
      return;
    }

    if (mode === 'reset') {
      const cleanToken = resetToken.trim();
      if (!cleanToken) {
        setLocalError('Reset token is required.');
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
      if (password !== confirmNewPassword) {
        setLocalError(t.profile.passwordMismatch);
        return;
      }
      const res = await confirmPasswordReset({
        token: cleanToken,
        newPassword: password,
      });
      if (res.ok) {
        onClearUrlToken?.();
        setResetToken('');
        setPassword('');
        setConfirmNewPassword('');
        setMode('login');
        setSuccessMessage(t.authRecovery.resetSuccessBanner);
      } else {
        setLocalError(res.error || 'Invalid or expired reset link.');
      }
      return;
    }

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
      <motion.div
        initial={{ opacity: 0, y: 10 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.2, ease: [0.16, 1, 0.3, 1] }}
        className="w-full max-w-md rounded-2xl border border-zinc-200 dark:border-white/[0.08] bg-white dark:bg-[#141418] p-8 shadow-2xl"
      >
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

        {(mode === 'login' || mode === 'register') && publicRegistrationEnabled && (
          <div className="mt-6 grid grid-cols-2 rounded-xl bg-zinc-100 dark:bg-white/[0.04] p-1">
            <button
              type="button"
              onClick={() => switchMode('login')}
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
              onClick={() => switchMode('register')}
              className={`rounded-lg py-2 text-xs font-semibold transition-colors ${
                mode === 'register'
                  ? 'bg-white dark:bg-[#24242C] text-zinc-900 dark:text-white shadow-xs'
                  : 'text-zinc-600 dark:text-zinc-400'
              }`}
            >
              {lang === 'ar' ? 'إنشاء حساب' : 'Create Account'}
            </button>
          </div>
        )}

        {mode === 'login' && !publicRegistrationEnabled && (
          <div className="mt-6">
            <h2 className="text-base font-bold text-zinc-900 dark:text-white">
              {lang === 'ar' ? 'تسجيل الدخول' : 'Sign In'}
            </h2>
            <p className="mt-1 text-xs leading-relaxed text-zinc-500 dark:text-zinc-400">
              {lang === 'ar'
                ? 'التسجيل العام معطّل. الدخول متاح للحسابات الحالية أو عبر روابط الدعوة.'
                : 'Public registration is disabled. Sign in with an existing account or use an invitation link.'}
            </p>
          </div>
        )}

        {mode === 'forgot' && (
          <div className="mt-6">
            <h2 className="text-base font-bold text-zinc-900 dark:text-white">
              {t.authRecovery.forgotTitle}
            </h2>
            <p className="mt-1 text-xs leading-relaxed text-zinc-500 dark:text-zinc-400">
              {t.authRecovery.forgotSubtitle}
            </p>
          </div>
        )}

        {mode === 'reset' && (
          <div className="mt-6">
            <h2 className="text-base font-bold text-zinc-900 dark:text-white">
              {t.authRecovery.resetTitle}
            </h2>
            <p className="mt-1 text-xs leading-relaxed text-zinc-500 dark:text-zinc-400">
              {t.authRecovery.resetSubtitle}
            </p>
          </div>
        )}

        {(mode === 'login' || mode === 'register') && publicRegistrationEnabled && (
          <p className="mt-4 text-xs leading-relaxed text-zinc-500 dark:text-zinc-400">
            {t.header.signedOutDesc}
          </p>
        )}

        {successMessage && (
          <div className="mt-4 flex items-start gap-2 rounded-xl border border-emerald-500/30 bg-emerald-500/10 px-3.5 py-2.5 text-xs text-emerald-600 dark:text-emerald-400">
            <CheckCircle2 className="h-4 w-4 shrink-0 mt-0.5" />
            <span>{successMessage}</span>
          </div>
        )}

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

          {(mode === 'login' || mode === 'register' || mode === 'forgot') && (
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
          )}

          {mode === 'reset' && !initialResetToken && (
            <div>
              <label className="block text-xs font-medium text-zinc-600 dark:text-zinc-300 mb-1.5">
                {t.authRecovery.resetTokenLabel}
              </label>
              <input
                type="text"
                required
                value={resetToken}
                onChange={(e) => setResetToken(e.target.value)}
                placeholder="Paste reset token"
                className={`${inputClass} font-mono`}
              />
            </div>
          )}

          {(mode === 'login' || mode === 'register' || mode === 'reset') && (
            <div>
              <div className="flex items-center justify-between mb-1.5">
                <label className="block text-xs font-medium text-zinc-600 dark:text-zinc-300">
                  {mode === 'reset'
                    ? t.authRecovery.newPasswordLabel
                    : lang === 'ar'
                      ? 'كلمة المرور'
                      : 'Password'}
                </label>
                {mode === 'login' && (
                  <button
                    type="button"
                    onClick={() => switchMode('forgot')}
                    className="text-xs font-medium text-[#8B5CF6] hover:underline"
                  >
                    {t.authRecovery.forgotPasswordLink}
                  </button>
                )}
              </div>
              <input
                type="password"
                required
                minLength={mode === 'login' ? 1 : 10}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder={mode === 'login' ? '••••••••••' : 'Min. 10 characters'}
                autoComplete={mode === 'login' ? 'current-password' : 'new-password'}
                className={inputClass}
              />
            </div>
          )}

          {mode === 'reset' && (
            <div>
              <label className="block text-xs font-medium text-zinc-600 dark:text-zinc-300 mb-1.5">
                {t.authRecovery.confirmPasswordLabel}
              </label>
              <input
                type="password"
                required
                minLength={10}
                value={confirmNewPassword}
                onChange={(e) => setConfirmNewPassword(e.target.value)}
                placeholder="Confirm new password"
                autoComplete="new-password"
                className={inputClass}
              />
            </div>
          )}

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
                : mode === 'forgot'
                  ? isSyncing
                    ? t.authRecovery.sendingResetLink
                    : t.authRecovery.sendResetLink
                  : mode === 'reset'
                    ? isSyncing
                      ? t.authRecovery.resettingPassword
                      : t.authRecovery.submitNewPassword
                    : t.header.signBackIn}
            </span>
          </button>

          {(mode === 'forgot' || mode === 'reset') && (
            <div className="pt-1 text-center">
              <button
                type="button"
                onClick={() => {
                  onClearUrlToken?.();
                  switchMode('login');
                }}
                className="inline-flex items-center gap-1.5 text-xs font-medium text-zinc-500 hover:text-zinc-900 dark:text-zinc-400 dark:hover:text-white transition-colors"
              >
                <ArrowLeft className="h-3.5 w-3.5" />
                <span>{t.authRecovery.backToSignIn}</span>
              </button>
            </div>
          )}
        </form>
      </motion.div>
    </div>
  );
};

const SubVaultShell: React.FC = () => {
  const {
    db,
    activeModule,
    systemStatus,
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
  const [urlResetToken, setUrlResetToken] = useState<string>(() =>
    extractQueryParam('resetToken')
  );
  const [urlInviteToken, setUrlInviteToken] = useState<string>(() =>
    extractQueryParam('inviteToken')
  );
  const lang = db.settings.language;

  const clearUrlResetToken = () => {
    setUrlResetToken('');
    if (typeof window !== 'undefined' && window.location.search.includes('resetToken')) {
      const url = new URL(window.location.href);
      url.searchParams.delete('resetToken');
      window.history.replaceState({}, document.title, url.pathname + url.search);
    }
  };

  const clearUrlInviteToken = () => {
    setUrlInviteToken('');
    if (typeof window !== 'undefined' && window.location.search.includes('inviteToken')) {
      const url = new URL(window.location.href);
      url.searchParams.delete('inviteToken');
      window.history.replaceState({}, document.title, url.pathname + url.search);
    }
  };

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

  // Block all normal application access until initial setup is completed and locked
  if (systemStatus && !systemStatus.installationCompleted) {
    return <InstallationWizard />;
  }

  // Dedicated invitation onboarding flow (?inviteToken=...)
  if (urlInviteToken) {
    return <InviteAcceptScreen token={urlInviteToken} onDone={clearUrlInviteToken} />;
  }

  if (authStatus === 'unauthenticated' || urlResetToken) {
    return (
      <AuthScreen
        initialResetToken={urlResetToken}
        onClearUrlToken={clearUrlResetToken}
      />
    );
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
      case 'profile':
        return <ProfilePage />;
    }
  };

  return (
    <div className="flex min-h-screen bg-[#F5F5F7] text-[#09090B] dark:bg-[#000000] dark:text-[#FAFAFA] transition-colors duration-150">
      <Sidebar
        mobileOpen={mobileMenuOpen}
        onCloseMobile={() => setMobileMenuOpen(false)}
      />

      <div className="relative flex min-w-0 flex-1 flex-col">
        {/* Subtle top synchronization progress bar */}
        <AnimatePresence>
          {isSyncing && (
            <motion.div
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              transition={{ duration: 0.15 }}
              className="pointer-events-none fixed inset-x-0 top-0 z-50 h-0.5 overflow-hidden bg-[#8B5CF6]/20"
            >
              <div className="h-full w-1/3 animate-pulse bg-gradient-to-r from-transparent via-[#8B5CF6] to-transparent" />
            </motion.div>
          )}
        </AnimatePresence>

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

            <AnimatePresence mode="wait" initial={false}>
              <motion.div
                key={activeModule}
                initial={{ opacity: 0, y: 6 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: -4 }}
                transition={{ duration: 0.16, ease: [0.16, 1, 0.3, 1] }}
              >
                {renderActivePage()}
              </motion.div>
            </AnimatePresence>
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
    <MotionConfig reducedMotion="user">
      <SubVaultProvider>
        <SubVaultShell />
      </SubVaultProvider>
    </MotionConfig>
  );
}
