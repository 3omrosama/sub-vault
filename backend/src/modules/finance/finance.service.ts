import { and, desc, eq, gte, isNull, lte, or } from 'drizzle-orm';
import { withWorkspaceTx, type SubVaultDb } from '../../db/index.js';
import {
  expectedExpenseSchedules,
  financialObligations,
  paymentRecords,
  renewalEvents,
  users,
  workspaceExchangeRateHistory,
  workspaces,
  workspaceSettings,
} from '../../db/schema/index.js';
import { writeAuditLog, type RequestMeta } from '../../shared/audit.js';
import { badRequest, conflict, notFound } from '../../shared/errors.js';
import {
  assertUuid,
  getCurrentWorkspaceRatesPerUsd,
  getTodayISO,
  resolveHistoricalFxSnapshot,
  toNumericString,
  updateWorkspaceFxRates,
  type CurrencyCode,
} from '../../shared/workspaceHelpers.js';
import {
  serializePaymentRecord,
  serializeRenewalEvent,
} from '../subscriptions/subscriptions.service.js';

export async function listPayments(
  db: SubVaultDb,
  workspaceId: string,
  query?: { currency?: string; subscriptionId?: string; status?: string; limit?: number }
) {
  return withWorkspaceTx(db, workspaceId, async (tx) => {
    const conditions = [eq(paymentRecords.workspaceId, workspaceId)];
    if (query?.currency) conditions.push(eq(paymentRecords.currency, query.currency as CurrencyCode));
    if (query?.subscriptionId) {
      assertUuid(query.subscriptionId, 'INVALID_SUBSCRIPTION_ID', 'Invalid subscription identifier.');
      conditions.push(eq(paymentRecords.subscriptionId, query.subscriptionId));
    }
    if (query?.status) {
      conditions.push(
        eq(paymentRecords.status, query.status as 'Paid' | 'Refunded' | 'Failed' | 'Voided')
      );
    }

    const rows = await tx
      .select()
      .from(paymentRecords)
      .where(and(...conditions))
      .orderBy(desc(paymentRecords.paidDate), desc(paymentRecords.createdAt))
      .limit(Math.min(500, Math.max(1, query?.limit ?? 200)));

    return rows.map(serializePaymentRecord);
  });
}

export async function refundPaymentRecord(
  db: SubVaultDb,
  workspaceId: string,
  actorUserId: string,
  paymentId: string,
  input: { refundAmount?: number; notes?: string },
  meta: RequestMeta
) {
  assertUuid(paymentId, 'INVALID_PAYMENT_ID', 'Invalid payment identifier.');
  return withWorkspaceTx(db, workspaceId, async (tx) => {
    const [existing] = await tx
      .select()
      .from(paymentRecords)
      .where(and(eq(paymentRecords.workspaceId, workspaceId), eq(paymentRecords.id, paymentId)))
      .limit(1);

    if (!existing) throw notFound('PAYMENT_NOT_FOUND', 'Payment record not found.');
    if (existing.status === 'Refunded') {
      throw conflict('ALREADY_REFUNDED', 'Payment record is already refunded.');
    }

    const maxRefund = Number(existing.amount) + Number(existing.taxAndFees);
    const refundAmt = input.refundAmount ?? maxRefund;
    if (refundAmt < 0 || refundAmt > maxRefund) {
      throw badRequest('INVALID_REFUND_AMOUNT', 'Refund amount exceeds original total payment.');
    }

    const [updated] = await tx
      .update(paymentRecords)
      .set({
        status: 'Refunded',
        refundAmount: toNumericString(refundAmt),
        notes: input.notes?.trim()
          ? `${existing.notes ? existing.notes + ' | ' : ''}Refund: ${input.notes.trim()}`
          : existing.notes,
      })
      .where(and(eq(paymentRecords.workspaceId, workspaceId), eq(paymentRecords.id, paymentId)))
      .returning();

    await writeAuditLog(tx, {
      workspaceId,
      actorUserId,
      action: 'payment.refunded',
      entityType: 'payment_record',
      entityId: paymentId,
      beforeState: { status: existing.status, refundAmount: existing.refundAmount },
      afterState: { status: 'Refunded', refundAmount: updated!.refundAmount },
      ...meta,
    });

    return serializePaymentRecord(updated!);
  });
}

