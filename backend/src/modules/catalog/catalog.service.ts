import { and, asc, desc, eq, ilike, isNull, or, sql } from 'drizzle-orm';
import { withWorkspaceTx, type SubVaultDb } from '../../db/index.js';
import {
  categories,
  paymentMethods,
  paymentRecords,
  providers,
  subscriptions,
} from '../../db/schema/index.js';
import { writeAuditLog, type RequestMeta } from '../../shared/audit.js';
import { badRequest, conflict, notFound } from '../../shared/errors.js';
import { containsSensitivePaymentData } from '../../shared/paymentSafety.js';
import {
  UUID_REGEX,
  assertUuid,
  type CurrencyCode,
  type WorkspaceTx,
} from '../../shared/workspaceHelpers.js';

export async function resolveWorkspaceCategoryId(
  tx: WorkspaceTx,
  workspaceId: string,
  idOrSlug: string
): Promise<string> {
  const trimmed = idOrSlug.trim();
  if (!trimmed) {
    throw badRequest('INVALID_CATEGORY_ID', 'Category identifier is required.');
  }
  const condition = UUID_REGEX.test(trimmed)
    ? eq(categories.id, trimmed)
    : eq(categories.slug, trimmed);

  const [found] = await tx
    .select({ id: categories.id })
    .from(categories)
    .where(and(eq(categories.workspaceId, workspaceId), condition))
    .limit(1);

  if (!found) {
    throw badRequest('CATEGORY_NOT_FOUND', `Category "${trimmed}" does not exist in this workspace.`);
  }
  return found.id;
}

export async function listCategories(db: SubVaultDb, workspaceId: string) {
  return withWorkspaceTx(db, workspaceId, async (tx) => {
    const rows = await tx
      .select()
      .from(categories)
      .where(eq(categories.workspaceId, workspaceId))
      .orderBy(desc(categories.isDefault), asc(categories.name));
    return rows.map(serializeCategory);
  });
}

export async function createCategory(
  db: SubVaultDb,
  workspaceId: string,
  actorUserId: string,
  input: {
    name: string;
    nameAr?: string;
    description?: string;
    color: string;
    icon: string;
  },
  meta: RequestMeta
) {
  return withWorkspaceTx(db, workspaceId, async (tx) => {
    const existing = await tx
      .select({ id: categories.id })
      .from(categories)
      .where(
        and(
          eq(categories.workspaceId, workspaceId),
          sql`LOWER(${categories.name}) = LOWER(${input.name.trim()})`
        )
      )
      .limit(1);

    if (existing.length > 0) {
      throw conflict('CATEGORY_EXISTS', 'A category with this name already exists in this workspace.');
    }

    const [created] = await tx
      .insert(categories)
      .values({
        workspaceId,
        name: input.name.trim(),
        nameAr: input.nameAr?.trim() ?? '',
        description: input.description?.trim() ?? '',
        color: input.color.trim(),
        icon: input.icon.trim(),
        isDefault: false,
      })
      .returning();

    await writeAuditLog(tx, {
      workspaceId,
      actorUserId,
      action: 'category.created',
      entityType: 'category',
      entityId: created!.id,
      afterState: { name: created!.name, color: created!.color },
      ...meta,
    });

    return serializeCategory(created!);
  });
}

export async function updateCategory(
  db: SubVaultDb,
  workspaceId: string,
  actorUserId: string,
  categoryId: string,
  updates: {
    name?: string;
    nameAr?: string;
    description?: string;
    color?: string;
    icon?: string;
  },
  meta: RequestMeta
) {
  assertUuid(categoryId, 'INVALID_CATEGORY_ID', 'Invalid category identifier.');
  return withWorkspaceTx(db, workspaceId, async (tx) => {
    const [existing] = await tx
      .select()
      .from(categories)
      .where(and(eq(categories.workspaceId, workspaceId), eq(categories.id, categoryId)))
      .limit(1);

    if (!existing) {
      throw notFound('CATEGORY_NOT_FOUND', 'Category not found.');
    }

    if (updates.name && updates.name.trim().toLowerCase() !== existing.name.toLowerCase()) {
      const dup = await tx
        .select({ id: categories.id })
        .from(categories)
        .where(
          and(
            eq(categories.workspaceId, workspaceId),
            sql`LOWER(${categories.name}) = LOWER(${updates.name.trim()})`
          )
        )
        .limit(1);
      if (dup.length > 0) {
        throw conflict('CATEGORY_EXISTS', 'Another category with this name already exists.');
      }
    }

    const [updated] = await tx
      .update(categories)
      .set({
        ...(updates.name !== undefined ? { name: updates.name.trim() } : {}),
        ...(updates.nameAr !== undefined ? { nameAr: updates.nameAr.trim() } : {}),
        ...(updates.description !== undefined ? { description: updates.description.trim() } : {}),
        ...(updates.color !== undefined ? { color: updates.color.trim() } : {}),
        ...(updates.icon !== undefined ? { icon: updates.icon.trim() } : {}),
      })
      .where(and(eq(categories.workspaceId, workspaceId), eq(categories.id, categoryId)))
      .returning();

    await writeAuditLog(tx, {
      workspaceId,
      actorUserId,
      action: 'category.updated',
      entityType: 'category',
      entityId: categoryId,
      beforeState: { name: existing.name, color: existing.color },
      afterState: { name: updated!.name, color: updated!.color },
      ...meta,
    });

    return serializeCategory(updated!);
  });
}

