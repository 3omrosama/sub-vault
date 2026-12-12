import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sql } from 'drizzle-orm';
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { Pool, type PoolClient, type PoolConfig } from 'pg';
import * as schema from './schema/index.js';

export type SubVaultDb = NodePgDatabase<typeof schema>;

export interface DbRuntime {
  pool: Pool;
  db: SubVaultDb;
}

export interface AppRoleBootstrapConfig {
  roleName: string;
  password: string;
}

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const PG_IDENTIFIER_REGEX = /^[a-z_][a-z0-9_]{0,62}$/;

/** Deterministic 64-bit advisory lock ID for SubVault schema migrations. */
const MIGRATION_LOCK_KEY = '7382910456129384';

export function createDbRuntime(connectionString: string, options?: Partial<PoolConfig>): DbRuntime {
  const pool = new Pool({
    connectionString,
    max: options?.max ?? Number(process.env.DB_POOL_MAX ?? 20),
    idleTimeoutMillis: options?.idleTimeoutMillis ?? Number(process.env.DB_IDLE_TIMEOUT_MS ?? 30000),
    connectionTimeoutMillis:
      options?.connectionTimeoutMillis ?? Number(process.env.DB_CONNECTION_TIMEOUT_MS ?? 5000),
    ...options,
  });

  const db = drizzle(pool, { schema });
  return { pool, db };
}

/**
 * Executes a callback inside a PostgreSQL transaction with fail-closed RLS workspace context set
 * via parameterized `set_config(..., true)` (transaction-local).
 */
export async function withWorkspaceTx<T>(
  db: SubVaultDb,
  workspaceId: string,
  fn: (tx: Parameters<Parameters<SubVaultDb['transaction']>[0]>[0]) => Promise<T>
): Promise<T> {
  if (!UUID_REGEX.test(workspaceId)) {
    throw new Error('Invalid workspaceId UUID provided to withWorkspaceTx.');
  }

  return db.transaction(async (tx) => {
    await tx.execute(sql`SELECT set_config('app.current_workspace_id', ${workspaceId}, true)`);
    return fn(tx);
  });
}

/**
 * Executes a callback inside a PostgreSQL transaction explicitly allowing global (workspace_id IS NULL)
 * audit log writes (e.g., pre-workspace authentication events).
 */
export async function withGlobalAuditTx<T>(
  db: SubVaultDb,
  fn: (tx: Parameters<Parameters<SubVaultDb['transaction']>[0]>[0]) => Promise<T>
): Promise<T> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`SELECT set_config('app.allow_global_audit', 'true', true)`);
    return fn(tx);
  });
}

/**
 * Executes a callback inside a PostgreSQL transaction scoped to a specific organization's audit logs.
 */
export async function withOrganizationAuditTx<T>(
  db: SubVaultDb,
  organizationId: string,
  fn: (tx: Parameters<Parameters<SubVaultDb['transaction']>[0]>[0]) => Promise<T>
): Promise<T> {
  if (!UUID_REGEX.test(organizationId)) {
    throw new Error('Invalid organizationId UUID provided to withOrganizationAuditTx.');
  }

  return db.transaction(async (tx) => {
    await tx.execute(sql`SELECT set_config('app.current_organization_id', ${organizationId}, true)`);
    return fn(tx);
  });
}

/**
 * Executes a callback inside a PostgreSQL transaction explicitly authorized for platform-wide
 * audit log reads/writes (must ONLY be invoked from verified Super Administrator routes or host CLIs).
 */
export async function withPlatformAuditTx<T>(
  db: SubVaultDb,
  fn: (tx: Parameters<Parameters<SubVaultDb['transaction']>[0]>[0]) => Promise<T>
): Promise<T> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`SELECT set_config('app.allow_platform_audit', 'true', true)`);
    return fn(tx);
  });
}

export async function checkDbHealth(pool: Pool): Promise<{ ok: boolean; latencyMs: number }> {
  const started = Date.now();
  try {
    await pool.query('SELECT 1');
    return { ok: true, latencyMs: Date.now() - started };
  } catch {
    return { ok: false, latencyMs: Date.now() - started };
  }
}

export function getMigrationsFolder(): string {
  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(currentDir, 'migrations');
}

/**
 * Applies least-privilege schema, table, column, and function grants to the non-superuser
 * application role. Explicitly excludes `public.users.platform_role` from INSERT/UPDATE grants
 * and restricts host-only Super Administrator bootstrap/recovery functions to the DB owner.
 */
