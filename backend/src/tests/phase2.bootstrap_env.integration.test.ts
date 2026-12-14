import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Pool } from 'pg';
import { afterAll, describe, expect, it } from 'vitest';
import YAML from 'yaml';
import { loadEnv } from '../config/env.js';
import { createDbRuntime, runMigrationsWithLock } from '../db/index.js';
import { providers } from '../db/schema/index.js';
import { buildDbUrl, getAdminMaintenanceUrl } from './setup.js';

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

function getPgCode(err: unknown): string | undefined {
  if (!err || typeof err !== 'object') return undefined;
  const direct = (err as { code?: unknown }).code;
  if (typeof direct === 'string') return direct;
  const cause = (err as { cause?: { code?: unknown } }).cause;
  if (cause && typeof cause.code === 'string') return cause.code;
  return undefined;
}

describe('Phase 2 — Docker Secrets (*_FILE), Production DB Role Bootstrap & Compose Profiles', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'subvault-secrets-test-'));
  const bootDbName = 'subvault_phase2_boot_test';
  const bootRoleName = 'subvault_boot_app_test';
  let activeBootRun: Promise<void> | null = null;

  async function dropBootDatabaseAndRole(
    maintUrl: string,
    options: { dropRole: boolean }
  ): Promise<void> {
    const maxAttempts = 10;
    const pollIntervalMs = 50;
    const maxWaitPerAttemptMs = 500;
    const maint = new Pool({ connectionString: maintUrl, max: 2 });

    try {
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        // Strictly scoped to bootDbName; never terminates connections to any other database.
        await maint.query(
          `SELECT pg_terminate_backend(pid)
           FROM pg_stat_activity
           WHERE datname = $1 AND pid <> pg_backend_pid()`,
          [bootDbName]
        );

        const deadline = Date.now() + maxWaitPerAttemptMs;
        let activeCount = 0;
        while (true) {
          const res = await maint.query<{ cnt: string }>(
            `SELECT count(*)::text AS cnt
             FROM pg_stat_activity
             WHERE datname = $1 AND pid <> pg_backend_pid()`,
            [bootDbName]
          );
          activeCount = Number(res.rows[0]?.cnt ?? '0');
          if (activeCount === 0 || Date.now() >= deadline) {
            break;
          }
          await sleep(pollIntervalMs);
        }

        try {
          await maint.query(`DROP DATABASE IF EXISTS "${bootDbName}"`);
          break;
        } catch (err) {
          const code = getPgCode(err);
          if (code === '55006' && attempt < maxAttempts) {
            await sleep(Math.min(100 * attempt, 500));
            continue;
          }
          const message = err instanceof Error ? err.message : String(err);
          throw new Error(
            `Failed to drop isolated test database "${bootDbName}" after ${attempt}/${maxAttempts} attempts (active sessions: ${activeCount}, code: ${code ?? 'unknown'}): ${message}`
          );
        }
      }

      if (options.dropRole) {
        await maint.query(`DROP ROLE IF EXISTS "${bootRoleName}"`);
      }
    } finally {
      await maint.end();
    }
  }

  afterAll(async () => {
    try {
      // If the bootstrap test timed out mid-flight, wait for its pools to drain before terminating/dropping.
      if (activeBootRun) {
        await activeBootRun.catch(() => undefined);
      }
      if (process.env.TEST_PG_ADMIN_URL || process.env.MIGRATION_DATABASE_URL) {
        await dropBootDatabaseAndRole(getAdminMaintenanceUrl(), { dropRole: true });
      }
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  }, 30_000);

  it('loads Docker Secret *_FILE credentials cleanly and rejects missing/empty secret files or insecure prod config', () => {
    const dbPassFile = path.join(tempDir, 'db_app_password');
    const jwtFile = path.join(tempDir, 'jwt_secret');
    const cookieFile = path.join(tempDir, 'cookie_secret');
    const vaultKekFile = path.join(tempDir, 'vault_kek');

    fs.writeFileSync(dbPassFile, 'super_strong_db_pass_2026\n', 'utf8');
    fs.writeFileSync(jwtFile, `${'a'.repeat(48)}\n`, 'utf8');
    fs.writeFileSync(cookieFile, `${'b'.repeat(48)}\n`, 'utf8');
    fs.writeFileSync(vaultKekFile, `${'c'.repeat(64)}\n`, 'utf8');

    const env = loadEnv({
      NODE_ENV: 'production',
      CORS_ORIGIN: 'https://subvault.example.com',
      PUBLIC_APP_URL: 'https://subvault.example.com/',
      DB_HOST: 'postgres',
      DB_PORT: '5432',
      DB_NAME: 'subvault',
      DB_APP_USER: 'subvault_app',
      DB_APP_PASSWORD_FILE: dbPassFile,
      JWT_SECRET_FILE: jwtFile,
      COOKIE_SECRET_FILE: cookieFile,
      VAULT_KEK_FILE: vaultKekFile,
    });

    expect(env.DATABASE_URL).toBe(
      'postgresql://subvault_app:super_strong_db_pass_2026@postgres:5432/subvault'
    );
    expect(env.JWT_SECRET).toBe('a'.repeat(48));
    expect(env.COOKIE_SECRET).toBe('b'.repeat(48));
    expect(env.VAULT_KEK).toBe('c'.repeat(64));
    expect(env.PUBLIC_APP_URL).toBe('https://subvault.example.com');
    expect(env.COOKIE_SECURE).toBe(true);

    // Production refuses to start when PUBLIC_APP_URL is omitted
    expect(() =>
      loadEnv({
        NODE_ENV: 'production',
        CORS_ORIGIN: 'https://subvault.example.com',
        DATABASE_URL: 'postgresql://u:p@postgres:5432/subvault',
        JWT_SECRET_FILE: jwtFile,
        COOKIE_SECRET_FILE: cookieFile,
        VAULT_KEK_FILE: vaultKekFile,
      })
    ).toThrow(/PUBLIC_APP_URL is required/);

    // Staging also refuses to start when PUBLIC_APP_URL is omitted
    expect(() =>
      loadEnv({
        NODE_ENV: 'staging',
        CORS_ORIGIN: 'https://staging.subvault.example.com',
        DATABASE_URL: 'postgresql://u:p@postgres:5432/subvault',
        JWT_SECRET_FILE: jwtFile,
        COOKIE_SECRET_FILE: cookieFile,
        VAULT_KEK_FILE: vaultKekFile,
      })
    ).toThrow(/PUBLIC_APP_URL is required/);

    // Invalid PUBLIC_APP_URL (embedded credentials or unsupported protocol) fails loudly
    expect(() =>
      loadEnv({
        NODE_ENV: 'production',
        CORS_ORIGIN: 'https://subvault.example.com',
        PUBLIC_APP_URL: 'https://user:pass@subvault.example.com',
        DATABASE_URL: 'postgresql://u:p@postgres:5432/subvault',
        JWT_SECRET_FILE: jwtFile,
        COOKIE_SECRET_FILE: cookieFile,
        VAULT_KEK_FILE: vaultKekFile,
      })
    ).toThrow(/embedded credentials/);

    expect(() =>
      loadEnv({
        NODE_ENV: 'production',
        CORS_ORIGIN: 'https://subvault.example.com',
        PUBLIC_APP_URL: 'javascript:alert(1)',
        DATABASE_URL: 'postgresql://u:p@postgres:5432/subvault',
        JWT_SECRET_FILE: jwtFile,
        COOKIE_SECRET_FILE: cookieFile,
        VAULT_KEK_FILE: vaultKekFile,
      })
    ).toThrow(/http:\/\/ or https:\/\//);

    // Production refuses to start when VAULT_KEK / VAULT_KEK_FILE is omitted (no COOKIE_SECRET fallback)
    expect(() =>
      loadEnv({
        NODE_ENV: 'production',
        CORS_ORIGIN: 'https://subvault.example.com',
        PUBLIC_APP_URL: 'https://subvault.example.com',
        DATABASE_URL: 'postgresql://u:p@postgres:5432/subvault',
        JWT_SECRET_FILE: jwtFile,
        COOKIE_SECRET_FILE: cookieFile,
      })
    ).toThrow(/VAULT_KEK/);

    // Staging also refuses to start when VAULT_KEK / VAULT_KEK_FILE is omitted
    expect(() =>
      loadEnv({
        NODE_ENV: 'staging',
        CORS_ORIGIN: 'https://staging.subvault.example.com',
        PUBLIC_APP_URL: 'https://staging.subvault.example.com',
        DATABASE_URL: 'postgresql://u:p@postgres:5432/subvault',
        JWT_SECRET_FILE: jwtFile,
        COOKIE_SECRET_FILE: cookieFile,
      })
    ).toThrow(/VAULT_KEK/);

    // Missing secret file fails loudly
    expect(() =>
      loadEnv({
        NODE_ENV: 'production',
        CORS_ORIGIN: 'https://subvault.example.com',
        PUBLIC_APP_URL: 'https://subvault.example.com',
        DATABASE_URL: 'postgresql://u:p@postgres:5432/subvault',
        JWT_SECRET_FILE: path.join(tempDir, 'does_not_exist'),
        COOKIE_SECRET_FILE: cookieFile,
        VAULT_KEK_FILE: vaultKekFile,
      })
    ).toThrow(/does not exist/);

    // Insecure COOKIE_SECURE=false in production fails loudly (both with HTTPS CORS_ORIGIN and with empty CORS_ORIGIN + HTTPS PUBLIC_APP_URL)
    expect(() =>
      loadEnv({
        NODE_ENV: 'production',
        CORS_ORIGIN: 'https://subvault.example.com',
        PUBLIC_APP_URL: 'https://subvault.example.com',
        DATABASE_URL: 'postgresql://u:p@postgres:5432/subvault',
        JWT_SECRET_FILE: jwtFile,
        COOKIE_SECRET_FILE: cookieFile,
        VAULT_KEK_FILE: vaultKekFile,
        COOKIE_SECURE: 'false',
      })
    ).toThrow(/COOKIE_SECURE must be true/);

    expect(() =>
      loadEnv({
        NODE_ENV: 'production',
        CORS_ORIGIN: '',
        PUBLIC_APP_URL: 'https://subvault.example.com',
        DATABASE_URL: 'postgresql://u:p@postgres:5432/subvault',
        JWT_SECRET_FILE: jwtFile,
        COOKIE_SECRET_FILE: cookieFile,
        VAULT_KEK_FILE: vaultKekFile,
        COOKIE_SECURE: 'false',
      })
    ).toThrow(/COOKIE_SECURE must be true/);

    expect(() =>
      loadEnv({
        NODE_ENV: 'staging',
        CORS_ORIGIN: '',
        PUBLIC_APP_URL: 'https://staging.subvault.example.com',
        DATABASE_URL: 'postgresql://u:p@postgres:5432/subvault',
        JWT_SECRET_FILE: jwtFile,
        COOKIE_SECRET_FILE: cookieFile,
        VAULT_KEK_FILE: vaultKekFile,
        COOKIE_SECURE: 'false',
      })
    ).toThrow(/COOKIE_SECURE must be true/);

    const dynamicHttpsProd = loadEnv({
      NODE_ENV: 'production',
      CORS_ORIGIN: '',
      PUBLIC_APP_URL: 'https://subvault.example.com',
      DATABASE_URL: 'postgresql://u:p@postgres:5432/subvault',
      JWT_SECRET_FILE: jwtFile,
      COOKIE_SECRET_FILE: cookieFile,
      VAULT_KEK_FILE: vaultKekFile,
      COOKIE_SECURE: 'true',
    });
    expect(dynamicHttpsProd.COOKIE_SECURE).toBe(true);
    expect(dynamicHttpsProd.CORS_ORIGIN).toBe('');
  });

  it(
    'bootstraps least-privilege non-superuser app role idempotently during runMigrationsWithLock and enforces RLS',
    { timeout: 30_000 },
    async () => {
      const run = (async () => {
        const maintUrl = getAdminMaintenanceUrl();
        await dropBootDatabaseAndRole(maintUrl, { dropRole: false });

        const maint = new Pool({ connectionString: maintUrl, max: 2 });
        try {
          await maint.query(`CREATE DATABASE "${bootDbName}" ENCODING 'UTF8'`);
        } finally {
          await maint.end();
        }

        const adminDbUrl = buildDbUrl(maintUrl, bootDbName);
        const appPass = crypto.randomBytes(24).toString('hex');

        // Run twice to confirm full idempotency
        await runMigrationsWithLock(adminDbUrl, { roleName: bootRoleName, password: appPass });
        await runMigrationsWithLock(adminDbUrl, { roleName: bootRoleName, password: appPass });

        // Confirm role attributes are strictly NOSUPERUSER + NOBYPASSRLS
        const verifyPool = new Pool({ connectionString: adminDbUrl, max: 2 });
        try {
          const roleRes = await verifyPool.query<{
            rolsuper: boolean;
            rolbypassrls: boolean;
            rolcreatedb: boolean;
            rolcreaterole: boolean;
          }>(
            `SELECT rolsuper, rolbypassrls, rolcreatedb, rolcreaterole FROM pg_roles WHERE rolname = $1`,
            [bootRoleName]
          );
          expect(roleRes.rows[0]).toEqual({
            rolsuper: false,
            rolbypassrls: false,
            rolcreatedb: false,
            rolcreaterole: false,
          });
        } finally {
          await verifyPool.end();
        }

        // Confirm the bootstrapped app role connects cleanly and sees 0 rows without RLS context
        const appUrl = buildDbUrl(maintUrl, bootDbName, bootRoleName, appPass);
        const appRuntime = createDbRuntime(appUrl, { max: 2 });
        try {
          const rows = await appRuntime.db.select().from(providers);
          expect(rows).toHaveLength(0);
        } finally {
          await appRuntime.pool.end();
        }
      })();

      activeBootRun = run;
      try {
        await run;
      } finally {
        if (activeBootRun === run) {
          activeBootRun = null;
        }
      }
    }
  );

  it('validates Production (docker-compose.yml) and Development (docker-compose.dev.yml) Compose profiles', () => {
    const repoRoot = path.resolve(process.cwd(), '..');
    const prodRaw = fs.readFileSync(path.join(repoRoot, 'docker-compose.yml'), 'utf8');
    const devRaw = fs.readFileSync(path.join(repoRoot, 'docker-compose.dev.yml'), 'utf8');

    const prod = YAML.parse(prodRaw) as Record<string, any>;
    const dev = YAML.parse(devRaw) as Record<string, any>;

    // Production security assertions
    expect(prodRaw).not.toContain('1720');
    expect(prod.services.postgres.ports).toBeUndefined();
    expect(prod.services.postgres.secrets).toContain('db_admin_password');
    expect(prod.services.minio.ports).toBeUndefined();
    expect(prod.services['subvault-migrate'].restart).toBe('no');
    expect(prod.services['subvault-api'].depends_on['subvault-migrate'].condition).toBe(
      'service_completed_successfully'
    );
    expect(prod.services['subvault-api'].environment.COOKIE_SECURE).toBe('${COOKIE_SECURE:-false}');
    expect(prod.services['subvault-api'].environment.CORS_ORIGIN).toBe('${CORS_ORIGIN:-}');
    expect(prod.services['subvault-api'].environment.TRUSTED_PROXY_CIDRS).toBe(
      '${TRUSTED_PROXY_CIDRS-loopback,172.28.0.0/24}'
    );
    expect(prod.services['subvault-api'].environment.PUBLIC_APP_URL).toBe(
      '${PUBLIC_APP_URL:-http://192.168.2.251:1721}'
    );
    expect(prod.services['subvault-api'].environment.VAULT_KEK_FILE).toBe('/run/secrets/vault_kek');
    expect(prod.services['subvault-api'].secrets).toEqual(
      expect.arrayContaining([
        'db_app_password',
        'jwt_secret',
        'cookie_secret',
        'vault_kek',
        'minio_root_user',
        'minio_root_password',
      ])
    );
    expect(prod.services['subvault-worker'].command).toEqual(['node', 'dist/worker.js']);
    expect(prod.services['subvault-worker'].environment.CORS_ORIGIN).toBe('${CORS_ORIGIN:-}');
    expect(prod.services['subvault-worker'].environment.PUBLIC_APP_URL).toBe(
      '${PUBLIC_APP_URL:-http://192.168.2.251:1721}'
    );
    expect(prod.services['subvault-worker'].environment.VAULT_KEK_FILE).toBe(
      '/run/secrets/vault_kek'
    );
    expect(prod.services['subvault-worker'].secrets).toContain('vault_kek');
    expect(prod.secrets.vault_kek).toBeDefined();
    expect(prod.services['subvault-web'].environment.TRUSTED_UPSTREAM_PROXY_CIDRS).toBe(
      '${TRUSTED_UPSTREAM_PROXY_CIDRS:-}'
    );
    expect(prod.services['subvault-web'].ports).toEqual(['1721:80']);
    expect(prod.networks.internal_net.internal).toBe(true);
    expect(prod.volumes.subvault_pg_data).toBeDefined();
    expect(prod.volumes.subvault_minio_data).toBeDefined();

    // Verify scripts/install.sh idempotently provisions vault_kek and prints PUBLIC_APP_URL (not CORS_ORIGIN)
    const installScriptRaw = fs.readFileSync(path.join(repoRoot, 'scripts', 'install.sh'), 'utf8');
    expect(installScriptRaw).toContain('generate_secret "${SECRETS_DIR}/vault_kek" 32');
    expect(installScriptRaw).toContain('"${SECRETS_DIR}/vault_kek"');
    expect(installScriptRaw).toContain("grep '^PUBLIC_APP_URL=' .env");
    expect(installScriptRaw).not.toContain("grep '^CORS_ORIGIN=' .env");

    // Development profile assertions (loopback-only debug ports, auto-migrations, 1721:80 web)
    expect(devRaw).not.toContain('1720');
    expect(dev.services.postgres.ports[0]).toMatch(/^127\.0\.0\.1:/);
    expect(dev.services['subvault-api'].ports[0]).toMatch(/^127\.0\.0\.1:/);
    expect(dev.services['subvault-api'].environment.EDGE_NET_SUBNET).toBe(
      '${DEV_NET_SUBNET:-172.29.0.0/24}'
    );
    expect(dev.services['subvault-api'].environment.CORS_ORIGIN).toBe(
      '${CORS_ORIGIN-http://localhost:3000,http://localhost:1721}'
    );
    expect(dev.services['subvault-api'].environment.TRUSTED_PROXY_CIDRS).toBe(
      '${TRUSTED_PROXY_CIDRS-loopback,172.29.0.0/24}'
    );
    expect(dev.services['subvault-api'].environment.PUBLIC_APP_URL).toBe(
      '${PUBLIC_APP_URL:-http://localhost:3000}'
    );
    expect(dev.services['subvault-api'].environment.VAULT_KEK).toMatch(/^\$\{VAULT_KEK:\?/);
    expect(dev.services['subvault-worker'].environment.CORS_ORIGIN).toBe(
      '${CORS_ORIGIN-http://localhost:3000,http://localhost:1721}'
    );
    expect(dev.services['subvault-worker'].environment.PUBLIC_APP_URL).toBe(
      '${PUBLIC_APP_URL:-http://localhost:3000}'
    );
    expect(dev.services['subvault-worker'].environment.VAULT_KEK).toBe(
      dev.services['subvault-api'].environment.VAULT_KEK
    );
    expect(dev.services['subvault-web'].ports).toEqual(['1721:80']);
    expect(dev.services['subvault-api'].depends_on['subvault-migrate'].condition).toBe(
      'service_completed_successfully'
    );
    expect(dev.volumes.subvault_dev_pg_data).toBeDefined();
    expect(dev.volumes.subvault_dev_minio_data).toBeDefined();

    // Verify .env.dev.example documents all required/optional dev Compose variables with no hardcoded secrets
    const devEnvExampleRaw = fs.readFileSync(path.join(repoRoot, '.env.dev.example'), 'utf8');
    const requiredDevKeys = [
      'DB_NAME',
      'DB_ADMIN_USER',
      'DB_ADMIN_PASSWORD',
      'DB_APP_USER',
      'DB_APP_PASSWORD',
      'MINIO_ROOT_USER',
      'MINIO_ROOT_PASSWORD',
      'MINIO_BUCKET',
      'JWT_SECRET',
      'COOKIE_SECRET',
      'VAULT_KEK',
      'DEV_NET_SUBNET',
      'TRUSTED_PROXY_CIDRS',
      'CORS_ORIGIN',
      'PUBLIC_APP_URL',
      'DEV_PG_PORT',
      'DEV_API_PORT',
      'WORKER_INTERVAL_MS',
    ];
    for (const key of requiredDevKeys) {
      expect(devEnvExampleRaw).toMatch(new RegExp(`^${key}=`, 'm'));
    }
    const secretKeysInDevExample = [
      'DB_ADMIN_PASSWORD',
      'DB_APP_PASSWORD',
      'MINIO_ROOT_PASSWORD',
      'JWT_SECRET',
      'COOKIE_SECRET',
      'VAULT_KEK',
    ];
    for (const secretKey of secretKeysInDevExample) {
      expect(devEnvExampleRaw).toMatch(new RegExp(`^${secretKey}=$`, 'm'));
    }
  });
});
