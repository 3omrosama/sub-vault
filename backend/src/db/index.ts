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
 * Idempotently creates or updates the least-privilege non-superuser PostgreSQL application role
 * (`NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS`) and grants table/sequence DML permissions
 * so Row-Level Security is enforced automatically in production with zero manual DB setup.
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

  await client.query(`GRANT USAGE ON SCHEMA public TO ${roleIdent}`);
  await client.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${roleIdent}`);
  await client.query(`GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO ${roleIdent}`);
  await client.query(
    `ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO ${roleIdent}`
  );
  await client.query(
    `ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO ${roleIdent}`
  );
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
