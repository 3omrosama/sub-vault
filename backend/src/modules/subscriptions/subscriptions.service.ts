import { and, asc, desc, eq, ilike, isNull, or } from 'drizzle-orm';
import { withWorkspaceTx, type SubVaultDb } from '../../db/index.js';
import {
  categories,
  expectedExpenseSchedules,
  financialObligations,
  invoiceAttachments,
  paymentMethods,
  paymentRecords,
  providers,
  renewalEvents,
  subscriptionAssets,
  subscriptions,
} from '../../db/schema/index.js';
import { writeAuditLog, type RequestMeta } from '../../shared/audit.js';
import { badRequest, notFound } from '../../shared/errors.js';
import {
  assertUuid,
  calculateNextRenewalDate,
  getTodayISO,
  resolveHistoricalFxSnapshot,
  syncSubscriptionExpectedExpenses,
  toNumericString,
  type BillingCycle,
  type CurrencyCode,
  type WorkspaceTx,
} from '../../shared/workspaceHelpers.js';
import { resolveWorkspaceCategoryId } from '../catalog/catalog.service.js';

export interface SubscriptionInput {
  name: string;
  categoryId: string;
  providerId: string;
  providerWebsite?: string;
  description?: string;
  status?: 'Active' | 'Pending' | 'Expired' | 'Cancelled';
  accountEmail?: string;
  accountUsername?: string | null;
  price: number;
  taxAndFees?: number;
  currency: CurrencyCode;
  billingCycle: BillingCycle;
  customCycleDays?: number | null;
  purchaseDate: string;
  startDate: string;
  lastPaymentDate?: string | null;
  nextRenewalDate: string;
  expirationDate: string;
  autoRenewal?: boolean;
  paymentMethodId?: string | null;
  invoiceNumber?: string;
  notes?: string;
  relatedAsset?: string;
  internalReference?: string;
  owner?: 'Personal' | 'Company';
  reminderDays?: number[];
}

async function assertWorkspaceProviderId(
  tx: WorkspaceTx,
  workspaceId: string,
  providerId: string
): Promise<typeof providers.$inferSelect> {
  assertUuid(providerId, 'INVALID_PROVIDER_ID', 'Invalid provider identifier.');
  const [prov] = await tx
    .select()
    .from(providers)
    .where(
      and(
        eq(providers.workspaceId, workspaceId),
        eq(providers.id, providerId),
        isNull(providers.deletedAt)
      )
    )
    .limit(1);
  if (!prov) {
    throw badRequest('PROVIDER_NOT_FOUND', 'Provider does not exist in this workspace.');
  }
  return prov;
}

async function assertWorkspacePaymentMethodId(
  tx: WorkspaceTx,
  workspaceId: string,
  paymentMethodId: string | null | undefined
): Promise<typeof paymentMethods.$inferSelect | null> {
  if (!paymentMethodId || paymentMethodId.trim() === '') return null;
  assertUuid(paymentMethodId, 'INVALID_PAYMENT_METHOD_ID', 'Invalid payment method identifier.');
  const [pm] = await tx
    .select()
    .from(paymentMethods)
    .where(
      and(
        eq(paymentMethods.workspaceId, workspaceId),
        eq(paymentMethods.id, paymentMethodId),
        isNull(paymentMethods.deletedAt)
      )
    )
    .limit(1);
  if (!pm) {
    throw badRequest(
      'PAYMENT_METHOD_NOT_FOUND',
      'Payment method does not exist in this workspace.'
    );
  }
  return pm;
}

export async function listSubscriptions(
  db: SubVaultDb,
  workspaceId: string,
  query?: {
    status?: string;
    categoryId?: string;
    providerId?: string;
    currency?: string;
    owner?: string;
    archived?: string;
    search?: string;
    page?: number;
    limit?: number;
  }
) {
  return withWorkspaceTx(db, workspaceId, async (tx) => {
    const conditions = [eq(subscriptions.workspaceId, workspaceId), isNull(subscriptions.deletedAt)];

    if (query?.status) {
      conditions.push(eq(subscriptions.status, query.status as 'Active' | 'Pending' | 'Expired' | 'Cancelled'));
    }
    if (query?.categoryId) {
      const catId = await resolveWorkspaceCategoryId(tx, workspaceId, query.categoryId);
      conditions.push(eq(subscriptions.categoryId, catId));
    }
    if (query?.providerId) {
      assertUuid(query.providerId, 'INVALID_PROVIDER_ID', 'Invalid provider filter.');
      conditions.push(eq(subscriptions.providerId, query.providerId));
    }
    if (query?.currency) {
      conditions.push(eq(subscriptions.currency, query.currency as CurrencyCode));
    }
    if (query?.owner) {
      conditions.push(eq(subscriptions.ownerScope, query.owner as 'Personal' | 'Company'));
    }
    if (query?.archived === 'true') {
      conditions.push(eq(subscriptions.archived, true));
    } else if (query?.archived === 'false') {
      conditions.push(eq(subscriptions.archived, false));
    }
    if (query?.search?.trim()) {
      const q = `%${query.search.trim()}%`;
      conditions.push(
        or(
          ilike(subscriptions.name, q),
          ilike(subscriptions.relatedAsset, q),
          ilike(subscriptions.accountEmail, q),
          ilike(subscriptions.invoiceNumber, q),
          ilike(subscriptions.internalReference, q)
        )!
      );
    }

    const page = Math.max(1, query?.page ?? 1);
    const limit = Math.min(200, Math.max(1, query?.limit ?? 100));
    const offset = (page - 1) * limit;

    const rows = await tx
      .select()
      .from(subscriptions)
      .where(and(...conditions))
      .orderBy(asc(subscriptions.nextRenewalDate), desc(subscriptions.createdAt))
      .limit(limit)
      .offset(offset);

    const attachmentRows = await tx
      .select()
      .from(invoiceAttachments)
      .where(eq(invoiceAttachments.workspaceId, workspaceId))
      .orderBy(desc(invoiceAttachments.uploadedAt));

    const attachmentMap = new Map<string, typeof invoiceAttachments.$inferSelect>();
    for (const att of attachmentRows) {
      if (att.subscriptionId && !attachmentMap.has(att.subscriptionId)) {
        attachmentMap.set(att.subscriptionId, att);
      }
    }

    return rows.map((row) => serializeSubscription(row, workspaceId, attachmentMap.get(row.id)));
  });
}

