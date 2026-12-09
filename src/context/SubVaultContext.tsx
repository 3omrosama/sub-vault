import React, { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import { getTranslations, TranslationDict } from '../i18n/translations';
import { subVaultRepository } from '../services/storageRepository';
import {
  AppSettings,
  Category,
  NavModuleId,
  NotificationItem,
  PaymentMethod,
  PaymentRecord,
  Provider,
  RenewalEvent,
  Subscription,
  SubVaultDatabase,
} from '../types/subvault';
import {
  buildNotifications,
  calculateNextRenewalDate,
  generateId,
  getTodayISO,
} from '../utils/calculations';

export interface SubscriptionFilterIntent {
  status?: string;
  categoryId?: string;
  providerId?: string;
  currency?: string;
  search?: string;
}

interface SubVaultContextValue {
  db: SubVaultDatabase;
  t: TranslationDict;
  isRtl: boolean;
  activeModule: NavModuleId;
  setActiveModule: (mod: NavModuleId) => void;
  navigateToSubscriptionsWithFilter: (intent: SubscriptionFilterIntent) => void;
  pendingSubFilter: SubscriptionFilterIntent | null;
  clearPendingSubFilter: () => void;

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
  addSubscription: (data: Omit<Subscription, 'id' | 'createdAt' | 'updatedAt' | 'archived'>) => Subscription;
  updateSubscription: (id: string, updates: Partial<Subscription>) => void;
  duplicateSubscription: (id: string) => Subscription | null;
  archiveSubscription: (id: string, archived: boolean) => void;
  cancelSubscription: (id: string) => void;
  reactivateSubscription: (id: string) => void;
  deleteSubscription: (id: string) => void;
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
  ) => void;
  adjustRenewalDate: (subscriptionId: string, newDate: string, reason: string) => void;

  // Providers
  addProvider: (data: Omit<Provider, 'id' | 'createdAt'>) => Provider;
  updateProvider: (id: string, updates: Partial<Provider>) => void;
  deleteProvider: (id: string) => { ok: boolean; error?: string };

  // Categories
  addCategory: (data: Omit<Category, 'id' | 'isDefault'>) => Category;
  updateCategory: (id: string, updates: Partial<Category>) => void;
  deleteCategory: (id: string) => void;

  // Payment Methods
  addPaymentMethod: (data: Omit<PaymentMethod, 'id' | 'createdAt'>) => PaymentMethod;
  updatePaymentMethod: (id: string, updates: Partial<PaymentMethod>) => void;
  deletePaymentMethod: (id: string) => void;

  // Notifications
  markNotificationRead: (id: string) => void;
  markAllNotificationsRead: () => void;
  dismissNotification: (id: string) => void;

  // Settings & Backup
  updateSettings: (updates: Partial<AppSettings>) => void;
  resetDemoData: () => void;
  exportBackupJson: () => string;
  importBackupJson: (raw: string) => { ok: boolean; error?: string };

  // Session state
  isSignedOut: boolean;
  signOut: () => void;
  signIn: () => void;

  // Helpers
  getProviderById: (id: string) => Provider | undefined;
  getCategoryById: (id: string) => Category | undefined;
  getPaymentMethodById: (id: string) => PaymentMethod | undefined;
  getCategoryLabel: (cat?: Category) => string;
}

const SubVaultContext = createContext<SubVaultContextValue | null>(null);

