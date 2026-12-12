import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { createInitialSeedData } from '../data/seedData';
import { getTranslations, TranslationDict } from '../i18n/translations';
import { setUnauthorizedHandler } from '../services/apiClient';
import {
  createEmptyDatabase,
  legacyLocalStorageHelper,
  subVaultRepository,
} from '../services/storageRepository';
import {
  AppSettings,
  AuthUser,
  Category,
  CurrencyCode,
  LegacyImportSummary,
  NavModuleId,
  NotificationItem,
  PaymentMethod,
  Provider,
  SmtpEncryptionMode,
  SmtpSettingsDto,
  Subscription,
  SubVaultDatabase,
  SystemSetupStatus,
  WorkspaceSummary,
} from '../types/subvault';
import { buildNotifications } from '../utils/calculations';
import {
  buildRelativeUrlWithPage,
  DEFAULT_NAV_MODULE,
  hasInvalidNavModuleParam,
  isValidNavModuleId,
  parseNavModuleFromSearch,
} from '../utils/navigation';

export interface SubscriptionFilterIntent {
  status?: string;
  categoryId?: string;
  providerId?: string;
  currency?: string;
  search?: string;
}

export type AuthStatus = 'loading' | 'authenticated' | 'unauthenticated';

interface SubVaultContextValue {
  db: SubVaultDatabase;
  t: TranslationDict;
  isRtl: boolean;
  activeModule: NavModuleId;
  setActiveModule: (mod: NavModuleId) => void;
  navigateToSubscriptionsWithFilter: (intent: SubscriptionFilterIntent) => void;
  pendingSubFilter: SubscriptionFilterIntent | null;
  clearPendingSubFilter: () => void;

  // Authentication, Setup & Workspaces
  systemStatus: SystemSetupStatus | null;
  refreshSystemStatus: () => Promise<SystemSetupStatus | null>;
  completeInstallation: (input: {
    email: string;
    password: string;
    fullName: string;
    workspaceName?: string;
    defaultCurrency?: CurrencyCode;
  }) => Promise<{ ok: boolean; error?: string }>;
  acceptOnboardingInvitation: (
    token: string,
    input: { fullName: string; password: string }
  ) => Promise<{ ok: boolean; error?: string }>;
  authStatus: AuthStatus;
  authUser: AuthUser | null;
  workspaces: WorkspaceSummary[];
  activeWorkspace: WorkspaceSummary | null;
  authError: string | null;
  clearAuthError: () => void;
  syncError: string | null;
  clearSyncError: () => void;
  isSyncing: boolean;
  login: (email: string, password: string) => Promise<{ ok: boolean; error?: string }>;
  register: (input: {
    email: string;
    password: string;
    fullName: string;
  }) => Promise<{ ok: boolean; error?: string }>;
  switchWorkspace: (workspaceId: string) => Promise<void>;
  createCompanyWorkspace: (
    name: string,
    defaultCurrency: CurrencyCode
  ) => Promise<{ ok: boolean; error?: string }>;

  // One-time browser localStorage -> PostgreSQL migration
  legacyLocalBackup: SubVaultDatabase | null;
  importLegacyLocalData: () => Promise<{
    ok: boolean;
    summary?: LegacyImportSummary;
    error?: string;
  }>;
  dismissLegacyMigration: () => void;
  exportLegacyLocalBackup: () => void;

  // Global modal & inspection triggers
  isSubModalOpen: boolean;
  editingSubscription: Subscription | null;
  openAddSubscription: () => void;
  openEditSubscription: (sub: Subscription) => void;
  closeSubModal: () => void;
  inspectedSubscriptionId: string | null;
  setInspectedSubscriptionId: (id: string | null) => void;

  // Computed notifications
  notifications: NotificationItem[];
  unreadNotificationsCount: number;

  // Subscription CRUD & Lifecycle
  addSubscription: (
    data: Omit<Subscription, 'id' | 'createdAt' | 'updatedAt' | 'archived'>
  ) => Promise<Subscription | null>;
  updateSubscription: (id: string, updates: Partial<Subscription>) => Promise<void>;
  duplicateSubscription: (id: string) => Promise<Subscription | null>;
  archiveSubscription: (id: string, archived: boolean) => Promise<void>;
  cancelSubscription: (id: string) => Promise<void>;
  reactivateSubscription: (id: string) => Promise<void>;
  deleteSubscription: (id: string) => Promise<void>;
  recordRenewalPayment: (
    subscriptionId: string,
    payload: {
      paidDate: string;
      amount: number;
      taxAndFees: number;
      invoiceNumber: string;
      paymentMethodId: string;
      notes: string;
      customNextRenewalDate?: string;
    }
  ) => Promise<void>;
  adjustRenewalDate: (subscriptionId: string, newDate: string, reason: string) => Promise<void>;

  // Providers
  addProvider: (data: Omit<Provider, 'id' | 'createdAt'>) => Promise<Provider | null>;
  updateProvider: (id: string, updates: Partial<Provider>) => Promise<void>;
  deleteProvider: (id: string) => Promise<{ ok: boolean; error?: string }>;

  // Categories
  addCategory: (data: Omit<Category, 'id' | 'isDefault'>) => Promise<Category | null>;
  updateCategory: (id: string, updates: Partial<Category>) => Promise<void>;
  deleteCategory: (id: string) => Promise<void>;

  // Payment Methods
  addPaymentMethod: (
    data: Omit<PaymentMethod, 'id' | 'createdAt'>
  ) => Promise<PaymentMethod | null>;
  updatePaymentMethod: (id: string, updates: Partial<PaymentMethod>) => Promise<void>;
  deletePaymentMethod: (id: string) => Promise<void>;

  // Notifications
  markNotificationRead: (id: string) => Promise<void>;
  markAllNotificationsRead: () => Promise<void>;
  dismissNotification: (id: string) => Promise<void>;

  // Settings & Backup
  updateSettings: (updates: Partial<AppSettings>) => void;
  resetDemoData: () => Promise<{ ok: boolean; error?: string }>;
  exportBackupJson: () => string;
  importBackupJson: (raw: string) => Promise<{ ok: boolean; error?: string }>;