export async function getSubscriptionDetail(
  db: SubVaultDb,
  workspaceId: string,
  subscriptionId: string
) {
  assertUuid(subscriptionId, 'INVALID_SUBSCRIPTION_ID', 'Invalid subscription identifier.');
  return withWorkspaceTx(db, workspaceId, async (tx) => {
    const [sub] = await tx
      .select()
      .from(subscriptions)
      .where(
        and(
          eq(subscriptions.workspaceId, workspaceId),
          eq(subscriptions.id, subscriptionId),
          isNull(subscriptions.deletedAt)
        )
      )
      .limit(1);

    if (!sub) {
      throw notFound('SUBSCRIPTION_NOT_FOUND', 'Subscription not found.');
    }

    const [attachments, payments, events, linkedAssets] = await Promise.all([
      tx
        .select()
        .from(invoiceAttachments)
        .where(
          and(
            eq(invoiceAttachments.workspaceId, workspaceId),
            eq(invoiceAttachments.subscriptionId, subscriptionId)
          )
        )
        .orderBy(desc(invoiceAttachments.uploadedAt)),
      tx
        .select()
        .from(paymentRecords)
        .where(
          and(
            eq(paymentRecords.workspaceId, workspaceId),
            eq(paymentRecords.subscriptionId, subscriptionId)
          )
        )
        .orderBy(desc(paymentRecords.paidDate), desc(paymentRecords.createdAt)),
      tx
        .select()
        .from(renewalEvents)
        .where(
          and(
            eq(renewalEvents.workspaceId, workspaceId),
            eq(renewalEvents.subscriptionId, subscriptionId)
          )
        )
        .orderBy(desc(renewalEvents.eventDate), desc(renewalEvents.createdAt)),
      tx
        .select()
        .from(subscriptionAssets)
        .where(
          and(
            eq(subscriptionAssets.workspaceId, workspaceId),
            eq(subscriptionAssets.subscriptionId, subscriptionId)
          )
        ),
    ]);

    return {
      subscription: serializeSubscription(sub, workspaceId, attachments[0]),
      attachments: attachments.map((a) => serializeAttachment(a, workspaceId)),
      paymentRecords: payments.map(serializePaymentRecord),
      renewalEvents: events.map(serializeRenewalEvent),
      linkedAssets,
    };
  });
}

