import { and, desc, eq, inArray, isNull, ne } from 'drizzle-orm';
import { withWorkspaceTx, type SubVaultDb } from '../../db/index.js';
import {
  notificationDeliveries,
  notifications,
  notificationUserStates,
  subscriptions,
  workspaceNotificationChannels,
} from '../../db/schema/index.js';
import { writeAuditLog, type RequestMeta } from '../../shared/audit.js';
import { badRequest, notFound } from '../../shared/errors.js';
import { assertAuthorizedWorkspaceSmtpAccess } from './smtp.service.js';
import {
  UUID_REGEX,
  getDaysUntil,
  getTodayISO,
  toNumericString,
  type CurrencyCode,
  type WorkspaceTx,
} from '../../shared/workspaceHelpers.js';

/**
 * Computes and upserts due/overdue subscription notifications into `notifications` inside an open
 * `withWorkspaceTx` transaction using deterministic `dedupeKey`s matching the frontend ID scheme:
 * - `notif-overdue-<subId>-<nextRenewalDate>`
 * - `notif-due-<subId>-<nextRenewalDate>-<threshold>`
 */
export async function syncWorkspaceNotificationsTx(
  tx: WorkspaceTx,
  workspaceId: string,
  referenceDate = getTodayISO()
): Promise<void> {
  const subs = await tx
    .select()
    .from(subscriptions)
    .where(
      and(
        eq(subscriptions.workspaceId, workspaceId),
        isNull(subscriptions.deletedAt),
        eq(subscriptions.archived, false),
        ne(subscriptions.status, 'Cancelled')
      )
    );

  const activeDedupeKeys: string[] = [];

  for (const sub of subs) {
    const daysRemaining = getDaysUntil(sub.nextRenewalDate, referenceDate);
    const totalAmount = Number(sub.price) + Number(sub.taxAndFees);

    if (sub.status === 'Expired' || daysRemaining < 0) {
      const dedupeKey = `notif-overdue-${sub.id}-${sub.nextRenewalDate}`;
      activeDedupeKeys.push(dedupeKey);
      await tx
        .insert(notifications)
        .values({
          workspaceId,
          source: 'subscription',
          subscriptionId: sub.id,
          providerId: sub.providerId,
          dedupeKey,
          title: sub.name,
          dueDate: sub.nextRenewalDate,
          severity: 'overdue',
          amount: toNumericString(totalAmount),
          currency: sub.currency,
          autoRenewal: sub.autoRenewal,
        })
        .onConflictDoNothing({
          target: [notifications.workspaceId, notifications.dedupeKey],
        });
      continue;
    }

    const configured = [...(sub.reminderDays || [])].sort((a, b) => a - b);
    const matchedThreshold = configured.find((t) => daysRemaining <= t);
    if (matchedThreshold !== undefined) {
      const dedupeKey = `notif-due-${sub.id}-${sub.nextRenewalDate}-${matchedThreshold}`;
      activeDedupeKeys.push(dedupeKey);
      await tx
        .insert(notifications)
        .values({
          workspaceId,
          source: 'subscription',
          subscriptionId: sub.id,
          providerId: sub.providerId,
          dedupeKey,
          title: sub.name,
          dueDate: sub.nextRenewalDate,
          reminderThreshold: matchedThreshold,
          severity: daysRemaining <= 3 ? 'urgent' : 'upcoming',
          amount: toNumericString(totalAmount),
          currency: sub.currency,
          autoRenewal: sub.autoRenewal,
        })
        .onConflictDoNothing({
          target: [notifications.workspaceId, notifications.dedupeKey],
        });
    }
  }
}

