import { and, desc, eq, isNull } from 'drizzle-orm';
import type { AppEnv } from '../../config/env.js';
import { withWorkspaceTx, type SubVaultDb } from '../../db/index.js';
import {
  organizations,
  secretAccessLogs,
  secretEntries,
  secretVersions,
  users,
  workspaceMembers,
  workspaceNotificationChannels,
  workspaces,
} from '../../db/schema/index.js';
import { hasPermission, isWorkspaceRole } from '../../rbac/permissions.js';
import { writeAuditLog, type RequestMeta } from '../../shared/audit.js';
import { AppError, badRequest, forbidden } from '../../shared/errors.js';
import { escapeHtml } from '../../shared/html.js';
import {
  sendSmtpMail,
  verifySmtpConnection,
  type SmtpConfig,
  type SmtpEncryptionMode,
} from '../../shared/smtpTransport.js';
import { decryptSecretPayload, encryptSecretPayload } from '../../shared/vaultCrypto.js';
import type { WorkspaceTx } from '../../shared/workspaceHelpers.js';

const SMTP_SECRET_ENTRY_NAME = '__workspace_smtp_credentials__';
const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function sanitizeSmtpErrorMessage(
  err: unknown,
  config?: Pick<SmtpConfig, 'username' | 'password'>
): string {
  let message = err instanceof Error ? err.message : 'SMTP communication error';
  const sensitiveValues = new Set<string>();

  const password = config?.password?.trim();
  if (password) {
    sensitiveValues.add(password);
    sensitiveValues.add(Buffer.from(password, 'utf8').toString('base64'));
    const username = config?.username?.trim();
    if (username) {
      sensitiveValues.add(Buffer.from(`\u0000${username}\u0000${password}`, 'utf8').toString('base64'));
    }
  }

  for (const secret of sensitiveValues) {
    if (secret.length > 0 && message.includes(secret)) {
      message = message.split(secret).join('[REDACTED]');
    }
  }

  return message;
}

/**
 * Resolves the dedicated system SMTP transport configured exclusively via
 * server-side environment variables and Docker Secrets (`SYSTEM_SMTP_*`).
 * Never reads or falls back to any tenant or workspace SMTP configuration.
 */
export function resolveSystemSmtpConfig(env: AppEnv): SmtpConfig | null {
  const host = env.SYSTEM_SMTP_HOST?.trim();
  const senderEmail = env.SYSTEM_SMTP_SENDER_EMAIL?.trim().toLowerCase();
  if (!host || !senderEmail) {
    return null;
  }

  const username = env.SYSTEM_SMTP_USERNAME?.trim();
  const password = env.SYSTEM_SMTP_PASSWORD?.trim();
  const senderName = env.SYSTEM_SMTP_SENDER_NAME?.trim() || 'SubVault';

  return {
    host,
    port: env.SYSTEM_SMTP_PORT,
    encryption: env.SYSTEM_SMTP_ENCRYPTION,
    username: username || undefined,
    password: password || undefined,
    senderName,
    senderEmail,
  };
}

/**
 * Enforces fail-closed tenant and organization isolation before any workspace SMTP
 * configuration or encrypted credential is read, updated, or decrypted.
 */