export async function createSubscription(
  db: SubVaultDb,
  workspaceId: string,
  actorUserId: string,
  input: SubscriptionInput,
  meta: RequestMeta
) {
  return withWorkspaceTx(db, workspaceId, async (tx) => {
    const categoryId = await resolveWorkspaceCategoryId(tx, workspaceId, input.categoryId);
    const provider = await assertWorkspaceProviderId(tx, workspaceId, input.providerId);
    const pm = await assertWorkspacePaymentMethodId(tx, workspaceId, input.paymentMethodId);
    const [cat] = await tx
      .select({ name: categories.name })
      .from(categories)
      .where(eq(categories.id, categoryId))
      .limit(1);

    const customCycleDays =
      input.billingCycle === 'Custom' ? Math.max(1, Number(input.customCycleDays) || 30) : null;
    const status = input.status ?? 'Active';
    const lastPaymentDate = input.lastPaymentDate?.trim() || null;
    const today = getTodayISO();

    const [created] = await tx
      .insert(subscriptions)
      .values({
        workspaceId,
        ownerUserId: actorUserId,
        ownerScope: input.owner ?? 'Company',
        name: input.name.trim(),
        categoryId,
        providerId: provider.id,
        paymentMethodId: pm?.id ?? null,
        providerWebsite: input.providerWebsite?.trim() || provider.website,
        description: input.description?.trim() ?? '',
        status,
        accountEmail: input.accountEmail?.trim() ?? '',
        accountUsername: input.accountUsername?.trim() || null,
        price: toNumericString(input.price),
        taxAndFees: toNumericString(input.taxAndFees ?? 0),
        currency: input.currency,
        billingCycle: input.billingCycle,
        customCycleDays,
        purchaseDate: input.purchaseDate,
        startDate: input.startDate,
        lastPaymentDate,
        nextRenewalDate: input.nextRenewalDate,
        expirationDate: input.expirationDate,
        autoRenewal: input.autoRenewal ?? true,
        invoiceNumber: input.invoiceNumber?.trim() ?? '',
        notes: input.notes?.trim() ?? '',
        relatedAsset: input.relatedAsset?.trim() ?? '',
        internalReference: input.internalReference?.trim() ?? '',
        reminderDays:
          input.reminderDays && input.reminderDays.length > 0
            ? input.reminderDays
            : [30, 14, 7, 3, 1],
        archived: false,
        createdBy: actorUserId,
        updatedBy: actorUserId,
      })
      .returning();

    let createdPayment: typeof paymentRecords.$inferSelect | null = null;
    if (lastPaymentDate && status === 'Active') {
      const totalNum = Number((input.price + (input.taxAndFees ?? 0)).toFixed(2));
      const fxSnap = await resolveHistoricalFxSnapshot(
        tx,
        workspaceId,
        input.currency,
        lastPaymentDate,
        totalNum
      );

      const [payRow] = await tx
        .insert(paymentRecords)
        .values({
          workspaceId,
          subscriptionId: created!.id,
          subscriptionNameSnapshot: created!.name,
          providerId: provider.id,
          providerNameSnapshot: provider.name,
          categoryId,
          categoryNameSnapshot: cat?.name ?? '',
          paymentMethodId: pm?.id ?? null,
          paymentMethodSnapshot: pm ? `${pm.name} (${pm.reference})` : '',
          amount: toNumericString(input.price),
          taxAndFees: toNumericString(input.taxAndFees ?? 0),
          currency: input.currency,
          fxBaseCurrencySnapshot: fxSnap.fxBaseCurrencySnapshot,
          fxRateToBaseSnapshot: fxSnap.fxRateToBaseSnapshot,
          fxRateEffectiveDate: fxSnap.fxRateEffectiveDate,
          baseAmountSnapshot: fxSnap.baseAmountSnapshot,
          paidDate: lastPaymentDate,
          periodStart: lastPaymentDate,
          periodEnd:
            created!.nextRenewalDate >= lastPaymentDate
              ? created!.nextRenewalDate
              : lastPaymentDate,
          invoiceNumber: created!.invoiceNumber || `INV-${Date.now().toString().slice(-6)}`,
          status: 'Paid',
          notes: 'Initial recorded cycle payment.',
          recordedBy: actorUserId,
        })
        .returning();
      createdPayment = payRow ?? null;
    }

    const totalCycle = Number((input.price + (input.taxAndFees ?? 0)).toFixed(2));
    const [createdEvent] = await tx
      .insert(renewalEvents)
      .values({
        workspaceId,
        subscriptionId: created!.id,
        subscriptionNameSnapshot: created!.name,
        paymentRecordId: createdPayment?.id ?? null,
        eventDate: today,
        type: 'Created',
        newRenewalDate: created!.nextRenewalDate,
        amount: toNumericString(totalCycle),
        currency: created!.currency,
        notes: 'Subscription created in SubVault.',
        actorUserId,
      })
      .returning();

    await syncSubscriptionExpectedExpenses(tx, created!);

    await writeAuditLog(tx, {
      workspaceId,
      actorUserId,
      action: 'subscription.created',
      entityType: 'subscription',
      entityId: created!.id,
      afterState: {
        name: created!.name,
        currency: created!.currency,
        price: created!.price,
        nextRenewalDate: created!.nextRenewalDate,
      },
      ...meta,
    });

    return {
      subscription: serializeSubscription(created!, workspaceId),
      renewalEvent: serializeRenewalEvent(createdEvent!),
      paymentRecord: createdPayment ? serializePaymentRecord(createdPayment) : null,
    };
  });
}

