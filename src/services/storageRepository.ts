import {
  AdminInvitationDto,
  AdminSystemSettingsDto,
  AdminUserDto,
  AdminWorkspaceOptionDto,
  AdminWorkspacesResponse,
  AppSettings,
  AuthUser,
  Category,
  CurrencyCode,
  InvitableWorkspaceRole,
  InvitationLifecycleStatus,
  InvitationPreviewDto,
  InvoiceAttachment,
  LegacyImportSummary,
  PaginationMeta,
  PaymentMethod,
  PaymentRecord,
  PlatformRole,
  Provider,
  RenewalEvent,
  SmtpEncryptionMode,
  SmtpSettingsDto,
  Subscription,
  SubVaultDatabase,
  SystemSetupStatus,
  WorkspaceRole,
  WorkspaceSummary,
} from '../types/subvault';
import { apiDownloadBlob, apiRequest } from './apiClient';

const LEGACY_STORAGE_KEY = 'subvault_db_v1';
const LEGACY_MIGRATED_KEY = 'subvault_db_v1_migrated';

export interface AuthSessionPayload {
  user: AuthUser;
  workspaces: WorkspaceSummary[];
  activeWorkspaceId: string | null;
}

export function createEmptyDatabase(overrides?: Partial<AppSettings>): SubVaultDatabase {
  const today = new Date().toISOString().slice(0, 10);
  return {
    schemaVersion: 1,
    subscriptions: [],
    providers: [],
    categories: [],
    paymentMethods: [],
    paymentRecords: [],
    renewalEvents: [],
    readNotificationIds: [],
    dismissedNotificationIds: [],
    settings: {
      language: 'en',
      theme: 'dark',
      defaultCurrency: 'USD',
      workspaceName: 'SubVault',
      defaultReminderDays: [30, 14, 7, 3, 1],
      exchangeRates: {
        enabled: false,
        baseCurrency: 'USD',
        ratesPerUSD: { USD: 1, EUR: 0.92, EGP: 48.5, SAR: 3.75, GBP: 0.79 },
        lastUpdated: today,
      },
      sidebarCollapsed: false,
      ...overrides,
    },
  };
}

/**
 * Legacy browser storage helper used ONLY to detect and safely migrate pre-existing
 * `subvault_db_v1` records from localStorage into PostgreSQL once.
 * Live application state and authentication never read from or write to localStorage.
 */
export const legacyLocalStorageHelper = {
  readLegacyDatabase(): SubVaultDatabase | null {
    if (typeof window === 'undefined') return null;
    try {
      const raw = window.localStorage.getItem(LEGACY_STORAGE_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw) as Partial<SubVaultDatabase>;
      if (!parsed || !Array.isArray(parsed.subscriptions) || !Array.isArray(parsed.providers)) {
        return null;
      }
      if (parsed.subscriptions.length === 0 && parsed.providers.length === 0) {
        return null;
      }
      const empty = createEmptyDatabase();
      return {
        schemaVersion: parsed.schemaVersion ?? 1,
        subscriptions: parsed.subscriptions,
        providers: parsed.providers,
        categories: Array.isArray(parsed.categories) ? parsed.categories : [],
        paymentMethods: Array.isArray(parsed.paymentMethods) ? parsed.paymentMethods : [],
        paymentRecords: Array.isArray(parsed.paymentRecords) ? parsed.paymentRecords : [],
        renewalEvents: Array.isArray(parsed.renewalEvents) ? parsed.renewalEvents : [],
        readNotificationIds: Array.isArray(parsed.readNotificationIds) ? parsed.readNotificationIds : [],
        dismissedNotificationIds: Array.isArray(parsed.dismissedNotificationIds)
          ? parsed.dismissedNotificationIds
          : [],
        settings: {
          ...empty.settings,
          ...(parsed.settings || {}),
          exchangeRates: {
            ...empty.settings.exchangeRates,
            ...(parsed.settings?.exchangeRates || {}),
            ratesPerUSD: {
              ...empty.settings.exchangeRates.ratesPerUSD,
              ...(parsed.settings?.exchangeRates?.ratesPerUSD || {}),
            },
          },
        },
      };
    } catch {
      return null;
    }
  },

  markMigratedOrDismissed(): void {
    if (typeof window === 'undefined') return;
    try {
      const existing = window.localStorage.getItem(LEGACY_STORAGE_KEY);
      if (existing) {
        window.localStorage.setItem(LEGACY_MIGRATED_KEY, new Date().toISOString());
        window.localStorage.removeItem(LEGACY_STORAGE_KEY);
      }
    } catch {
      // Ignore browser storage quota errors
    }
  },
};

