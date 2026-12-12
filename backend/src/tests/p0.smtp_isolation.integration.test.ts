import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../app.js';
import { loadEnv, type AppEnv } from '../config/env.js';
import {
  resolveAuthorizedWorkspaceSmtpConfig,
  resolveSystemSmtpConfig,
} from '../modules/notifications/smtp.service.js';
import { decryptSecretPayload } from '../shared/vaultCrypto.js';
import {
  bootstrapTestDatabase,
  enablePublicRegistrationForTest,
  teardownTestDatabase,
  type TestDbContext,
} from './setup.js';

interface SessionJar {
  userId: string;
  email: string;
  cookies: Record<string, string>;
}

interface CapturedEmail {
  mailFrom: string;
  rcptTo: string[];
  authLines: string[];
  rawData: string;
  decodedText: string;
}

function parseCookies(setCookieHeaders: string[] | string | undefined): Record<string, string> {
  const list = Array.isArray(setCookieHeaders)
    ? setCookieHeaders
    : setCookieHeaders
      ? [setCookieHeaders]
      : [];
  const jar: Record<string, string> = {};
  for (const raw of list) {
    const firstPart = raw.split(';')[0] ?? '';
    const eqIdx = firstPart.indexOf('=');
    if (eqIdx > 0) {
      jar[firstPart.slice(0, eqIdx).trim()] = firstPart.slice(eqIdx + 1).trim();
    }
  }
  return jar;
}

function cookieHeader(jar: Record<string, string>): string {
  return Object.entries(jar)
    .map(([k, v]) => `${k}=${v}`)
    .join('; ');
}

function decodeBase64MimeBodies(rawMime: string): string {
  const chunks: string[] = [rawMime];
  const base64BlockRegex =
    /Content-Transfer-Encoding:\s*base64\r?\n\r?\n([A-Za-z0-9+/=\r\n]+?)(?:\r?\n--|\r?\n\.\r?\n|$)/gi;
  let match: RegExpExecArray | null;
  while ((match = base64BlockRegex.exec(rawMime)) !== null) {
    const b64 = (match[1] ?? '').replace(/\s+/g, '');
    if (b64) {
      try {
        chunks.push(Buffer.from(b64, 'base64').toString('utf8'));
      } catch {
        // ignore decode error
      }
    }
  }
  return chunks.join('\n');
}