export async function updateSubscription(
  db: SubVaultDb,
  workspaceId: string,
  actorUserId: string,
  subscriptionId: string,
  updates: Partial<SubscriptionInput> & { archived?: boolean },
  meta: RequestMeta
) {
  assertUuid(subscriptionId, 'INVALID_SUBSCRIPTION_ID', 'Invalid subscription identifier.');
  return withWorkspaceTx(db, workspaceId, async (tx) => {
    const [existing] = await tx
      .select()
      .from(subscriptions)
      .where(
        and(
          eq(subscriptions.workspaceId, workspaceId),
          eq(subscriptions.id, subscriptionId),
          isNull(subscriptions.deletedAt)
        )
      )
      .limit(1);

    if (!existing) {
      throw notFound('SUBSCRIPTION_NOT_FOUND', 'Subscription not found.');
    }

    const resolvedCategoryId = updates.categoryId
      ? await resolveWorkspaceCategoryId(tx, workspaceId, updates.categoryId)
      : existing.categoryId;

    if (updates.providerId) {
      await assertWorkspaceProviderId(tx, workspaceId, updates.providerId);
    }

    let resolvedPmId = existing.paymentMethodId;
    if (updates.paymentMethodId !== undefined) {
      const pm = await assertWorkspacePaymentMethodId(tx, workspaceId, updates.paymentMethodId);
      resolvedPmId = pm?.id ?? null;
    }

    const nextCycle = updates.billingCycle ?? (existing.billingCycle as BillingCycle);
    const nextCustomCycleDays =
      nextCycle === 'Custom'
        ? Math.max(1, Number(updates.customCycleDays ?? existing.customCycleDays) || 30)
        : null;

    const [updated] = await tx
      .update(subscriptions)
      .set({
        ...(updates.name !== undefined ? { name: updates.name.trim() } : {}),
        categoryId: resolvedCategoryId,
        ...(updates.providerId !== undefined ? { providerId: updates.providerId } : {}),
        paymentMethodId: resolvedPmId,
        ...(updates.providerWebsite !== undefined
          ? { providerWebsite: updates.providerWebsite.trim() }
          : {}),
        ...(updates.description !== undefined ? { description: updates.description.trim() } : {}),
        ...(updates.status !== undefined ? { status: updates.status } : {}),
        ...(updates.accountEmail !== undefined
          ? { accountEmail: updates.accountEmail.trim() }
          : {}),
        ...(updates.accountUsername !== undefined
          ? { accountUsername: updates.accountUsername?.trim() || null }
          : {}),
        ...(updates.price !== undefined ? { price: toNumericString(updates.price) } : {}),
        ...(updates.taxAndFees !== undefined
          ? { taxAndFees: toNumericString(updates.taxAndFees) }
          : {}),
        ...(updates.currency !== undefined ? { currency: updates.currency } : {}),
        billingCycle: nextCycle,
        customCycleDays: nextCustomCycleDays,
        ...(updates.purchaseDate !== undefined ? { purchaseDate: updates.purchaseDate } : {}),
        ...(updates.startDate !== undefined ? { startDate: updates.startDate } : {}),
        ...(updates.lastPaymentDate !== undefined
          ? { lastPaymentDate: updates.lastPaymentDate?.trim() || null }
          : {}),
        ...(updates.nextRenewalDate !== undefined
          ? { nextRenewalDate: updates.nextRenewalDate }
          : {}),
        ...(updates.expirationDate !== undefined
          ? { expirationDate: updates.expirationDate }
          : {}),
        ...(updates.autoRenewal !== undefined ? { autoRenewal: updates.autoRenewal } : {}),
        ...(updates.invoiceNumber !== undefined
          ? { invoiceNumber: updates.invoiceNumber.trim() }
          : {}),
        ...(updates.notes !== undefined ? { notes: updates.notes.trim() } : {}),
        ...(updates.relatedAsset !== undefined
          ? { relatedAsset: updates.relatedAsset.trim() }
          : {}),
        ...(updates.internalReference !== undefined
          ? { internalReference: updates.internalReference.trim() }
          : {}),
        ...(updates.owner !== undefined ? { ownerScope: updates.owner } : {}),
        ...(updates.reminderDays !== undefined ? { reminderDays: updates.reminderDays } : {}),
        ...(updates.archived !== undefined ? { archived: updates.archived } : {}),
        updatedBy: actorUserId,
      })
      .where(and(eq(subscriptions.workspaceId, workspaceId), eq(subscriptions.id, subscriptionId)))
      .returning();

    let createdEvent: typeof renewalEvents.$inferSelect | null = null;
    if (updates.nextRenewalDate && updates.nextRenewalDate !== existing.nextRenewalDate) {
      const [ev] = await tx
        .insert(renewalEvents)
        .values({
          workspaceId,
          subscriptionId,
          subscriptionNameSnapshot: updated!.name,
          eventDate: getTodayISO(),
          type: 'Manual Adjustment',
          previousRenewalDate: existing.nextRenewalDate,
          newRenewalDate: updates.nextRenewalDate,
          notes: 'Renewal date updated during subscription edit.',
          actorUserId,
        })
        .returning();
      createdEvent = ev ?? null;
    }

    await syncSubscriptionExpectedExpenses(tx, updated!);

    await writeAuditLog(tx, {
      workspaceId,
      actorUserId,
      action: 'subscription.updated',
      entityType: 'subscription',
      entityId: subscriptionId,
      beforeState: {
        name: existing.name,
        status: existing.status,
        nextRenewalDate: existing.nextRenewalDate,
      },
      afterState: {
        name: updated!.name,
        status: updated!.status,
        nextRenewalDate: updated!.nextRenewalDate,
      },
      ...meta,
    });

    return {
      subscription: serializeSubscription(updated!, workspaceId),
      renewalEvent: createdEvent ? serializeRenewalEvent(createdEvent) : null,
    };
  });
}