export interface ISubVaultRepository {
  getSetupStatus(): Promise<SystemSetupStatus>;
  completeInstallation(input: {
    email: string;
    password: string;
    fullName: string;
    workspaceName?: string;
    defaultCurrency?: CurrencyCode;
    preferredLanguage?: 'en' | 'ar';
    preferredTheme?: 'dark' | 'light';
  }): Promise<AuthSessionPayload>;
  getInvitationPreview(token: string): Promise<InvitationPreviewDto>;
  acceptOnboardingInvitation(
    token: string,
    input: {
      fullName: string;
      password: string;
      preferredLanguage?: 'en' | 'ar';
      preferredTheme?: 'dark' | 'light';
    }
  ): Promise<AuthSessionPayload>;

  getAdminSystemSettings(): Promise<AdminSystemSettingsDto>;
  updateAdminSystemSettings(input: {
    publicRegistrationEnabled: boolean;
  }): Promise<AdminSystemSettingsDto>;
  listAdminWorkspaces(): Promise<AdminWorkspaceOptionDto[]>;
  listAdminWorkspacesWithRbac(): Promise<AdminWorkspacesResponse>;
  listAdminUsers(params: {
    q?: string;
    role?: 'all' | PlatformRole;
    status?: 'all' | 'active' | 'inactive';
    page?: number;
    pageSize?: number;
  }): Promise<{ items: AdminUserDto[]; pagination: PaginationMeta }>;
  updateAdminUser(
    userId: string,
    input: {
      fullName?: string;
      isActive?: boolean;
      platformRole?: PlatformRole;
      workspaceMemberships?: Array<{ workspaceId: string; role: WorkspaceRole }>;
      removeWorkspaceIds?: string[];
      reason?: string;
    }
  ): Promise<{ user: AdminUserDto; revokedSessionsCount: number }>;
  setAdminUserWorkspaceRole(
    userId: string,
    workspaceId: string,
    role: WorkspaceRole,
    reason?: string
  ): Promise<{ user: AdminUserDto; revokedSessionsCount: number }>;
  removeAdminUserWorkspace(
    userId: string,
    workspaceId: string
  ): Promise<{ user: AdminUserDto; revokedSessionsCount: number }>;
  listAdminInvitations(params: {
    q?: string;
    status?: 'all' | InvitationLifecycleStatus;
    page?: number;
    pageSize?: number;
  }): Promise<{ items: AdminInvitationDto[]; pagination: PaginationMeta }>;
  createAdminInvitation(input: {
    email: string;
    platformRole: PlatformRole;
    workspaceId?: string | null;
    workspaceRole?: InvitableWorkspaceRole | null;
    expiresInDays?: number;
  }): Promise<{
    invitation: AdminInvitationDto;
    inviteUrl: string;
    emailDispatched: boolean;
    emailNotice: string | null;
  }>;
  revokeAdminInvitation(
    invitationId: string
  ): Promise<{ id: string; status: 'revoked'; revokedAt: string }>;

  getMe(): Promise<AuthSessionPayload>;
  login(email: string, password: string): Promise<AuthSessionPayload>;
  register(input: {
    email: string;
    password: string;
    fullName: string;
    preferredLanguage?: 'en' | 'ar';
    preferredTheme?: 'dark' | 'light';
  }): Promise<AuthSessionPayload>;
  logout(): Promise<void>;

  switchWorkspace(workspaceId: string): Promise<{ activeWorkspaceId: string }>;
  createWorkspace(name: string, defaultCurrency: CurrencyCode): Promise<WorkspaceSummary>;

  fetchWorkspaceState(workspaceId: string): Promise<SubVaultDatabase>;
  exportJson(db: SubVaultDatabase): string;
  parseBackupJson(raw: string): SubVaultDatabase;
  importBackup(
    workspaceId: string,
    payload: SubVaultDatabase,
    allowDuplicatePayload?: boolean
  ): Promise<{ ok: boolean; summary: LegacyImportSummary }>;

