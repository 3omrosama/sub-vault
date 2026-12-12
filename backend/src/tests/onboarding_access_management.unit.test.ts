import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import cookieParser from 'cookie-parser';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { loadEnv, type AppEnv } from '../config/env.js';
import type { SubVaultDb } from '../db/index.js';
import { createRequireAuth, createRequireSuperAdmin, signAccessToken } from '../middleware/auth.js';
import { errorHandler } from '../middleware/errorHandler.js';
import { requestIdMiddleware } from '../middleware/requestId.js';
import { createAdminRouter } from '../modules/admin/admin.routes.js';
import {
  deriveInvitationStatus,
  resolveTrustedPublicAppBaseUrl,
  updateAdminUser,
} from '../modules/admin/admin.service.js';
import { registerUser, hashOpaqueToken } from '../modules/auth/auth.service.js';
import {
  createOnboardingInvitationsRouter,
  createSetupRouter,
} from '../modules/onboarding/onboarding.routes.js';
import {
  computeEffectiveInvitePermissions,
  getInvitationPreview,
  getPublicSetupStatus,
} from '../modules/onboarding/onboarding.service.js';
import { redactAuditPayload } from '../shared/audit.js';

function createTestEnv(overrides: Record<string, string> = {}): AppEnv {
  return loadEnv({
    NODE_ENV: 'test',
    PORT: '4000',
    HOST: '127.0.0.1',
    TRUST_PROXY_HOPS: '1',
    CORS_ORIGIN: 'https://subvault.example.com',
    PUBLIC_APP_URL: 'https://subvault.example.com',
    DATABASE_URL: 'postgresql://subvault_app:testpass123456@127.0.0.1:5432/subvault_unit',
    COOKIE_SECURE: 'false',
    AUTH_RATE_LIMIT_MAX: '100',
    LOG_LEVEL: 'silent',
    ...overrides,
  });
}

function makeChainableSelect(rows: unknown[]) {
  const chain: Record<string, unknown> = {
    from: () => chain,
    innerJoin: () => chain,
    leftJoin: () => chain,
    where: () => chain,
    orderBy: () => chain,
    limit: () => Promise.resolve(rows),
    offset: () => Promise.resolve(rows),
    then: (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) =>
      Promise.resolve(rows).then(resolve, reject),
  };
  return chain;
}

