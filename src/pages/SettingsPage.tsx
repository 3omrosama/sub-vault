import React, { useEffect, useState } from 'react';
import {
  AlertCircle,
  Check,
  CheckCircle2,
  CreditCard,
  Download,
  FolderKanban,
  Loader2,
  Lock,
  Mail,
  RotateCcw,
  Send,
  Settings,
  ShieldCheck,
  Upload,
  User,
  Users,
  Wifi,
} from 'lucide-react';
import { ConfirmDialog } from '../components/common/ConfirmDialog';
import { UsersManagementSection } from '../components/settings/UsersManagementSection';
import { useSubVault } from '../context/SubVaultContext';
import {
  CurrencyCode,
  REMINDER_DAY_OPTIONS,
  SmtpEncryptionMode,
  SUPPORTED_CURRENCIES,
} from '../types/subvault';
import { getTodayISO } from '../utils/calculations';

export const SettingsPage: React.FC = () => {
  const {
    db,
    t,
    authUser,
    activeWorkspace,
    setActiveModule,
    updateSettings,
    resetDemoData,
    exportBackupJson,
    importBackupJson,
    getWorkspaceSmtpSettings,
    saveWorkspaceSmtpSettings,
    testWorkspaceSmtpSettings,
  } = useSubVault();

  const settings = db.settings;
  const isSuperAdmin = authUser?.platformRole === 'super_admin';
  const [settingsTab, setSettingsTab] = useState<'general' | 'users'>('general');
  const [confirmReset, setConfirmReset] = useState(false);
  const [feedback, setFeedback] = useState<{ type: 'success' | 'error'; msg: string } | null>(null);
  const [rateDrafts, setRateDrafts] = useState<Partial<Record<CurrencyCode, string>>>({});

  // SMTP State (Workspace Owner & Admin only)
  const canManageSmtp =
    activeWorkspace?.role === 'owner' || activeWorkspace?.role === 'admin';

  const [smtpLoading, setSmtpLoading] = useState(false);
  const [smtpSaving, setSmtpSaving] = useState(false);
  const [smtpTesting, setSmtpTesting] = useState(false);
  const [smtpSendingTest, setSmtpSendingTest] = useState(false);
  const [smtpConfigured, setSmtpConfigured] = useState(false);
  const [smtpEnabled, setSmtpEnabled] = useState(true);
  const [smtpHost, setSmtpHost] = useState('');
  const [smtpPort, setSmtpPort] = useState('587');
  const [smtpEncryption, setSmtpEncryption] = useState<SmtpEncryptionMode>('starttls');
  const [smtpUsername, setSmtpUsername] = useState('');
  const [smtpPassword, setSmtpPassword] = useState('');
  const [smtpHasSavedPassword, setSmtpHasSavedPassword] = useState(false);
  const [smtpSenderName, setSmtpSenderName] = useState('SubVault Alerts');
  const [smtpSenderEmail, setSmtpSenderEmail] = useState('');
  const [testRecipientEmail, setTestRecipientEmail] = useState(authUser?.email || '');
  const [smtpFeedback, setSmtpFeedback] = useState<{
    type: 'success' | 'error';
    msg: string;
  } | null>(null);

  useEffect(() => {
    if (authUser?.email && !testRecipientEmail) {
      setTestRecipientEmail(authUser.email);
    }
  }, [authUser?.email, testRecipientEmail]);

  useEffect(() => {
    let cancelled = false;
    if (!canManageSmtp || !activeWorkspace?.id) return;

    (async () => {
      setSmtpLoading(true);
      const res = await getWorkspaceSmtpSettings();
      if (cancelled) return;
      setSmtpLoading(false);
      if (res.ok && res.data) {
        setSmtpConfigured(res.data.configured);
        setSmtpEnabled(res.data.isEnabled);
        setSmtpHost(res.data.host);
        setSmtpPort(String(res.data.port || 587));
        setSmtpEncryption(res.data.encryption);
        setSmtpUsername(res.data.username);
        setSmtpPassword('');
        setSmtpHasSavedPassword(res.data.hasPassword);
        setSmtpSenderName(res.data.senderName || 'SubVault Alerts');
        setSmtpSenderEmail(res.data.senderEmail);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [activeWorkspace?.id, canManageSmtp, getWorkspaceSmtpSettings]);

  const showToast = (type: 'success' | 'error', msg: string) => {
    setFeedback({ type, msg });
    setTimeout(() => setFeedback(null), 4000);
  };

  const handleRateChange = (code: CurrencyCode, rawVal: string) => {
    setRateDrafts((prev) => ({ ...prev, [code]: rawVal }));
    if (rawVal.trim() === '') return;
    const parsed = Number(rawVal);
    if (Number.isNaN(parsed) || parsed <= 0) return;
    updateSettings({
      exchangeRates: {
        ...settings.exchangeRates,
        ratesPerUSD: {
          ...settings.exchangeRates.ratesPerUSD,
          [code]: parsed,
        },
        lastUpdated: getTodayISO(),
      },
    });
  };

  const handleRateBlur = (code: CurrencyCode) => {
    setRateDrafts((prev) => {
      const next = { ...prev };
      delete next[code];
      return next;
    });
  };

  const toggleDefaultReminder = (day: number) => {
    const current = settings.defaultReminderDays;
    const next = current.includes(day)
      ? current.filter((d) => d !== day)
      : [...current, day].sort((a, b) => b - a);
    updateSettings({ defaultReminderDays: next });
  };

  const handleExportBackup = () => {
    const json = exportBackupJson();
    const blob = new Blob([json], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `subvault-backup-${getTodayISO()}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  const handleImportFile = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = async () => {
      const content = typeof reader.result === 'string' ? reader.result : '';
      const res = await importBackupJson(content);
      if (res.ok) {
        showToast('success', t.settings.importSuccess);
      } else {
        showToast('error', res.error || t.settings.importError);
      }
    };
    reader.readAsText(file);
    e.target.value = '';
  };

  const handleEncryptionChange = (enc: SmtpEncryptionMode) => {
    setSmtpEncryption(enc);
    if (enc === 'ssl_tls' && (smtpPort === '587' || smtpPort === '25')) {
      setSmtpPort('465');
    } else if (enc === 'starttls' && (smtpPort === '465' || smtpPort === '25')) {
      setSmtpPort('587');
    } else if (enc === 'none' && (smtpPort === '465' || smtpPort === '587')) {
      setSmtpPort('25');
    }
  };

  const handleSaveSmtp = async (e: React.FormEvent) => {
    e.preventDefault();
    const parsedPort = Number.parseInt(smtpPort, 10);
    if (!smtpHost.trim() || !smtpSenderEmail.trim() || Number.isNaN(parsedPort)) {
      setSmtpFeedback({
        type: 'error',
        msg: 'Please provide a valid SMTP Host, Port, and Sender Email.',
      });
      return;
    }

    setSmtpSaving(true);
    setSmtpFeedback(null);
    const res = await saveWorkspaceSmtpSettings({
      isEnabled: smtpEnabled,
      host: smtpHost.trim(),
      port: parsedPort,
      encryption: smtpEncryption,
      username: smtpUsername.trim(),
      password: smtpPassword.trim() || undefined,
      senderName: smtpSenderName.trim() || 'SubVault Alerts',
      senderEmail: smtpSenderEmail.trim(),
    });
    setSmtpSaving(false);

    if (res.ok && res.data) {
      setSmtpConfigured(res.data.configured);
      setSmtpHasSavedPassword(res.data.hasPassword);
      setSmtpPassword('');
      setSmtpFeedback({ type: 'success', msg: t.smtp.smtpSavedToast });
      showToast('success', t.smtp.smtpSavedToast);
    } else {
      setSmtpFeedback({
        type: 'error',
        msg: res.error || 'Failed to save SMTP configuration.',
      });
    }
  };

  const handleTestSmtpConnection = async () => {
    const parsedPort = Number.parseInt(smtpPort, 10);
    if (!smtpHost.trim() || !smtpSenderEmail.trim() || Number.isNaN(parsedPort)) {
      setSmtpFeedback({
        type: 'error',
        msg: 'SMTP Host, Port, and Sender Email are required before testing.',
      });
      return;
    }

    setSmtpTesting(true);
    setSmtpFeedback(null);
    const res = await testWorkspaceSmtpSettings({
      mode: 'verify',
      draftConfig: {
        host: smtpHost.trim(),
        port: parsedPort,
        encryption: smtpEncryption,
        username: smtpUsername.trim() || undefined,
        password: smtpPassword.trim() || undefined,
        senderName: smtpSenderName.trim() || 'SubVault Alerts',
        senderEmail: smtpSenderEmail.trim(),
      },
    });
    setSmtpTesting(false);

    if (res.ok) {
      setSmtpFeedback({
        type: 'success',
        msg: `${t.smtp.testVerifySuccess}${res.latencyMs !== undefined ? ` (${res.latencyMs} ms)` : ''}.`,
      });
    } else {
      setSmtpFeedback({
        type: 'error',
        msg: res.error || 'SMTP connection verification failed.',
      });
    }
  };

  const handleSendTestEmail = async () => {
    const parsedPort = Number.parseInt(smtpPort, 10);
    const recipient = testRecipientEmail.trim();
    if (!recipient) {
      setSmtpFeedback({
        type: 'error',
        msg: 'Please enter a recipient email address for the test email.',
      });
      return;
    }

    setSmtpSendingTest(true);
    setSmtpFeedback(null);
    const res = await testWorkspaceSmtpSettings({
      mode: 'send_test',
      recipientEmail: recipient,
      draftConfig: {
        host: smtpHost.trim(),
        port: parsedPort || 587,
        encryption: smtpEncryption,
        username: smtpUsername.trim() || undefined,
        password: smtpPassword.trim() || undefined,
        senderName: smtpSenderName.trim() || 'SubVault Alerts',
        senderEmail: smtpSenderEmail.trim(),
      },
    });
    setSmtpSendingTest(false);

    if (res.ok) {
      setSmtpFeedback({
        type: 'success',
        msg: `${t.smtp.testEmailSuccess} ${recipient}`,
      });
    } else {
      setSmtpFeedback({
        type: 'error',
        msg: res.error || 'Failed to send test email.',
      });
    }
  };

  const inputClass =
    'w-full rounded-xl border border-zinc-200 dark:border-white/10 bg-zinc-50 dark:bg-[#1B1B21] px-3 py-2 text-sm text-zinc-900 dark:text-white focus:border-[#8B5CF6] focus:outline-none';

  return (
    <div className="max-w-4xl space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="inline-flex flex-wrap rounded-xl bg-zinc-100 dark:bg-[#141418] border border-zinc-200 dark:border-white/[0.08] p-1">
          <button
            type="button"
            onClick={() => {
              setActiveModule('settings');
              setSettingsTab('general');
            }}
            className={`inline-flex items-center gap-1.5 rounded-lg px-3.5 py-1.5 text-xs font-medium whitespace-nowrap transition-colors ${
              settingsTab === 'general'
                ? 'bg-[#7C3AED] text-white'
                : 'text-zinc-600 dark:text-zinc-400 hover:text-zinc-900 dark:hover:text-white'
            }`}
          >
            <Settings className="h-3.5 w-3.5" />
            <span>{t.nav.settings}</span>
          </button>
          {isSuperAdmin && (
            <button
              type="button"
              onClick={() => setSettingsTab('users')}
              className={`inline-flex items-center gap-1.5 rounded-lg px-3.5 py-1.5 text-xs font-medium whitespace-nowrap transition-colors ${
                settingsTab === 'users'
                  ? 'bg-[#7C3AED] text-white'
                  : 'text-zinc-600 dark:text-zinc-400 hover:text-zinc-900 dark:hover:text-white'
              }`}
            >
              <Users className="h-3.5 w-3.5" />
              <span>{settings.language === 'ar' ? 'المستخدمون والصلاحيات' : 'Users & Access'}</span>
            </button>
          )}
          <button
            type="button"
            onClick={() => setActiveModule('profile')}
            className="inline-flex items-center gap-1.5 rounded-lg px-3.5 py-1.5 text-xs font-medium text-zinc-600 dark:text-zinc-400 hover:text-zinc-900 dark:hover:text-white whitespace-nowrap transition-colors"
          >
            <User className="h-3.5 w-3.5" />
            <span>{t.nav.profile}</span>
          </button>
          <button
            type="button"
            onClick={() => setActiveModule('categories')}
            className="inline-flex items-center gap-1.5 rounded-lg px-3.5 py-1.5 text-xs font-medium text-zinc-600 dark:text-zinc-400 hover:text-zinc-900 dark:hover:text-white whitespace-nowrap transition-colors"
          >
            <FolderKanban className="h-3.5 w-3.5" />
            <span>{t.nav.categories}</span>
          </button>
          <button
            type="button"
            onClick={() => setActiveModule('payments')}
            className="inline-flex items-center gap-1.5 rounded-lg px-3.5 py-1.5 text-xs font-medium text-zinc-600 dark:text-zinc-400 hover:text-zinc-900 dark:hover:text-white whitespace-nowrap transition-colors"
          >
            <CreditCard className="h-3.5 w-3.5" />
            <span>{t.nav.payments}</span>
          </button>
        </div>

        {feedback && (
          <div
            className={`inline-flex items-center gap-1.5 rounded-xl border px-3 py-1.5 text-xs font-medium ${
              feedback.type === 'success'
                ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-600 dark:text-emerald-400'
                : 'border-red-500/30 bg-red-500/10 text-red-600 dark:text-red-400'
            }`}
          >
            <Check className="h-3.5 w-3.5" />
            <span>{feedback.msg}</span>
          </div>
        )}
      </div>

      {isSuperAdmin && settingsTab === 'users' ? (
        <UsersManagementSection />
      ) : (
        <>
      {/* Section 1: Workspace & Preferences */}
      <section className="rounded-2xl border border-zinc-200 dark:border-white/[0.08] bg-white dark:bg-[#141418] p-6 space-y-5">
        <h3 className="text-base font-semibold text-zinc-900 dark:text-white">
          {t.settings.generalSection}
        </h3>

        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <div className="sm:col-span-2">
            <label className="block text-xs font-medium text-zinc-600 dark:text-zinc-300 mb-1.5">
              {t.settings.workspaceName}
            </label>
            <input
              type="text"
              value={settings.workspaceName}
              onChange={(e) => updateSettings({ workspaceName: e.target.value })}
              className={inputClass}
            />
          </div>

          <div>
            <label className="block text-xs font-medium text-zinc-600 dark:text-zinc-300 mb-1.5">
              {t.settings.language}
            </label>
            <div className="inline-flex w-full rounded-lg bg-zinc-100 dark:bg-white/[0.04] p-1">
              <button
                type="button"
                onClick={() => updateSettings({ language: 'en' })}
                className={`flex-1 rounded-md py-1.5 text-xs font-medium transition-colors ${
                  settings.language === 'en'
                    ? 'bg-[#7C3AED] text-white'
                    : 'text-zinc-600 dark:text-zinc-400'
                }`}
              >
                English (LTR)
              </button>
              <button
                type="button"
                onClick={() => updateSettings({ language: 'ar' })}
                className={`flex-1 rounded-md py-1.5 text-xs font-medium transition-colors ${
                  settings.language === 'ar'
                    ? 'bg-[#7C3AED] text-white'
                    : 'text-zinc-600 dark:text-zinc-400'
                }`}
              >
                العربية (RTL)
              </button>
            </div>
          </div>

          <div>
            <label className="block text-xs font-medium text-zinc-600 dark:text-zinc-300 mb-1.5">
              {t.settings.theme}
            </label>
            <div className="inline-flex w-full rounded-lg bg-zinc-100 dark:bg-white/[0.04] p-1">
              <button
                type="button"
                onClick={() => updateSettings({ theme: 'dark' })}
                className={`flex-1 rounded-md py-1.5 text-xs font-medium transition-colors ${
                  settings.theme === 'dark'
                    ? 'bg-[#7C3AED] text-white'
                    : 'text-zinc-600 dark:text-zinc-400'
                }`}
              >
                {t.settings.darkMode}
              </button>
              <button
                type="button"
                onClick={() => updateSettings({ theme: 'light' })}
                className={`flex-1 rounded-md py-1.5 text-xs font-medium transition-colors ${
                  settings.theme === 'light'
                    ? 'bg-[#7C3AED] text-white'
                    : 'text-zinc-600 dark:text-zinc-400'
                }`}
              >
                {t.settings.lightMode}
              </button>
            </div>
          </div>

          <div>
            <label className="block text-xs font-medium text-zinc-600 dark:text-zinc-300 mb-1.5">
              {t.settings.defaultCurrency}
            </label>
            <select
              value={settings.defaultCurrency}
              onChange={(e) =>
                updateSettings({ defaultCurrency: e.target.value as CurrencyCode })
              }
              className={`${inputClass} font-mono`}
            >
              {SUPPORTED_CURRENCIES.map((c) => (
                <option key={c} value={c}>
                  {c}
                </option>
              ))}
            </select>
          </div>
        </div>
      </section>

      {/* Section 2: Email & SMTP Configuration (Phase 3) */}
      <section className="rounded-2xl border border-zinc-200 dark:border-white/[0.08] bg-white dark:bg-[#141418] p-6 space-y-5">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-zinc-100 dark:border-white/[0.06] pb-4">
          <div className="flex items-start gap-3">
            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-[#8B5CF6]/15 text-[#8B5CF6]">
              <Mail className="h-4.5 w-4.5" />
            </div>
            <div>
              <h3 className="text-base font-semibold text-zinc-900 dark:text-white">
                {t.smtp.sectionTitle}
              </h3>
              <p className="mt-0.5 text-xs leading-relaxed text-zinc-500 dark:text-zinc-400">
                {t.smtp.sectionDesc}
              </p>
            </div>
          </div>

          {canManageSmtp && (
            <span
              className={`inline-flex items-center gap-1.5 self-start sm:self-auto rounded-lg px-2.5 py-1 text-[11px] font-medium shrink-0 ${
                smtpConfigured && smtpEnabled
                  ? 'bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 border border-emerald-500/25'
                  : 'bg-zinc-100 dark:bg-white/[0.05] text-zinc-500 dark:text-zinc-400 border border-zinc-200 dark:border-white/10'
              }`}
            >
              <ShieldCheck className="h-3.5 w-3.5" />
              <span>
                {smtpConfigured ? t.smtp.statusConfigured : t.smtp.statusNotConfigured}
              </span>
            </span>
          )}
        </div>

        {!canManageSmtp ? (
          <div className="flex items-center gap-2.5 rounded-xl border border-amber-500/25 bg-amber-500/10 px-4 py-3 text-xs text-amber-700 dark:text-amber-300">
            <Lock className="h-4 w-4 shrink-0" />
            <span>{t.smtp.adminOnlyNotice}</span>
          </div>
        ) : smtpLoading ? (
          <div className="flex items-center justify-center py-8 text-xs text-zinc-500 gap-2">
            <Loader2 className="h-4 w-4 animate-spin text-[#8B5CF6]" />
            <span>Loading SMTP settings...</span>
          </div>
        ) : (
          <form onSubmit={handleSaveSmtp} className="space-y-5">
            <div className="flex items-center justify-between rounded-xl border border-zinc-200/80 dark:border-white/[0.06] bg-zinc-50/70 dark:bg-white/[0.02] px-4 py-3">
              <label className="inline-flex items-center gap-2.5 cursor-pointer text-sm font-medium text-zinc-800 dark:text-zinc-200">
                <input
                  type="checkbox"
                  checked={smtpEnabled}
                  onChange={(e) => setSmtpEnabled(e.target.checked)}
                  className="h-4 w-4 rounded accent-[#8B5CF6]"
                />
                <span>{t.smtp.enableLabel}</span>
              </label>

              {smtpHasSavedPassword && (
                <span className="inline-flex items-center gap-1 text-[11px] font-mono text-emerald-600 dark:text-emerald-400">
                  <CheckCircle2 className="h-3.5 w-3.5" />
                  <span>AES-256-GCM Vault</span>
                </span>
              )}
            </div>

            <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
              <div className="sm:col-span-2">
                <label className="block text-xs font-medium text-zinc-600 dark:text-zinc-300 mb-1.5">
                  {t.smtp.host}
                </label>
                <input
                  type="text"
                  required
                  value={smtpHost}
                  onChange={(e) => setSmtpHost(e.target.value)}
                  placeholder={t.smtp.hostPlaceholder}
                  className={`${inputClass} font-mono`}
                />
              </div>

              <div>
                <label className="block text-xs font-medium text-zinc-600 dark:text-zinc-300 mb-1.5">
                  {t.smtp.port}
                </label>
                <input
                  type="number"
                  required
                  min={1}
                  max={65535}
                  value={smtpPort}
                  onChange={(e) => setSmtpPort(e.target.value)}
                  className={`${inputClass} font-mono tabular-nums`}
                />
              </div>
            </div>

            <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
              <div>
                <label className="block text-xs font-medium text-zinc-600 dark:text-zinc-300 mb-1.5">
                  {t.smtp.encryption}
                </label>
                <select
                  value={smtpEncryption}
                  onChange={(e) => handleEncryptionChange(e.target.value as SmtpEncryptionMode)}
                  className={inputClass}
                >
                  <option value="starttls">{t.smtp.encryptionStartTls}</option>
                  <option value="ssl_tls">{t.smtp.encryptionSslTls}</option>
                  <option value="none">{t.smtp.encryptionNone}</option>
                </select>
              </div>

              <div>
                <label className="block text-xs font-medium text-zinc-600 dark:text-zinc-300 mb-1.5">
                  {t.smtp.username}
                </label>
                <input
                  type="text"
                  value={smtpUsername}
                  onChange={(e) => setSmtpUsername(e.target.value)}
                  placeholder={t.smtp.usernamePlaceholder}
                  autoComplete="off"
                  className={inputClass}
                />
              </div>

              <div>
                <label className="block text-xs font-medium text-zinc-600 dark:text-zinc-300 mb-1.5">
                  {t.smtp.password}
                </label>
                <input
                  type="password"
                  value={smtpPassword}
                  onChange={(e) => setSmtpPassword(e.target.value)}
                  placeholder={
                    smtpHasSavedPassword
                      ? t.smtp.passwordSavedPlaceholder
                      : t.smtp.passwordEmptyPlaceholder
                  }
                  autoComplete="new-password"
                  className={inputClass}
                />
              </div>
            </div>

            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <div>
                <label className="block text-xs font-medium text-zinc-600 dark:text-zinc-300 mb-1.5">
                  {t.smtp.senderName}
                </label>
                <input
                  type="text"
                  required
                  value={smtpSenderName}
                  onChange={(e) => setSmtpSenderName(e.target.value)}
                  placeholder={t.smtp.senderNamePlaceholder}
                  className={inputClass}
                />
              </div>

              <div>
                <label className="block text-xs font-medium text-zinc-600 dark:text-zinc-300 mb-1.5">
                  {t.smtp.senderEmail}
                </label>
                <input
                  type="email"
                  required
                  value={smtpSenderEmail}
                  onChange={(e) => setSmtpSenderEmail(e.target.value)}
                  placeholder={t.smtp.senderEmailPlaceholder}
                  className={inputClass}
                />
              </div>
            </div>

            {smtpFeedback && (
              <div
                className={`flex items-start gap-2 rounded-xl border px-3.5 py-2.5 text-xs ${
                  smtpFeedback.type === 'success'
                    ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-600 dark:text-emerald-400'
                    : 'border-red-500/30 bg-red-500/10 text-red-600 dark:text-red-400'
                }`}
              >
                {smtpFeedback.type === 'success' ? (
                  <CheckCircle2 className="h-4 w-4 shrink-0 mt-0.5" />
                ) : (
                  <AlertCircle className="h-4 w-4 shrink-0 mt-0.5" />
                )}
                <span>{smtpFeedback.msg}</span>
              </div>
            )}

            <div className="flex flex-col sm:flex-row items-stretch sm:items-center justify-between gap-3 border-t border-zinc-100 dark:border-white/[0.06] pt-4">
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  disabled={smtpTesting || smtpSaving}
                  onClick={handleTestSmtpConnection}
                  className="inline-flex h-9 items-center gap-1.5 rounded-xl border border-zinc-200 dark:border-white/10 bg-zinc-50 dark:bg-[#1B1B21] px-3.5 text-xs font-medium text-zinc-700 dark:text-zinc-200 hover:border-[#8B5CF6]/50 disabled:opacity-60 transition-colors"
                >
                  {smtpTesting ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin text-[#8B5CF6]" />
                  ) : (
                    <Wifi className="h-3.5 w-3.5 text-[#8B5CF6]" />
                  )}
                  <span>
                    {smtpTesting ? t.smtp.testingConnection : t.smtp.testConnection}
                  </span>
                </button>

                <div className="flex items-center gap-1.5">
                  <input
                    type="email"
                    value={testRecipientEmail}
                    onChange={(e) => setTestRecipientEmail(e.target.value)}
                    placeholder={t.smtp.testRecipientPlaceholder}
                    className="h-9 w-48 rounded-xl border border-zinc-200 dark:border-white/10 bg-zinc-50 dark:bg-[#1B1B21] px-3 text-xs text-zinc-900 dark:text-white focus:border-[#8B5CF6] focus:outline-none"
                  />
                  <button
                    type="button"
                    disabled={smtpSendingTest || smtpSaving || !testRecipientEmail.trim()}
                    onClick={handleSendTestEmail}
                    className="inline-flex h-9 items-center gap-1.5 rounded-xl border border-zinc-200 dark:border-white/10 bg-zinc-50 dark:bg-[#1B1B21] px-3.5 text-xs font-medium text-zinc-700 dark:text-zinc-200 hover:border-[#8B5CF6]/50 disabled:opacity-60 transition-colors whitespace-nowrap"
                  >
                    {smtpSendingTest ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin text-[#8B5CF6]" />
                    ) : (
                      <Send className="h-3.5 w-3.5 text-[#8B5CF6]" />
                    )}
                    <span>
                      {smtpSendingTest ? t.smtp.sendingTestEmail : t.smtp.sendTestEmail}
                    </span>
                  </button>
                </div>
              </div>

              <button
                type="submit"
                disabled={smtpSaving}
                className="inline-flex h-9 items-center justify-center gap-1.5 rounded-xl bg-[#7C3AED] px-5 text-xs font-semibold text-white hover:bg-[#6D28D9] disabled:opacity-60 transition-colors whitespace-nowrap"
              >
                {smtpSaving && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                <span>{t.smtp.saveSmtp}</span>
              </button>
            </div>
          </form>
        )}
      </section>

      {/* Section 3: Manual Multi-Currency Exchange Rates */}
      <section className="rounded-2xl border border-zinc-200 dark:border-white/[0.08] bg-white dark:bg-[#141418] p-6 space-y-5">
        <div>
          <h3 className="text-base font-semibold text-zinc-900 dark:text-white">
            {t.settings.exchangeSection}
          </h3>
          <p className="mt-1 text-xs leading-relaxed text-zinc-600 dark:text-zinc-400">
            {t.settings.exchangeDesc}
          </p>
        </div>

        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 border-y border-zinc-100 dark:border-white/[0.06] py-3.5">
          <label className="inline-flex items-center gap-2.5 cursor-pointer text-sm text-zinc-800 dark:text-zinc-200">
            <input
              type="checkbox"
              checked={settings.exchangeRates.enabled}
              onChange={(e) =>
                updateSettings({
                  exchangeRates: {
                    ...settings.exchangeRates,
                    enabled: e.target.checked,
                  },
                })
              }
              className="h-4 w-4 rounded accent-[#8B5CF6]"
            />
            <span>{t.settings.enableConversion}</span>
          </label>

          <div className="flex items-center gap-2">
            <span className="text-xs text-zinc-500 dark:text-zinc-400 whitespace-nowrap">
              {t.settings.baseCurrency}:
            </span>
            <select
              value={settings.exchangeRates.baseCurrency}
              onChange={(e) =>
                updateSettings({
                  exchangeRates: {
                    ...settings.exchangeRates,
                    baseCurrency: e.target.value as CurrencyCode,
                  },
                })
              }
              className="rounded-lg border border-zinc-200 dark:border-white/10 bg-zinc-50 dark:bg-[#1B1B21] px-2.5 py-1.5 text-xs font-mono text-zinc-900 dark:text-white"
            >
              {SUPPORTED_CURRENCIES.map((c) => (
                <option key={c} value={c}>
                  {c}
                </option>
              ))}
            </select>
          </div>
        </div>

        <div className="grid grid-cols-2 sm:grid-cols-5 gap-3">
          {SUPPORTED_CURRENCIES.map((code) => (
            <div key={code}>
              <label className="block text-xs font-mono font-medium text-zinc-600 dark:text-zinc-300 mb-1">
                1 USD = ? {code}
              </label>
              <input
                type="number"
                step="0.01"
                min="0.0001"
                disabled={code === 'USD'}
                value={rateDrafts[code] ?? String(settings.exchangeRates.ratesPerUSD[code])}
                onChange={(e) => handleRateChange(code, e.target.value)}
                onBlur={() => handleRateBlur(code)}
                className={`${inputClass} font-mono tabular-nums disabled:opacity-60`}
              />
            </div>
          ))}
        </div>
      </section>

      {/* Section 4: Default Reminder Schedule */}
      <section className="rounded-2xl border border-zinc-200 dark:border-white/[0.08] bg-white dark:bg-[#141418] p-6 space-y-4">
        <div>
          <h3 className="text-base font-semibold text-zinc-900 dark:text-white">
            {t.settings.remindersSection}
          </h3>
          <p className="mt-1 text-xs text-zinc-600 dark:text-zinc-400">
            {t.settings.remindersDesc}
          </p>
        </div>

        <div className="flex flex-wrap gap-2">
          {REMINDER_DAY_OPTIONS.map((day) => {
            const active = settings.defaultReminderDays.includes(day);
            return (
              <button
                key={day}
                type="button"
                onClick={() => toggleDefaultReminder(day)}
                className={`rounded-lg border px-3.5 py-1.5 text-xs font-medium transition-colors ${
                  active
                    ? 'border-[#8B5CF6] bg-[#8B5CF6]/12 text-[#8B5CF6] dark:text-[#C4B5FD]'
                    : 'border-zinc-200 dark:border-white/10 text-zinc-600 dark:text-zinc-400'
                }`}
              >
                {day} {t.subscriptions.form.daysBefore}
              </button>
            );
          })}
        </div>
      </section>

      {/* Section 5: Data Portability & Backups */}
      <section className="rounded-2xl border border-zinc-200 dark:border-white/[0.08] bg-white dark:bg-[#141418] p-6 space-y-4">
        <div>
          <h3 className="text-base font-semibold text-zinc-900 dark:text-white">
            {t.settings.dataSection}
          </h3>
          <p className="mt-1 text-xs leading-relaxed text-zinc-600 dark:text-zinc-400">
            {t.settings.dataDesc}
          </p>
        </div>

        <div className="flex flex-wrap gap-3">
          <button
            type="button"
            onClick={handleExportBackup}
            className="inline-flex h-9 items-center gap-1.5 rounded-lg border border-zinc-200 dark:border-white/10 px-4 text-xs font-medium text-zinc-700 dark:text-zinc-200 hover:bg-zinc-100 dark:hover:bg-white/5"
          >
            <Download className="h-3.5 w-3.5" />
            <span>{t.settings.exportBackup}</span>
          </button>

          <label className="inline-flex h-9 cursor-pointer items-center gap-1.5 rounded-lg border border-zinc-200 dark:border-white/10 px-4 text-xs font-medium text-zinc-700 dark:text-zinc-200 hover:bg-zinc-100 dark:hover:bg-white/5">
            <Upload className="h-3.5 w-3.5" />
            <span>{t.settings.importBackup}</span>
            <input type="file" accept=".json,application/json" onChange={handleImportFile} className="sr-only" />
          </label>

          <button
            type="button"
            onClick={() => setConfirmReset(true)}
            className="inline-flex h-9 items-center gap-1.5 rounded-lg border border-red-500/30 px-4 text-xs font-medium text-red-600 dark:text-red-400 hover:bg-red-500/10"
          >
            <RotateCcw className="h-3.5 w-3.5" />
            <span>{t.settings.resetDemo}</span>
          </button>
        </div>
      </section>

      <ConfirmDialog
        open={confirmReset}
        title={t.settings.resetConfirmTitle}
        body={t.settings.resetConfirmBody}
        onCancel={() => setConfirmReset(false)}
        onConfirm={async () => {
          setConfirmReset(false);
          const res = await resetDemoData();
          if (res.ok) {
            showToast('success', t.settings.savedToast);
          } else {
            showToast('error', res.error || t.settings.importError);
          }
        }}
      />
        </>
      )}
    </div>
  );
};
