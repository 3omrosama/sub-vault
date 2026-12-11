import React, { useEffect, useState } from 'react';
import {
  AlertCircle,
  ArrowLeft,
  CalendarClock,
  CheckCircle2,
  Languages,
  Loader2,
  Mail,
  Shield,
  ShieldCheck,
} from 'lucide-react';
import { motion } from 'motion/react';
import { useSubVault } from '../../context/SubVaultContext';
import { subVaultRepository } from '../../services/storageRepository';
import { InvitationPreviewDto } from '../../types/subvault';

interface InviteAcceptScreenProps {
  token: string;
  onDone: () => void;
}

export const InviteAcceptScreen: React.FC<InviteAcceptScreenProps> = ({ token, onDone }) => {
  const { db, t, acceptOnboardingInvitation, isSyncing, updateSettings } = useSubVault();
  const lang = db.settings.language;

  const [loading, setLoading] = useState(true);
  const [preview, setPreview] = useState<InvitationPreviewDto | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [fullName, setFullName] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [submitError, setSubmitError] = useState('');

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setLoadError(null);
    subVaultRepository
      .getInvitationPreview(token)
      .then((data) => {
        if (!cancelled) {
          setPreview(data);
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setLoadError(
            err instanceof Error ? err.message : 'This invitation link is invalid or has expired.'
          );
        }
      })
      .finally(() => {
        if (!cancelled) {
          setLoading(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [token]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setSubmitError('');

    if (fullName.trim().length < 2) {
      setSubmitError(lang === 'ar' ? 'الاسم الكامل مطلوب.' : 'Please enter your full name.');
      return;
    }

    if (password.length < 10) {
      setSubmitError(
        lang === 'ar'
          ? 'يجب أن تتكون كلمة المرور من 10 أحرف على الأقل.'
          : 'Password must be at least 10 characters.'
      );
      return;
    }

    if (password !== confirmPassword) {
      setSubmitError(lang === 'ar' ? 'كلمتا المرور غير متطابقتين.' : 'Passwords do not match.');
      return;
    }

    const res = await acceptOnboardingInvitation(token, {
      fullName: fullName.trim(),
      password,
    });
    if (res.ok) {
      onDone();
    } else {
      setSubmitError(res.error || 'Failed to accept invitation.');
    }
  };

  const inputClass =
    'w-full rounded-xl border border-zinc-200 dark:border-white/10 bg-zinc-50 dark:bg-[#1B1B21] px-3.5 py-2.5 text-sm text-zinc-900 dark:text-white placeholder:text-zinc-400 dark:placeholder:text-zinc-500 focus:border-[#8B5CF6] focus:outline-none focus:ring-2 focus:ring-[#8B5CF6]/20 transition-colors';

  const roleDisplay =
    preview?.platformRole === 'super_admin'
      ? lang === 'ar'
        ? 'مشرف عام (Super Admin)'
        : 'Super Administrator'
      : lang === 'ar'
        ? 'مستخدم قياسي'
        : 'Standard User';

  return (
    <div className="flex min-h-screen items-center justify-center bg-[#F5F5F7] dark:bg-[#000000] p-4 sm:p-6">
      <motion.div
        initial={{ opacity: 0, y: 10 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.2, ease: [0.16, 1, 0.3, 1] }}
        className="w-full max-w-md rounded-2xl border border-zinc-200 dark:border-white/[0.08] bg-white dark:bg-[#141418] p-6 sm:p-8 shadow-2xl"
      >
        <div className="flex items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <div className="flex h-11 w-11 items-center justify-center rounded-2xl bg-gradient-to-br from-[#8B5CF6] to-[#6D28D9] text-white shadow-md shadow-[#8B5CF6]/20">
              <Shield className="h-5 w-5" />
            </div>
            <div>
              <h1 className="text-lg font-bold text-zinc-900 dark:text-white">{t.brand}</h1>
              <p className="text-xs text-zinc-500 dark:text-zinc-400">
                {lang === 'ar' ? 'قبول الدعوة وإنشاء الحساب' : 'Account Invitation'}
              </p>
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

        {loading ? (
          <div className="flex flex-col items-center justify-center py-12 gap-3 text-xs text-zinc-500 dark:text-zinc-400">
            <Loader2 className="h-5 w-5 animate-spin text-[#8B5CF6]" />
            <span>
              {lang === 'ar' ? 'جارٍ التحقق من رابط الدعوة...' : 'Verifying invitation link...'}
            </span>
          </div>
        ) : loadError || !preview ? (
          <div className="mt-6 space-y-5">
            <div className="flex items-start gap-2.5 rounded-xl border border-red-500/30 bg-red-500/10 p-4 text-xs text-red-600 dark:text-red-400">
              <AlertCircle className="h-4 w-4 shrink-0 mt-0.5" />
              <div>
                <p className="font-semibold">
                  {lang === 'ar' ? 'تعذّر استخدام رابط الدعوة' : 'Invitation Unavailable'}
                </p>
                <p className="mt-1 opacity-90">{loadError}</p>
              </div>
            </div>

            <button
              type="button"
              onClick={onDone}
              className="inline-flex w-full items-center justify-center gap-2 rounded-xl border border-zinc-200 dark:border-white/10 px-4 py-2.5 text-xs font-semibold text-zinc-700 dark:text-zinc-200 hover:bg-zinc-100 dark:hover:bg-white/5 transition-colors"
            >
              <ArrowLeft className="h-3.5 w-3.5" />
              <span>{t.authRecovery.backToSignIn}</span>
            </button>
          </div>
        ) : (
          <>
            <div className="mt-5 rounded-xl border border-zinc-200/80 dark:border-white/[0.07] bg-zinc-50/80 dark:bg-white/[0.02] p-4 space-y-2 text-xs">
              <div className="flex items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1.5 text-zinc-500 dark:text-zinc-400">
                  <Mail className="h-3.5 w-3.5 text-[#8B5CF6]" />
                  <span>{lang === 'ar' ? 'البريد المدعو' : 'Invited Email'}</span>
                </span>
                <span className="font-mono font-medium text-zinc-900 dark:text-white truncate">
                  {preview.email}
                </span>
              </div>

              <div className="flex items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1.5 text-zinc-500 dark:text-zinc-400">
                  <ShieldCheck className="h-3.5 w-3.5 text-emerald-500" />
                  <span>{lang === 'ar' ? 'الصلاحية المخصصة' : 'Assigned Role'}</span>
                </span>
                <span className="font-medium text-zinc-900 dark:text-white">
                  {roleDisplay}
                  {preview.workspaceName && preview.workspaceRole
                    ? ` · ${preview.workspaceName} (${preview.workspaceRole})`
                    : ''}
                </span>
              </div>

              <div className="flex items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1.5 text-zinc-500 dark:text-zinc-400">
                  <CalendarClock className="h-3.5 w-3.5 text-zinc-400" />
                  <span>{lang === 'ar' ? 'تنتهي في' : 'Expires'}</span>
                </span>
                <span className="font-mono tabular-nums text-zinc-600 dark:text-zinc-300">
                  {new Date(preview.expiresAt).toLocaleDateString(lang === 'ar' ? 'ar' : 'en-US', {
                    year: 'numeric',
                    month: 'short',
                    day: 'numeric',
                  })}
                </span>
              </div>
            </div>

            {submitError && (
              <div className="mt-4 flex items-start gap-2 rounded-xl border border-red-500/30 bg-red-500/10 px-3.5 py-2.5 text-xs text-red-600 dark:text-red-400">
                <AlertCircle className="h-4 w-4 shrink-0 mt-0.5" />
                <span>{submitError}</span>
              </div>
            )}

            <form onSubmit={handleSubmit} className="mt-5 space-y-4">
              <div>
                <label className="block text-xs font-medium text-zinc-600 dark:text-zinc-300 mb-1.5">
                  {lang === 'ar' ? 'الاسم الكامل' : 'Full Name'}
                </label>
                <input
                  type="text"
                  required
                  minLength={2}
                  maxLength={120}
                  value={fullName}
                  onChange={(e) => setFullName(e.target.value)}
                  placeholder="Jordan Rivera"
                  autoComplete="name"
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
                      ? 'جارٍ إنشاء الحساب...'
                      : 'Creating Account...'
                    : lang === 'ar'
                      ? 'تفعيل الحساب والدخول'
                      : 'Activate Account & Sign In'}
                </span>
              </button>

              <div className="pt-1 text-center">
                <button
                  type="button"
                  onClick={onDone}
                  className="inline-flex items-center gap-1.5 text-xs font-medium text-zinc-500 hover:text-zinc-900 dark:text-zinc-400 dark:hover:text-white transition-colors"
                >
                  <ArrowLeft className="h-3.5 w-3.5" />
                  <span>{t.authRecovery.backToSignIn}</span>
                </button>
              </div>
            </form>
          </>
        )}
      </motion.div>
    </div>
  );
};