describe('User Onboarding & Access Management — Unit & Security Tests', () => {
  let env: AppEnv;

  beforeEach(() => {
    env = createTestEnv();
    vi.restoreAllMocks();
  });

  describe('1. First Installation Status & Strict Input Validation', () => {
    it('returns installationCompleted=false and publicRegistrationEnabled=false on uninitialized DB', async () => {
      const mockDb = {
        select: () =>
          makeChainableSelect([
            { installationCompleted: false, publicRegistrationEnabled: true },
          ]),
      } as unknown as SubVaultDb;

      const status = await getPublicSetupStatus(mockDb);
      expect(status).toEqual({
        installationCompleted: false,
        publicRegistrationEnabled: false,
      });
    });

    it('rejects privilege-injection fields on POST /api/v1/setup/complete via strict schema', async () => {
      const mockDb = {} as unknown as SubVaultDb;
      const app = express();
      app.use(requestIdMiddleware);
      app.use(express.json());
      app.use('/api/v1/setup', createSetupRouter(mockDb, env));
      app.use(errorHandler);

      const res = await request(app).post('/api/v1/setup/complete').send({
        email: 'admin@example.com',
        password: 'SuperSecurePassword!2026',
        fullName: 'Initial Admin',
        platformRole: 'super_admin',
        isActive: true,
      });

      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_ERROR');
    });

    it('maps PostgreSQL permanent-lock violation (23514) to 409 INSTALLATION_ALREADY_COMPLETED', async () => {
      const mockDb = {
        transaction: async () => {
          const pgErr = Object.assign(
            new Error('Initial installation has already been completed and is permanently locked.'),
            { code: '23514' }
          );
          throw pgErr;
        },
      } as unknown as SubVaultDb;

      const app = express();
      app.use(requestIdMiddleware);
      app.use(cookieParser(env.COOKIE_SECRET));
      app.use(express.json());
      app.use('/api/v1/setup', createSetupRouter(mockDb, env));
      app.use(errorHandler);

      const res = await request(app).post('/api/v1/setup/complete').send({
        email: 'second-admin@example.com',
        password: 'SuperSecurePassword!2026',
        fullName: 'Second Attempt',
      });

      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('INSTALLATION_ALREADY_COMPLETED');
    });

    it('handles concurrent POST /api/v1/setup/complete requests so only the first wins and subsequent return 409', async () => {
      let locked = false;
      const superAdminId = crypto.randomUUID();
      const workspaceId = crypto.randomUUID();
      const sessionId = crypto.randomUUID();
      const now = new Date();

      const mockDb = {
        select: () =>
          makeChainableSelect([
            {
              id: workspaceId,
              organizationId: null,
              name: 'Admin Vault',
              slug: 'admin-vault',
              type: 'personal',
              archivedAt: null,
              role: 'owner',
              joinedAt: now,
            },
          ]),
        transaction: async (fn: (tx: unknown) => Promise<unknown>) => {
          if (locked) {
            throw Object.assign(new Error('Initial installation has already been completed.'), {
              code: '23514',
            });
          }
          locked = true;
          const tx = {
            execute: async (query: unknown) => {
              const str = JSON.stringify(query);
              if (str.includes('complete_first_installation')) {
                return {
                  rows: [
                    {
                      user_id: superAdminId,
                      email: 'first@example.com',
                      full_name: 'First Admin',
                      platform_role: 'super_admin',
                    },
                  ],
                };
              }
              return { rows: [] };
            },
            select: () =>
              makeChainableSelect([
                {
                  id: superAdminId,
                  email: 'first@example.com',
                  fullName: 'First Admin',
                  avatarUrl: null,
                  platformRole: 'super_admin',
                  isActive: true,
                  suspendedAt: null,
                  preferredLanguage: 'en',
                  preferredTheme: 'dark',
                  sidebarCollapsed: false,
                  emailVerifiedAt: now,
                  lastLoginAt: now,
                  createdAt: now,
                },
              ]),
            insert: () => ({
              values: () => ({
                returning: async () => [
                  {
                    id: workspaceId,
                    name: 'Admin Vault',
                    type: 'personal',
                    sessionId,
                  },
                ],
              }),
            }),
          };
          return fn(tx);
        },
      } as unknown as SubVaultDb;

      const app = express();
      app.use(requestIdMiddleware);
      app.use(cookieParser(env.COOKIE_SECRET));
      app.use(express.json());
      app.use('/api/v1/setup', createSetupRouter(mockDb, env));
      app.use(errorHandler);

      const [r1, r2] = await Promise.all([
        request(app).post('/api/v1/setup/complete').send({
          email: 'first@example.com',
          password: 'SuperSecurePassword!2026',
          fullName: 'First Admin',
        }),
        request(app).post('/api/v1/setup/complete').send({
          email: 'race@example.com',
          password: 'SuperSecurePassword!2026',
          fullName: 'Race Admin',
        }),
      ]);

      const statuses = [r1.status, r2.status].sort((a, b) => a - b);
      expect(statuses).toEqual([201, 409]);
    });
  });

  describe('2. Public Registration Control (Disabled by Default)', () => {
    it('blocks registerUser with 403 INSTALLATION_REQUIRED before setup completes', async () => {
      const auditInserted: unknown[] = [];
      const mockDb = {
        select: () =>
          makeChainableSelect([
            { installationCompleted: false, publicRegistrationEnabled: false },
          ]),
        transaction: async (fn: (tx: unknown) => Promise<unknown>) =>
          fn({
            execute: async () => ({ rows: [] }),
            insert: () => ({
              values: (v: unknown) => {
                auditInserted.push(v);
                return Promise.resolve();
              },
            }),
          }),
      } as unknown as SubVaultDb;

      await expect(
        registerUser(
          mockDb,
          env,
          { email: 'blocked@example.com', password: 'StrongPassword!123', fullName: 'Blocked User' },
          { ipAddress: '127.0.0.1', userAgent: 'vitest', requestId: 'req_1' }
        )
      ).rejects.toMatchObject({
        statusCode: 403,
        code: 'INSTALLATION_REQUIRED',
      });

      expect(auditInserted).toHaveLength(1);
    });

    it('blocks registerUser with 403 PUBLIC_REGISTRATION_DISABLED when disabled', async () => {
      const auditInserted: unknown[] = [];
      const mockDb = {
        select: () =>
          makeChainableSelect([
            { installationCompleted: true, publicRegistrationEnabled: false },
          ]),
        transaction: async (fn: (tx: unknown) => Promise<unknown>) =>
          fn({
            execute: async () => ({ rows: [] }),
            insert: () => ({
              values: (v: unknown) => {
                auditInserted.push(v);
                return Promise.resolve();
              },
            }),
          }),
      } as unknown as SubVaultDb;

      await expect(
        registerUser(
          mockDb,
          env,
          { email: 'blocked@example.com', password: 'StrongPassword!123', fullName: 'Blocked User' },
          { ipAddress: '127.0.0.1', userAgent: 'vitest', requestId: 'req_2' }
        )
      ).rejects.toMatchObject({
        statusCode: 403,
        code: 'PUBLIC_REGISTRATION_DISABLED',
      });

      expect(auditInserted).toHaveLength(1);
    });
  });

  describe('3. Invitation Lifecycle, Token Security & Role Tampering Protection', () => {
    it('computes accurate invitation lifecycle statuses (pending, accepted, expired, revoked)', () => {
      const now = new Date('2026-06-01T12:00:00.000Z');
      const future = new Date('2026-06-08T12:00:00.000Z');
      const past = new Date('2026-05-30T12:00:00.000Z');

      expect(deriveInvitationStatus({ acceptedAt: null, revokedAt: null, expiresAt: future }, now)).toBe(
        'pending'
      );
      expect(deriveInvitationStatus({ acceptedAt: now, revokedAt: null, expiresAt: future }, now)).toBe(
        'accepted'
      );
      expect(deriveInvitationStatus({ acceptedAt: null, revokedAt: now, expiresAt: future }, now)).toBe(
        'revoked'
      );
      expect(deriveInvitationStatus({ acceptedAt: null, revokedAt: null, expiresAt: past }, now)).toBe(
        'expired'
      );
    });

    it('rejects invalid, expired, revoked, and already-accepted tokens on preview', async () => {
      const validToken = crypto.randomBytes(32).toString('base64url');

      // Not found
      await expect(
        getInvitationPreview({ select: () => makeChainableSelect([]) } as unknown as SubVaultDb, validToken)
      ).rejects.toMatchObject({ statusCode: 404, code: 'INVITATION_INVALID' });

      // Already accepted
      await expect(
        getInvitationPreview(
          {
            select: () =>
              makeChainableSelect([
                {
                  email: 'a@example.com',
                  platformRole: 'user',
                  workspaceRole: 'member',
                  workspaceName: 'Acme',
                  expiresAt: new Date(Date.now() + 86400_000),
                  acceptedAt: new Date(),
                  revokedAt: null,
                },
              ]),
          } as unknown as SubVaultDb,
          validToken
        )
      ).rejects.toMatchObject({ statusCode: 410, code: 'INVITATION_ALREADY_ACCEPTED' });

      // Revoked
      await expect(
        getInvitationPreview(
          {
            select: () =>
              makeChainableSelect([
                {
                  email: 'a@example.com',
                  platformRole: 'user',
                  workspaceRole: 'member',
                  workspaceName: 'Acme',
                  expiresAt: new Date(Date.now() + 86400_000),
                  acceptedAt: null,
                  revokedAt: new Date(),
                },
              ]),
          } as unknown as SubVaultDb,
          validToken
        )
      ).rejects.toMatchObject({ statusCode: 410, code: 'INVITATION_REVOKED' });

      // Expired
      await expect(
        getInvitationPreview(
          {
            select: () =>
              makeChainableSelect([
                {
                  email: 'a@example.com',
                  platformRole: 'user',
                  workspaceRole: 'member',
                  workspaceName: 'Acme',
                  expiresAt: new Date(Date.now() - 1000),
                  acceptedAt: null,
                  revokedAt: null,
                },
              ]),
          } as unknown as SubVaultDb,
          validToken
        )
      ).rejects.toMatchObject({ statusCode: 410, code: 'INVITATION_EXPIRED' });
    });

    it('rejects privilege/role tampering attempts in POST /api/v1/onboarding/invitations/:token/accept', async () => {
      const mockDb = {} as unknown as SubVaultDb;
      const app = express();
      app.use(requestIdMiddleware);
      app.use(express.json());
      app.use('/api/v1/onboarding/invitations', createOnboardingInvitationsRouter(mockDb, env));
      app.use(errorHandler);

      const rawToken = crypto.randomBytes(32).toString('base64url');
      const res = await request(app)
        .post(`/api/v1/onboarding/invitations/${rawToken}/accept`)
        .send({
          fullName: 'Tamper Attempt',
          password: 'ValidLongPassword!2026',
          platformRole: 'super_admin',
          workspaceRole: 'owner',
        });

      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_ERROR');
    });

    it('redacts inviteUrl and token keys in audit payloads and hashes tokens with SHA-256', () => {
      const raw = crypto.randomBytes(32).toString('base64url');
      const hashed = hashOpaqueToken(raw);
      expect(hashed).toMatch(/^[a-f0-9]{64}$/);
      expect(hashed).not.toBe(raw);

      const redacted = redactAuditPayload({
        email: 'invitee@example.com',
        inviteUrl: `https://subvault.example.com/?inviteToken=${raw}`,
        rawToken: raw,
      });
      expect(redacted).toEqual({
        email: 'invitee@example.com',
        inviteUrl: '[REDACTED]',
        rawToken: '[REDACTED]',
      });
    });

    it('constructs invitation URLs exclusively from validated PUBLIC_APP_URL', () => {
      expect(resolveTrustedPublicAppBaseUrl(env)).toBe('https://subvault.example.com');
      const prodMissing = { ...env, NODE_ENV: 'production' as const, PUBLIC_APP_URL: undefined };
      expect(() => resolveTrustedPublicAppBaseUrl(prodMissing)).toThrow(
        /PUBLIC_APP_URL must be configured/i
      );
    });

    it('computes effective invite permissions without granting super_admin rights to standard users', () => {
      const viewerPerms = computeEffectiveInvitePermissions('user', 'viewer');
      expect(viewerPerms).toContain('subscriptions:read');
      expect(viewerPerms).not.toContain('system:manage_users');
      expect(viewerPerms).not.toContain('subscriptions:write');

      const saPerms = computeEffectiveInvitePermissions('super_admin', null);
      expect(saPerms).toContain('system:manage_settings');
      expect(saPerms).toContain('system:manage_users');
    });
  });

  describe('4. RBAC Enforcement, Privilege Escalation & Last Super Admin Protection', () => {
    function buildAuthAndAdminApp(sessionRow: Record<string, unknown> | null) {
      const mockDb = {
        select: () => makeChainableSelect(sessionRow ? [sessionRow] : []),
      } as unknown as SubVaultDb;

      const app = express();
      app.use(requestIdMiddleware);
      app.use(cookieParser(env.COOKIE_SECRET));
      app.use(express.json());
      app.use('/api/v1/admin', createAdminRouter(mockDb, env));
      app.get('/api/v1/test-auth', createRequireAuth(mockDb, env), (_req, res) => {
        res.status(200).json({ ok: true });
      });
      app.get(
        '/api/v1/test-sa',
        createRequireAuth(mockDb, env),
        createRequireSuperAdmin(),
        (_req, res) => {
          res.status(200).json({ ok: true });
        }
      );
      app.use(errorHandler);
      return app;
    }

    it('rejects unauthenticated access to /api/v1/admin/* with 401', async () => {
      const app = buildAuthAndAdminApp(null);
      const res = await request(app).get('/api/v1/admin/users');
      expect(res.status).toBe(401);
    });

    it('rejects standard user (non-Super-Admin) attempting to access admin settings, users, and invitations with 403', async () => {
      const userId = crypto.randomUUID();
      const sessionId = crypto.randomUUID();
      const token = signAccessToken({ sub: userId, sid: sessionId }, env);

      const app = buildAuthAndAdminApp({
        sessionId,
        userId,
        email: 'member@example.com',
        fullName: 'Standard Member',
        isActive: true,
        suspendedAt: null,
        platformRole: 'user',
        emailVerifiedAt: new Date(),
        lastReauthAt: new Date(),
        activeWorkspaceId: null,
      });

      const cookie = `sv_access=${token}`;
      expect((await request(app).get('/api/v1/admin/settings').set('Cookie', cookie)).status).toBe(
        403
      );
      expect(
        (
          await request(app)
            .patch('/api/v1/admin/settings')
            .set('Cookie', cookie)
            .send({ publicRegistrationEnabled: true })
        ).status
      ).toBe(403);
      expect((await request(app).get('/api/v1/admin/users').set('Cookie', cookie)).status).toBe(403);
      expect(
        (await request(app).get('/api/v1/admin/invitations').set('Cookie', cookie)).status
      ).toBe(403);
    });

    it('rejects suspended or deactivated accounts immediately at auth middleware (401)', async () => {
      const userId = crypto.randomUUID();
      const sessionId = crypto.randomUUID();
      const token = signAccessToken({ sub: userId, sid: sessionId }, env);

      const app = buildAuthAndAdminApp({
        sessionId,
        userId,
        email: 'deactivated@example.com',
        fullName: 'Deactivated User',
        isActive: false,
        suspendedAt: new Date(),
        platformRole: 'user',
        emailVerifiedAt: new Date(),
        lastReauthAt: new Date(),
        activeWorkspaceId: null,
      });

      const res = await request(app).get('/api/v1/test-auth').set('Cookie', `sv_access=${token}`);
      expect(res.status).toBe(401);
    });

    it('blocks self-deactivation and last Super Admin demotion/deactivation', async () => {
      const saId = crypto.randomUUID();
      const saSessionId = crypto.randomUUID();
      const otherAdminId = crypto.randomUUID();
      const otherSessionId = crypto.randomUUID();
      const saRecord = {
        id: saId,
        email: 'only-sa@example.com',
        fullName: 'Only Super Admin',
        platformRole: 'super_admin',
        isActive: true,
        suspendedAt: null,
        emailVerifiedAt: new Date(),
        lastLoginAt: new Date(),
        createdAt: new Date(),
      };

      // Self-deactivation blocked
      await expect(
        updateAdminUser(
          { select: () => makeChainableSelect([saRecord]) } as unknown as SubVaultDb,
          saId,
          saSessionId,
          saId,
          { isActive: false },
          { ipAddress: '127.0.0.1', userAgent: 'vitest', requestId: 'req_self' }
        )
      ).rejects.toMatchObject({
        statusCode: 409,
        code: 'SELF_DEACTIVATION_BLOCKED',
      });

      // Last Super Admin demotion blocked (otherSuperAdmins query returns [])
      let selectCall = 0;
      const mockLastSaDb = {
        select: () => {
          selectCall += 1;
          return makeChainableSelect(selectCall === 1 ? [saRecord] : []);
        },
      } as unknown as SubVaultDb;

      await expect(
        updateAdminUser(
          mockLastSaDb,
          otherAdminId,
          otherSessionId,
          saId,
          { platformRole: 'user' },
          { ipAddress: '127.0.0.1', userAgent: 'vitest', requestId: 'req_last_sa' }
        )
      ).rejects.toMatchObject({
        statusCode: 409,
        code: 'LAST_SUPER_ADMIN_PROTECTED',
      });

      // Deactivating a Super Admin while still super_admin requires demotion first
      selectCall = 0;
      const mockTwoSaDb = {
        select: () => {
          selectCall += 1;
          return makeChainableSelect(selectCall === 1 ? [saRecord] : [{ id: otherAdminId }]);
        },
      } as unknown as SubVaultDb;

      await expect(
        updateAdminUser(
          mockTwoSaDb,
          otherAdminId,
          otherSessionId,
          saId,
          { isActive: false },
          { ipAddress: '127.0.0.1', userAgent: 'vitest', requestId: 'req_sa_deact' }
        )
      ).rejects.toMatchObject({
        statusCode: 409,
        code: 'SUPER_ADMIN_DEACTIVATE_REQUIRES_DEMOTION',
      });
    });

    it('exposes role-derived RBAC matrix and rejects client-supplied permission overrides', async () => {
      const saId = crypto.randomUUID();
      const saSessionId = crypto.randomUUID();
      const targetId = crypto.randomUUID();
      const wsId = crypto.randomUUID();
      const token = signAccessToken({ sub: saId, sid: saSessionId }, env);

      const app = buildAuthAndAdminApp({
        sessionId: saSessionId,
        userId: saId,
        email: 'sa@example.com',
        fullName: 'Super Admin',
        isActive: true,
        suspendedAt: null,
        platformRole: 'super_admin',
        emailVerifiedAt: new Date(),
        lastReauthAt: new Date(),
        activeWorkspaceId: null,
      });

      const cookie = `sv_access=${token}`;
      const rbacRes = await request(app).get('/api/v1/admin/rbac').set('Cookie', cookie);
      expect(rbacRes.status).toBe(200);
      expect(rbacRes.body.permissionModel).toBe('role_derived');
      expect(rbacRes.body.rolePermissions.editor).toEqual(rbacRes.body.rolePermissions.member);
      expect(rbacRes.body.rolePermissions.editor).toHaveLength(8);

      // Strict Zod schema rejects direct permission override payloads
      const tamperPatchRes = await request(app)
        .patch(`/api/v1/admin/users/${targetId}`)
        .set('Cookie', cookie)
        .send({
          fullName: 'Valid Name',
          permissions: ['workspace:owner_ops'],
        });
      expect(tamperPatchRes.status).toBe(400);
      expect(tamperPatchRes.body.error.code).toBe('VALIDATION_ERROR');

      const tamperPutRes = await request(app)
        .put(`/api/v1/admin/users/${targetId}/workspaces/${wsId}`)
        .set('Cookie', cookie)
        .send({
          role: 'viewer',
          permissions: ['subscriptions:delete'],
        });
      expect(tamperPutRes.status).toBe(400);
      expect(tamperPutRes.body.error.code).toBe('VALIDATION_ERROR');
    });
  });

  describe('5. Migration 0006 SQL & Privilege Invariant Checks', () => {
    const currentDir = path.dirname(fileURLToPath(import.meta.url));
    const migrationPath = path.resolve(
      currentDir,
      '../db/migrations/0006_user_onboarding_access_management.sql'
    );
    const journalPath = path.resolve(currentDir, '../db/migrations/meta/_journal.json');

    it('registers Migration 0006 in Drizzle journal and preserves public-schema zero SECURITY DEFINER invariant', () => {
      const journal = JSON.parse(fs.readFileSync(journalPath, 'utf8')) as {
        entries: Array<{ idx: number; tag: string }>;
      };
      const entry6 = journal.entries.find((e) => e.idx === 6);
      expect(entry6?.tag).toBe('0006_user_onboarding_access_management');

      const sqlText = fs.readFileSync(migrationPath, 'utf8');
      // Upgrade-safe initialization for existing deployments with users
      expect(sqlText).toContain('EXISTS (SELECT 1 FROM public.users)');
      // Immutable install trigger
      expect(sqlText).toContain('trg_system_settings_protect_install');
      // Advisory lock protecting concurrent first installation & role changes
      expect(sqlText).toContain('pg_advisory_xact_lock(7382910456129385)');
      // No SECURITY DEFINER functions created in schema `public`
      const statements = sqlText.split('--> statement-breakpoint');
      for (const stmt of statements) {
        if (/CREATE\s+OR\s+REPLACE\s+FUNCTION\s+public\./i.test(stmt)) {
          expect(stmt).not.toMatch(/SECURITY\s+DEFINER/i);
        }
      }
      // All subvault_internal functions pin search_path = pg_catalog, public
      expect(sqlText).toContain('CREATE SCHEMA IF NOT EXISTS subvault_internal');
      expect(sqlText).toContain('SET search_path = pg_catalog, public');
      // Ensures audit_scope column is created and triggers/grants uphold 0005 least-privilege invariants
      expect(sqlText).toContain('ADD COLUMN IF NOT EXISTS audit_scope');
      expect(sqlText).toContain('GRANT UPDATE (public_registration_enabled, updated_by_user_id, updated_at)');
      expect(sqlText).toContain('REVOKE DELETE ON TABLE public.user_invitations');
      expect(sqlText).toContain('subvault_internal.admin_set_user_platform_role(uuid, uuid, uuid, varchar, varchar, text)');
    });
  });
});