  createSubscription(
    workspaceId: string,
    payload: Omit<Subscription, 'id' | 'createdAt' | 'updatedAt' | 'archived'>
  ): Promise<{
    subscription: Subscription;
    renewalEvent: RenewalEvent;
    paymentRecord: PaymentRecord | null;
  }>;
  updateSubscription(
    workspaceId: string,
    id: string,
    updates: Partial<Subscription>
  ): Promise<{ subscription: Subscription; renewalEvent: RenewalEvent | null }>;
  duplicateSubscription(
    workspaceId: string,
    id: string
  ): Promise<{ subscription: Subscription; renewalEvent: RenewalEvent }>;
  archiveSubscription(workspaceId: string, id: string, archived: boolean): Promise<Subscription>;
  cancelSubscription(
    workspaceId: string,
    id: string
  ): Promise<{ subscription: Subscription; renewalEvent: RenewalEvent }>;
  reactivateSubscription(
    workspaceId: string,
    id: string
  ): Promise<{ subscription: Subscription; renewalEvent: RenewalEvent }>;
  deleteSubscription(workspaceId: string, id: string): Promise<void>;
  recordRenewalPayment(
    workspaceId: string,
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
  ): Promise<{
    subscription: Subscription;
    paymentRecord: PaymentRecord;
    renewalEvent: RenewalEvent;
  }>;
  adjustRenewalDate(
    workspaceId: string,
    subscriptionId: string,
    newDate: string,
    reason: string
  ): Promise<{ subscription: Subscription; renewalEvent: RenewalEvent }>;

  uploadSubscriptionAttachment(
    workspaceId: string,
    subscriptionId: string,
    payload: { fileName: string; mimeType: string; dataBase64: string }
  ): Promise<InvoiceAttachment>;
  deleteAttachment(workspaceId: string, attachmentId: string): Promise<void>;
  downloadAttachmentBlob(downloadUrl: string): Promise<Blob>;

  createProvider(
    workspaceId: string,
    data: Omit<Provider, 'id' | 'createdAt'>
  ): Promise<Provider>;
  updateProvider(
    workspaceId: string,
    id: string,
    updates: Partial<Provider>
  ): Promise<Provider>;
  deleteProvider(workspaceId: string, id: string): Promise<void>;

  createCategory(
    workspaceId: string,
    data: Omit<Category, 'id' | 'isDefault'>
  ): Promise<Category>;
  updateCategory(
    workspaceId: string,
    id: string,
    updates: Partial<Category>
  ): Promise<Category>;
  deleteCategory(
    workspaceId: string,
    id: string
  ): Promise<{ deleted: boolean; reassignedToCategoryId: string }>;

  createPaymentMethod(
    workspaceId: string,
    data: Omit<PaymentMethod, 'id' | 'createdAt'>
  ): Promise<PaymentMethod>;
  updatePaymentMethod(
    workspaceId: string,
    id: string,
    updates: Partial<PaymentMethod>
  ): Promise<PaymentMethod>;
  deletePaymentMethod(workspaceId: string, id: string): Promise<void>;

  markNotificationRead(workspaceId: string, id: string): Promise<void>;
  markAllNotificationsRead(workspaceId: string): Promise<void>;
  dismissNotification(workspaceId: string, id: string): Promise<void>;

  updateSettings(
    workspaceId: string,
    updates: Partial<AppSettings>
  ): Promise<AppSettings>;

  updateProfile(updates: {
    fullName?: string;
    avatarUrl?: string | null;
  }): Promise<AuthUser>;
  changePassword(input: {
    currentPassword: string;
    newPassword: string;
  }): Promise<{ changed: boolean; revokedOtherSessionsCount: number }>;
  requestEmailChange(input: {
    newEmail: string;
    currentPassword: string;
  }): Promise<{ verificationSent: boolean; pendingEmail: string; expiresAt: string }>;
  verifyEmailChange(input: { code: string }): Promise<AuthUser>;

  getSmtpSettings(workspaceId: string): Promise<SmtpSettingsDto>;
  updateSmtpSettings(
    workspaceId: string,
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
    }
  ): Promise<SmtpSettingsDto>;
  testSmtpSettings(
    workspaceId: string,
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
    }
  ): Promise<{
    ok: boolean;
    mode: 'verify' | 'send_test';
    serverBanner?: string;
    latencyMs?: number;
    recipientEmail?: string;
    messageId?: string;
  }>;

  requestPasswordReset(email: string): Promise<{ accepted: boolean; message: string }>;
  confirmPasswordReset(input: {
    token: string;
    newPassword: string;
  }): Promise<{ reset: boolean; revokedSessionsCount: number }>;
}

class RestApiSubVaultRepository implements ISubVaultRepository {
  async getMe(): Promise<AuthSessionPayload> {
    const res = await apiRequest<{ data: AuthSessionPayload }>('/api/v1/auth/me');
    return res.data;
  }