export async function deleteCategory(
  db: SubVaultDb,
  workspaceId: string,
  actorUserId: string,
  categoryId: string,
  meta: RequestMeta
) {
  assertUuid(categoryId, 'INVALID_CATEGORY_ID', 'Invalid category identifier.');
  return withWorkspaceTx(db, workspaceId, async (tx) => {
    const [existing] = await tx
      .select()
      .from(categories)
      .where(and(eq(categories.workspaceId, workspaceId), eq(categories.id, categoryId)))
      .limit(1);

    if (!existing) {
      throw notFound('CATEGORY_NOT_FOUND', 'Category not found.');
    }
    if (existing.isDefault) {
      throw conflict('DEFAULT_CATEGORY_PROTECTED', 'System default categories cannot be deleted.');
    }

    const [fallbackOther] = await tx
      .select({ id: categories.id })
      .from(categories)
      .where(and(eq(categories.workspaceId, workspaceId), eq(categories.slug, 'cat_other')))
      .limit(1);

    if (!fallbackOther) {
      throw conflict('FALLBACK_CATEGORY_MISSING', 'Default fallback category (cat_other) is missing.');
    }

    await tx
      .update(subscriptions)
      .set({ categoryId: fallbackOther.id })
      .where(
        and(eq(subscriptions.workspaceId, workspaceId), eq(subscriptions.categoryId, categoryId))
      );

    await tx
      .update(providers)
      .set({ defaultCategoryId: fallbackOther.id })
      .where(
        and(eq(providers.workspaceId, workspaceId), eq(providers.defaultCategoryId, categoryId))
      );

    await tx
      .update(paymentRecords)
      .set({
        categoryId: fallbackOther.id,
        categoryNameSnapshot: 'Other',
      })
      .where(
        and(eq(paymentRecords.workspaceId, workspaceId), eq(paymentRecords.categoryId, categoryId))
      );

    await tx
      .delete(categories)
      .where(and(eq(categories.workspaceId, workspaceId), eq(categories.id, categoryId)));

    await writeAuditLog(tx, {
      workspaceId,
      actorUserId,
      action: 'category.deleted',
      entityType: 'category',
      entityId: categoryId,
      beforeState: { name: existing.name },
      afterState: { reassignedToCategoryId: fallbackOther.id },
      ...meta,
    });

    return { deleted: true, reassignedToCategoryId: fallbackOther.id };
  });
}

export async function listProviders(
  db: SubVaultDb,
  workspaceId: string,
  query?: { search?: string }
) {
  return withWorkspaceTx(db, workspaceId, async (tx) => {
    const q = query?.search?.trim();
    const conditions = [eq(providers.workspaceId, workspaceId), isNull(providers.deletedAt)];
    if (q) {
      conditions.push(
        or(
          ilike(providers.name, `%${q}%`),
          ilike(providers.website, `%${q}%`),
          ilike(providers.supportContact, `%${q}%`)
        )!
      );
    }

    const rows = await tx
      .select()
      .from(providers)
      .where(and(...conditions))
      .orderBy(asc(providers.name));
    return rows.map(serializeProvider);
  });
}