export async function listWorkspaceNotifications(
  db: SubVaultDb,
  workspaceId: string,
  userId: string
) {
  return withWorkspaceTx(db, workspaceId, async (tx) => {
    await syncWorkspaceNotificationsTx(tx, workspaceId);

    const rows = await tx
      .select()
      .from(notifications)
      .where(eq(notifications.workspaceId, workspaceId))
      .orderBy(notifications.dueDate);

    if (rows.length === 0) {
      return { items: [], readNotificationIds: [], dismissedNotificationIds: [] };
    }

    const notifIds = rows.map((r) => r.id);
    const states = await tx
      .select()
      .from(notificationUserStates)
      .where(
        and(
          eq(notificationUserStates.userId, userId),
          inArray(notificationUserStates.notificationId, notifIds)
        )
      );

    const stateMap = new Map(states.map((s) => [s.notificationId, s]));
    const today = getTodayISO();

    const readNotificationIds: string[] = [];
    const dismissedNotificationIds: string[] = [];

    const items = rows.map((row) => {
      const st = stateMap.get(row.id);
      const isRead = Boolean(st?.readAt);
      const isDismissed = Boolean(st?.dismissedAt);
      if (isRead) readNotificationIds.push(row.dedupeKey);
      if (isDismissed) dismissedNotificationIds.push(row.dedupeKey);

      return {
        id: row.dedupeKey,
        recordId: row.id,
        subscriptionId: row.subscriptionId ?? '',
        subscriptionName: row.title,
        providerId: row.providerId ?? '',
        dueDate: row.dueDate,
        daysRemaining: getDaysUntil(row.dueDate, today),
        amount: row.amount !== null ? Number(row.amount) : 0,
        currency: (row.currency as CurrencyCode | null) ?? 'USD',
        severity: row.severity,
        reminderThreshold: row.reminderThreshold ?? undefined,
        autoRenewal: row.autoRenewal,
        isRead,
        isDismissed,
      };
    });

    return {
      items: items.filter((i) => !i.isDismissed).sort((a, b) => a.daysRemaining - b.daysRemaining),
      readNotificationIds,
      dismissedNotificationIds,
    };
  });
}

async function resolveNotificationRow(
  tx: WorkspaceTx,
  workspaceId: string,
  idOrDedupeKey: string
) {
  const cond = UUID_REGEX.test(idOrDedupeKey)
    ? eq(notifications.id, idOrDedupeKey)
    : eq(notifications.dedupeKey, idOrDedupeKey);

  const [found] = await tx
    .select()
    .from(notifications)
    .where(and(eq(notifications.workspaceId, workspaceId), cond))
    .limit(1);

  if (!found) {
    throw notFound('NOTIFICATION_NOT_FOUND', 'Notification not found.');
  }
  return found;
}

export async function markNotificationRead(
  db: SubVaultDb,
  workspaceId: string,
  userId: string,
  idOrDedupeKey: string
) {
  return withWorkspaceTx(db, workspaceId, async (tx) => {
    await syncWorkspaceNotificationsTx(tx, workspaceId);
    const notif = await resolveNotificationRow(tx, workspaceId, idOrDedupeKey);
    const now = new Date();

    await tx
      .insert(notificationUserStates)
      .values({
        notificationId: notif.id,
        userId,
        readAt: now,
      })
      .onConflictDoUpdate({
        target: [notificationUserStates.notificationId, notificationUserStates.userId],
        set: { readAt: now },
      });

    return { ok: true, id: notif.dedupeKey };
  });
}

export async function markAllNotificationsRead(
  db: SubVaultDb,
  workspaceId: string,
  userId: string
) {
  return withWorkspaceTx(db, workspaceId, async (tx) => {
    await syncWorkspaceNotificationsTx(tx, workspaceId);
    const rows = await tx
      .select({ id: notifications.id })
      .from(notifications)
      .where(eq(notifications.workspaceId, workspaceId));

    const now = new Date();
    for (const r of rows) {
      await tx
        .insert(notificationUserStates)
        .values({ notificationId: r.id, userId, readAt: now })
        .onConflictDoUpdate({
          target: [notificationUserStates.notificationId, notificationUserStates.userId],
          set: { readAt: now },
        });
    }

    return { ok: true, count: rows.length };
  });
}