  async login(email: string, password: string): Promise<AuthSessionPayload> {
    const res = await apiRequest<{ data: AuthSessionPayload }>('/api/v1/auth/login', {
      method: 'POST',
      body: { email, password },
      skipRefresh: true,
    });
    return res.data;
  }

  async register(input: {
    email: string;
    password: string;
    fullName: string;
    preferredLanguage?: 'en' | 'ar';
    preferredTheme?: 'dark' | 'light';
  }): Promise<AuthSessionPayload> {
    const res = await apiRequest<{ data: AuthSessionPayload }>('/api/v1/auth/register', {
      method: 'POST',
      body: input,
      skipRefresh: true,
    });
    return res.data;
  }

  async logout(): Promise<void> {
    await apiRequest('/api/v1/auth/logout', {
      method: 'POST',
      skipRefresh: true,
    });
  }

  async switchWorkspace(workspaceId: string): Promise<{ activeWorkspaceId: string }> {
    const res = await apiRequest<{ data: { activeWorkspaceId: string } }>(
      `/api/v1/workspaces/${workspaceId}/switch`,
      { method: 'POST' }
    );
    return res.data;
  }

  async createWorkspace(
    name: string,
    defaultCurrency: CurrencyCode
  ): Promise<WorkspaceSummary> {
    const res = await apiRequest<{ data: WorkspaceSummary }>('/api/v1/workspaces', {
      method: 'POST',
      body: { name, defaultCurrency },
    });
    return res.data;
  }

  async fetchWorkspaceState(workspaceId: string): Promise<SubVaultDatabase> {
    const res = await apiRequest<{ data: SubVaultDatabase }>(
      `/api/v1/workspaces/${workspaceId}/state`
    );
    return res.data;
  }

  exportJson(db: SubVaultDatabase): string {
    return JSON.stringify(db, null, 2);
  }

  parseBackupJson(raw: string): SubVaultDatabase {
    const parsed = JSON.parse(raw) as Partial<SubVaultDatabase>;
    if (!parsed || !Array.isArray(parsed.subscriptions) || !Array.isArray(parsed.providers)) {
      throw new Error('Invalid SubVault backup file format.');
    }
    const empty = createEmptyDatabase();
    return {
      schemaVersion: parsed.schemaVersion ?? 1,
      subscriptions: parsed.subscriptions,
      providers: parsed.providers,
      categories: Array.isArray(parsed.categories) ? parsed.categories : [],
      paymentMethods: Array.isArray(parsed.paymentMethods) ? parsed.paymentMethods : [],
      paymentRecords: Array.isArray(parsed.paymentRecords) ? parsed.paymentRecords : [],
      renewalEvents: Array.isArray(parsed.renewalEvents) ? parsed.renewalEvents : [],
      readNotificationIds: Array.isArray(parsed.readNotificationIds) ? parsed.readNotificationIds : [],
      dismissedNotificationIds: Array.isArray(parsed.dismissedNotificationIds)
        ? parsed.dismissedNotificationIds
        : [],
      settings: {
        ...empty.settings,
        ...(parsed.settings || {}),
        exchangeRates: {
          ...empty.settings.exchangeRates,
          ...(parsed.settings?.exchangeRates || {}),
          ratesPerUSD: {
            ...empty.settings.exchangeRates.ratesPerUSD,
            ...(parsed.settings?.exchangeRates?.ratesPerUSD || {}),
          },
        },
      },
    };
  }

  async importBackup(
    workspaceId: string,
    payload: SubVaultDatabase,
    allowDuplicatePayload = false
  ): Promise<{ ok: boolean; summary: LegacyImportSummary }> {
    const res = await apiRequest<{ data: { ok: boolean; summary: LegacyImportSummary } }>(
      `/api/v1/workspaces/${workspaceId}/import`,
      {
        method: 'POST',
        body: { ...payload, allowDuplicatePayload },
      }
    );
    return res.data;
  }

  async createSubscription(
    workspaceId: string,
    payload: Omit<Subscription, 'id' | 'createdAt' | 'updatedAt' | 'archived'>
  ) {
    const { invoiceAttachment: _ignored, ...dto } = payload;
    const res = await apiRequest<{
      data: {
        subscription: Subscription;
        renewalEvent: RenewalEvent;
        paymentRecord: PaymentRecord | null;
      };
    }>(`/api/v1/workspaces/${workspaceId}/subscriptions`, {
      method: 'POST',
      body: {
        ...dto,
        paymentMethodId: dto.paymentMethodId || null,
        lastPaymentDate: dto.lastPaymentDate || '',
        accountUsername: dto.accountUsername || null,
      },
    });
    return res.data;
  }

