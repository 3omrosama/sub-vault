import crypto from 'node:crypto';
import { Pool } from 'pg';
import { runMigrationsWithLock } from './index.js';

interface CheckResult {
  name: string;
  passed: boolean;
  detail: string;
}

const PG_IDENTIFIER_REGEX = /^[a-z_][a-z0-9_]{0,62}$/;
const ALLOWED_VALIDATION_DB_REGEX = /^subvault_pg16_val(?:idation|_[a-z0-9_]+)$/i;
const FORBIDDEN_DB_NAMES = new Set(['subvault', 'postgres', 'template0', 'template1', '']);
const FORBIDDEN_HOSTS = new Set(['postgres']);
const LOCAL_DRYRUN_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

function assertSafeValidationTarget(
  adminUrl: string,
  options: { allowLocalHost: boolean }
): { host: string; dbName: string } {
  let parsed: URL;
  try {
    parsed = new URL(adminUrl);
  } catch {
    throw new Error('Invalid MIGRATION_DATABASE_URL format (credentials redacted).');
  }

  if (parsed.protocol !== 'postgres:' && parsed.protocol !== 'postgresql:') {
    throw new Error(`Unsupported database protocol '${parsed.protocol}' for PG16 validation.`);
  }

  const host = parsed.hostname.toLowerCase();
  const dbName = decodeURIComponent(parsed.pathname.replace(/^\/+/, ''));

  if (FORBIDDEN_DB_NAMES.has(dbName.toLowerCase()) || !ALLOWED_VALIDATION_DB_REGEX.test(dbName)) {
    throw new Error(
      `ABORT: Refusing to run PG16 validation against database '${dbName}'. Only isolated validation databases matching /^subvault_pg16_val(idation|_[a-z0-9_]+)$/ are permitted.`
    );
  }

  if (FORBIDDEN_HOSTS.has(host)) {
    throw new Error(
      `ABORT: Refusing to connect to production database host '${host}'.`
    );
  }

  const isApprovedContainerHost = host === 'postgres-pg16-val';
  const isApprovedLocalDryRunHost = options.allowLocalHost && LOCAL_DRYRUN_HOSTS.has(host);

  if (!isApprovedContainerHost && !isApprovedLocalDryRunHost) {
    throw new Error(
      `ABORT: Refusing to connect to unapproved host '${host}'. Only 'postgres-pg16-val' is permitted by default (use --allow-local-host or --allow-pg15 for explicit local dry-runs).`
    );
  }

  return { host, dbName };
}

function assertCondition(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new Error(message);
  }
}

function getPgCode(err: unknown): string | undefined {
  if (!err || typeof err !== 'object') return undefined;
  const direct = (err as { code?: unknown }).code;
  if (typeof direct === 'string') return direct;
  const cause = (err as { cause?: { code?: unknown } }).cause;
  if (cause && typeof cause.code === 'string') return cause.code;
  return undefined;
}

function resolveAdminUrl(env: NodeJS.ProcessEnv): string {
  const direct = env.MIGRATION_DATABASE_URL?.trim();
  if (direct) return direct;

  const host = env.DB_HOST?.trim();
  const port = env.DB_PORT?.trim() || '5432';
  const dbName = env.DB_NAME?.trim();
  const adminUser = env.DB_ADMIN_USER?.trim() || 'postgres';
  const adminPass = env.DB_ADMIN_PASSWORD?.trim();

  if (host && dbName && adminPass) {
    return `postgresql://${encodeURIComponent(adminUser)}:${encodeURIComponent(adminPass)}@${host}:${port}/${dbName}`;
  }

  throw new Error(
    'MIGRATION_DATABASE_URL (or DB_HOST, DB_NAME, DB_ADMIN_PASSWORD) must be set for PG16 validation.'
  );
}

function buildAppUrl(adminUrl: string, appUser: string, appPassword: string): string {
  const parsed = new URL(adminUrl);
  parsed.username = appUser;
  parsed.password = appPassword;
  return parsed.toString();
}

async function runCheck(
  results: CheckResult[],
  name: string,
  fn: () => Promise<string>
): Promise<void> {
  try {
    const detail = await fn();
    results.push({ name, passed: true, detail });
    console.log(`[PASS] ${name} — ${detail}`);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    results.push({ name, passed: false, detail: message });
    console.error(`[FAIL] ${name} — ${message}`);
    throw err;
  }
}

