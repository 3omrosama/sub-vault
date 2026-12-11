import crypto from 'node:crypto';
import http from 'node:http';
import net from 'node:net';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../app.js';
import { loadEnv } from '../config/env.js';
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

async function startLocalMockMinioS3Server(): Promise<{
  port: number;
  objects: Map<string, { data: Buffer; contentType: string }>;
  buckets: Set<string>;
  close: () => Promise<void>;
}> {
  const objects = new Map<string, { data: Buffer; contentType: string }>();
  const buckets = new Set<string>(['subvault-invoices']);

  const server = http.createServer((req, res) => {
    const authHeader = req.headers.authorization || '';
    if (!authHeader.startsWith('AWS4-HMAC-SHA256 Credential=')) {
      res.writeHead(403);
      res.end('AccessDenied');
      return;
    }

    const rawUrl = decodeURIComponent((req.url || '/').split('?')[0] || '/').replace(/^\/+/, '');
    const slashIdx = rawUrl.indexOf('/');
    const bucket = slashIdx === -1 ? rawUrl : rawUrl.slice(0, slashIdx);
    const objectKey = slashIdx === -1 ? '' : rawUrl.slice(slashIdx + 1);

    if (!objectKey) {
      if (req.method === 'HEAD') {
        res.writeHead(buckets.has(bucket) ? 200 : 404);
        res.end();
        return;
      }
      if (req.method === 'PUT') {
        buckets.add(bucket);
        res.writeHead(200);
        res.end();
        return;
      }
    }

    const fullKey = `${bucket}/${objectKey}`;
    if (req.method === 'PUT') {
      if (!buckets.has(bucket)) {
        res.writeHead(404);
        res.end('NoSuchBucket');
        return;
      }
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        objects.set(fullKey, {
          data: Buffer.concat(chunks),
          contentType: (req.headers['content-type'] as string) || 'application/octet-stream',
        });
        res.writeHead(200);
        res.end();
      });
      return;
    }

    if (req.method === 'GET') {
      const entry = objects.get(fullKey);
      if (!entry) {
        res.writeHead(404);
        res.end('NoSuchKey');
        return;
      }
      res.writeHead(200, {
        'Content-Type': entry.contentType,
        'Content-Length': String(entry.data.length),
      });
      res.end(entry.data);
      return;
    }

    if (req.method === 'DELETE') {
      objects.delete(fullKey);
      res.writeHead(204);
      res.end();
      return;
    }

    res.writeHead(405);
    res.end();
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });

  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;

  return {
    port,
    objects,
    buckets,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}

async function startLocalMockSmtpServer(): Promise<{
  port: number;
  messages: CapturedEmail[];
  close: () => Promise<void>;
}> {
  const messages: CapturedEmail[] = [];

  const server = net.createServer((socket) => {
    let buffer = '';
    let inDataMode = false;
    let dataBuffer = '';
    let currentFrom = '';
    let currentRcpt: string[] = [];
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
            rawData: dataBuffer,
            decodedText: decodeBase64MimeBodies(dataBuffer),
          });
          dataBuffer = '';
          socket.write('250 2.0.0 Ok: queued as MOCK12345\r\n');
          continue;
        }

        const lineEnd = buffer.indexOf('\r\n');
        if (lineEnd === -1) break;

        const line = buffer.slice(0, lineEnd);
        buffer = buffer.slice(lineEnd + 2);

        if (awaitingAuthLoginUser) {
          awaitingAuthLoginUser = false;
          awaitingAuthLoginPass = true;
          socket.write('334 UGFzc3dvcmQ6\r\n');
          continue;
        }

        if (awaitingAuthLoginPass) {
          awaitingAuthLoginPass = false;
          socket.write('235 2.7.0 Authentication successful\r\n');
          continue;
        }

        const upper = line.toUpperCase();
        if (upper.startsWith('EHLO') || upper.startsWith('HELO')) {
          socket.write(
            '250-mock-smtp.subvault.local\r\n250-PIPELINING\r\n250-AUTH PLAIN LOGIN\r\n250 8BITMIME\r\n'
          );
        } else if (upper.startsWith('AUTH PLAIN')) {
          socket.write('235 2.7.0 Authentication successful\r\n');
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
        } else if (upper === 'NOOP') {
          socket.write('250 2.0.0 Ok\r\n');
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
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}

