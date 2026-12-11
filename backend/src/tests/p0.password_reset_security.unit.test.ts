import crypto from 'node:crypto';
import net from 'node:net';
import argon2 from 'argon2';
import express from 'express';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadEnv, validatePublicAppUrl, type AppEnv } from '../config/env.js';
import type { SubVaultDb } from '../db/index.js';
import { auditLogs, passwordResetTokens } from '../db/schema/index.js';
import { createAuthRouter } from '../modules/auth/auth.routes.js';
import { requestPasswordReset, requestUserEmailChange } from '../modules/auth/auth.service.js';
import { testWorkspaceSmtpSettings } from '../modules/notifications/smtp.service.js';
import { escapeHtml } from '../shared/html.js';
import type { ObjectStorageDriver } from '../shared/storage.js';

interface CapturedMessage {
  mailFrom: string;
  rcptTo: string[];
  rawData: string;
  textPart: string;
  htmlPart: string;
}

function extractMimeParts(rawData: string): { textPart: string; htmlPart: string } {
  const boundaryMatch = rawData.match(/boundary="([^"]+)"/i);
  if (!boundaryMatch) {
    return { textPart: rawData, htmlPart: '' };
  }
  const boundary = boundaryMatch[1]!;
  const sections = rawData.split(`--${boundary}`);
  let textPart = '';
  let htmlPart = '';

  for (const section of sections) {
    const headerEnd = section.indexOf('\r\n\r\n');
    if (headerEnd === -1) continue;
    const headers = section.slice(0, headerEnd);
    const body = section.slice(headerEnd + 4).trim();
    const isBase64 = /Content-Transfer-Encoding:\s*base64/i.test(headers);
    const decoded = isBase64
      ? Buffer.from(body.replace(/[\r\n\s]/g, ''), 'base64').toString('utf8')
      : body;

    if (/Content-Type:\s*text\/plain/i.test(headers)) {
      textPart = decoded;
    } else if (/Content-Type:\s*text\/html/i.test(headers)) {
      htmlPart = decoded;
    }
  }
  return { textPart, htmlPart };
}