  async updateSubscription(
    workspaceId: string,
    id: string,
    updates: Partial<Subscription>
  ) {
    const { invoiceAttachment: _ignored, id: _subId, createdAt: _c, updatedAt: _u, ...dto } = updates;
    const res = await apiRequest<{
      data: { subscription: Subscription; renewalEvent: RenewalEvent | null };
    }>(`/api/v1/workspaces/${workspaceId}/subscriptions/${id}`, {
      method: 'PATCH',
      body: {
        ...dto,
        ...(dto.paymentMethodId !== undefined ? { paymentMethodId: dto.paymentMethodId || null } : {}),
        ...(dto.accountUsername !== undefined ? { accountUsername: dto.accountUsername || null } : {}),
      },
    });
    return res.data;
  }

  async duplicateSubscription(workspaceId: string, id: string) {
    const res = await apiRequest<{
      data: { subscription: Subscription; renewalEvent: RenewalEvent };
    }>(`/api/v1/workspaces/${workspaceId}/subscriptions/${id}/duplicate`, {
      method: 'POST',
    });
    return res.data;
  }

  async archiveSubscription(workspaceId: string, id: string, archived: boolean) {
    const res = await apiRequest<{ data: Subscription }>(
      `/api/v1/workspaces/${workspaceId}/subscriptions/${id}/archive`,
      {
        method: 'POST',
        body: { archived },
      }
    );
    return res.data;
  }

  async cancelSubscription(workspaceId: string, id: string) {
    const res = await apiRequest<{
      data: { subscription: Subscription; renewalEvent: RenewalEvent };
    }>(`/api/v1/workspaces/${workspaceId}/subscriptions/${id}/cancel`, {
      method: 'POST',
    });
    return res.data;
  }

  async reactivateSubscription(workspaceId: string, id: string) {
    const res = await apiRequest<{
      data: { subscription: Subscription; renewalEvent: RenewalEvent };
    }>(`/api/v1/workspaces/${workspaceId}/subscriptions/${id}/reactivate`, {
      method: 'POST',
    });
    return res.data;
  }

  async deleteSubscription(workspaceId: string, id: string): Promise<void> {
    await apiRequest(`/api/v1/workspaces/${workspaceId}/subscriptions/${id}`, {
      method: 'DELETE',
    });
  }

  async recordRenewalPayment(
    workspaceId: string,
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
  ) {
    const res = await apiRequest<{
      data: {
        subscription: Subscription;
        paymentRecord: PaymentRecord;
        renewalEvent: RenewalEvent;
      };
    }>(`/api/v1/workspaces/${workspaceId}/subscriptions/${subscriptionId}/payments`, {
      method: 'POST',
      body: {
        ...payload,
        paymentMethodId: payload.paymentMethodId || null,
      },
    });
    return res.data;
  }

  async adjustRenewalDate(
    workspaceId: string,
    subscriptionId: string,
    newDate: string,
    reason: string
  ) {
    const res = await apiRequest<{
      data: { subscription: Subscription; renewalEvent: RenewalEvent };
    }>(`/api/v1/workspaces/${workspaceId}/subscriptions/${subscriptionId}/adjust-renewal`, {
      method: 'POST',
      body: { newDate, reason },
    });
    return res.data;
  }

  async uploadSubscriptionAttachment(
    workspaceId: string,
    subscriptionId: string,
    payload: { fileName: string; mimeType: string; dataBase64: string }
  ): Promise<InvoiceAttachment> {
    const res = await apiRequest<{ data: InvoiceAttachment }>(
      `/api/v1/workspaces/${workspaceId}/subscriptions/${subscriptionId}/attachments`,
      {
        method: 'POST',
        body: payload,
      }
    );
    return res.data;
  }

  async deleteAttachment(workspaceId: string, attachmentId: string): Promise<void> {
    await apiRequest(`/api/v1/workspaces/${workspaceId}/attachments/${attachmentId}`, {
      method: 'DELETE',
    });
  }

  async downloadAttachmentBlob(downloadUrl: string): Promise<Blob> {
    return apiDownloadBlob(downloadUrl);
  }

  async createProvider(
    workspaceId: string,
    data: Omit<Provider, 'id' | 'createdAt'>
  ): Promise<Provider> {
    const res = await apiRequest<{ data: Provider }>(
      `/api/v1/workspaces/${workspaceId}/providers`,
      {
        method: 'POST',
        body: {
          ...data,
          categoryId: data.categoryId || null,
        },
      }
    );
    return res.data;
  }