describe('Phase 4 Enhancement — MinIO Profile Avatars, Independent VAULT_KEK, Encrypted SMTP & Password Recovery', () => {
  let ctx: TestDbContext;
  let app: ReturnType<typeof createApp>;
  let mockMinio: Awaited<ReturnType<typeof startLocalMockMinioS3Server>>;
  let mockSmtp: Awaited<ReturnType<typeof startLocalMockSmtpServer>>;
  let mockSystemSmtp: Awaited<ReturnType<typeof startLocalMockSmtpServer>>;
  const TRUSTED_ORIGIN = 'http://192.168.2.251:1721';
  const FIXED_VAULT_KEK = 'test_vault_kek_secret_minimum_thirty_two_characters_003';

  let owner: SessionJar;
  let member: SessionJar;
  let workspaceId: string;

  async function registerUser(
    email: string,
    fullName: string,
    password = 'StrongPassword#2026'
  ): Promise<SessionJar> {
    const res = await request(app)
      .post('/api/v1/auth/register')
      .set('Origin', TRUSTED_ORIGIN)
      .send({ email, password, fullName });
    expect(res.status).toBe(201);
    return {
      userId: res.body.data.user.id,
      email,
      cookies: parseCookies(res.headers['set-cookie']),
    };
  }

  beforeAll(async () => {
    mockMinio = await startLocalMockMinioS3Server();
    mockSmtp = await startLocalMockSmtpServer();
    mockSystemSmtp = await startLocalMockSmtpServer();
    ctx = await bootstrapTestDatabase();
    await enablePublicRegistrationForTest(ctx);

    const env = loadEnv({
      NODE_ENV: 'production',
      PORT: '4000',
      HOST: '127.0.0.1',
      TRUST_PROXY_HOPS: '1',
      CORS_ORIGIN: TRUSTED_ORIGIN,
      PUBLIC_APP_URL: TRUSTED_ORIGIN,
      DATABASE_URL: ctx.appUrl,
      JWT_SECRET: 'test_jwt_secret_minimum_thirty_two_characters_long_001',
      COOKIE_SECRET: 'test_cookie_secret_minimum_thirty_two_characters_long_002',
      VAULT_KEK: FIXED_VAULT_KEK,
      COOKIE_SECURE: 'false',
      STORAGE_DRIVER: 'minio',
      MINIO_ENDPOINT: '127.0.0.1',
      MINIO_PORT: String(mockMinio.port),
      MINIO_USE_SSL: 'false',
      MINIO_BUCKET: 'subvault-invoices',
      MINIO_ACCESS_KEY: 'subvaultminio',
      MINIO_SECRET_KEY: 'subvaultminio_secret_key_2026',
      SYSTEM_SMTP_HOST: '127.0.0.1',
      SYSTEM_SMTP_PORT: String(mockSystemSmtp.port),
      SYSTEM_SMTP_ENCRYPTION: 'none',
      SYSTEM_SMTP_USERNAME: 'system-mailer@subvault.local',
      SYSTEM_SMTP_PASSWORD: 'SystemSmtpSecretPassword#2026',
      SYSTEM_SMTP_SENDER_NAME: 'SubVault System',
      SYSTEM_SMTP_SENDER_EMAIL: 'system@subvault.local',
      AUTH_RATE_LIMIT_MAX: '200',
      LOG_LEVEL: 'silent',
    });

    app = createApp({ env, dbRuntime: ctx.appRuntime });

    owner = await registerUser('owner-profile@subvault.local', 'Initial Owner Name');
    member = await registerUser('member-profile@subvault.local', 'Standard Member');

    const meOwner = await request(app)
      .get('/api/v1/auth/me')
      .set('Cookie', cookieHeader(owner.cookies));
    expect(meOwner.status).toBe(200);
    workspaceId = meOwner.body.data.activeWorkspaceId;

    // Invite member to owner's workspace
    const inviteRes = await request(app)
      .post(`/api/v1/workspaces/${workspaceId}/invitations`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', cookieHeader(owner.cookies))
      .set('X-CSRF-Token', owner.cookies.sv_csrf!)
      .send({ email: member.email, role: 'member' });
    expect(inviteRes.status).toBe(201);

    const acceptRes = await request(app)
      .post(`/api/v1/invitations/${inviteRes.body.data.inviteToken}/accept`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', cookieHeader(member.cookies))
      .set('X-CSRF-Token', member.cookies.sv_csrf!);
    expect(acceptRes.status).toBe(200);
  });

  afterAll(async () => {
    if (mockSystemSmtp) {
      await mockSystemSmtp.close();
    }
    if (mockSmtp) {
      await mockSmtp.close();
    }
    if (mockMinio) {
      await mockMinio.close();
    }
    if (ctx) {
      await teardownTestDatabase(ctx);
    }
  });

  it('stores profile avatars in MinIO (not Base64 in PostgreSQL), deletes old MinIO objects on replace/remove, serves avatars securely, and handles legacy Base64 avatars', async () => {
    const samplePngRawBase64 =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
    const samplePngBytes = Buffer.from(samplePngRawBase64, 'base64');
    const samplePngDataUrl = `data:image/png;base64,${samplePngRawBase64}`;

    // 1. Upload initial avatar -> stored in MinIO, endpoint stored in PostgreSQL
    const patchProfileRes = await request(app)
      .patch('/api/v1/auth/me/profile')
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', cookieHeader(owner.cookies))
      .set('X-CSRF-Token', owner.cookies.sv_csrf!)
      .send({
        fullName: 'Updated Architect Name',
        avatarUrl: samplePngDataUrl,
      });

    expect(patchProfileRes.status).toBe(200);
    expect(patchProfileRes.body.data.user.fullName).toBe('Updated Architect Name');
    const firstAvatarUrl = patchProfileRes.body.data.user.avatarUrl as string;
    expect(firstAvatarUrl).toMatch(
      new RegExp(`^/api/v1/auth/avatars/${owner.userId}/[0-9a-f-]+\\.png$`, 'i')
    );
    expect(firstAvatarUrl.startsWith('data:')).toBe(false);

    // Verify PostgreSQL users.avatar_url stores only the secure endpoint path, NOT Base64
    const dbUserRow1 = await ctx.adminRuntime.pool.query<{ avatar_url: string | null }>(
      `SELECT avatar_url FROM users WHERE id = $1`,
      [owner.userId]
    );
    expect(dbUserRow1.rows[0]!.avatar_url).toBe(firstAvatarUrl);
    expect(dbUserRow1.rows[0]!.avatar_url).not.toContain('base64');

    // Verify the object exists in MinIO bucket
    const firstFileName = firstAvatarUrl.split('/').pop()!;
    const firstMinioKey = `subvault-invoices/avatars/${owner.userId}/${firstFileName}`;
    expect(mockMinio.objects.has(firstMinioKey)).toBe(true);

    // 2. Retrieve the avatar via GET /api/v1/auth/avatars/:userId/:fileName and verify security headers
    const getAvatarRes = await request(app)
      .get(firstAvatarUrl)
      .set('Cookie', cookieHeader(owner.cookies));
    expect(getAvatarRes.status).toBe(200);
    expect(getAvatarRes.headers['content-type']).toBe('image/png');
    expect(getAvatarRes.headers['x-content-type-options']).toBe('nosniff');
    expect(getAvatarRes.headers['content-security-policy']).toContain("default-src 'none'");
    expect(Buffer.from(getAvatarRes.body).equals(samplePngBytes)).toBe(true);

    // 3. Replace avatar with a GIF image -> uploads new object to MinIO and deletes previous object from MinIO
    const sampleGifBytes = Buffer.from(
      'R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7',
      'base64'
    );
    const sampleGifDataUrl = `data:image/gif;base64,${sampleGifBytes.toString('base64')}`;

    const replaceAvatarRes = await request(app)
      .patch('/api/v1/auth/me/profile')
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', cookieHeader(owner.cookies))
      .set('X-CSRF-Token', owner.cookies.sv_csrf!)
      .send({ avatarUrl: sampleGifDataUrl });

    expect(replaceAvatarRes.status).toBe(200);
    const secondAvatarUrl = replaceAvatarRes.body.data.user.avatarUrl as string;
    expect(secondAvatarUrl).toMatch(
      new RegExp(`^/api/v1/auth/avatars/${owner.userId}/[0-9a-f-]+\\.gif$`, 'i')
    );

    const secondFileName = secondAvatarUrl.split('/').pop()!;
    const secondMinioKey = `subvault-invoices/avatars/${owner.userId}/${secondFileName}`;
    expect(mockMinio.objects.has(secondMinioKey)).toBe(true);
    // Previous object MUST be deleted from MinIO
    expect(mockMinio.objects.has(firstMinioKey)).toBe(false);

    const oldAvatarGet = await request(app)
      .get(firstAvatarUrl)
      .set('Cookie', cookieHeader(owner.cookies));
    expect(oldAvatarGet.status).toBe(404);

    // 4. Remove avatar (avatarUrl: null) -> sets users.avatar_url = null and deletes object from MinIO
    const removeAvatarRes = await request(app)
      .patch('/api/v1/auth/me/profile')
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', cookieHeader(owner.cookies))
      .set('X-CSRF-Token', owner.cookies.sv_csrf!)
      .send({ avatarUrl: null });
    expect(removeAvatarRes.status).toBe(200);
    expect(removeAvatarRes.body.data.user.avatarUrl).toBeNull();
    expect(mockMinio.objects.has(secondMinioKey)).toBe(false);

    // 5. Reject disguised non-image magic bytes (400 INVALID_AVATAR_FORMAT) and > 2 MB payload (400 AVATAR_TOO_LARGE)
    const fakePngDataUrl = `data:image/png;base64,${Buffer.from('not-a-valid-png-header').toString('base64')}`;
    const invalidFormatRes = await request(app)
      .patch('/api/v1/auth/me/profile')
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', cookieHeader(owner.cookies))
      .set('X-CSRF-Token', owner.cookies.sv_csrf!)
      .send({ avatarUrl: fakePngDataUrl });
    expect(invalidFormatRes.status).toBe(400);
    expect(invalidFormatRes.body.error.code).toBe('INVALID_AVATAR_FORMAT');

    const oversizedBuffer = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.alloc(2 * 1024 * 1024 + 64, 0),
    ]);
    const oversizedDataUrl = `data:image/png;base64,${oversizedBuffer.toString('base64')}`;
    const oversizedRes = await request(app)
      .patch('/api/v1/auth/me/profile')
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', cookieHeader(owner.cookies))
      .set('X-CSRF-Token', owner.cookies.sv_csrf!)
      .send({ avatarUrl: oversizedDataUrl });
    expect(oversizedRes.status).toBe(400);
    expect(oversizedRes.body.error.code).toBe('AVATAR_TOO_LARGE');

    // 6. Legacy Base64 avatar in PostgreSQL is preserved on read and cleanly upgraded to MinIO on update
    await ctx.adminRuntime.pool.query(`UPDATE users SET avatar_url = $1 WHERE id = $2`, [
      samplePngDataUrl,
      owner.userId,
    ]);
    const meWithLegacy = await request(app)
      .get('/api/v1/auth/me')
      .set('Cookie', cookieHeader(owner.cookies));
    expect(meWithLegacy.status).toBe(200);
    expect(meWithLegacy.body.data.user.avatarUrl).toBe(samplePngDataUrl);

    const upgradeLegacyRes = await request(app)
      .patch('/api/v1/auth/me/profile')
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', cookieHeader(owner.cookies))
      .set('X-CSRF-Token', owner.cookies.sv_csrf!)
      .send({ avatarUrl: samplePngDataUrl });
    expect(upgradeLegacyRes.status).toBe(200);
    expect(upgradeLegacyRes.body.data.user.avatarUrl).toMatch(
      new RegExp(`^/api/v1/auth/avatars/${owner.userId}/[0-9a-f-]+\\.png$`, 'i')
    );
  });

  it('enforces current password on password change and revokes other active sessions', async () => {
    const secondLoginRes = await request(app)
      .post('/api/v1/auth/login')
      .set('Origin', TRUSTED_ORIGIN)
      .send({ email: owner.email, password: 'StrongPassword#2026' });
    expect(secondLoginRes.status).toBe(200);
    const secondCookies = parseCookies(secondLoginRes.headers['set-cookie']);

    // Reject password change when currentPassword is wrong
    const wrongCurrentRes = await request(app)
      .post('/api/v1/auth/me/password')
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', cookieHeader(owner.cookies))
      .set('X-CSRF-Token', owner.cookies.sv_csrf!)
      .send({
        currentPassword: 'WrongCurrentPassword#999',
        newPassword: 'UpdatedPassword#2026',
      });
    expect(wrongCurrentRes.status).toBe(401);
    expect(wrongCurrentRes.body.error.code).toBe('INVALID_CURRENT_PASSWORD');

    // Succeed with valid currentPassword
    const changePwRes = await request(app)
      .post('/api/v1/auth/me/password')
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', cookieHeader(owner.cookies))
      .set('X-CSRF-Token', owner.cookies.sv_csrf!)
      .send({
        currentPassword: 'StrongPassword#2026',
        newPassword: 'UpdatedPassword#2026',
      });
    expect(changePwRes.status).toBe(200);
    expect(changePwRes.body.data.changed).toBe(true);

    // Current session stays active; second session is revoked
    const ownerStillActive = await request(app)
      .get('/api/v1/auth/me')
      .set('Cookie', cookieHeader(owner.cookies));
    expect(ownerStillActive.status).toBe(200);

    const secondRefreshRes = await request(app)
      .post('/api/v1/auth/refresh')
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', cookieHeader(secondCookies))
      .set('X-CSRF-Token', secondCookies.sv_csrf!);
    expect(secondRefreshRes.status).toBe(401);

    // Restore original password for subsequent tests
    const restorePwRes = await request(app)
      .post('/api/v1/auth/me/password')
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', cookieHeader(owner.cookies))
      .set('X-CSRF-Token', owner.cookies.sv_csrf!)
      .send({
        currentPassword: 'UpdatedPassword#2026',
        newPassword: 'StrongPassword#2026',
      });
    expect(restorePwRes.status).toBe(200);
  });

  it('configures workspace SMTP settings with AES-256-GCM encryption at rest, preserves decryption with independent VAULT_KEK, enforces RBAC, and executes test connection & test email', async () => {
    const plaintextSmtpSecret = 'SuperSecretSmtpAppPassword!2026';

    // 1. Member (non-admin) is forbidden from reading or modifying SMTP settings
    const memberGetSmtp = await request(app)
      .get(`/api/v1/workspaces/${workspaceId}/smtp`)
      .set('Cookie', cookieHeader(member.cookies));
    expect(memberGetSmtp.status).toBe(403);

    const memberPutSmtp = await request(app)
      .put(`/api/v1/workspaces/${workspaceId}/smtp`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', cookieHeader(member.cookies))
      .set('X-CSRF-Token', member.cookies.sv_csrf!)
      .send({
        host: '127.0.0.1',
        port: mockSmtp.port,
        username: 'mailer@subvault.local',
        password: plaintextSmtpSecret,
        encryption: 'none',
        senderName: 'SubVault Mailer',
        senderEmail: 'noreply@subvault.local',
        isEnabled: true,
      });
    expect(memberPutSmtp.status).toBe(403);

    // 2. Owner saves SMTP settings pointing to our local TCP mock SMTP server
    const putSmtpRes = await request(app)
      .put(`/api/v1/workspaces/${workspaceId}/smtp`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', cookieHeader(owner.cookies))
      .set('X-CSRF-Token', owner.cookies.sv_csrf!)
      .send({
        host: '127.0.0.1',
        port: mockSmtp.port,
        username: 'mailer@subvault.local',
        password: plaintextSmtpSecret,
        encryption: 'none',
        senderName: 'SubVault Mailer',
        senderEmail: 'noreply@subvault.local',
        isEnabled: true,
      });

    expect(putSmtpRes.status).toBe(200);
    expect(putSmtpRes.body.data.configured).toBe(true);
    expect(putSmtpRes.body.data.isEnabled).toBe(true);
    expect(putSmtpRes.body.data.host).toBe('127.0.0.1');
    expect(putSmtpRes.body.data.port).toBe(mockSmtp.port);
    expect(putSmtpRes.body.data.hasPassword).toBe(true);
    expect(putSmtpRes.body.data.password).toBeUndefined();
    expect(JSON.stringify(putSmtpRes.body)).not.toContain(plaintextSmtpSecret);

    // GET /smtp also never leaks password
    const getSmtpRes = await request(app)
      .get(`/api/v1/workspaces/${workspaceId}/smtp`)
      .set('Cookie', cookieHeader(owner.cookies));
    expect(getSmtpRes.status).toBe(200);
    expect(getSmtpRes.body.data.hasPassword).toBe(true);
    expect(getSmtpRes.body.data.password).toBeUndefined();
    expect(JSON.stringify(getSmtpRes.body)).not.toContain(plaintextSmtpSecret);

    // 3. Verify in PostgreSQL that secret_versions stores encrypted bytea, and remains decryptable with FIXED_VAULT_KEK
    const secretRows = await ctx.adminRuntime.pool.query<{
      encrypted_payload: Buffer;
      payload_iv: Buffer;
      payload_auth_tag: Buffer;
      wrapped_dek: Buffer;
      dek_iv: Buffer;
      dek_auth_tag: Buffer;
      kek_version: string;
    }>(
      `SELECT sv.encrypted_payload, sv.payload_iv, sv.payload_auth_tag, sv.wrapped_dek, sv.dek_iv, sv.dek_auth_tag, sv.kek_version
       FROM secret_versions sv
       INNER JOIN secret_entries se ON se.id = sv.secret_id
       WHERE se.workspace_id = $1 AND se.deleted_at IS NULL AND sv.version = se.current_version`,
      [workspaceId]
    );
    expect(secretRows.rowCount).toBe(1);
    const row = secretRows.rows[0]!;
    expect(row.encrypted_payload.toString('utf8')).not.toContain(plaintextSmtpSecret);
    expect(row.payload_iv.length).toBe(12);
    expect(row.payload_auth_tag.length).toBe(16);

    const decryptedValue = decryptSecretPayload(
      {
        wrappedDek: row.wrapped_dek,
        dekIv: row.dek_iv,
        dekAuthTag: row.dek_auth_tag,
        encryptedPayload: row.encrypted_payload,
        payloadIv: row.payload_iv,
        payloadAuthTag: row.payload_auth_tag,
      },
      FIXED_VAULT_KEK
    );
    expect(decryptedValue).toBe(plaintextSmtpSecret);

    // 4. Test SMTP Connection (mode: 'verify') & Send Test Email (mode: 'send_test')
    const verifyConnRes = await request(app)
      .post(`/api/v1/workspaces/${workspaceId}/smtp/test`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', cookieHeader(owner.cookies))
      .set('X-CSRF-Token', owner.cookies.sv_csrf!)
      .send({ mode: 'verify' });
    expect(verifyConnRes.status).toBe(200);
    expect(verifyConnRes.body.data.ok).toBe(true);

    const beforeCount = mockSmtp.messages.length;
    const sendTestRes = await request(app)
      .post(`/api/v1/workspaces/${workspaceId}/smtp/test`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', cookieHeader(owner.cookies))
      .set('X-CSRF-Token', owner.cookies.sv_csrf!)
      .send({ mode: 'send_test', recipientEmail: 'admin-verify@subvault.local' });
    expect(sendTestRes.status).toBe(200);
    expect(sendTestRes.body.data.ok).toBe(true);
    expect(mockSmtp.messages.length).toBe(beforeCount + 1);
    const lastEmail = mockSmtp.messages[mockSmtp.messages.length - 1]!;
    expect(lastEmail.rcptTo.join(',')).toContain('admin-verify@subvault.local');
    expect(lastEmail.decodedText).toContain('SMTP Configuration Verified');
  });

  it('verifies email address change via 6-digit SMTP verification code before updating users.email', async () => {
    const targetNewEmail = 'owner-verified-new@subvault.local';
    const beforeSystemMsgCount = mockSystemSmtp.messages.length;
    const beforeWorkspaceMsgCount = mockSmtp.messages.length;

    const reqChangeRes = await request(app)
      .post('/api/v1/auth/me/email/request-change')
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', cookieHeader(owner.cookies))
      .set('X-CSRF-Token', owner.cookies.sv_csrf!)
      .send({
        newEmail: targetNewEmail,
        currentPassword: 'StrongPassword#2026',
      });
    expect(reqChangeRes.status).toBe(200);
    expect(reqChangeRes.body.data.pendingEmail).toBe(targetNewEmail);

    expect(mockSystemSmtp.messages.length).toBe(beforeSystemMsgCount + 1);
    expect(mockSmtp.messages.length).toBe(beforeWorkspaceMsgCount);
    const verificationMail = mockSystemSmtp.messages[mockSystemSmtp.messages.length - 1]!;
    expect(verificationMail.rcptTo.join(',')).toContain(targetNewEmail);

    const codeMatch = verificationMail.decodedText.match(/\b(\d{6})\b/);
    expect(codeMatch).not.toBeNull();
    const sixDigitCode = codeMatch![1]!;

    const dbReqRow = await ctx.adminRuntime.pool.query<{ code_hash: string }>(
      `SELECT code_hash FROM email_change_requests WHERE user_id = $1 AND verified_at IS NULL`,
      [owner.userId]
    );
    expect(dbReqRow.rowCount).toBe(1);
    expect(dbReqRow.rows[0]!.code_hash).not.toBe(sixDigitCode);
    expect(dbReqRow.rows[0]!.code_hash).toBe(
      crypto
        .createHash('sha256')
        .update(`${owner.userId}:${targetNewEmail}:${sixDigitCode}`, 'utf8')
        .digest('hex')
    );

    const wrongCodeValue = sixDigitCode === '000000' ? '999999' : '000000';
    const wrongVerifyRes = await request(app)
      .post('/api/v1/auth/me/email/verify-change')
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', cookieHeader(owner.cookies))
      .set('X-CSRF-Token', owner.cookies.sv_csrf!)
      .send({ code: wrongCodeValue });
    expect(wrongVerifyRes.status).toBe(400);
    expect(wrongVerifyRes.body.error.code).toBe('INVALID_VERIFICATION_CODE');

    const validVerifyRes = await request(app)
      .post('/api/v1/auth/me/email/verify-change')
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', cookieHeader(owner.cookies))
      .set('X-CSRF-Token', owner.cookies.sv_csrf!)
      .send({ code: sixDigitCode });
    expect(validVerifyRes.status).toBe(200);
    expect(validVerifyRes.body.data.user.email).toBe(targetNewEmail);
    expect(validVerifyRes.body.data.user.emailVerifiedAt).toBeTruthy();

    owner.email = targetNewEmail;
  });

  it('executes Forgot Password & Reset Password with hashed single-use tokens, anti-enumeration, and session revocation', async () => {
    const beforeSystemMsgCount = mockSystemSmtp.messages.length;
    const beforeWorkspaceMsgCount = mockSmtp.messages.length;

    const unknownRes = await request(app)
      .post('/api/v1/auth/forgot-password')
      .set('Origin', TRUSTED_ORIGIN)
      .send({ email: 'nonexistent-user@subvault.local' });
    expect(unknownRes.status).toBe(200);
    expect(unknownRes.body.data.accepted).toBe(true);
    expect(mockSystemSmtp.messages.length).toBe(beforeSystemMsgCount);
    expect(mockSmtp.messages.length).toBe(beforeWorkspaceMsgCount);

    const knownRes = await request(app)
      .post('/api/v1/auth/forgot-password')
      .set('Origin', TRUSTED_ORIGIN)
      .send({ email: owner.email });
    expect(knownRes.status).toBe(200);
    expect(knownRes.body.data.accepted).toBe(true);
    expect(knownRes.body.data.message).toBe(unknownRes.body.data.message);
    expect(mockSystemSmtp.messages.length).toBe(beforeSystemMsgCount + 1);
    expect(mockSmtp.messages.length).toBe(beforeWorkspaceMsgCount);

    const resetEmail = mockSystemSmtp.messages[mockSystemSmtp.messages.length - 1]!;
    expect(resetEmail.rcptTo.join(',')).toContain(owner.email);

    const tokenMatch = resetEmail.decodedText.match(/resetToken=([A-Za-z0-9_-]{32,128})/);
    expect(tokenMatch).not.toBeNull();
    const rawResetToken = tokenMatch![1]!;

    const tokenRows = await ctx.adminRuntime.pool.query<{ token_hash: string }>(
      `SELECT token_hash FROM password_reset_tokens WHERE user_id = $1 AND used_at IS NULL`,
      [owner.userId]
    );
    expect(tokenRows.rowCount).toBe(1);
    expect(tokenRows.rows[0]!.token_hash).not.toBe(rawResetToken);
    expect(tokenRows.rows[0]!.token_hash).toBe(
      crypto.createHash('sha256').update(rawResetToken, 'utf8').digest('hex')
    );

    const resetPwRes = await request(app)
      .post('/api/v1/auth/reset-password')
      .set('Origin', TRUSTED_ORIGIN)
      .send({
        token: rawResetToken,
        newPassword: 'ResetPassword#2026!',
      });
    expect(resetPwRes.status).toBe(200);
    expect(resetPwRes.body.data.reset).toBe(true);

    const reuseRes = await request(app)
      .post('/api/v1/auth/reset-password')
      .set('Origin', TRUSTED_ORIGIN)
      .send({
        token: rawResetToken,
        newPassword: 'AnotherPassword#2026!',
      });
    expect(reuseRes.status).toBe(400);
    expect(reuseRes.body.error.code).toBe('INVALID_OR_EXPIRED_RESET_TOKEN');

    const oldSessionRefresh = await request(app)
      .post('/api/v1/auth/refresh')
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', cookieHeader(owner.cookies))
      .set('X-CSRF-Token', owner.cookies.sv_csrf!);
    expect(oldSessionRefresh.status).toBe(401);

    const newLoginRes = await request(app)
      .post('/api/v1/auth/login')
      .set('Origin', TRUSTED_ORIGIN)
      .send({
        email: owner.email,
        password: 'ResetPassword#2026!',
      });
    expect(newLoginRes.status).toBe(200);
  });
});