export async function listRenewalEvents(db: SubVaultDb, workspaceId: string, limit = 200) {
  return withWorkspaceTx(db, workspaceId, async (tx) => {
    const rows = await tx
      .select()
      .from(renewalEvents)
      .where(eq(renewalEvents.workspaceId, workspaceId))
      .orderBy(desc(renewalEvents.eventDate), desc(renewalEvents.createdAt))
      .limit(Math.min(500, Math.max(1, limit)));

    return rows.map(serializeRenewalEvent);
  });
}

export async function listExpectedExpenses(
  db: SubVaultDb,
  workspaceId: string,
  query?: { from?: string; to?: string; status?: string }
) {
  return withWorkspaceTx(db, workspaceId, async (tx) => {
    const conditions = [eq(expectedExpenseSchedules.workspaceId, workspaceId)];
    if (query?.from) conditions.push(gte(expectedExpenseSchedules.scheduledDueDate, query.from));
    if (query?.to) conditions.push(lte(expectedExpenseSchedules.scheduledDueDate, query.to));
    if (query?.status) conditions.push(eq(expectedExpenseSchedules.status, query.status));

    const rows = await tx
      .select()
      .from(expectedExpenseSchedules)
      .where(and(...conditions))
      .orderBy(expectedExpenseSchedules.scheduledDueDate);

    return rows.map((r) => ({
      id: r.id,
      subscriptionId: r.subscriptionId,
      scheduledDueDate: r.scheduledDueDate,
      expectedAmount: Number(r.expectedAmount),
      expectedTax: Number(r.expectedTax),
      expectedTotal: Number(r.expectedTotal ?? Number(r.expectedAmount) + Number(r.expectedTax)),
      currency: r.currency as CurrencyCode,
      status: r.status,
    }));
  });
}

export async function getActualExpensesSummary(
  db: SubVaultDb,
  workspaceId: string,
  query?: { from?: string; to?: string }
) {
  return withWorkspaceTx(db, workspaceId, async (tx) => {
    const conditions = [
      eq(paymentRecords.workspaceId, workspaceId),
      eq(paymentRecords.status, 'Paid'),
    ];
    if (query?.from) conditions.push(gte(paymentRecords.paidDate, query.from));
    if (query?.to) conditions.push(lte(paymentRecords.paidDate, query.to));

    const rows = await tx
      .select()
      .from(paymentRecords)
      .where(and(...conditions))
      .orderBy(desc(paymentRecords.paidDate));

    const totalsByCurrency = new Map<CurrencyCode, { currency: CurrencyCode; amount: number; count: number }>();
    let baseCurrencyTotal = 0;
    let baseCurrencyCode: CurrencyCode | null = null;

    for (const r of rows) {
      const curr = r.currency as CurrencyCode;
      const total = Number(r.totalAmount ?? Number(r.amount) + Number(r.taxAndFees));
      const agg = totalsByCurrency.get(curr) ?? { currency: curr, amount: 0, count: 0 };
      agg.amount = Number((agg.amount + total).toFixed(2));
      agg.count += 1;
      totalsByCurrency.set(curr, agg);

      if (r.baseAmountSnapshot !== null) {
        baseCurrencyTotal += Number(r.baseAmountSnapshot);
        baseCurrencyCode = (r.fxBaseCurrencySnapshot as CurrencyCode) ?? baseCurrencyCode;
      }
    }

    return {
      totalsByCurrency: Array.from(totalsByCurrency.values()),
      historicalBaseSummary: baseCurrencyCode
        ? { baseCurrency: baseCurrencyCode, total: Number(baseCurrencyTotal.toFixed(2)) }
        : null,
      records: rows.map(serializePaymentRecord),
    };
  });
}

