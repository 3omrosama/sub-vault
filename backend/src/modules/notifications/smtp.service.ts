import { and, desc, eq, isNull } from 'drizzle-orm';
import type { AppEnv } from '../../config/env.js';
import { withWorkspaceTx, type SubVaultDb } from '../../db/index.js';
import {
  secretAccessLogs,
  secretEntries,
  secretVersions,
  workspaceMembers,
  workspaceNotificationChannels,
  workspaces,
} from '../../db/schema/index.js';
import { writeAuditLog, type RequestMeta } from '../../shared/audit.js';
import { AppError, badRequest } from '../../shared/errors.js';
import {
  sendSmtpMail,
  verifySmtpConnection,
  type SmtpConfig,
  type SmtpEncryptionMode,
} from '../../shared/smtpTransport.js';
import { decryptSecretPayload, encryptSecretPayload } from '../../shared/vaultCrypto.js';
import type { WorkspaceTx } from '../../shared/workspaceHelpers.js';

const SMTP_SECRET_ENTRY_NAME = '__workspace_smtp_credentials__';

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

export interface UpsertSmtpSettingsInput {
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

export interface TestSmtpSettingsInput {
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

interface StoredRoutingConfig {
  host?: string;
  port?: number;
  encryption?: SmtpEncryptionMode;
  username?: string;
  senderName?: string;
  senderEmail?: string;
}

function parseRoutingConfig(raw: Record<string, unknown> | null | undefined): {
  host: string;
  port: number;
  encryption: SmtpEncryptionMode;
  username: string;
  senderName: string;
  senderEmail: string;
} {
  const cfg = (raw ?? {}) as StoredRoutingConfig;
  const enc = cfg.encryption;
  const validEncryption: SmtpEncryptionMode =
    enc === 'none' || enc === 'ssl_tls' || enc === 'starttls' ? enc : 'starttls';
  const port =
    typeof cfg.port === 'number' && Number.isInteger(cfg.port) && cfg.port >= 1 && cfg.port <= 65535
      ? cfg.port
      : 587;

  return {
    host: typeof cfg.host === 'string' ? cfg.host : '',
    port,
    encryption: validEncryption,
    username: typeof cfg.username === 'string' ? cfg.username : '',
    senderName: typeof cfg.senderName === 'string' ? cfg.senderName : 'SubVault Alerts',
    senderEmail: typeof cfg.senderEmail === 'string' ? cfg.senderEmail : '',
  };
}

async function findWorkspaceEmailChannelTx(tx: WorkspaceTx, workspaceId: string) {
  const [channel] = await tx
    .select()
    .from(workspaceNotificationChannels)
    .where(
      and(
        eq(workspaceNotificationChannels.workspaceId, workspaceId),
        eq(workspaceNotificationChannels.channelType, 'email')
      )
    )
    .orderBy(desc(workspaceNotificationChannels.updatedAt))
    .limit(1);

  return channel ?? null;
}

async function decryptSecretForChannelTx(
  tx: WorkspaceTx,
  workspaceId: string,
  configSecretId: string,
  kek: string
): Promise<string | undefined> {
  const [entry] = await tx
    .select()
    .from(secretEntries)
    .where(
      and(
        eq(secretEntries.id, configSecretId),
        eq(secretEntries.workspaceId, workspaceId),
        isNull(secretEntries.deletedAt)
      )
    )
    .limit(1);

  if (!entry) return undefined;

  const [versionRow] = await tx
    .select()
    .from(secretVersions)
    .where(
      and(
        eq(secretVersions.secretId, entry.id),
        eq(secretVersions.workspaceId, workspaceId),
        eq(secretVersions.version, entry.currentVersion),
        isNull(secretVersions.shreddedAt)
      )
    )
    .limit(1);

  if (!versionRow) return undefined;

  return decryptSecretPayload(
    {
      encryptedPayload: versionRow.encryptedPayload,
      payloadIv: versionRow.payloadIv,
      payloadAuthTag: versionRow.payloadAuthTag,
      wrappedDek: versionRow.wrappedDek,
      dekIv: versionRow.dekIv,
      dekAuthTag: versionRow.dekAuthTag,
    },
    kek
  );
}

export async function getWorkspaceSmtpSettings(
  db: SubVaultDb,
  workspaceId: string
): Promise<SmtpSettingsDto> {
  return withWorkspaceTx(db, workspaceId, async (tx) => {
    const channel = await findWorkspaceEmailChannelTx(tx, workspaceId);
    if (!channel) {
      return {
        configured: false,
        isEnabled: false,
        host: '',
        port: 587,
        encryption: 'starttls',
        username: '',
        senderName: 'SubVault',
        senderEmail: '',
        hasPassword: false,
        updatedAt: null,
      };
    }

    const parsed = parseRoutingConfig(channel.routingConfig);
    return {
      configured: Boolean(parsed.host && parsed.senderEmail),
      isEnabled: channel.isEnabled,
      host: parsed.host,
      port: parsed.port,
      encryption: parsed.encryption,
      username: parsed.username,
      senderName: parsed.senderName,
      senderEmail: parsed.senderEmail,
      hasPassword: Boolean(channel.configSecretId),
      updatedAt: channel.updatedAt.toISOString(),
    };
  });
}

export async function upsertWorkspaceSmtpSettings(
  db: SubVaultDb,
  env: AppEnv,
  workspaceId: string,
  actorUserId: string,
  input: UpsertSmtpSettingsInput,
  meta: RequestMeta
): Promise<SmtpSettingsDto> {
  return withWorkspaceTx(db, workspaceId, async (tx) => {
    const existingChannel = await findWorkspaceEmailChannelTx(tx, workspaceId);
    let configSecretId = existingChannel?.configSecretId ?? null;
    const now = new Date();

    const rawPassword = input.password?.trim() ?? '';
    const usernameHint = input.username?.trim().slice(0, 120) || null;

    if (input.clearPassword) {
      configSecretId = null;
    } else if (rawPassword.length > 0) {
      const envelope = encryptSecretPayload(rawPassword, env.VAULT_KEK, 'v1');

      const [existingEntry] = await tx
        .select()
        .from(secretEntries)
        .where(
          and(
            eq(secretEntries.workspaceId, workspaceId),
            eq(secretEntries.name, SMTP_SECRET_ENTRY_NAME),
            isNull(secretEntries.deletedAt)
          )
        )
        .limit(1);

      if (existingEntry) {
        const nextVersion = existingEntry.currentVersion + 1;
        await tx
          .update(secretEntries)
          .set({
            currentVersion: nextVersion,
            usernameHint,
            lastRotatedAt: now,
            updatedBy: actorUserId,
            updatedAt: now,
          })
          .where(eq(secretEntries.id, existingEntry.id));

        await tx.insert(secretVersions).values({
          secretId: existingEntry.id,
          workspaceId,
          version: nextVersion,
          kekVersion: envelope.kekVersion,
          wrappedDek: envelope.wrappedDek,
          dekIv: envelope.dekIv,
          dekAuthTag: envelope.dekAuthTag,
          encryptedPayload: envelope.encryptedPayload,
          payloadIv: envelope.payloadIv,
          payloadAuthTag: envelope.payloadAuthTag,
          createdBy: actorUserId,
        });

        await tx.insert(secretAccessLogs).values({
          workspaceId,
          secretId: existingEntry.id,
          secretNameSnapshot: existingEntry.name,
          secretVersion: nextVersion,
          actorUserId,
          action: 'rotated',
          reason: 'SMTP password updated in Workspace Settings',
          ipAddress: meta.ipAddress ?? null,
          userAgent: meta.userAgent ?? null,
          requestId: meta.requestId,
        });

        configSecretId = existingEntry.id;
      } else {
        const [createdEntry] = await tx
          .insert(secretEntries)
          .values({
            workspaceId,
            name: SMTP_SECRET_ENTRY_NAME,
            secretType: 'other',
            usernameHint,
            currentVersion: 1,
            createdBy: actorUserId,
            updatedBy: actorUserId,
          })
          .returning();

        await tx.insert(secretVersions).values({
          secretId: createdEntry!.id,
          workspaceId,
          version: 1,
          kekVersion: envelope.kekVersion,
          wrappedDek: envelope.wrappedDek,
          dekIv: envelope.dekIv,
          dekAuthTag: envelope.dekAuthTag,
          encryptedPayload: envelope.encryptedPayload,
          payloadIv: envelope.payloadIv,
          payloadAuthTag: envelope.payloadAuthTag,
          createdBy: actorUserId,
        });

        await tx.insert(secretAccessLogs).values({
          workspaceId,
          secretId: createdEntry!.id,
          secretNameSnapshot: createdEntry!.name,
          secretVersion: 1,
          actorUserId,
          action: 'created',
          reason: 'SMTP password stored in Workspace Settings',
          ipAddress: meta.ipAddress ?? null,
          userAgent: meta.userAgent ?? null,
          requestId: meta.requestId,
        });

        configSecretId = createdEntry!.id;
      }
    }

    const routingConfig = {
      host: input.host.trim(),
      port: input.port,
      encryption: input.encryption,
      username: input.username?.trim() ?? '',
      senderName: input.senderName.trim(),
      senderEmail: input.senderEmail.trim().toLowerCase(),
    };

    let savedChannel;
    if (existingChannel) {
      const [updated] = await tx
        .update(workspaceNotificationChannels)
        .set({
          displayName: 'Workspace SMTP',
          isEnabled: input.isEnabled,
          configSecretId,
          routingConfig,
          updatedAt: now,
        })
        .where(eq(workspaceNotificationChannels.id, existingChannel.id))
        .returning();
      savedChannel = updated!;
    } else {
      const [inserted] = await tx
        .insert(workspaceNotificationChannels)
        .values({
          workspaceId,
          channelType: 'email',
          displayName: 'Workspace SMTP',
          isEnabled: input.isEnabled,
          configSecretId,
          routingConfig,
        })
        .returning();
      savedChannel = inserted!;
    }

    await writeAuditLog(tx, {
      workspaceId,
      actorUserId,
      action: 'workspace.smtp_updated',
      entityType: 'notification_channel',
      entityId: savedChannel.id,
      afterState: {
        isEnabled: savedChannel.isEnabled,
        host: routingConfig.host,
        port: routingConfig.port,
        encryption: routingConfig.encryption,
        username: routingConfig.username,
        senderName: routingConfig.senderName,
        senderEmail: routingConfig.senderEmail,
        hasPassword: Boolean(configSecretId),
      },
      ...meta,
    });

    return {
      configured: Boolean(routingConfig.host && routingConfig.senderEmail),
      isEnabled: savedChannel.isEnabled,
      host: routingConfig.host,
      port: routingConfig.port,
      encryption: routingConfig.encryption,
      username: routingConfig.username,
      senderName: routingConfig.senderName,
      senderEmail: routingConfig.senderEmail,
      hasPassword: Boolean(configSecretId),
      updatedAt: savedChannel.updatedAt.toISOString(),
    };
  });
}

export async function testWorkspaceSmtpSettings(
  db: SubVaultDb,
  env: AppEnv,
  workspaceId: string,
  actorUserId: string,
  input: TestSmtpSettingsInput,
  meta: RequestMeta
) {
  const resolvedConfig = await withWorkspaceTx(db, workspaceId, async (tx) => {
    const existingChannel = await findWorkspaceEmailChannelTx(tx, workspaceId);
    const savedParsed = parseRoutingConfig(existingChannel?.routingConfig);

    const draft = input.draftConfig;
    const host = (draft?.host ?? savedParsed.host).trim();
    const port = draft?.port ?? savedParsed.port;
    const encryption = draft?.encryption ?? savedParsed.encryption;
    const username = (draft?.username ?? savedParsed.username).trim();
    const senderName = (draft?.senderName ?? savedParsed.senderName).trim() || 'SubVault';
    const senderEmail = (draft?.senderEmail ?? savedParsed.senderEmail).trim().toLowerCase();

    if (!host || !senderEmail) {
      throw badRequest(
        'SMTP_CONFIG_INCOMPLETE',
        'SMTP Host and Sender Email are required before testing the connection.'
      );
    }

    let password = draft?.password?.trim();
    if (!password && existingChannel?.configSecretId) {
      password = await decryptSecretForChannelTx(
        tx,
        workspaceId,
        existingChannel.configSecretId,
        env.VAULT_KEK
      );
    }

    return {
      host,
      port,
      encryption,
      username: username || undefined,
      password: password || undefined,
      senderName,
      senderEmail,
    } satisfies SmtpConfig;
  });

  try {
    if (input.mode === 'verify') {
      const verifyResult = await verifySmtpConnection(resolvedConfig);
      return {
        ok: true,
        mode: 'verify' as const,
        serverBanner: verifyResult.serverBanner,
        latencyMs: verifyResult.latencyMs,
      };
    }

    const recipientEmail = input.recipientEmail?.trim().toLowerCase();
    if (!recipientEmail) {
      throw badRequest('RECIPIENT_EMAIL_REQUIRED', 'A recipient email address is required to send a test email.');
    }

    const sendResult = await sendSmtpMail(resolvedConfig, {
      to: recipientEmail,
      subject: 'SubVault — SMTP Configuration Test',
      text: [
        'Hello,',
        '',
        'This is an automated test email from your self-hosted SubVault workspace.',
        `SMTP Host: ${resolvedConfig.host}:${resolvedConfig.port} (${resolvedConfig.encryption.toUpperCase()})`,
        `Sender: ${resolvedConfig.senderName} <${resolvedConfig.senderEmail}>`,
        '',
        'Your SMTP configuration is working properly.',
      ].join('\n'),
      html: [
        '<div style="font-family: Inter, -apple-system, BlinkMacSystemFont, sans-serif; max-width: 560px; margin: 0 auto; padding: 24px; background: #0f172a; color: #f8fafc; border-radius: 12px; border: 1px solid #1e293b;">',
        '<h2 style="margin: 0 0 12px; font-size: 18px; color: #38bdf8;">SubVault — SMTP Configuration Verified</h2>',
        '<p style="margin: 0 0 16px; font-size: 14px; line-height: 1.6; color: #cbd5e1;">This is a test email from your self-hosted <strong>SubVault</strong> deployment confirming that your outgoing email delivery is active.</p>',
        `<div style="padding: 12px 16px; background: #1e293b; border-radius: 8px; font-size: 13px; color: #94a3b8;">`,
        `<div><strong>Host:</strong> ${resolvedConfig.host}:${resolvedConfig.port} (${resolvedConfig.encryption.toUpperCase()})</div>`,
        `<div><strong>Sender:</strong> ${resolvedConfig.senderName} &lt;${resolvedConfig.senderEmail}&gt;</div>`,
        '</div>',
        '</div>',
      ].join(''),
    });

    await withWorkspaceTx(db, workspaceId, async (tx) => {
      await writeAuditLog(tx, {
        workspaceId,
        actorUserId,
        action: 'workspace.smtp_test_sent',
        entityType: 'notification_channel',
        afterState: {
          recipientEmail,
          host: resolvedConfig.host,
          port: resolvedConfig.port,
          messageId: sendResult.messageId,
        },
        ...meta,
      });
    });

    return {
      ok: true,
      mode: 'send_test' as const,
      recipientEmail,
      messageId: sendResult.messageId,
    };
  } catch (err) {
    if (err instanceof AppError) throw err;
    const rawMsg = err instanceof Error ? err.message : 'SMTP communication error';
    throw badRequest('SMTP_CONNECTION_FAILED', `SMTP operation failed: ${rawMsg}`);
  }
}

/**
 * Resolves an active, enabled SMTP configuration for transactional emails
 * (such as 6-digit email verification codes and password recovery links).
 * Evaluates workspace channels inside `withWorkspaceTx` to satisfy PostgreSQL RLS policies.
 */
export async function resolveActiveSmtpConfigForUser(
  db: SubVaultDb,
  env: AppEnv,
  userId: string,
  preferredWorkspaceId?: string | null
): Promise<{ workspaceId: string; config: SmtpConfig } | null> {
  const memberRows = await db
    .select({ workspaceId: workspaceMembers.workspaceId })
    .from(workspaceMembers)
    .where(eq(workspaceMembers.userId, userId));

  const allWorkspaceRows = await db
    .select({ workspaceId: workspaces.id })
    .from(workspaces)
    .where(isNull(workspaces.archivedAt));

  const orderedWorkspaceIds: string[] = [];
  const seen = new Set<string>();

  const pushCandidate = (id: string | null | undefined) => {
    if (id && !seen.has(id)) {
      seen.add(id);
      orderedWorkspaceIds.push(id);
    }
  };

  pushCandidate(preferredWorkspaceId);
  for (const m of memberRows) pushCandidate(m.workspaceId);
  for (const w of allWorkspaceRows) pushCandidate(w.workspaceId);

  for (const wsId of orderedWorkspaceIds) {
    const resolved = await withWorkspaceTx(db, wsId, async (tx) => {
      const channel = await findWorkspaceEmailChannelTx(tx, wsId);
      if (!channel || !channel.isEnabled) return null;

      const parsed = parseRoutingConfig(channel.routingConfig);
      if (!parsed.host || !parsed.senderEmail) return null;

      let password: string | undefined;
      if (channel.configSecretId) {
        password = await decryptSecretForChannelTx(
          tx,
          wsId,
          channel.configSecretId,
          env.VAULT_KEK
        );
      }

      return {
        workspaceId: wsId,
        config: {
          host: parsed.host,
          port: parsed.port,
          encryption: parsed.encryption,
          username: parsed.username || undefined,
          password: password || undefined,
          senderName: parsed.senderName || 'SubVault',
          senderEmail: parsed.senderEmail,
        } satisfies SmtpConfig,
      };
    });

    if (resolved) {
      return resolved;
    }
  }

  return null;
}