export async function dismissNotification(
  db: SubVaultDb,
  workspaceId: string,
  userId: string,
  idOrDedupeKey: string
) {
  return withWorkspaceTx(db, workspaceId, async (tx) => {
    await syncWorkspaceNotificationsTx(tx, workspaceId);
    const notif = await resolveNotificationRow(tx, workspaceId, idOrDedupeKey);
    const now = new Date();

    await tx
      .insert(notificationUserStates)
      .values({
        notificationId: notif.id,
        userId,
        dismissedAt: now,
        readAt: now,
      })
      .onConflictDoUpdate({
        target: [notificationUserStates.notificationId, notificationUserStates.userId],
        set: { dismissedAt: now, readAt: now },
      });

    return { ok: true, id: notif.dedupeKey };
  });
}

export interface NotificationChannelSummaryDto {
  id: string;
  workspaceId: string;
  channelType: 'in_app' | 'email' | 'telegram';
  displayName: string;
  isEnabled: boolean;
  configured: boolean;
  createdAt: string;
  updatedAt: string;
}

function toSafeChannelSummary(
  row: typeof workspaceNotificationChannels.$inferSelect
): NotificationChannelSummaryDto {
  const routing = (row.routingConfig ?? {}) as Record<string, unknown>;
  const configured =
    row.channelType === 'email'
      ? Boolean(
          typeof routing.host === 'string' &&
            routing.host.trim().length > 0 &&
            typeof routing.senderEmail === 'string' &&
            routing.senderEmail.trim().length > 0
        )
      : true;

  return {
    id: row.id,
    workspaceId: row.workspaceId,
    channelType: row.channelType,
    displayName: row.displayName,
    isEnabled: row.isEnabled,
    configured,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export async function listNotificationChannels(
  db: SubVaultDb,
  workspaceId: string,
  actorUserId: string
): Promise<NotificationChannelSummaryDto[]> {
  await assertAuthorizedWorkspaceSmtpAccess(db, workspaceId, actorUserId, {
    requireManagePermission: false,
  });

  return withWorkspaceTx(db, workspaceId, async (tx) => {
    const rows = await tx
      .select()
      .from(workspaceNotificationChannels)
      .where(eq(workspaceNotificationChannels.workspaceId, workspaceId));

    return rows.map(toSafeChannelSummary);
  });
}

export async function createNotificationChannel(
  db: SubVaultDb,
  workspaceId: string,
  actorUserId: string,
  input: {
    channelType: 'in_app' | 'email' | 'telegram';
    displayName: string;
    isEnabled?: boolean;
    routingConfig?: Record<string, unknown>;
  },
  meta: RequestMeta
): Promise<NotificationChannelSummaryDto> {
  await assertAuthorizedWorkspaceSmtpAccess(db, workspaceId, actorUserId, {
    requireManagePermission: true,
  });

  if (input.channelType === 'email') {
    throw badRequest(
      'EMAIL_CHANNEL_MANAGED_BY_SMTP_SETTINGS',
      'Email/SMTP channels must be configured exclusively through the workspace SMTP settings endpoint.'
    );
  }

  return withWorkspaceTx(db, workspaceId, async (tx) => {
    const [created] = await tx
      .insert(workspaceNotificationChannels)
      .values({
        workspaceId,
        channelType: input.channelType,
        displayName: input.displayName.trim(),
        isEnabled: Boolean(input.isEnabled),
        routingConfig: input.routingConfig ?? {},
      })
      .returning();

    await writeAuditLog(tx, {
      workspaceId,
      actorUserId,
      action: 'notification_channel.created',
      entityType: 'notification_channel',
      entityId: created!.id,
      afterState: { channelType: created!.channelType, displayName: created!.displayName },
      ...meta,
    });

    return toSafeChannelSummary(created!);
  });
}

export async function listNotificationDeliveries(db: SubVaultDb, workspaceId: string) {
  return withWorkspaceTx(db, workspaceId, async (tx) => {
    return tx
      .select()
      .from(notificationDeliveries)
      .where(eq(notificationDeliveries.workspaceId, workspaceId))
      .orderBy(desc(notificationDeliveries.createdAt))
      .limit(100);
  });
}
