export type CurrencyCode = 'USD' | 'EUR' | 'EGP' | 'SAR' | 'GBP';

export type BillingCycle =
  | 'Monthly'
  | 'Quarterly'
  | 'Semi-Annual'
  | 'Annually'
  | 'Biennially'
  | 'Custom';

export type SubscriptionStatus = 'Active' | 'Pending' | 'Expired' | 'Cancelled';

export type SubscriptionOwner = 'Personal' | 'Company';

export type PaymentMethodType =
  | 'Credit Card'
  | 'Debit Card'
  | 'PayPal'
  | 'Bank Transfer'
  | 'Other';

export type NavModuleId =
  | 'dashboard'
  | 'subscriptions'
  | 'domains'
  | 'servers'
  | 'software'
  | 'providers'
  | 'invoices'
  | 'calendar'
  | 'reports'
  | 'categories'
  | 'payments'
  | 'notifications'
  | 'settings'
  | 'profile';

export type LanguageCode = 'en' | 'ar';
export type ThemeMode = 'dark' | 'light';

export interface Category {
  id: string;
  slug?: string;
  name: string;
  nameAr: string;
  description: string;
  color: string;
  icon: string;
  isDefault: boolean;
}

export interface Provider {
  id: string;
  name: string;
  logoText: string;
  logoColor: string;
  logoUrl?: string;
  website: string;
  supportContact: string;
  categoryId: string;
  notes: string;
  createdAt: string;
}

export interface PaymentMethod {
  id: string;
  name: string;
  type: PaymentMethodType;
  /** Non-sensitive reference only (e.g. "Visa ending 4821", "Corporate PayPal"). Never full PAN or CVV. */
  reference: string;
  currency: CurrencyCode;
  expiryHint?: string;
  notes: string;
  isDefault: boolean;
  createdAt: string;
}

export interface InvoiceAttachment {
  id?: string;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  uploadedAt: string;
  dataUrl?: string;
  downloadUrl?: string;
  sha256Checksum?: string;
}

export interface Subscription {
  id: string;
  // Basic Information
  name: string;
  categoryId: string;
  providerId: string;
  providerWebsite: string;
  description: string;
  status: SubscriptionStatus;
  accountEmail: string;
  accountUsername?: string;

  // Billing Information
  price: number;
  currency: CurrencyCode;
  billingCycle: BillingCycle;
  customCycleDays?: number;
  purchaseDate: string; // YYYY-MM-DD
  startDate: string; // YYYY-MM-DD
  lastPaymentDate: string; // YYYY-MM-DD
  nextRenewalDate: string; // YYYY-MM-DD
  expirationDate: string; // YYYY-MM-DD
  autoRenewal: boolean;
  taxAndFees: number;
  paymentMethodId: string;

  // Additional Information
  invoiceNumber: string;
  invoiceAttachment?: InvoiceAttachment;
  notes: string;
  relatedAsset: string; // Related Domain or Server
  internalReference: string;
  owner: SubscriptionOwner;