export async function duplicateSubscription(
  db: SubVaultDb,
  workspaceId: string,
  actorUserId: string,
  subscriptionId: string,
  meta: RequestMeta
) {
  assertUuid(subscriptionId, 'INVALID_SUBSCRIPTION_ID', 'Invalid subscription identifier.');
  return withWorkspaceTx(db, workspaceId, async (tx) => {
    const [source] = await tx
      .select()
      .from(subscriptions)
      .where(
        and(
          eq(subscriptions.workspaceId, workspaceId),
          eq(subscriptions.id, subscriptionId),
          isNull(subscriptions.deletedAt)
        )
      )
      .limit(1);

    if (!source) {
      throw notFound('SUBSCRIPTION_NOT_FOUND', 'Subscription not found.');
    }

    const [copy] = await tx
      .insert(subscriptions)
      .values({
        workspaceId,
        ownerUserId: actorUserId,
        ownerScope: source.ownerScope,
        name: `${source.name} (Copy)`.slice(0, 180),
        categoryId: source.categoryId,
        providerId: source.providerId,
        paymentMethodId: source.paymentMethodId,
        providerWebsite: source.providerWebsite,
        description: source.description,
        status: source.status,
        accountEmail: source.accountEmail,
        accountUsername: source.accountUsername,
        price: source.price,
        taxAndFees: source.taxAndFees,
        currency: source.currency,
        billingCycle: source.billingCycle,
        customCycleDays: source.customCycleDays,
        purchaseDate: source.purchaseDate,
        startDate: source.startDate,
        lastPaymentDate: source.lastPaymentDate,
        nextRenewalDate: source.nextRenewalDate,
        expirationDate: source.expirationDate,
        autoRenewal: source.autoRenewal,
        invoiceNumber: source.invoiceNumber ? `${source.invoiceNumber}-COPY`.slice(0, 100) : '',
        notes: source.notes,
        relatedAsset: source.relatedAsset,
        internalReference: source.internalReference
          ? `${source.internalReference}-2`.slice(0, 120)
          : '',
        reminderDays: source.reminderDays,
        archived: false,
        createdBy: actorUserId,
        updatedBy: actorUserId,
      })
      .returning();

    const totalNum = Number(copy!.price) + Number(copy!.taxAndFees);
    const [createdEvent] = await tx
      .insert(renewalEvents)
      .values({
        workspaceId,
        subscriptionId: copy!.id,
        subscriptionNameSnapshot: copy!.name,
        eventDate: getTodayISO(),
        type: 'Created',
        newRenewalDate: copy!.nextRenewalDate,
        amount: toNumericString(totalNum),
        currency: copy!.currency,
        notes: `Duplicated from ${source.name}.`,
        actorUserId,
      })
      .returning();

    await syncSubscriptionExpectedExpenses(tx, copy!);

    await writeAuditLog(tx, {
      workspaceId,
      actorUserId,
      action: 'subscription.duplicated',
      entityType: 'subscription',
      entityId: copy!.id,
      afterState: { sourceSubscriptionId: subscriptionId, name: copy!.name },
      ...meta,
    });

    return {
      subscription: serializeSubscription(copy!, workspaceId),
      renewalEvent: serializeRenewalEvent(createdEvent!),
    };
  });
}

export async function archiveSubscription(
  db: SubVaultDb,
  workspaceId: string,
  actorUserId: string,
  subscriptionId: string,
  archived: boolean,
  meta: RequestMeta
) {
  assertUuid(subscriptionId, 'INVALID_SUBSCRIPTION_ID', 'Invalid subscription identifier.');
  return withWorkspaceTx(db, workspaceId, async (tx) => {
    const [existing] = await tx
      .select()
      .from(subscriptions)
      .where(
        and(
          eq(subscriptions.workspaceId, workspaceId),
          eq(subscriptions.id, subscriptionId),
          isNull(subscriptions.deletedAt)
        )
      )
      .limit(1);

    if (!existing) {
      throw notFound('SUBSCRIPTION_NOT_FOUND', 'Subscription not found.');
    }

    const [updated] = await tx
      .update(subscriptions)
      .set({ archived, updatedBy: actorUserId })
      .where(and(eq(subscriptions.workspaceId, workspaceId), eq(subscriptions.id, subscriptionId)))
      .returning();

    await syncSubscriptionExpectedExpenses(tx, updated!);

    await writeAuditLog(tx, {
      workspaceId,
      actorUserId,
      action: archived ? 'subscription.archived' : 'subscription.restored',
      entityType: 'subscription',
      entityId: subscriptionId,
      beforeState: { archived: existing.archived },
      afterState: { archived: updated!.archived },
      ...meta,
    });

    return { subscription: serializeSubscription(updated!, workspaceId) };
  });
}

export async function cancelSubscription(
  db: SubVaultDb,
  workspaceId: string,
  actorUserId: string,
  subscriptionId: string,
  meta: RequestMeta
) {
  assertUuid(subscriptionId, 'INVALID_SUBSCRIPTION_ID', 'Invalid subscription identifier.');
  return withWorkspaceTx(db, workspaceId, async (tx) => {
    const [existing] = await tx
      .select()
      .from(subscriptions)
      .where(
        and(
          eq(subscriptions.workspaceId, workspaceId),
          eq(subscriptions.id, subscriptionId),
          isNull(subscriptions.deletedAt)
        )
      )
      .limit(1);

    if (!existing) {
      throw notFound('SUBSCRIPTION_NOT_FOUND', 'Subscription not found.');
    }

    const [updated] = await tx
      .update(subscriptions)
      .set({ status: 'Cancelled', autoRenewal: false, updatedBy: actorUserId })
      .where(and(eq(subscriptions.workspaceId, workspaceId), eq(subscriptions.id, subscriptionId)))
      .returning();

    const [ev] = await tx
      .insert(renewalEvents)
      .values({
        workspaceId,
        subscriptionId,
        subscriptionNameSnapshot: updated!.name,
        eventDate: getTodayISO(),
        type: 'Cancelled',
        notes: 'Subscription cancelled and auto-renewal turned off.',
        actorUserId,
      })
      .returning();

    await syncSubscriptionExpectedExpenses(tx, updated!);

    await writeAuditLog(tx, {
      workspaceId,
      actorUserId,
      action: 'subscription.cancelled',
      entityType: 'subscription',
      entityId: subscriptionId,
      beforeState: { status: existing.status },
      afterState: { status: 'Cancelled' },
      ...meta,
    });

    return {
      subscription: serializeSubscription(updated!, workspaceId),
      renewalEvent: serializeRenewalEvent(ev!),
    };
  });
}