export async function createProvider(
  db: SubVaultDb,
  workspaceId: string,
  actorUserId: string,
  input: {
    name: string;
    logoText: string;
    logoColor: string;
    logoUrl?: string | null;
    website?: string;
    supportContact?: string;
    categoryId?: string | null;
    notes?: string;
  },
  meta: RequestMeta
) {
  return withWorkspaceTx(db, workspaceId, async (tx) => {
    const existing = await tx
      .select({ id: providers.id })
      .from(providers)
      .where(
        and(
          eq(providers.workspaceId, workspaceId),
          isNull(providers.deletedAt),
          sql`LOWER(${providers.name}) = LOWER(${input.name.trim()})`
        )
      )
      .limit(1);

    if (existing.length > 0) {
      throw conflict('PROVIDER_EXISTS', 'An active provider with this name already exists.');
    }

    const defaultCategoryId = input.categoryId
      ? await resolveWorkspaceCategoryId(tx, workspaceId, input.categoryId)
      : await resolveWorkspaceCategoryId(tx, workspaceId, 'cat_other');

    const [created] = await tx
      .insert(providers)
      .values({
        workspaceId,
        name: input.name.trim(),
        logoText: input.logoText.trim().slice(0, 16),
        logoColor: input.logoColor.trim(),
        logoUrl: input.logoUrl?.trim() || null,
        website: input.website?.trim() ?? '',
        supportContact: input.supportContact?.trim() ?? '',
        defaultCategoryId,
        notes: input.notes?.trim() ?? '',
      })
      .returning();

    await writeAuditLog(tx, {
      workspaceId,
      actorUserId,
      action: 'provider.created',
      entityType: 'provider',
      entityId: created!.id,
      afterState: { name: created!.name },
      ...meta,
    });

    return serializeProvider(created!);
  });
}

export async function updateProvider(
  db: SubVaultDb,
  workspaceId: string,
  actorUserId: string,
  providerId: string,
  updates: {
    name?: string;
    logoText?: string;
    logoColor?: string;
    logoUrl?: string | null;
    website?: string;
    supportContact?: string;
    categoryId?: string | null;
    notes?: string;
  },
  meta: RequestMeta
) {
  assertUuid(providerId, 'INVALID_PROVIDER_ID', 'Invalid provider identifier.');
  return withWorkspaceTx(db, workspaceId, async (tx) => {
    const [existing] = await tx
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

    if (!existing) {
      throw notFound('PROVIDER_NOT_FOUND', 'Provider not found.');
    }

    if (updates.name && updates.name.trim().toLowerCase() !== existing.name.toLowerCase()) {
      const dup = await tx
        .select({ id: providers.id })
        .from(providers)
        .where(
          and(
            eq(providers.workspaceId, workspaceId),
            isNull(providers.deletedAt),
            sql`LOWER(${providers.name}) = LOWER(${updates.name.trim()})`
          )
        )
        .limit(1);
      if (dup.length > 0) {
        throw conflict('PROVIDER_EXISTS', 'Another active provider with this name already exists.');
      }
    }

    let resolvedCategoryId: string | undefined;
    if (updates.categoryId) {
      resolvedCategoryId = await resolveWorkspaceCategoryId(tx, workspaceId, updates.categoryId);
    }

    const [updated] = await tx
      .update(providers)
      .set({
        ...(updates.name !== undefined ? { name: updates.name.trim() } : {}),
        ...(updates.logoText !== undefined ? { logoText: updates.logoText.trim().slice(0, 16) } : {}),
        ...(updates.logoColor !== undefined ? { logoColor: updates.logoColor.trim() } : {}),
        ...(updates.logoUrl !== undefined ? { logoUrl: updates.logoUrl?.trim() || null } : {}),
        ...(updates.website !== undefined ? { website: updates.website.trim() } : {}),
        ...(updates.supportContact !== undefined
          ? { supportContact: updates.supportContact.trim() }
          : {}),
        ...(resolvedCategoryId !== undefined ? { defaultCategoryId: resolvedCategoryId } : {}),
        ...(updates.notes !== undefined ? { notes: updates.notes.trim() } : {}),
      })
      .where(and(eq(providers.workspaceId, workspaceId), eq(providers.id, providerId)))
      .returning();

    await writeAuditLog(tx, {
      workspaceId,
      actorUserId,
      action: 'provider.updated',
      entityType: 'provider',
      entityId: providerId,
      beforeState: { name: existing.name },
      afterState: { name: updated!.name },
      ...meta,
    });

    return serializeProvider(updated!);
  });
}