export async function assertAuthorizedWorkspaceSmtpAccess(
  db: SubVaultDb,
  workspaceId: string,
  actorUserId: string,
  options: { requireManagePermission?: boolean } = {}
): Promise<void> {
  if (!UUID_REGEX.test(workspaceId) || !UUID_REGEX.test(actorUserId)) {
    throw forbidden('You do not have access to this workspace.');
  }

  const [record] = await db
    .select({
      workspaceId: workspaces.id,
      workspaceType: workspaces.type,
      workspaceArchivedAt: workspaces.archivedAt,
      workspaceOrganizationId: workspaces.organizationId,
      role: workspaceMembers.role,
      userIsActive: users.isActive,
      userSuspendedAt: users.suspendedAt,
      userOrganizationId: users.organizationId,
      userPlatformRole: users.platformRole,
    })
    .from(workspaceMembers)
    .innerJoin(workspaces, eq(workspaceMembers.workspaceId, workspaces.id))
    .innerJoin(users, eq(workspaceMembers.userId, users.id))
    .where(
      and(
        eq(workspaceMembers.workspaceId, workspaceId),
        eq(workspaceMembers.userId, actorUserId)
      )
    )
    .limit(1);

  if (!record) {
    throw forbidden('You do not have access to this workspace.');
  }

  if (!record.userIsActive || record.userSuspendedAt !== null) {
    throw forbidden('Account is inactive or suspended.');
  }

  if (record.workspaceArchivedAt !== null) {
    throw new AppError({
      statusCode: 403,
      code: 'WORKSPACE_ARCHIVED',
      message: 'This workspace is archived and cannot use SMTP settings.',
    });
  }

  if (!isWorkspaceRole(record.role)) {
    throw forbidden('Unrecognized workspace role.');
  }

  if (
    options.requireManagePermission &&
    !hasPermission(record.role, 'workspace:manage_settings')
  ) {
    throw forbidden('Missing required workspace permission: workspace:manage_settings');
  }

  // Organization Isolation Policy:
  // Users assigned to an organization may ONLY access SMTP in workspaces belonging
  // to that same active organization (never personal workspaces or other organizations).
  if (record.userOrganizationId !== null) {
    if (record.workspaceOrganizationId === null) {
      throw new AppError({
        statusCode: 403,
        code: 'ORGANIZATION_WORKSPACE_REQUIRED',
        message:
          'Users assigned to an organization may only use SMTP in workspaces belonging to their active organization.',
      });
    }

    if (record.userOrganizationId !== record.workspaceOrganizationId) {
      throw forbidden('Cross-organization workspace SMTP access is prohibited.');
    }

    const [org] = await db
      .select({
        id: organizations.id,
        status: organizations.status,
        suspendedAt: organizations.suspendedAt,
      })
      .from(organizations)
      .where(eq(organizations.id, record.workspaceOrganizationId))
      .limit(1);

    if (!org || org.status !== 'active' || org.suspendedAt !== null) {
      throw new AppError({
        statusCode: 403,
        code: 'ORGANIZATION_INACTIVE',
        message: 'Organization is inactive or suspended.',
      });
    }
    return;
  }

  // User is not assigned to an organization (standalone personal user or unassigned Platform Super Admin)
  if (record.workspaceOrganizationId !== null) {
    if (record.userPlatformRole !== 'super_admin') {
      throw forbidden('Cross-organization workspace SMTP access is prohibited.');
    }

    const [org] = await db
      .select({
        id: organizations.id,
        status: organizations.status,
        suspendedAt: organizations.suspendedAt,
      })
      .from(organizations)
      .where(eq(organizations.id, record.workspaceOrganizationId))
      .limit(1);

    if (!org || org.status !== 'active' || org.suspendedAt !== null) {
      throw new AppError({
        statusCode: 403,
        code: 'ORGANIZATION_INACTIVE',
        message: 'Organization is inactive or suspended.',
      });
    }
    return;
  }

  if (record.workspaceType === 'company') {
    throw new AppError({
      statusCode: 403,
      code: 'ORGANIZATION_REQUIRED',
      message: 'Company workspace must belong to an active organization to use SMTP.',
    });
  }
}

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
  workspaceId: string,
  actorUserId: string
): Promise<SmtpSettingsDto> {
  await assertAuthorizedWorkspaceSmtpAccess(db, workspaceId, actorUserId, {
    requireManagePermission: true,
  });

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
  await assertAuthorizedWorkspaceSmtpAccess(db, workspaceId, actorUserId, {
    requireManagePermission: true,
  });

  const rawPassword = input.password?.trim() ?? '';
  if (input.clearPassword && rawPassword.length > 0) {
    throw badRequest(
      'SMTP_PASSWORD_CLEAR_CONFLICT',
      'Cannot set clearPassword=true while providing a non-empty SMTP password.'
    );
  }

  return withWorkspaceTx(db, workspaceId, async (tx) => {
    const existingChannel = await findWorkspaceEmailChannelTx(tx, workspaceId);
    let configSecretId = existingChannel?.configSecretId ?? null;
    const now = new Date();

    const nextHost = input.host.trim();
    const nextUsername = input.username?.trim() ?? '';
    const usernameHint = nextUsername.slice(0, 120) || null;

    if (existingChannel?.configSecretId) {
      const savedParsed = parseRoutingConfig(existingChannel.routingConfig);
      const targetChanged =
        nextHost.toLowerCase() !== savedParsed.host.trim().toLowerCase() ||
        input.port !== savedParsed.port ||
        input.encryption !== savedParsed.encryption ||
        nextUsername !== savedParsed.username.trim();

      if (targetChanged && rawPassword.length === 0 && !input.clearPassword) {
        throw badRequest(
          'SMTP_PASSWORD_REQUIRED_FOR_TARGET_CHANGE',
          'Saved SMTP credentials cannot be reused when host, port, encryption, or username is modified. Provide a new password or clear the saved password.'
        );
      }
    }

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
  await assertAuthorizedWorkspaceSmtpAccess(db, workspaceId, actorUserId, {
    requireManagePermission: true,
  });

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

    const draftPassword = draft?.password?.trim() ?? '';
    const draftChangesAuthTarget = Boolean(
      draft &&
        (host.toLowerCase() !== savedParsed.host.trim().toLowerCase() ||
          port !== savedParsed.port ||
          encryption !== savedParsed.encryption ||
          username !== savedParsed.username.trim())
    );

    if (draftChangesAuthTarget && !draftPassword && existingChannel?.configSecretId) {
      throw badRequest(
        'SMTP_PASSWORD_REQUIRED_FOR_DRAFT_CHANGE',
        'Saved SMTP credentials cannot be reused when host, port, encryption, or username is modified. Provide an explicit password for the new destination.'
      );
    }

    let password: string | undefined = draftPassword || undefined;
    if (!password && !draftChangesAuthTarget && existingChannel?.configSecretId) {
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
        `<div><strong>Host:</strong> ${escapeHtml(resolvedConfig.host)}:${resolvedConfig.port} (${escapeHtml(resolvedConfig.encryption.toUpperCase())})</div>`,
        `<div><strong>Sender:</strong> ${escapeHtml(resolvedConfig.senderName)} &lt;${escapeHtml(resolvedConfig.senderEmail)}&gt;</div>`,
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
    const safeMsg = sanitizeSmtpErrorMessage(err, resolvedConfig);
    throw badRequest('SMTP_CONNECTION_FAILED', `SMTP operation failed: ${safeMsg}`);
  }
}

/**
 * Resolves an enabled SMTP configuration strictly for a single, explicitly authorized workspace.
 * Verifies active workspace membership and active organization ownership BEFORE entering
 * `withWorkspaceTx` or decrypting credentials. Never scans or falls back to other workspaces.
 */
export async function resolveAuthorizedWorkspaceSmtpConfig(
  db: SubVaultDb,
  env: AppEnv,
  workspaceId: string,
  actorUserId: string
): Promise<{ workspaceId: string; config: SmtpConfig } | null> {
  await assertAuthorizedWorkspaceSmtpAccess(db, workspaceId, actorUserId, {
    requireManagePermission: false,
  });

  return withWorkspaceTx(db, workspaceId, async (tx) => {
    const channel = await findWorkspaceEmailChannelTx(tx, workspaceId);
    if (!channel || !channel.isEnabled) return null;

    const parsed = parseRoutingConfig(channel.routingConfig);
    if (!parsed.host || !parsed.senderEmail) return null;

    let password: string | undefined;
    if (channel.configSecretId) {
      password = await decryptSecretForChannelTx(
        tx,
        workspaceId,
        channel.configSecretId,
        env.VAULT_KEK
      );
    }

    return {
      workspaceId,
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
}
