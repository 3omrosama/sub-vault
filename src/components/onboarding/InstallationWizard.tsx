import React, { useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  Languages,
  Loader2,
  Lock,
  Shield,
  ShieldCheck,
} from 'lucide-react';
import { motion } from 'motion/react';
import { useSubVault } from '../../context/SubVaultContext';
import { CurrencyCode, SUPPORTED_CURRENCIES } from '../../types/subvault';

export const InstallationWizard: React.FC = () => {
  const { db, t, completeInstallation, authError, clearAuthError, isSyncing, updateSettings } =
    useSubVault();
  const lang = db.settings.language;

  const [fullName, setFullName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [workspaceName, setWorkspaceName] = useState('');
  const [defaultCurrency, setDefaultCurrency] = useState<CurrencyCode>('USD');
  const [localError, setLocalError] = useState('');

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setLocalError('');
    clearAuthError();

    if (fullName.trim().length < 2) {
      setLocalError(
        lang === 'ar'
          ? 'يرجى إدخال الاسم الكامل للمشرف العام.'
          : 'Please enter the Super Administrator full name.'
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

    if (password !== confirmPassword) {
      setLocalError(
        lang === 'ar' ? 'كلمتا المرور غير متطابقتين.' : 'Passwords do not match.'
      );
      return;
    }

    await completeInstallation({
      fullName: fullName.trim(),
      email: email.trim(),
      password,
      workspaceName: workspaceName.trim() || undefined,
      defaultCurrency,
    });
  };

  const displayError = localError || authError;
  const inputClass =
    'w-full rounded-xl border border-zinc-200 dark:border-white/10 bg-zinc-50 dark:bg-[#1B1B21] px-3.5 py-2.5 text-sm text-zinc-900 dark:text-white placeholder:text-zinc-400 dark:placeholder:text-zinc-500 focus:border-[#8B5CF6] focus:outline-none focus:ring-2 focus:ring-[#8B5CF6]/20 transition-colors';

  return (
    <div className="flex min-h-screen items-center justify-center bg-[#F5F5F7] dark:bg-[#000000] p-4 sm:p-6">
      <motion.div
        initial={{ opacity: 0, y: 12 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.2, ease: [0.16, 1, 0.3, 1] }}
        className="w-full max-w-lg rounded-2xl border border-zinc-200 dark:border-white/[0.08] bg-white dark:bg-[#141418] p-6 sm:p-8 shadow-2xl"
      >
        {/* Header */}
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-center gap-3">
            <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl bg-gradient-to-br from-[#8B5CF6] to-[#6D28D9] text-white shadow-md shadow-[#8B5CF6]/20">
              <Shield className="h-5 w-5" />
            </div>
            <div>
              <h1 className="text-lg font-bold tracking-tight text-zinc-900 dark:text-white">
                {lang === 'ar' ? 'إعداد SubVault لأول مرة' : 'SubVault Initial Setup'}
              </h1>
              <p className="text-xs text-zinc-500 dark:text-zinc-400">
                {lang === 'ar'
                  ? 'أنشئ حساب المشرف العام الأول لتهيئة النظام وتأمينه.'
                  : 'Create the initial Super Administrator account to initialize your instance.'}
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={() => updateSettings({ language: lang === 'en' ? 'ar' : 'en' })}
            className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-200 dark:border-white/10 px-2.5 py-1.5 text-xs font-medium text-zinc-600 dark:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-white/5 shrink-0"
          >
            <Languages className="h-3.5 w-3.5 text-[#8B5CF6]" />
            <span>{lang === 'en' ? 'العربية' : 'EN'}</span>
          </button>
        </div>

        {/* Security defaults summary */}
        <div className="mt-5 rounded-xl border border-zinc-200/80 dark:border-white/[0.07] bg-zinc-50/80 dark:bg-white/[0.02] p-3.5 space-y-2 text-xs text-zinc-600 dark:text-zinc-300">
          <div className="flex items-center gap-2">
            <ShieldCheck className="h-4 w-4 text-emerald-500 shrink-0" />
            <span>
              {lang === 'ar'
                ? 'التسجيل العام معطّل افتراضيًا؛ يمكن تفعيله لاحقًا من إعدادات المستخدمين.'
                : 'Public registration is disabled by default and can be toggled later in Settings.'}
            </span>
          </div>
          <div className="flex items-center gap-2">
            <Lock className="h-4 w-4 text-[#8B5CF6] shrink-0" />
            <span>
              {lang === 'ar'
                ? 'سيتم إغلاق معالج التثبيت نهائيًا بمجرد إنشاء المشرف العام.'
                : 'This installation wizard locks permanently once the Super Administrator is created.'}
            </span>
          </div>
        </div>

        {displayError && (
          <div className="mt-4 flex items-start gap-2 rounded-xl border border-red-500/30 bg-red-500/10 px-3.5 py-2.5 text-xs text-red-600 dark:text-red-400">
            <AlertCircle className="h-4 w-4 shrink-0 mt-0.5" />
            <span>{displayError}</span>
          </div>
        )}

        <form onSubmit={handleSubmit} className="mt-5 space-y-4">
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div className="sm:col-span-2">
              <label className="block text-xs font-medium text-zinc-600 dark:text-zinc-300 mb-1.5">
                {lang === 'ar' ? 'اسم المشرف العام' : 'Super Administrator Name'}
              </label>
              <input
                type="text"
                required
                minLength={2}
                maxLength={120}
                value={fullName}
                onChange={(e) => setFullName(e.target.value)}
                placeholder="Alex Morgan"
                autoComplete="name"
                className={inputClass}
              />
            </div>

            <div className="sm:col-span-2">
              <label className="block text-xs font-medium text-zinc-600 dark:text-zinc-300 mb-1.5">
                {lang === 'ar' ? 'البريد الإلكتروني للمشرف' : 'Administrator Email'}
              </label>
              <input
                type="email"
                required
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="admin@company.com"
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
                minLength={10}
                maxLength={128}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder={lang === 'ar' ? '10 أحرف على الأقل' : 'Min. 10 characters'}
                autoComplete="new-password"
                className={inputClass}
              />
            </div>

            <div>
              <label className="block text-xs font-medium text-zinc-600 dark:text-zinc-300 mb-1.5">
                {lang === 'ar' ? 'تأكيد كلمة المرور' : 'Confirm Password'}
              </label>
              <input
                type="password"
                required
                minLength={10}
                maxLength={128}
                value={confirmPassword}
                onChange={(e) => setConfirmPassword(e.target.value)}
                placeholder={lang === 'ar' ? 'أعد إدخال كلمة المرور' : 'Re-enter password'}
                autoComplete="new-password"
                className={inputClass}
              />
            </div>

            <div>
              <label className="block text-xs font-medium text-zinc-600 dark:text-zinc-300 mb-1.5">
                {lang === 'ar' ? 'اسم مساحة العمل الأولى (اختياري)' : 'Initial Workspace Name (Optional)'}
              </label>
              <input
                type="text"
                maxLength={120}
                value={workspaceName}
                onChange={(e) => setWorkspaceName(e.target.value)}
                placeholder={lang === 'ar' ? 'مثال: خزينة الشركة' : 'e.g. Acme Operations Vault'}
                className={inputClass}
              />
            </div>

            <div>
              <label className="block text-xs font-medium text-zinc-600 dark:text-zinc-300 mb-1.5">
                {t.settings.defaultCurrency}
              </label>
              <select
                value={defaultCurrency}
                onChange={(e) => setDefaultCurrency(e.target.value as CurrencyCode)}
                className={`${inputClass} font-mono`}
              >
                {SUPPORTED_CURRENCIES.map((code) => (
                  <option key={code} value={code}>
                    {code}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <button
            type="submit"
            disabled={isSyncing}
            className="flex w-full items-center justify-center gap-2 rounded-xl bg-[#7C3AED] px-4 py-2.5 text-sm font-semibold text-white hover:bg-[#6D28D9] disabled:opacity-60 transition-colors"
          >
            {isSyncing ? (
              <Loader2 className="h-4 w-4 animate-spin" />
            ) : (
              <CheckCircle2 className="h-4 w-4" />
            )}
            <span>
              {isSyncing
                ? lang === 'ar'
                  ? 'جارٍ إكمال التثبيت...'
                  : 'Completing Setup...'
                : lang === 'ar'
                  ? 'إنشاء المشرف العام وإكمال التثبيت'
                  : 'Create Super Admin & Complete Setup'}
            </span>
          </button>
        </form>
      </motion.div>
    </div>
  );
};
