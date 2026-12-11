import { eq } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../app.js';
import { loadEnv } from '../config/env.js';
import { withWorkspaceTx } from '../db/index.js';
import { categories } from '../db/schema/index.js';
import {
  bootstrapTestDatabase,
  enablePublicRegistrationForTest,
  teardownTestDatabase,
  type TestDbContext,
} from './setup.js';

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

describe('Phase 2 — Authentication, Sessions, Refresh Rotation & CSRF Integration Tests', () => {
  let ctx: TestDbContext;
  let app: ReturnType<typeof createApp>;
  const TRUSTED_ORIGIN = 'https://subvault.example.com';

  beforeAll(async () => {
    ctx = await bootstrapTestDatabase();
    await enablePublicRegistrationForTest(ctx);
    const env = loadEnv({
      NODE_ENV: 'test',
      PORT: '4000',
      HOST: '127.0.0.1',
      TRUST_PROXY_HOPS: '2',
      CORS_ORIGIN: TRUSTED_ORIGIN,
      DATABASE_URL: ctx.appUrl,
      COOKIE_SECURE: 'false',
      AUTH_RATE_LIMIT_WINDOW_MS: '60000',
      AUTH_RATE_LIMIT_MAX: '50',
      LOG_LEVEL: 'silent',
    });
    app = createApp({ env, dbRuntime: ctx.appRuntime });
  });

  afterAll(async () => {
    if (ctx) {
      await teardownTestDatabase(ctx);
    }
  });

  it('registers a user, seeds Personal workspace + 11 default EN/AR categories, and sets HttpOnly auth cookies', async () => {
    const res = await request(app)
      .post('/api/v1/auth/register')
      .set('Origin', TRUSTED_ORIGIN)
      .send({
        email: 'alice@subvault.test',
        password: 'StrongPassword#2026',
        fullName: 'Alice Architect',
        preferredLanguage: 'en',
        preferredTheme: 'dark',
      });

    expect(res.status).toBe(201);
    expect(res.body.data.user.email).toBe('alice@subvault.test');
    expect(res.body.data.user.passwordHash).toBeUndefined();
    expect(res.body.data.workspaces).toHaveLength(1);
    expect(res.body.data.workspaces[0].type).toBe('personal');
    expect(res.body.data.workspaces[0].role).toBe('owner');

    const rawSetCookies = res.headers['set-cookie'] as unknown as string[];
    expect(rawSetCookies.some((c) => c.startsWith('sv_access=') && c.includes('HttpOnly'))).toBe(
      true
    );
    expect(
      rawSetCookies.some(
        (c) =>
          c.startsWith('sv_refresh=') &&
          c.includes('HttpOnly') &&
          c.includes('SameSite=Strict') &&
          c.includes('Path=/api/v1/auth')
      )
    ).toBe(true);
    expect(rawSetCookies.some((c) => c.startsWith('sv_csrf='))).toBe(true);

    // Confirm all 11 default bilingual categories were seeded into the new personal workspace
    const personalWsId = res.body.data.activeWorkspaceId as string;
    const seededCategories = await withWorkspaceTx(ctx.appRuntime.db, personalWsId, (tx) =>
      tx.select().from(categories).where(eq(categories.workspaceId, personalWsId))
    );
    expect(seededCategories).toHaveLength(11);
    expect(seededCategories.some((c) => c.slug === 'cat_domains' && c.nameAr === 'النطاقات')).toBe(
      true
    );
    expect(seededCategories.some((c) => c.slug === 'cat_other' && c.isDefault)).toBe(true);

    // Duplicate email registration rejected
    const dup = await request(app)
      .post('/api/v1/auth/register')
      .set('Origin', TRUSTED_ORIGIN)
      .send({
        email: 'ALICE@subvault.test',
        password: 'AnotherPassword#2026',
        fullName: 'Duplicate Alice',
      });
    expect(dup.status).toBe(409);
    expect(dup.body.error.code).toBe('EMAIL_ALREADY_REGISTERED');
  });

  it('enforces CSRF double-submit token and Origin allowlist on state-changing requests', async () => {
    const loginRes = await request(app)
      .post('/api/v1/auth/login')
      .set('Origin', TRUSTED_ORIGIN)
      .send({ email: 'alice@subvault.test', password: 'StrongPassword#2026' });
    expect(loginRes.status).toBe(200);
    const jar = parseCookies(loginRes.headers['set-cookie']);

    // 1. Missing X-CSRF-Token header -> 403 CSRF_TOKEN_INVALID
    const missingCsrf = await request(app)
      .patch('/api/v1/auth/me/preferences')
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', cookieHeader(jar))
      .send({ preferredLanguage: 'ar' });
    expect(missingCsrf.status).toBe(403);
    expect(missingCsrf.body.error.code).toBe('CSRF_TOKEN_INVALID');

    // 2. Untrusted Origin -> 403 CSRF_ORIGIN_MISMATCH
    const badOrigin = await request(app)
      .patch('/api/v1/auth/me/preferences')
      .set('Origin', 'https://attacker.evil.com')
      .set('Cookie', cookieHeader(jar))
      .set('X-CSRF-Token', jar.sv_csrf!)
      .send({ preferredLanguage: 'ar' });
    expect(badOrigin.status).toBe(403);
    expect(badOrigin.body.error.code).toBe('CSRF_ORIGIN_MISMATCH');

    // 3. Valid Origin + matching X-CSRF-Token succeeds and persists preferences
    const ok = await request(app)
      .patch('/api/v1/auth/me/preferences')
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', cookieHeader(jar))
      .set('X-CSRF-Token', jar.sv_csrf!)
      .send({ preferredLanguage: 'ar', preferredTheme: 'light', sidebarCollapsed: true });
    expect(ok.status).toBe(200);
    expect(ok.body.data.user).toMatchObject({
      preferredLanguage: 'ar',
      preferredTheme: 'light',
      sidebarCollapsed: true,
    });
  });

  it('rotates refresh tokens and revokes entire token family on refresh replay attack', async () => {
    const loginRes = await request(app)
      .post('/api/v1/auth/login')
      .set('Origin', TRUSTED_ORIGIN)
      .send({ email: 'alice@subvault.test', password: 'StrongPassword#2026' });
    expect(loginRes.status).toBe(200);
    const initialJar = parseCookies(loginRes.headers['set-cookie']);

    // Step 1: Legitimate refresh rotates token cleanly
    const refreshRes = await request(app)
      .post('/api/v1/auth/refresh')
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', cookieHeader(initialJar))
      .set('X-CSRF-Token', initialJar.sv_csrf!);
    expect(refreshRes.status).toBe(200);
    const rotatedJar = parseCookies(refreshRes.headers['set-cookie']);
    expect(rotatedJar.sv_refresh).not.toBe(initialJar.sv_refresh);

    // Rotated session works on /auth/me
    const meBeforeReplay = await request(app)
      .get('/api/v1/auth/me')
      .set('Cookie', cookieHeader(rotatedJar));
    expect(meBeforeReplay.status).toBe(200);

    // Step 2: Replay OLD refresh token -> triggers REFRESH_TOKEN_REUSED and revokes entire family!
    const replayRes = await request(app)
      .post('/api/v1/auth/refresh')
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', cookieHeader(initialJar))
      .set('X-CSRF-Token', initialJar.sv_csrf!);
    expect(replayRes.status).toBe(401);
    expect(replayRes.body.error.code).toBe('REFRESH_TOKEN_REUSED');

    // Step 3: Even the previously valid rotated session in that family is now revoked!
    const meAfterReplay = await request(app)
      .get('/api/v1/auth/me')
      .set('Cookie', cookieHeader(rotatedJar));
    expect(meAfterReplay.status).toBe(401);
  });

  it('supports step-up reauthenticate, session listing, individual revocation, and logout-all', async () => {
    const login1 = await request(app)
      .post('/api/v1/auth/login')
      .set('Origin', TRUSTED_ORIGIN)
      .set('User-Agent', 'SubVault-Desktop-1')
      .send({ email: 'alice@subvault.test', password: 'StrongPassword#2026' });
    const jar1 = parseCookies(login1.headers['set-cookie']);

    const login2 = await request(app)
      .post('/api/v1/auth/login')
      .set('Origin', TRUSTED_ORIGIN)
      .set('User-Agent', 'SubVault-Mobile-2')
      .send({ email: 'alice@subvault.test', password: 'StrongPassword#2026' });
    const jar2 = parseCookies(login2.headers['set-cookie']);

    // Wrong password on reauthenticate fails
    const badReauth = await request(app)
      .post('/api/v1/auth/reauthenticate')
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', cookieHeader(jar1))
      .set('X-CSRF-Token', jar1.sv_csrf!)
      .send({ password: 'WrongPassword!' });
    expect(badReauth.status).toBe(401);

    // Valid password refreshes lastReauthAt
    const okReauth = await request(app)
      .post('/api/v1/auth/reauthenticate')
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', cookieHeader(jar1))
      .set('X-CSRF-Token', jar1.sv_csrf!)
      .send({ password: 'StrongPassword#2026' });
    expect(okReauth.status).toBe(200);
    expect(typeof okReauth.body.data.reauthenticatedAt).toBe('string');

    // List active sessions and revoke session 2 individually
    const listRes = await request(app).get('/api/v1/auth/sessions').set('Cookie', cookieHeader(jar1));
    expect(listRes.status).toBe(200);
    const otherSession = (listRes.body.data as Array<{ id: string; isCurrent: boolean }>).find(
      (s) => !s.isCurrent
    );
    expect(otherSession).toBeDefined();

    const revokeOne = await request(app)
      .delete(`/api/v1/auth/sessions/${otherSession!.id}`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', cookieHeader(jar1))
      .set('X-CSRF-Token', jar1.sv_csrf!);
    expect(revokeOne.status).toBe(200);

    const jar2Check = await request(app).get('/api/v1/auth/me').set('Cookie', cookieHeader(jar2));
    expect(jar2Check.status).toBe(401);

    // Logout all revokes remaining sessions
    const logoutAll = await request(app)
      .post('/api/v1/auth/logout-all')
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', cookieHeader(jar1))
      .set('X-CSRF-Token', jar1.sv_csrf!);
    expect(logoutAll.status).toBe(200);
    expect(logoutAll.body.data.revokedCount).toBeGreaterThanOrEqual(1);

    const jar1Check = await request(app).get('/api/v1/auth/me').set('Cookie', cookieHeader(jar1));
    expect(jar1Check.status).toBe(401);
  });

  it('enforces authentication rate limiting (429 RATE_LIMIT_EXCEEDED)', async () => {
    const tightEnv = loadEnv({
      NODE_ENV: 'test',
      PORT: '4000',
      HOST: '127.0.0.1',
      TRUST_PROXY_HOPS: '2',
      CORS_ORIGIN: TRUSTED_ORIGIN,
      DATABASE_URL: ctx.appUrl,
      COOKIE_SECURE: 'false',
      AUTH_RATE_LIMIT_WINDOW_MS: '60000',
      AUTH_RATE_LIMIT_MAX: '3',
      LOG_LEVEL: 'silent',
    });
    const tightApp = createApp({ env: tightEnv, dbRuntime: ctx.appRuntime });

    for (let i = 0; i < 3; i++) {
      const attempt = await request(tightApp)
        .post('/api/v1/auth/login')
        .set('Origin', TRUSTED_ORIGIN)
        .send({ email: 'bruteforce@subvault.test', password: 'WrongPassword123!' });
      expect(attempt.status).toBe(401);
    }

    const blocked = await request(tightApp)
      .post('/api/v1/auth/login')
      .set('Origin', TRUSTED_ORIGIN)
      .send({ email: 'bruteforce@subvault.test', password: 'WrongPassword123!' });
    expect(blocked.status).toBe(429);
    expect(blocked.body.error.code).toBe('RATE_LIMIT_EXCEEDED');
  });
});