export async function reactivateSubscription(
  db: SubVaultDb,
  workspaceId: string,
  actorUserId: string,
  subscriptionId: string,
  meta: RequestMeta
) {
  assertUuid(subscriptionId, 'INVALID_SUBSCRIPTION_ID', 'Invalid subscription identifier.');
  return withWorkspaceTx(db, workspaceId, async (tx) => {
    const [existing] = await tx
      .select()
      .from(subscriptions)
      .where(
        and(
          eq(subscriptions.workspaceId, workspaceId),
          eq(subscriptions.id, subscriptionId),
          isNull(subscriptions.deletedAt)
        )
      )
      .limit(1);

    if (!existing) {
      throw notFound('SUBSCRIPTION_NOT_FOUND', 'Subscription not found.');
    }

    const today = getTodayISO();
    const nextDate = calculateNextRenewalDate(
      today,
      existing.billingCycle as BillingCycle,
      existing.customCycleDays
    );

    const [updated] = await tx
      .update(subscriptions)
      .set({
        status: 'Active',
        nextRenewalDate: nextDate,
        expirationDate: nextDate,
        updatedBy: actorUserId,
      })
      .where(and(eq(subscriptions.workspaceId, workspaceId), eq(subscriptions.id, subscriptionId)))
      .returning();

    const [ev] = await tx
      .insert(renewalEvents)
      .values({
        workspaceId,
        subscriptionId,
        subscriptionNameSnapshot: updated!.name,
        eventDate: today,
        type: 'Reactivated',
        previousRenewalDate: existing.nextRenewalDate,
        newRenewalDate: nextDate,
        notes: 'Subscription reactivated.',
        actorUserId,
      })
      .returning();

    await syncSubscriptionExpectedExpenses(tx, updated!);

    await writeAuditLog(tx, {
      workspaceId,
      actorUserId,
      action: 'subscription.reactivated',
      entityType: 'subscription',
      entityId: subscriptionId,
      beforeState: { status: existing.status, nextRenewalDate: existing.nextRenewalDate },
      afterState: { status: 'Active', nextRenewalDate: nextDate },
      ...meta,
    });

    return {
      subscription: serializeSubscription(updated!, workspaceId),
      renewalEvent: serializeRenewalEvent(ev!),
    };
  });
}

export async function recordRenewalPayment(
  db: SubVaultDb,
  workspaceId: string,
  actorUserId: string,
  subscriptionId: string,
  payload: {
    paidDate: string;
    amount: number;
    taxAndFees: number;
    invoiceNumber?: string;
    paymentMethodId?: string | null;
    notes?: string;
    customNextRenewalDate?: string;
  },
  meta: RequestMeta
) {
  assertUuid(subscriptionId, 'INVALID_SUBSCRIPTION_ID', 'Invalid subscription identifier.');
  return withWorkspaceTx(db, workspaceId, async (tx) => {
    const [sub] = await tx
      .select()
      .from(subscriptions)
      .where(
        and(
          eq(subscriptions.workspaceId, workspaceId),
          eq(subscriptions.id, subscriptionId),
          isNull(subscriptions.deletedAt)
        )
      )
      .limit(1);

    if (!sub) {
      throw notFound('SUBSCRIPTION_NOT_FOUND', 'Subscription not found.');
    }

    const pm = await assertWorkspacePaymentMethodId(
      tx,
      workspaceId,
      payload.paymentMethodId ?? sub.paymentMethodId
    );
    const [prov] = await tx
      .select({ name: providers.name })
      .from(providers)
      .where(eq(providers.id, sub.providerId))
      .limit(1);
    const [cat] = await tx
      .select({ name: categories.name })
      .from(categories)
      .where(eq(categories.id, sub.categoryId))
      .limit(1);

    const calculatedNext =
      payload.customNextRenewalDate ||
      calculateNextRenewalDate(
        payload.paidDate,
        sub.billingCycle as BillingCycle,
        sub.customCycleDays
      );
    const periodEnd = calculatedNext >= payload.paidDate ? calculatedNext : payload.paidDate;
    const totalNum = Number((payload.amount + payload.taxAndFees).toFixed(2));
    const invoiceNum = payload.invoiceNumber?.trim() || `INV-${Date.now().toString().slice(-6)}`;

    const fxSnap = await resolveHistoricalFxSnapshot(
      tx,
      workspaceId,
      sub.currency as CurrencyCode,
      payload.paidDate,
      totalNum
    );

    const [payment] = await tx
      .insert(paymentRecords)
      .values({
        workspaceId,
        subscriptionId: sub.id,
        subscriptionNameSnapshot: sub.name,
        providerId: sub.providerId,
        providerNameSnapshot: prov?.name ?? '',
        categoryId: sub.categoryId,
        categoryNameSnapshot: cat?.name ?? '',
        paymentMethodId: pm?.id ?? null,
        paymentMethodSnapshot: pm ? `${pm.name} (${pm.reference})` : '',
        amount: toNumericString(payload.amount),
        taxAndFees: toNumericString(payload.taxAndFees),
        currency: sub.currency,
        fxBaseCurrencySnapshot: fxSnap.fxBaseCurrencySnapshot,
        fxRateToBaseSnapshot: fxSnap.fxRateToBaseSnapshot,
        fxRateEffectiveDate: fxSnap.fxRateEffectiveDate,
        baseAmountSnapshot: fxSnap.baseAmountSnapshot,
        paidDate: payload.paidDate,
        periodStart: payload.paidDate,
        periodEnd,
        invoiceNumber: invoiceNum,
        status: 'Paid',
        notes: payload.notes?.trim() || 'Renewal payment logged.',
        recordedBy: actorUserId,
      })
      .returning();

    const [updatedSub] = await tx
      .update(subscriptions)
      .set({
        status: 'Active',
        price: toNumericString(payload.amount),
        taxAndFees: toNumericString(payload.taxAndFees),
        lastPaymentDate: payload.paidDate,
        nextRenewalDate: calculatedNext,
        expirationDate: calculatedNext,
        invoiceNumber: invoiceNum,
        paymentMethodId: pm?.id ?? sub.paymentMethodId,
        updatedBy: actorUserId,
      })
      .where(and(eq(subscriptions.workspaceId, workspaceId), eq(subscriptions.id, sub.id)))
      .returning();

    const [event] = await tx
      .insert(renewalEvents)
      .values({
        workspaceId,
        subscriptionId: sub.id,
        subscriptionNameSnapshot: sub.name,
        paymentRecordId: payment!.id,
        eventDate: payload.paidDate,
        type: 'Renewed',
        previousRenewalDate: sub.nextRenewalDate,
        newRenewalDate: calculatedNext,
        amount: toNumericString(totalNum),
        currency: sub.currency,
        notes: payload.notes?.trim() || 'Subscription renewed and payment recorded.',
        actorUserId,
      })
      .returning();

    // Mark any prior scheduled expected expense as paid and project next cycle
    await tx
      .update(expectedExpenseSchedules)
      .set({ status: 'paid' })
      .where(
        and(
          eq(expectedExpenseSchedules.subscriptionId, sub.id),
          eq(expectedExpenseSchedules.scheduledDueDate, sub.nextRenewalDate),
          eq(expectedExpenseSchedules.status, 'projected')
        )
      );

    await syncSubscriptionExpectedExpenses(tx, updatedSub!);

    await writeAuditLog(tx, {
      workspaceId,
      actorUserId,
      action: 'subscription.payment_recorded',
      entityType: 'payment_record',
      entityId: payment!.id,
      afterState: {
        subscriptionId: sub.id,
        totalAmount: totalNum,
        currency: sub.currency,
        paidDate: payload.paidDate,
        nextRenewalDate: calculatedNext,
      },
      ...meta,
    });

    return {
      subscription: serializeSubscription(updatedSub!, workspaceId),
      paymentRecord: serializePaymentRecord(payment!),
      renewalEvent: serializeRenewalEvent(event!),
    };
  });
}