export const SubVaultProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [db, setDb] = useState<SubVaultDatabase>(() => subVaultRepository.loadDatabase());
  const [activeModule, setActiveModule] = useState<NavModuleId>('dashboard');
  const [pendingSubFilter, setPendingSubFilter] = useState<SubscriptionFilterIntent | null>(null);
  const [isSubModalOpen, setIsSubModalOpen] = useState(false);
  const [editingSubscription, setEditingSubscription] = useState<Subscription | null>(null);
  const [inspectedSubscriptionId, setInspectedSubscriptionId] = useState<string | null>(null);
  const [isSignedOut, setIsSignedOut] = useState(false);

  const signOut = useCallback(() => setIsSignedOut(true), []);
  const signIn = useCallback(() => setIsSignedOut(false), []);

  // Persist every state change automatically
  useEffect(() => {
    subVaultRepository.saveDatabase(db);
  }, [db]);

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

  const navigateToSubscriptionsWithFilter = useCallback((intent: SubscriptionFilterIntent) => {
    setPendingSubFilter(intent);
    setActiveModule('subscriptions');
  }, []);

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

  // Subscription operations
  const addSubscription = useCallback(
    (data: Omit<Subscription, 'id' | 'createdAt' | 'updatedAt' | 'archived'>): Subscription => {
      const today = getTodayISO();
      const created: Subscription = {
        ...data,
        id: generateId('sub'),
        archived: false,
        createdAt: today,
        updatedAt: today,
      };
      const event: RenewalEvent = {
        id: generateId('rev'),
        subscriptionId: created.id,
        subscriptionName: created.name,
        eventDate: today,
        type: 'Created',
        newRenewalDate: created.nextRenewalDate,
        amount: Number((created.price + created.taxAndFees).toFixed(2)),
        currency: created.currency,
        notes: 'Subscription created in SubVault.',
      };
      const initialPayment: PaymentRecord | null =
        created.lastPaymentDate && created.status === 'Active'
          ? {
              id: generateId('pay'),
              subscriptionId: created.id,
              subscriptionName: created.name,
              providerId: created.providerId,
              categoryId: created.categoryId,
              paymentMethodId: created.paymentMethodId,
              amount: created.price,
              taxAndFees: created.taxAndFees,
              totalAmount: Number((created.price + created.taxAndFees).toFixed(2)),
              currency: created.currency,
              paidDate: created.lastPaymentDate,
              periodStart: created.lastPaymentDate,
              periodEnd: created.nextRenewalDate,
              invoiceNumber: created.invoiceNumber || `INV-${Date.now().toString().slice(-6)}`,
              status: 'Paid',
              notes: 'Initial recorded cycle payment.',
            }
          : null;

      setDb((prev) => ({
        ...prev,
        subscriptions: [created, ...prev.subscriptions],
        renewalEvents: [event, ...prev.renewalEvents],
        paymentRecords: initialPayment ? [initialPayment, ...prev.paymentRecords] : prev.paymentRecords,
      }));
      return created;
    },
    []
  );

  const updateSubscription = useCallback((id: string, updates: Partial<Subscription>) => {
    const today = getTodayISO();
    setDb((prev) => {
      const existing = prev.subscriptions.find((s) => s.id === id);
      if (!existing) return prev;
      const updated: Subscription = { ...existing, ...updates, updatedAt: today };

      const newEvents = [...prev.renewalEvents];
      if (updates.nextRenewalDate && updates.nextRenewalDate !== existing.nextRenewalDate) {
        newEvents.unshift({
          id: generateId('rev'),
          subscriptionId: id,
          subscriptionName: updated.name,
          eventDate: today,
          type: 'Manual Adjustment',
          previousRenewalDate: existing.nextRenewalDate,
          newRenewalDate: updates.nextRenewalDate,
          notes: 'Renewal date updated during subscription edit.',
        });
      }

      return {
        ...prev,
        subscriptions: prev.subscriptions.map((s) => (s.id === id ? updated : s)),
        renewalEvents: newEvents,
      };
    });
  }, []);

  const duplicateSubscription = useCallback(
    (id: string): Subscription | null => {
      const source = db.subscriptions.find((s) => s.id === id);
      if (!source) return null;
      const today = getTodayISO();
      const copy: Subscription = {
        ...source,
        id: generateId('sub'),
        name: `${source.name} (Copy)`,
        invoiceNumber: source.invoiceNumber ? `${source.invoiceNumber}-COPY` : '',
        internalReference: source.internalReference ? `${source.internalReference}-2` : '',
        archived: false,
        createdAt: today,
        updatedAt: today,
      };
      setDb((prev) => ({
        ...prev,
        subscriptions: [copy, ...prev.subscriptions],
        renewalEvents: [
          {
            id: generateId('rev'),
            subscriptionId: copy.id,
            subscriptionName: copy.name,
            eventDate: today,
            type: 'Created',
            newRenewalDate: copy.nextRenewalDate,
            amount: Number((copy.price + copy.taxAndFees).toFixed(2)),
            currency: copy.currency,
            notes: `Duplicated from ${source.name}.`,
          },
          ...prev.renewalEvents,
        ],
      }));
      return copy;
    },
    [db.subscriptions]
  );

  const archiveSubscription = useCallback((id: string, archived: boolean) => {
    const today = getTodayISO();
    setDb((prev) => ({
      ...prev,
      subscriptions: prev.subscriptions.map((s) =>
        s.id === id ? { ...s, archived, updatedAt: today } : s
      ),
    }));
  }, []);

  const cancelSubscription = useCallback((id: string) => {
    const today = getTodayISO();
    setDb((prev) => {
      const target = prev.subscriptions.find((s) => s.id === id);
      if (!target) return prev;
      return {
        ...prev,
        subscriptions: prev.subscriptions.map((s) =>
          s.id === id
            ? { ...s, status: 'Cancelled', autoRenewal: false, updatedAt: today }
            : s
        ),
        renewalEvents: [
          {
            id: generateId('rev'),
            subscriptionId: id,
            subscriptionName: target.name,
            eventDate: today,
            type: 'Cancelled',
            notes: 'Subscription cancelled and auto-renewal turned off.',
          },
          ...prev.renewalEvents,
        ],
      };
    });
  }, []);

  const reactivateSubscription = useCallback((id: string) => {
    const today = getTodayISO();
    setDb((prev) => {
      const target = prev.subscriptions.find((s) => s.id === id);
      if (!target) return prev;
      const nextDate = calculateNextRenewalDate(today, target.billingCycle, target.customCycleDays);
      return {
        ...prev,
        subscriptions: prev.subscriptions.map((s) =>
          s.id === id
            ? {
                ...s,
                status: 'Active',
                nextRenewalDate: nextDate,
                expirationDate: nextDate,
                updatedAt: today,
              }
            : s
        ),
        renewalEvents: [
          {
            id: generateId('rev'),
            subscriptionId: id,
            subscriptionName: target.name,
            eventDate: today,
            type: 'Reactivated',
            previousRenewalDate: target.nextRenewalDate,
            newRenewalDate: nextDate,
            notes: 'Subscription reactivated.',
          },
          ...prev.renewalEvents,
        ],
      };
    });
  }, []);

  const deleteSubscription = useCallback((id: string) => {
    setDb((prev) => ({
      ...prev,
      subscriptions: prev.subscriptions.filter((s) => s.id !== id),
    }));
    setInspectedSubscriptionId((curr) => (curr === id ? null : curr));
  }, []);

  const recordRenewalPayment = useCallback(
    (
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
      const today = getTodayISO();
      setDb((prev) => {
        const sub = prev.subscriptions.find((s) => s.id === subscriptionId);
        if (!sub) return prev;
        const calculatedNext =
          payload.customNextRenewalDate ||
          calculateNextRenewalDate(payload.paidDate, sub.billingCycle, sub.customCycleDays);

        const totalAmount = Number((payload.amount + payload.taxAndFees).toFixed(2));
        const payment: PaymentRecord = {
          id: generateId('pay'),
          subscriptionId: sub.id,
          subscriptionName: sub.name,
          providerId: sub.providerId,
          categoryId: sub.categoryId,
          paymentMethodId: payload.paymentMethodId || sub.paymentMethodId,
          amount: payload.amount,
          taxAndFees: payload.taxAndFees,
          totalAmount,
          currency: sub.currency,
          paidDate: payload.paidDate,
          periodStart: payload.paidDate,
          periodEnd: calculatedNext,
          invoiceNumber: payload.invoiceNumber || `INV-${Date.now().toString().slice(-6)}`,
          status: 'Paid',
          notes: payload.notes || 'Renewal payment logged.',
        };

        const event: RenewalEvent = {
          id: generateId('rev'),
          subscriptionId: sub.id,
          subscriptionName: sub.name,
          eventDate: payload.paidDate,
          type: 'Renewed',
          previousRenewalDate: sub.nextRenewalDate,
          newRenewalDate: calculatedNext,
          amount: totalAmount,
          currency: sub.currency,
          notes: payload.notes || 'Subscription renewed and payment recorded.',
        };

        return {
          ...prev,
          subscriptions: prev.subscriptions.map((s) =>
            s.id === subscriptionId
              ? {
                  ...s,
                  status: 'Active',
                  price: payload.amount,
                  taxAndFees: payload.taxAndFees,
                  lastPaymentDate: payload.paidDate,
                  nextRenewalDate: calculatedNext,
                  expirationDate: calculatedNext,
                  invoiceNumber: payment.invoiceNumber,
                  paymentMethodId: payment.paymentMethodId,
                  updatedAt: today,
                }
              : s
          ),
          paymentRecords: [payment, ...prev.paymentRecords],
          renewalEvents: [event, ...prev.renewalEvents],
        };
      });
    },
    []
  );

  const adjustRenewalDate = useCallback(
    (subscriptionId: string, newDate: string, reason: string) => {
      const today = getTodayISO();
      setDb((prev) => {
        const sub = prev.subscriptions.find((s) => s.id === subscriptionId);
        if (!sub) return prev;
        const event: RenewalEvent = {
          id: generateId('rev'),
          subscriptionId: sub.id,
          subscriptionName: sub.name,
          eventDate: today,
          type: 'Manual Adjustment',
          previousRenewalDate: sub.nextRenewalDate,
          newRenewalDate: newDate,
          notes: reason || 'Manual renewal date adjustment.',
        };
        return {
          ...prev,
          subscriptions: prev.subscriptions.map((s) =>
            s.id === subscriptionId
              ? { ...s, nextRenewalDate: newDate, expirationDate: newDate, updatedAt: today }
              : s
          ),
          renewalEvents: [event, ...prev.renewalEvents],
        };
      });
    },
    []
  );

  // Providers
  const addProvider = useCallback((data: Omit<Provider, 'id' | 'createdAt'>): Provider => {
    const provider: Provider = {
      ...data,
      id: generateId('prov'),
      createdAt: getTodayISO(),
    };
    setDb((prev) => ({ ...prev, providers: [provider, ...prev.providers] }));
    return provider;
  }, []);

  const updateProvider = useCallback((id: string, updates: Partial<Provider>) => {
    setDb((prev) => ({
      ...prev,
      providers: prev.providers.map((p) => (p.id === id ? { ...p, ...updates } : p)),
    }));
  }, []);

  const deleteProvider = useCallback(
    (id: string): { ok: boolean; error?: string } => {
      const linked = db.subscriptions.some((s) => s.providerId === id);
      if (linked) {
        return { ok: false, error: t.providers.cannotDeleteLinked };
      }
      setDb((prev) => ({ ...prev, providers: prev.providers.filter((p) => p.id !== id) }));
      return { ok: true };
    },
    [db.subscriptions, t.providers.cannotDeleteLinked]
  );

  // Categories
  const addCategory = useCallback((data: Omit<Category, 'id' | 'isDefault'>): Category => {
    const category: Category = {
      ...data,
      id: generateId('cat'),
      isDefault: false,
    };
    setDb((prev) => ({ ...prev, categories: [...prev.categories, category] }));
    return category;
  }, []);

  const updateCategory = useCallback((id: string, updates: Partial<Category>) => {
    setDb((prev) => ({
      ...prev,
      categories: prev.categories.map((c) => (c.id === id ? { ...c, ...updates } : c)),
    }));
  }, []);

  const deleteCategory = useCallback((id: string) => {
    setDb((prev) => ({
      ...prev,
      categories: prev.categories.filter((c) => c.id !== id),
      subscriptions: prev.subscriptions.map((s) =>
        s.categoryId === id ? { ...s, categoryId: 'cat_other' } : s
      ),
    }));
  }, []);

  // Payment Methods
  const addPaymentMethod = useCallback(
    (data: Omit<PaymentMethod, 'id' | 'createdAt'>): PaymentMethod => {
      const pm: PaymentMethod = {
        ...data,
        id: generateId('pm'),
        createdAt: getTodayISO(),
      };
      setDb((prev) => ({
        ...prev,
        paymentMethods: [
          pm,
          ...prev.paymentMethods.map((existing) =>
            data.isDefault ? { ...existing, isDefault: false } : existing
          ),
        ],
      }));
      return pm;
    },
    []
  );

  const updatePaymentMethod = useCallback((id: string, updates: Partial<PaymentMethod>) => {
    setDb((prev) => ({
      ...prev,
      paymentMethods: prev.paymentMethods.map((pm) => {
        if (pm.id === id) return { ...pm, ...updates };
        if (updates.isDefault) return { ...pm, isDefault: false };
        return pm;
      }),
    }));
  }, []);

  const deletePaymentMethod = useCallback((id: string) => {
    setDb((prev) => ({
      ...prev,
      paymentMethods: prev.paymentMethods.filter((pm) => pm.id !== id),
      subscriptions: prev.subscriptions.map((s) =>
        s.paymentMethodId === id ? { ...s, paymentMethodId: '' } : s
      ),
    }));
  }, []);

  // Notifications
  const markNotificationRead = useCallback((id: string) => {
    setDb((prev) => ({
      ...prev,
      readNotificationIds: prev.readNotificationIds.includes(id)
        ? prev.readNotificationIds
        : [...prev.readNotificationIds, id],
    }));
  }, []);

  const markAllNotificationsRead = useCallback(() => {
    setDb((prev) => {
      const allIds = notifications.map((n) => n.id);
      const merged = Array.from(new Set([...prev.readNotificationIds, ...allIds]));
      return { ...prev, readNotificationIds: merged };
    });
  }, [notifications]);

  const dismissNotification = useCallback((id: string) => {
    setDb((prev) => ({
      ...prev,
      dismissedNotificationIds: prev.dismissedNotificationIds.includes(id)
        ? prev.dismissedNotificationIds
        : [...prev.dismissedNotificationIds, id],
    }));
  }, []);

  // Settings & Backups
  const updateSettings = useCallback((updates: Partial<AppSettings>) => {
    setDb((prev) => ({
      ...prev,
      settings: {
        ...prev.settings,
        ...updates,
        exchangeRates: updates.exchangeRates
          ? { ...prev.settings.exchangeRates, ...updates.exchangeRates }
          : prev.settings.exchangeRates,
      },
    }));
  }, []);

  const resetDemoData = useCallback(() => {
    const fresh = subVaultRepository.resetToDemo();
    setDb(fresh);
  }, []);

  const exportBackupJson = useCallback(() => subVaultRepository.exportJson(db), [db]);

  const importBackupJson = useCallback((raw: string): { ok: boolean; error?: string } => {
    try {
      const imported = subVaultRepository.parseBackupJson(raw);
      setDb(imported);
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : 'Invalid JSON' };
    }
  }, []);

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
    isSignedOut,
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