  async updateProvider(
    workspaceId: string,
    id: string,
    updates: Partial<Provider>
  ): Promise<Provider> {
    const res = await apiRequest<{ data: Provider }>(
      `/api/v1/workspaces/${workspaceId}/providers/${id}`,
      {
        method: 'PATCH',
        body: updates,
      }
    );
    return res.data;
  }

  async deleteProvider(workspaceId: string, id: string): Promise<void> {
    await apiRequest(`/api/v1/workspaces/${workspaceId}/providers/${id}`, {
      method: 'DELETE',
    });
  }

  async createCategory(
    workspaceId: string,
    data: Omit<Category, 'id' | 'isDefault'>
  ): Promise<Category> {
    const res = await apiRequest<{ data: Category }>(
      `/api/v1/workspaces/${workspaceId}/categories`,
      {
        method: 'POST',
        body: data,
      }
    );
    return res.data;
  }

  async updateCategory(
    workspaceId: string,
    id: string,
    updates: Partial<Category>
  ): Promise<Category> {
    const res = await apiRequest<{ data: Category }>(
      `/api/v1/workspaces/${workspaceId}/categories/${id}`,
      {
        method: 'PATCH',
        body: updates,
      }
    );
    return res.data;
  }

  async deleteCategory(
    workspaceId: string,
    id: string
  ): Promise<{ deleted: boolean; reassignedToCategoryId: string }> {
    const res = await apiRequest<{
      data: { deleted: boolean; reassignedToCategoryId: string };
    }>(`/api/v1/workspaces/${workspaceId}/categories/${id}`, {
      method: 'DELETE',
    });
    return res.data;
  }

  async createPaymentMethod(
    workspaceId: string,
    data: Omit<PaymentMethod, 'id' | 'createdAt'>
  ): Promise<PaymentMethod> {
    const res = await apiRequest<{ data: PaymentMethod }>(
      `/api/v1/workspaces/${workspaceId}/payment-methods`,
      {
        method: 'POST',
        body: data,
      }
    );
    return res.data;
  }

  async updatePaymentMethod(
    workspaceId: string,
    id: string,
    updates: Partial<PaymentMethod>
  ): Promise<PaymentMethod> {
    const res = await apiRequest<{ data: PaymentMethod }>(
      `/api/v1/workspaces/${workspaceId}/payment-methods/${id}`,
      {
        method: 'PATCH',
        body: updates,
      }
    );
    return res.data;
  }

  async deletePaymentMethod(workspaceId: string, id: string): Promise<void> {
    await apiRequest(`/api/v1/workspaces/${workspaceId}/payment-methods/${id}`, {
      method: 'DELETE',
    });
  }

  async markNotificationRead(workspaceId: string, id: string): Promise<void> {
    await apiRequest(`/api/v1/workspaces/${workspaceId}/notifications/${id}/read`, {
      method: 'POST',
    });
  }

  async markAllNotificationsRead(workspaceId: string): Promise<void> {
    await apiRequest(`/api/v1/workspaces/${workspaceId}/notifications/read-all`, {
      method: 'POST',
    });
  }

  async dismissNotification(workspaceId: string, id: string): Promise<void> {
    await apiRequest(`/api/v1/workspaces/${workspaceId}/notifications/${id}/dismiss`, {
      method: 'POST',
    });
  }

  async updateSettings(
    workspaceId: string,
    updates: Partial<AppSettings>
  ): Promise<AppSettings> {
    const res = await apiRequest<{ data: AppSettings }>(
      `/api/v1/workspaces/${workspaceId}/settings`,
      {
        method: 'PATCH',
        body: updates,
      }
    );
    return res.data;
  }

  async updateProfile(updates: {
    fullName?: string;
    avatarUrl?: string | null;
  }): Promise<AuthUser> {
    const res = await apiRequest<{ data: { user: AuthUser } }>('/api/v1/auth/me/profile', {
      method: 'PATCH',
      body: updates,
    });
    return res.data.user;
  }

  async changePassword(input: {
    currentPassword: string;
    newPassword: string;
  }): Promise<{ changed: boolean; revokedOtherSessionsCount: number }> {
    const res = await apiRequest<{
      data: { changed: boolean; revokedOtherSessionsCount: number };
    }>('/api/v1/auth/me/password', {
      method: 'POST',
      body: input,
    });
    return res.data;
  }

