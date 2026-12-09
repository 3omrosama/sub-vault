import dotenv from 'dotenv';
import { resolveEnvOrFile } from '../config/env.js';
import { runMigrationsWithLock, type AppRoleBootstrapConfig } from './index.js';
import { logger } from '../shared/logger.js';

dotenv.config();

function resolveMigrationUrl(source: NodeJS.ProcessEnv): string | undefined {
  const direct =
    resolveEnvOrFile(source, 'MIGRATION_DATABASE_URL') ??
    resolveEnvOrFile(source, 'DATABASE_URL');
  if (direct) return direct;

  const host = source.DB_HOST?.trim();
  const port = source.DB_PORT?.trim() || '5432';
  const dbName = source.DB_NAME?.trim();
  const adminUser = source.DB_ADMIN_USER?.trim() || 'postgres';
  const adminPass = resolveEnvOrFile(source, 'DB_ADMIN_PASSWORD');

  if (host && dbName && adminPass) {
    return `postgresql://${encodeURIComponent(adminUser)}:${encodeURIComponent(adminPass)}@${host}:${port}/${dbName}`;
  }
  return undefined;
}

async function main() {
  const url = resolveMigrationUrl(process.env);
  if (!url) {
    logger.fatal(
      'MIGRATION_DATABASE_URL (or DB_HOST/DB_NAME/DB_ADMIN_PASSWORD_FILE) must be set to run migrations.'
    );
    process.exit(1);
  }

  const appUser = process.env.DB_APP_USER?.trim() || 'subvault_app';
  const appPassword = resolveEnvOrFile(process.env, 'DB_APP_PASSWORD');
  const appRole: AppRoleBootstrapConfig | undefined = appPassword
    ? { roleName: appUser, password: appPassword }
    : undefined;

  logger.info(
    { bootstrapAppRole: Boolean(appRole), appRoleName: appRole?.roleName },
    'Acquiring PostgreSQL advisory lock and applying Drizzle SQL migrations...'
  );
  await runMigrationsWithLock(url, appRole);
  logger.info('PostgreSQL migrations and role bootstrap completed successfully.');
}

main().catch((err) => {
  logger.fatal({ err }, 'Database migration failed.');
  process.exit(1);
});