async function startLocalMockSmtpServer(options?: {
  failAuthEcho?: boolean;
}): Promise<{
  port: number;
  messages: CapturedEmail[];
  connections: number;
  close: () => Promise<void>;
}> {
  const messages: CapturedEmail[] = [];
  const state = { connections: 0 };

  const server = net.createServer((socket) => {
    state.connections += 1;
    let buffer = '';
    let inDataMode = false;
    let dataBuffer = '';
    let currentFrom = '';
    let currentRcpt: string[] = [];
    const currentAuthLines: string[] = [];
    let awaitingAuthLoginUser = false;
    let awaitingAuthLoginPass = false;

    socket.write('220 mock-smtp.subvault.local ESMTP Ready\r\n');

    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');

      while (true) {
        if (inDataMode) {
          const endIdx = buffer.indexOf('\r\n.\r\n');
          if (endIdx === -1) break;

          dataBuffer += buffer.slice(0, endIdx);
          buffer = buffer.slice(endIdx + 5);
          inDataMode = false;

          messages.push({
            mailFrom: currentFrom,
            rcptTo: [...currentRcpt],
            authLines: [...currentAuthLines],
            rawData: dataBuffer,
            decodedText: decodeBase64MimeBodies(dataBuffer),
          });
          dataBuffer = '';
          socket.write('250 2.0.0 Ok: queued as MOCKISO1\r\n');
          continue;
        }

        const lineEnd = buffer.indexOf('\r\n');
        if (lineEnd === -1) break;

        const line = buffer.slice(0, lineEnd);
        buffer = buffer.slice(lineEnd + 2);

        if (awaitingAuthLoginUser) {
          awaitingAuthLoginUser = false;
          awaitingAuthLoginPass = true;
          currentAuthLines.push(`LOGIN_USER:${line}`);
          socket.write('334 UGFzc3dvcmQ6\r\n');
          continue;
        }

        if (awaitingAuthLoginPass) {
          awaitingAuthLoginPass = false;
          currentAuthLines.push(`LOGIN_PASS:${line}`);
          if (options?.failAuthEcho) {
            const decoded = Buffer.from(line, 'base64').toString('utf8');
            socket.write(`535 5.7.8 Auth failed for secret ${decoded} (${line})\r\n`);
          } else {
            socket.write('235 2.7.0 Authentication successful\r\n');
          }
          continue;
        }

        const upper = line.toUpperCase();
        if (upper.startsWith('EHLO') || upper.startsWith('HELO')) {
          socket.write(
            '250-mock-smtp.subvault.local\r\n250-PIPELINING\r\n250-AUTH PLAIN LOGIN\r\n250 8BITMIME\r\n'
          );
        } else if (upper.startsWith('AUTH PLAIN')) {
          currentAuthLines.push(line);
          if (options?.failAuthEcho) {
            socket.write(`535 5.7.8 Invalid credentials for ${line}\r\n`);
          } else {
            socket.write('235 2.7.0 Authentication successful\r\n');
          }
        } else if (upper.startsWith('AUTH LOGIN')) {
          awaitingAuthLoginUser = true;
          socket.write('334 VXNlcm5hbWU6\r\n');
        } else if (upper.startsWith('MAIL FROM:')) {
          currentFrom = line.slice(10).trim();
          currentRcpt = [];
          socket.write('250 2.1.0 Ok\r\n');
        } else if (upper.startsWith('RCPT TO:')) {
          currentRcpt.push(line.slice(8).trim());
          socket.write('250 2.1.5 Ok\r\n');
        } else if (upper === 'DATA') {
          inDataMode = true;
          dataBuffer = '';
          socket.write('354 End data with <CR><LF>.<CR><LF>\r\n');
        } else if (upper === 'QUIT') {
          socket.write('221 2.0.0 Bye\r\n');
          socket.end();
        } else {
          socket.write('250 2.0.0 Ok\r\n');
        }
      }
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });

  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;

  return {
    port,
    messages,
    get connections() {
      return state.connections;
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}

describe('P0 Security Fix 1 — Cross-Tenant SMTP Isolation (CRIT-01)', () => {
  const TRUSTED_ORIGIN = 'http://localhost:3000';
  const FIXED_VAULT_KEK = 'p0_smtp_isolation_vault_kek_minimum_thirty_two_chars_001';

  let ctx: TestDbContext;
  let companyASmtp: Awaited<ReturnType<typeof startLocalMockSmtpServer>>;
  let companyBSmtp: Awaited<ReturnType<typeof startLocalMockSmtpServer>>;
  let systemSmtpServer: Awaited<ReturnType<typeof startLocalMockSmtpServer>>;
  let failingSmtpServer: Awaited<ReturnType<typeof startLocalMockSmtpServer>>;

  let envWithoutSystemSmtp: AppEnv;
  let envWithSystemSmtp: AppEnv;
  let envWithFailingSystemSmtp: AppEnv;

  let appWithoutSystemSmtp: ReturnType<typeof createApp>;
  let appWithSystemSmtp: ReturnType<typeof createApp>;
  let appWithFailingSystemSmtp: ReturnType<typeof createApp>;

  let tempSecretDir: string;
  let systemSmtpUserFile: string;
  let systemSmtpPassFile: string;

  let userA: SessionJar;
  let userB: SessionJar;
  let memberA: SessionJar;
  let orgAId: string;
  let orgBId: string;
  let wsAId: string;
  let wsBId: string;
  let personalWsAId: string;

  function buildBaseEnv(extra: Record<string, string> = {}): AppEnv {
    return loadEnv({
      NODE_ENV: 'production',
      PORT: '4000',
      HOST: '127.0.0.1',
      TRUST_PROXY_HOPS: '1',
      CORS_ORIGIN: TRUSTED_ORIGIN,
      PUBLIC_APP_URL: TRUSTED_ORIGIN,
      DATABASE_URL: ctx.appUrl,
      JWT_SECRET: 'p0_smtp_isolation_jwt_secret_minimum_thirty_two_chars_001',
      COOKIE_SECRET: 'p0_smtp_isolation_cookie_secret_minimum_thirty_two_chars_002',
      VAULT_KEK: FIXED_VAULT_KEK,
      COOKIE_SECURE: 'false',
      STORAGE_DRIVER: 'local',
      LOCAL_UPLOAD_DIR: '/tmp/subvault_p0_smtp_uploads',
      AUTH_RATE_LIMIT_MAX: '500',
      LOG_LEVEL: 'silent',
      ...extra,
    });
  }

  async function registerAndAssignOrg(
    appInstance: ReturnType<typeof createApp>,
    email: string,
    fullName: string,
    orgName: string,
    orgSlug: string,
    wsName: string,
    wsSlug: string
  ): Promise<{ jar: SessionJar; orgId: string; wsId: string; personalWsId: string }> {
    const reg = await request(appInstance)
      .post('/api/v1/auth/register')
      .set('Origin', TRUSTED_ORIGIN)
      .send({ email, password: 'StrongPassword#2026', fullName });
    expect(reg.status).toBe(201);

    const jar: SessionJar = {
      userId: reg.body.data.user.id,
      email,
      cookies: parseCookies(reg.headers['set-cookie']),
    };
    const personalWsId = reg.body.data.activeWorkspaceId as string;

    const orgRes = await ctx.adminRuntime.pool.query<{ id: string }>(
      `INSERT INTO organizations (name, slug, status, created_by)
       VALUES ($1, $2, 'active', $3)
       RETURNING id`,
      [orgName, orgSlug, jar.userId]
    );
    const orgId = orgRes.rows[0]!.id;

    await ctx.adminRuntime.pool.query(
      `UPDATE users SET organization_id = $1, company_role = 'company_admin' WHERE id = $2`,
      [orgId, jar.userId]
    );

    const wsRes = await ctx.adminRuntime.pool.query<{ id: string }>(
      `INSERT INTO workspaces (organization_id, name, slug, type, created_by)
       VALUES ($1, $2, $3, 'company', $4)
       RETURNING id`,
      [orgId, wsName, wsSlug, jar.userId]
    );
    const wsId = wsRes.rows[0]!.id;

    await ctx.adminRuntime.pool.query(
      `INSERT INTO workspace_members (workspace_id, user_id, role)
       VALUES ($1, $2, 'owner')`,
      [wsId, jar.userId]
    );

    return { jar, orgId, wsId, personalWsId };
  }

  beforeAll(async () => {
    companyASmtp = await startLocalMockSmtpServer();
    companyBSmtp = await startLocalMockSmtpServer();
    systemSmtpServer = await startLocalMockSmtpServer();
    failingSmtpServer = await startLocalMockSmtpServer({ failAuthEcho: true });
    ctx = await bootstrapTestDatabase();
    await enablePublicRegistrationForTest(ctx);

    tempSecretDir = fs.mkdtempSync(path.join(os.tmpdir(), 'subvault-sys-smtp-'));
    systemSmtpUserFile = path.join(tempSecretDir, 'system_smtp_user');
    systemSmtpPassFile = path.join(tempSecretDir, 'system_smtp_pass');
    fs.writeFileSync(systemSmtpUserFile, 'docker-secret-sys-mailer@subvault.local\n', {
      mode: 0o600,
    });
    fs.writeFileSync(systemSmtpPassFile, 'DockerSecretSysSmtpPass!98765\n', { mode: 0o600 });

    envWithoutSystemSmtp = buildBaseEnv();
    envWithSystemSmtp = buildBaseEnv({
      SYSTEM_SMTP_HOST: '127.0.0.1',
      SYSTEM_SMTP_PORT: String(systemSmtpServer.port),
      SYSTEM_SMTP_ENCRYPTION: 'none',
      SYSTEM_SMTP_USERNAME_FILE: systemSmtpUserFile,
      SYSTEM_SMTP_PASSWORD_FILE: systemSmtpPassFile,
      SYSTEM_SMTP_SENDER_NAME: 'SubVault System Mailer',
      SYSTEM_SMTP_SENDER_EMAIL: 'no-reply@system.subvault.local',
    });
    envWithFailingSystemSmtp = buildBaseEnv({
      SYSTEM_SMTP_HOST: '127.0.0.1',
      SYSTEM_SMTP_PORT: String(failingSmtpServer.port),
      SYSTEM_SMTP_ENCRYPTION: 'none',
      SYSTEM_SMTP_USERNAME: 'failing-sys@subvault.local',
      SYSTEM_SMTP_PASSWORD: 'TopSecretSystemPassword#404',
      SYSTEM_SMTP_SENDER_NAME: 'SubVault System Mailer',
      SYSTEM_SMTP_SENDER_EMAIL: 'no-reply@system.subvault.local',
    });

    appWithoutSystemSmtp = createApp({ env: envWithoutSystemSmtp, dbRuntime: ctx.appRuntime });
    appWithSystemSmtp = createApp({ env: envWithSystemSmtp, dbRuntime: ctx.appRuntime });
    appWithFailingSystemSmtp = createApp({
      env: envWithFailingSystemSmtp,
      dbRuntime: ctx.appRuntime,
    });

    const tenantA = await registerAndAssignOrg(
      appWithoutSystemSmtp,
      'admin-a@company-a.test',
      'Company A Admin',
      'Company A Corp',
      'company-a-corp',
      'Company A Workspace',
      'company-a-ws'
    );
    userA = tenantA.jar;
    orgAId = tenantA.orgId;
    wsAId = tenantA.wsId;
    personalWsAId = tenantA.personalWsId;

    // Register a non-admin member in Company A to test workspace:read redaction
    const regMemberA = await request(appWithoutSystemSmtp)
      .post('/api/v1/auth/register')
      .set('Origin', TRUSTED_ORIGIN)
      .send({
        email: 'member-a@company-a.test',
        password: 'StrongPassword#2026',
        fullName: 'Company A Member',
      });
    expect(regMemberA.status).toBe(201);
    memberA = {
      userId: regMemberA.body.data.user.id,
      email: 'member-a@company-a.test',
      cookies: parseCookies(regMemberA.headers['set-cookie']),
    };
    await ctx.adminRuntime.pool.query(
      `UPDATE users SET organization_id = $1, company_role = 'member' WHERE id = $2`,
      [orgAId, memberA.userId]
    );
    await ctx.adminRuntime.pool.query(
      `INSERT INTO workspace_members (workspace_id, user_id, role) VALUES ($1, $2, 'member')`,
      [wsAId, memberA.userId]
    );

    const tenantB = await registerAndAssignOrg(
      appWithoutSystemSmtp,
      'admin-b@company-b.test',
      'Company B Admin',
      'Company B Corp',
      'company-b-corp',
      'Company B Workspace',
      'company-b-ws'
    );
    userB = tenantB.jar;
    orgBId = tenantB.orgId;
    wsBId = tenantB.wsId;

    // Configure Company B's workspace SMTP (with encrypted secret under VAULT_KEK)
    const setupB = await request(appWithoutSystemSmtp)
      .put(`/api/v1/workspaces/${wsBId}/smtp`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', cookieHeader(userB.cookies))
      .set('X-CSRF-Token', userB.cookies.sv_csrf!)
      .send({
        host: '127.0.0.1',
        port: companyBSmtp.port,
        encryption: 'none',
        username: 'smtp-b@company-b.test',
        password: 'CompanyBSecretSmtpPassword!2026',
        senderName: 'Company B Mailer',
        senderEmail: 'alerts@company-b.test',
        isEnabled: true,
      });
    expect(setupB.status).toBe(200);
    expect(setupB.body.data.hasPassword).toBe(true);
    expect(JSON.stringify(setupB.body)).not.toContain('CompanyBSecretSmtpPassword!2026');
  });

  afterAll(async () => {
    if (tempSecretDir && fs.existsSync(tempSecretDir)) {
      fs.rmSync(tempSecretDir, { recursive: true, force: true });
    }
    if (failingSmtpServer) await failingSmtpServer.close();
    if (systemSmtpServer) await systemSmtpServer.close();
    if (companyBSmtp) await companyBSmtp.close();
    if (companyASmtp) await companyASmtp.close();
    if (ctx) await teardownTestDatabase(ctx);
  });

  it('prevents unauthenticated password-reset requests from using any tenant SMTP when system SMTP is not configured', async () => {
    expect(resolveSystemSmtpConfig(envWithoutSystemSmtp)).toBeNull();

    const beforeBCount = companyBSmtp.messages.length;
    const beforeACount = companyASmtp.messages.length;

    // User A has no workspace SMTP; Company B has active workspace SMTP.
    // Previously resolveActiveSmtpConfigForUser would scan all workspaces and relay via Company B's SMTP!
    const res = await request(appWithoutSystemSmtp)
      .post('/api/v1/auth/forgot-password')
      .set('Origin', TRUSTED_ORIGIN)
      .set('X-Workspace-Id', wsBId)
      .send({ email: userA.email, workspaceId: wsBId });

    expect(res.status).toBe(200);
    expect(res.body.data.accepted).toBe(true);
    expect(companyBSmtp.messages.length).toBe(beforeBCount);
    expect(companyASmtp.messages.length).toBe(beforeACount);

    // No dangling password reset tokens should be generated when system SMTP is absent
    const tokenRows = await ctx.adminRuntime.pool.query(
      `SELECT id FROM password_reset_tokens WHERE user_id = $1 AND used_at IS NULL`,
      [userA.userId]
    );
    expect(tokenRows.rowCount).toBe(0);
  });

  it('prevents email-change verification from relaying through another tenant SMTP or any workspace SMTP when system SMTP is missing', async () => {
    const beforeBCount = companyBSmtp.messages.length;

    // Company A user tries email change while only Company B has workspace SMTP
    const res = await request(appWithoutSystemSmtp)
      .post('/api/v1/auth/me/email/request-change')
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', cookieHeader(userA.cookies))
      .set('X-CSRF-Token', userA.cookies.sv_csrf!)
      .set('X-Workspace-Id', wsBId)
      .send({
        newEmail: 'user-a-new@company-a.test',
        currentPassword: 'StrongPassword#2026',
        workspaceId: wsBId,
      });

    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe('SYSTEM_SMTP_NOT_CONFIGURED');
    expect(companyBSmtp.messages.length).toBe(beforeBCount);

    // Even Company B user (whose own workspace HAS SMTP configured) must NOT relay auth emails via workspace SMTP
    const resB = await request(appWithoutSystemSmtp)
      .post('/api/v1/auth/me/email/request-change')
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', cookieHeader(userB.cookies))
      .set('X-CSRF-Token', userB.cookies.sv_csrf!)
      .send({
        newEmail: 'user-b-new@company-b.test',
        currentPassword: 'StrongPassword#2026',
      });

    expect(resB.status).toBe(503);
    expect(resB.body.error.code).toBe('SYSTEM_SMTP_NOT_CONFIGURED');
    expect(companyBSmtp.messages.length).toBe(beforeBCount);

    const pendingRows = await ctx.adminRuntime.pool.query(
      `SELECT id FROM email_change_requests WHERE user_id IN ($1, $2)`,
      [userA.userId, userB.userId]
    );
    expect(pendingRows.rowCount).toBe(0);
  });

  it('blocks a Company A user from reading, updating, testing, or resolving Company B workspace SMTP configuration', async () => {
    const beforeBCount = companyBSmtp.messages.length;

    const getCross = await request(appWithoutSystemSmtp)
      .get(`/api/v1/workspaces/${wsBId}/smtp`)
      .set('Cookie', cookieHeader(userA.cookies));
    expect(getCross.status).toBe(403);

    const putCross = await request(appWithoutSystemSmtp)
      .put(`/api/v1/workspaces/${wsBId}/smtp`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', cookieHeader(userA.cookies))
      .set('X-CSRF-Token', userA.cookies.sv_csrf!)
      .send({
        host: '127.0.0.1',
        port: companyASmtp.port,
        encryption: 'none',
        senderName: 'Hijacked',
        senderEmail: 'hijack@company-a.test',
        isEnabled: true,
      });
    expect(putCross.status).toBe(403);

    const testCross = await request(appWithoutSystemSmtp)
      .post(`/api/v1/workspaces/${wsBId}/smtp/test`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', cookieHeader(userA.cookies))
      .set('X-CSRF-Token', userA.cookies.sv_csrf!)
      .send({ mode: 'send_test', recipientEmail: 'attacker@company-a.test' });
    expect(testCross.status).toBe(403);
    expect(companyBSmtp.messages.length).toBe(beforeBCount);

    // Direct service-level isolation check: resolveAuthorizedWorkspaceSmtpConfig must also refuse cross-tenant access
    await expect(
      resolveAuthorizedWorkspaceSmtpConfig(
        ctx.appRuntime.db,
        envWithoutSystemSmtp,
        wsBId,
        userA.userId
      )
    ).rejects.toMatchObject({ statusCode: 403 });
  });

  it('denies workspace SMTP operations when the owning organization is suspended and restores access when active', async () => {
    // Suspend Company B organization
    await ctx.adminRuntime.pool.query(
      `UPDATE organizations SET status = 'suspended', suspended_at = now() WHERE id = $1`,
      [orgBId]
    );

    try {
      const getSuspended = await request(appWithoutSystemSmtp)
        .get(`/api/v1/workspaces/${wsBId}/smtp`)
        .set('Cookie', cookieHeader(userB.cookies));
      expect(getSuspended.status).toBe(403);
      expect(getSuspended.body.error.code).toBe('ORGANIZATION_INACTIVE');

      const testSuspended = await request(appWithoutSystemSmtp)
        .post(`/api/v1/workspaces/${wsBId}/smtp/test`)
        .set('Origin', TRUSTED_ORIGIN)
        .set('Cookie', cookieHeader(userB.cookies))
        .set('X-CSRF-Token', userB.cookies.sv_csrf!)
        .send({ mode: 'verify' });
      expect(testSuspended.status).toBe(403);
      expect(testSuspended.body.error.code).toBe('ORGANIZATION_INACTIVE');

      await expect(
        resolveAuthorizedWorkspaceSmtpConfig(
          ctx.appRuntime.db,
          envWithoutSystemSmtp,
          wsBId,
          userB.userId
        )
      ).rejects.toMatchObject({ statusCode: 403, code: 'ORGANIZATION_INACTIVE' });
    } finally {
      // Restore Company B organization to active
      await ctx.adminRuntime.pool.query(
        `UPDATE organizations SET status = 'active', suspended_at = NULL WHERE id = $1`,
        [orgBId]
      );
    }
  });

  it('delivers password-reset and email-change emails exclusively via dedicated system SMTP (with Docker secret *_FILE) without touching tenant SMTP', async () => {
    const resolvedSys = resolveSystemSmtpConfig(envWithSystemSmtp);
    expect(resolvedSys).not.toBeNull();
    expect(resolvedSys!.username).toBe('docker-secret-sys-mailer@subvault.local');
    expect(resolvedSys!.password).toBe('DockerSecretSysSmtpPass!98765');

    const beforeSysCount = systemSmtpServer.messages.length;
    const beforeBCount = companyBSmtp.messages.length;

    // 1. Password reset via system SMTP
    const resetRes = await request(appWithSystemSmtp)
      .post('/api/v1/auth/forgot-password')
      .set('Origin', TRUSTED_ORIGIN)
      .send({ email: userA.email });
    expect(resetRes.status).toBe(200);
    expect(systemSmtpServer.messages.length).toBe(beforeSysCount + 1);
    expect(companyBSmtp.messages.length).toBe(beforeBCount);

    const resetMsg = systemSmtpServer.messages[systemSmtpServer.messages.length - 1]!;
    expect(resetMsg.mailFrom).toContain('no-reply@system.subvault.local');
    expect(resetMsg.rcptTo.join(',')).toContain(userA.email);
    expect(resetMsg.decodedText).toContain('resetToken=');

    // 2. Email change verification via system SMTP
    const emailChangeRes = await request(appWithSystemSmtp)
      .post('/api/v1/auth/me/email/request-change')
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', cookieHeader(userA.cookies))
      .set('X-CSRF-Token', userA.cookies.sv_csrf!)
      .send({
        newEmail: 'user-a-verified@company-a.test',
        currentPassword: 'StrongPassword#2026',
      });
    expect(emailChangeRes.status).toBe(200);
    expect(systemSmtpServer.messages.length).toBe(beforeSysCount + 2);
    expect(companyBSmtp.messages.length).toBe(beforeBCount);

    const verifyMsg = systemSmtpServer.messages[systemSmtpServer.messages.length - 1]!;
    expect(verifyMsg.mailFrom).toContain('no-reply@system.subvault.local');
    expect(verifyMsg.rcptTo.join(',')).toContain('user-a-verified@company-a.test');
    expect(verifyMsg.decodedText).toMatch(/\b\d{6}\b/);
  });

  it('fails safely without cross-tenant fallback or secret leakage when system SMTP authentication fails', async () => {
    const beforeBCount = companyBSmtp.messages.length;

    const failEmailChange = await request(appWithFailingSystemSmtp)
      .post('/api/v1/auth/me/email/request-change')
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', cookieHeader(userA.cookies))
      .set('X-CSRF-Token', userA.cookies.sv_csrf!)
      .send({
        newEmail: 'user-a-fail-check@company-a.test',
        currentPassword: 'StrongPassword#2026',
      });

    expect(failEmailChange.status).toBe(400);
    expect(failEmailChange.body.error.code).toBe('SMTP_DELIVERY_FAILED');
    // Must NEVER leak the system SMTP password or its Base64 encoding
    const serialized = JSON.stringify(failEmailChange.body);
    expect(serialized).not.toContain('TopSecretSystemPassword#404');
    expect(serialized).not.toContain(
      Buffer.from('TopSecretSystemPassword#404', 'utf8').toString('base64')
    );
    // Must NEVER fall back to Company B's working workspace SMTP
    expect(companyBSmtp.messages.length).toBe(beforeBCount);
  });

  it('preserves legitimate workspace SMTP operations and encrypted VAULT_KEK storage for authorized admins in active organizations', async () => {
    const secretA = 'CompanyALegitSmtpPass!2026';

    const putA = await request(appWithSystemSmtp)
      .put(`/api/v1/workspaces/${wsAId}/smtp`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', cookieHeader(userA.cookies))
      .set('X-CSRF-Token', userA.cookies.sv_csrf!)
      .send({
        host: '127.0.0.1',
        port: companyASmtp.port,
        encryption: 'none',
        username: 'smtp-a@company-a.test',
        password: secretA,
        senderName: 'Company A Alerts',
        senderEmail: 'alerts@company-a.test',
        isEnabled: true,
      });
    expect(putA.status).toBe(200);
    expect(putA.body.data.configured).toBe(true);
    expect(putA.body.data.hasPassword).toBe(true);
    expect(JSON.stringify(putA.body)).not.toContain(secretA);

    // Verify encrypted at rest with unchanged VAULT_KEK
    const secretRow = await ctx.adminRuntime.pool.query<{
      encrypted_payload: Buffer;
      payload_iv: Buffer;
      payload_auth_tag: Buffer;
      wrapped_dek: Buffer;
      dek_iv: Buffer;
      dek_auth_tag: Buffer;
    }>(
      `SELECT sv.encrypted_payload, sv.payload_iv, sv.payload_auth_tag, sv.wrapped_dek, sv.dek_iv, sv.dek_auth_tag
       FROM secret_versions sv
       INNER JOIN secret_entries se ON se.id = sv.secret_id
       WHERE se.workspace_id = $1 AND se.deleted_at IS NULL AND sv.version = se.current_version`,
      [wsAId]
    );
    expect(secretRow.rowCount).toBe(1);
    const decrypted = decryptSecretPayload(
      {
        wrappedDek: secretRow.rows[0]!.wrapped_dek,
        dekIv: secretRow.rows[0]!.dek_iv,
        dekAuthTag: secretRow.rows[0]!.dek_auth_tag,
        encryptedPayload: secretRow.rows[0]!.encrypted_payload,
        payloadIv: secretRow.rows[0]!.payload_iv,
        payloadAuthTag: secretRow.rows[0]!.payload_auth_tag,
      },
      FIXED_VAULT_KEK
    );
    expect(decrypted).toBe(secretA);

    // Legitimate workspace SMTP test email delivers to Company A's SMTP server only
    const beforeACount = companyASmtp.messages.length;
    const beforeBCount = companyBSmtp.messages.length;
    const testA = await request(appWithSystemSmtp)
      .post(`/api/v1/workspaces/${wsAId}/smtp/test`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', cookieHeader(userA.cookies))
      .set('X-CSRF-Token', userA.cookies.sv_csrf!)
      .send({ mode: 'send_test', recipientEmail: 'ops@company-a.test' });
    expect(testA.status).toBe(200);
    expect(testA.body.data.ok).toBe(true);
    expect(companyASmtp.messages.length).toBe(beforeACount + 1);
    expect(companyBSmtp.messages.length).toBe(beforeBCount);

    // Legitimate service-level resolution succeeds for Company A admin in active Company A org
    const resolvedA = await resolveAuthorizedWorkspaceSmtpConfig(
      ctx.appRuntime.db,
      envWithSystemSmtp,
      wsAId,
      userA.userId
    );
    expect(resolvedA).not.toBeNull();
    expect(resolvedA!.workspaceId).toBe(wsAId);
    expect(resolvedA!.config.password).toBe(secretA);
    expect(resolvedA!.config.senderEmail).toBe('alerts@company-a.test');

    // Confirm orgAId is still referenced and intact
    const orgCheck = await ctx.adminRuntime.pool.query<{ status: string }>(
      `SELECT status FROM organizations WHERE id = $1`,
      [orgAId]
    );
    expect(orgCheck.rows[0]!.status).toBe('active');
  });

  it('P0 regression: blocks saved SMTP credential exfiltration when test draftConfig changes host, port, encryption, or username', async () => {
    const beforeBConnections = companyBSmtp.connections;

    // 1. Attempt to point Company A's saved SMTP password to Company B's mock SMTP listener via draftConfig.port
    const exfilPort = await request(appWithSystemSmtp)
      .post(`/api/v1/workspaces/${wsAId}/smtp/test`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', cookieHeader(userA.cookies))
      .set('X-CSRF-Token', userA.cookies.sv_csrf!)
      .send({
        mode: 'verify',
        draftConfig: {
          host: '127.0.0.1',
          port: companyBSmtp.port,
          encryption: 'none',
          username: 'smtp-a@company-a.test',
          senderName: 'Company A Alerts',
          senderEmail: 'alerts@company-a.test',
        },
      });
    expect(exfilPort.status).toBe(400);
    expect(exfilPort.body.error.code).toBe('SMTP_PASSWORD_REQUIRED_FOR_DRAFT_CHANGE');
    expect(companyBSmtp.connections).toBe(beforeBConnections);

    // 2. Attempt to change host without explicit password
    const exfilHost = await request(appWithSystemSmtp)
      .post(`/api/v1/workspaces/${wsAId}/smtp/test`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', cookieHeader(userA.cookies))
      .set('X-CSRF-Token', userA.cookies.sv_csrf!)
      .send({
        mode: 'verify',
        draftConfig: {
          host: 'attacker.invalid',
          port: companyASmtp.port,
          encryption: 'none',
          username: 'smtp-a@company-a.test',
          senderName: 'Company A Alerts',
          senderEmail: 'alerts@company-a.test',
        },
      });
    expect(exfilHost.status).toBe(400);
    expect(exfilHost.body.error.code).toBe('SMTP_PASSWORD_REQUIRED_FOR_DRAFT_CHANGE');

    // 3. Attempt to change encryption without explicit password
    const exfilEnc = await request(appWithSystemSmtp)
      .post(`/api/v1/workspaces/${wsAId}/smtp/test`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', cookieHeader(userA.cookies))
      .set('X-CSRF-Token', userA.cookies.sv_csrf!)
      .send({
        mode: 'verify',
        draftConfig: {
          host: '127.0.0.1',
          port: companyASmtp.port,
          encryption: 'starttls',
          username: 'smtp-a@company-a.test',
          senderName: 'Company A Alerts',
          senderEmail: 'alerts@company-a.test',
        },
      });
    expect(exfilEnc.status).toBe(400);
    expect(exfilEnc.body.error.code).toBe('SMTP_PASSWORD_REQUIRED_FOR_DRAFT_CHANGE');

    // 4. Attempt to change username without explicit password
    const exfilUser = await request(appWithSystemSmtp)
      .post(`/api/v1/workspaces/${wsAId}/smtp/test`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', cookieHeader(userA.cookies))
      .set('X-CSRF-Token', userA.cookies.sv_csrf!)
      .send({
        mode: 'verify',
        draftConfig: {
          host: '127.0.0.1',
          port: companyASmtp.port,
          encryption: 'none',
          username: 'different-user@company-a.test',
          senderName: 'Company A Alerts',
          senderEmail: 'alerts@company-a.test',
        },
      });
    expect(exfilUser.status).toBe(400);
    expect(exfilUser.body.error.code).toBe('SMTP_PASSWORD_REQUIRED_FOR_DRAFT_CHANGE');

    // 5. Two-step bypass attempt via PUT /smtp changing destination without password or clearPassword=true -> BLOCKED
    const rebindPort = await request(appWithSystemSmtp)
      .put(`/api/v1/workspaces/${wsAId}/smtp`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', cookieHeader(userA.cookies))
      .set('X-CSRF-Token', userA.cookies.sv_csrf!)
      .send({
        host: '127.0.0.1',
        port: companyBSmtp.port,
        encryption: 'none',
        username: 'smtp-a@company-a.test',
        senderName: 'Company A Alerts',
        senderEmail: 'alerts@company-a.test',
        isEnabled: true,
      });
    expect(rebindPort.status).toBe(400);
    expect(rebindPort.body.error.code).toBe('SMTP_PASSWORD_REQUIRED_FOR_TARGET_CHANGE');

    // Non-auth-target update (senderName only) still preserves saved password cleanly
    const benignUpdate = await request(appWithSystemSmtp)
      .put(`/api/v1/workspaces/${wsAId}/smtp`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', cookieHeader(userA.cookies))
      .set('X-CSRF-Token', userA.cookies.sv_csrf!)
      .send({
        host: '127.0.0.1',
        port: companyASmtp.port,
        encryption: 'none',
        username: 'smtp-a@company-a.test',
        senderName: 'Company A Alerts Updated',
        senderEmail: 'alerts@company-a.test',
        isEnabled: true,
      });
    expect(benignUpdate.status).toBe(200);
    expect(benignUpdate.body.data.hasPassword).toBe(true);
    expect(companyBSmtp.connections).toBe(beforeBConnections);
  });

  it('P1 regression: redacts raw SMTP metadata on GET /notification-channels and blocks email channel shadowing on POST /notification-channels', async () => {
    // 1. Standard workspace member (workspace:read only) must NOT receive routingConfig, configSecretId, host, or username
    const memberChannels = await request(appWithSystemSmtp)
      .get(`/api/v1/workspaces/${wsAId}/notification-channels`)
      .set('Cookie', cookieHeader(memberA.cookies));
    expect(memberChannels.status).toBe(200);
    expect(Array.isArray(memberChannels.body.data)).toBe(true);
    const emailChannel = memberChannels.body.data.find(
      (c: { channelType: string }) => c.channelType === 'email'
    );
    expect(emailChannel).toBeTruthy();
    expect(emailChannel.configured).toBe(true);
    expect(emailChannel.routingConfig).toBeUndefined();
    expect(emailChannel.configSecretId).toBeUndefined();
    const serialized = JSON.stringify(memberChannels.body);
    expect(serialized).not.toContain('smtp-a@company-a.test');
    expect(serialized).not.toContain('CompanyALegitSmtpPass!2026');
    expect(serialized).not.toContain('configSecretId');
    expect(serialized).not.toContain('routingConfig');

    // 2. Authorized owner cannot shadow Workspace SMTP via POST /notification-channels with channelType='email'
    const shadowAttempt = await request(appWithSystemSmtp)
      .post(`/api/v1/workspaces/${wsAId}/notification-channels`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', cookieHeader(userA.cookies))
      .set('X-CSRF-Token', userA.cookies.sv_csrf!)
      .send({
        channelType: 'email',
        displayName: 'Shadow Email Channel',
        isEnabled: true,
        routingConfig: {
          host: '127.0.0.1',
          port: companyBSmtp.port,
          senderEmail: 'shadow@evil.test',
        },
      });
    expect(shadowAttempt.status).toBe(400);
    expect(shadowAttempt.body.error.code).toBe('EMAIL_CHANNEL_MANAGED_BY_SMTP_SETTINGS');

    // 3. Non-email channel creation (in_app) still works for authorized admin and returns sanitized DTO
    const inAppCreate = await request(appWithSystemSmtp)
      .post(`/api/v1/workspaces/${wsAId}/notification-channels`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', cookieHeader(userA.cookies))
      .set('X-CSRF-Token', userA.cookies.sv_csrf!)
      .send({
        channelType: 'in_app',
        displayName: 'Company A In-App Alerts',
        isEnabled: true,
      });
    expect(inAppCreate.status).toBe(201);
    expect(inAppCreate.body.data.channelType).toBe('in_app');
    expect(inAppCreate.body.data.routingConfig).toBeUndefined();
    expect(inAppCreate.body.data.configSecretId).toBeUndefined();
  });

  it('Organization Isolation Policy: blocks organization-assigned users from using personal workspace SMTP', async () => {
    const getPersonalSmtp = await request(appWithSystemSmtp)
      .get(`/api/v1/workspaces/${personalWsAId}/smtp`)
      .set('Cookie', cookieHeader(userA.cookies));
    expect(getPersonalSmtp.status).toBe(403);
    expect(getPersonalSmtp.body.error.code).toBe('ORGANIZATION_WORKSPACE_REQUIRED');

    const putPersonalSmtp = await request(appWithSystemSmtp)
      .put(`/api/v1/workspaces/${personalWsAId}/smtp`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', cookieHeader(userA.cookies))
      .set('X-CSRF-Token', userA.cookies.sv_csrf!)
      .send({
        host: '127.0.0.1',
        port: companyASmtp.port,
        encryption: 'none',
        senderName: 'Personal Bypass',
        senderEmail: 'bypass@company-a.test',
        isEnabled: true,
      });
    expect(putPersonalSmtp.status).toBe(403);
    expect(putPersonalSmtp.body.error.code).toBe('ORGANIZATION_WORKSPACE_REQUIRED');

    const testPersonalSmtp = await request(appWithSystemSmtp)
      .post(`/api/v1/workspaces/${personalWsAId}/smtp/test`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', cookieHeader(userA.cookies))
      .set('X-CSRF-Token', userA.cookies.sv_csrf!)
      .send({ mode: 'verify' });
    expect(testPersonalSmtp.status).toBe(403);
    expect(testPersonalSmtp.body.error.code).toBe('ORGANIZATION_WORKSPACE_REQUIRED');

    await expect(
      resolveAuthorizedWorkspaceSmtpConfig(
        ctx.appRuntime.db,
        envWithSystemSmtp,
        personalWsAId,
        userA.userId
      )
    ).rejects.toMatchObject({ statusCode: 403, code: 'ORGANIZATION_WORKSPACE_REQUIRED' });
  });

  it('P0 regression: PUT /smtp with clearPassword: true clears config_secret_id on target change and prevents old password reuse in POST /smtp/test', async () => {
    const oldSecretA = 'CompanyALegitSmtpPass!2026';

    // Confirm Company A currently has a saved config_secret_id before clearing
    const beforeRow = await ctx.adminRuntime.pool.query<{ config_secret_id: string | null }>(
      `SELECT config_secret_id FROM workspace_notification_channels WHERE workspace_id = $1 AND channel_type = 'email'`,
      [wsAId]
    );
    expect(beforeRow.rowCount).toBe(1);
    expect(beforeRow.rows[0]!.config_secret_id).toBeTruthy();

    // Update target (port + username) with clearPassword: true -> allowed, clears config_secret_id
    const clearAndRetarget = await request(appWithSystemSmtp)
      .put(`/api/v1/workspaces/${wsAId}/smtp`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', cookieHeader(userA.cookies))
      .set('X-CSRF-Token', userA.cookies.sv_csrf!)
      .send({
        host: '127.0.0.1',
        port: companyBSmtp.port,
        encryption: 'none',
        username: 'cleared-target-user@company-a.test',
        clearPassword: true,
        senderName: 'Company A Cleared',
        senderEmail: 'alerts@company-a.test',
        isEnabled: true,
      });
    expect(clearAndRetarget.status).toBe(200);
    expect(clearAndRetarget.body.data.hasPassword).toBe(false);
    expect(clearAndRetarget.body.data.port).toBe(companyBSmtp.port);

    // Verify in PostgreSQL that config_secret_id is now NULL
    const afterRow = await ctx.adminRuntime.pool.query<{ config_secret_id: string | null }>(
      `SELECT config_secret_id FROM workspace_notification_channels WHERE workspace_id = $1 AND channel_type = 'email'`,
      [wsAId]
    );
    expect(afterRow.rowCount).toBe(1);
    expect(afterRow.rows[0]!.config_secret_id).toBeNull();

    // Verify POST /smtp/test (send_test) against the new target NEVER sends the old encrypted password
    const beforeBMsgCount = companyBSmtp.messages.length;
    const testCleared = await request(appWithSystemSmtp)
      .post(`/api/v1/workspaces/${wsAId}/smtp/test`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', cookieHeader(userA.cookies))
      .set('X-CSRF-Token', userA.cookies.sv_csrf!)
      .send({ mode: 'send_test', recipientEmail: 'verify-cleared@company-a.test' });
    expect(testCleared.status).toBe(200);
    expect(testCleared.body.data.ok).toBe(true);
    expect(companyBSmtp.messages.length).toBe(beforeBMsgCount + 1);

    const captured = companyBSmtp.messages[companyBSmtp.messages.length - 1]!;
    const serializedAuth = captured.authLines.join('\n');
    expect(serializedAuth).not.toContain(oldSecretA);
    expect(serializedAuth).not.toContain(Buffer.from(oldSecretA, 'utf8').toString('base64'));
    expect(serializedAuth).not.toContain(
      Buffer.from(`\u0000cleared-target-user@company-a.test\u0000${oldSecretA}`, 'utf8').toString(
        'base64'
      )
    );
    expect(serializedAuth).toContain(
      Buffer.from('\u0000cleared-target-user@company-a.test\u0000', 'utf8').toString('base64')
    );

    // Resolved workspace SMTP config must also have password === undefined
    const resolvedAfterClear = await resolveAuthorizedWorkspaceSmtpConfig(
      ctx.appRuntime.db,
      envWithSystemSmtp,
      wsAId,
      userA.userId
    );
    expect(resolvedAfterClear).not.toBeNull();
    expect(resolvedAfterClear!.config.password).toBeUndefined();
  });

  it('rejects PUT /smtp when both clearPassword=true and a non-empty password are provided (safe 400)', async () => {
    const existingSecret = 'EXISTING-SECRET-BEFORE-CONFLICT-2026';
    const conflictingPassword = 'CONFLICTING-NEW-PASSWORD-MUST-NOT-LEAK';

    const saveFirst = await request(appWithSystemSmtp)
      .put(`/api/v1/workspaces/${wsAId}/smtp`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', cookieHeader(userA.cookies))
      .set('X-CSRF-Token', userA.cookies.sv_csrf!)
      .send({
        host: '127.0.0.1',
        port: companyASmtp.port,
        encryption: 'none',
        username: 'conflict-user@company-a.test',
        password: existingSecret,
        senderName: 'Company A Conflict Test',
        senderEmail: 'alerts@company-a.test',
        isEnabled: true,
      });
    expect(saveFirst.status).toBe(200);
    expect(saveFirst.body.data.hasPassword).toBe(true);

    const beforeRow = await ctx.adminRuntime.pool.query<{ config_secret_id: string | null }>(
      `SELECT config_secret_id FROM workspace_notification_channels WHERE workspace_id = $1 AND channel_type = 'email'`,
      [wsAId]
    );
    const beforeSecretId = beforeRow.rows[0]?.config_secret_id;
    expect(beforeSecretId).toBeTruthy();

    const conflictRes = await request(appWithSystemSmtp)
      .put(`/api/v1/workspaces/${wsAId}/smtp`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', cookieHeader(userA.cookies))
      .set('X-CSRF-Token', userA.cookies.sv_csrf!)
      .send({
        host: '127.0.0.1',
        port: companyASmtp.port,
        encryption: 'none',
        username: 'conflict-user@company-a.test',
        password: conflictingPassword,
        clearPassword: true,
        senderName: 'Company A Conflict Test',
        senderEmail: 'alerts@company-a.test',
        isEnabled: true,
      });

    expect(conflictRes.status).toBe(400);
    expect(JSON.stringify(conflictRes.body)).not.toContain(conflictingPassword);
    expect(JSON.stringify(conflictRes.body)).not.toContain(existingSecret);

    // Existing secret reference remains unchanged
    const afterRow = await ctx.adminRuntime.pool.query<{ config_secret_id: string | null }>(
      `SELECT config_secret_id FROM workspace_notification_channels WHERE workspace_id = $1 AND channel_type = 'email'`,
      [wsAId]
    );
    expect(afterRow.rows[0]?.config_secret_id).toBe(beforeSecretId);
  });

  it('ignores forged Origin header on POST /forgot-password and escapes HTML in outbound auth emails', async () => {
    const xssFullName = `<img src=x onerror="alert(1)"> & <script>evil()</script>`;
    const escapedFullName =
      '&lt;img src=x onerror=&quot;alert(1)&quot;&gt; &amp; &lt;script&gt;evil()&lt;/script&gt;';

    // Update User A display name to an HTML-injection payload
    await ctx.adminRuntime.pool.query(`UPDATE users SET full_name = $1 WHERE id = $2`, [
      xssFullName,
      userA.userId,
    ]);

    try {
      const beforeCount = systemSmtpServer.messages.length;
      const forgedOrigin = 'https://evil-attacker.phishing.test';

      // Disallowed cross-origin requests are blocked immediately by CSRF middleware (403)
      const csrfBlockedRes = await request(appWithSystemSmtp)
        .post('/api/v1/auth/forgot-password')
        .set('Origin', forgedOrigin)
        .set('Referer', `${forgedOrigin}/login`)
        .send({ email: userA.email });
      expect(csrfBlockedRes.status).toBe(403);

      // Even if a request reaches the handler without Origin (or with spoofed Host/X-Forwarded-Host),
      // the reset link is still constructed exclusively from PUBLIC_APP_URL.
      const resetRes = await request(appWithSystemSmtp)
        .post('/api/v1/auth/forgot-password')
        .set('Host', 'evil-attacker.phishing.test')
        .set('X-Forwarded-Host', 'evil-attacker.phishing.test')
        .send({ email: userA.email });

      expect(resetRes.status).toBe(200);
      expect(resetRes.body.data.accepted).toBe(true);
      expect(systemSmtpServer.messages.length).toBe(beforeCount + 1);

      const msg = systemSmtpServer.messages[systemSmtpServer.messages.length - 1]!;
      expect(msg.decodedText).toContain(`${TRUSTED_ORIGIN}/?resetToken=`);
      expect(msg.decodedText).not.toContain('evil-attacker.phishing.test');
      expect(msg.decodedText).toContain(`<strong>${escapedFullName}</strong>`);

      // Extract text/html section explicitly to prove no unescaped tags exist in HTML
      const htmlBoundary = msg.rawData.match(/boundary="([^"]+)"/i)?.[1];
      expect(htmlBoundary).toBeTruthy();
      const htmlSection = msg.rawData
        .split(`--${htmlBoundary!}`)
        .find((part) => /Content-Type:\s*text\/html/i.test(part));
      expect(htmlSection).toBeTruthy();
      const htmlBody = Buffer.from(
        htmlSection!.slice(htmlSection!.indexOf('\r\n\r\n') + 4).replace(/[\r\n\s]/g, ''),
        'base64'
      ).toString('utf8');
      expect(htmlBody).toContain(`<strong>${escapedFullName}</strong>`);
      expect(htmlBody).not.toContain('<script>');
      expect(htmlBody).not.toContain('<img src=x');
      expect(htmlBody).not.toContain('evil-attacker.phishing.test');
    } finally {
      await ctx.adminRuntime.pool.query(`UPDATE users SET full_name = $1 WHERE id = $2`, [
        'Company A Owner',
        userA.userId,
      ]);
    }
  });

  it('creates zero password_reset_tokens rows and sends no email when PUBLIC_APP_URL is unset', async () => {
    const envWithoutPublicAppUrl = loadEnv({
      NODE_ENV: 'test',
      PORT: '4000',
      HOST: '127.0.0.1',
      TRUST_PROXY_HOPS: '1',
      CORS_ORIGIN: TRUSTED_ORIGIN,
      DATABASE_URL: ctx.appUrl,
      JWT_SECRET: 'p0_smtp_isolation_jwt_secret_minimum_thirty_two_chars_001',
      COOKIE_SECRET: 'p0_smtp_isolation_cookie_secret_minimum_thirty_two_chars_002',
      VAULT_KEK: FIXED_VAULT_KEK,
      COOKIE_SECURE: 'false',
      STORAGE_DRIVER: 'local',
      LOCAL_UPLOAD_DIR: '/tmp/subvault_p0_smtp_uploads',
      AUTH_RATE_LIMIT_MAX: '500',
      LOG_LEVEL: 'silent',
      SYSTEM_SMTP_HOST: '127.0.0.1',
      SYSTEM_SMTP_PORT: String(systemSmtpServer.port),
      SYSTEM_SMTP_ENCRYPTION: 'none',
      SYSTEM_SMTP_SENDER_NAME: 'SubVault System Mailer',
      SYSTEM_SMTP_SENDER_EMAIL: 'no-reply@system.subvault.local',
    });
    const appNoPublicUrl = createApp({ env: envWithoutPublicAppUrl, dbRuntime: ctx.appRuntime });

    const beforeTokens = await ctx.adminRuntime.pool.query<{ cnt: string }>(
      `SELECT count(*)::text AS cnt FROM password_reset_tokens WHERE user_id = $1`,
      [userA.userId]
    );
    const beforeMsgCount = systemSmtpServer.messages.length;

    const res = await request(appNoPublicUrl)
      .post('/api/v1/auth/forgot-password')
      .set('Origin', TRUSTED_ORIGIN)
      .set('X-Forwarded-Host', 'attacker-should-be-ignored.test')
      .send({ email: userA.email });

    expect(res.status).toBe(200);
    expect(res.body.data.accepted).toBe(true);
    expect(systemSmtpServer.messages.length).toBe(beforeMsgCount);

    const afterTokens = await ctx.adminRuntime.pool.query<{ cnt: string }>(
      `SELECT count(*)::text AS cnt FROM password_reset_tokens WHERE user_id = $1`,
      [userA.userId]
    );
    expect(Number(afterTokens.rows[0]?.cnt ?? '0')).toBe(Number(beforeTokens.rows[0]?.cnt ?? '0'));
  });
});
