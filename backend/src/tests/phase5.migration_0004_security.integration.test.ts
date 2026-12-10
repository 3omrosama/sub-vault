import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { and, eq, sql } from 'drizzle-orm';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  getMigrationsFolder,
  runMigrationsWithLock,
  withGlobalAuditTx,
  withOrganizationAuditTx,
  withPlatformAuditTx,
  withWorkspaceTx,
} from '../db/index.js';
import {
  auditLogs,
  organizations,
  sessions,
  users,
  workspaceMembers,
  workspaces,
} from '../db/schema/index.js';
import {
  bootstrapTestDatabase,
  buildDbUrl,
  getAdminMaintenanceUrl,
  teardownTestDatabase,
  type TestDbContext,
} from './setup.js';

function getPgCode(err: unknown): string | undefined {
  if (!err || typeof err !== 'object') return undefined;
  const direct = (err as { code?: unknown }).code;
  if (typeof direct === 'string') return direct;
  const cause = (err as { cause?: { code?: unknown } }).cause;
  if (cause && typeof cause.code === 'string') return cause.code;
  return undefined;
}

async function applySqlMigrationFile(pool: Pool, fileName: string): Promise<void> {
  const fullPath = path.join(getMigrationsFolder(), fileName);
  const raw = await fs.readFile(fullPath, 'utf8');
  const statements = raw
    .split('--> statement-breakpoint')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    for (const stmt of statements) {
      await client.query(stmt);
    }
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

const STAGING_DB_NAME = 'subvault_staging_0005_test';

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function dropStagingDatabase(maintUrl: string): Promise<void> {
  const maxAttempts = 10;
  const pollIntervalMs = 50;
  const maxWaitPerAttemptMs = 500;
  const cleanupPool = new Pool({ connectionString: maintUrl, max: 2 });

  try {
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      // Strictly scoped to STAGING_DB_NAME; never terminates sessions on any other database.
      await cleanupPool.query(
        `SELECT pg_terminate_backend(pid)
         FROM pg_stat_activity
         WHERE datname = $1 AND pid <> pg_backend_pid()`,
        [STAGING_DB_NAME]
      );

      // Wait briefly for terminated backends to exit pg_stat_activity before DROP DATABASE.
      const deadline = Date.now() + maxWaitPerAttemptMs;
      let activeCount = 0;
      while (true) {
        const res = await cleanupPool.query<{ cnt: string }>(
          `SELECT count(*)::text AS cnt
           FROM pg_stat_activity
           WHERE datname = $1 AND pid <> pg_backend_pid()`,
          [STAGING_DB_NAME]
        );
        activeCount = Number(res.rows[0]?.cnt ?? '0');
        if (activeCount === 0 || Date.now() >= deadline) {
          break;
        }
        await sleep(pollIntervalMs);
      }

      try {
        await cleanupPool.query(`DROP DATABASE IF EXISTS "${STAGING_DB_NAME}"`);
        return;
      } catch (err) {
        const code = getPgCode(err);
        if (code === '55006' && attempt < maxAttempts) {
          await sleep(Math.min(100 * attempt, 500));
          continue;
        }
        const message = err instanceof Error ? err.message : String(err);
        throw new Error(
          `Failed to drop isolated staging database "${STAGING_DB_NAME}" after ${attempt}/${maxAttempts} attempts (active sessions: ${activeCount}, code: ${code ?? 'unknown'}): ${message}`
        );
      }
    }
  } finally {
    await cleanupPool.end();
  }
}

