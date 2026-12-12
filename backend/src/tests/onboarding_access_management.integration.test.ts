import { and, eq } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../app.js';
import { loadEnv } from '../config/env.js';
import { organizations, sessions, userInvitations, users, workspaceMembers, workspaces } from '../db/schema/index.js';
import { hashOpaqueToken } from '../modules/auth/auth.service.js';
import { getRolePermissions } from '../rbac/permissions.js';
import { bootstrapTestDatabase, teardownTestDatabase, type TestDbContext } from './setup.js';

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

describe('User Onboarding & Access Management — PostgreSQL 16 Integration Tests', () => {
  let ctx: TestDbContext;
  let app: ReturnType<typeof createApp>;
  const TRUSTED_ORIGIN = 'https://subvault.example.com';

  let superAdminCookies: Record<string, string>;
  let superAdminId: string;
  let primaryWorkspaceId: string;

  beforeAll(async () => {
    // Starts with a fresh, unconfigured database (installation_completed=false, public_registration_enabled=false)
    ctx = await bootstrapTestDatabase();
    const env = loadEnv({
      NODE_ENV: 'test',
      PORT: '4000',
      HOST: '127.0.0.1',
      TRUST_PROXY_HOPS: '1',
      CORS_ORIGIN: TRUSTED_ORIGIN,
      PUBLIC_APP_URL: TRUSTED_ORIGIN,
      DATABASE_URL: ctx.appUrl,
      JWT_SECRET: 'test_jwt_secret_minimum_thirty_two_characters_long_001',
      COOKIE_SECRET: 'test_cookie_secret_minimum_thirty_two_characters_long_002',
      VAULT_KEK: 'test_vault_kek_secret_minimum_thirty_two_characters_long_003',
      COOKIE_SECURE: 'false',
      AUTH_RATE_LIMIT_MAX: '200',
      LOG_LEVEL: 'silent',
    });
    app = createApp({ env, dbRuntime: ctx.appRuntime });
  });

  afterAll(async () => {
    await teardownTestDatabase(ctx);
  });

  it('detects fresh uninitialized state, blocks registration before setup, and handles concurrent setup atomically', async () => {
    const statusBefore = await request(app).get('/api/v1/setup/status');
    expect(statusBefore.status).toBe(200);
    expect(statusBefore.body).toEqual({
      installationCompleted: false,
      publicRegistrationEnabled: false,
    });

    // Public registration rejected prior to setup
    const regBeforeSetup = await request(app)
      .post('/api/v1/auth/register')
      .set('Origin', TRUSTED_ORIGIN)
      .send({
        email: 'early@subvault.test',
        password: 'EarlyPassword!2026',
        fullName: 'Early User',
      });
    expect(regBeforeSetup.status).toBe(403);
    expect(regBeforeSetup.body.error.code).toBe('INSTALLATION_REQUIRED');

    // Concurrent installation race: only ONE succeeds (201), the other is permanently locked out (409)
    const [setupA, setupB] = await Promise.all([
      request(app).post('/api/v1/setup/complete').set('Origin', TRUSTED_ORIGIN).send({
        email: 'superadmin@subvault.test',
        password: 'SuperAdminPassword!2026',
        fullName: 'Primary Super Admin',
        workspaceName: 'Headquarters Vault',
        defaultCurrency: 'USD',
      }),
      request(app).post('/api/v1/setup/complete').set('Origin', TRUSTED_ORIGIN).send({
        email: 'racer@subvault.test',
        password: 'RacerPassword!2026',
        fullName: 'Race Attacker',
      }),
    ]);

    const winner = setupA.status === 201 ? setupA : setupB;
    const loser = setupA.status === 201 ? setupB : setupA;
    expect(winner.status).toBe(201);
    expect(loser.status).toBe(409);
    expect(loser.body.error.code).toBe('INSTALLATION_ALREADY_COMPLETED');
    expect(winner.body.user.platformRole).toBe('super_admin');

    superAdminId = winner.body.user.id;
    primaryWorkspaceId = winner.body.activeWorkspaceId;
    superAdminCookies = parseCookies(winner.headers['set-cookie']);

    // Subsequent setup attempts remain permanently locked
    const thirdAttempt = await request(app)
      .post('/api/v1/setup/complete')
      .set('Origin', TRUSTED_ORIGIN)
      .send({
        email: 'third@subvault.test',
        password: 'ThirdPassword!2026',
        fullName: 'Third Admin',
      });
    expect(thirdAttempt.status).toBe(409);

    // Public status now reports installed + registration disabled by default
    const statusAfter = await request(app).get('/api/v1/setup/status');
    expect(statusAfter.status).toBe(200);
    expect(statusAfter.body).toEqual({
      installationCompleted: true,
      publicRegistrationEnabled: false,
    });
  });

  it('enforces public registration disabled by default, allows Super Admin toggle, and blocks non-admins', async () => {
    // Public registration blocked while disabled
    const blockedReg = await request(app)
      .post('/api/v1/auth/register')
      .set('Origin', TRUSTED_ORIGIN)
      .send({
        email: 'public-blocked@subvault.test',
        password: 'PublicPassword!2026',
        fullName: 'Public User',
      });
    expect(blockedReg.status).toBe(403);
    expect(blockedReg.body.error.code).toBe('PUBLIC_REGISTRATION_DISABLED');

    // Super Admin enables public registration
    const enableRes = await request(app)
      .patch('/api/v1/admin/settings')
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', cookieHeader(superAdminCookies))
      .set('X-CSRF-Token', superAdminCookies.sv_csrf!)
      .send({ publicRegistrationEnabled: true });
    expect(enableRes.status).toBe(200);
    expect(enableRes.body.publicRegistrationEnabled).toBe(true);

    // Public registration now succeeds for a standard user
    const openReg = await request(app)
      .post('/api/v1/auth/register')
      .set('Origin', TRUSTED_ORIGIN)
      .send({
        email: 'public-user@subvault.test',
        password: 'PublicPassword!2026',
        fullName: 'Public User',
      });
    expect(openReg.status).toBe(201);
    expect(openReg.body.data.user.platformRole).toBe('user');
    const standardCookies = parseCookies(openReg.headers['set-cookie']);

    // Ordinary user CANNOT access or modify admin settings/users/invitations
    const unauthorizedToggle = await request(app)
      .patch('/api/v1/admin/settings')
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', cookieHeader(standardCookies))
      .set('X-CSRF-Token', standardCookies.sv_csrf!)
      .send({ publicRegistrationEnabled: false });
    expect(unauthorizedToggle.status).toBe(403);

    const unauthorizedUsers = await request(app)
      .get('/api/v1/admin/users')
      .set('Cookie', cookieHeader(standardCookies));
    expect(unauthorizedUsers.status).toBe(403);

    // Super Admin disables public registration again
    const disableRes = await request(app)
      .patch('/api/v1/admin/settings')
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', cookieHeader(superAdminCookies))
      .set('X-CSRF-Token', superAdminCookies.sv_csrf!)
      .send({ publicRegistrationEnabled: false });
    expect(disableRes.status).toBe(200);
    expect(disableRes.body.publicRegistrationEnabled).toBe(false);
  });

  it('executes full invitation lifecycle: hashed token storage, role enforcement, single-use, revocation & expiration', async () => {
    // 1. Create invitation for a viewer in the primary workspace
    const createRes = await request(app)
      .post('/api/v1/admin/invitations')
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', cookieHeader(superAdminCookies))
      .set('X-CSRF-Token', superAdminCookies.sv_csrf!)
      .send({
        email: 'invited-viewer@subvault.test',
        platformRole: 'user',
        workspaceId: primaryWorkspaceId,
        workspaceRole: 'viewer',
        expiresInDays: 7,
      });

    expect(createRes.status).toBe(201);
    expect(createRes.body.inviteUrl).toContain(`${TRUSTED_ORIGIN}/?inviteToken=`);
    const inviteUrl = new URL(createRes.body.inviteUrl);
    const rawToken = inviteUrl.searchParams.get('inviteToken')!;
    expect(rawToken.length).toBeGreaterThanOrEqual(32);

    // Verify DB stores ONLY SHA-256 hash, never raw token
    const [dbInvite] = await ctx.adminRuntime.db
      .select()
      .from(userInvitations)
      .where(eq(userInvitations.id, createRes.body.invitation.id));
    expect(dbInvite?.tokenHash).toBe(hashOpaqueToken(rawToken));
    expect(dbInvite?.tokenHash).not.toBe(rawToken);

    // Verify list endpoint never exposes tokenHash or rawToken
    const listRes = await request(app)
      .get('/api/v1/admin/invitations')
      .set('Cookie', cookieHeader(superAdminCookies));
    expect(listRes.status).toBe(200);
    expect(JSON.stringify(listRes.body)).not.toContain(rawToken);
    expect(JSON.stringify(listRes.body)).not.toContain(dbInvite!.tokenHash);

    // 2. Preview invitation
    const previewRes = await request(app).get(`/api/v1/onboarding/invitations/${rawToken}`);
    expect(previewRes.status).toBe(200);
    expect(previewRes.body.email).toBe('invited-viewer@subvault.test');
    expect(previewRes.body.workspaceRole).toBe('viewer');

    // 3. Reject role tampering during acceptance
    const tamperRes = await request(app)
      .post(`/api/v1/onboarding/invitations/${rawToken}/accept`)
      .set('Origin', TRUSTED_ORIGIN)
      .send({
        fullName: 'Tampered Viewer',
        password: 'ViewerPassword!2026',
        platformRole: 'super_admin',
      });
    expect(tamperRes.status).toBe(400);

    // 4. Legitimate acceptance creates account with server-assigned role
    const acceptRes = await request(app)
      .post(`/api/v1/onboarding/invitations/${rawToken}/accept`)
      .set('Origin', TRUSTED_ORIGIN)
      .send({
        fullName: 'Invited Viewer',
        password: 'ViewerPassword!2026',
      });
    expect(acceptRes.status).toBe(201);
    expect(acceptRes.body.user.email).toBe('invited-viewer@subvault.test');
    expect(acceptRes.body.user.platformRole).toBe('user');
    expect(acceptRes.body.workspaces[0]?.role).toBe('viewer');

    // 5. Token cannot be reused
    const reuseRes = await request(app)
      .post(`/api/v1/onboarding/invitations/${rawToken}/accept`)
      .set('Origin', TRUSTED_ORIGIN)
      .send({
        fullName: 'Reuse Attempt',
        password: 'ViewerPassword!2026',
      });
    expect(reuseRes.status).toBe(409);

    // 6. Revocation test
    const revInviteRes = await request(app)
      .post('/api/v1/admin/invitations')
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', cookieHeader(superAdminCookies))
      .set('X-CSRF-Token', superAdminCookies.sv_csrf!)
      .send({
        email: 'revoked-user@subvault.test',
        platformRole: 'user',
        expiresInDays: 3,
      });
    expect(revInviteRes.status).toBe(201);
    const revToken = new URL(revInviteRes.body.inviteUrl).searchParams.get('inviteToken')!;

    const revokeAction = await request(app)
      .post(`/api/v1/admin/invitations/${revInviteRes.body.invitation.id}/revoke`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', cookieHeader(superAdminCookies))
      .set('X-CSRF-Token', superAdminCookies.sv_csrf!);
    expect(revokeAction.status).toBe(200);

    const revokedPreview = await request(app).get(`/api/v1/onboarding/invitations/${revToken}`);
    expect(revokedPreview.status).toBe(410);
    expect(revokedPreview.body.error.code).toBe('INVITATION_REVOKED');
  });

  it('enforces last Super Admin protection and revokes active sessions on user deactivation', async () => {
    // Cannot demote the last Super Admin
    const demoteLastRes = await request(app)
      .patch(`/api/v1/admin/users/${superAdminId}`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', cookieHeader(superAdminCookies))
      .set('X-CSRF-Token', superAdminCookies.sv_csrf!)
      .send({ platformRole: 'user' });
    expect(demoteLastRes.status).toBe(409);
    expect(demoteLastRes.body.error.code).toBe('LAST_SUPER_ADMIN_PROTECTED');

    // Look up invited viewer and deactivate them
    const [viewer] = await ctx.adminRuntime.db
      .select()
      .from(users)
      .where(eq(users.email, 'invited-viewer@subvault.test'));
    expect(viewer).toBeDefined();

    const deactRes = await request(app)
      .patch(`/api/v1/admin/users/${viewer!.id}`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', cookieHeader(superAdminCookies))
      .set('X-CSRF-Token', superAdminCookies.sv_csrf!)
      .send({ isActive: false });
    expect(deactRes.status).toBe(200);
    expect(deactRes.body.user.isActive).toBe(false);
    expect(deactRes.body.revokedSessionsCount).toBeGreaterThanOrEqual(1);

    // All sessions for deactivated user must be revoked in DB
    const activeViewerSessions = await ctx.adminRuntime.db
      .select()
      .from(sessions)
      .where(eq(sessions.userId, viewer!.id));
    expect(activeViewerSessions.every((s) => s.revokedAt !== null)).toBe(true);
  });

  it('rejects expired invitations cleanly on preview and acceptance', async () => {
    const expInviteRes = await request(app)
      .post('/api/v1/admin/invitations')
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', cookieHeader(superAdminCookies))
      .set('X-CSRF-Token', superAdminCookies.sv_csrf!)
      .send({
        email: 'expired-invitee@subvault.test',
        platformRole: 'user',
        expiresInDays: 1,
      });
    expect(expInviteRes.status).toBe(201);
    const expToken = new URL(expInviteRes.body.inviteUrl).searchParams.get('inviteToken')!;

    await ctx.adminRuntime.db
      .update(userInvitations)
      .set({
        createdAt: new Date(Date.now() - 120_000),
        expiresAt: new Date(Date.now() - 60_000),
      })
      .where(eq(userInvitations.id, expInviteRes.body.invitation.id));

    const previewRes = await request(app).get(`/api/v1/onboarding/invitations/${expToken}`);
    expect(previewRes.status).toBe(410);
    expect(previewRes.body.error.code).toBe('INVITATION_EXPIRED');

    const acceptRes = await request(app)
      .post(`/api/v1/onboarding/invitations/${expToken}/accept`)
      .set('Origin', TRUSTED_ORIGIN)
      .send({
        fullName: 'Expired Invitee',
        password: 'ExpiredPassword!2026',
      });
    expect(acceptRes.status).toBe(410);
    expect(acceptRes.body.error.code).toBe('INVITATION_EXPIRED');
  });

  it('supports editing existing user workspace roles & memberships, exposes role-derived permissions, and enforces RBAC invariants', async () => {
    // 1. Verify /api/v1/admin/rbac and /api/v1/admin/workspaces expose strict role-derived matrix
    const rbacRes = await request(app)
      .get('/api/v1/admin/rbac')
      .set('Cookie', cookieHeader(superAdminCookies));
    expect(rbacRes.status).toBe(200);
    expect(rbacRes.body.permissionModel).toBe('role_derived');
    expect(rbacRes.body.rolePermissions.editor).toEqual(getRolePermissions('member'));

    // Look up invited-viewer (reactivate them first so they can also act)
    const [viewer] = await ctx.adminRuntime.db
      .select()
      .from(users)
      .where(eq(users.email, 'invited-viewer@subvault.test'));
    expect(viewer).toBeDefined();

    // Create a second company workspace owned by Super Admin to test multi-workspace role editing
    const wsCreateRes = await request(app)
      .post('/api/v1/workspaces')
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', cookieHeader(superAdminCookies))
      .set('X-CSRF-Token', superAdminCookies.sv_csrf!)
      .send({ name: 'Operations Vault', defaultCurrency: 'EUR' });
    expect(wsCreateRes.status).toBe(201);
    const secondWorkspaceId = wsCreateRes.body.data.id as string;

    // Reject client-supplied per-user permission override attempts
    const rejectPermsOverride = await request(app)
      .patch(`/api/v1/admin/users/${viewer!.id}`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', cookieHeader(superAdminCookies))
      .set('X-CSRF-Token', superAdminCookies.sv_csrf!)
      .send({
        workspaceMemberships: [{ workspaceId: primaryWorkspaceId, role: 'editor' }],
        permissions: ['workspace:owner_ops', 'secrets:rotate_kek'],
      });
    expect(rejectPermsOverride.status).toBe(400);
    expect(rejectPermsOverride.body.error.code).toBe('VALIDATION_ERROR');

    // Update user: reactivate + change primaryWorkspaceId viewer -> editor + add to secondWorkspaceId as finance
    const editRes = await request(app)
      .patch(`/api/v1/admin/users/${viewer!.id}`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', cookieHeader(superAdminCookies))
      .set('X-CSRF-Token', superAdminCookies.sv_csrf!)
      .send({
        isActive: true,
        workspaceMemberships: [
          { workspaceId: primaryWorkspaceId, role: 'editor' },
          { workspaceId: secondWorkspaceId, role: 'finance' },
        ],
      });
    expect(editRes.status).toBe(200);
    expect(editRes.body.user.isActive).toBe(true);

    const primaryMembership = editRes.body.user.workspaces.find(
      (w: { workspaceId: string }) => w.workspaceId === primaryWorkspaceId
    );
    const secondMembership = editRes.body.user.workspaces.find(
      (w: { workspaceId: string }) => w.workspaceId === secondWorkspaceId
    );
    expect(primaryMembership.role).toBe('editor');
    expect(primaryMembership.permissions).toEqual(getRolePermissions('editor'));
    expect(secondMembership.role).toBe('finance');
    expect(secondMembership.permissions).toEqual(getRolePermissions('finance'));

    // Single-workspace role update endpoint (PUT) -> promote viewer to admin in primary workspace
    const putRoleRes = await request(app)
      .put(`/api/v1/admin/users/${viewer!.id}/workspaces/${primaryWorkspaceId}`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', cookieHeader(superAdminCookies))
      .set('X-CSRF-Token', superAdminCookies.sv_csrf!)
      .send({ role: 'admin' });
    expect(putRoleRes.status).toBe(200);
    const updatedPrimary = putRoleRes.body.user.workspaces.find(
      (w: { workspaceId: string }) => w.workspaceId === primaryWorkspaceId
    );
    expect(updatedPrimary.role).toBe('admin');
    expect(updatedPrimary.permissions).toEqual(getRolePermissions('admin'));

    // Remove user from secondWorkspaceId via DELETE endpoint
    const removeWsRes = await request(app)
      .delete(`/api/v1/admin/users/${viewer!.id}/workspaces/${secondWorkspaceId}`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', cookieHeader(superAdminCookies))
      .set('X-CSRF-Token', superAdminCookies.sv_csrf!);
    expect(removeWsRes.status).toBe(200);
    expect(
      removeWsRes.body.user.workspaces.some(
        (w: { workspaceId: string }) => w.workspaceId === secondWorkspaceId
      )
    ).toBe(false);

    // Last Workspace Owner protection: cannot demote or remove sole owner (superAdminId) from secondWorkspaceId
    const demoteLastOwner = await request(app)
      .put(`/api/v1/admin/users/${superAdminId}/workspaces/${secondWorkspaceId}`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', cookieHeader(superAdminCookies))
      .set('X-CSRF-Token', superAdminCookies.sv_csrf!)
      .send({ role: 'admin' });
    expect(demoteLastOwner.status).toBe(409);
    expect(demoteLastOwner.body.error.code).toBe('LAST_OWNER_PROTECTED');

    const removeLastOwner = await request(app)
      .delete(`/api/v1/admin/users/${superAdminId}/workspaces/${secondWorkspaceId}`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', cookieHeader(superAdminCookies))
      .set('X-CSRF-Token', superAdminCookies.sv_csrf!);
    expect(removeLastOwner.status).toBe(409);
    expect(removeLastOwner.body.error.code).toBe('LAST_OWNER_PROTECTED');

    // Cross-organization workspace membership guard: user in Org A cannot be added to Org B's company workspace
    const [orgA] = await ctx.adminRuntime.db
      .insert(organizations)
      .values({ name: 'Org Alpha', slug: 'org-alpha', createdBy: superAdminId })
      .returning();
    const [orgB] = await ctx.adminRuntime.db
      .insert(organizations)
      .values({ name: 'Org Beta', slug: 'org-beta', createdBy: superAdminId })
      .returning();

    await ctx.adminRuntime.db
      .update(users)
      .set({ organizationId: orgA!.id })
      .where(eq(users.id, viewer!.id));

    const [orgBWorkspace] = await ctx.adminRuntime.db
      .insert(workspaces)
      .values({
        organizationId: orgB!.id,
        name: 'Beta Company Vault',
        slug: 'beta-company-vault',
        type: 'company',
        createdBy: superAdminId,
      })
      .returning();

    const crossOrgRes = await request(app)
      .put(`/api/v1/admin/users/${viewer!.id}/workspaces/${orgBWorkspace!.id}`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', cookieHeader(superAdminCookies))
      .set('X-CSRF-Token', superAdminCookies.sv_csrf!)
      .send({ role: 'member' });
    expect(crossOrgRes.status).toBe(409);
    expect(crossOrgRes.body.error.code).toBe('CROSS_ORGANIZATION_MEMBERSHIP_PROHIBITED');

    // Clean up viewer's organizationId back to null so subsequent checks stay consistent
    await ctx.adminRuntime.db
      .update(workspaceMembers)
      .set({ role: 'viewer' })
      .where(
        and(
          eq(workspaceMembers.workspaceId, primaryWorkspaceId),
          eq(workspaceMembers.userId, viewer!.id)
        )
      );
  });

  it('verifies PostgreSQL Migration 0005/0006 database invariants and least-privilege grants under subvault_app role', async () => {
    const appPool = ctx.appRuntime.pool;

    // 1. Verify Migration 0005 invariant: zero SECURITY DEFINER functions in `public` schema
    const publicSecDef = await ctx.adminRuntime.pool.query(
      `SELECT p.proname
       FROM pg_proc p
       JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = 'public' AND p.prosecdef = true`
    );
    expect(publicSecDef.rows).toEqual([]);

    // 2. Verify all subvault_internal functions pin search_path and execute under non-superuser subvault_app_test
    const internalFns = await ctx.adminRuntime.pool.query(
      `SELECT p.proname, p.prosecdef, p.proconfig
       FROM pg_proc p
       JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = 'subvault_internal'`
    );
    expect(internalFns.rows.length).toBe(3);
    for (const fn of internalFns.rows) {
      expect(fn.prosecdef).toBe(true);
      expect(fn.proconfig).toContain('search_path=pg_catalog, public');
    }

    // 3. Verify subvault_app_test cannot INSERT/DELETE system_settings or overwrite installation_completed
    await expect(
      appPool.query(
        `INSERT INTO public.system_settings (id, installation_completed) VALUES (2, false)`
      )
    ).rejects.toMatchObject({ code: '42501' });

    await expect(
      appPool.query(`DELETE FROM public.system_settings WHERE id = 1`)
    ).rejects.toMatchObject({ code: '42501' });

    await expect(
      appPool.query(`UPDATE public.system_settings SET installation_completed = false WHERE id = 1`)
    ).rejects.toMatchObject({ code: '42501' });

    // 4. Verify subvault_app_test cannot DELETE user_invitations
    await expect(appPool.query(`DELETE FROM public.user_invitations`)).rejects.toMatchObject({
      code: '42501',
    });

    // 5. Verify subvault_app_test cannot directly UPDATE public.users.platform_role or call admin_set_user_platform_role with a forged sessionId
    await expect(
      appPool.query(`UPDATE public.users SET platform_role = 'super_admin' WHERE id = $1`, [
        superAdminId,
      ])
    ).rejects.toMatchObject({ code: '42501' });

    await expect(
      appPool.query(
        `SELECT * FROM subvault_internal.admin_set_user_platform_role(
           $1::uuid,
           '00000000-0000-4000-8000-000000000099'::uuid,
           $1::uuid,
           'user',
           'forged_session_test',
           'test'
         )`,
        [superAdminId]
      )
    ).rejects.toMatchObject({ code: '42501' });
  });
});
