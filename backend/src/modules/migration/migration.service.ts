import crypto from 'node:crypto';
import { and, asc, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { withWorkspaceTx, type SubVaultDb } from '../../db/index.js';
import {
  categories,
  invoiceAttachments,
  migrationImports,
  notifications,
  notificationUserStates,
  paymentMethods,
  paymentRecords,
  providers,
  renewalEvents,
  subscriptions,
  users,
  workspaces,
  workspaceSettings,
} from '../../db/schema/index.js';
import { writeAuditLog, type RequestMeta } from '../../shared/audit.js';
import { badRequest, conflict } from '../../shared/errors.js';
import { containsSensitivePaymentData } from '../../shared/paymentSafety.js';
import type { ObjectStorageDriver } from '../../shared/storage.js';
import {
  getCurrentWorkspaceRatesPerUsd,
  getTodayISO,
  resolveHistoricalFxSnapshot,
  syncSubscriptionExpectedExpenses,
  toNumericString,
  updateWorkspaceFxRates,
  type BillingCycle,
  type CurrencyCode,
} from '../../shared/workspaceHelpers.js';
import {
  serializeCategory,
  serializePaymentMethod,
  serializeProvider,
} from '../catalog/catalog.service.js';
import { syncWorkspaceNotificationsTx } from '../notifications/notifications.service.js';
import {
  serializePaymentRecord,
  serializeRenewalEvent,
  serializeSubscription,
} from '../subscriptions/subscriptions.service.js';

export interface LegacySubVaultBackup {
  schemaVersion?: number;
  subscriptions: Array<{
    id: string;
    name: string;
    categoryId: string;
    providerId: string;
    providerWebsite?: string;
    description?: string;
    status?: 'Active' | 'Pending' | 'Expired' | 'Cancelled';
    accountEmail?: string;
    accountUsername?: string;
    price: number;
    currency: CurrencyCode;
    billingCycle: BillingCycle;
    customCycleDays?: number;
    purchaseDate: string;
    startDate: string;
    lastPaymentDate?: string;
    nextRenewalDate: string;
    expirationDate: string;
    autoRenewal?: boolean;
    taxAndFees?: number;
    paymentMethodId?: string;
    invoiceNumber?: string;
    invoiceAttachment?: {
      fileName: string;
      mimeType: string;
      sizeBytes?: number;
      dataUrl?: string;
    };
    notes?: string;
    relatedAsset?: string;
    internalReference?: string;
    owner?: 'Personal' | 'Company';
    reminderDays?: number[];
    archived?: boolean;
  }>;
  providers: Array<{
    id: string;
    name: string;
    logoText: string;
    logoColor: string;
    logoUrl?: string;
    website?: string;
    supportContact?: string;
    categoryId?: string;
    notes?: string;
  }>;
  categories?: Array<{
    id: string;
    name: string;
    nameAr?: string;
    description?: string;
    color: string;
    icon: string;
    isDefault?: boolean;
  }>;
  paymentMethods?: Array<{
    id: string;
    name: string;
    type: 'Credit Card' | 'Debit Card' | 'PayPal' | 'Bank Transfer' | 'Other';
    reference: string;
    currency: CurrencyCode;
    expiryHint?: string;
    notes?: string;
    isDefault?: boolean;
  }>;
  paymentRecords?: Array<{
    id: string;
    subscriptionId: string;
    subscriptionName: string;
    providerId?: string;
    categoryId?: string;
    paymentMethodId?: string;
    amount: number;
    taxAndFees?: number;
    currency: CurrencyCode;
    paidDate: string;
    periodStart: string;
    periodEnd: string;
    invoiceNumber?: string;
    status?: 'Paid' | 'Refunded' | 'Failed';
    notes?: string;
  }>;
  renewalEvents?: Array<{
    id: string;
    subscriptionId: string;
    subscriptionName: string;
    eventDate: string;
    type: 'Renewed' | 'Manual Adjustment' | 'Cancelled' | 'Expired' | 'Created' | 'Reactivated';
    previousRenewalDate?: string;
    newRenewalDate?: string;
    amount?: number;
    currency?: CurrencyCode;
    notes?: string;
  }>;
  readNotificationIds?: string[];
  dismissedNotificationIds?: string[];
  settings?: {
    language?: 'en' | 'ar';
    theme?: 'dark' | 'light';
    defaultCurrency?: CurrencyCode;
    workspaceName?: string;
    defaultReminderDays?: number[];
    sidebarCollapsed?: boolean;
    exchangeRates?: {
      enabled?: boolean;
      baseCurrency?: CurrencyCode;
      ratesPerUSD?: Partial<Record<CurrencyCode, number>>;
    };
  };
}

export async function getWorkspaceFullState(
  db: SubVaultDb,
  workspaceId: string,
  userId: string
) {
  return withWorkspaceTx(db, workspaceId, async (tx) => {
    await syncWorkspaceNotificationsTx(tx, workspaceId);

    const [
      [ws],
      [wsSet],
      [usr],
      catRows,
      provRows,
      pmRows,
      subRows,
      attRows,
      payRows,
      revRows,
      notifRows,
    ] = await Promise.all([
      tx.select().from(workspaces).where(eq(workspaces.id, workspaceId)).limit(1),
      tx.select().from(workspaceSettings).where(eq(workspaceSettings.workspaceId, workspaceId)).limit(1),
      tx.select().from(users).where(eq(users.id, userId)).limit(1),
      tx
        .select()
        .from(categories)
        .where(eq(categories.workspaceId, workspaceId))
        .orderBy(desc(categories.isDefault), asc(categories.name)),
      tx
        .select()
        .from(providers)
        .where(and(eq(providers.workspaceId, workspaceId), isNull(providers.deletedAt)))
        .orderBy(asc(providers.name)),
      tx
        .select()
        .from(paymentMethods)
        .where(and(eq(paymentMethods.workspaceId, workspaceId), isNull(paymentMethods.deletedAt)))
        .orderBy(desc(paymentMethods.isDefault), asc(paymentMethods.name)),
      tx
        .select()
        .from(subscriptions)
        .where(and(eq(subscriptions.workspaceId, workspaceId), isNull(subscriptions.deletedAt)))
        .orderBy(asc(subscriptions.nextRenewalDate), desc(subscriptions.createdAt)),
      tx
        .select()
        .from(invoiceAttachments)
        .where(eq(invoiceAttachments.workspaceId, workspaceId))
        .orderBy(desc(invoiceAttachments.uploadedAt)),
      tx
        .select()
        .from(paymentRecords)
        .where(eq(paymentRecords.workspaceId, workspaceId))
        .orderBy(desc(paymentRecords.paidDate), desc(paymentRecords.createdAt)),
      tx
        .select()
        .from(renewalEvents)
        .where(eq(renewalEvents.workspaceId, workspaceId))
        .orderBy(desc(renewalEvents.eventDate), desc(renewalEvents.createdAt)),
      tx
        .select()
        .from(notifications)
        .where(eq(notifications.workspaceId, workspaceId)),
    ]);

    const ratesPerUSD = await getCurrentWorkspaceRatesPerUsd(tx, workspaceId);

    const latestAttBySub = new Map<string, typeof invoiceAttachments.$inferSelect>();
    for (const att of attRows) {
      if (att.subscriptionId && !latestAttBySub.has(att.subscriptionId)) {
        latestAttBySub.set(att.subscriptionId, att);
      }
    }

    let readNotificationIds: string[] = [];
    let dismissedNotificationIds: string[] = [];

    if (notifRows.length > 0) {
      const notifIds = notifRows.map((n) => n.id);
      const states = await tx
        .select()
        .from(notificationUserStates)
        .where(
          and(
            eq(notificationUserStates.userId, userId),
            inArray(notificationUserStates.notificationId, notifIds)
          )
        );
      const keyById = new Map(notifRows.map((n) => [n.id, n.dedupeKey]));
      readNotificationIds = states
        .filter((s) => Boolean(s.readAt))
        .map((s) => keyById.get(s.notificationId)!)
        .filter(Boolean);
      dismissedNotificationIds = states
        .filter((s) => Boolean(s.dismissedAt))
        .map((s) => keyById.get(s.notificationId)!)
        .filter(Boolean);
    }

    return {
      schemaVersion: 1,
      categories: catRows.map(serializeCategory),
      providers: provRows.map(serializeProvider),
      paymentMethods: pmRows.map(serializePaymentMethod),
      subscriptions: subRows.map((s) =>
        serializeSubscription(s, workspaceId, latestAttBySub.get(s.id))
      ),
      paymentRecords: payRows.map(serializePaymentRecord),
      renewalEvents: revRows.map(serializeRenewalEvent),
      readNotificationIds,
      dismissedNotificationIds,
      settings: {
        language: (usr?.preferredLanguage as 'en' | 'ar') ?? 'en',
        theme: (usr?.preferredTheme as 'dark' | 'light') ?? 'dark',
        defaultCurrency: (wsSet?.defaultCurrency as CurrencyCode) ?? 'USD',
        workspaceName: ws?.name ?? 'SubVault Workspace',
        defaultReminderDays: wsSet?.defaultReminderDays ?? [30, 14, 7, 3, 1],
        exchangeRates: {
          enabled: wsSet?.exchangeRatesEnabled ?? false,
          baseCurrency: (wsSet?.exchangeBaseCurrency as CurrencyCode) ?? 'USD',
          ratesPerUSD,
          lastUpdated: wsSet?.exchangeRatesUpdatedAt
            ? wsSet.exchangeRatesUpdatedAt.toISOString().slice(0, 10)
            : getTodayISO(),
        },
        sidebarCollapsed: usr?.sidebarCollapsed ?? false,
      },
    };
  });
}

function remapNotificationDedupeKey(key: string, subIdMap: Map<string, string>): string {
  for (const [oldId, newId] of subIdMap.entries()) {
    if (key.includes(oldId)) {
      return key.replace(oldId, newId);
    }
  }
  return key;
}

export async function importWorkspaceBackup(
  db: SubVaultDb,
  storage: ObjectStorageDriver,
  workspaceId: string,
  actorUserId: string,
  payload: LegacySubVaultBackup,
  options: { allowDuplicatePayload?: boolean },
  meta: RequestMeta
) {
  const payloadSha256 = crypto
    .createHash('sha256')
    .update(JSON.stringify(payload), 'utf8')
    .digest('hex');

  const uploadedKeys: string[] = [];

  try {
    return await withWorkspaceTx(db, workspaceId, async (tx) => {
      if (!options.allowDuplicatePayload) {
        const [prior] = await tx
          .select({ id: migrationImports.id, committedAt: migrationImports.committedAt })
          .from(migrationImports)
          .where(
            and(
              eq(migrationImports.workspaceId, workspaceId),
              eq(migrationImports.payloadSha256, payloadSha256),
              eq(migrationImports.status, 'committed')
            )
          )
          .limit(1);

        if (prior) {
          throw conflict(
            'MIGRATION_ALREADY_IMPORTED',
            'This exact SubVault backup payload has already been imported into this workspace.'
          );
        }
      }

      // 1. Settings & FX Rates (apply first so imported paymentRecords capture configured FX context)
      if (payload.settings) {
        const s = payload.settings;
        if (s.workspaceName && s.workspaceName.trim().length >= 2) {
          await tx
            .update(workspaces)
            .set({ name: s.workspaceName.trim().slice(0, 120) })
            .where(eq(workspaces.id, workspaceId));
        }

        await tx
          .insert(workspaceSettings)
          .values({
            workspaceId,
            defaultCurrency: s.defaultCurrency ?? 'USD',
            defaultReminderDays:
              s.defaultReminderDays && s.defaultReminderDays.length > 0
                ? s.defaultReminderDays
                : [30, 14, 7, 3, 1],
            exchangeRatesEnabled: s.exchangeRates?.enabled ?? false,
            exchangeBaseCurrency: s.exchangeRates?.baseCurrency ?? 'USD',
            exchangeRatesUpdatedAt: s.exchangeRates?.ratesPerUSD ? new Date() : null,
            updatedBy: actorUserId,
          })
          .onConflictDoUpdate({
            target: workspaceSettings.workspaceId,
            set: {
              ...(s.defaultCurrency ? { defaultCurrency: s.defaultCurrency } : {}),
              ...(s.defaultReminderDays && s.defaultReminderDays.length > 0
                ? { defaultReminderDays: s.defaultReminderDays }
                : {}),
              ...(s.exchangeRates?.enabled !== undefined
                ? { exchangeRatesEnabled: s.exchangeRates.enabled }
                : {}),
              ...(s.exchangeRates?.baseCurrency
                ? { exchangeBaseCurrency: s.exchangeRates.baseCurrency }
                : {}),
              ...(s.exchangeRates?.ratesPerUSD ? { exchangeRatesUpdatedAt: new Date() } : {}),
              updatedBy: actorUserId,
            },
          });

        if (s.exchangeRates?.ratesPerUSD) {
          await updateWorkspaceFxRates(
            tx,
            workspaceId,
            s.exchangeRates.ratesPerUSD,
            actorUserId,
            'import'
          );
        }

        if (s.language || s.theme || s.sidebarCollapsed !== undefined) {
          await tx
            .update(users)
            .set({
              ...(s.language ? { preferredLanguage: s.language } : {}),
              ...(s.theme ? { preferredTheme: s.theme } : {}),
              ...(s.sidebarCollapsed !== undefined
                ? { sidebarCollapsed: s.sidebarCollapsed }
                : {}),
            })
            .where(eq(users.id, actorUserId));
        }
      }

      // 2. Categories
      const existingCats = await tx
        .select()
        .from(categories)
        .where(eq(categories.workspaceId, workspaceId));
      const catIdMap = new Map<string, string>();
      const catBySlug = new Map(existingCats.filter((c) => c.slug).map((c) => [c.slug!, c.id]));
      const catByLowerName = new Map(existingCats.map((c) => [c.name.toLowerCase(), c.id]));
      const fallbackCatId = catBySlug.get('cat_other') ?? existingCats[0]?.id;

      for (const existing of existingCats) {
        catIdMap.set(existing.id, existing.id);
        if (existing.slug) catIdMap.set(existing.slug, existing.id);
      }

      let createdCategories = 0;
      for (const c of payload.categories ?? []) {
        const matched =
          catBySlug.get(c.id) ??
          catIdMap.get(c.id) ??
          catByLowerName.get(c.name.trim().toLowerCase());
        if (matched) {
          catIdMap.set(c.id, matched);
          continue;
        }
        const [inserted] = await tx
          .insert(categories)
          .values({
            workspaceId,
            name: c.name.trim().slice(0, 100),
            nameAr: c.nameAr?.trim().slice(0, 100) ?? '',
            description: c.description?.trim() ?? '',
            color: c.color.trim().slice(0, 16) || '#8B5CF6',
            icon: c.icon.trim().slice(0, 40) || 'Layers',
            isDefault: false,
          })
          .returning();
        catIdMap.set(c.id, inserted!.id);
        catByLowerName.set(inserted!.name.toLowerCase(), inserted!.id);
        createdCategories += 1;
      }

      // 3. Providers
      const existingProvs = await tx
        .select()
        .from(providers)
        .where(and(eq(providers.workspaceId, workspaceId), isNull(providers.deletedAt)));
      const provIdMap = new Map<string, string>();
      const provByLowerName = new Map(existingProvs.map((p) => [p.name.toLowerCase(), p.id]));
      for (const ep of existingProvs) {
        provIdMap.set(ep.id, ep.id);
      }

      let createdProviders = 0;
      for (const p of payload.providers ?? []) {
        const matched = provIdMap.get(p.id) ?? provByLowerName.get(p.name.trim().toLowerCase());
        if (matched) {
          provIdMap.set(p.id, matched);
          continue;
        }
        const defaultCategoryId =
          (p.categoryId ? catIdMap.get(p.categoryId) : undefined) ?? fallbackCatId ?? null;
        const [inserted] = await tx
          .insert(providers)
          .values({
            workspaceId,
            name: p.name.trim().slice(0, 140),
            logoText: (p.logoText || p.name.slice(0, 2).toUpperCase()).trim().slice(0, 16),
            logoColor: p.logoColor?.trim().slice(0, 16) || '#7C3AED',
            logoUrl: p.logoUrl?.trim() || null,
            website: p.website?.trim() ?? '',
            supportContact: p.supportContact?.trim() ?? '',
            defaultCategoryId,
            notes: p.notes?.trim() ?? '',
          })
          .returning();
        provIdMap.set(p.id, inserted!.id);
        provByLowerName.set(inserted!.name.toLowerCase(), inserted!.id);
        createdProviders += 1;
      }

      // 4. Payment Methods
      const existingPms = await tx
        .select()
        .from(paymentMethods)
        .where(and(eq(paymentMethods.workspaceId, workspaceId), isNull(paymentMethods.deletedAt)));
      const pmIdMap = new Map<string, string>();
      let hasDefaultPm = existingPms.some((pm) => pm.isDefault);
      const pmByNameRef = new Map(
        existingPms.map((pm) => [`${pm.name.toLowerCase()}::${pm.reference.toLowerCase()}`, pm.id])
      );
      for (const pm of existingPms) {
        pmIdMap.set(pm.id, pm.id);
      }

      let createdPms = 0;
      for (const pm of payload.paymentMethods ?? []) {
        if (
          containsSensitivePaymentData(pm.name) ||
          containsSensitivePaymentData(pm.reference) ||
          containsSensitivePaymentData(pm.notes || '')
        ) {
          throw badRequest(
            'PCI_SENSITIVE_DATA_REJECTED',
            `Payment method "${pm.name}" contains a full card number or CVV and cannot be imported.`
          );
        }
        const key = `${pm.name.trim().toLowerCase()}::${pm.reference.trim().toLowerCase()}`;
        const matched = pmIdMap.get(pm.id) ?? pmByNameRef.get(key);
        if (matched) {
          pmIdMap.set(pm.id, matched);
          continue;
        }
        const shouldBeDefault = Boolean(pm.isDefault) && !hasDefaultPm;
        if (shouldBeDefault) hasDefaultPm = true;

        const [inserted] = await tx
          .insert(paymentMethods)
          .values({
            workspaceId,
            name: pm.name.trim().slice(0, 120),
            type: pm.type,
            reference: pm.reference.trim().slice(0, 120),
            currency: pm.currency,
            expiryHint: pm.expiryHint?.trim().slice(0, 16) || null,
            notes: pm.notes?.trim() ?? '',
            isDefault: shouldBeDefault,
          })
          .returning();
        pmIdMap.set(pm.id, inserted!.id);
        pmByNameRef.set(key, inserted!.id);
        createdPms += 1;
      }

      // 5. Subscriptions
      const subIdMap = new Map<string, string>();
      const subNameById = new Map<string, string>();
      let createdSubs = 0;

      for (const sub of payload.subscriptions ?? []) {
        const mappedCatId = catIdMap.get(sub.categoryId) ?? fallbackCatId;
        if (!mappedCatId) {
          throw badRequest('MISSING_CATEGORY', `Could not resolve category for subscription ${sub.name}`);
        }

        let mappedProvId = provIdMap.get(sub.providerId);
        if (!mappedProvId) {
          const [autoProv] = await tx
            .insert(providers)
            .values({
              workspaceId,
              name: `Imported Provider (${sub.providerId})`.slice(0, 140),
              logoText: 'PR',
              logoColor: '#7C3AED',
              defaultCategoryId: mappedCatId,
            })
            .returning();
          mappedProvId = autoProv!.id;
          provIdMap.set(sub.providerId, mappedProvId);
        }

        const mappedPmId = sub.paymentMethodId ? pmIdMap.get(sub.paymentMethodId) ?? null : null;
        const customCycleDays =
          sub.billingCycle === 'Custom' ? Math.max(1, Number(sub.customCycleDays) || 30) : null;

        const [insertedSub] = await tx
          .insert(subscriptions)
          .values({
            workspaceId,
            ownerUserId: actorUserId,
            ownerScope: sub.owner ?? 'Company',
            name: sub.name.trim().slice(0, 180),
            categoryId: mappedCatId,
            providerId: mappedProvId,
            paymentMethodId: mappedPmId,
            providerWebsite: sub.providerWebsite?.trim() ?? '',
            description: sub.description?.trim() ?? '',
            status: sub.status ?? 'Active',
            accountEmail: sub.accountEmail?.trim() ?? '',
            accountUsername: sub.accountUsername?.trim() || null,
            price: toNumericString(Math.max(0, Number(sub.price) || 0)),
            taxAndFees: toNumericString(Math.max(0, Number(sub.taxAndFees) || 0)),
            currency: sub.currency,
            billingCycle: sub.billingCycle,
            customCycleDays,
            purchaseDate: sub.purchaseDate,
            startDate: sub.startDate,
            lastPaymentDate: sub.lastPaymentDate?.trim() || null,
            nextRenewalDate: sub.nextRenewalDate,
            expirationDate: sub.expirationDate || sub.nextRenewalDate,
            autoRenewal: sub.autoRenewal ?? true,
            invoiceNumber: sub.invoiceNumber?.trim().slice(0, 100) ?? '',
            notes: sub.notes?.trim() ?? '',
            relatedAsset: sub.relatedAsset?.trim().slice(0, 255) ?? '',
            internalReference: sub.internalReference?.trim().slice(0, 120) ?? '',
            reminderDays:
              sub.reminderDays && sub.reminderDays.length > 0
                ? sub.reminderDays
                : [30, 14, 7, 3, 1],
            archived: Boolean(sub.archived),
            createdBy: actorUserId,
            updatedBy: actorUserId,
          })
          .returning();

        subIdMap.set(sub.id, insertedSub!.id);
        subNameById.set(insertedSub!.id, insertedSub!.name);
        await syncSubscriptionExpectedExpenses(tx, insertedSub!);
        createdSubs += 1;

        if (sub.invoiceAttachment?.dataUrl) {
          const match = /^data:([^;,]+);base64,([A-Za-z0-9+/=\r\n]+)$/.exec(
            sub.invoiceAttachment.dataUrl.trim()
          );
          if (match) {
            const mimeType = match[1]!.toLowerCase();
            if (
              ['application/pdf', 'image/png', 'image/jpeg', 'image/webp'].includes(mimeType)
            ) {
              const buf = Buffer.from(match[2]!.replace(/\s+/g, ''), 'base64');
              if (buf.length > 0 && buf.length <= 10 * 1024 * 1024) {
                const storageKey = `${workspaceId}/subscriptions/${insertedSub!.id}/${crypto.randomUUID()}-imported`;
                const checksum = crypto.createHash('sha256').update(buf).digest('hex');
                await storage.putObject(storageKey, buf, mimeType);
                uploadedKeys.push(storageKey);
                await tx.insert(invoiceAttachments).values({
                  workspaceId,
                  subscriptionId: insertedSub!.id,
                  fileName: sub.invoiceAttachment.fileName.slice(0, 255),
                  mimeType,
                  sizeBytes: buf.length,
                  storageKey,
                  sha256Checksum: checksum,
                  uploadedBy: actorUserId,
                });
              }
            }
          }
        }
      }

      // 6. Payment Records (preserve original currencies + compute historical FX snapshot)
      let createdPayments = 0;
      for (const rec of payload.paymentRecords ?? []) {
        const mappedSubId = subIdMap.get(rec.subscriptionId) ?? null;
        const mappedProvId = rec.providerId ? provIdMap.get(rec.providerId) ?? null : null;
        const mappedCatId = rec.categoryId ? catIdMap.get(rec.categoryId) ?? null : null;
        const mappedPmId = rec.paymentMethodId ? pmIdMap.get(rec.paymentMethodId) ?? null : null;

        const amount = Math.max(0, Number(rec.amount) || 0);
        const tax = Math.max(0, Number(rec.taxAndFees) || 0);
        const total = Number((amount + tax).toFixed(2));
        const fxSnap = await resolveHistoricalFxSnapshot(
          tx,
          workspaceId,
          rec.currency,
          rec.paidDate,
          total
        );

        await tx.insert(paymentRecords).values({
          workspaceId,
          subscriptionId: mappedSubId,
          subscriptionNameSnapshot: (
            (mappedSubId ? subNameById.get(mappedSubId) : undefined) ?? rec.subscriptionName
          ).slice(0, 180),
          providerId: mappedProvId,
          categoryId: mappedCatId,
          paymentMethodId: mappedPmId,
          amount: toNumericString(amount),
          taxAndFees: toNumericString(tax),
          currency: rec.currency,
          fxBaseCurrencySnapshot: fxSnap.fxBaseCurrencySnapshot,
          fxRateToBaseSnapshot: fxSnap.fxRateToBaseSnapshot,
          fxRateEffectiveDate: fxSnap.fxRateEffectiveDate,
          baseAmountSnapshot: fxSnap.baseAmountSnapshot,
          paidDate: rec.paidDate,
          periodStart: rec.periodStart || rec.paidDate,
          periodEnd:
            rec.periodEnd && rec.periodEnd >= (rec.periodStart || rec.paidDate)
              ? rec.periodEnd
              : rec.paidDate,
          invoiceNumber: rec.invoiceNumber?.trim().slice(0, 100) ?? '',
          status: rec.status ?? 'Paid',
          notes: rec.notes?.trim() ?? '',
          recordedBy: actorUserId,
        });
        createdPayments += 1;
      }

      // 7. Renewal Events
      let createdEvents = 0;
      for (const ev of payload.renewalEvents ?? []) {
        const mappedSubId = subIdMap.get(ev.subscriptionId);
        if (!mappedSubId) continue;

        await tx.insert(renewalEvents).values({
          workspaceId,
          subscriptionId: mappedSubId,
          subscriptionNameSnapshot: (
            subNameById.get(mappedSubId) ?? ev.subscriptionName
          ).slice(0, 180),
          eventDate: ev.eventDate,
          type: ev.type,
          previousRenewalDate: ev.previousRenewalDate ?? null,
          newRenewalDate: ev.newRenewalDate ?? null,
          amount: ev.amount !== undefined ? toNumericString(Math.max(0, Number(ev.amount) || 0)) : null,
          currency: ev.currency ?? null,
          notes: ev.notes?.trim() ?? '',
          actorUserId,
        });
        createdEvents += 1;
      }

      // 8. Sync notifications and preserve read/dismiss states
      await syncWorkspaceNotificationsTx(tx, workspaceId);
      if (
        (payload.readNotificationIds && payload.readNotificationIds.length > 0) ||
        (payload.dismissedNotificationIds && payload.dismissedNotificationIds.length > 0)
      ) {
        const notifRows = await tx
          .select()
          .from(notifications)
          .where(eq(notifications.workspaceId, workspaceId));
        const notifByKey = new Map(notifRows.map((n) => [n.dedupeKey, n.id]));
        const now = new Date();

        for (const oldKey of payload.readNotificationIds ?? []) {
          const remapped = remapNotificationDedupeKey(oldKey, subIdMap);
          const notifId = notifByKey.get(remapped) ?? notifByKey.get(oldKey);
          if (notifId) {
            await tx
              .insert(notificationUserStates)
              .values({ notificationId: notifId, userId: actorUserId, readAt: now })
              .onConflictDoUpdate({
                target: [notificationUserStates.notificationId, notificationUserStates.userId],
                set: { readAt: now },
              });
          }
        }
        for (const oldKey of payload.dismissedNotificationIds ?? []) {
          const remapped = remapNotificationDedupeKey(oldKey, subIdMap);
          const notifId = notifByKey.get(remapped) ?? notifByKey.get(oldKey);
          if (notifId) {
            await tx
              .insert(notificationUserStates)
              .values({
                notificationId: notifId,
                userId: actorUserId,
                readAt: now,
                dismissedAt: now,
              })
              .onConflictDoUpdate({
                target: [notificationUserStates.notificationId, notificationUserStates.userId],
                set: { readAt: now, dismissedAt: now },
              });
          }
        }
      }

      const summary = {
        createdCategories,
        createdProviders,
        createdPaymentMethods: createdPms,
        createdSubscriptions: createdSubs,
        createdPaymentRecords: createdPayments,
        createdRenewalEvents: createdEvents,
      };

      await tx.insert(migrationImports).values({
        workspaceId,
        initiatedBy: actorUserId,
        payloadSha256,
        sourceSchemaVersion: payload.schemaVersion ?? 1,
        status: 'committed',
        summaryJson: summary,
        idMapJson: {
          categories: Object.fromEntries(catIdMap),
          providers: Object.fromEntries(provIdMap),
          paymentMethods: Object.fromEntries(pmIdMap),
          subscriptions: Object.fromEntries(subIdMap),
        },
        committedAt: new Date(),
      });

      await writeAuditLog(tx, {
        workspaceId,
        actorUserId,
        action: 'workspace.backup_imported',
        entityType: 'migration_import',
        afterState: summary,
        ...meta,
      });

      return {
        ok: true,
        summary,
      };
    });
  } catch (err) {
    for (const key of uploadedKeys) {
      await storage.deleteObject(key).catch(() => {});
    }
    throw err;
  }
}
