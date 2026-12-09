import crypto from 'node:crypto';
import path from 'node:path';
import { and, desc, eq, isNull } from 'drizzle-orm';
import { withWorkspaceTx, type SubVaultDb } from '../../db/index.js';
import { invoiceAttachments, subscriptions } from '../../db/schema/index.js';
import { writeAuditLog, type RequestMeta } from '../../shared/audit.js';
import { badRequest, notFound } from '../../shared/errors.js';
import type { ObjectStorageDriver } from '../../shared/storage.js';
import { assertUuid } from '../../shared/workspaceHelpers.js';
import { serializeAttachment } from '../subscriptions/subscriptions.service.js';

const ALLOWED_MIMES = new Set(['application/pdf', 'image/png', 'image/jpeg', 'image/webp']);
const MAX_SIZE_BYTES = 10 * 1024 * 1024; // 10 MB

function decodeBase64OrDataUrl(raw: string): { buffer: Buffer; detectedMime?: string } {
  const trimmed = raw.trim();
  const dataUrlMatch = /^data:([^;,]+);base64,([A-Za-z0-9+/=\r\n]+)$/.exec(trimmed);
  if (dataUrlMatch) {
    return {
      detectedMime: dataUrlMatch[1]?.toLowerCase(),
      buffer: Buffer.from(dataUrlMatch[2]!.replace(/\s+/g, ''), 'base64'),
    };
  }
  return {
    buffer: Buffer.from(trimmed.replace(/\s+/g, ''), 'base64'),
  };
}

function sanitizeFileName(rawName: string): string {
  const base = path.basename(rawName).replace(/[^a-zA-Z0-9._-]/g, '_');
  return base.slice(0, 200) || 'invoice-attachment';
}

export async function uploadSubscriptionAttachment(
  db: SubVaultDb,
  storage: ObjectStorageDriver,
  workspaceId: string,
  actorUserId: string,
  subscriptionId: string,
  input: {
    fileName: string;
    mimeType?: string;
    dataBase64: string;
    paymentRecordId?: string | null;
  },
  meta: RequestMeta
) {
  assertUuid(subscriptionId, 'INVALID_SUBSCRIPTION_ID', 'Invalid subscription identifier.');

  const { buffer, detectedMime } = decodeBase64OrDataUrl(input.dataBase64);
  const mimeType = (input.mimeType || detectedMime || '').toLowerCase().trim();

  if (!ALLOWED_MIMES.has(mimeType)) {
    throw badRequest(
      'UNSUPPORTED_MIME_TYPE',
      'Only PDF, PNG, JPEG, and WEBP invoice attachments are allowed.'
    );
  }
  if (buffer.length === 0 || buffer.length > MAX_SIZE_BYTES) {
    throw badRequest(
      'INVALID_ATTACHMENT_SIZE',
      'Attachment size must be between 1 byte and 10 MB.'
    );
  }

  const safeName = sanitizeFileName(input.fileName);
  const checksum = crypto.createHash('sha256').update(buffer).digest('hex');
  const storageKey = `${workspaceId}/subscriptions/${subscriptionId}/${crypto.randomUUID()}-${safeName}`;

  await storage.putObject(storageKey, buffer, mimeType);

  try {
    return await withWorkspaceTx(db, workspaceId, async (tx) => {
      const [sub] = await tx
        .select({ id: subscriptions.id })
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

      if (input.paymentRecordId) {
        assertUuid(input.paymentRecordId, 'INVALID_PAYMENT_ID', 'Invalid payment record identifier.');
      }

      const [created] = await tx
        .insert(invoiceAttachments)
        .values({
          workspaceId,
          subscriptionId,
          paymentRecordId: input.paymentRecordId ?? null,
          fileName: safeName,
          mimeType,
          sizeBytes: buffer.length,
          storageKey,
          sha256Checksum: checksum,
          uploadedBy: actorUserId,
        })
        .returning();

      await writeAuditLog(tx, {
        workspaceId,
        actorUserId,
        action: 'attachment.uploaded',
        entityType: 'invoice_attachment',
        entityId: created!.id,
        afterState: {
          subscriptionId,
          fileName: safeName,
          mimeType,
          sizeBytes: buffer.length,
          sha256Checksum: checksum,
        },
        ...meta,
      });

      return serializeAttachment(created!, workspaceId);
    });
  } catch (err) {
    await storage.deleteObject(storageKey).catch(() => {});
    throw err;
  }
}

export async function getAttachmentContent(
  db: SubVaultDb,
  storage: ObjectStorageDriver,
  workspaceId: string,
  attachmentId: string
) {
  assertUuid(attachmentId, 'INVALID_ATTACHMENT_ID', 'Invalid attachment identifier.');

  const row = await withWorkspaceTx(db, workspaceId, async (tx) => {
    const [found] = await tx
      .select()
      .from(invoiceAttachments)
      .where(
        and(eq(invoiceAttachments.workspaceId, workspaceId), eq(invoiceAttachments.id, attachmentId))
      )
      .limit(1);
    return found ?? null;
  });

  if (!row) {
    throw notFound('ATTACHMENT_NOT_FOUND', 'Invoice attachment not found.');
  }

  const data = await storage.getObject(row.storageKey);
  if (!data) {
    throw notFound('ATTACHMENT_OBJECT_MISSING', 'Attachment binary is missing in object storage.');
  }

  return {
    attachment: row,
    data,
  };
}

export async function listSubscriptionAttachments(
  db: SubVaultDb,
  workspaceId: string,
  subscriptionId: string
) {
  assertUuid(subscriptionId, 'INVALID_SUBSCRIPTION_ID', 'Invalid subscription identifier.');
  return withWorkspaceTx(db, workspaceId, async (tx) => {
    const rows = await tx
      .select()
      .from(invoiceAttachments)
      .where(
        and(
          eq(invoiceAttachments.workspaceId, workspaceId),
          eq(invoiceAttachments.subscriptionId, subscriptionId)
        )
      )
      .orderBy(desc(invoiceAttachments.uploadedAt));
    return rows.map((r) => serializeAttachment(r, workspaceId));
  });
}

export async function deleteAttachment(
  db: SubVaultDb,
  storage: ObjectStorageDriver,
  workspaceId: string,
  actorUserId: string,
  attachmentId: string,
  meta: RequestMeta
) {
  assertUuid(attachmentId, 'INVALID_ATTACHMENT_ID', 'Invalid attachment identifier.');
  const deleted = await withWorkspaceTx(db, workspaceId, async (tx) => {
    const [existing] = await tx
      .select()
      .from(invoiceAttachments)
      .where(
        and(eq(invoiceAttachments.workspaceId, workspaceId), eq(invoiceAttachments.id, attachmentId))
      )
      .limit(1);

    if (!existing) {
      throw notFound('ATTACHMENT_NOT_FOUND', 'Invoice attachment not found.');
    }

    await tx
      .delete(invoiceAttachments)
      .where(
        and(eq(invoiceAttachments.workspaceId, workspaceId), eq(invoiceAttachments.id, attachmentId))
      );

    await writeAuditLog(tx, {
      workspaceId,
      actorUserId,
      action: 'attachment.deleted',
      entityType: 'invoice_attachment',
      entityId: attachmentId,
      beforeState: { fileName: existing.fileName, subscriptionId: existing.subscriptionId },
      ...meta,
    });

    return existing;
  });

  await storage.deleteObject(deleted.storageKey).catch(() => {});
  return { deleted: true };
}
