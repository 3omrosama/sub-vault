import { pgEnum } from 'drizzle-orm/pg-core';

export const currencyCodeEnum = pgEnum('currency_code', ['USD', 'EUR', 'EGP', 'SAR', 'GBP']);

export const billingCycleEnum = pgEnum('billing_cycle', [
  'Monthly',
  'Quarterly',
  'Semi-Annual',
  'Annually',
  'Biennially',
  'Custom',
]);

export const subscriptionStatusEnum = pgEnum('subscription_status', [
  'Active',
  'Pending',
  'Expired',
  'Cancelled',
]);

export const subscriptionOwnerScopeEnum = pgEnum('subscription_owner_scope', [
  'Personal',
  'Company',
]);

export const paymentMethodTypeEnum = pgEnum('payment_method_type', [
  'Credit Card',
  'Debit Card',
  'PayPal',
  'Bank Transfer',
  'Other',
]);

export const paymentRecordStatusEnum = pgEnum('payment_record_status', [
  'Paid',
  'Refunded',
  'Failed',
  'Voided',
]);

export const obligationTypeEnum = pgEnum('obligation_type', [
  'renewal_due',
  'overdue_renewal',
  'unpaid_invoice',
  'contract_commitment',
]);

export const obligationStatusEnum = pgEnum('obligation_status', [
  'open',
  'partially_paid',
  'overdue',
  'settled',
  'waived',
  'cancelled',
]);

export const renewalEventTypeEnum = pgEnum('renewal_event_type', [
  'Renewed',
  'Manual Adjustment',
  'Cancelled',
  'Expired',
  'Created',
  'Reactivated',
]);

export const assetTypeEnum = pgEnum('asset_type', [
  'domain',
  'server',
  'ssl_certificate',
  'other',
]);

export const assetStatusEnum = pgEnum('asset_status', [
  'active',
  'expiring_soon',
  'expired',
  'decommissioned',
]);

export const ipAssignmentTypeEnum = pgEnum('ip_assignment_type', [
  'public_static',
  'private',
  'floating',
  'elastic',
  'failover',
  'vpn',
]);

export const assetLifecycleEventTypeEnum = pgEnum('asset_lifecycle_event_type', [
  'created',
  'renewed',
  'transferred',
  'ssl_reissued',
  'ip_assigned',
  'ip_released',
  'specs_updated',
  'expired',
  'decommissioned',
  'subscription_linked',
  'subscription_unlinked',
]);

export const secretTypeEnum = pgEnum('secret_type', [
  'provider_login',
  'api_key',
  'ssh_key',
  'database_credential',
  'license_key',
  'other',
]);

export const secretAccessActionEnum = pgEnum('secret_access_action', [
  'created',
  'revealed',
  'rotated',
  'metadata_updated',
  'deleted',
  'shredded',
]);

export const notificationSourceEnum = pgEnum('notification_source', [
  'subscription',
  'asset',
  'obligation',
]);

export const notificationSeverityEnum = pgEnum('notification_severity', [
  'overdue',
  'urgent',
  'upcoming',
]);

export const notificationChannelTypeEnum = pgEnum('notification_channel_type', [
  'in_app',
  'email',
  'telegram',
]);

export const notificationDeliveryStatusEnum = pgEnum('notification_delivery_status', [
  'pending',
  'sending',
  'delivered',
  'failed',
  'dead_letter',
]);

export const workspaceTypeEnum = pgEnum('workspace_type', ['personal', 'company']);

export const workspaceRoleEnum = pgEnum('workspace_role', [
  'owner',
  'admin',
  'editor',
  'finance',
  'member',
  'viewer',
]);