export async function adjustRenewalDate(
  db: SubVaultDb,
  workspaceId: string,
  actorUserId: string,
  subscriptionId: string,
  newDate: string,
  reason: string,
  meta: RequestMeta
) {
  assertUuid(subscriptionId, 'INVALID_SUBSCRIPTION_ID', 'Invalid subscription identifier.');
  return withWorkspaceTx(db, workspaceId, async (tx) => {
    const [existing] = await tx
      .select()
      .from(subscriptions)
      .where(
        and(
          eq(subscriptions.workspaceId, workspaceId),
          eq(subscriptions.id, subscriptionId),
          isNull(subscriptions.deletedAt)
        )
      )
      .limit(1);

    if (!existing) {
      throw notFound('SUBSCRIPTION_NOT_FOUND', 'Subscription not found.');
    }

    const [updated] = await tx
      .update(subscriptions)
      .set({
        nextRenewalDate: newDate,
        expirationDate: newDate,
        updatedBy: actorUserId,
      })
      .where(and(eq(subscriptions.workspaceId, workspaceId), eq(subscriptions.id, subscriptionId)))
      .returning();

    const [ev] = await tx
      .insert(renewalEvents)
      .values({
        workspaceId,
        subscriptionId,
        subscriptionNameSnapshot: updated!.name,
        eventDate: getTodayISO(),
        type: 'Manual Adjustment',
        previousRenewalDate: existing.nextRenewalDate,
        newRenewalDate: newDate,
        notes: reason.trim() || 'Manual renewal date adjustment.',
        actorUserId,
      })
      .returning();

    await syncSubscriptionExpectedExpenses(tx, updated!);

    await writeAuditLog(tx, {
      workspaceId,
      actorUserId,
      action: 'subscription.renewal_adjusted',
      entityType: 'subscription',
      entityId: subscriptionId,
      beforeState: { nextRenewalDate: existing.nextRenewalDate },
      afterState: { nextRenewalDate: newDate, reason },
      ...meta,
    });

    return {
      subscription: serializeSubscription(updated!, workspaceId),
      renewalEvent: serializeRenewalEvent(ev!),
    };
  });
}

/**
 * Soft-deletes a subscription (`deleted_at = NOW()`) so historical `payment_records`
 * and `renewal_events` are preserved permanently for financial & audit accuracy.
 */
