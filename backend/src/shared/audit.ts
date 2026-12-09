import type { Request } from 'express';
import { withGlobalAuditTx, type SubVaultDb } from '../db/index.js';
import { auditLogs } from '../db/schema/index.js';

const SENSITIVE_KEY_PATTERN =
  /(password|secret|token|apikey|cvv|cvc|pan|cardnumber|privatekey|totp|wrappeddek|ciphertext)/i;

export function redactAuditPayload(
  value: Record<string, unknown> | null | undefined
): Record<string, unknown> | null {
  if (!value) return null;

  const walk = (input: unknown): unknown => {
    if (Array.isArray(input)) {
      return input.map(walk);
    }
    if (input && typeof input === 'object') {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(input as Record<string, unknown>)) {
        out[k] = SENSITIVE_KEY_PATTERN.test(k) ? '[REDACTED]' : walk(v);
      }
      return out;
    }
    return input;
  };

  return walk(value) as Record<string, unknown>;
}

export interface RequestMeta {
  ipAddress: string | null;
  userAgent: string | null;
  requestId: string;
}

export function extractRequestMeta(req: Request): RequestMeta {
  const rawIp = req.ip?.trim() || null;
  const normalizedIp = rawIp?.startsWith('::ffff:') ? rawIp.slice(7) : rawIp;
  return {
    ipAddress: normalizedIp || null,
    userAgent: req.header('user-agent')?.slice(0, 500) || null,
    requestId: req.requestId || 'req_unknown',
  };
}

export interface AuditEntryInput {
  workspaceId: string | null;
  actorUserId: string | null;
  action: string;
  entityType: string;
  entityId?: string | null;
  beforeState?: Record<string, unknown> | null;
  afterState?: Record<string, unknown> | null;
  ipAddress?: string | null;
  userAgent?: string | null;
  requestId: string;
}

type DbOrTx = Pick<SubVaultDb, 'insert'>;

/**
 * Writes an immutable audit log entry inside an existing transaction (such as `withWorkspaceTx`).
 */
export async function writeAuditLog(executor: DbOrTx, entry: AuditEntryInput): Promise<void> {
  await executor.insert(auditLogs).values({
    workspaceId: entry.workspaceId,
    actorUserId: entry.actorUserId,
    action: entry.action,
    entityType: entry.entityType,
    entityId: entry.entityId ?? null,
    beforeState: redactAuditPayload(entry.beforeState),
    afterState: redactAuditPayload(entry.afterState),
    ipAddress: entry.ipAddress ?? null,
    userAgent: entry.userAgent ?? null,
    requestId: entry.requestId,
  });
}

/**
 * Writes a global (workspace_id IS NULL) audit log entry for pre-workspace auth events.
 */
export async function writeGlobalAuditLog(
  db: SubVaultDb,
  entry: Omit<AuditEntryInput, 'workspaceId'>
): Promise<void> {
  await withGlobalAuditTx(db, async (tx) => {
    await writeAuditLog(tx, { ...entry, workspaceId: null });
  });
}