export async function listFinancialObligations(db: SubVaultDb, workspaceId: string) {
  return withWorkspaceTx(db, workspaceId, async (tx) => {
    const rows = await tx
      .select()
      .from(financialObligations)
      .where(eq(financialObligations.workspaceId, workspaceId))
      .orderBy(financialObligations.dueDate);

    return rows.map((r) => ({
      id: r.id,
      subscriptionId: r.subscriptionId,
      assetId: r.assetId,
      providerId: r.providerId,
      providerNameSnapshot: r.providerNameSnapshot,
      title: r.title,
      obligationType: r.obligationType,
      dueDate: r.dueDate,
      amountDue: Number(r.amountDue),
      taxAndFees: Number(r.taxAndFees),
      totalDue: Number(r.totalDue ?? Number(r.amountDue) + Number(r.taxAndFees)),
      amountPaid: Number(r.amountPaid),
      amountRemaining: Number(r.amountRemaining ?? 0),
      currency: r.currency as CurrencyCode,
      status: r.status,
      invoiceNumber: r.invoiceNumber,
      notes: r.notes,
      settledAt: r.settledAt,
    }));
  });
}

export async function createFinancialObligation(
  db: SubVaultDb,
  workspaceId: string,
  actorUserId: string,
  input: {
    subscriptionId?: string | null;
    assetId?: string | null;
    providerId?: string | null;
    providerNameSnapshot?: string;
    title: string;
    obligationType: 'renewal_due' | 'overdue_renewal' | 'unpaid_invoice' | 'contract_commitment';
    dueDate: string;
    amountDue: number;
    taxAndFees?: number;
    currency: CurrencyCode;
    invoiceNumber?: string;
    notes?: string;
  },
  meta: RequestMeta
) {
  return withWorkspaceTx(db, workspaceId, async (tx) => {
    const [created] = await tx
      .insert(financialObligations)
      .values({
        workspaceId,
        subscriptionId: input.subscriptionId ?? null,
        assetId: input.assetId ?? null,
        providerId: input.providerId ?? null,
        providerNameSnapshot: input.providerNameSnapshot?.trim() ?? '',
        title: input.title.trim(),
        obligationType: input.obligationType,
        dueDate: input.dueDate,
        amountDue: toNumericString(input.amountDue),
        taxAndFees: toNumericString(input.taxAndFees ?? 0),
        currency: input.currency,
        status: input.dueDate < getTodayISO() ? 'overdue' : 'open',
        invoiceNumber: input.invoiceNumber?.trim() ?? '',
        notes: input.notes?.trim() ?? '',
        createdBy: actorUserId,
      })
      .returning();

    await writeAuditLog(tx, {
      workspaceId,
      actorUserId,
      action: 'obligation.created',
      entityType: 'financial_obligation',
      entityId: created!.id,
      afterState: { title: created!.title, currency: created!.currency, amountDue: created!.amountDue },
      ...meta,
    });

    return created!;
  });
}