export async function deleteProvider(
  db: SubVaultDb,
  workspaceId: string,
  actorUserId: string,
  providerId: string,
  meta: RequestMeta
) {
  assertUuid(providerId, 'INVALID_PROVIDER_ID', 'Invalid provider identifier.');
  return withWorkspaceTx(db, workspaceId, async (tx) => {
    const [existing] = await tx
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

    if (!existing) {
      throw notFound('PROVIDER_NOT_FOUND', 'Provider not found.');
    }

    const [linked] = await tx
      .select({ id: subscriptions.id })
      .from(subscriptions)
      .where(
        and(
          eq(subscriptions.workspaceId, workspaceId),
          eq(subscriptions.providerId, providerId),
          isNull(subscriptions.deletedAt)
        )
      )
      .limit(1);

    if (linked) {
      throw conflict(
        'PROVIDER_LINKED_TO_SUBSCRIPTIONS',
        'Reassign or delete linked subscriptions before removing this provider.'
      );
    }

    await tx
      .update(providers)
      .set({ deletedAt: new Date() })
      .where(and(eq(providers.workspaceId, workspaceId), eq(providers.id, providerId)));

    await writeAuditLog(tx, {
      workspaceId,
      actorUserId,
      action: 'provider.deleted',
      entityType: 'provider',
      entityId: providerId,
      beforeState: { name: existing.name },
      ...meta,
    });

    return { deleted: true };
  });
}

export async function listPaymentMethods(db: SubVaultDb, workspaceId: string) {
  return withWorkspaceTx(db, workspaceId, async (tx) => {
    const rows = await tx
      .select()
      .from(paymentMethods)
      .where(and(eq(paymentMethods.workspaceId, workspaceId), isNull(paymentMethods.deletedAt)))
      .orderBy(desc(paymentMethods.isDefault), asc(paymentMethods.name));
    return rows.map(serializePaymentMethod);
  });
}

function assertPciSafeFields(input: { name?: string; reference?: string; notes?: string }) {
  if (
    (input.name && containsSensitivePaymentData(input.name)) ||
    (input.reference && containsSensitivePaymentData(input.reference)) ||
    (input.notes && containsSensitivePaymentData(input.notes))
  ) {
    throw badRequest(
      'PCI_SENSITIVE_DATA_REJECTED',
      'Payment methods must not contain full card numbers (PAN), CVV/CVC codes, or PINs.'
    );
  }
}

export async function createPaymentMethod(
  db: SubVaultDb,
  workspaceId: string,
  actorUserId: string,
  input: {
    name: string;
    type: 'Credit Card' | 'Debit Card' | 'PayPal' | 'Bank Transfer' | 'Other';
    reference: string;
    last4?: string | null;
    cardBrand?: string | null;
    currency: CurrencyCode;
    expiryHint?: string | null;
    notes?: string;
    isDefault?: boolean;
  },
  meta: RequestMeta
) {
  assertPciSafeFields(input);
  return withWorkspaceTx(db, workspaceId, async (tx) => {
    if (input.isDefault) {
      await tx
        .update(paymentMethods)
        .set({ isDefault: false })
        .where(
          and(
            eq(paymentMethods.workspaceId, workspaceId),
            eq(paymentMethods.isDefault, true),
            isNull(paymentMethods.deletedAt)
          )
        );
    }

    const [created] = await tx
      .insert(paymentMethods)
      .values({
        workspaceId,
        name: input.name.trim(),
        type: input.type,
        reference: input.reference.trim(),
        last4: input.last4 ?? null,
        cardBrand: input.cardBrand ?? null,
        currency: input.currency,
        expiryHint: input.expiryHint ?? null,
        notes: input.notes?.trim() ?? '',
        isDefault: Boolean(input.isDefault),
      })
      .returning();

    await writeAuditLog(tx, {
      workspaceId,
      actorUserId,
      action: 'payment_method.created',
      entityType: 'payment_method',
      entityId: created!.id,
      afterState: { name: created!.name, type: created!.type, isDefault: created!.isDefault },
      ...meta,
    });

    return serializePaymentMethod(created!);
  });
}

