import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  Calendar,
  Camera,
  Check,
  CheckCircle2,
  Clock,
  CreditCard,
  FolderKanban,
  KeyRound,
  Loader2,
  Mail,
  Settings,
  ShieldCheck,
  Trash2,
  User,
} from 'lucide-react';
import { useSubVault } from '../context/SubVaultContext';

const DEFAULT_BUNDLED_AVATAR = '/src/assets/images/avatar_subvault_user_1796834376670.jpg';

async function optimizeAvatarFileToDataUrl(file: File): Promise<string> {
  if (!file.type.startsWith('image/')) {
    throw new Error('Please select a valid PNG, JPEG, WebP, or GIF image.');
  }
  if (file.size > 5 * 1024 * 1024) {
    throw new Error('Selected image must be 5 MB or smaller.');
  }

  const rawDataUrl = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') {
        resolve(reader.result);
      } else {
        reject(new Error('Could not read image file.'));
      }
    };
    reader.onerror = () => reject(new Error('Could not read image file.'));
    reader.readAsDataURL(file);
  });

  // Optimize via canvas to max 256x256 JPEG/WebP so it stays compact in PostgreSQL
  return new Promise<string>((resolve) => {
    const img = new Image();
    img.onload = () => {
      try {
        const maxDim = 256;
        let width = img.width || maxDim;
        let height = img.height || maxDim;
        if (width > maxDim || height > maxDim) {
          if (width >= height) {
            height = Math.round((height * maxDim) / width);
            width = maxDim;
          } else {
            width = Math.round((width * maxDim) / height);
            height = maxDim;
          }
        }
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext('2d');
        if (!ctx) {
          resolve(rawDataUrl);
          return;
        }
        ctx.drawImage(img, 0, 0, width, height);
        const compressed = canvas.toDataURL('image/jpeg', 0.88);
        resolve(compressed.length < rawDataUrl.length ? compressed : rawDataUrl);
      } catch {
        resolve(rawDataUrl);
      }
    };
    img.onerror = () => resolve(rawDataUrl);
    img.src = rawDataUrl;
  });
}