export async function payFinancialObligation(
  db: SubVaultDb,
  workspaceId: string,
  actorUserId: string,
  obligationId: string,
  input: {
    paidDate: string;
    amountPaid: number;
    paymentMethodId?: string | null;
    invoiceNumber?: string;
    notes?: string;
  },
  meta: RequestMeta
) {
  assertUuid(obligationId, 'INVALID_OBLIGATION_ID', 'Invalid obligation identifier.');
  return withWorkspaceTx(db, workspaceId, async (tx) => {
    const [ob] = await tx
      .select()
      .from(financialObligations)
      .where(
        and(eq(financialObligations.workspaceId, workspaceId), eq(financialObligations.id, obligationId))
      )
      .limit(1);

    if (!ob) throw notFound('OBLIGATION_NOT_FOUND', 'Financial obligation not found.');
    if (ob.status === 'settled' || ob.status === 'cancelled' || ob.status === 'waived') {
      throw conflict('OBLIGATION_CLOSED', 'This financial obligation is already closed.');
    }

    const totalDue = Number(ob.amountDue) + Number(ob.taxAndFees);
    const alreadyPaid = Number(ob.amountPaid);
    const remaining = Number((totalDue - alreadyPaid).toFixed(2));
    if (input.amountPaid <= 0 || input.amountPaid > remaining + 0.001) {
      throw badRequest(
        'INVALID_PAYMENT_AMOUNT',
        `Payment amount must be greater than 0 and at most ${remaining.toFixed(2)}.`
      );
    }

    const nextPaid = Math.min(totalDue, Number((alreadyPaid + input.amountPaid).toFixed(2)));
    const isSettled = nextPaid >= totalDue - 0.001;

    const fxSnap = await resolveHistoricalFxSnapshot(
      tx,
      workspaceId,
      ob.currency as CurrencyCode,
      input.paidDate,
      input.amountPaid
    );

    const [payment] = await tx
      .insert(paymentRecords)
      .values({
        workspaceId,
        subscriptionId: ob.subscriptionId,
        subscriptionNameSnapshot: ob.title,
        obligationId: ob.id,
        providerId: ob.providerId,
        providerNameSnapshot: ob.providerNameSnapshot,
        paymentMethodId: input.paymentMethodId ?? null,
        amount: toNumericString(input.amountPaid),
        taxAndFees: '0.00',
        currency: ob.currency,
        fxBaseCurrencySnapshot: fxSnap.fxBaseCurrencySnapshot,
        fxRateToBaseSnapshot: fxSnap.fxRateToBaseSnapshot,
        fxRateEffectiveDate: fxSnap.fxRateEffectiveDate,
        baseAmountSnapshot: fxSnap.baseAmountSnapshot,
        paidDate: input.paidDate,
        periodStart: input.paidDate,
        periodEnd: input.paidDate,
        invoiceNumber: input.invoiceNumber?.trim() || ob.invoiceNumber || `OB-${Date.now().toString().slice(-6)}`,
        status: 'Paid',
        notes: input.notes?.trim() || `Obligation payment for ${ob.title}`,
        recordedBy: actorUserId,
      })
      .returning();

    const [updatedOb] = await tx
      .update(financialObligations)
      .set({
        amountPaid: toNumericString(nextPaid),
        status: isSettled ? 'settled' : 'partially_paid',
        settledAt: isSettled ? new Date() : null,
      })
      .where(eq(financialObligations.id, obligationId))
      .returning();

    await writeAuditLog(tx, {
      workspaceId,
      actorUserId,
      action: 'obligation.payment_recorded',
      entityType: 'financial_obligation',
      entityId: obligationId,
      afterState: { amountPaid: input.amountPaid, status: updatedOb!.status },
      ...meta,
    });

    return {
      obligation: updatedOb!,
      paymentRecord: serializePaymentRecord(payment!),
    };
  });
}

export async function getWorkspaceAppSettings(
  db: SubVaultDb,
  workspaceId: string,
  userId: string
) {
  return withWorkspaceTx(db, workspaceId, async (tx) => {
    const [ws] = await tx.select().from(workspaces).where(eq(workspaces.id, workspaceId)).limit(1);
    const [wsSet] = await tx
      .select()
      .from(workspaceSettings)
      .where(eq(workspaceSettings.workspaceId, workspaceId))
      .limit(1);
    const [usr] = await tx.select().from(users).where(eq(users.id, userId)).limit(1);
    const ratesPerUSD = await getCurrentWorkspaceRatesPerUsd(tx, workspaceId);

    return {
      language: (usr?.preferredLanguage as 'en' | 'ar') ?? 'en',
      theme: (usr?.preferredTheme as 'dark' | 'light') ?? 'dark',
      sidebarCollapsed: usr?.sidebarCollapsed ?? false,
      workspaceName: ws?.name ?? 'SubVault Workspace',
      defaultCurrency: (wsSet?.defaultCurrency as CurrencyCode) ?? 'USD',
      defaultReminderDays: wsSet?.defaultReminderDays ?? [30, 14, 7, 3, 1],
      exchangeRates: {
        enabled: wsSet?.exchangeRatesEnabled ?? false,
        baseCurrency: (wsSet?.exchangeBaseCurrency as CurrencyCode) ?? 'USD',
        ratesPerUSD,
        lastUpdated: wsSet?.exchangeRatesUpdatedAt
          ? wsSet.exchangeRatesUpdatedAt.toISOString().slice(0, 10)
          : getTodayISO(),
      },
    };
  });
}

