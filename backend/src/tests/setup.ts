import crypto from 'node:crypto';
import { Pool } from 'pg';
import {
  applyAppRolePrivileges,
  createDbRuntime,
  runMigrationsWithLock,
  type DbRuntime,
} from '../db/index.js';

export interface TestDbContext {
  adminUrl: string;
  appUrl: string;
  adminRuntime: DbRuntime;
  appRuntime: DbRuntime;
}

const TEST_DB_NAME = 'subvault_phase1_test';
const APP_ROLE_NAME = 'subvault_app_test';

export function getAdminMaintenanceUrl(): string {
  const url = process.env.TEST_PG_ADMIN_URL || process.env.MIGRATION_DATABASE_URL;
  if (!url) {
    throw new Error(
      'TEST_PG_ADMIN_URL (or MIGRATION_DATABASE_URL) must be set to run PostgreSQL 16 integration tests.'
    );
  }
  return url;
}

export function buildDbUrl(baseUrl: string, dbName: string, user?: string, password?: string): string {
  const parsed = new URL(baseUrl);
  parsed.pathname = `/${dbName}`;
  if (user) parsed.username = user;
  if (password) parsed.password = password;
  return parsed.toString();
}

/**
 * Recreates an isolated PostgreSQL 16 test database, applies all Drizzle SQL migrations,
 * and configures a non-superuser application role (`subvault_app_test`) with an ephemeral
 * runtime password so PostgreSQL RLS is genuinely enforced during integration tests.
 */
export async function bootstrapTestDatabase(): Promise<TestDbContext> {
  const maintenanceUrl = getAdminMaintenanceUrl();
  const ephemeralAppPass = crypto.randomBytes(24).toString('hex');
  const maintPool = new Pool({ connectionString: maintenanceUrl, max: 2 });

  try {
    // Terminate any lingering connections to the test DB and recreate it cleanly
    await maintPool.query(
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
      [TEST_DB_NAME]
    );
    await maintPool.query(`DROP DATABASE IF EXISTS "${TEST_DB_NAME}"`);
    await maintPool.query(`CREATE DATABASE "${TEST_DB_NAME}" ENCODING 'UTF8'`);

    // Create or rotate non-superuser, non-bypassrls application role for genuine RLS verification
    const roleCheck = await maintPool.query(`SELECT 1 FROM pg_roles WHERE rolname = $1`, [
      APP_ROLE_NAME,
    ]);
    if (roleCheck.rowCount === 0) {
      await maintPool.query(
        `CREATE ROLE "${APP_ROLE_NAME}" LOGIN PASSWORD '${ephemeralAppPass}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS`
      );
    } else {
      await maintPool.query(
        `ALTER ROLE "${APP_ROLE_NAME}" WITH LOGIN PASSWORD '${ephemeralAppPass}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS`
      );
    }
  } finally {
    await maintPool.end();
  }

  const adminUrl = buildDbUrl(maintenanceUrl, TEST_DB_NAME);
  const appUrl = buildDbUrl(maintenanceUrl, TEST_DB_NAME, APP_ROLE_NAME, ephemeralAppPass);

  // Apply real Drizzle SQL migrations via advisory-locked runner
  await runMigrationsWithLock(adminUrl);

  // Grant least-privilege schema/table/column/function rights matching production subvault_app
  const grantPool = new Pool({ connectionString: adminUrl, max: 2 });
  const grantClient = await grantPool.connect();
  try {
    await applyAppRolePrivileges(grantClient, APP_ROLE_NAME);
  } finally {
    grantClient.release();
    await grantPool.end();
  }

  const adminRuntime = createDbRuntime(adminUrl, { max: 5 });
  const appRuntime = createDbRuntime(appUrl, { max: 5 });

  return { adminUrl, appUrl, adminRuntime, appRuntime };
}

export async function teardownTestDatabase(ctx: TestDbContext): Promise<void> {
  await ctx.appRuntime.pool.end();
  await ctx.adminRuntime.pool.end();
}

/**
 * Test-only helper for legacy Phase 2–4 integration suites that exercise
 * self-registration directly against a freshly migrated database.
 * Production defaults remain installation_completed=false and public_registration_enabled=false.
 */
export async function enablePublicRegistrationForTest(ctx: TestDbContext): Promise<void> {
  await ctx.adminRuntime.pool.query(
    `UPDATE public.system_settings
     SET installation_completed = true,
         installation_completed_at = COALESCE(installation_completed_at, now()),
         public_registration_enabled = true
     WHERE id = 1`
  );
}