export async function applyAppRolePrivileges(
  client: PoolClient,
  roleName: string
): Promise<void> {
  if (!PG_IDENTIFIER_REGEX.test(roleName)) {
    throw new Error(`Invalid PostgreSQL role identifier: ${roleName}`);
  }

  const roleIdent = `"${roleName}"`;

  await client.query(`GRANT USAGE ON SCHEMA public TO ${roleIdent}`);
  await client.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${roleIdent}`);
  await client.query(`GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO ${roleIdent}`);
  await client.query(
    `ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO ${roleIdent}`
  );
  await client.query(
    `ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO ${roleIdent}`
  );

  // Enforce column-level UPDATE privilege boundary and revoke DELETE on public.users
  // (INSERT remains permitted so Drizzle default-column INSERTs succeed; trg_users_protect_platform_role blocks non-'user' INSERTs.)
  const usersColsRes = await client.query<{ column_name: string }>(
    `SELECT column_name
     FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = 'users'
     ORDER BY ordinal_position`
  );
  const userCols = usersColsRes.rows.map((row) => row.column_name);
  if (userCols.includes('platform_role')) {
    const updateCols = userCols
      .filter((col) => col !== 'id' && col !== 'platform_role' && col !== 'created_at')
      .map((col) => `"${col.replace(/"/g, '""')}"`)
      .join(', ');

    await client.query(`REVOKE UPDATE, DELETE ON TABLE public.users FROM ${roleIdent}`);
    await client.query(`GRANT SELECT, INSERT ON TABLE public.users TO ${roleIdent}`);
    if (updateCols) {
      await client.query(`GRANT UPDATE (${updateCols}) ON TABLE public.users TO ${roleIdent}`);
    }
  }

  // Enforce strict function-level privilege boundary: app role has ZERO EXECUTE privileges on platform role functions
  const fnRes = await client.query<{ proname: string }>(
    `SELECT p.proname
     FROM pg_catalog.pg_proc p
     JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname = 'public'
       AND p.proname IN (
         'subvault_bootstrap_super_admin',
         'subvault_admin_set_platform_role',
         'subvault_change_platform_role'
       )`
  );
  const presentFns = new Set(fnRes.rows.map((r) => r.proname));
  if (presentFns.has('subvault_bootstrap_super_admin')) {
    await client.query(
      `REVOKE ALL ON FUNCTION public.subvault_bootstrap_super_admin(public.citext, text) FROM PUBLIC, ${roleIdent}`
    );
  }
  if (presentFns.has('subvault_admin_set_platform_role')) {
    await client.query(
      `REVOKE ALL ON FUNCTION public.subvault_admin_set_platform_role(public.citext, varchar, text) FROM PUBLIC, ${roleIdent}`
    );
  }
  if (presentFns.has('subvault_change_platform_role')) {
    await client.query(
      `REVOKE ALL ON FUNCTION public.subvault_change_platform_role(uuid, uuid, uuid, varchar, varchar, text) FROM PUBLIC, ${roleIdent}`
    );
  }

  // Restrict system_settings to prevent app role from deleting or mutating installation lock directly
  const sysSettingsExists = await client.query<{ exists: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM information_schema.tables
       WHERE table_schema = 'public' AND table_name = 'system_settings'
     ) AS exists`
  );
  if (sysSettingsExists.rows[0]?.exists) {
    await client.query(`REVOKE INSERT, UPDATE, DELETE ON TABLE public.system_settings FROM ${roleIdent}`);
    await client.query(`GRANT SELECT ON TABLE public.system_settings TO ${roleIdent}`);
    await client.query(
      `GRANT UPDATE (public_registration_enabled, updated_by_user_id, updated_at) ON TABLE public.system_settings TO ${roleIdent}`
    );
  }

  // Restrict user_invitations: invitations are revoked via revoked_at, never hard-deleted
  const userInvitesExists = await client.query<{ exists: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM information_schema.tables
       WHERE table_schema = 'public' AND table_name = 'user_invitations'
     ) AS exists`
  );
  if (userInvitesExists.rows[0]?.exists) {
    await client.query(`REVOKE DELETE ON TABLE public.user_invitations FROM ${roleIdent}`);
    await client.query(`GRANT SELECT, INSERT, UPDATE ON TABLE public.user_invitations TO ${roleIdent}`);
  }

  // Grant narrowly scoped EXECUTE on subvault_internal onboarding/admin routines when schema exists
  const internalSchemaExists = await client.query<{ exists: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM information_schema.schemata
       WHERE schema_name = 'subvault_internal'
     ) AS exists`
  );
  if (internalSchemaExists.rows[0]?.exists) {
    await client.query(`REVOKE ALL ON SCHEMA subvault_internal FROM PUBLIC`);
    await client.query(`GRANT USAGE ON SCHEMA subvault_internal TO ${roleIdent}`);

    const internalFns = await client.query<{ proname: string }>(
      `SELECT p.proname
       FROM pg_catalog.pg_proc p
       JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = 'subvault_internal'`
    );
    const presentInternal = new Set(internalFns.rows.map((r) => r.proname));
    if (presentInternal.has('complete_first_installation')) {
      await client.query(
        `GRANT EXECUTE ON FUNCTION subvault_internal.complete_first_installation(public.citext, text, varchar, varchar, varchar, varchar) TO ${roleIdent}`
      );
    }
    if (presentInternal.has('admin_set_user_platform_role')) {
      await client.query(
        `GRANT EXECUTE ON FUNCTION subvault_internal.admin_set_user_platform_role(uuid, uuid, uuid, varchar, varchar, text) TO ${roleIdent}`
      );
    }
    if (presentInternal.has('accept_user_invitation')) {
      await client.query(
        `GRANT EXECUTE ON FUNCTION subvault_internal.accept_user_invitation(char, varchar, text, varchar, varchar, varchar) TO ${roleIdent}`
      );
    }
  }
}

/**
 * Idempotently creates or updates the least-privilege non-superuser PostgreSQL application role
 * (`NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS`) and grants table/column/sequence permissions
 * so Row-Level Security and platform_role column isolation are enforced automatically in production.
 */
export async function bootstrapAppRole(
  client: PoolClient,
  config: AppRoleBootstrapConfig
): Promise<void> {
  if (!PG_IDENTIFIER_REGEX.test(config.roleName)) {
    throw new Error(`Invalid PostgreSQL role identifier: ${config.roleName}`);
  }
  if (!config.password || config.password.length < 12) {
    throw new Error('Application role password must be at least 12 characters.');
  }

  const escapedPass = config.password.replace(/'/g, "''");
  const roleIdent = `"${config.roleName}"`;

  const existing = await client.query<{ exists: number }>(
    'SELECT 1 AS exists FROM pg_roles WHERE rolname = $1',
    [config.roleName]
  );

  if (existing.rowCount === 0) {
    await client.query(
      `CREATE ROLE ${roleIdent} WITH LOGIN PASSWORD '${escapedPass}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS`
    );
  } else {
    await client.query(
      `ALTER ROLE ${roleIdent} WITH LOGIN PASSWORD '${escapedPass}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS`
    );
  }

  const dbNameRes = await client.query<{ db_name: string }>('SELECT current_database() AS db_name');
  const dbName = dbNameRes.rows[0]?.db_name;
  if (dbName) {
    const escapedDbIdent = `"${dbName.replace(/"/g, '""')}"`;
    await client.query(`GRANT CONNECT ON DATABASE ${escapedDbIdent} TO ${roleIdent}`);
  }

  await applyAppRolePrivileges(client, config.roleName);
}

/**
 * Runs Drizzle Kit SQL migrations (and optional least-privilege application role bootstrap)
 * safely under a PostgreSQL session advisory lock so concurrent container startups never race.
 */
export async function runMigrationsWithLock(
  connectionString: string,
  appRole?: AppRoleBootstrapConfig
): Promise<void> {
  const { pool, db } = createDbRuntime(connectionString, { max: 2 });
  const lockClient = await pool.connect();
  try {
    await lockClient.query('SELECT pg_advisory_lock($1::bigint)', [MIGRATION_LOCK_KEY]);
    await migrate(db, { migrationsFolder: getMigrationsFolder() });
    if (appRole) {
      await bootstrapAppRole(lockClient, appRole);
    }
  } finally {
    try {
      await lockClient.query('SELECT pg_advisory_unlock($1::bigint)', [MIGRATION_LOCK_KEY]);
    } catch {
      // Connection closing will also release any held session advisory lock
    }
    lockClient.release();
    await pool.end();
  }
}