async function startMockSmtp(): Promise<{
  port: number;
  messages: CapturedMessage[];
  close: () => Promise<void>;
}> {
  const messages: CapturedMessage[] = [];
  const server = net.createServer((socket) => {
    let buffer = '';
    let inData = false;
    let dataBuf = '';
    let from = '';
    let rcpt: string[] = [];

    socket.write('220 mock-reset-security.local ESMTP\r\n');
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      while (true) {
        if (inData) {
          const endIdx = buffer.indexOf('\r\n.\r\n');
          if (endIdx === -1) break;
          dataBuf += buffer.slice(0, endIdx);
          buffer = buffer.slice(endIdx + 5);
          inData = false;
          const { textPart, htmlPart } = extractMimeParts(dataBuf);
          messages.push({
            mailFrom: from,
            rcptTo: [...rcpt],
            rawData: dataBuf,
            textPart,
            htmlPart,
          });
          dataBuf = '';
          socket.write('250 2.0.0 Ok\r\n');
          continue;
        }
        const nl = buffer.indexOf('\r\n');
        if (nl === -1) break;
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 2);
        const upper = line.toUpperCase();
        if (upper.startsWith('EHLO ') || upper.startsWith('HELO ')) {
          socket.write('250-mock-reset-security.local\r\n250 AUTH PLAIN\r\n');
        } else if (upper.startsWith('AUTH ')) {
          socket.write('235 2.7.0 Auth ok\r\n');
        } else if (upper.startsWith('MAIL FROM:')) {
          from = line.slice(10).trim();
          rcpt = [];
          socket.write('250 2.1.0 Ok\r\n');
        } else if (upper.startsWith('RCPT TO:')) {
          rcpt.push(line.slice(8).trim());
          socket.write('250 2.1.5 Ok\r\n');
        } else if (upper === 'DATA') {
          inData = true;
          socket.write('354 End data with <CR><LF>.<CR><LF>\r\n');
        } else if (upper === 'QUIT') {
          socket.write('221 Bye\r\n');
          socket.end();
        } else {
          socket.write('250 Ok\r\n');
        }
      }
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('Failed to bind mock SMTP server');
  }
  return {
    port: addr.port,
    messages,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function makeEnv(extra: Record<string, string | undefined> = {}): AppEnv {
  return loadEnv({
    NODE_ENV: 'test',
    DATABASE_URL: 'postgresql://subvault_app:password123456@127.0.0.1:5432/subvault_test',
    JWT_SECRET: 'unit_test_jwt_secret_minimum_thirty_two_characters_0001',
    COOKIE_SECRET: 'unit_test_cookie_secret_minimum_thirty_two_characters_0002',
    VAULT_KEK: 'unit_test_vault_kek_minimum_thirty_two_characters_0003',
    CORS_ORIGIN: 'http://cors-origin-must-not-be-used.test',
    COOKIE_SECURE: 'false',
    ...extra,
  });
}

function createTrackingMockDb(selectResults: unknown[][]) {
  let selectIdx = 0;
  let passwordResetTokenInsertCalls = 0;
  const auditEntries: unknown[] = [];

  const makeSelectChain = () => {
    const result = selectResults[selectIdx++] ?? [];
    const chain: Record<string, unknown> = {};
    chain.from = () => chain;
    chain.innerJoin = () => chain;
    chain.where = () => chain;
    chain.orderBy = () => chain;
    chain.limit = () => Promise.resolve(result);
    chain.then = (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) =>
      Promise.resolve(result).then(resolve, reject);
    return chain;
  };

  const makeInsert = (table: unknown) => ({
    values: (vals: unknown) => {
      if (table === passwordResetTokens) {
        passwordResetTokenInsertCalls += 1;
      } else if (table === auditLogs) {
        auditEntries.push(vals);
      }
      return Promise.resolve([]);
    },
  });

  const db = {
    select: () => makeSelectChain(),
    insert: (table: unknown) => makeInsert(table),
    update: () => ({
      set: () => ({
        where: () => Promise.resolve([]),
      }),
    }),
    transaction: async (fn: (tx: unknown) => Promise<unknown>) => {
      const tx = {
        execute: () => Promise.resolve([]),
        select: () => makeSelectChain(),
        update: () => ({
          set: () => ({
            where: () => Promise.resolve([]),
          }),
        }),
        insert: (table: unknown) => makeInsert(table),
      };
      return fn(tx);
    },
  } as unknown as SubVaultDb;

  return {
    db,
    getPasswordResetTokenInsertCalls: () => passwordResetTokenInsertCalls,
    auditEntries,
  };
}

describe('Password Reset Security, PUBLIC_APP_URL Validation & Email HTML Escaping (Unit)', () => {
  let mockSmtp: Awaited<ReturnType<typeof startMockSmtp>>;

  beforeAll(async () => {
    mockSmtp = await startMockSmtp();
  });

  afterAll(async () => {
    await mockSmtp.close();
  });

  it('validates PUBLIC_APP_URL strictly across protocols, embedded credentials, malformed inputs, and staging/production requirements', () => {
    // Valid URLs normalize cleanly without trailing slashes
    expect(validatePublicAppUrl('https://subvault.example.com')).toEqual({
      ok: true,
      normalized: 'https://subvault.example.com',
    });
    expect(validatePublicAppUrl('https://subvault.example.com///')).toEqual({
      ok: true,
      normalized: 'https://subvault.example.com',
    });
    expect(validatePublicAppUrl('http://192.168.2.251:1721/')).toEqual({
      ok: true,
      normalized: 'http://192.168.2.251:1721',
    });
    expect(validatePublicAppUrl('https://subvault.example.com/app/')).toEqual({
      ok: true,
      normalized: 'https://subvault.example.com/app',
    });

    // Rejects embedded credentials
    expect(validatePublicAppUrl('https://user:pass@subvault.example.com').ok).toBe(false);
    expect(validatePublicAppUrl('https://user@subvault.example.com').ok).toBe(false);
    expect(validatePublicAppUrl('https://:pass@subvault.example.com').ok).toBe(false);
    expect(validatePublicAppUrl('https://@subvault.example.com').ok).toBe(false);

    // Rejects unsupported protocols
    expect(validatePublicAppUrl('javascript:alert(1)').ok).toBe(false);
    expect(validatePublicAppUrl('data:text/html,<script>alert(1)</script>').ok).toBe(false);
    expect(validatePublicAppUrl('file:///etc/passwd').ok).toBe(false);
    expect(validatePublicAppUrl('ftp://subvault.example.com').ok).toBe(false);

    // Rejects malformed URLs, CR/LF, whitespace, query strings, and fragments
    expect(validatePublicAppUrl('not-a-valid-url').ok).toBe(false);
    expect(validatePublicAppUrl('//evil.example.com').ok).toBe(false);
    expect(validatePublicAppUrl('https://subvault.example.com\r\nBcc:evil@attacker.test').ok).toBe(
      false
    );
    expect(validatePublicAppUrl('https://subvault.example.com/path with spaces').ok).toBe(false);
    expect(validatePublicAppUrl('https://subvault.example.com/?foo=bar').ok).toBe(false);
    expect(validatePublicAppUrl('https://subvault.example.com/#section').ok).toBe(false);

    // loadEnv requires PUBLIC_APP_URL in both production and staging
    for (const nodeEnv of ['production', 'staging'] as const) {
      expect(() =>
        makeEnv({
          NODE_ENV: nodeEnv,
          CORS_ORIGIN: 'https://subvault.example.com',
          COOKIE_SECURE: 'true',
          PUBLIC_APP_URL: undefined,
        })
      ).toThrow(/PUBLIC_APP_URL is required/);

      const okEnv = makeEnv({
        NODE_ENV: nodeEnv,
        CORS_ORIGIN: 'https://subvault.example.com',
        COOKIE_SECURE: 'true',
        PUBLIC_APP_URL: 'https://subvault.example.com/',
      });
      expect(okEnv.PUBLIC_APP_URL).toBe('https://subvault.example.com');
    }

    // loadEnv rejects invalid PUBLIC_APP_URL even in development/test
    for (const badUrl of [
      'https://admin:secret@subvault.example.com',
      'javascript:alert(1)',
      'not-a-url',
      'https://subvault.example.com\nEvil: 1',
    ]) {
      expect(() => makeEnv({ NODE_ENV: 'test', PUBLIC_APP_URL: badUrl })).toThrow(
        /PUBLIC_APP_URL/
      );
    }
  });

  it('does NOT create a password reset token or send email when PUBLIC_APP_URL is missing or invalid', async () => {
    const userRow = {
      id: crypto.randomUUID(),
      email: 'victim@company.test',
      fullName: 'Victim User',
      isActive: true,
      suspendedAt: null,
    };
    const meta = { ipAddress: '127.0.0.1', userAgent: 'vitest', requestId: crypto.randomUUID() };
    const beforeCount = mockSmtp.messages.length;

    // Case 1: PUBLIC_APP_URL omitted in test env (even though SYSTEM_SMTP_* and CORS_ORIGIN are set)
    const missingDb = createTrackingMockDb([[userRow]]);
    const envWithoutPublicUrl = makeEnv({
      PUBLIC_APP_URL: undefined,
      CORS_ORIGIN: 'https://should-never-be-used-as-fallback.test',
      SYSTEM_SMTP_HOST: '127.0.0.1',
      SYSTEM_SMTP_PORT: String(mockSmtp.port),
      SYSTEM_SMTP_ENCRYPTION: 'none',
      SYSTEM_SMTP_SENDER_NAME: 'SubVault System',
      SYSTEM_SMTP_SENDER_EMAIL: 'no-reply@system.subvault.local',
    });

    const resMissing = await requestPasswordReset(
      missingDb.db,
      envWithoutPublicUrl,
      { email: userRow.email },
      meta
    );
    expect(resMissing.accepted).toBe(true);
    expect(missingDb.getPasswordResetTokenInsertCalls()).toBe(0);
    expect(mockSmtp.messages.length).toBe(beforeCount);
    expect(
      missingDb.auditEntries.some(
        (entry) =>
          typeof entry === 'object' &&
          entry !== null &&
          (entry as { afterState?: { reason?: string } }).afterState?.reason ===
            'public_app_url_not_configured'
      )
    ).toBe(true);

    // Case 2: Runtime defense-in-depth if env.PUBLIC_APP_URL is mutated to an invalid URL
    const invalidDb = createTrackingMockDb([[userRow]]);
    const mutatedEnv: AppEnv = {
      ...envWithoutPublicUrl,
      PUBLIC_APP_URL: 'https://attacker:pass@evil.test',
    };
    const resInvalid = await requestPasswordReset(
      invalidDb.db,
      mutatedEnv,
      { email: userRow.email },
      meta
    );
    expect(resInvalid.accepted).toBe(true);
    expect(invalidDb.getPasswordResetTokenInsertCalls()).toBe(0);
    expect(mockSmtp.messages.length).toBe(beforeCount);
  });

  it('ignores forged HTTP Origin headers on POST /forgot-password and builds reset URL exclusively from PUBLIC_APP_URL', async () => {
    const userRow = {
      id: crypto.randomUUID(),
      email: 'origin-target@company.test',
      fullName: 'Safe User',
      isActive: true,
      suspendedAt: null,
    };
    const mockDb = createTrackingMockDb([[userRow]]);
    const env = makeEnv({
      PUBLIC_APP_URL: 'https://trusted-app.subvault.test/',
      CORS_ORIGIN: 'https://cors-other.subvault.test',
      SYSTEM_SMTP_HOST: '127.0.0.1',
      SYSTEM_SMTP_PORT: String(mockSmtp.port),
      SYSTEM_SMTP_ENCRYPTION: 'none',
      SYSTEM_SMTP_SENDER_NAME: 'SubVault System',
      SYSTEM_SMTP_SENDER_EMAIL: 'no-reply@system.subvault.local',
    });

    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.requestId = 'req-origin-poison-test';
      next();
    });
    app.use('/api/v1/auth', createAuthRouter(mockDb.db, env, {} as ObjectStorageDriver));

    const beforeCount = mockSmtp.messages.length;
    const res = await request(app)
      .post('/api/v1/auth/forgot-password')
      .set('Origin', 'https://evil-phishing.attacker.test')
      .set('Referer', 'https://evil-phishing.attacker.test/forgot')
      .set('Host', 'evil-host.attacker.test')
      .send({ email: userRow.email });

    expect(res.status).toBe(200);
    expect(res.body.data.accepted).toBe(true);
    expect(mockDb.getPasswordResetTokenInsertCalls()).toBe(1);
    expect(mockSmtp.messages.length).toBe(beforeCount + 1);

    const msg = mockSmtp.messages[mockSmtp.messages.length - 1]!;
    expect(msg.textPart).toContain('https://trusted-app.subvault.test/?resetToken=');
    expect(msg.htmlPart).toContain('href="https://trusted-app.subvault.test/?resetToken=');
    expect(msg.textPart).not.toContain('evil-phishing.attacker.test');
    expect(msg.htmlPart).not.toContain('evil-phishing.attacker.test');
    expect(msg.textPart).not.toContain('evil-host.attacker.test');
    expect(msg.htmlPart).not.toContain('evil-host.attacker.test');
    expect(msg.textPart).not.toContain('cors-other.subvault.test');
    expect(msg.htmlPart).not.toContain('cors-other.subvault.test');
  });

  it('escapes HTML injection payloads in password reset, email change, and SMTP test HTML email templates', async () => {
    expect(escapeHtml(`<script>alert("x" & 'y')</script>`)).toBe(
      '&lt;script&gt;alert(&quot;x&quot; &amp; &#39;y&#39;)&lt;/script&gt;'
    );

    const maliciousName = `<img src=x onerror="alert(1)"> & 'Owner' <script>steal()</script>`;
    const expectedEscapedName = escapeHtml(maliciousName);
    const meta = { ipAddress: '127.0.0.1', userAgent: 'vitest', requestId: crypto.randomUUID() };
    const env = makeEnv({
      PUBLIC_APP_URL: 'https://trusted-app.subvault.test',
      SYSTEM_SMTP_HOST: '127.0.0.1',
      SYSTEM_SMTP_PORT: String(mockSmtp.port),
      SYSTEM_SMTP_ENCRYPTION: 'none',
      SYSTEM_SMTP_SENDER_NAME: 'SubVault System',
      SYSTEM_SMTP_SENDER_EMAIL: 'no-reply@system.subvault.local',
    });

    // 1. Password reset email HTML escaping
    const resetUser = {
      id: crypto.randomUUID(),
      email: 'xss-reset@company.test',
      fullName: maliciousName,
      isActive: true,
      suspendedAt: null,
    };
    const resetDb = createTrackingMockDb([[resetUser]]);
    const beforeReset = mockSmtp.messages.length;
    await requestPasswordReset(resetDb.db, env, { email: resetUser.email }, meta);
    expect(mockSmtp.messages.length).toBe(beforeReset + 1);

    const resetMsg = mockSmtp.messages[mockSmtp.messages.length - 1]!;
    expect(resetMsg.htmlPart).toContain(`<strong>${expectedEscapedName}</strong>`);
    expect(resetMsg.htmlPart).not.toContain('<img src=x');
    expect(resetMsg.htmlPart).not.toContain('<script>');
    expect(resetMsg.htmlPart).toMatch(
      /href="https:\/\/trusted-app\.subvault\.test\/\?resetToken=[^"<>]+"/
    );

    // 2. Email change verification HTML escaping
    const passwordHash = await argon2.hash('ValidCurrentPass#2026');
    const emailChangeUser = {
      id: crypto.randomUUID(),
      email: 'xss-change@company.test',
      fullName: maliciousName,
      passwordHash,
      isActive: true,
      suspendedAt: null,
    };
    const changeDb = createTrackingMockDb([[emailChangeUser], []]);
    const beforeChange = mockSmtp.messages.length;
    await requestUserEmailChange(
      changeDb.db,
      env,
      emailChangeUser.id,
      { newEmail: 'new-safe@company.test', currentPassword: 'ValidCurrentPass#2026' },
      meta
    );
    expect(mockSmtp.messages.length).toBe(beforeChange + 1);

    const changeMsg = mockSmtp.messages[mockSmtp.messages.length - 1]!;
    expect(changeMsg.htmlPart).toContain(`<strong>${expectedEscapedName}</strong>`);
    expect(changeMsg.htmlPart).not.toContain('<img src=x');
    expect(changeMsg.htmlPart).not.toContain('<script>');

    // 3. Workspace SMTP test email HTML escaping (malicious senderName)
    const workspaceId = crypto.randomUUID();
    const actorUserId = crypto.randomUUID();
    const maliciousSender = `<b>Acme & "Ops"</b><script>alert('smtp')</script>`;
    const smtpTestDb = createTrackingMockDb([
      [
        {
          workspaceId,
          workspaceArchivedAt: null,
          organizationId: crypto.randomUUID(),
          role: 'owner',
          userIsActive: true,
          userSuspendedAt: null,
        },
      ],
      [{ status: 'active', suspendedAt: null }], // active organization check
      [], // no existing saved email channel
    ]);
    const beforeTestEmail = mockSmtp.messages.length;
    await testWorkspaceSmtpSettings(
      smtpTestDb.db,
      env,
      workspaceId,
      actorUserId,
      {
        mode: 'send_test',
        recipientEmail: 'admin@company.test',
        draftConfig: {
          host: '127.0.0.1',
          port: mockSmtp.port,
          encryption: 'none',
          senderName: maliciousSender,
          senderEmail: 'alerts@company.test',
        },
      },
      meta
    );
    expect(mockSmtp.messages.length).toBe(beforeTestEmail + 1);

    const testEmailMsg = mockSmtp.messages[mockSmtp.messages.length - 1]!;
    expect(testEmailMsg.htmlPart).toContain(escapeHtml(maliciousSender));
    expect(testEmailMsg.htmlPart).not.toContain('<script>');
    expect(testEmailMsg.htmlPart).not.toContain('<b>Acme');
  });
});