export async function updatePaymentMethod(
  db: SubVaultDb,
  workspaceId: string,
  actorUserId: string,
  pmId: string,
  updates: {
    name?: string;
    type?: 'Credit Card' | 'Debit Card' | 'PayPal' | 'Bank Transfer' | 'Other';
    reference?: string;
    last4?: string | null;
    cardBrand?: string | null;
    currency?: CurrencyCode;
    expiryHint?: string | null;
    notes?: string;
    isDefault?: boolean;
  },
  meta: RequestMeta
) {
  assertUuid(pmId, 'INVALID_PAYMENT_METHOD_ID', 'Invalid payment method identifier.');
  assertPciSafeFields(updates);
  return withWorkspaceTx(db, workspaceId, async (tx) => {
    const [existing] = await tx
      .select()
      .from(paymentMethods)
      .where(
        and(
          eq(paymentMethods.workspaceId, workspaceId),
          eq(paymentMethods.id, pmId),
          isNull(paymentMethods.deletedAt)
        )
      )
      .limit(1);

    if (!existing) {
      throw notFound('PAYMENT_METHOD_NOT_FOUND', 'Payment method not found.');
    }

    if (updates.isDefault === true && !existing.isDefault) {
      await tx
        .update(paymentMethods)
        .set({ isDefault: false })
        .where(
          and(
            eq(paymentMethods.workspaceId, workspaceId),
            eq(paymentMethods.isDefault, true),
            isNull(paymentMethods.deletedAt)
          )
        );
    }

    const [updated] = await tx
      .update(paymentMethods)
      .set({
        ...(updates.name !== undefined ? { name: updates.name.trim() } : {}),
        ...(updates.type !== undefined ? { type: updates.type } : {}),
        ...(updates.reference !== undefined ? { reference: updates.reference.trim() } : {}),
        ...(updates.last4 !== undefined ? { last4: updates.last4 } : {}),
        ...(updates.cardBrand !== undefined ? { cardBrand: updates.cardBrand } : {}),
        ...(updates.currency !== undefined ? { currency: updates.currency } : {}),
        ...(updates.expiryHint !== undefined ? { expiryHint: updates.expiryHint } : {}),
        ...(updates.notes !== undefined ? { notes: updates.notes.trim() } : {}),
        ...(updates.isDefault !== undefined ? { isDefault: updates.isDefault } : {}),
      })
      .where(and(eq(paymentMethods.workspaceId, workspaceId), eq(paymentMethods.id, pmId)))
      .returning();

    await writeAuditLog(tx, {
      workspaceId,
      actorUserId,
      action: 'payment_method.updated',
      entityType: 'payment_method',
      entityId: pmId,
      beforeState: { name: existing.name, isDefault: existing.isDefault },
      afterState: { name: updated!.name, isDefault: updated!.isDefault },
      ...meta,
    });

    return serializePaymentMethod(updated!);
  });
}

export async function deletePaymentMethod(
  db: SubVaultDb,
  workspaceId: string,
  actorUserId: string,
  pmId: string,
  meta: RequestMeta
) {
  assertUuid(pmId, 'INVALID_PAYMENT_METHOD_ID', 'Invalid payment method identifier.');
  return withWorkspaceTx(db, workspaceId, async (tx) => {
    const [existing] = await tx
      .select()
      .from(paymentMethods)
      .where(
        and(
          eq(paymentMethods.workspaceId, workspaceId),
          eq(paymentMethods.id, pmId),
          isNull(paymentMethods.deletedAt)
        )
      )
      .limit(1);

    if (!existing) {
      throw notFound('PAYMENT_METHOD_NOT_FOUND', 'Payment method not found.');
    }

    await tx
      .update(subscriptions)
      .set({ paymentMethodId: null })
      .where(
        and(
          eq(subscriptions.workspaceId, workspaceId),
          eq(subscriptions.paymentMethodId, pmId),
          isNull(subscriptions.deletedAt)
        )
      );

    await tx
      .update(paymentMethods)
      .set({ deletedAt: new Date(), isDefault: false })
      .where(and(eq(paymentMethods.workspaceId, workspaceId), eq(paymentMethods.id, pmId)));

    await writeAuditLog(tx, {
      workspaceId,
      actorUserId,
      action: 'payment_method.deleted',
      entityType: 'payment_method',
      entityId: pmId,
      beforeState: { name: existing.name },
      ...meta,
    });

    return { deleted: true };
  });
}

export function serializeCategory(row: typeof categories.$inferSelect) {
  return {
    id: row.id,
    slug: row.slug ?? undefined,
    name: row.name,
    nameAr: row.nameAr,
    description: row.description,
    color: row.color,
    icon: row.icon,
    isDefault: row.isDefault,
  };
}

export function serializeProvider(row: typeof providers.$inferSelect) {
  return {
    id: row.id,
    name: row.name,
    logoText: row.logoText,
    logoColor: row.logoColor,
    logoUrl: row.logoUrl ?? undefined,
    website: row.website,
    supportContact: row.supportContact,
    categoryId: row.defaultCategoryId ?? '',
    notes: row.notes,
    createdAt: row.createdAt.toISOString().slice(0, 10),
  };
}

export function serializePaymentMethod(row: typeof paymentMethods.$inferSelect) {
  return {
    id: row.id,
    name: row.name,
    type: row.type,
    reference: row.reference,
    last4: row.last4 ?? undefined,
    cardBrand: row.cardBrand ?? undefined,
    currency: row.currency as CurrencyCode,
    expiryHint: row.expiryHint ?? undefined,
    notes: row.notes,
    isDefault: row.isDefault,
    createdAt: row.createdAt.toISOString().slice(0, 10),
  };
}