export async function softDeleteSubscription(
  db: SubVaultDb,
  workspaceId: string,
  actorUserId: string,
  subscriptionId: string,
  meta: RequestMeta
) {
  assertUuid(subscriptionId, 'INVALID_SUBSCRIPTION_ID', 'Invalid subscription identifier.');
  return withWorkspaceTx(db, workspaceId, async (tx) => {
    const [existing] = await tx
      .select()
      .from(subscriptions)
      .where(
        and(
          eq(subscriptions.workspaceId, workspaceId),
          eq(subscriptions.id, subscriptionId),
          isNull(subscriptions.deletedAt)
        )
      )
      .limit(1);

    if (!existing) {
      throw notFound('SUBSCRIPTION_NOT_FOUND', 'Subscription not found.');
    }

    const [updated] = await tx
      .update(subscriptions)
      .set({
        deletedAt: new Date(),
        archived: true,
        updatedBy: actorUserId,
      })
      .where(and(eq(subscriptions.workspaceId, workspaceId), eq(subscriptions.id, subscriptionId)))
      .returning();

    await syncSubscriptionExpectedExpenses(tx, updated!);

    // Cancel any open renewal obligations linked to the deleted subscription
    await tx
      .update(financialObligations)
      .set({ status: 'cancelled' })
      .where(
        and(
          eq(financialObligations.workspaceId, workspaceId),
          eq(financialObligations.subscriptionId, subscriptionId),
          eq(financialObligations.status, 'open')
        )
      );

    await writeAuditLog(tx, {
      workspaceId,
      actorUserId,
      action: 'subscription.deleted',
      entityType: 'subscription',
      entityId: subscriptionId,
      beforeState: { name: existing.name, status: existing.status },
      afterState: { softDeleted: true, historicalPaymentsPreserved: true },
      ...meta,
    });

    return { deleted: true, historicalPaymentsPreserved: true };
  });
}

export function serializeAttachment(
  row: typeof invoiceAttachments.$inferSelect,
  workspaceId: string
) {
  return {
    id: row.id,
    fileName: row.fileName,
    mimeType: row.mimeType,
    sizeBytes: row.sizeBytes,
    sha256Checksum: row.sha256Checksum,
    uploadedAt: row.uploadedAt.toISOString().slice(0, 10),
    downloadUrl: `/api/v1/workspaces/${workspaceId}/attachments/${row.id}/content`,
  };
}

export function serializeSubscription(
  row: typeof subscriptions.$inferSelect,
  workspaceId: string,
  attachment?: typeof invoiceAttachments.$inferSelect | null
) {
  return {
    id: row.id,
    name: row.name,
    categoryId: row.categoryId,
    providerId: row.providerId,
    providerWebsite: row.providerWebsite,
    description: row.description,
    status: row.status,
    accountEmail: row.accountEmail,
    accountUsername: row.accountUsername ?? undefined,
    price: Number(row.price),
    currency: row.currency as CurrencyCode,
    billingCycle: row.billingCycle as BillingCycle,
    customCycleDays: row.customCycleDays ?? undefined,
    purchaseDate: row.purchaseDate,
    startDate: row.startDate,
    lastPaymentDate: row.lastPaymentDate ?? '',
    nextRenewalDate: row.nextRenewalDate,
    expirationDate: row.expirationDate,
    autoRenewal: row.autoRenewal,
    taxAndFees: Number(row.taxAndFees),
    paymentMethodId: row.paymentMethodId ?? '',
    invoiceNumber: row.invoiceNumber,
    invoiceAttachment: attachment ? serializeAttachment(attachment, workspaceId) : undefined,
    notes: row.notes,
    relatedAsset: row.relatedAsset,
    internalReference: row.internalReference,
    owner: row.ownerScope,
    reminderDays: row.reminderDays,
    archived: row.archived,
    createdAt: row.createdAt.toISOString().slice(0, 10),
    updatedAt: row.updatedAt.toISOString().slice(0, 10),
  };
}

export function serializePaymentRecord(row: typeof paymentRecords.$inferSelect) {
  const amount = Number(row.amount);
  const taxAndFees = Number(row.taxAndFees);
  return {
    id: row.id,
    subscriptionId: row.subscriptionId ?? '',
    subscriptionName: row.subscriptionNameSnapshot,
    providerId: row.providerId ?? '',
    categoryId: row.categoryId ?? '',
    paymentMethodId: row.paymentMethodId ?? '',
    amount,
    taxAndFees,
    totalAmount: Number(row.totalAmount ?? (amount + taxAndFees).toFixed(2)),
    currency: row.currency as CurrencyCode,
    fxBaseCurrencySnapshot: (row.fxBaseCurrencySnapshot as CurrencyCode | null) ?? undefined,
    fxRateToBaseSnapshot: row.fxRateToBaseSnapshot ? Number(row.fxRateToBaseSnapshot) : undefined,
    baseAmountSnapshot: row.baseAmountSnapshot ? Number(row.baseAmountSnapshot) : undefined,
    paidDate: row.paidDate,
    periodStart: row.periodStart,
    periodEnd: row.periodEnd,
    invoiceNumber: row.invoiceNumber,
    status: row.status as 'Paid' | 'Refunded' | 'Failed',
    notes: row.notes,
  };
}

export function serializeRenewalEvent(row: typeof renewalEvents.$inferSelect) {
  return {
    id: row.id,
    subscriptionId: row.subscriptionId,
    subscriptionName: row.subscriptionNameSnapshot,
    eventDate: row.eventDate,
    type: row.type,
    previousRenewalDate: row.previousRenewalDate ?? undefined,
    newRenewalDate: row.newRenewalDate ?? undefined,
    amount: row.amount !== null ? Number(row.amount) : undefined,
    currency: (row.currency as CurrencyCode | null) ?? undefined,
    notes: row.notes,
  };
}