  // Notifications & Lifecycle
  reminderDays: number[]; // e.g., [30, 14, 7, 3, 1]
  archived: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface PaymentRecord {
  id: string;
  subscriptionId: string;
  subscriptionName: string;
  providerId: string;
  categoryId: string;
  paymentMethodId: string;
  amount: number;
  taxAndFees: number;
  totalAmount: number;
  currency: CurrencyCode;
  paidDate: string; // YYYY-MM-DD
  periodStart: string; // YYYY-MM-DD
  periodEnd: string; // YYYY-MM-DD
  invoiceNumber: string;
  status: 'Paid' | 'Refunded' | 'Failed';
  notes: string;
}

export type RenewalEventType =
  | 'Renewed'
  | 'Manual Adjustment'
  | 'Cancelled'
  | 'Expired'
  | 'Created'
  | 'Reactivated';

export interface RenewalEvent {
  id: string;
  subscriptionId: string;
  subscriptionName: string;
  eventDate: string; // YYYY-MM-DD
  type: RenewalEventType;
  previousRenewalDate?: string;
  newRenewalDate?: string;
  amount?: number;
  currency?: CurrencyCode;
  notes: string;
}

export interface NotificationItem {
  id: string;
  subscriptionId: string;
  subscriptionName: string;
  providerId: string;
  dueDate: string;
  daysRemaining: number;
  amount: number;
  currency: CurrencyCode;
  severity: 'overdue' | 'urgent' | 'upcoming';
  reminderThreshold?: number;
  autoRenewal: boolean;
  isRead: boolean;
  isDismissed: boolean;
}

export interface ExchangeRatesConfig {
  enabled: boolean;
  baseCurrency: CurrencyCode;
  /** Value of 1 unit of CurrencyCode in USD (or directly mapped to baseCurrency via ratio). We store 1 USD = X currency for universal math. */
  ratesPerUSD: Record<CurrencyCode, number>;
  lastUpdated: string;
}

export interface AppSettings {
  language: LanguageCode;
  theme: ThemeMode;
  defaultCurrency: CurrencyCode;
  workspaceName: string;
  defaultReminderDays: number[];
  exchangeRates: ExchangeRatesConfig;
  sidebarCollapsed: boolean;
}

export interface SubVaultDatabase {
  schemaVersion: number;
  subscriptions: Subscription[];
  providers: Provider[];
  categories: Category[];
  paymentMethods: PaymentMethod[];
  paymentRecords: PaymentRecord[];
  renewalEvents: RenewalEvent[];
  readNotificationIds: string[];
  dismissedNotificationIds: string[];
  settings: AppSettings;
}

export const SUPPORTED_CURRENCIES: CurrencyCode[] = ['USD', 'EUR', 'EGP', 'SAR', 'GBP'];

export const BILLING_CYCLES: BillingCycle[] = [
  'Monthly',
  'Quarterly',
  'Semi-Annual',
  'Annually',
  'Biennially',
  'Custom',
];

export const REMINDER_DAY_OPTIONS = [30, 14, 7, 3, 1] as const;

export type PlatformRole = 'super_admin' | 'user';

export type WorkspaceRole = 'owner' | 'admin' | 'editor' | 'finance' | 'member' | 'viewer';

export type InvitableWorkspaceRole = Exclude<WorkspaceRole, 'owner'>;

export interface AuthUser {
  id: string;
  email: string;
  fullName: string;
  avatarUrl?: string | null;
  platformRole?: PlatformRole;
  isActive?: boolean;
  preferredLanguage: LanguageCode;
  preferredTheme: ThemeMode;
  sidebarCollapsed: boolean;
  emailVerifiedAt?: string | null;
  lastLoginAt?: string | null;
  createdAt?: string;
}

export interface WorkspaceSummary {
  id: string;
  name: string;
  slug: string;
  type: 'personal' | 'company';
  defaultCurrency: CurrencyCode;
  role: WorkspaceRole;
  archivedAt?: string | null;
}

export interface LegacyImportSummary {
  createdCategories: number;
  createdProviders: number;
  createdPaymentMethods: number;
  createdSubscriptions: number;
  createdPaymentRecords: number;
  createdRenewalEvents: number;
}

export type SmtpEncryptionMode = 'none' | 'ssl_tls' | 'starttls';

export interface SmtpSettingsDto {
  configured: boolean;
  isEnabled: boolean;
  host: string;
  port: number;
  encryption: SmtpEncryptionMode;
  username: string;
  senderName: string;
  senderEmail: string;
  hasPassword: boolean;
  updatedAt: string | null;
}

export interface SystemSetupStatus {
  installationCompleted: boolean;
  publicRegistrationEnabled: boolean;
}

export interface AdminSystemSettingsDto {
  installationCompleted: boolean;
  installationCompletedAt: string | null;
  publicRegistrationEnabled: boolean;
  smtpConfigured: boolean;
  publicAppUrlConfigured: boolean;
  updatedAt: string;
}

export interface AdminUserWorkspaceMembershipDto {
  workspaceId: string;
  workspaceName: string;
  workspaceType: 'personal' | 'company';
  role: WorkspaceRole;
  permissions: string[];
}

export interface AdminUserDto {
  id: string;
  email: string;
  fullName: string;
  avatarUrl: string | null;
  platformRole: PlatformRole;
  isActive: boolean;
  status: 'active' | 'inactive';
  emailVerifiedAt: string | null;
  lastLoginAt: string | null;
  createdAt: string;
  workspaces: AdminUserWorkspaceMembershipDto[];
}

export type InvitationLifecycleStatus = 'pending' | 'accepted' | 'expired' | 'revoked';

export interface AdminInvitationDto {
  id: string;
  email: string;
  platformRole: PlatformRole;
  workspaceId: string | null;
  workspaceName: string | null;
  workspaceRole: WorkspaceRole | null;
  permissions: string[];
  status: InvitationLifecycleStatus;
  invitedByName: string;
  invitedByEmail: string;
  expiresAt: string;
  acceptedAt: string | null;
  revokedAt: string | null;
  createdAt: string;
}

export interface InvitationPreviewDto {
  email: string;
  platformRole: PlatformRole;
  workspaceName: string | null;
  workspaceRole: WorkspaceRole | null;
  permissions: string[];
  expiresAt: string;
}

export interface AdminWorkspaceOptionDto {
  id: string;
  name: string;
  slug: string;
  type: 'personal' | 'company';
}

export interface AdminWorkspacesResponse {
  items: AdminWorkspaceOptionDto[];
  permissionModel: 'role_derived';
  rolePermissions: Record<WorkspaceRole, string[]>;
}

export interface PaginationMeta {
  page: number;
  pageSize: number;
  total: number;
  totalPages: number;
}