async function main() {
  const allowPg15DryRun = process.argv.includes('--allow-pg15');
  const allowLocalHost = allowPg15DryRun || process.argv.includes('--allow-local-host');
  const adminUrl = resolveAdminUrl(process.env);
  const appUser = process.env.DB_APP_USER?.trim() || 'subvault_app';
  const appPassword = process.env.DB_APP_PASSWORD?.trim();

  // F3: Fail-closed target database and host guard (runs BEFORE creating any DB pool)
  assertSafeValidationTarget(adminUrl, { allowLocalHost });

  if (!PG_IDENTIFIER_REGEX.test(appUser)) {
    throw new Error(`Invalid DB_APP_USER identifier: ${appUser}`);
  }
  if (!appPassword || appPassword.length < 12) {
    throw new Error('DB_APP_PASSWORD must be provided (minimum 12 characters) for PG16 validation.');
  }

  const results: CheckResult[] = [];
  const adminPool = new Pool({ connectionString: adminUrl, max: 3 });

  try {
    // 1. PostgreSQL 16 Server Version Check
    await runCheck(results, 'PostgreSQL server version', async () => {
      const res = await adminPool.query<{ server_version: string }>('SHOW server_version');
      const version = res.rows[0]?.server_version ?? 'unknown';
      if (!version.startsWith('16.')) {
        if (allowPg15DryRun && version.startsWith('15.')) {
          return `DRY-RUN ONLY on PostgreSQL ${version} (--allow-pg15 enabled; PG16 still required)`;
        }
        throw new Error(`Expected PostgreSQL 16.x, got ${version}`);
      }
      return `PostgreSQL ${version}`;
    });

    // 2. Apply full migration sequence 0000 -> 0005 + bootstrap app role
    await runCheck(results, 'Complete migration sequence 0000–0005', async () => {
      await runMigrationsWithLock(adminUrl, { roleName: appUser, password: appPassword });
      const migRes = await adminPool.query<{ count: string }>(
        'SELECT count(*)::text AS count FROM drizzle.__drizzle_migrations'
      );
      const count = Number(migRes.rows[0]?.count ?? 0);
      assertCondition(count === 6, `Expected 6 applied migrations (0000–0005), found ${count}`);

      const enumRes = await adminPool.query<{ enumlabel: string }>(
        `SELECT e.enumlabel
         FROM pg_enum e
         JOIN pg_type t ON t.oid = e.enumtypid
         WHERE t.typname = 'workspace_role'
         ORDER BY e.enumsortorder`
      );
      const labels = enumRes.rows.map((r) => r.enumlabel);
      assertCondition(
        labels.includes('editor'),
        `workspace_role enum missing 'editor': [${labels.join(', ')}]`
      );

      return `${count} migrations applied; workspace_role=[${labels.join(', ')}]`;
    });

    // 3. Migration repeat-safety (second execution of runner must be a clean no-op)
    await runCheck(results, 'Migration repeat-safety (2nd run)', async () => {
      await runMigrationsWithLock(adminUrl, { roleName: appUser, password: appPassword });
      const migRes = await adminPool.query<{ count: string }>(
        'SELECT count(*)::text AS count FROM drizzle.__drizzle_migrations'
      );
      const count = Number(migRes.rows[0]?.count ?? 0);
      assertCondition(count === 6, `Expected migration count to remain 6, found ${count}`);
      return `Repeat migration succeeded idempotently (${count} entries)`;
    });

    // 4. Verify subvault_app effective privileges
    await runCheck(results, `${appUser} effective privileges`, async () => {
      const roleRes = await adminPool.query<{
        rolsuper: boolean;
        rolcreatedb: boolean;
        rolcreaterole: boolean;
        rolbypassrls: boolean;
      }>(
        `SELECT rolsuper, rolcreatedb, rolcreaterole, rolbypassrls
         FROM pg_roles
         WHERE rolname = $1`,
        [appUser]
      );
      const role = roleRes.rows[0];
      assertCondition(role, `Role ${appUser} not found`);
      assertCondition(
        !role.rolsuper && !role.rolcreatedb && !role.rolcreaterole && !role.rolbypassrls,
        `Role ${appUser} must be NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS`
      );

      const tablePrivRes = await adminPool.query<{ privilege_type: string }>(
        `SELECT privilege_type
         FROM information_schema.role_table_grants
         WHERE grantee = $1
           AND table_schema = 'public'
           AND table_name = 'users'
         ORDER BY privilege_type`,
        [appUser]
      );
      const tablePrivs = tablePrivRes.rows.map((r) => r.privilege_type);
      assertCondition(
        tablePrivs.length === 2 && tablePrivs[0] === 'INSERT' && tablePrivs[1] === 'SELECT',
        `Expected users table privileges [INSERT, SELECT], got [${tablePrivs.join(', ')}]`
      );

      const colPrivRes = await adminPool.query<{ column_name: string }>(
        `SELECT column_name
         FROM information_schema.column_privileges
         WHERE grantee = $1
           AND table_schema = 'public'
           AND table_name = 'users'
           AND privilege_type = 'UPDATE'
         ORDER BY column_name`,
        [appUser]
      );
      const updateCols = colPrivRes.rows.map((r) => r.column_name);
      for (const forbidden of ['id', 'platform_role', 'created_at']) {
        assertCondition(
          !updateCols.includes(forbidden),
          `Column UPDATE grant must NOT include users.${forbidden}`
        );
      }
      assertCondition(
        updateCols.includes('full_name') && updateCols.includes('avatar_url'),
        `Column UPDATE grant missing expected profile columns: [${updateCols.join(', ')}]`
      );

      const secDefRes = await adminPool.query<{ proname: string }>(
        `SELECT p.proname
         FROM pg_proc p
         JOIN pg_namespace n ON n.oid = p.pronamespace
         WHERE n.nspname = 'public'
           AND p.prosecdef = true`
      );
      assertCondition(
        secDefRes.rows.length === 0,
        `Found unexpected SECURITY DEFINER functions in public: [${secDefRes.rows.map((r) => r.proname).join(', ')}]`
      );

      const fnSigs = [
        'public.subvault_bootstrap_super_admin(public.citext, text)',
        'public.subvault_admin_set_platform_role(public.citext, character varying, text)',
        'public.subvault_change_platform_role(uuid, uuid, uuid, character varying, character varying, text)',
      ];
      for (const sig of fnSigs) {
        const execRes = await adminPool.query<{ app_exec: boolean; pub_exec: boolean }>(
          `SELECT has_function_privilege($1, $2, 'EXECUTE') AS app_exec,
                  has_function_privilege('public', $2, 'EXECUTE') AS pub_exec`,
          [appUser, sig]
        );
        assertCondition(
          execRes.rows[0]?.app_exec === false && execRes.rows[0]?.pub_exec === false,
          `EXECUTE privilege leaked on ${sig}`
        );
      }

      return `users table=[${tablePrivs.join(', ')}], ${updateCols.length} updatable cols (platform_role excluded), 0 SECURITY DEFINER fns, 0 EXECUTE on platform-role fns`;
    });

    // 5. Verify live privilege enforcement & reminder legacy_snapshot/inherit behavior as appUser
    const appUrl = buildAppUrl(adminUrl, appUser, appPassword);
    const appPool = new Pool({ connectionString: appUrl, max: 3 });

    const marker = crypto.randomBytes(6).toString('hex');
    let createdOrgId: string | null = null;
    let createdUserId: string | null = null;
    let createdWorkspaceId: string | null = null;

    try {
      await runCheck(results, `${appUser} exploit-path refusal`, async () => {
        const email = `pg16-val-${marker}@subvault.test`;
        const userIns = await appPool.query<{ id: string }>(
          `INSERT INTO users (email, password_hash, full_name, email_verified_at)
           VALUES ($1, '$argon2id$v=19$m=65536,t=3,p=1$valHash', 'PG16 Validator', now())
           RETURNING id`,
          [email]
        );
        createdUserId = userIns.rows[0]!.id;

        // 5a. Direct UPDATE users.platform_role must fail with 42501
        let errCode: string | undefined;
        try {
          await appPool.query(
            `UPDATE users SET platform_role = 'super_admin' WHERE id = $1`,
            [createdUserId]
          );
        } catch (err) {
          errCode = getPgCode(err);
        }
        assertCondition(errCode === '42501', `Expected 42501 on direct platform_role UPDATE, got ${errCode}`);

        // 5b. Direct INSERT with platform_role = 'super_admin' must fail with 42501
        errCode = undefined;
        try {
          await appPool.query(
            `INSERT INTO users (email, password_hash, full_name, platform_role)
             VALUES ($1, '$argon2id$v=19$m=65536,t=3,p=1$valHash', 'Escalated', 'super_admin')`,
            [`pg16-esc-${marker}@subvault.test`]
          );
        } catch (err) {
          errCode = getPgCode(err);
        }
        assertCondition(errCode === '42501', `Expected 42501 on escalated INSERT, got ${errCode}`);

        // 5c. Calling subvault_change_platform_role must fail with 42501
        errCode = undefined;
        try {
          await appPool.query(
            `SELECT public.subvault_change_platform_role($1::uuid, $1::uuid, $1::uuid, 'super_admin', 'forged', '127.0.0.1')`,
            [createdUserId]
          );
        } catch (err) {
          errCode = getPgCode(err);
        }
        assertCondition(errCode === '42501', `Expected 42501 on subvault_change_platform_role EXECUTE, got ${errCode}`);

        // 5d. Direct DELETE FROM users must fail with 42501
        errCode = undefined;
        try {
          await appPool.query(`DELETE FROM users WHERE id = $1`, [createdUserId]);
        } catch (err) {
          errCode = getPgCode(err);
        }
        assertCondition(errCode === '42501', `Expected 42501 on direct DELETE FROM users, got ${errCode}`);

        return 'Direct platform_role UPDATE/INSERT, function EXECUTE, and users DELETE all blocked with 42501';
      });

      await runCheck(results, 'Reminder legacy_snapshot & inherit constraints', async () => {
        assertCondition(createdUserId, 'Validator user was not created');

        const orgIns = await appPool.query<{ id: string }>(
          `INSERT INTO organizations (name, slug, status, created_by)
           VALUES ($1, $2, 'active', $3)
           RETURNING id`,
          [`PG16 Val Org ${marker}`, `pg16-val-org-${marker}`, createdUserId]
        );
        createdOrgId = orgIns.rows[0]!.id;

        const wsIns = await appPool.query<{ id: string }>(
          `INSERT INTO workspaces (organization_id, name, slug, type, created_by)
           VALUES ($1, $2, $3, 'company', $4)
           RETURNING id`,
          [createdOrgId, `PG16 Val WS ${marker}`, `pg16-val-ws-${marker}`, createdUserId]
        );
        createdWorkspaceId = wsIns.rows[0]!.id;

        const appClient = await appPool.connect();
        try {
          await appClient.query('BEGIN');
          await appClient.query(`SELECT set_config('app.current_workspace_id', $1, true)`, [
            createdWorkspaceId,
          ]);

          const catIns = await appClient.query<{ id: string }>(
            `INSERT INTO categories (workspace_id, name, color, icon)
             VALUES ($1, 'Cloud', '#2563EB', 'cloud')
             RETURNING id`,
            [createdWorkspaceId]
          );
          const categoryId = catIns.rows[0]!.id;

          const provIns = await appClient.query<{ id: string }>(
            `INSERT INTO providers (workspace_id, name, logo_text, logo_color)
             VALUES ($1, 'Vendor', 'VN', '#0F172A')
             RETURNING id`,
            [createdWorkspaceId]
          );
          const providerId = provIns.rows[0]!.id;

          // New subscription defaults to inherit + empty overrides
          const subIns = await appClient.query<{
            id: string;
            reminder_mode: string;
            reminder_overrides: Record<string, unknown>;
          }>(
            `INSERT INTO subscriptions (
               workspace_id, name, category_id, provider_id, price, currency, billing_cycle,
               purchase_date, start_date, next_renewal_date, expiration_date, created_by
             ) VALUES (
               $1, 'Inherit Sub', $2, $3, 10.00, 'USD', 'Monthly',
               '2026-01-01', '2026-01-01', '2027-01-01', '2027-01-01', $4
             )
             RETURNING id, reminder_mode, reminder_overrides`,
            [createdWorkspaceId, categoryId, providerId, createdUserId]
          );
          assertCondition(
            subIns.rows[0]?.reminder_mode === 'inherit' &&
              Object.keys(subIns.rows[0]?.reminder_overrides ?? {}).length === 0,
            'New subscription did not default to reminder_mode=inherit with empty reminder_overrides'
          );

          // Valid per-record override under inherit mode
          await appClient.query(
            `UPDATE subscriptions
             SET reminder_overrides = '{"14":"disabled","60":"enabled"}'::jsonb
             WHERE id = $1`,
            [subIns.rows[0]!.id]
          );

          // Legacy snapshot subscription preserves exact reminder_days with empty overrides
          const legacyIns = await appClient.query<{ id: string; reminder_days: number[] }>(
            `INSERT INTO subscriptions (
               workspace_id, name, category_id, provider_id, price, currency, billing_cycle,
               purchase_date, start_date, next_renewal_date, expiration_date,
               reminder_days, reminder_mode, reminder_overrides, created_by
             ) VALUES (
               $1, 'Legacy Snapshot Sub', $2, $3, 99.00, 'USD', 'Annually',
               '2026-06-01', '2026-06-01', '2027-06-01', '2027-06-01',
               ARRAY[60,15]::smallint[], 'legacy_snapshot', '{}'::jsonb, $4
             )
             RETURNING id, reminder_days`,
            [createdWorkspaceId, categoryId, providerId, createdUserId]
          );
          assertCondition(
            JSON.stringify(legacyIns.rows[0]?.reminder_days) === '[60,15]',
            `Legacy snapshot reminder_days were not preserved: ${JSON.stringify(legacyIns.rows[0]?.reminder_days)}`
          );

          // Legacy snapshot with non-empty overrides MUST be rejected by CHECK constraint (23514)
          await appClient.query('SAVEPOINT sp_legacy_check');
          let checkErrCode: string | undefined;
          try {
            await appClient.query(
              `UPDATE subscriptions
               SET reminder_overrides = '{"7":"disabled"}'::jsonb
               WHERE id = $1`,
              [legacyIns.rows[0]!.id]
            );
          } catch (err) {
            checkErrCode = getPgCode(err);
            await appClient.query('ROLLBACK TO SAVEPOINT sp_legacy_check');
          }
          assertCondition(
            checkErrCode === '23514',
            `Expected 23514 CHECK violation for legacy_snapshot + non-empty reminder_overrides, got ${checkErrCode}`
          );

          // Reset to Default transitions legacy_snapshot -> inherit cleanly
          const resetRes = await appClient.query<{
            reminder_mode: string;
            reminder_overrides: Record<string, unknown>;
          }>(
            `UPDATE subscriptions
             SET reminder_mode = 'inherit', reminder_overrides = '{}'::jsonb
             WHERE id = $1
             RETURNING reminder_mode, reminder_overrides`,
            [legacyIns.rows[0]!.id]
          );
          assertCondition(
            resetRes.rows[0]?.reminder_mode === 'inherit' &&
              Object.keys(resetRes.rows[0]?.reminder_overrides ?? {}).length === 0,
            'Reset to Default transition failed'
          );

          // Verify same CHECK constraint on assets table
          const assetIns = await appClient.query<{ id: string; reminder_days: number[] }>(
            `INSERT INTO assets (
               workspace_id, asset_type, name, status, expiration_date, auto_renewal,
               reminder_days, reminder_mode, reminder_overrides, created_by
             ) VALUES (
               $1, 'ssl_certificate', 'legacy-cert.example', 'active', '2027-03-01', true,
               ARRAY[90,30]::smallint[], 'legacy_snapshot', '{}'::jsonb, $2
             )
             RETURNING id, reminder_days`,
            [createdWorkspaceId, createdUserId]
          );
          assertCondition(
            JSON.stringify(assetIns.rows[0]?.reminder_days) === '[90,30]',
            'Legacy snapshot asset reminder_days were not preserved'
          );
          await appClient.query('SAVEPOINT sp_asset_check');
          let assetErrCode: string | undefined;
          try {
            await appClient.query(
              `UPDATE assets
               SET reminder_overrides = '{"5":"enabled"}'::jsonb
               WHERE id = $1`,
              [assetIns.rows[0]!.id]
            );
          } catch (err) {
            assetErrCode = getPgCode(err);
            await appClient.query('ROLLBACK TO SAVEPOINT sp_asset_check');
          }
          assertCondition(
            assetErrCode === '23514',
            `Expected 23514 CHECK violation on assets for legacy_snapshot + overrides, got ${assetErrCode}`
          );

          await appClient.query('COMMIT');
        } catch (err) {
          await appClient.query('ROLLBACK');
          throw err;
        } finally {
          appClient.release();
        }

        return 'Default inherit, valid overrides, legacy_snapshot preservation, 23514 CHECK block, and Reset to Default verified on subscriptions & assets';
      });
    } finally {
      await appPool.end();
      // Clean up temporary verification records in FK-safe order using admin connection
      if (createdWorkspaceId) {
        await adminPool.query('DELETE FROM workspaces WHERE id = $1', [createdWorkspaceId]);
      }
      if (createdOrgId) {
        await adminPool.query('DELETE FROM organizations WHERE id = $1', [createdOrgId]);
      }
      if (createdUserId) {
        await adminPool.query('DELETE FROM users WHERE id = $1', [createdUserId]);
      }
    }

    console.log(`\nPG16 validation checks passed: ${results.length}/${results.length}`);
  } finally {
    await adminPool.end();
  }
}

main().catch((err) => {
  console.error('\nPG16 validation failed:', err instanceof Error ? err.message : err);
  process.exit(1);
});