  async requestEmailChange(input: {
    newEmail: string;
    currentPassword: string;
  }): Promise<{ verificationSent: boolean; pendingEmail: string; expiresAt: string }> {
    const res = await apiRequest<{
      data: { verificationSent: boolean; pendingEmail: string; expiresAt: string };
    }>('/api/v1/auth/me/email/request-change', {
      method: 'POST',
      body: input,
    });
    return res.data;
  }

  async verifyEmailChange(input: { code: string }): Promise<AuthUser> {
    const res = await apiRequest<{ data: { user: AuthUser } }>(
      '/api/v1/auth/me/email/verify-change',
      {
        method: 'POST',
        body: input,
      }
    );
    return res.data.user;
  }

  async getSmtpSettings(workspaceId: string): Promise<SmtpSettingsDto> {
    const res = await apiRequest<{ data: SmtpSettingsDto }>(
      `/api/v1/workspaces/${workspaceId}/smtp`
    );
    return res.data;
  }

  async updateSmtpSettings(
    workspaceId: string,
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
    }
  ): Promise<SmtpSettingsDto> {
    const res = await apiRequest<{ data: SmtpSettingsDto }>(
      `/api/v1/workspaces/${workspaceId}/smtp`,
      {
        method: 'PUT',
        body: payload,
      }
    );
    return res.data;
  }

  async testSmtpSettings(
    workspaceId: string,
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
    }
  ) {
    const res = await apiRequest<{
      data: {
        ok: boolean;
        mode: 'verify' | 'send_test';
        serverBanner?: string;
        latencyMs?: number;
        recipientEmail?: string;
        messageId?: string;
      };
    }>(`/api/v1/workspaces/${workspaceId}/smtp/test`, {
      method: 'POST',
      body: payload,
    });
    return res.data;
  }

  async requestPasswordReset(email: string): Promise<{ accepted: boolean; message: string }> {
    const res = await apiRequest<{ data: { accepted: boolean; message: string } }>(
      '/api/v1/auth/forgot-password',
      {
        method: 'POST',
        body: { email },
        skipRefresh: true,
      }
    );
    return res.data;
  }

  async confirmPasswordReset(input: {
    token: string;
    newPassword: string;
  }): Promise<{ reset: boolean; revokedSessionsCount: number }> {
    const res = await apiRequest<{
      data: { reset: boolean; revokedSessionsCount: number };
    }>('/api/v1/auth/reset-password', {
      method: 'POST',
      body: input,
      skipRefresh: true,
    });
    return res.data;
  }

  async getSetupStatus(): Promise<SystemSetupStatus> {
    return apiRequest<SystemSetupStatus>('/api/v1/setup/status', {
      skipRefresh: true,
    });
  }

  async completeInstallation(input: {
    email: string;
    password: string;
    fullName: string;
    workspaceName?: string;
    defaultCurrency?: CurrencyCode;
    preferredLanguage?: 'en' | 'ar';
    preferredTheme?: 'dark' | 'light';
  }): Promise<AuthSessionPayload> {
    return apiRequest<AuthSessionPayload>('/api/v1/setup/complete', {
      method: 'POST',
      body: input,
      skipRefresh: true,
    });
  }

  async getInvitationPreview(token: string): Promise<InvitationPreviewDto> {
    return apiRequest<InvitationPreviewDto>(
      `/api/v1/onboarding/invitations/${encodeURIComponent(token)}`,
      {
        skipRefresh: true,
      }
    );
  }

  async acceptOnboardingInvitation(
    token: string,
    input: {
      fullName: string;
      password: string;
      preferredLanguage?: 'en' | 'ar';
      preferredTheme?: 'dark' | 'light';
    }
  ): Promise<AuthSessionPayload> {
    return apiRequest<AuthSessionPayload>(
      `/api/v1/onboarding/invitations/${encodeURIComponent(token)}/accept`,
      {
        method: 'POST',
        body: input,
        skipRefresh: true,
      }
    );
  }

  async getAdminSystemSettings(): Promise<AdminSystemSettingsDto> {
    return apiRequest<AdminSystemSettingsDto>('/api/v1/admin/settings');
  }

  async updateAdminSystemSettings(input: {
    publicRegistrationEnabled: boolean;
  }): Promise<AdminSystemSettingsDto> {
    return apiRequest<AdminSystemSettingsDto>('/api/v1/admin/settings', {
      method: 'PATCH',
      body: input,
    });
  }

  async listAdminWorkspaces(): Promise<AdminWorkspaceOptionDto[]> {
    const res = await this.listAdminWorkspacesWithRbac();
    return res.items;
  }

  async listAdminWorkspacesWithRbac(): Promise<AdminWorkspacesResponse> {
    return apiRequest<AdminWorkspacesResponse>('/api/v1/admin/workspaces');
  }

  async listAdminUsers(params: {
    q?: string;
    role?: 'all' | PlatformRole;
    status?: 'all' | 'active' | 'inactive';
    page?: number;
    pageSize?: number;
  }): Promise<{ items: AdminUserDto[]; pagination: PaginationMeta }> {
    const qs = new URLSearchParams();
    if (params.q?.trim()) qs.set('q', params.q.trim());
    if (params.role && params.role !== 'all') qs.set('role', params.role);
    if (params.status && params.status !== 'all') qs.set('status', params.status);
    if (params.page) qs.set('page', String(params.page));
    if (params.pageSize) qs.set('pageSize', String(params.pageSize));
    const queryStr = qs.toString();
    return apiRequest<{ items: AdminUserDto[]; pagination: PaginationMeta }>(
      `/api/v1/admin/users${queryStr ? `?${queryStr}` : ''}`
    );
  }

  async updateAdminUser(
    userId: string,
    input: {
      fullName?: string;
      isActive?: boolean;
      platformRole?: PlatformRole;
      workspaceMemberships?: Array<{ workspaceId: string; role: WorkspaceRole }>;
      removeWorkspaceIds?: string[];
      reason?: string;
    }
  ): Promise<{ user: AdminUserDto; revokedSessionsCount: number }> {
    return apiRequest<{ user: AdminUserDto; revokedSessionsCount: number }>(
      `/api/v1/admin/users/${encodeURIComponent(userId)}`,
      {
        method: 'PATCH',
        body: input,
      }
    );
  }

  async setAdminUserWorkspaceRole(
    userId: string,
    workspaceId: string,
    role: WorkspaceRole,
    reason?: string
  ): Promise<{ user: AdminUserDto; revokedSessionsCount: number }> {
    return apiRequest<{ user: AdminUserDto; revokedSessionsCount: number }>(
      `/api/v1/admin/users/${encodeURIComponent(userId)}/workspaces/${encodeURIComponent(workspaceId)}`,
      {
        method: 'PUT',
        body: { role, ...(reason ? { reason } : {}) },
      }
    );
  }

  async removeAdminUserWorkspace(
    userId: string,
    workspaceId: string
  ): Promise<{ user: AdminUserDto; revokedSessionsCount: number }> {
    return apiRequest<{ user: AdminUserDto; revokedSessionsCount: number }>(
      `/api/v1/admin/users/${encodeURIComponent(userId)}/workspaces/${encodeURIComponent(workspaceId)}`,
      {
        method: 'DELETE',
      }
    );
  }

  async listAdminInvitations(params: {
    q?: string;
    status?: 'all' | InvitationLifecycleStatus;
    page?: number;
    pageSize?: number;
  }): Promise<{ items: AdminInvitationDto[]; pagination: PaginationMeta }> {
    const qs = new URLSearchParams();
    if (params.q?.trim()) qs.set('q', params.q.trim());
    if (params.status && params.status !== 'all') qs.set('status', params.status);
    if (params.page) qs.set('page', String(params.page));
    if (params.pageSize) qs.set('pageSize', String(params.pageSize));
    const queryStr = qs.toString();
    return apiRequest<{ items: AdminInvitationDto[]; pagination: PaginationMeta }>(
      `/api/v1/admin/invitations${queryStr ? `?${queryStr}` : ''}`
    );
  }

  async createAdminInvitation(input: {
    email: string;
    platformRole: PlatformRole;
    workspaceId?: string | null;
    workspaceRole?: InvitableWorkspaceRole | null;
    expiresInDays?: number;
  }): Promise<{
    invitation: AdminInvitationDto;
    inviteUrl: string;
    emailDispatched: boolean;
    emailNotice: string | null;
  }> {
    return apiRequest<{
      invitation: AdminInvitationDto;
      inviteUrl: string;
      emailDispatched: boolean;
      emailNotice: string | null;
    }>('/api/v1/admin/invitations', {
      method: 'POST',
      body: input,
    });
  }

  async revokeAdminInvitation(
    invitationId: string
  ): Promise<{ id: string; status: 'revoked'; revokedAt: string }> {
    return apiRequest<{ id: string; status: 'revoked'; revokedAt: string }>(
      `/api/v1/admin/invitations/${encodeURIComponent(invitationId)}/revoke`,
      {
        method: 'POST',
      }
    );
  }
}

export const subVaultRepository: ISubVaultRepository = new RestApiSubVaultRepository();
