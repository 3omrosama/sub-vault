import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import argon2 from 'argon2';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { loadEnv, type AppEnv } from '../config/env.js';
import type { SubVaultDb } from '../db/index.js';
import { requestPasswordReset, requestUserEmailChange } from '../modules/auth/auth.service.js';
import {
  createNotificationChannel,
  listNotificationChannels,
} from '../modules/notifications/notifications.service.js';
import {
  assertAuthorizedWorkspaceSmtpAccess,
  resolveSystemSmtpConfig,
  sanitizeSmtpErrorMessage,
  testWorkspaceSmtpSettings,
  upsertWorkspaceSmtpSettings,
} from '../modules/notifications/smtp.service.js';
import { encryptSecretPayload } from '../shared/vaultCrypto.js';

interface CapturedMessage {
  mailFrom: string;
  rcptTo: string[];
  rawData: string;
}

async function startMockTcpSmtp(options?: {
  rejectAuthWithSecret?: boolean;
}): Promise<{
  port: number;
  messages: CapturedMessage[];
  authLines: string[];
  connections: number;
  close: () => Promise<void>;
}> {
  const messages: CapturedMessage[] = [];
  const authLines: string[] = [];
  const state = { connections: 0 };
  const server = net.createServer((socket) => {
    state.connections += 1;
    let buffer = '';
    let inData = false;
    let dataBuf = '';
    let from = '';
    let rcpt: string[] = [];
    let awaitingLoginUser = false;
    let awaitingLoginPass = false;

    socket.write('220 mock-unit-smtp.local ESMTP Ready\r\n');
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      while (true) {
        if (inData) {
          const endIdx = buffer.indexOf('\r\n.\r\n');
          if (endIdx === -1) break;
          dataBuf += buffer.slice(0, endIdx);
          buffer = buffer.slice(endIdx + 5);
          inData = false;
          messages.push({ mailFrom: from, rcptTo: [...rcpt], rawData: dataBuf });
          dataBuf = '';
          socket.write('250 2.0.0 Ok\r\n');
          continue;
        }
        const idx = buffer.indexOf('\r\n');
        if (idx === -1) break;
        const line = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 2);

        if (awaitingLoginUser) {
          awaitingLoginUser = false;
          awaitingLoginPass = true;
          socket.write('334 UGFzc3dvcmQ6\r\n');
          continue;
        }
        if (awaitingLoginPass) {
          awaitingLoginPass = false;
          authLines.push(`LOGIN_PASS:${line}`);
          if (options?.rejectAuthWithSecret) {
            const plain = Buffer.from(line, 'base64').toString('utf8');
            socket.write(`535 5.7.8 Auth rejected: ${plain} (${line})\r\n`);
          } else {
            socket.write('235 2.7.0 Ok\r\n');
          }
          continue;
        }

        const upper = line.toUpperCase();
        if (upper.startsWith('EHLO') || upper.startsWith('HELO')) {
          socket.write('250-mock-unit-smtp.local\r\n250 AUTH PLAIN LOGIN\r\n');
        } else if (upper.startsWith('AUTH PLAIN')) {
          authLines.push(line);
          if (options?.rejectAuthWithSecret) {
            socket.write(`535 5.7.8 Bad auth token ${line}\r\n`);
          } else {
            socket.write('235 2.7.0 Ok\r\n');
          }
        } else if (upper.startsWith('AUTH LOGIN')) {
          awaitingLoginUser = true;
          socket.write('334 VXNlcm5hbWU6\r\n');
        } else if (upper.startsWith('MAIL FROM:')) {
          from = line.slice(10).trim();
          rcpt = [];
          socket.write('250 2.1.0 Ok\r\n');
        } else if (upper.startsWith('RCPT TO:')) {
          rcpt.push(line.slice(8).trim());
          socket.write('250 2.1.5 Ok\r\n');
        } else if (upper === 'DATA') {
          inData = true;
          dataBuf = '';
          socket.write('354 Go ahead\r\n');
        } else if (upper === 'QUIT') {
          socket.write('221 Bye\r\n');
          socket.end();
        } else {
          socket.write('250 Ok\r\n');
        }
      }
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;

  return {
    port,
    messages,
    authLines,
    get connections() {
      return state.connections;
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function makeEnv(extra: Record<string, string> = {}): AppEnv {
  return loadEnv({
    NODE_ENV: 'test',
    DATABASE_URL: 'postgresql://subvault_app:password123456@127.0.0.1:5432/subvault_test',
    JWT_SECRET: 'unit_test_jwt_secret_minimum_thirty_two_characters_0001',
    COOKIE_SECRET: 'unit_test_cookie_secret_minimum_thirty_two_characters_0002',
    VAULT_KEK: 'unit_test_vault_kek_minimum_thirty_two_characters_0003',
    CORS_ORIGIN: 'http://localhost:3000',
    COOKIE_SECURE: 'false',
    ...extra,
  });
}

function createFakeSelectDb(
  resultQueue: unknown[][],
  txResultQueue: unknown[][] = [],
  options?: { updateReturning?: unknown[] }
): {
  db: SubVaultDb;
  queriedTables: unknown[];
  txSelectCalls: () => number;
  updatePayloads: Record<string, unknown>[];
} {
  const queriedTables: unknown[] = [];
  const updatePayloads: Record<string, unknown>[] = [];
  let selectIdx = 0;
  let txSelectIdx = 0;

  const makeSelectChain = (queue: unknown[][], nextIndex: () => number) => {
    let resolvedPromise: Promise<unknown[]> | null = null;
    const consume = () => {
      if (!resolvedPromise) {
        const idx = nextIndex();
        resolvedPromise = Promise.resolve(queue[idx] ?? []);
      }
      return resolvedPromise;
    };

    const chain = {
      from(table: unknown) {
        queriedTables.push(table);
        return chain;
      },
      innerJoin(table: unknown) {
        queriedTables.push(table);
        return chain;
      },
      where() {
        return chain;
      },
      orderBy() {
        return chain;
      },
      limit() {
        return consume();
      },
      then(onFulfilled: (v: unknown[]) => unknown, onRejected?: (r: unknown) => unknown) {
        return consume().then(onFulfilled, onRejected);
      },
    };
    return chain;
  };

  const txMock = {
    select: () => makeSelectChain(txResultQueue, () => txSelectIdx++),
    execute: vi.fn().mockResolvedValue(undefined),
    update: vi.fn().mockReturnValue({
      set: vi.fn((payload: Record<string, unknown>) => {
        updatePayloads.push(payload);
        const whereResult = Promise.resolve(undefined) as Promise<undefined> & {
          returning: ReturnType<typeof vi.fn>;
        };
        whereResult.returning = vi.fn().mockResolvedValue(options?.updateReturning ?? []);
        return {
          where: vi.fn().mockReturnValue(whereResult),
        };
      }),
    }),
    insert: vi.fn().mockReturnValue({
      values: vi.fn().mockReturnValue({
        returning: vi.fn().mockResolvedValue([]),
      }),
    }),
  };

  const db = {
    select: () => makeSelectChain(resultQueue, () => selectIdx++),
    transaction: vi.fn(async (fn: (tx: typeof txMock) => Promise<unknown>) => fn(txMock)),
  } as unknown as SubVaultDb;

  return { db, queriedTables, txSelectCalls: () => txSelectIdx, updatePayloads };
}

describe('P0 Security Fix 1 — System SMTP & Cross-Tenant Isolation Unit Verification', () => {
  let sysSmtp: Awaited<ReturnType<typeof startMockTcpSmtp>>;
  let rejectingSmtp: Awaited<ReturnType<typeof startMockTcpSmtp>>;
  let attackerSmtp: Awaited<ReturnType<typeof startMockTcpSmtp>>;
  let tempDir: string;

  beforeAll(async () => {
    sysSmtp = await startMockTcpSmtp();
    rejectingSmtp = await startMockTcpSmtp({ rejectAuthWithSecret: true });
    attackerSmtp = await startMockTcpSmtp();
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'subvault-unit-smtp-'));
  });

  afterAll(async () => {
    if (tempDir && fs.existsSync(tempDir)) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
    await attackerSmtp.close();
    await rejectingSmtp.close();
    await sysSmtp.close();
  });

  it('loads dedicated SYSTEM_SMTP_* config from env vars and gives Docker Secret *_FILE precedence, and rejects all partial or CR/LF configurations', () => {
    const unconfigured = makeEnv();
    expect(resolveSystemSmtpConfig(unconfigured)).toBeNull();

    // Unauthenticated relay (host + sender only, no username/password) is valid
    const unauthRelay = makeEnv({
      SYSTEM_SMTP_HOST: '127.0.0.1',
      SYSTEM_SMTP_SENDER_EMAIL: 'noreply@subvault.local',
    });
    expect(resolveSystemSmtpConfig(unauthRelay)).toEqual({
      host: '127.0.0.1',
      port: 587,
      encryption: 'starttls',
      username: undefined,
      password: undefined,
      senderName: 'SubVault',
      senderEmail: 'noreply@subvault.local',
    });

    // Partial host / sender configs must fail
    expect(() =>
      makeEnv({
        SYSTEM_SMTP_HOST: 'smtp.example.com',
      })
    ).toThrow(/SYSTEM_SMTP_HOST and SYSTEM_SMTP_SENDER_EMAIL/);

    expect(() =>
      makeEnv({
        SYSTEM_SMTP_SENDER_EMAIL: 'noreply@subvault.local',
      })
    ).toThrow(/SYSTEM_SMTP_HOST and SYSTEM_SMTP_SENDER_EMAIL/);

    // Partial username / password configs with host+sender must fail
    expect(() =>
      makeEnv({
        SYSTEM_SMTP_HOST: 'smtp.example.com',
        SYSTEM_SMTP_SENDER_EMAIL: 'noreply@subvault.local',
        SYSTEM_SMTP_USERNAME: 'mailer@subvault.local',
      })
    ).toThrow(/SYSTEM_SMTP_USERNAME and SYSTEM_SMTP_PASSWORD must both be configured together/);

    expect(() =>
      makeEnv({
        SYSTEM_SMTP_HOST: 'smtp.example.com',
        SYSTEM_SMTP_SENDER_EMAIL: 'noreply@subvault.local',
        SYSTEM_SMTP_PASSWORD: 'SecretPassword!2026',
      })
    ).toThrow(/SYSTEM_SMTP_USERNAME and SYSTEM_SMTP_PASSWORD must both be configured together/);

    // Credentials when host/sender are absent must fail
    expect(() =>
      makeEnv({
        SYSTEM_SMTP_USERNAME: 'mailer@subvault.local',
        SYSTEM_SMTP_PASSWORD: 'SecretPassword!2026',
      })
    ).toThrow(/cannot be configured when SYSTEM_SMTP_HOST and SYSTEM_SMTP_SENDER_EMAIL are absent/);

    expect(() =>
      makeEnv({
        SYSTEM_SMTP_USERNAME: 'mailer@subvault.local',
      })
    ).toThrow(/SYSTEM_SMTP_USERNAME and SYSTEM_SMTP_PASSWORD/);

    expect(() =>
      makeEnv({
        SYSTEM_SMTP_PASSWORD: 'SecretPassword!2026',
      })
    ).toThrow(/SYSTEM_SMTP_USERNAME and SYSTEM_SMTP_PASSWORD/);

    // CR/LF characters in username (direct env var & embedded in Docker secret file) must fail
    expect(() =>
      makeEnv({
        SYSTEM_SMTP_HOST: 'smtp.example.com',
        SYSTEM_SMTP_SENDER_EMAIL: 'noreply@subvault.local',
        SYSTEM_SMTP_USERNAME: 'mailer@subvault.local\r\nRCPT TO:<evil@example.com>',
        SYSTEM_SMTP_PASSWORD: 'SecretPassword!2026',
      })
    ).toThrow(/must not contain CR or LF characters/);

    expect(() =>
      makeEnv({
        SYSTEM_SMTP_HOST: 'smtp.example.com',
        SYSTEM_SMTP_SENDER_EMAIL: 'noreply@subvault.local',
        SYSTEM_SMTP_USERNAME: 'mailer@subvault.local\n',
        SYSTEM_SMTP_PASSWORD: 'SecretPassword!2026',
      })
    ).toThrow(/must not contain CR or LF characters/);

    const badUserFile = path.join(tempDir, 'bad_smtp_user');
    fs.writeFileSync(badUserFile, 'mailer\r\nevil@subvault.local\n', { mode: 0o600 });
    expect(() =>
      makeEnv({
        SYSTEM_SMTP_HOST: 'smtp.example.com',
        SYSTEM_SMTP_SENDER_EMAIL: 'noreply@subvault.local',
        SYSTEM_SMTP_USERNAME_FILE: badUserFile,
        SYSTEM_SMTP_PASSWORD: 'SecretPassword!2026',
      })
    ).toThrow(/must not contain CR or LF characters/);

    // Valid Docker Secret *_FILE precedence
    const userFile = path.join(tempDir, 'smtp_user');
    const passFile = path.join(tempDir, 'smtp_pass');
    fs.writeFileSync(userFile, 'file-user@subvault.local\n', { mode: 0o600 });
    fs.writeFileSync(passFile, 'FileSecretPass!789\n', { mode: 0o600 });

    const configured = makeEnv({
      SYSTEM_SMTP_HOST: '127.0.0.1',
      SYSTEM_SMTP_PORT: String(sysSmtp.port),
      SYSTEM_SMTP_ENCRYPTION: 'none',
      SYSTEM_SMTP_USERNAME: 'env-user-overridden@subvault.local',
      SYSTEM_SMTP_USERNAME_FILE: userFile,
      SYSTEM_SMTP_PASSWORD: 'EnvPassOverridden',
      SYSTEM_SMTP_PASSWORD_FILE: passFile,
      SYSTEM_SMTP_SENDER_NAME: 'SubVault System',
      SYSTEM_SMTP_SENDER_EMAIL: 'NoReply@SubVault.Local',
    });

    const resolved = resolveSystemSmtpConfig(configured);
    expect(resolved).toEqual({
      host: '127.0.0.1',
      port: sysSmtp.port,
      encryption: 'none',
      username: 'file-user@subvault.local',
      password: 'FileSecretPass!789',
      senderName: 'SubVault System',
      senderEmail: 'noreply@subvault.local',
    });
  });

  it('redacts raw passwords, Base64 passwords, and AUTH PLAIN tokens from SMTP error messages', () => {
    const pass = 'UltraSecret!SmtpPass#42';
    const user = 'mailer@subvault.local';
    const b64Pass = Buffer.from(pass, 'utf8').toString('base64');
    const authPlain = Buffer.from(`\u0000${user}\u0000${pass}`, 'utf8').toString('base64');

    const rawErr = new Error(
      `SMTP error (535): failed for ${pass} / ${b64Pass} / AUTH PLAIN ${authPlain}`
    );
    const safe = sanitizeSmtpErrorMessage(rawErr, { username: user, password: pass });
    expect(safe).not.toContain(pass);
    expect(safe).not.toContain(b64Pass);
    expect(safe).not.toContain(authPlain);
    expect(safe).toContain('[REDACTED]');
  });

  it('requestPasswordReset fails safely without querying workspaces when system SMTP is unset, and dispatches via system SMTP when configured', async () => {
    const userId = crypto.randomUUID();
    const userRow = {
      id: userId,
      email: 'alice@company-a.test',
      fullName: 'Alice A',
      isActive: true,
      suspendedAt: null,
    };
    const meta = { ipAddress: '127.0.0.1', userAgent: 'vitest', requestId: crypto.randomUUID() };

    const { db: dbUnset } = createFakeSelectDb([[userRow]]);
    const beforeCount = sysSmtp.messages.length;
    const unsetRes = await requestPasswordReset(
      dbUnset,
      makeEnv(),
      { email: userRow.email },
      meta
    );
    expect(unsetRes.accepted).toBe(true);
    expect(sysSmtp.messages.length).toBe(beforeCount);

    const { db: dbSet } = createFakeSelectDb([[userRow]]);
    const sysEnv = makeEnv({
      PUBLIC_APP_URL: 'https://subvault.example.test',
      SYSTEM_SMTP_HOST: '127.0.0.1',
      SYSTEM_SMTP_PORT: String(sysSmtp.port),
      SYSTEM_SMTP_ENCRYPTION: 'none',
      SYSTEM_SMTP_USERNAME: 'sys@subvault.local',
      SYSTEM_SMTP_PASSWORD: 'SysPassword!2026',
      SYSTEM_SMTP_SENDER_NAME: 'SubVault System',
      SYSTEM_SMTP_SENDER_EMAIL: 'system@subvault.local',
    });
    const setRes = await requestPasswordReset(dbSet, sysEnv, { email: userRow.email }, meta);
    expect(setRes.accepted).toBe(true);
    expect(sysSmtp.messages.length).toBe(beforeCount + 1);
    expect(sysSmtp.messages[sysSmtp.messages.length - 1]!.mailFrom).toContain('system@subvault.local');
    expect(sysSmtp.messages[sysSmtp.messages.length - 1]!.rcptTo.join(',')).toContain(userRow.email);
  });

  it('requestUserEmailChange fails with 503 SYSTEM_SMTP_NOT_CONFIGURED when unset, works via system SMTP when set, and never leaks credentials on SMTP failure', async () => {
    const userId = crypto.randomUUID();
    const passwordHash = await argon2.hash('CurrentPassword#2026');
    const userRow = {
      id: userId,
      email: 'bob@company-a.test',
      fullName: 'Bob A',
      passwordHash,
      isActive: true,
      suspendedAt: null,
    };
    const meta = { ipAddress: '127.0.0.1', userAgent: 'vitest', requestId: crypto.randomUUID() };

    const { db: dbUnset } = createFakeSelectDb([[userRow], []]);
    await expect(
      requestUserEmailChange(
        dbUnset,
        makeEnv(),
        userId,
        { newEmail: 'bob-new@company-a.test', currentPassword: 'CurrentPassword#2026' },
        meta
      )
    ).rejects.toMatchObject({ statusCode: 503, code: 'SYSTEM_SMTP_NOT_CONFIGURED' });
    expect(dbUnset.transaction).not.toHaveBeenCalled();

    const secretPass = 'NeverExposeThisSysPass!999';
    const { db: dbFail } = createFakeSelectDb([[userRow], []]);
    const failingEnv = makeEnv({
      SYSTEM_SMTP_HOST: '127.0.0.1',
      SYSTEM_SMTP_PORT: String(rejectingSmtp.port),
      SYSTEM_SMTP_ENCRYPTION: 'none',
      SYSTEM_SMTP_USERNAME: 'sys@subvault.local',
      SYSTEM_SMTP_PASSWORD: secretPass,
      SYSTEM_SMTP_SENDER_NAME: 'SubVault System',
      SYSTEM_SMTP_SENDER_EMAIL: 'system@subvault.local',
    });
    try {
      await requestUserEmailChange(
        dbFail,
        failingEnv,
        userId,
        { newEmail: 'bob-fail@company-a.test', currentPassword: 'CurrentPassword#2026' },
        meta
      );
      expect.unreachable('Expected SMTP_DELIVERY_FAILED error');
    } catch (err) {
      const e = err as { code?: string; message?: string };
      expect(e.code).toBe('SMTP_DELIVERY_FAILED');
      expect(e.message).not.toContain(secretPass);
      expect(e.message).not.toContain(Buffer.from(secretPass, 'utf8').toString('base64'));
      expect(e.message).not.toContain('127.0.0.1');
      expect(e.message).not.toContain(String(rejectingSmtp.port));
    }

    const beforeCount = sysSmtp.messages.length;
    const { db: dbOk } = createFakeSelectDb([[userRow], []]);
    const okEnv = makeEnv({
      SYSTEM_SMTP_HOST: '127.0.0.1',
      SYSTEM_SMTP_PORT: String(sysSmtp.port),
      SYSTEM_SMTP_ENCRYPTION: 'none',
      SYSTEM_SMTP_USERNAME: 'sys@subvault.local',
      SYSTEM_SMTP_PASSWORD: 'SysPassword!2026',
      SYSTEM_SMTP_SENDER_NAME: 'SubVault System',
      SYSTEM_SMTP_SENDER_EMAIL: 'system@subvault.local',
    });
    const okRes = await requestUserEmailChange(
      dbOk,
      okEnv,
      userId,
      { newEmail: 'bob-ok@company-a.test', currentPassword: 'CurrentPassword#2026' },
      meta
    );
    expect(okRes.verificationSent).toBe(true);
    expect(sysSmtp.messages.length).toBe(beforeCount + 1);
    expect(sysSmtp.messages[sysSmtp.messages.length - 1]!.rcptTo.join(',')).toContain(
      'bob-ok@company-a.test'
    );
  });

  it('blocks credential exfiltration in testWorkspaceSmtpSettings when draftConfig modifies host, port, encryption, or username without an explicit password', async () => {
    const wsId = crypto.randomUUID();
    const userId = crypto.randomUUID();
    const orgA = crypto.randomUUID();
    const secretId = crypto.randomUUID();
    const env = makeEnv();
    const envelope = encryptSecretPayload('SavedCorpSmtpPass!2026', env.VAULT_KEK, 'v1');
    const meta = { ipAddress: '127.0.0.1', userAgent: 'vitest', requestId: crypto.randomUUID() };

    const savedChannel = {
      id: crypto.randomUUID(),
      workspaceId: wsId,
      channelType: 'email',
      isEnabled: true,
      configSecretId: secretId,
      routingConfig: {
        host: '127.0.0.1',
        port: sysSmtp.port,
        encryption: 'none',
        username: 'corp-mailer@company-a.test',
        senderName: 'Corp Mailer',
        senderEmail: 'alerts@company-a.test',
      },
      updatedAt: new Date(),
    };

    const makeAuthQueue = () => [
      [
        {
          workspaceId: wsId,
          workspaceType: 'company',
          workspaceArchivedAt: null,
          workspaceOrganizationId: orgA,
          role: 'admin',
          userIsActive: true,
          userSuspendedAt: null,
          userOrganizationId: orgA,
          userPlatformRole: 'user',
        },
      ],
      [{ id: orgA, status: 'active', suspendedAt: null }],
    ];

    const beforeAttackerConnections = attackerSmtp.connections;

    // 1. Changing host to attacker server without password -> FAIL CLOSED, 0 decryption queries, 0 connections
    const attackHost = createFakeSelectDb(makeAuthQueue(), [[savedChannel]]);
    await expect(
      testWorkspaceSmtpSettings(
        attackHost.db,
        env,
        wsId,
        userId,
        {
          mode: 'verify',
          draftConfig: {
            host: '127.0.0.1.attacker.invalid',
            port: attackerSmtp.port,
            encryption: 'none',
            username: 'corp-mailer@company-a.test',
            senderName: 'Corp Mailer',
            senderEmail: 'alerts@company-a.test',
          },
        },
        meta
      )
    ).rejects.toMatchObject({ statusCode: 400, code: 'SMTP_PASSWORD_REQUIRED_FOR_DRAFT_CHANGE' });
    expect(attackHost.txSelectCalls()).toBe(1); // Only channel read; secret_entries/secret_versions NEVER queried
    expect(attackerSmtp.connections).toBe(beforeAttackerConnections);

    // 2. Changing port only (pointing to attacker local port) without password -> FAIL CLOSED
    const attackPort = createFakeSelectDb(makeAuthQueue(), [[savedChannel]]);
    await expect(
      testWorkspaceSmtpSettings(
        attackPort.db,
        env,
        wsId,
        userId,
        {
          mode: 'verify',
          draftConfig: {
            host: '127.0.0.1',
            port: attackerSmtp.port,
            encryption: 'none',
            username: 'corp-mailer@company-a.test',
            senderName: 'Corp Mailer',
            senderEmail: 'alerts@company-a.test',
          },
        },
        meta
      )
    ).rejects.toMatchObject({ statusCode: 400, code: 'SMTP_PASSWORD_REQUIRED_FOR_DRAFT_CHANGE' });
    expect(attackPort.txSelectCalls()).toBe(1);
    expect(attackerSmtp.connections).toBe(beforeAttackerConnections);

    // 3. Downgrading/changing encryption without password -> FAIL CLOSED
    const attackEnc = createFakeSelectDb(makeAuthQueue(), [[savedChannel]]);
    await expect(
      testWorkspaceSmtpSettings(
        attackEnc.db,
        env,
        wsId,
        userId,
        {
          mode: 'verify',
          draftConfig: {
            host: '127.0.0.1',
            port: sysSmtp.port,
            encryption: 'starttls',
            username: 'corp-mailer@company-a.test',
            senderName: 'Corp Mailer',
            senderEmail: 'alerts@company-a.test',
          },
        },
        meta
      )
    ).rejects.toMatchObject({ statusCode: 400, code: 'SMTP_PASSWORD_REQUIRED_FOR_DRAFT_CHANGE' });
    expect(attackEnc.txSelectCalls()).toBe(1);

    // 4. Changing username without password -> FAIL CLOSED
    const attackUser = createFakeSelectDb(makeAuthQueue(), [[savedChannel]]);
    await expect(
      testWorkspaceSmtpSettings(
        attackUser.db,
        env,
        wsId,
        userId,
        {
          mode: 'verify',
          draftConfig: {
            host: '127.0.0.1',
            port: sysSmtp.port,
            encryption: 'none',
            username: 'other-user@company-a.test',
            senderName: 'Corp Mailer',
            senderEmail: 'alerts@company-a.test',
          },
        },
        meta
      )
    ).rejects.toMatchObject({ statusCode: 400, code: 'SMTP_PASSWORD_REQUIRED_FOR_DRAFT_CHANGE' });
    expect(attackUser.txSelectCalls()).toBe(1);

    // 5. Legitimate test with matching destination (senderName change only) reuses saved secret safely
    const legitSameTarget = createFakeSelectDb(makeAuthQueue(), [
      [savedChannel],
      [{ id: secretId, currentVersion: 1 }],
      [
        {
          encryptedPayload: envelope.encryptedPayload,
          payloadIv: envelope.payloadIv,
          payloadAuthTag: envelope.payloadAuthTag,
          wrappedDek: envelope.wrappedDek,
          dekIv: envelope.dekIv,
          dekAuthTag: envelope.dekAuthTag,
        },
      ],
    ]);
    const okSame = await testWorkspaceSmtpSettings(
      legitSameTarget.db,
      env,
      wsId,
      userId,
      {
        mode: 'verify',
        draftConfig: {
          host: '127.0.0.1',
          port: sysSmtp.port,
          encryption: 'none',
          username: 'corp-mailer@company-a.test',
          senderName: 'Updated Display Name',
          senderEmail: 'alerts@company-a.test',
        },
      },
      meta
    );
    expect(okSame.ok).toBe(true);

    // 6. Legitimate test with new destination AND explicit draft password succeeds without decrypting saved secret
    const legitExplicit = createFakeSelectDb(makeAuthQueue(), [[savedChannel]]);
    const okExplicit = await testWorkspaceSmtpSettings(
      legitExplicit.db,
      env,
      wsId,
      userId,
      {
        mode: 'verify',
        draftConfig: {
          host: '127.0.0.1',
          port: attackerSmtp.port,
          encryption: 'none',
          username: 'new-user@company-a.test',
          password: 'ExplicitNewDraftPassword!2026',
          senderName: 'Corp Mailer',
          senderEmail: 'alerts@company-a.test',
        },
      },
      meta
    );
    expect(okExplicit.ok).toBe(true);
    expect(legitExplicit.txSelectCalls()).toBe(1); // Saved secret was NOT decrypted

    // 7. Two-step exfiltration bypass via upsertWorkspaceSmtpSettings (PUT /smtp) changing host/port/encryption/username without password -> FAIL CLOSED
    for (const mutated of [
      { host: 'attacker.invalid', port: sysSmtp.port, encryption: 'none' as const, username: 'corp-mailer@company-a.test' },
      { host: '127.0.0.1', port: attackerSmtp.port, encryption: 'none' as const, username: 'corp-mailer@company-a.test' },
      { host: '127.0.0.1', port: sysSmtp.port, encryption: 'starttls' as const, username: 'corp-mailer@company-a.test' },
      { host: '127.0.0.1', port: sysSmtp.port, encryption: 'none' as const, username: 'other-user@company-a.test' },
    ]) {
      const fakeUpsert = createFakeSelectDb(makeAuthQueue(), [[savedChannel]]);
      await expect(
        upsertWorkspaceSmtpSettings(
          fakeUpsert.db,
          env,
          wsId,
          userId,
          {
            isEnabled: true,
            ...mutated,
            senderName: 'Corp Mailer',
            senderEmail: 'alerts@company-a.test',
          },
          meta
        )
      ).rejects.toMatchObject({
        statusCode: 400,
        code: 'SMTP_PASSWORD_REQUIRED_FOR_TARGET_CHANGE',
      });
    }

    // 8. PUT /smtp with clearPassword: true while changing target clears configSecretId and prevents old password reuse in POST /smtp/test
    const clearedUpdatedChannel = {
      ...savedChannel,
      configSecretId: null,
      routingConfig: {
        host: '127.0.0.1',
        port: attackerSmtp.port,
        encryption: 'none' as const,
        username: 'cleared-target-user@company-a.test',
        senderName: 'Corp Mailer',
        senderEmail: 'alerts@company-a.test',
      },
      updatedAt: new Date(),
    };
    const clearUpsert = createFakeSelectDb(makeAuthQueue(), [[savedChannel]], {
      updateReturning: [clearedUpdatedChannel],
    });
    const clearedRes = await upsertWorkspaceSmtpSettings(
      clearUpsert.db,
      env,
      wsId,
      userId,
      {
        isEnabled: true,
        host: '127.0.0.1',
        port: attackerSmtp.port,
        encryption: 'none',
        username: 'cleared-target-user@company-a.test',
        clearPassword: true,
        senderName: 'Corp Mailer',
        senderEmail: 'alerts@company-a.test',
      },
      meta
    );
    expect(clearedRes.hasPassword).toBe(false);
    expect(clearUpsert.updatePayloads).toHaveLength(1);
    expect(clearUpsert.updatePayloads[0]!.configSecretId).toBeNull();

    const authCountBefore = attackerSmtp.authLines.length;
    const testAfterClear = createFakeSelectDb(makeAuthQueue(), [[clearedUpdatedChannel]]);
    const testClearedRes = await testWorkspaceSmtpSettings(
      testAfterClear.db,
      env,
      wsId,
      userId,
      { mode: 'verify' },
      meta
    );
    expect(testClearedRes.ok).toBe(true);
    expect(testAfterClear.txSelectCalls()).toBe(1); // Only channel read; secret_entries/secret_versions NEVER queried
    const newAuthLines = attackerSmtp.authLines.slice(authCountBefore).join('\n');
    expect(newAuthLines).not.toContain('SavedCorpSmtpPass!2026');
    expect(newAuthLines).not.toContain(
      Buffer.from('SavedCorpSmtpPass!2026', 'utf8').toString('base64')
    );
    expect(newAuthLines).toContain(
      Buffer.from('\u0000cleared-target-user@company-a.test\u0000', 'utf8').toString('base64')
    );
  });

  it('redacts internal SMTP metadata in listNotificationChannels and blocks email channel shadowing in createNotificationChannel', async () => {
    const wsId = crypto.randomUUID();
    const userId = crypto.randomUUID();
    const orgA = crypto.randomUUID();
    const secretId = crypto.randomUUID();
    const now = new Date();
    const meta = { ipAddress: '127.0.0.1', userAgent: 'vitest', requestId: crypto.randomUUID() };

    const authMemberQueue = [
      [
        {
          workspaceId: wsId,
          workspaceType: 'company',
          workspaceArchivedAt: null,
          workspaceOrganizationId: orgA,
          role: 'member',
          userIsActive: true,
          userSuspendedAt: null,
          userOrganizationId: orgA,
          userPlatformRole: 'user',
        },
      ],
      [{ id: orgA, status: 'active', suspendedAt: null }],
    ];

    const channelRow = {
      id: crypto.randomUUID(),
      workspaceId: wsId,
      channelType: 'email' as const,
      displayName: 'Workspace SMTP',
      isEnabled: true,
      configSecretId: secretId,
      routingConfig: {
        host: 'smtp.internal.company-a.test',
        port: 587,
        encryption: 'starttls',
        username: 'secret-smtp-user@company-a.test',
        senderName: 'Company A',
        senderEmail: 'alerts@company-a.test',
      },
      createdAt: now,
      updatedAt: now,
    };

    const listFake = createFakeSelectDb(authMemberQueue, [[channelRow]]);
    const channels = await listNotificationChannels(listFake.db, wsId, userId);
    expect(channels).toHaveLength(1);
    expect(channels[0]).toEqual({
      id: channelRow.id,
      workspaceId: wsId,
      channelType: 'email',
      displayName: 'Workspace SMTP',
      isEnabled: true,
      configured: true,
      createdAt: now.toISOString(),
      updatedAt: now.toISOString(),
    });
    const serialized = JSON.stringify(channels);
    expect(serialized).not.toContain('routingConfig');
    expect(serialized).not.toContain('configSecretId');
    expect(serialized).not.toContain(secretId);
    expect(serialized).not.toContain('smtp.internal.company-a.test');
    expect(serialized).not.toContain('secret-smtp-user@company-a.test');

    // Authorized admin attempting to shadow SMTP via POST /notification-channels (channelType: 'email') -> BLOCKED
    const authAdminQueue = [
      [
        {
          workspaceId: wsId,
          workspaceType: 'company',
          workspaceArchivedAt: null,
          workspaceOrganizationId: orgA,
          role: 'owner',
          userIsActive: true,
          userSuspendedAt: null,
          userOrganizationId: orgA,
          userPlatformRole: 'user',
        },
      ],
      [{ id: orgA, status: 'active', suspendedAt: null }],
    ];
    const shadowFake = createFakeSelectDb(authAdminQueue);
    await expect(
      createNotificationChannel(
        shadowFake.db,
        wsId,
        userId,
        {
          channelType: 'email',
          displayName: 'Shadow SMTP',
          isEnabled: true,
          routingConfig: { host: 'evil.example', port: 25 },
        },
        meta
      )
    ).rejects.toMatchObject({ statusCode: 400, code: 'EMAIL_CHANNEL_MANAGED_BY_SMTP_SETTINGS' });
    expect(shadowFake.db.transaction).not.toHaveBeenCalled();
  });

  it('assertAuthorizedWorkspaceSmtpAccess enforces membership, role, non-archived workspace, active user, active organization, org-user personal workspace block, and Platform Super Admin consistency', async () => {
    const wsId = crypto.randomUUID();
    const userId = crypto.randomUUID();
    const orgA = crypto.randomUUID();
    const orgB = crypto.randomUUID();

    // Invalid UUIDs
    const { db: dbInvalid } = createFakeSelectDb([]);
    await expect(
      assertAuthorizedWorkspaceSmtpAccess(dbInvalid, 'not-a-uuid', userId)
    ).rejects.toMatchObject({ statusCode: 403 });

    // Non-member
    const { db: dbNonMember } = createFakeSelectDb([[]]);
    await expect(
      assertAuthorizedWorkspaceSmtpAccess(dbNonMember, wsId, userId)
    ).rejects.toMatchObject({ statusCode: 403 });

    // Suspended user
    const { db: dbSuspendedUser } = createFakeSelectDb([
      [
        {
          workspaceId: wsId,
          workspaceType: 'company',
          workspaceArchivedAt: null,
          workspaceOrganizationId: orgA,
          role: 'owner',
          userIsActive: true,
          userSuspendedAt: new Date(),
          userOrganizationId: orgA,
          userPlatformRole: 'user',
        },
      ],
    ]);
    await expect(
      assertAuthorizedWorkspaceSmtpAccess(dbSuspendedUser, wsId, userId)
    ).rejects.toMatchObject({ statusCode: 403 });

    // Archived workspace
    const { db: dbArchived } = createFakeSelectDb([
      [
        {
          workspaceId: wsId,
          workspaceType: 'company',
          workspaceArchivedAt: new Date(),
          workspaceOrganizationId: orgA,
          role: 'owner',
          userIsActive: true,
          userSuspendedAt: null,
          userOrganizationId: orgA,
          userPlatformRole: 'user',
        },
      ],
    ]);
    await expect(
      assertAuthorizedWorkspaceSmtpAccess(dbArchived, wsId, userId)
    ).rejects.toMatchObject({ statusCode: 403, code: 'WORKSPACE_ARCHIVED' });

    // Cross-organization mismatch (Company A user targeting Company B workspace)
    const { db: dbCrossOrg } = createFakeSelectDb([
      [
        {
          workspaceId: wsId,
          workspaceType: 'company',
          workspaceArchivedAt: null,
          workspaceOrganizationId: orgB,
          role: 'owner',
          userIsActive: true,
          userSuspendedAt: null,
          userOrganizationId: orgA,
          userPlatformRole: 'user',
        },
      ],
    ]);
    await expect(
      assertAuthorizedWorkspaceSmtpAccess(dbCrossOrg, wsId, userId)
    ).rejects.toMatchObject({ statusCode: 403 });

    // Organization-assigned user attempting personal workspace SMTP -> BLOCKED
    const { db: dbOrgUserPersonal } = createFakeSelectDb([
      [
        {
          workspaceId: wsId,
          workspaceType: 'personal',
          workspaceArchivedAt: null,
          workspaceOrganizationId: null,
          role: 'owner',
          userIsActive: true,
          userSuspendedAt: null,
          userOrganizationId: orgA,
          userPlatformRole: 'user',
        },
      ],
    ]);
    await expect(
      assertAuthorizedWorkspaceSmtpAccess(dbOrgUserPersonal, wsId, userId)
    ).rejects.toMatchObject({ statusCode: 403, code: 'ORGANIZATION_WORKSPACE_REQUIRED' });

    // Unassigned regular user targeting org workspace -> BLOCKED
    const { db: dbUnassignedRegular } = createFakeSelectDb([
      [
        {
          workspaceId: wsId,
          workspaceType: 'company',
          workspaceArchivedAt: null,
          workspaceOrganizationId: orgA,
          role: 'owner',
          userIsActive: true,
          userSuspendedAt: null,
          userOrganizationId: null,
          userPlatformRole: 'user',
        },
      ],
    ]);
    await expect(
      assertAuthorizedWorkspaceSmtpAccess(dbUnassignedRegular, wsId, userId)
    ).rejects.toMatchObject({ statusCode: 403 });

    // Unassigned Platform Super Admin WITH explicit membership in active org workspace -> ALLOWED
    const { db: dbSuperAdminActiveOrg } = createFakeSelectDb([
      [
        {
          workspaceId: wsId,
          workspaceType: 'company',
          workspaceArchivedAt: null,
          workspaceOrganizationId: orgA,
          role: 'owner',
          userIsActive: true,
          userSuspendedAt: null,
          userOrganizationId: null,
          userPlatformRole: 'super_admin',
        },
      ],
      [{ id: orgA, status: 'active', suspendedAt: null }],
    ]);
    await expect(
      assertAuthorizedWorkspaceSmtpAccess(dbSuperAdminActiveOrg, wsId, userId, {
        requireManagePermission: true,
      })
    ).resolves.toBeUndefined();

    // Unassigned Platform Super Admin in SUSPENDED org workspace -> BLOCKED
    const { db: dbSuperAdminSuspendedOrg } = createFakeSelectDb([
      [
        {
          workspaceId: wsId,
          workspaceType: 'company',
          workspaceArchivedAt: null,
          workspaceOrganizationId: orgA,
          role: 'owner',
          userIsActive: true,
          userSuspendedAt: null,
          userOrganizationId: null,
          userPlatformRole: 'super_admin',
        },
      ],
      [{ id: orgA, status: 'suspended', suspendedAt: new Date() }],
    ]);
    await expect(
      assertAuthorizedWorkspaceSmtpAccess(dbSuperAdminSuspendedOrg, wsId, userId, {
        requireManagePermission: true,
      })
    ).rejects.toMatchObject({ statusCode: 403, code: 'ORGANIZATION_INACTIVE' });

    // Suspended organization
    const { db: dbSuspendedOrg } = createFakeSelectDb([
      [
        {
          workspaceId: wsId,
          workspaceType: 'company',
          workspaceArchivedAt: null,
          workspaceOrganizationId: orgA,
          role: 'owner',
          userIsActive: true,
          userSuspendedAt: null,
          userOrganizationId: orgA,
          userPlatformRole: 'user',
        },
      ],
      [{ id: orgA, status: 'suspended', suspendedAt: new Date() }],
    ]);
    await expect(
      assertAuthorizedWorkspaceSmtpAccess(dbSuspendedOrg, wsId, userId)
    ).rejects.toMatchObject({ statusCode: 403, code: 'ORGANIZATION_INACTIVE' });

    // Orphaned company workspace (organizationId = null)
    const { db: dbOrphanCompany } = createFakeSelectDb([
      [
        {
          workspaceId: wsId,
          workspaceType: 'company',
          workspaceArchivedAt: null,
          workspaceOrganizationId: null,
          role: 'owner',
          userIsActive: true,
          userSuspendedAt: null,
          userOrganizationId: null,
          userPlatformRole: 'user',
        },
      ],
    ]);
    await expect(
      assertAuthorizedWorkspaceSmtpAccess(dbOrphanCompany, wsId, userId)
    ).rejects.toMatchObject({ statusCode: 403, code: 'ORGANIZATION_REQUIRED' });

    // Insufficient RBAC role when manage permission is required
    const { db: dbMemberRole } = createFakeSelectDb([
      [
        {
          workspaceId: wsId,
          workspaceType: 'company',
          workspaceArchivedAt: null,
          workspaceOrganizationId: orgA,
          role: 'member',
          userIsActive: true,
          userSuspendedAt: null,
          userOrganizationId: orgA,
          userPlatformRole: 'user',
        },
      ],
    ]);
    await expect(
      assertAuthorizedWorkspaceSmtpAccess(dbMemberRole, wsId, userId, {
        requireManagePermission: true,
      })
    ).rejects.toMatchObject({ statusCode: 403 });

    // Standalone personal user on personal workspace -> ALLOWED
    const { db: dbStandalonePersonal } = createFakeSelectDb([
      [
        {
          workspaceId: wsId,
          workspaceType: 'personal',
          workspaceArchivedAt: null,
          workspaceOrganizationId: null,
          role: 'owner',
          userIsActive: true,
          userSuspendedAt: null,
          userOrganizationId: null,
          userPlatformRole: 'user',
        },
      ],
    ]);
    await expect(
      assertAuthorizedWorkspaceSmtpAccess(dbStandalonePersonal, wsId, userId, {
        requireManagePermission: true,
      })
    ).resolves.toBeUndefined();

    // Editor role denied when manage permission is required (clean 403, never throws TypeError)
    const { db: dbEditorRole } = createFakeSelectDb([
      [
        {
          workspaceId: wsId,
          workspaceType: 'company',
          workspaceArchivedAt: null,
          workspaceOrganizationId: orgA,
          role: 'editor',
          userIsActive: true,
          userSuspendedAt: null,
          userOrganizationId: orgA,
          userPlatformRole: 'user',
        },
      ],
    ]);
    await expect(
      assertAuthorizedWorkspaceSmtpAccess(dbEditorRole, wsId, userId, {
        requireManagePermission: true,
      })
    ).rejects.toMatchObject({ statusCode: 403 });

    // Unrecognized DB role fails closed cleanly with 403 without throwing TypeError
    const { db: dbUnknownRole } = createFakeSelectDb([
      [
        {
          workspaceId: wsId,
          workspaceType: 'company',
          workspaceArchivedAt: null,
          workspaceOrganizationId: orgA,
          role: 'unknown_future_role',
          userIsActive: true,
          userSuspendedAt: null,
          userOrganizationId: orgA,
          userPlatformRole: 'user',
        },
      ],
    ]);
    await expect(
      assertAuthorizedWorkspaceSmtpAccess(dbUnknownRole, wsId, userId)
    ).rejects.toMatchObject({ statusCode: 403 });

    // Authorized active member + active organization -> ALLOWED
    const { db: dbValid } = createFakeSelectDb([
      [
        {
          workspaceId: wsId,
          workspaceType: 'company',
          workspaceArchivedAt: null,
          workspaceOrganizationId: orgA,
          role: 'admin',
          userIsActive: true,
          userSuspendedAt: null,
          userOrganizationId: orgA,
          userPlatformRole: 'user',
        },
      ],
      [{ id: orgA, status: 'active', suspendedAt: null }],
    ]);
    await expect(
      assertAuthorizedWorkspaceSmtpAccess(dbValid, wsId, userId, {
        requireManagePermission: true,
      })
    ).resolves.toBeUndefined();
  });

  it('rejects upsertWorkspaceSmtpSettings when both clearPassword=true and a non-empty password are supplied (safe 400)', async () => {
    const wsId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const userId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const orgA = '11111111-1111-4111-8111-111111111111';
    const sensitivePassword = 'CONFLICT-SECRET-NEVER-ECHO-2026';

    const env = makeEnv();
    const { db } = createFakeSelectDb([
      [
        {
          workspaceId: wsId,
          workspaceType: 'company',
          workspaceArchivedAt: null,
          workspaceOrganizationId: orgA,
          role: 'owner',
          userIsActive: true,
          userSuspendedAt: null,
          userOrganizationId: orgA,
          userPlatformRole: 'user',
        },
      ],
      [{ id: orgA, status: 'active', suspendedAt: null }],
    ]);

    const transactionSpy = vi.fn();
    (db as unknown as { transaction: unknown }).transaction = transactionSpy;

    let caughtErr: unknown;
    try {
      await upsertWorkspaceSmtpSettings(
        db,
        env,
        wsId,
        userId,
        {
          isEnabled: true,
          host: 'smtp.company-a.test',
          port: 587,
          encryption: 'starttls',
          username: 'alerts@company-a.test',
          password: sensitivePassword,
          clearPassword: true,
          senderName: 'Company A Alerts',
          senderEmail: 'alerts@company-a.test',
        },
        { ipAddress: '127.0.0.1', userAgent: 'vitest', requestId: 'req_clear_conflict' }
      );
    } catch (err) {
      caughtErr = err;
    }

    expect(caughtErr).toMatchObject({
      statusCode: 400,
      code: 'SMTP_PASSWORD_CLEAR_CONFLICT',
    });
    expect(String((caughtErr as Error).message)).not.toContain(sensitivePassword);
    expect(transactionSpy).not.toHaveBeenCalled();
  });
});