export const ProfilePage: React.FC = () => {
  const {
    db,
    t,
    authUser,
    activeWorkspace,
    setActiveModule,
    updateUserProfile,
    changeUserPassword,
    requestUserEmailChange,
    verifyUserEmailChange,
  } = useSubVault();

  const lang = db.settings.language;
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  // Profile Identity State
  const [fullName, setFullName] = useState(authUser?.fullName || '');
  const [avatarDraft, setAvatarDraft] = useState<string | null | undefined>(authUser?.avatarUrl);
  const [bundledAvatarFailed, setBundledAvatarFailed] = useState(false);
  const [profileBusy, setProfileBusy] = useState(false);

  // Email Change State
  const [newEmail, setNewEmail] = useState('');
  const [emailCurrentPassword, setEmailCurrentPassword] = useState('');
  const [pendingEmail, setPendingEmail] = useState<string | null>(null);
  const [verificationCode, setVerificationCode] = useState('');
  const [emailBusy, setEmailBusy] = useState(false);

  // Password Change State
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmNewPassword, setConfirmNewPassword] = useState('');
  const [passwordBusy, setPasswordBusy] = useState(false);

  // Feedback Banner
  const [feedback, setFeedback] = useState<{ type: 'success' | 'error'; msg: string } | null>(
    null
  );

  useEffect(() => {
    if (authUser) {
      setFullName(authUser.fullName);
      setAvatarDraft(authUser.avatarUrl);
    }
  }, [authUser]);

  const showNotice = (type: 'success' | 'error', msg: string) => {
    setFeedback({ type, msg });
  };

  const userInitials = useMemo(() => {
    const full = (fullName || authUser?.fullName || 'SV').trim();
    const parts = full.split(/\s+/);
    if (parts.length >= 2) return `${parts[0]![0]}${parts[1]![0]}`.toUpperCase();
    return full.slice(0, 2).toUpperCase();
  }, [fullName, authUser?.fullName]);

  const formatDateDisplay = (iso?: string | null) => {
    if (!iso) return '—';
    try {
      return new Intl.DateTimeFormat(lang === 'ar' ? 'ar-EG' : 'en-US', {
        year: 'numeric',
        month: 'short',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
      }).format(new Date(iso));
    } catch {
      return iso.slice(0, 10);
    }
  };

  const handleAvatarFileSelect = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    try {
      const optimizedDataUrl = await optimizeAvatarFileToDataUrl(file);
      setAvatarDraft(optimizedDataUrl);
      setFeedback(null);
    } catch (err) {
      showNotice('error', err instanceof Error ? err.message : 'Invalid image file.');
    }
  };

  const handleSaveProfile = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmedName = fullName.trim();
    if (trimmedName.length < 2) {
      showNotice(
        'error',
        lang === 'ar'
          ? 'يجب أن يتكون اسم العرض من حرفين على الأقل.'
          : 'Display name must be at least 2 characters.'
      );
      return;
    }

    setProfileBusy(true);
    setFeedback(null);
    const res = await updateUserProfile({
      fullName: trimmedName,
      avatarUrl: avatarDraft ?? null,
    });
    setProfileBusy(false);

    if (res.ok) {
      showNotice('success', t.profile.profileSaved);
    } else {
      showNotice('error', res.error || 'Failed to update profile.');
    }
  };

  const handleRequestEmailCode = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmedEmail = newEmail.trim().toLowerCase();
    if (!trimmedEmail || !emailCurrentPassword) return;

    setEmailBusy(true);
    setFeedback(null);
    const res = await requestUserEmailChange({
      newEmail: trimmedEmail,
      currentPassword: emailCurrentPassword,
    });
    setEmailBusy(false);

    if (res.ok && res.pendingEmail) {
      setPendingEmail(res.pendingEmail);
      setVerificationCode('');
      setEmailCurrentPassword('');
      showNotice('success', `${t.profile.verificationSentTo} ${res.pendingEmail}`);
    } else {
      showNotice('error', res.error || 'Could not send verification code.');
    }
  };

  const handleVerifyEmailCode = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanCode = verificationCode.trim();
    if (!/^\d{6}$/.test(cleanCode)) {
      showNotice(
        'error',
        lang === 'ar'
          ? 'يرجى إدخال رمز التحقق المكون من 6 أرقام.'
          : 'Please enter the 6-digit verification code.'
      );
      return;
    }

    setEmailBusy(true);
    setFeedback(null);
    const res = await verifyUserEmailChange(cleanCode);
    setEmailBusy(false);

    if (res.ok) {
      setPendingEmail(null);
      setNewEmail('');
      setVerificationCode('');
      showNotice('success', t.profile.emailUpdatedSuccess);
    } else {
      showNotice('error', res.error || 'Verification failed.');
    }
  };

  const handlePasswordChange = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!currentPassword || !newPassword) return;

    if (newPassword.length < 10) {
      showNotice(
        'error',
        lang === 'ar'
          ? 'يجب أن تتكون كلمة المرور الجديدة من 10 أحرف على الأقل.'
          : 'New password must be at least 10 characters long.'
      );
      return;
    }

    if (newPassword !== confirmNewPassword) {
      showNotice('error', t.profile.passwordMismatch);
      return;
    }

    setPasswordBusy(true);
    setFeedback(null);
    const res = await changeUserPassword({
      currentPassword,
      newPassword,
    });
    setPasswordBusy(false);

    if (res.ok) {
      setCurrentPassword('');
      setNewPassword('');
      setConfirmNewPassword('');
      showNotice('success', t.profile.passwordUpdatedSuccess);
    } else {
      showNotice('error', res.error || 'Failed to update password.');
    }
  };

  const inputClass =
    'w-full rounded-xl border border-zinc-200 dark:border-white/10 bg-zinc-50 dark:bg-[#1B1B21] px-3.5 py-2.5 text-sm text-zinc-900 dark:text-white placeholder:text-zinc-400 dark:placeholder:text-zinc-500 focus:border-[#8B5CF6] focus:outline-none focus:ring-2 focus:ring-[#8B5CF6]/20 transition-colors';

  const effectiveAvatarSrc =
    avatarDraft !== undefined
      ? avatarDraft
      : !bundledAvatarFailed
        ? DEFAULT_BUNDLED_AVATAR
        : null;

  return (
    <div className="max-w-4xl space-y-6">
      {/* Top Settings / Profile / Categories / Payment Methods Navigation Bar */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="inline-flex flex-wrap rounded-xl bg-zinc-100 dark:bg-[#141418] border border-zinc-200 dark:border-white/[0.08] p-1">
          <button
            type="button"
            onClick={() => setActiveModule('settings')}
            className="inline-flex items-center gap-1.5 rounded-lg px-3.5 py-1.5 text-xs font-medium text-zinc-600 dark:text-zinc-400 hover:text-zinc-900 dark:hover:text-white whitespace-nowrap transition-colors"
          >
            <Settings className="h-3.5 w-3.5" />
            <span>{t.nav.settings}</span>
          </button>
          <button
            type="button"
            onClick={() => setActiveModule('profile')}
            className="inline-flex items-center gap-1.5 rounded-lg bg-[#7C3AED] px-3.5 py-1.5 text-xs font-medium text-white whitespace-nowrap transition-colors"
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
            className={`inline-flex items-center gap-2 rounded-xl border px-3.5 py-2 text-xs font-medium ${
              feedback.type === 'success'
                ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-600 dark:text-emerald-400'
                : 'border-red-500/30 bg-red-500/10 text-red-600 dark:text-red-400'
            }`}
          >
            {feedback.type === 'success' ? (
              <Check className="h-3.5 w-3.5 shrink-0" />
            ) : (
              <AlertCircle className="h-3.5 w-3.5 shrink-0" />
            )}
            <span>{feedback.msg}</span>
          </div>
        )}
      </div>

      {/* Section 1: Account Metadata & Identity Overview */}
      <section className="rounded-2xl border border-zinc-200 dark:border-white/[0.08] bg-white dark:bg-[#141418] p-6 space-y-6">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 border-b border-zinc-100 dark:border-white/[0.06] pb-5">
          <div>
            <h3 className="text-base font-semibold text-zinc-900 dark:text-white">
              {t.profile.identitySection}
            </h3>
            <p className="mt-1 text-xs text-zinc-500 dark:text-zinc-400">
              {t.profile.identityDesc}
            </p>
          </div>
          {activeWorkspace && (
            <div className="inline-flex items-center gap-2 self-start sm:self-auto rounded-xl border border-[#8B5CF6]/30 bg-[#8B5CF6]/10 px-3 py-1.5">
              <ShieldCheck className="h-4 w-4 text-[#8B5CF6]" />
              <span className="text-xs font-medium text-zinc-700 dark:text-zinc-200">
                {activeWorkspace.name}
              </span>
              <span className="rounded bg-[#8B5CF6]/20 px-1.5 py-0.5 font-mono text-[10px] font-semibold uppercase text-[#8B5CF6]">
                {activeWorkspace.role}
              </span>
            </div>
          )}
        </div>

        <form onSubmit={handleSaveProfile} className="space-y-6">
          <div className="flex flex-col sm:flex-row items-start sm:items-center gap-5">
            <div className="relative h-20 w-20 shrink-0 rounded-full border-2 border-[#8B5CF6]/40 bg-[#1B1B21] overflow-hidden flex items-center justify-center">
              {effectiveAvatarSrc ? (
                <img
                  src={effectiveAvatarSrc}
                  alt={fullName || 'User Avatar'}
                  referrerPolicy="no-referrer"
                  onError={() => {
                    if (avatarDraft === undefined) setBundledAvatarFailed(true);
                  }}
                  className="h-full w-full object-cover"
                />
              ) : (
                <span className="text-xl font-bold text-[#C4B5FD]">{userInitials}</span>
              )}
            </div>

            <div className="space-y-2">
              <div className="flex flex-wrap items-center gap-2.5">
                <input
                  ref={fileInputRef}
                  type="file"
                  accept="image/png,image/jpeg,image/webp,image/gif"
                  onChange={handleAvatarFileSelect}
                  className="sr-only"
                />
                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  className="inline-flex h-9 items-center gap-1.5 rounded-xl border border-zinc-200 dark:border-white/10 bg-zinc-50 dark:bg-[#1B1B21] px-3.5 text-xs font-medium text-zinc-800 dark:text-zinc-200 hover:border-[#8B5CF6]/50 transition-colors"
                >
                  <Camera className="h-3.5 w-3.5 text-[#8B5CF6]" />
                  <span>{t.profile.uploadAvatar}</span>
                </button>

                {avatarDraft && (
                  <button
                    type="button"
                    onClick={() => setAvatarDraft(null)}
                    className="inline-flex h-9 items-center gap-1.5 rounded-xl border border-red-500/25 px-3 text-xs font-medium text-red-600 dark:text-red-400 hover:bg-red-500/10 transition-colors"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                    <span>{t.profile.removeAvatar}</span>
                  </button>
                )}
              </div>
              <p className="text-[11px] text-zinc-500 dark:text-zinc-400">
                {t.profile.avatarHint}
              </p>
            </div>
          </div>

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div>
              <label className="block text-xs font-medium text-zinc-600 dark:text-zinc-300 mb-1.5">
                {t.profile.displayName}
              </label>
              <input
                type="text"
                required
                minLength={2}
                maxLength={120}
                value={fullName}
                onChange={(e) => setFullName(e.target.value)}
                className={inputClass}
              />
            </div>

            <div>
              <label className="block text-xs font-medium text-zinc-600 dark:text-zinc-300 mb-1.5">
                {t.profile.currentEmail}
              </label>
              <div className="flex items-center justify-between rounded-xl border border-zinc-200 dark:border-white/10 bg-zinc-100/70 dark:bg-white/[0.03] px-3.5 py-2.5 text-sm text-zinc-600 dark:text-zinc-300">
                <span className="truncate font-mono text-xs">{authUser?.email || '—'}</span>
                <span className="inline-flex items-center gap-1 rounded-md bg-emerald-500/10 px-2 py-0.5 text-[10px] font-medium text-emerald-600 dark:text-emerald-400 shrink-0">
                  <CheckCircle2 className="h-3 w-3" />
                  <span>
                    {authUser?.emailVerifiedAt
                      ? t.profile.emailVerified
                      : t.profile.emailUnverified}
                  </span>
                </span>
              </div>
            </div>
          </div>

          {/* Account Creation & Last Sign-In Info Cards */}
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3 pt-1">
            <div className="rounded-xl border border-zinc-200/80 dark:border-white/[0.06] bg-zinc-50/70 dark:bg-white/[0.02] p-3.5">
              <div className="flex items-center gap-2 text-xs text-zinc-500 dark:text-zinc-400">
                <Calendar className="h-3.5 w-3.5 text-[#8B5CF6]" />
                <span>{t.profile.accountCreated}</span>
              </div>
              <p className="mt-1.5 font-mono text-xs font-semibold text-zinc-900 dark:text-white">
                {formatDateDisplay(authUser?.createdAt)}
              </p>
            </div>

            <div className="rounded-xl border border-zinc-200/80 dark:border-white/[0.06] bg-zinc-50/70 dark:bg-white/[0.02] p-3.5">
              <div className="flex items-center gap-2 text-xs text-zinc-500 dark:text-zinc-400">
                <Clock className="h-3.5 w-3.5 text-[#8B5CF6]" />
                <span>{t.profile.lastLogin}</span>
              </div>
              <p className="mt-1.5 font-mono text-xs font-semibold text-zinc-900 dark:text-white">
                {formatDateDisplay(authUser?.lastLoginAt)}
              </p>
            </div>

            <div className="rounded-xl border border-zinc-200/80 dark:border-white/[0.06] bg-zinc-50/70 dark:bg-white/[0.02] p-3.5">
              <div className="flex items-center gap-2 text-xs text-zinc-500 dark:text-zinc-400">
                <ShieldCheck className="h-3.5 w-3.5 text-[#8B5CF6]" />
                <span>{t.profile.workspaceRole}</span>
              </div>
              <p className="mt-1.5 font-mono text-xs font-semibold uppercase text-zinc-900 dark:text-white">
                {activeWorkspace?.role || 'owner'}
              </p>
            </div>
          </div>

          <div className="flex justify-end">
            <button
              type="submit"
              disabled={profileBusy}
              className="inline-flex h-10 items-center gap-2 rounded-xl bg-[#7C3AED] px-5 text-xs font-semibold text-white hover:bg-[#6D28D9] disabled:opacity-60 transition-colors"
            >
              {profileBusy && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
              <span>{t.profile.saveProfile}</span>
            </button>
          </div>
        </form>
      </section>

      {/* Section 2: Email Address Management with 6-Digit SMTP Verification */}
      <section className="rounded-2xl border border-zinc-200 dark:border-white/[0.08] bg-white dark:bg-[#141418] p-6 space-y-5">
        <div className="flex items-start gap-3">
          <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-[#8B5CF6]/15 text-[#8B5CF6]">
            <Mail className="h-4.5 w-4.5" />
          </div>
          <div>
            <h3 className="text-base font-semibold text-zinc-900 dark:text-white">
              {t.profile.emailSection}
            </h3>
            <p className="mt-0.5 text-xs leading-relaxed text-zinc-500 dark:text-zinc-400">
              {t.profile.emailDesc}
            </p>
          </div>
        </div>

        {!pendingEmail ? (
          <form onSubmit={handleRequestEmailCode} className="space-y-4">
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <div>
                <label className="block text-xs font-medium text-zinc-600 dark:text-zinc-300 mb-1.5">
                  {t.profile.newEmail}
                </label>
                <input
                  type="email"
                  required
                  value={newEmail}
                  onChange={(e) => setNewEmail(e.target.value)}
                  placeholder="new-email@company.com"
                  className={inputClass}
                />
              </div>

              <div>
                <label className="block text-xs font-medium text-zinc-600 dark:text-zinc-300 mb-1.5">
                  {t.profile.currentPassword}
                </label>
                <input
                  type="password"
                  required
                  value={emailCurrentPassword}
                  onChange={(e) => setEmailCurrentPassword(e.target.value)}
                  placeholder="••••••••••"
                  autoComplete="current-password"
                  className={inputClass}
                />
              </div>
            </div>

            <div className="flex justify-end">
              <button
                type="submit"
                disabled={emailBusy || !newEmail.trim() || !emailCurrentPassword}
                className="inline-flex h-10 items-center gap-2 rounded-xl bg-[#7C3AED] px-5 text-xs font-semibold text-white hover:bg-[#6D28D9] disabled:opacity-60 transition-colors"
              >
                {emailBusy && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                <span>{t.profile.sendVerificationCode}</span>
              </button>
            </div>
          </form>
        ) : (
          <form onSubmit={handleVerifyEmailCode} className="space-y-4">
            <div className="rounded-xl border border-[#8B5CF6]/30 bg-[#8B5CF6]/10 px-4 py-3 text-xs text-zinc-800 dark:text-zinc-200">
              {t.profile.verificationSentTo}{' '}
              <span className="font-mono font-semibold text-[#8B5CF6]">{pendingEmail}</span>
            </div>

            <div className="max-w-xs">
              <label className="block text-xs font-medium text-zinc-600 dark:text-zinc-300 mb-1.5">
                {t.profile.verificationCodeLabel}
              </label>
              <input
                type="text"
                inputMode="numeric"
                pattern="\d{6}"
                maxLength={6}
                required
                value={verificationCode}
                onChange={(e) => setVerificationCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
                placeholder="123456"
                className={`${inputClass} font-mono text-base tracking-[0.35em] text-center`}
              />
            </div>

            <div className="flex items-center gap-3">
              <button
                type="submit"
                disabled={emailBusy || verificationCode.length !== 6}
                className="inline-flex h-10 items-center gap-2 rounded-xl bg-[#7C3AED] px-5 text-xs font-semibold text-white hover:bg-[#6D28D9] disabled:opacity-60 transition-colors"
              >
                {emailBusy && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                <span>{t.profile.verifyAndSaveEmail}</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  setPendingEmail(null);
                  setVerificationCode('');
                }}
                className="inline-flex h-10 items-center rounded-xl border border-zinc-200 dark:border-white/10 px-4 text-xs font-medium text-zinc-600 dark:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-white/5"
              >
                {t.profile.cancelEmailChange}
              </button>
            </div>
          </form>
        )}
      </section>

      {/* Section 3: Change Password */}
      <section className="rounded-2xl border border-zinc-200 dark:border-white/[0.08] bg-white dark:bg-[#141418] p-6 space-y-5">
        <div className="flex items-start gap-3">
          <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-[#8B5CF6]/15 text-[#8B5CF6]">
            <KeyRound className="h-4.5 w-4.5" />
          </div>
          <div>
            <h3 className="text-base font-semibold text-zinc-900 dark:text-white">
              {t.profile.passwordSection}
            </h3>
            <p className="mt-0.5 text-xs leading-relaxed text-zinc-500 dark:text-zinc-400">
              {t.profile.passwordDesc}
            </p>
          </div>
        </div>

        <form onSubmit={handlePasswordChange} className="space-y-4">
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
            <div>
              <label className="block text-xs font-medium text-zinc-600 dark:text-zinc-300 mb-1.5">
                {t.profile.currentPassword}
              </label>
              <input
                type="password"
                required
                value={currentPassword}
                onChange={(e) => setCurrentPassword(e.target.value)}
                placeholder="••••••••••"
                autoComplete="current-password"
                className={inputClass}
              />
            </div>

            <div>
              <label className="block text-xs font-medium text-zinc-600 dark:text-zinc-300 mb-1.5">
                {t.profile.newPassword}
              </label>
              <input
                type="password"
                required
                minLength={10}
                value={newPassword}
                onChange={(e) => setNewPassword(e.target.value)}
                placeholder="Min. 10 characters"
                autoComplete="new-password"
                className={inputClass}
              />
            </div>

            <div>
              <label className="block text-xs font-medium text-zinc-600 dark:text-zinc-300 mb-1.5">
                {t.profile.confirmNewPassword}
              </label>
              <input
                type="password"
                required
                minLength={10}
                value={confirmNewPassword}
                onChange={(e) => setConfirmNewPassword(e.target.value)}
                placeholder="Confirm password"
                autoComplete="new-password"
                className={inputClass}
              />
            </div>
          </div>

          <div className="flex justify-end">
            <button
              type="submit"
              disabled={passwordBusy || !currentPassword || !newPassword || !confirmNewPassword}
              className="inline-flex h-10 items-center gap-2 rounded-xl bg-[#7C3AED] px-5 text-xs font-semibold text-white hover:bg-[#6D28D9] disabled:opacity-60 transition-colors"
            >
              {passwordBusy && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
              <span>{t.profile.updatePasswordBtn}</span>
            </button>
          </div>
        </form>
      </section>
    </div>
  );
};