describe('Phase 2 — Migrations 0004 + 0005 Staging Upgrade, DB-Level Security Hardening & Exploit Regressions', () => {
  let ctx: TestDbContext;

  beforeAll(async () => {
    ctx = await bootstrapTestDatabase();
  });

  afterAll(async () => {
    try {
      if (process.env.TEST_PG_ADMIN_URL || process.env.MIGRATION_DATABASE_URL) {
        await dropStagingDatabase(getAdminMaintenanceUrl());
      }
    } finally {
      if (ctx) {
        await teardownTestDatabase(ctx);
      }
    }
  });

  it(
    'simulates pre-0004 -> 0004 -> 0005 staging upgrade: preserves legacy reminder_days, enforces legacy_snapshot no-overrides constraint, and supports Reset to Default',
    { timeout: 30_000 },
    async () => {
      const stagingDb = STAGING_DB_NAME;
      const maintUrl = getAdminMaintenanceUrl();
      await dropStagingDatabase(maintUrl);

      const maintPool = new Pool({ connectionString: maintUrl, max: 2 });
      try {
        await maintPool.query(`CREATE DATABASE "${stagingDb}" ENCODING 'UTF8'`);
      } finally {
        await maintPool.end();
      }

    const stagingUrl = buildDbUrl(maintUrl, stagingDb);
    const stagingPool = new Pool({ connectionString: stagingUrl, max: 2 });

    try {
      // 1. Apply ONLY pre-0004 migrations (0000..0003) to emulate existing production schema
      await applySqlMigrationFile(stagingPool, '0000_enable_extensions.sql');
      await applySqlMigrationFile(stagingPool, '0001_initial_schema.sql');
      await applySqlMigrationFile(stagingPool, '0002_integrity_triggers_rls.sql');
      await applySqlMigrationFile(stagingPool, '0003_profile_smtp_password_reset.sql');

      // 2. Seed pre-existing user, session, workspace, settings, subscriptions, and assets
      const passwordHash = '$argon2id$v=19$m=65536,t=3,p=1$legacyPreservedHashValue';
      const userRes = await stagingPool.query<{ id: string }>(
        `INSERT INTO users (email, password_hash, full_name, email_verified_at)
         VALUES ('legacy-owner@subvault.test', $1, 'Legacy Owner', now())
         RETURNING id`,
        [passwordHash]
      );
      const userId = userRes.rows[0]!.id;

      const wsRes = await stagingPool.query<{ id: string }>(
        `INSERT INTO workspaces (name, slug, type, created_by)
         VALUES ('Legacy Workspace', 'legacy-ws', 'company', $1)
         RETURNING id`,
        [userId]
      );
      const wsId = wsRes.rows[0]!.id;

      await stagingPool.query(
        `INSERT INTO workspace_members (workspace_id, user_id, role) VALUES ($1, $2, 'owner')`,
        [wsId, userId]
      );

      const sessionRes = await stagingPool.query<{ id: string }>(
        `INSERT INTO sessions (user_id, refresh_token_hash, token_family_id, active_workspace_id, expires_at)
         VALUES ($1, $2, gen_random_uuid(), $3, now() + interval '7 days')
         RETURNING id`,
        [userId, crypto.createHash('sha256').update('legacy-refresh-token').digest('hex'), wsId]
      );
      const sessionId = sessionRes.rows[0]!.id;

      await stagingPool.query(
        `INSERT INTO workspace_settings (workspace_id, default_reminder_days)
         VALUES ($1, ARRAY[30, 14, 7, 1]::smallint[])`,
        [wsId]
      );

      const catRes = await stagingPool.query<{ id: string }>(
        `INSERT INTO categories (workspace_id, slug, name, name_ar, color, icon, is_default)
         VALUES ($1, 'cat_cloud', 'Cloud', 'سحابة', '#6366F1', 'Cloud', true)
         RETURNING id`,
        [wsId]
      );
      const catId = catRes.rows[0]!.id;

      const provRes = await stagingPool.query<{ id: string }>(
        `INSERT INTO providers (workspace_id, name, logo_text, logo_color, default_category_id)
         VALUES ($1, 'Hetzner', 'HZ', '#D50C2D', $2)
         RETURNING id`,
        [wsId, catId]
      );
      const provId = provRes.rows[0]!.id;

      const sub1Res = await stagingPool.query<{ id: string }>(
        `INSERT INTO subscriptions (
           workspace_id, name, category_id, provider_id, price, currency, billing_cycle,
           purchase_date, start_date, next_renewal_date, expiration_date, reminder_days
         ) VALUES (
           $1, 'Legacy Sub A', $2, $3, 50.00, 'USD', 'Monthly',
           '2026-01-01', '2026-01-01', '2026-06-01', '2026-06-01', ARRAY[30, 14, 7, 3, 1]::smallint[]
         ) RETURNING id`,
        [wsId, catId, provId]
      );
      const sub2Res = await stagingPool.query<{ id: string }>(
        `INSERT INTO subscriptions (
           workspace_id, name, category_id, provider_id, price, currency, billing_cycle,
           purchase_date, start_date, next_renewal_date, expiration_date, reminder_days
         ) VALUES (
           $1, 'Legacy Sub B', $2, $3, 25.00, 'EUR', 'Annually',
           '2026-01-01', '2026-01-01', '2027-01-01', '2027-01-01', ARRAY[14, 7]::smallint[]
         ) RETURNING id`,
        [wsId, catId, provId]
      );

      const asset1Res = await stagingPool.query<{ id: string }>(
        `INSERT INTO assets (workspace_id, asset_type, name, provider_id, expiration_date, reminder_days)
         VALUES ($1, 'domain', 'legacy.example.com', $2, '2027-05-01', ARRAY[60, 30, 7]::smallint[])
         RETURNING id`,
        [wsId, provId]
      );

      // 3. Apply migration 0004 followed by follow-up hardening migration 0005
      await applySqlMigrationFile(stagingPool, '0004_multicompany_rbac_reminders.sql');
      await applySqlMigrationFile(stagingPool, '0005_harden_platform_role_org_audit_reminders.sql');

      // 4. Verify pre-existing user credentials & active session are untouched
      const migratedUser = await stagingPool.query<{
        password_hash: string;
        platform_role: string;
        company_role: string;
        organization_id: string | null;
      }>(
        `SELECT password_hash, platform_role, company_role, organization_id FROM users WHERE id = $1`,
        [userId]
      );
      expect(migratedUser.rows[0]?.password_hash).toBe(passwordHash);
      expect(migratedUser.rows[0]?.platform_role).toBe('user');
      expect(migratedUser.rows[0]?.company_role).toBe('member');
      expect(migratedUser.rows[0]?.organization_id).toBeNull();

      const migratedSession = await stagingPool.query<{ revoked_at: string | null }>(
        `SELECT revoked_at FROM sessions WHERE id = $1`,
        [sessionId]
      );
      expect(migratedSession.rows[0]?.revoked_at).toBeNull();

      // 5. Verify pre-existing subscriptions & assets kept EXACT reminder_days with reminder_mode = 'legacy_snapshot'
      const legacySubs = await stagingPool.query<{
        id: string;
        reminder_days: number[];
        reminder_mode: string;
        reminder_overrides: Record<string, string>;
      }>(
        `SELECT id, reminder_days, reminder_mode, reminder_overrides FROM subscriptions WHERE id IN ($1, $2) ORDER BY name`,
        [sub1Res.rows[0]!.id, sub2Res.rows[0]!.id]
      );
      expect(legacySubs.rows).toHaveLength(2);
      expect(legacySubs.rows[0]?.reminder_days).toEqual([30, 14, 7, 3, 1]);
      expect(legacySubs.rows[0]?.reminder_mode).toBe('legacy_snapshot');
      expect(legacySubs.rows[0]?.reminder_overrides).toEqual({});
      expect(legacySubs.rows[1]?.reminder_days).toEqual([14, 7]);
      expect(legacySubs.rows[1]?.reminder_mode).toBe('legacy_snapshot');
      expect(legacySubs.rows[1]?.reminder_overrides).toEqual({});

      const legacyAsset = await stagingPool.query<{
        reminder_days: number[];
        reminder_mode: string;
        reminder_overrides: Record<string, string>;
      }>(
        `SELECT reminder_days, reminder_mode, reminder_overrides FROM assets WHERE id = $1`,
        [asset1Res.rows[0]!.id]
      );
      expect(legacyAsset.rows[0]?.reminder_days).toEqual([60, 30, 7]);
      expect(legacyAsset.rows[0]?.reminder_mode).toBe('legacy_snapshot');
      expect(legacyAsset.rows[0]?.reminder_overrides).toEqual({});

      // 6. REGRESSION FIX 5: legacy_snapshot + non-empty reminder_overrides must be rejected on both subscriptions & assets (23514)
      let legacySubOverrideErr: unknown;
      try {
        await stagingPool.query(
          `UPDATE subscriptions SET reminder_overrides = '{"3": "disabled"}'::jsonb WHERE id = $1`,
          [sub1Res.rows[0]!.id]
        );
      } catch (err) {
        legacySubOverrideErr = err;
      }
      expect(getPgCode(legacySubOverrideErr)).toBe('23514');

      let legacyAssetOverrideErr: unknown;
      try {
        await stagingPool.query(
          `UPDATE assets SET reminder_overrides = '{"7": "enabled"}'::jsonb WHERE id = $1`,
          [asset1Res.rows[0]!.id]
        );
      } catch (err) {
        legacyAssetOverrideErr = err;
      }
      expect(getPgCode(legacyAssetOverrideErr)).toBe('23514');

      // 7. Insert NEW subscription & NEW asset post-0005 -> must default to 'inherit' and '{}'
      const newSub = await stagingPool.query<{
        reminder_mode: string;
        reminder_overrides: Record<string, string>;
      }>(
        `INSERT INTO subscriptions (
           workspace_id, name, category_id, provider_id, price, currency, billing_cycle,
           purchase_date, start_date, next_renewal_date, expiration_date
         ) VALUES (
           $1, 'New Inheriting Sub', $2, $3, 19.99, 'USD', 'Monthly',
           '2026-03-01', '2026-03-01', '2026-04-01', '2026-04-01'
         ) RETURNING reminder_mode, reminder_overrides`,
        [wsId, catId, provId]
      );
      expect(newSub.rows[0]?.reminder_mode).toBe('inherit');
      expect(newSub.rows[0]?.reminder_overrides).toEqual({});

      const newAsset = await stagingPool.query<{
        reminder_mode: string;
        reminder_overrides: Record<string, string>;
      }>(
        `INSERT INTO assets (workspace_id, asset_type, name, provider_id, expiration_date)
         VALUES ($1, 'ssl_certificate', 'new-ssl.example.com', $2, '2027-01-01')
         RETURNING reminder_mode, reminder_overrides`,
        [wsId, provId]
      );
      expect(newAsset.rows[0]?.reminder_mode).toBe('inherit');
      expect(newAsset.rows[0]?.reminder_overrides).toEqual({});

      // 8. Reset to Default on Legacy Sub A switches ONLY Legacy Sub A to 'inherit', then valid overrides work
      await stagingPool.query(
        `UPDATE subscriptions
         SET reminder_mode = 'inherit', reminder_overrides = '{}'::jsonb
         WHERE id = $1`,
        [sub1Res.rows[0]!.id]
      );

      const postReset = await stagingPool.query<{ id: string; reminder_mode: string }>(
        `SELECT id, reminder_mode FROM subscriptions WHERE id IN ($1, $2) ORDER BY name`,
        [sub1Res.rows[0]!.id, sub2Res.rows[0]!.id]
      );
      expect(postReset.rows[0]?.reminder_mode).toBe('inherit');
      expect(postReset.rows[1]?.reminder_mode).toBe('legacy_snapshot');

      await stagingPool.query(
        `UPDATE subscriptions
         SET reminder_overrides = '{"3": "disabled", "30": "enabled"}'::jsonb
         WHERE id = $1`,
        [sub1Res.rows[0]!.id]
      );

      const invalidPayloads = [
        `["30"]`,
        `{"0": "enabled"}`,
        `{"366": "disabled"}`,
        `{"abc": "enabled"}`,
        `{"7": "inherit"}`,
        `{"7": true}`,
      ];
      for (const badJson of invalidPayloads) {
        let errCode: string | undefined;
        try {
          await stagingPool.query(
            `UPDATE subscriptions SET reminder_overrides = $1::jsonb WHERE id = $2`,
            [badJson, sub1Res.rows[0]!.id]
          );
        } catch (err) {
          errCode = getPgCode(err);
        }
        expect(errCode, `Expected check_violation for ${badJson}`).toBe('23514');
      }
    } finally {
      try {
        await stagingPool.end();
      } finally {
        await dropStagingDatabase(maintUrl);
      }
    }
  });

  it('REGRESSION FIXES 1 & 2: eliminates every SQL platform_role escalation path, revokes DELETE on users, blocks forged sessions, and verifies zero SECURITY DEFINER functions', async () => {
    // Re-running migrations with lock must remain cleanly idempotent
    await expect(runMigrationsWithLock(ctx.adminUrl)).resolves.toBeUndefined();

    // Verify ZERO SECURITY DEFINER functions exist in public schema and app role has EXECUTE = false on all platform-role functions
    const secDefRes = await ctx.adminRuntime.pool.query<{ proname: string }>(
      `SELECT p.proname
       FROM pg_catalog.pg_proc p
       JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = 'public' AND p.prosecdef = true`
    );
    expect(secDefRes.rows).toHaveLength(0);

    const fnPrivRes = await ctx.adminRuntime.pool.query<{
      proname: string;
      app_exec: boolean;
      pub_exec: boolean;
    }>(
      `SELECT
         p.proname,
         has_function_privilege('subvault_app_test', p.oid, 'EXECUTE') AS app_exec,
         has_function_privilege('public', p.oid, 'EXECUTE') AS pub_exec
       FROM pg_catalog.pg_proc p
       JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = 'public'
         AND p.proname IN (
           'subvault_bootstrap_super_admin',
           'subvault_admin_set_platform_role',
           'subvault_change_platform_role'
         )
       ORDER BY p.proname`
    );
    expect(fnPrivRes.rows).toHaveLength(3);
    for (const fn of fnPrivRes.rows) {
      expect(fn.app_exec, `App role must NOT have EXECUTE on ${fn.proname}`).toBe(false);
      expect(fn.pub_exec, `PUBLIC must NOT have EXECUTE on ${fn.proname}`).toBe(false);
    }

    // Verify app role does NOT have DELETE or table-level UPDATE on public.users
    const usersTablePrivs = await ctx.adminRuntime.pool.query<{ privilege_type: string }>(
      `SELECT privilege_type
       FROM information_schema.table_privileges
       WHERE grantee = 'subvault_app_test'
         AND table_schema = 'public'
         AND table_name = 'users'
       ORDER BY privilege_type`
    );
    expect(usersTablePrivs.rows.map((r) => r.privilege_type)).toEqual(['INSERT', 'SELECT']);

    // 1. Ordinary registration via app role succeeds and defaults platform_role = 'user'
    const [ordinaryUser] = await ctx.appRuntime.db
      .insert(users)
      .values({
        email: 'ordinary-app-user@subvault.test',
        passwordHash: '$argon2id$v=19$m=65536,t=3,p=1$ordinaryHash',
        fullName: 'Ordinary App User',
        emailVerifiedAt: new Date(),
      })
      .returning();
    expect(ordinaryUser?.platformRole).toBe('user');
    expect(ordinaryUser?.companyRole).toBe('member');

    // 2. Direct UPDATE of users.platform_role by app role fails with 42501 (even with session GUCs)
    let updateErr: unknown;
    try {
      await ctx.appRuntime.db.transaction(async (tx) => {
        await tx.execute(sql`SELECT set_config('app.allow_platform_role_change', 'true', true)`);
        await tx.execute(
          sql`UPDATE public.users SET platform_role = 'super_admin' WHERE id = ${ordinaryUser!.id}`
        );
      });
    } catch (err) {
      updateErr = err;
    }
    expect(getPgCode(updateErr)).toBe('42501');

    // 3. Direct INSERT specifying platform_role = 'super_admin' by app role fails with 42501
    let insertErr: unknown;
    try {
      await ctx.appRuntime.pool.query(
        `INSERT INTO public.users (email, password_hash, full_name, platform_role, email_verified_at)
         VALUES ('attacker@subvault.test', '$argon2id$fake', 'Attacker', 'super_admin', now())`
      );
    } catch (err) {
      insertErr = err;
    }
    expect(getPgCode(insertErr)).toBe('42501');

    // 4. App role attempting DELETE FROM public.users fails with 42501 (REGRESSION FIX 2)
    let appDeleteUserErr: unknown;
    try {
      await ctx.appRuntime.pool.query(`DELETE FROM public.users WHERE id = $1`, [ordinaryUser!.id]);
    } catch (err) {
      appDeleteUserErr = err;
    }
    expect(getPgCode(appDeleteUserErr)).toBe('42501');

    // 5. App role cannot call ANY platform-role function — including forged-session exploit on subvault_change_platform_role (REGRESSION FIX 1)
    const [realSa] = await ctx.adminRuntime.db
      .insert(users)
      .values({
        email: 'forged-target-sa@subvault.test',
        passwordHash: '$argon2id$sa',
        fullName: 'Real Super Admin',
        isActive: true,
        emailVerifiedAt: new Date(),
      })
      .returning();
    await ctx.adminRuntime.pool.query(
      `SELECT public.subvault_bootstrap_super_admin($1, 'Bootstrap for regression test')`,
      [realSa!.email]
    );

    // Original PoC 1: app role forges a freshly re-authenticated session for the Super Admin and tries calling subvault_change_platform_role
    const [forgedSess] = await ctx.appRuntime.db
      .insert(sessions)
      .values({
        userId: realSa!.id,
        refreshTokenHash: crypto.createHash('sha256').update('forged-poc1-session').digest('hex'),
        tokenFamilyId: crypto.randomUUID(),
        lastReauthAt: new Date(),
        expiresAt: new Date(Date.now() + 3600_000),
      })
      .returning();

    let forgedHandoverErr: unknown;
    try {
      await ctx.appRuntime.pool.query(
        `SELECT * FROM public.subvault_change_platform_role($1, $2, $3, 'super_admin', 'req_forged_poc1', 'exploit')`,
        [realSa!.id, forgedSess!.id, ordinaryUser!.id]
      );
    } catch (err) {
      forgedHandoverErr = err;
    }
    expect(getPgCode(forgedHandoverErr)).toBe('42501');

    let bootFnErr: unknown;
    try {
      await ctx.appRuntime.pool.query(
        `SELECT public.subvault_bootstrap_super_admin($1, 'unauthorized')`,
        [ordinaryUser!.email]
      );
    } catch (err) {
      bootFnErr = err;
    }
    expect(getPgCode(bootFnErr)).toBe('42501');

    let adminFnErr: unknown;
    try {
      await ctx.appRuntime.pool.query(
        `SELECT public.subvault_admin_set_platform_role($1, 'super_admin', 'unauthorized')`,
        [ordinaryUser!.email]
      );
    } catch (err) {
      adminFnErr = err;
    }
    expect(getPgCode(adminFnErr)).toBe('42501');

    // Confirm ordinaryUser remained 'user' and ordinary profile UPDATE still succeeds
    const [updatedProfile] = await ctx.appRuntime.db
      .update(users)
      .set({ fullName: 'Ordinary User Updated' })
      .where(eq(users.id, ordinaryUser!.id))
      .returning();
    expect(updatedProfile?.fullName).toBe('Ordinary User Updated');
    expect(updatedProfile?.platformRole).toBe('user');
  });

  it('REGRESSION FIX 2: verifies host-only bootstrap/recovery, blocks direct Super Admin deletion even with 2 SAs, and serializes concurrent demotions', async () => {
    const [unverifiedUser] = await ctx.adminRuntime.db
      .insert(users)
      .values({
        email: 'unverified-reg@subvault.test',
        passwordHash: '$argon2id$unverified',
        fullName: 'Unverified User',
        isActive: true,
        emailVerifiedAt: null,
      })
      .returning();

    const [inactiveUser] = await ctx.adminRuntime.db
      .insert(users)
      .values({
        email: 'inactive-reg@subvault.test',
        passwordHash: '$argon2id$inactive',
        fullName: 'Inactive User',
        isActive: false,
        emailVerifiedAt: new Date(),
      })
      .returning();

    const sa2Password = '$argon2id$v=19$m=65536,t=3,p=1$sa2PreservedHash';
    const [sa2] = await ctx.adminRuntime.db
      .insert(users)
      .values({
        email: 'sa2-reg@subvault.test',
        passwordHash: sa2Password,
        fullName: 'Super Admin Two',
        isActive: true,
        emailVerifiedAt: new Date(),
      })
      .returning();

    const [sa2Session] = await ctx.adminRuntime.db
      .insert(sessions)
      .values({
        userId: sa2!.id,
        refreshTokenHash: crypto.createHash('sha256').update('sa2-preserved-session').digest('hex'),
        tokenFamilyId: crypto.randomUUID(),
        expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
      })
      .returning();

    // 1. Bootstrap rejects unverified, inactive, and second-bootstrap attempts (since forged-target-sa is already active SA)
    for (const targetEmail of [unverifiedUser!.email, inactiveUser!.email, sa2!.email]) {
      let bootErr: unknown;
      try {
        await ctx.adminRuntime.pool.query(
          `SELECT public.subvault_bootstrap_super_admin($1, 'should reject')`,
          [targetEmail]
        );
      } catch (err) {
        bootErr = err;
      }
      expect(getPgCode(bootErr)).toBe('23514');
    }

    // Re-running bootstrap on existing SA is idempotent
    const [existingSa] = await ctx.adminRuntime.db
      .select()
      .from(users)
      .where(eq(users.email, 'forged-target-sa@subvault.test'));
    const repeatBoot = await ctx.adminRuntime.pool.query<{ subvault_bootstrap_super_admin: string }>(
      `SELECT public.subvault_bootstrap_super_admin($1, 'idempotent repeat')`,
      [existingSa!.email]
    );
    expect(repeatBoot.rows[0]?.subvault_bootstrap_super_admin).toBe(existingSa!.id);

    // 2. Host operator promotes sa2 via subvault_admin_set_platform_role (preserving password & session)
    let promoUnverifiedErr: unknown;
    try {
      await ctx.adminRuntime.pool.query(
        `SELECT public.subvault_admin_set_platform_role($1, 'super_admin', 'reject unverified')`,
        [unverifiedUser!.email]
      );
    } catch (err) {
      promoUnverifiedErr = err;
    }
    expect(getPgCode(promoUnverifiedErr)).toBe('23514');

    await ctx.adminRuntime.pool.query(
      `SELECT public.subvault_admin_set_platform_role($1, 'super_admin', 'Add second SA')`,
      [sa2!.email]
    );

    const [sa2After] = await ctx.adminRuntime.db.select().from(users).where(eq(users.id, sa2!.id));
    expect(sa2After?.platformRole).toBe('super_admin');
    expect(sa2After?.passwordHash).toBe(sa2Password);
    const [sa2SessAfter] = await ctx.adminRuntime.db
      .select()
      .from(sessions)
      .where(eq(sessions.id, sa2Session!.id));
    expect(sa2SessAfter?.revokedAt).toBeNull();

    // 3. Direct DELETE of sa2 (even as admin AND even while 2 Super Admins exist!) is BLOCKED with 23001 (must demote first)
    let directDeleteSa2Err: unknown;
    try {
      await ctx.adminRuntime.db.delete(users).where(eq(users.id, sa2!.id));
    } catch (err) {
      directDeleteSa2Err = err;
    }
    expect(getPgCode(directDeleteSa2Err)).toBe('23001');

    // Suspending an active Super Admin directly is also BLOCKED with 23514
    let suspendSa2Err: unknown;
    try {
      await ctx.appRuntime.db
        .update(users)
        .set({ isActive: false, suspendedAt: new Date() })
        .where(eq(users.id, sa2!.id));
    } catch (err) {
      suspendSa2Err = err;
    }
    expect(getPgCode(suspendSa2Err)).toBe('23514');

    // 4. Concurrent demotion race test: two separate DB connections simultaneously try to demote BOTH remaining Super Admins
    //    Advisory lock serializes them so exactly ONE succeeds and ONE fails with 23514.
    const c1 = await ctx.adminRuntime.pool.connect();
    const c2 = await ctx.adminRuntime.pool.connect();
    try {
      await c1.query('BEGIN');
      await c2.query('BEGIN');

      // c1 runs demotion of sa2 first (acquires pg_advisory_xact_lock 7382910456129385)
      await c1.query(
        `SELECT public.subvault_admin_set_platform_role($1, 'user', 'concurrent demote 1')`,
        [sa2!.email]
      );

      // c2 starts demotion of existingSa concurrently (blocks waiting on advisory lock until c1 commits)
      const c2Promise = c2
        .query(
          `SELECT public.subvault_admin_set_platform_role($1, 'user', 'concurrent demote 2')`,
          [existingSa!.email]
        )
        .then(() => ({ ok: true as const, code: undefined as string | undefined }))
        .catch((err) => ({ ok: false as const, code: getPgCode(err) }));

      // Commit c1 so c2 acquires the lock and observes only 1 remaining Super Admin
      await c1.query('COMMIT');
      const c2Result = await c2Promise;
      await c2.query('ROLLBACK');

      expect(c2Result.ok).toBe(false);
      expect(c2Result.code).toBe('23514');

      // Verify exactly 1 active verified Super Admin survived
      const surviving = await ctx.adminRuntime.db
        .select()
        .from(users)
        .where(and(eq(users.platformRole, 'super_admin'), eq(users.isActive, true)));
      expect(surviving).toHaveLength(1);
      expect(surviving[0]?.id).toBe(existingSa!.id);
    } finally {
      c1.release();
      c2.release();
    }

    // Verify audit logs recorded bootstrap, CLI promote, and CLI demote under platform audit context
    const platformAudits = await withPlatformAuditTx(ctx.appRuntime.db, (tx) =>
      tx.select().from(auditLogs)
    );
    const actions = platformAudits.map((a) => a.action);
    expect(actions).toContain('platform.super_admin_bootstrapped');
    expect(actions).toContain('platform.super_admin_promoted_cli');
    expect(actions).toContain('platform.super_admin_demoted_cli');
  });

  it('REGRESSION FIXES 3 & 4: blocks user org reassignment with lingering memberships, allows clean transfer, and isolates global vs org vs platform audit_logs RLS', async () => {
    const [creator] = await ctx.adminRuntime.db
      .insert(users)
      .values({
        email: 'org-creator-reg@subvault.test',
        passwordHash: '$argon2id$creator',
        fullName: 'Org Creator',
        emailVerifiedAt: new Date(),
      })
      .returning();

    const [orgA] = await ctx.adminRuntime.db
      .insert(organizations)
      .values({
        name: 'Company Alpha',
        slug: 'company-alpha-reg',
        status: 'active',
        createdBy: creator!.id,
      })
      .returning();

    const [orgB] = await ctx.adminRuntime.db
      .insert(organizations)
      .values({
        name: 'Company Beta',
        slug: 'company-beta-reg',
        status: 'active',
        createdBy: creator!.id,
      })
      .returning();

    const [userA] = await ctx.adminRuntime.db
      .insert(users)
      .values({
        email: 'user-alpha-reg@subvault.test',
        passwordHash: '$argon2id$alpha',
        fullName: 'Alpha User',
        organizationId: orgA!.id,
        companyRole: 'member',
        emailVerifiedAt: new Date(),
      })
      .returning();

    const [wsA] = await ctx.adminRuntime.db
      .insert(workspaces)
      .values({
        organizationId: orgA!.id,
        name: 'Alpha Prod',
        slug: 'alpha-prod-reg',
        type: 'company',
        createdBy: creator!.id,
      })
      .returning();

    const [wsB] = await ctx.adminRuntime.db
      .insert(workspaces)
      .values({
        organizationId: orgB!.id,
        name: 'Beta Prod',
        slug: 'beta-prod-reg',
        type: 'company',
        createdBy: creator!.id,
      })
      .returning();

    // 1. Same-company membership with 'editor' role succeeds
    await ctx.appRuntime.db.insert(workspaceMembers).values({
      workspaceId: wsA!.id,
      userId: userA!.id,
      role: 'editor',
    });

    // 2. Cross-company membership insert (Alpha user -> Beta workspace) is rejected (23514)
    let crossOrgMemberErr: unknown;
    try {
      await ctx.appRuntime.db.insert(workspaceMembers).values({
        workspaceId: wsB!.id,
        userId: userA!.id,
        role: 'viewer',
      });
    } catch (err) {
      crossOrgMemberErr = err;
    }
    expect(getPgCode(crossOrgMemberErr)).toBe('23514');

    // 3. Reassigning Alpha workspace to Beta org while Alpha user is a member is rejected (23514)
    let reassignWsErr: unknown;
    try {
      await ctx.appRuntime.db
        .update(workspaces)
        .set({ organizationId: orgB!.id })
        .where(eq(workspaces.id, wsA!.id));
    } catch (err) {
      reassignWsErr = err;
    }
    expect(getPgCode(reassignWsErr)).toBe('23514');

    // 4. REGRESSION FIX 3: Reassigning userA from Org A to Org B while userA still holds Org A workspace membership is BLOCKED (23514)
    let reassignUserErr: unknown;
    try {
      await ctx.appRuntime.db
        .update(users)
        .set({ organizationId: orgB!.id })
        .where(eq(users.id, userA!.id));
    } catch (err) {
      reassignUserErr = err;
    }
    expect(getPgCode(reassignUserErr)).toBe('23514');

    // Legitimate transfer: remove Org A membership first, then reassign userA to Org B -> succeeds
    await ctx.appRuntime.db
      .delete(workspaceMembers)
      .where(and(eq(workspaceMembers.workspaceId, wsA!.id), eq(workspaceMembers.userId, userA!.id)));

    const [transferredUser] = await ctx.appRuntime.db
      .update(users)
      .set({ organizationId: orgB!.id })
      .where(eq(users.id, userA!.id))
      .returning();
    expect(transferredUser?.organizationId).toBe(orgB!.id);

    // 5. REGRESSION FIX 4: Strict audit_logs RLS separation (global vs org vs workspace vs platform)
    // Insert Org A audit row under Org A context
    await withOrganizationAuditTx(ctx.appRuntime.db, orgA!.id, (tx) =>
      tx.insert(auditLogs).values({
        workspaceId: null,
        organizationId: orgA!.id,
        actorUserId: creator!.id,
        action: 'company.alpha_secret_event',
        entityType: 'organization',
        entityId: orgA!.id,
        requestId: 'req_org_a_isolated',
      })
    );

    // Insert truly global (non-company, non-workspace) audit row under global context
    await withGlobalAuditTx(ctx.appRuntime.db, (tx) =>
      tx.insert(auditLogs).values({
        workspaceId: null,
        organizationId: null,
        actorUserId: creator!.id,
        action: 'auth.global_event',
        entityType: 'user',
        entityId: creator!.id,
        requestId: 'req_global_only',
      })
    );

    // Global audit context MUST NOT see Org A's company-scoped audit row!
    const globalVisible = await withGlobalAuditTx(ctx.appRuntime.db, (tx) =>
      tx.select().from(auditLogs)
    );
    expect(globalVisible.some((r) => r.requestId === 'req_global_only')).toBe(true);
    expect(globalVisible.some((r) => r.requestId === 'req_org_a_isolated')).toBe(false);

    // Global audit context MUST NOT be able to write a company-scoped audit row (42501)!
    let globalWriteOrgErr: unknown;
    try {
      await withGlobalAuditTx(ctx.appRuntime.db, (tx) =>
        tx.insert(auditLogs).values({
          workspaceId: null,
          organizationId: orgA!.id,
          actorUserId: creator!.id,
          action: 'company.forged_from_global',
          entityType: 'organization',
          requestId: 'req_forged_global_org',
        })
      );
    } catch (err) {
      globalWriteOrgErr = err;
    }
    expect(getPgCode(globalWriteOrgErr)).toBe('42501');

    // Org A context sees ONLY Org A's audit row (not Org B, not global)
    const orgALogs = await withOrganizationAuditTx(ctx.appRuntime.db, orgA!.id, (tx) =>
      tx.select().from(auditLogs)
    );
    expect(orgALogs).toHaveLength(1);
    expect(orgALogs[0]?.requestId).toBe('req_org_a_isolated');

    // Org B context sees 0 rows and CANNOT write an Org A audit row (42501)
    const orgBLogs = await withOrganizationAuditTx(ctx.appRuntime.db, orgB!.id, (tx) =>
      tx.select().from(auditLogs)
    );
    expect(orgBLogs).toHaveLength(0);

    let crossOrgAuditWriteErr: unknown;
    try {
      await withOrganizationAuditTx(ctx.appRuntime.db, orgB!.id, (tx) =>
        tx.insert(auditLogs).values({
          workspaceId: null,
          organizationId: orgA!.id,
          actorUserId: creator!.id,
          action: 'company.cross_tenant_write',
          entityType: 'organization',
          requestId: 'req_cross_org_audit',
        })
      );
    } catch (err) {
      crossOrgAuditWriteErr = err;
    }
    expect(getPgCode(crossOrgAuditWriteErr)).toBe('42501');

    // Workspace A context sees 0 company-only or global rows
    const wsALogs = await withWorkspaceTx(ctx.appRuntime.db, wsA!.id, (tx) =>
      tx.select().from(auditLogs)
    );
    expect(wsALogs).toHaveLength(0);

    // Explicit Platform Audit context can read both global and org-scoped audit rows
    const platformVisible = await withPlatformAuditTx(ctx.appRuntime.db, (tx) =>
      tx.select().from(auditLogs)
    );
    expect(platformVisible.some((r) => r.requestId === 'req_org_a_isolated')).toBe(true);
    expect(platformVisible.some((r) => r.requestId === 'req_global_only')).toBe(true);
  });
});