  // User Profile, Email Verification, SMTP & Password Recovery
  updateUserProfile: (updates: {
    fullName?: string;
    avatarUrl?: string | null;
  }) => Promise<{ ok: boolean; user?: AuthUser; error?: string }>;
  changeUserPassword: (input: {
    currentPassword: string;
    newPassword: string;
  }) => Promise<{ ok: boolean; revokedOtherSessionsCount?: number; error?: string }>;
  requestUserEmailChange: (input: {
    newEmail: string;
    currentPassword: string;
  }) => Promise<{ ok: boolean; pendingEmail?: string; expiresAt?: string; error?: string }>;
  verifyUserEmailChange: (code: string) => Promise<{ ok: boolean; error?: string }>;
  getWorkspaceSmtpSettings: (workspaceId?: string) => Promise<{
    ok: boolean;
    workspaceId?: string;
    stale?: boolean;
    data?: SmtpSettingsDto;
    error?: string;
  }>;
  saveWorkspaceSmtpSettings: (
    payload: {
      isEnabled: boolean;
      host: string;
      port: number;
      encryption: SmtpEncryptionMode;
      username?: string;
      password?: string;
      clearPassword?: boolean;
      senderName: string;
      senderEmail: string;
    },
    workspaceId?: string
  ) => Promise<{
    ok: boolean;
    workspaceId?: string;
    stale?: boolean;
    data?: SmtpSettingsDto;
    error?: string;
  }>;
  testWorkspaceSmtpSettings: (
    payload: {
      mode: 'verify' | 'send_test';
      recipientEmail?: string;
      draftConfig?: {
        host: string;
        port: number;
        encryption: SmtpEncryptionMode;
        username?: string;
        password?: string;
        senderName: string;
        senderEmail: string;
      };
    },
    workspaceId?: string
  ) => Promise<{
    ok: boolean;
    workspaceId?: string;
    stale?: boolean;
    serverBanner?: string;
    latencyMs?: number;
    recipientEmail?: string;
    messageId?: string;
    error?: string;
  }>;
  requestPasswordReset: (
    email: string
  ) => Promise<{ ok: boolean; message?: string; error?: string }>;
  confirmPasswordReset: (input: {
    token: string;
    newPassword: string;
  }) => Promise<{ ok: boolean; revokedSessionsCount?: number; error?: string }>;

  // Session state
  isSignedOut: boolean;
  signOut: () => Promise<void>;
  signIn: () => void;

  // Helpers
  getProviderById: (id: string) => Provider | undefined;
  getCategoryById: (id: string) => Category | undefined;
  getPaymentMethodById: (id: string) => PaymentMethod | undefined;
  getCategoryLabel: (cat?: Category) => string;
}

const SubVaultContext = createContext<SubVaultContextValue | null>(null);

function mergeSettingsUpdates(base: AppSettings, updates: Partial<AppSettings>): AppSettings {
  return {
    ...base,
    ...updates,
    exchangeRates: updates.exchangeRates
      ? {
          ...base.exchangeRates,
          ...updates.exchangeRates,
          ratesPerUSD: {
            ...base.exchangeRates.ratesPerUSD,
            ...(updates.exchangeRates.ratesPerUSD || {}),
          },
        }
      : base.exchangeRates,
  };
}