export async function updateWorkspaceAppSettings(
  db: SubVaultDb,
  workspaceId: string,
  userId: string,
  updates: {
    workspaceName?: string;
    language?: 'en' | 'ar';
    theme?: 'dark' | 'light';
    sidebarCollapsed?: boolean;
    defaultCurrency?: CurrencyCode;
    defaultReminderDays?: number[];
    exchangeRates?: {
      enabled?: boolean;
      baseCurrency?: CurrencyCode;
      ratesPerUSD?: Partial<Record<CurrencyCode, number>>;
    };
  },
  meta: RequestMeta
) {
  await withWorkspaceTx(db, workspaceId, async (tx) => {
    if (updates.language !== undefined || updates.theme !== undefined || updates.sidebarCollapsed !== undefined) {
      await tx
        .update(users)
        .set({
          ...(updates.language !== undefined ? { preferredLanguage: updates.language } : {}),
          ...(updates.theme !== undefined ? { preferredTheme: updates.theme } : {}),
          ...(updates.sidebarCollapsed !== undefined ? { sidebarCollapsed: updates.sidebarCollapsed } : {}),
        })
        .where(eq(users.id, userId));
    }

    if (updates.workspaceName !== undefined && updates.workspaceName.trim().length >= 2) {
      await tx
        .update(workspaces)
        .set({ name: updates.workspaceName.trim() })
        .where(eq(workspaces.id, workspaceId));
    }

    const hasWsSettingsUpdate =
      updates.defaultCurrency !== undefined ||
      updates.defaultReminderDays !== undefined ||
      updates.exchangeRates !== undefined;

    if (hasWsSettingsUpdate) {
      await tx
        .insert(workspaceSettings)
        .values({
          workspaceId,
          defaultCurrency: updates.defaultCurrency ?? 'USD',
          defaultReminderDays: updates.defaultReminderDays ?? [30, 14, 7, 3, 1],
          exchangeRatesEnabled: updates.exchangeRates?.enabled ?? false,
          exchangeBaseCurrency: updates.exchangeRates?.baseCurrency ?? 'USD',
          exchangeRatesUpdatedAt: updates.exchangeRates?.ratesPerUSD ? new Date() : null,
          updatedBy: userId,
        })
        .onConflictDoUpdate({
          target: workspaceSettings.workspaceId,
          set: {
            ...(updates.defaultCurrency !== undefined
              ? { defaultCurrency: updates.defaultCurrency }
              : {}),
            ...(updates.defaultReminderDays !== undefined
              ? { defaultReminderDays: updates.defaultReminderDays }
              : {}),
            ...(updates.exchangeRates?.enabled !== undefined
              ? { exchangeRatesEnabled: updates.exchangeRates.enabled }
              : {}),
            ...(updates.exchangeRates?.baseCurrency !== undefined
              ? { exchangeBaseCurrency: updates.exchangeRates.baseCurrency }
              : {}),
            ...(updates.exchangeRates?.ratesPerUSD ? { exchangeRatesUpdatedAt: new Date() } : {}),
            updatedBy: userId,
          },
        });
    }

    if (updates.exchangeRates?.ratesPerUSD) {
      await updateWorkspaceFxRates(
        tx,
        workspaceId,
        updates.exchangeRates.ratesPerUSD,
        userId,
        'manual'
      );
    }

    await writeAuditLog(tx, {
      workspaceId,
      actorUserId: userId,
      action: 'workspace_settings.updated',
      entityType: 'workspace_settings',
      entityId: workspaceId,
      afterState: updates as Record<string, unknown>,
      ...meta,
    });
  });

  return getWorkspaceAppSettings(db, workspaceId, userId);
}

export async function listExchangeRateHistory(db: SubVaultDb, workspaceId: string) {
  return withWorkspaceTx(db, workspaceId, async (tx) => {
    return tx
      .select()
      .from(workspaceExchangeRateHistory)
      .where(
        and(
          eq(workspaceExchangeRateHistory.workspaceId, workspaceId),
          or(isNull(workspaceExchangeRateHistory.effectiveTo), gte(workspaceExchangeRateHistory.effectiveTo, '1970-01-01'))
        )
      )
      .orderBy(desc(workspaceExchangeRateHistory.effectiveFrom), workspaceExchangeRateHistory.currency);
  });
}
