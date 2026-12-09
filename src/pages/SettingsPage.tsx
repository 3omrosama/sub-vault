import React, { useState } from 'react';
import { Check, CreditCard, Download, FolderKanban, RotateCcw, Settings, Upload } from 'lucide-react';
import { ConfirmDialog } from '../components/common/ConfirmDialog';
import { useSubVault } from '../context/SubVaultContext';
import {
  CurrencyCode,
  REMINDER_DAY_OPTIONS,
  SUPPORTED_CURRENCIES,
} from '../types/subvault';
import { getTodayISO } from '../utils/calculations';

export const SettingsPage: React.FC = () => {
  const {
    db,
    t,
    setActiveModule,
    updateSettings,
    resetDemoData,
    exportBackupJson,
    importBackupJson,
  } = useSubVault();

  const settings = db.settings;
  const [confirmReset, setConfirmReset] = useState(false);
  const [feedback, setFeedback] = useState<{ type: 'success' | 'error'; msg: string } | null>(null);
  const [rateDrafts, setRateDrafts] = useState<Partial<Record<CurrencyCode, string>>>({});

  const showToast = (type: 'success' | 'error', msg: string) => {
    setFeedback({ type, msg });
    setTimeout(() => setFeedback(null), 3500);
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

  const inputClass =
    'w-full rounded-xl border border-zinc-200 dark:border-white/10 bg-zinc-50 dark:bg-[#1B1B21] px-3 py-2 text-sm text-zinc-900 dark:text-white focus:border-[#8B5CF6] focus:outline-none';

  return (
    <div className="max-w-4xl space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="inline-flex rounded-xl bg-zinc-100 dark:bg-[#141418] border border-zinc-200 dark:border-white/[0.08] p-1">
          <button
            type="button"
            onClick={() => setActiveModule('settings')}
            className="inline-flex items-center gap-1.5 rounded-lg bg-[#7C3AED] px-3.5 py-1.5 text-xs font-medium text-white whitespace-nowrap"
          >
            <Settings className="h-3.5 w-3.5" />
            <span>{t.nav.settings}</span>
          </button>
          <button
            type="button"
            onClick={() => setActiveModule('categories')}
            className="inline-flex items-center gap-1.5 rounded-lg px-3.5 py-1.5 text-xs font-medium text-zinc-600 dark:text-zinc-400 hover:text-zinc-900 dark:hover:text-white whitespace-nowrap"
          >
            <FolderKanban className="h-3.5 w-3.5" />
            <span>{t.nav.categories}</span>
          </button>
          <button
            type="button"
            onClick={() => setActiveModule('payments')}
            className="inline-flex items-center gap-1.5 rounded-lg px-3.5 py-1.5 text-xs font-medium text-zinc-600 dark:text-zinc-400 hover:text-zinc-900 dark:hover:text-white whitespace-nowrap"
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

      {/* Section 2: Manual Multi-Currency Exchange Rates */}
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

      {/* Section 3: Default Reminder Schedule */}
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

      {/* Section 4: Data Portability & Backups */}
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
    </div>
  );
};