export const SubVaultProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [db, setDb] = useState<SubVaultDatabase>(() => createEmptyDatabase());
  const [systemStatus, setSystemStatus] = useState<SystemSetupStatus | null>(null);
  const [authStatus, setAuthStatus] = useState<AuthStatus>('loading');
  const [authUser, setAuthUser] = useState<AuthUser | null>(null);
  const [workspaces, setWorkspaces] = useState<WorkspaceSummary[]>([]);
  const [activeWorkspaceId, setActiveWorkspaceId] = useState<string | null>(null);
  const [authError, setAuthError] = useState<string | null>(null);
  const [syncError, setSyncError] = useState<string | null>(null);
  const [isSyncing, setIsSyncing] = useState(false);

  const [legacyLocalBackup, setLegacyLocalBackup] = useState<SubVaultDatabase | null>(() =>
    legacyLocalStorageHelper.readLegacyDatabase()
  );

  const [activeModule, setActiveModuleState] = useState<NavModuleId>(() =>
    typeof window !== 'undefined'
      ? parseNavModuleFromSearch(window.location.search)
      : DEFAULT_NAV_MODULE
  );
  const [pendingSubFilter, setPendingSubFilter] = useState<SubscriptionFilterIntent | null>(null);
  const [isSubModalOpen, setIsSubModalOpen] = useState(false);
  const [editingSubscription, setEditingSubscription] = useState<Subscription | null>(null);
  const [inspectedSubscriptionId, setInspectedSubscriptionId] = useState<string | null>(null);

  const activeModuleRef = useRef<NavModuleId>(activeModule);
  activeModuleRef.current = activeModule;
  const activeWorkspaceIdRef = useRef<string | null>(activeWorkspaceId);
  activeWorkspaceIdRef.current = activeWorkspaceId;
  const workspaceSwitchSeqRef = useRef(0);
  const hydrateSeqRef = useRef(0);
  const pendingSettingsRef = useRef<Partial<AppSettings> | null>(null);
  const settingsTimerRef = useRef<number | null>(null);

  const setActiveModule = useCallback((mod: NavModuleId) => {
    const safeModule: NavModuleId = isValidNavModuleId(mod) ? mod : DEFAULT_NAV_MODULE;
    setActiveModuleState(safeModule);

    if (typeof window === 'undefined') return;
    const nextUrl = buildRelativeUrlWithPage(window.location, safeModule);
    const currentUrl = `${window.location.pathname}${window.location.search}${window.location.hash}`;
    if (nextUrl !== currentUrl) {
      window.history.pushState({ subvaultPage: safeModule }, '', nextUrl);
    }
  }, []);

  // Normalize invalid ?page= query param once on mount (preserving tokens/other params)
  // and sync activeModule with browser Back/Forward navigation.
  useEffect(() => {
    if (typeof window === 'undefined') return;
    if (hasInvalidNavModuleParam(window.location.search)) {
      const normalizedModule = parseNavModuleFromSearch(window.location.search);
      const normalizedUrl = buildRelativeUrlWithPage(window.location, normalizedModule);
      window.history.replaceState({ subvaultPage: normalizedModule }, document.title, normalizedUrl);
      setActiveModuleState(normalizedModule);
    }

    const handlePopState = () => {
      const nextModule = parseNavModuleFromSearch(window.location.search);
      setActiveModuleState(nextModule);
    };
    window.addEventListener('popstate', handlePopState);
    return () => window.removeEventListener('popstate', handlePopState);
  }, []);

  const clearAuthError = useCallback(() => setAuthError(null), []);
  const clearSyncError = useCallback(() => setSyncError(null), []);

  const reportError = useCallback((err: unknown, fallbackMessage: string): string => {
    const msg = err instanceof Error && err.message ? err.message : fallbackMessage;
    setSyncError(msg);
    return msg;
  }, []);

  const hydrateWorkspaceState = useCallback(async (wid: string) => {
    const seq = ++hydrateSeqRef.current;
    setIsSyncing(true);
    try {
      const state = await subVaultRepository.fetchWorkspaceState(wid);
      if (hydrateSeqRef.current !== seq || activeWorkspaceIdRef.current !== wid) {
        return;
      }
      setDb(state);
      setSyncError(null);
    } finally {
      if (hydrateSeqRef.current === seq) {
        setIsSyncing(false);
      }
    }
  }, []);

  // Register global 401 session-expired handler
  useEffect(() => {
    setUnauthorizedHandler(() => {
      workspaceSwitchSeqRef.current += 1;
      hydrateSeqRef.current += 1;
      activeWorkspaceIdRef.current = null;
      setAuthStatus('unauthenticated');
      setAuthUser(null);
      setWorkspaces([]);
      setActiveWorkspaceId(null);
      setDb((prev) => createEmptyDatabase({ language: prev.settings.language, theme: prev.settings.theme }));
    });
    return () => setUnauthorizedHandler(null);
  }, []);

  const refreshSystemStatus = useCallback(async (): Promise<SystemSetupStatus | null> => {
    try {
      const status = await subVaultRepository.getSetupStatus();
      setSystemStatus(status);
      return status;
    } catch {
      return null;
    }
  }, []);

  // Bootstrap setup status & current authenticated session from PostgreSQL backend on mount
  useEffect(() => {
    let cancelled = false;
    (async () => {
      let setupState: SystemSetupStatus | null = null;
      try {
        setupState = await subVaultRepository.getSetupStatus();
        if (cancelled) return;
        setSystemStatus(setupState);
      } catch {
        // Fallback: proceed to session check if setup status endpoint is temporarily unreachable
      }

      if (setupState && !setupState.installationCompleted) {
        if (!cancelled) {
          setAuthStatus('unauthenticated');
        }
        return;
      }

      try {
        const session = await subVaultRepository.getMe();
        if (cancelled) return;
        const targetWid = session.activeWorkspaceId || session.workspaces[0]?.id || null;
        activeWorkspaceIdRef.current = targetWid;
        setAuthUser(session.user);
        setWorkspaces(session.workspaces);
        setActiveWorkspaceId(targetWid);
        if (targetWid) {
          const state = await subVaultRepository.fetchWorkspaceState(targetWid);
          if (cancelled || activeWorkspaceIdRef.current !== targetWid) return;
          setDb(state);
        }
        setAuthStatus('authenticated');
      } catch {
        if (!cancelled) {
          setAuthStatus('unauthenticated');
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  // Sync HTML dir, lang, and dark mode class
  useEffect(() => {
    const html = document.documentElement;
    html.lang = db.settings.language;
    html.dir = db.settings.language === 'ar' ? 'rtl' : 'ltr';
    if (db.settings.theme === 'dark') {
      html.classList.add('dark');
    } else {
      html.classList.remove('dark');
    }
  }, [db.settings.language, db.settings.theme]);

  const activeWorkspace = useMemo(
    () => workspaces.find((w) => w.id === activeWorkspaceId) || null,
    [workspaces, activeWorkspaceId]
  );

  const login = useCallback(
    async (email: string, password: string): Promise<{ ok: boolean; error?: string }> => {
      setAuthError(null);
      setIsSyncing(true);
      try {
        const session = await subVaultRepository.login(email, password);
        const targetWid = session.activeWorkspaceId || session.workspaces[0]?.id || null;
        activeWorkspaceIdRef.current = targetWid;
        setAuthUser(session.user);
        setWorkspaces(session.workspaces);
        setActiveWorkspaceId(targetWid);
        if (targetWid) {
          await hydrateWorkspaceState(targetWid);
        }
        setAuthStatus('authenticated');
        return { ok: true };
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Login failed.';
        setAuthError(msg);
        return { ok: false, error: msg };
      } finally {
        setIsSyncing(false);
      }
    },
    [hydrateWorkspaceState]
  );

  const completeInstallation = useCallback(
    async (input: {
      email: string;
      password: string;
      fullName: string;
      workspaceName?: string;
      defaultCurrency?: CurrencyCode;
    }): Promise<{ ok: boolean; error?: string }> => {
      setAuthError(null);
      setIsSyncing(true);
      try {
        const session = await subVaultRepository.completeInstallation({
          ...input,
          preferredLanguage: db.settings.language,
          preferredTheme: db.settings.theme,
        });
        setSystemStatus({
          installationCompleted: true,
          publicRegistrationEnabled: false,
        });
        const targetWid = session.activeWorkspaceId || session.workspaces[0]?.id || null;
        activeWorkspaceIdRef.current = targetWid;
        setAuthUser(session.user);
        setWorkspaces(session.workspaces);
        setActiveWorkspaceId(targetWid);
        if (targetWid) {
          await hydrateWorkspaceState(targetWid);
        }
        setAuthStatus('authenticated');
        return { ok: true };
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Installation failed.';
        setAuthError(msg);
        return { ok: false, error: msg };
      } finally {
        setIsSyncing(false);
      }
    },
    [db.settings.language, db.settings.theme, hydrateWorkspaceState]
  );

  const acceptOnboardingInvitation = useCallback(
    async (
      token: string,
      input: { fullName: string; password: string }
    ): Promise<{ ok: boolean; error?: string }> => {
      setAuthError(null);
      setIsSyncing(true);
      try {
        const session = await subVaultRepository.acceptOnboardingInvitation(token, {
          ...input,
          preferredLanguage: db.settings.language,
          preferredTheme: db.settings.theme,
        });
        const targetWid = session.activeWorkspaceId || session.workspaces[0]?.id || null;
        activeWorkspaceIdRef.current = targetWid;
        setAuthUser(session.user);
        setWorkspaces(session.workspaces);
        setActiveWorkspaceId(targetWid);
        if (targetWid) {
          await hydrateWorkspaceState(targetWid);
        }
        setAuthStatus('authenticated');
        return { ok: true };
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Unable to accept invitation.';
        setAuthError(msg);
        return { ok: false, error: msg };
      } finally {
        setIsSyncing(false);
      }
    },
    [db.settings.language, db.settings.theme, hydrateWorkspaceState]
  );

  const register = useCallback(
    async (input: {
      email: string;
      password: string;
      fullName: string;
    }): Promise<{ ok: boolean; error?: string }> => {
      setAuthError(null);
      setIsSyncing(true);
      try {
        const session = await subVaultRepository.register({
          ...input,
          preferredLanguage: db.settings.language,
          preferredTheme: db.settings.theme,
        });
        const targetWid = session.activeWorkspaceId || session.workspaces[0]?.id || null;
        activeWorkspaceIdRef.current = targetWid;
        setAuthUser(session.user);
        setWorkspaces(session.workspaces);
        setActiveWorkspaceId(targetWid);
        if (targetWid) {
          await hydrateWorkspaceState(targetWid);
        }
        setAuthStatus('authenticated');
        return { ok: true };
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Registration failed.';
        setAuthError(msg);
        return { ok: false, error: msg };
      } finally {
        setIsSyncing(false);
      }
    },
    [db.settings.language, db.settings.theme, hydrateWorkspaceState]
  );

  const signOut = useCallback(async () => {
    try {
      await subVaultRepository.logout();
    } catch {
      // Clear local session state even if network request fails
    } finally {
      workspaceSwitchSeqRef.current += 1;
      hydrateSeqRef.current += 1;
      activeWorkspaceIdRef.current = null;
      setAuthUser(null);
      setWorkspaces([]);
      setActiveWorkspaceId(null);
      setInspectedSubscriptionId(null);
      setIsSubModalOpen(false);
      setDb((prev) =>
        createEmptyDatabase({
          language: prev.settings.language,
          theme: prev.settings.theme,
        })
      );
      setAuthStatus('unauthenticated');
    }
  }, []);

  const signIn = useCallback(() => {
    setAuthError(null);
    setAuthStatus('unauthenticated');
  }, []);

  const switchWorkspace = useCallback(
    async (workspaceId: string) => {
      const seq = ++workspaceSwitchSeqRef.current;
      try {
        setIsSyncing(true);
        await subVaultRepository.switchWorkspace(workspaceId);
        if (workspaceSwitchSeqRef.current !== seq) return;
        activeWorkspaceIdRef.current = workspaceId;
        setActiveWorkspaceId(workspaceId);
        setInspectedSubscriptionId(null);
        await hydrateWorkspaceState(workspaceId);
      } catch (err) {
        if (workspaceSwitchSeqRef.current === seq) {
          reportError(err, 'Failed to switch workspace.');
        }
      } finally {
        if (workspaceSwitchSeqRef.current === seq) {
          setIsSyncing(false);
        }
      }
    },
    [hydrateWorkspaceState, reportError]
  );

  const createCompanyWorkspace = useCallback(
    async (
      name: string,
      defaultCurrency: CurrencyCode
    ): Promise<{ ok: boolean; error?: string }> => {
      const seq = ++workspaceSwitchSeqRef.current;
      try {
        setIsSyncing(true);
        const ws = await subVaultRepository.createWorkspace(name, defaultCurrency);
        setWorkspaces((prev) => [...prev, ws]);
        await subVaultRepository.switchWorkspace(ws.id);
        if (workspaceSwitchSeqRef.current !== seq) return { ok: true };
        activeWorkspaceIdRef.current = ws.id;
        setActiveWorkspaceId(ws.id);
        setInspectedSubscriptionId(null);
        await hydrateWorkspaceState(ws.id);
        return { ok: true };
      } catch (err) {
        return { ok: false, error: reportError(err, 'Failed to create workspace.') };
      } finally {
        if (workspaceSwitchSeqRef.current === seq) {
          setIsSyncing(false);
        }
      }
    },
    [hydrateWorkspaceState, reportError]
  );

  const importLegacyLocalData = useCallback(async () => {
    if (!activeWorkspaceId || !legacyLocalBackup) {
      return { ok: false, error: 'No active workspace or legacy data available.' };
    }
    try {
      setIsSyncing(true);
      const res = await subVaultRepository.importBackup(activeWorkspaceId, legacyLocalBackup);
      legacyLocalStorageHelper.markMigratedOrDismissed();
      setLegacyLocalBackup(null);
      await hydrateWorkspaceState(activeWorkspaceId);
      return { ok: true, summary: res.summary };
    } catch (err) {
      return { ok: false, error: reportError(err, 'Failed to migrate local browser data.') };
    } finally {
      setIsSyncing(false);
    }
  }, [activeWorkspaceId, legacyLocalBackup, hydrateWorkspaceState, reportError]);

  const dismissLegacyMigration = useCallback(() => {
    legacyLocalStorageHelper.markMigratedOrDismissed();
    setLegacyLocalBackup(null);
  }, []);

  const exportLegacyLocalBackup = useCallback(() => {
    if (!legacyLocalBackup) return;
    const json = JSON.stringify(legacyLocalBackup, null, 2);
    const blob = new Blob([json], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `subvault-browser-legacy-backup-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }, [legacyLocalBackup]);

  const t = useMemo(() => getTranslations(db.settings.language), [db.settings.language]);
  const isRtl = db.settings.language === 'ar';

  const notifications = useMemo(
    () => buildNotifications(db.subscriptions, db.readNotificationIds, db.dismissedNotificationIds),
    [db.subscriptions, db.readNotificationIds, db.dismissedNotificationIds]
  );

  const unreadNotificationsCount = useMemo(
    () => notifications.filter((n) => !n.isRead).length,
    [notifications]
  );

  const navigateToSubscriptionsWithFilter = useCallback(
    (intent: SubscriptionFilterIntent) => {
      setPendingSubFilter(intent);
      setActiveModule('subscriptions');
    },
    [setActiveModule]
  );

  const clearPendingSubFilter = useCallback(() => {
    setPendingSubFilter(null);
  }, []);

  const openAddSubscription = useCallback(() => {
    setEditingSubscription(null);
    setIsSubModalOpen(true);
  }, []);

  const openEditSubscription = useCallback((sub: Subscription) => {
    setEditingSubscription(sub);
    setIsSubModalOpen(true);
  }, []);

  const closeSubModal = useCallback(() => {
    setIsSubModalOpen(false);
    setEditingSubscription(null);
  }, []);

  // Subscription operations backed by PostgreSQL
  const addSubscription = useCallback(
    async (
      data: Omit<Subscription, 'id' | 'createdAt' | 'updatedAt' | 'archived'>
    ): Promise<Subscription | null> => {
      if (!activeWorkspaceId) return null;
      try {
        const result = await subVaultRepository.createSubscription(activeWorkspaceId, data);
        let finalSub = result.subscription;

        if (data.invoiceAttachment?.dataUrl) {
          const uploaded = await subVaultRepository.uploadSubscriptionAttachment(
            activeWorkspaceId,
            finalSub.id,
            {
              fileName: data.invoiceAttachment.fileName,
              mimeType: data.invoiceAttachment.mimeType,
              dataBase64: data.invoiceAttachment.dataUrl,
            }
          );
          finalSub = { ...finalSub, invoiceAttachment: uploaded };
        }

        setDb((prev) => ({
          ...prev,
          subscriptions: [finalSub, ...prev.subscriptions],
          renewalEvents: [result.renewalEvent, ...prev.renewalEvents],
          paymentRecords: result.paymentRecord
            ? [result.paymentRecord, ...prev.paymentRecords]
            : prev.paymentRecords,
        }));
        return finalSub;
      } catch (err) {
        reportError(err, 'Failed to create subscription.');
        return null;
      }
    },
    [activeWorkspaceId, reportError]
  );

  const updateSubscription = useCallback(
    async (id: string, updates: Partial<Subscription>) => {
      if (!activeWorkspaceId) return;
      try {
        const existing = db.subscriptions.find((s) => s.id === id);
        const result = await subVaultRepository.updateSubscription(activeWorkspaceId, id, updates);
        let updatedSub = result.subscription;

        // Handle attachment upload / removal cleanly against MinIO/local storage
        if (updates.invoiceAttachment === undefined && 'invoiceAttachment' in updates && existing?.invoiceAttachment?.id) {
          await subVaultRepository.deleteAttachment(activeWorkspaceId, existing.invoiceAttachment.id);
          updatedSub = { ...updatedSub, invoiceAttachment: undefined };
        } else if (updates.invoiceAttachment?.dataUrl && !updates.invoiceAttachment.id) {
          if (existing?.invoiceAttachment?.id) {
            await subVaultRepository
              .deleteAttachment(activeWorkspaceId, existing.invoiceAttachment.id)
              .catch(() => {});
          }
          const uploaded = await subVaultRepository.uploadSubscriptionAttachment(
            activeWorkspaceId,
            id,
            {
              fileName: updates.invoiceAttachment.fileName,
              mimeType: updates.invoiceAttachment.mimeType,
              dataBase64: updates.invoiceAttachment.dataUrl,
            }
          );
          updatedSub = { ...updatedSub, invoiceAttachment: uploaded };
        }

        setDb((prev) => ({
          ...prev,
          subscriptions: prev.subscriptions.map((s) => (s.id === id ? updatedSub : s)),
          renewalEvents: result.renewalEvent
            ? [result.renewalEvent, ...prev.renewalEvents]
            : prev.renewalEvents,
        }));
      } catch (err) {
        reportError(err, 'Failed to update subscription.');
      }
    },
    [activeWorkspaceId, db.subscriptions, reportError]
  );

  const duplicateSubscription = useCallback(
    async (id: string): Promise<Subscription | null> => {
      if (!activeWorkspaceId) return null;
      try {
        const result = await subVaultRepository.duplicateSubscription(activeWorkspaceId, id);
        setDb((prev) => ({
          ...prev,
          subscriptions: [result.subscription, ...prev.subscriptions],
          renewalEvents: [result.renewalEvent, ...prev.renewalEvents],
        }));
        return result.subscription;
      } catch (err) {
        reportError(err, 'Failed to duplicate subscription.');
        return null;
      }
    },
    [activeWorkspaceId, reportError]
  );

  const archiveSubscription = useCallback(
    async (id: string, archived: boolean) => {
      if (!activeWorkspaceId) return;
      try {
        const updated = await subVaultRepository.archiveSubscription(activeWorkspaceId, id, archived);
        setDb((prev) => ({
          ...prev,
          subscriptions: prev.subscriptions.map((s) => (s.id === id ? updated : s)),
        }));
      } catch (err) {
        reportError(err, 'Failed to archive subscription.');
      }
    },
    [activeWorkspaceId, reportError]
  );

  const cancelSubscription = useCallback(
    async (id: string) => {
      if (!activeWorkspaceId) return;
      try {
        const result = await subVaultRepository.cancelSubscription(activeWorkspaceId, id);
        setDb((prev) => ({
          ...prev,
          subscriptions: prev.subscriptions.map((s) => (s.id === id ? result.subscription : s)),
          renewalEvents: [result.renewalEvent, ...prev.renewalEvents],
        }));
      } catch (err) {
        reportError(err, 'Failed to cancel subscription.');
      }
    },
    [activeWorkspaceId, reportError]
  );

  const reactivateSubscription = useCallback(
    async (id: string) => {
      if (!activeWorkspaceId) return;
      try {
        const result = await subVaultRepository.reactivateSubscription(activeWorkspaceId, id);
        setDb((prev) => ({
          ...prev,
          subscriptions: prev.subscriptions.map((s) => (s.id === id ? result.subscription : s)),
          renewalEvents: [result.renewalEvent, ...prev.renewalEvents],
        }));
      } catch (err) {
        reportError(err, 'Failed to reactivate subscription.');
      }
    },
    [activeWorkspaceId, reportError]
  );

  const deleteSubscription = useCallback(
    async (id: string) => {
      if (!activeWorkspaceId) return;
      try {
        await subVaultRepository.deleteSubscription(activeWorkspaceId, id);
        setDb((prev) => ({
          ...prev,
          subscriptions: prev.subscriptions.filter((s) => s.id !== id),
        }));
        setInspectedSubscriptionId((curr) => (curr === id ? null : curr));
      } catch (err) {
        reportError(err, 'Failed to delete subscription.');
      }
    },
    [activeWorkspaceId, reportError]
  );

  const recordRenewalPayment = useCallback(
    async (
      subscriptionId: string,
      payload: {
        paidDate: string;
        amount: number;
        taxAndFees: number;
        invoiceNumber: string;
        paymentMethodId: string;
        notes: string;
        customNextRenewalDate?: string;
      }
    ) => {
      if (!activeWorkspaceId) return;
      try {
        const result = await subVaultRepository.recordRenewalPayment(
          activeWorkspaceId,
          subscriptionId,
          payload
        );
        setDb((prev) => ({
          ...prev,
          subscriptions: prev.subscriptions.map((s) =>
            s.id === subscriptionId ? result.subscription : s
          ),
          paymentRecords: [result.paymentRecord, ...prev.paymentRecords],
          renewalEvents: [result.renewalEvent, ...prev.renewalEvents],
        }));
      } catch (err) {
        reportError(err, 'Failed to record renewal payment.');
      }
    },
    [activeWorkspaceId, reportError]
  );

  const adjustRenewalDate = useCallback(
    async (subscriptionId: string, newDate: string, reason: string) => {
      if (!activeWorkspaceId) return;
      try {
        const result = await subVaultRepository.adjustRenewalDate(
          activeWorkspaceId,
          subscriptionId,
          newDate,
          reason
        );
        setDb((prev) => ({
          ...prev,
          subscriptions: prev.subscriptions.map((s) =>
            s.id === subscriptionId ? result.subscription : s
          ),
          renewalEvents: [result.renewalEvent, ...prev.renewalEvents],
        }));
      } catch (err) {
        reportError(err, 'Failed to adjust renewal date.');
      }
    },
    [activeWorkspaceId, reportError]
  );

  // Providers
  const addProvider = useCallback(
    async (data: Omit<Provider, 'id' | 'createdAt'>): Promise<Provider | null> => {
      if (!activeWorkspaceId) return null;
      try {
        const created = await subVaultRepository.createProvider(activeWorkspaceId, data);
        setDb((prev) => ({ ...prev, providers: [created, ...prev.providers] }));
        return created;
      } catch (err) {
        reportError(err, 'Failed to create provider.');
        return null;
      }
    },
    [activeWorkspaceId, reportError]
  );

  const updateProvider = useCallback(
    async (id: string, updates: Partial<Provider>) => {
      if (!activeWorkspaceId) return;
      try {
        const updated = await subVaultRepository.updateProvider(activeWorkspaceId, id, updates);
        setDb((prev) => ({
          ...prev,
          providers: prev.providers.map((p) => (p.id === id ? updated : p)),
        }));
      } catch (err) {
        reportError(err, 'Failed to update provider.');
      }
    },
    [activeWorkspaceId, reportError]
  );

  const deleteProvider = useCallback(
    async (id: string): Promise<{ ok: boolean; error?: string }> => {
      if (!activeWorkspaceId) return { ok: false, error: 'No active workspace.' };
      try {
        await subVaultRepository.deleteProvider(activeWorkspaceId, id);
        setDb((prev) => ({ ...prev, providers: prev.providers.filter((p) => p.id !== id) }));
        return { ok: true };
      } catch (err) {
        const msg = err instanceof Error ? err.message : t.providers.cannotDeleteLinked;
        return { ok: false, error: msg };
      }
    },
    [activeWorkspaceId, t.providers.cannotDeleteLinked]
  );

  // Categories
  const addCategory = useCallback(
    async (data: Omit<Category, 'id' | 'isDefault'>): Promise<Category | null> => {
      if (!activeWorkspaceId) return null;
      try {
        const created = await subVaultRepository.createCategory(activeWorkspaceId, data);
        setDb((prev) => ({ ...prev, categories: [...prev.categories, created] }));
        return created;
      } catch (err) {
        reportError(err, 'Failed to create category.');
        return null;
      }
    },
    [activeWorkspaceId, reportError]
  );

  const updateCategory = useCallback(
    async (id: string, updates: Partial<Category>) => {
      if (!activeWorkspaceId) return;
      try {
        const updated = await subVaultRepository.updateCategory(activeWorkspaceId, id, updates);
        setDb((prev) => ({
          ...prev,
          categories: prev.categories.map((c) => (c.id === id ? updated : c)),
        }));
      } catch (err) {
        reportError(err, 'Failed to update category.');
      }
    },
    [activeWorkspaceId, reportError]
  );

  const deleteCategory = useCallback(
    async (id: string) => {
      if (!activeWorkspaceId) return;
      try {
        const res = await subVaultRepository.deleteCategory(activeWorkspaceId, id);
        setDb((prev) => ({
          ...prev,
          categories: prev.categories.filter((c) => c.id !== id),
          subscriptions: prev.subscriptions.map((s) =>
            s.categoryId === id ? { ...s, categoryId: res.reassignedToCategoryId } : s
          ),
        }));
      } catch (err) {
        reportError(err, 'Failed to delete category.');
      }
    },
    [activeWorkspaceId, reportError]
  );

  // Payment Methods
  const addPaymentMethod = useCallback(
    async (data: Omit<PaymentMethod, 'id' | 'createdAt'>): Promise<PaymentMethod | null> => {
      if (!activeWorkspaceId) return null;
      try {
        const created = await subVaultRepository.createPaymentMethod(activeWorkspaceId, data);
        setDb((prev) => ({
          ...prev,
          paymentMethods: [
            created,
            ...prev.paymentMethods.map((existing) =>
              created.isDefault ? { ...existing, isDefault: false } : existing
            ),
          ],
        }));
        return created;
      } catch (err) {
        reportError(err, 'Failed to add payment method.');
        return null;
      }
    },
    [activeWorkspaceId, reportError]
  );

  const updatePaymentMethod = useCallback(
    async (id: string, updates: Partial<PaymentMethod>) => {
      if (!activeWorkspaceId) return;
      try {
        const updated = await subVaultRepository.updatePaymentMethod(
          activeWorkspaceId,
          id,
          updates
        );
        setDb((prev) => ({
          ...prev,
          paymentMethods: prev.paymentMethods.map((pm) => {
            if (pm.id === id) return updated;
            if (updated.isDefault) return { ...pm, isDefault: false };
            return pm;
          }),
        }));
      } catch (err) {
        reportError(err, 'Failed to update payment method.');
      }
    },
    [activeWorkspaceId, reportError]
  );

  const deletePaymentMethod = useCallback(
    async (id: string) => {
      if (!activeWorkspaceId) return;
      try {
        await subVaultRepository.deletePaymentMethod(activeWorkspaceId, id);
        setDb((prev) => ({
          ...prev,
          paymentMethods: prev.paymentMethods.filter((pm) => pm.id !== id),
          subscriptions: prev.subscriptions.map((s) =>
            s.paymentMethodId === id ? { ...s, paymentMethodId: '' } : s
          ),
        }));
      } catch (err) {
        reportError(err, 'Failed to delete payment method.');
      }
    },
    [activeWorkspaceId, reportError]
  );

  // Notifications
  const markNotificationRead = useCallback(
    async (id: string) => {
      if (!activeWorkspaceId) return;
      setDb((prev) => ({
        ...prev,
        readNotificationIds: prev.readNotificationIds.includes(id)
          ? prev.readNotificationIds
          : [...prev.readNotificationIds, id],
      }));
      try {
        await subVaultRepository.markNotificationRead(activeWorkspaceId, id);
      } catch (err) {
        reportError(err, 'Failed to mark notification read.');
      }
    },
    [activeWorkspaceId, reportError]
  );

  const markAllNotificationsRead = useCallback(async () => {
    if (!activeWorkspaceId) return;
    const allIds = notifications.map((n) => n.id);
    setDb((prev) => ({
      ...prev,
      readNotificationIds: Array.from(new Set([...prev.readNotificationIds, ...allIds])),
    }));
    try {
      await subVaultRepository.markAllNotificationsRead(activeWorkspaceId);
    } catch (err) {
      reportError(err, 'Failed to mark notifications read.');
    }
  }, [activeWorkspaceId, notifications, reportError]);

  const dismissNotification = useCallback(
    async (id: string) => {
      if (!activeWorkspaceId) return;
      setDb((prev) => ({
        ...prev,
        dismissedNotificationIds: prev.dismissedNotificationIds.includes(id)
          ? prev.dismissedNotificationIds
          : [...prev.dismissedNotificationIds, id],
      }));
      try {
        await subVaultRepository.dismissNotification(activeWorkspaceId, id);
      } catch (err) {
        reportError(err, 'Failed to dismiss notification.');
      }
    },
    [activeWorkspaceId, reportError]
  );

  // Settings (debounced flush for text/FX inputs, synced cleanly to PostgreSQL)
  const flushPendingSettings = useCallback(async () => {
    if (!activeWorkspaceId || !pendingSettingsRef.current) return;
    const payload = pendingSettingsRef.current;
    pendingSettingsRef.current = null;
    try {
      const saved = await subVaultRepository.updateSettings(activeWorkspaceId, payload);
      setDb((prev) => ({ ...prev, settings: saved }));
      if (payload.workspaceName) {
        setWorkspaces((prev) =>
          prev.map((w) =>
            w.id === activeWorkspaceId ? { ...w, name: saved.workspaceName } : w
          )
        );
      }
    } catch (err) {
      reportError(err, 'Failed to save settings.');
    }
  }, [activeWorkspaceId, reportError]);

  const updateSettings = useCallback(
    (updates: Partial<AppSettings>) => {
      setDb((prev) => ({
        ...prev,
        settings: mergeSettingsUpdates(prev.settings, updates),
      }));

      if (!activeWorkspaceId || authStatus !== 'authenticated') {
        return;
      }

      const prevPending = pendingSettingsRef.current || {};
      pendingSettingsRef.current = {
        ...prevPending,
        ...updates,
        exchangeRates: updates.exchangeRates
          ? {
              ...(prevPending.exchangeRates || {}),
              ...updates.exchangeRates,
              ratesPerUSD: {
                ...(prevPending.exchangeRates?.ratesPerUSD || {}),
                ...(updates.exchangeRates.ratesPerUSD || {}),
              },
            }
          : prevPending.exchangeRates,
      };

      if (settingsTimerRef.current) {
        window.clearTimeout(settingsTimerRef.current);
      }
      settingsTimerRef.current = window.setTimeout(() => {
        void flushPendingSettings();
      }, 350);
    },
    [activeWorkspaceId, authStatus, flushPendingSettings]
  );

  const resetDemoData = useCallback(async (): Promise<{ ok: boolean; error?: string }> => {
    if (!activeWorkspaceId) return { ok: false, error: 'No active workspace.' };
    try {
      setIsSyncing(true);
      const seed = createInitialSeedData();
      await subVaultRepository.importBackup(activeWorkspaceId, seed, true);
      await hydrateWorkspaceState(activeWorkspaceId);
      return { ok: true };
    } catch (err) {
      return { ok: false, error: reportError(err, 'Failed to load sample dataset.') };
    } finally {
      setIsSyncing(false);
    }
  }, [activeWorkspaceId, hydrateWorkspaceState, reportError]);

  const exportBackupJson = useCallback(() => subVaultRepository.exportJson(db), [db]);

  const importBackupJson = useCallback(
    async (raw: string): Promise<{ ok: boolean; error?: string }> => {
      if (!activeWorkspaceId) return { ok: false, error: 'No active workspace.' };
      try {
        const parsed = subVaultRepository.parseBackupJson(raw);
        setIsSyncing(true);
        await subVaultRepository.importBackup(activeWorkspaceId, parsed, false);
        await hydrateWorkspaceState(activeWorkspaceId);
        return { ok: true };
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Invalid JSON backup';
        setSyncError(msg);
        return { ok: false, error: msg };
      } finally {
        setIsSyncing(false);
      }
    },
    [activeWorkspaceId, hydrateWorkspaceState]
  );

  // Profile, Email Verification, Password & SMTP callbacks
  const updateUserProfile = useCallback(
    async (updates: {
      fullName?: string;
      avatarUrl?: string | null;
    }): Promise<{ ok: boolean; error?: string }> => {
      try {
        setIsSyncing(true);
        const updatedUser = await subVaultRepository.updateProfile(updates);
        setAuthUser(updatedUser);
        return { ok: true };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : 'Failed to update profile.' };
      } finally {
        setIsSyncing(false);
      }
    },
    []
  );

  const changeUserPassword = useCallback(
    async (input: {
      currentPassword: string;
      newPassword: string;
    }): Promise<{ ok: boolean; revokedOtherSessionsCount?: number; error?: string }> => {
      try {
        setIsSyncing(true);
        const res = await subVaultRepository.changePassword(input);
        return { ok: true, revokedOtherSessionsCount: res.revokedOtherSessionsCount };
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : 'Failed to change password.',
        };
      } finally {
        setIsSyncing(false);
      }
    },
    []
  );

  const requestUserEmailChange = useCallback(
    async (input: {
      newEmail: string;
      currentPassword: string;
    }): Promise<{
      ok: boolean;
      pendingEmail?: string;
      expiresAt?: string;
      error?: string;
    }> => {
      try {
        setIsSyncing(true);
        const res = await subVaultRepository.requestEmailChange(input);
        return {
          ok: true,
          pendingEmail: res.pendingEmail,
          expiresAt: res.expiresAt,
        };
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : 'Failed to request email verification code.',
        };
      } finally {
        setIsSyncing(false);
      }
    },
    []
  );

  const verifyUserEmailChange = useCallback(
    async (code: string): Promise<{ ok: boolean; error?: string }> => {
      try {
        setIsSyncing(true);
        const updatedUser = await subVaultRepository.verifyEmailChange({ code });
        setAuthUser(updatedUser);
        return { ok: true };
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : 'Failed to verify email code.',
        };
      } finally {
        setIsSyncing(false);
      }
    },
    []
  );

  const getWorkspaceSmtpSettings = useCallback(
    async (
      workspaceId?: string
    ): Promise<{
      ok: boolean;
      workspaceId?: string;
      stale?: boolean;
      data?: SmtpSettingsDto;
      error?: string;
    }> => {
      const targetWid = workspaceId ?? activeWorkspaceIdRef.current;
      if (!targetWid) return { ok: false, error: 'No active workspace.' };
      if (workspaceId && activeWorkspaceIdRef.current && workspaceId !== activeWorkspaceIdRef.current) {
        return {
          ok: false,
          workspaceId: targetWid,
          stale: true,
          error: 'Active workspace changed.',
        };
      }
      try {
        const data = await subVaultRepository.getSmtpSettings(targetWid);
        return {
          ok: true,
          workspaceId: targetWid,
          stale: activeWorkspaceIdRef.current !== targetWid,
          data,
        };
      } catch (err) {
        return {
          ok: false,
          workspaceId: targetWid,
          stale: activeWorkspaceIdRef.current !== targetWid,
          error: err instanceof Error ? err.message : 'Failed to load SMTP settings.',
        };
      }
    },
    []
  );

  const saveWorkspaceSmtpSettings = useCallback(
    async (
      payload: {
        isEnabled: boolean;
        host: string;
        port: number;
        encryption: SmtpEncryptionMode;
        username?: string;
        password?: string;
        clearPassword?: boolean;
        senderName: string;
        senderEmail: string;
      },
      workspaceId?: string
    ): Promise<{
      ok: boolean;
      workspaceId?: string;
      stale?: boolean;
      data?: SmtpSettingsDto;
      error?: string;
    }> => {
      const targetWid = workspaceId ?? activeWorkspaceIdRef.current;
      if (!targetWid) return { ok: false, error: 'No active workspace.' };
      if (workspaceId && activeWorkspaceIdRef.current && workspaceId !== activeWorkspaceIdRef.current) {
        return {
          ok: false,
          workspaceId: targetWid,
          stale: true,
          error: 'Active workspace changed before saving SMTP settings.',
        };
      }
      try {
        setIsSyncing(true);
        const data = await subVaultRepository.updateSmtpSettings(targetWid, payload);
        return {
          ok: true,
          workspaceId: targetWid,
          stale: activeWorkspaceIdRef.current !== targetWid,
          data,
        };
      } catch (err) {
        return {
          ok: false,
          workspaceId: targetWid,
          stale: activeWorkspaceIdRef.current !== targetWid,
          error: err instanceof Error ? err.message : 'Failed to save SMTP settings.',
        };
      } finally {
        setIsSyncing(false);
      }
    },
    []
  );

  const testWorkspaceSmtpSettings = useCallback(
    async (
      payload: {
        mode: 'verify' | 'send_test';
        recipientEmail?: string;
        draftConfig?: {
          host: string;
          port: number;
          encryption: SmtpEncryptionMode;
          username?: string;
          password?: string;
          senderName: string;
          senderEmail: string;
        };
      },
      workspaceId?: string
    ): Promise<{
      ok: boolean;
      workspaceId?: string;
      stale?: boolean;
      serverBanner?: string;
      latencyMs?: number;
      recipientEmail?: string;
      messageId?: string;
      error?: string;
    }> => {
      const targetWid = workspaceId ?? activeWorkspaceIdRef.current;
      if (!targetWid) return { ok: false, error: 'No active workspace.' };
      if (workspaceId && activeWorkspaceIdRef.current && workspaceId !== activeWorkspaceIdRef.current) {
        return {
          ok: false,
          workspaceId: targetWid,
          stale: true,
          error: 'Active workspace changed before testing SMTP settings.',
        };
      }
      try {
        setIsSyncing(true);
        const res = await subVaultRepository.testSmtpSettings(targetWid, payload);
        return {
          ok: true,
          workspaceId: targetWid,
          stale: activeWorkspaceIdRef.current !== targetWid,
          serverBanner: res.serverBanner,
          latencyMs: res.latencyMs,
          recipientEmail: res.recipientEmail,
          messageId: res.messageId,
        };
      } catch (err) {
        return {
          ok: false,
          workspaceId: targetWid,
          stale: activeWorkspaceIdRef.current !== targetWid,
          error: err instanceof Error ? err.message : 'SMTP connection test failed.',
        };
      } finally {
        setIsSyncing(false);
      }
    },
    []
  );

  const requestPasswordReset = useCallback(
    async (email: string): Promise<{ ok: boolean; message?: string; error?: string }> => {
      try {
        setIsSyncing(true);
        const res = await subVaultRepository.requestPasswordReset(email);
        return { ok: true, message: res.message };
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : 'Failed to request password reset.',
        };
      } finally {
        setIsSyncing(false);
      }
    },
    []
  );

  const confirmPasswordReset = useCallback(
    async (input: {
      token: string;
      newPassword: string;
    }): Promise<{ ok: boolean; error?: string }> => {
      try {
        setIsSyncing(true);
        await subVaultRepository.confirmPasswordReset(input);
        return { ok: true };
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : 'Failed to reset password.',
        };
      } finally {
        setIsSyncing(false);
      }
    },
    []
  );

  // Lookup helpers
  const providerMap = useMemo(() => new Map(db.providers.map((p) => [p.id, p])), [db.providers]);
  const categoryMap = useMemo(() => new Map(db.categories.map((c) => [c.id, c])), [db.categories]);
  const paymentMap = useMemo(
    () => new Map(db.paymentMethods.map((pm) => [pm.id, pm])),
    [db.paymentMethods]
  );

  const getProviderById = useCallback((id: string) => providerMap.get(id), [providerMap]);
  const getCategoryById = useCallback((id: string) => categoryMap.get(id), [categoryMap]);
  const getPaymentMethodById = useCallback((id: string) => paymentMap.get(id), [paymentMap]);
  const getCategoryLabel = useCallback(
    (cat?: Category) => {
      if (!cat) return '—';
      return db.settings.language === 'ar' ? cat.nameAr || cat.name : cat.name;
    },
    [db.settings.language]
  );

  const value: SubVaultContextValue = {
    db,
    t,
    isRtl,
    activeModule,
    setActiveModule,
    navigateToSubscriptionsWithFilter,
    pendingSubFilter,
    clearPendingSubFilter,
    systemStatus,
    refreshSystemStatus,
    completeInstallation,
    acceptOnboardingInvitation,
    authStatus,
    authUser,
    workspaces,
    activeWorkspace,
    authError,
    clearAuthError,
    syncError,
    clearSyncError,
    isSyncing,
    login,
    register,
    switchWorkspace,
    createCompanyWorkspace,
    updateUserProfile,
    changeUserPassword,
    requestUserEmailChange,
    verifyUserEmailChange,
    getWorkspaceSmtpSettings,
    saveWorkspaceSmtpSettings,
    testWorkspaceSmtpSettings,
    requestPasswordReset,
    confirmPasswordReset,
    legacyLocalBackup,
    importLegacyLocalData,
    dismissLegacyMigration,
    exportLegacyLocalBackup,
    isSubModalOpen,
    editingSubscription,
    openAddSubscription,
    openEditSubscription,
    closeSubModal,
    inspectedSubscriptionId,
    setInspectedSubscriptionId,
    notifications,
    unreadNotificationsCount,
    addSubscription,
    updateSubscription,
    duplicateSubscription,
    archiveSubscription,
    cancelSubscription,
    reactivateSubscription,
    deleteSubscription,
    recordRenewalPayment,
    adjustRenewalDate,
    addProvider,
    updateProvider,
    deleteProvider,
    addCategory,
    updateCategory,
    deleteCategory,
    addPaymentMethod,
    updatePaymentMethod,
    deletePaymentMethod,
    markNotificationRead,
    markAllNotificationsRead,
    dismissNotification,
    updateSettings,
    resetDemoData,
    exportBackupJson,
    importBackupJson,
    isSignedOut: authStatus === 'unauthenticated',
    signOut,
    signIn,
    getProviderById,
    getCategoryById,
    getPaymentMethodById,
    getCategoryLabel,
  };

  return <SubVaultContext.Provider value={value}>{children}</SubVaultContext.Provider>;
};

export function useSubVault(): SubVaultContextValue {
  const ctx = useContext(SubVaultContext);
  if (!ctx) throw new Error('useSubVault must be used within a SubVaultProvider');
  return ctx;
}
