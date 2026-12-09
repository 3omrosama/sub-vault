import { and, eq, isNull, lt, lte, or, sql } from 'drizzle-orm';
import { getEnv } from './config/env.js';
import { createDbRuntime, withWorkspaceTx } from './db/index.js';
import {
  financialObligations,
  notificationDeliveries,
  workspaces,
} from './db/schema/index.js';
import { syncWorkspaceNotificationsTx } from './modules/notifications/notifications.service.js';
import { logger } from './shared/logger.js';
import { getTodayISO } from './shared/workspaceHelpers.js';

const WORKER_LOCK_KEY = '7382910456129385';

async function runMaintenanceCycle(env: ReturnType<typeof getEnv>, dbRuntime: ReturnType<typeof createDbRuntime>) {
  const client = await dbRuntime.pool.connect();
  let lockAcquired = false;

  try {
    const lockRes = await client.query<{ acquired: boolean }>(
      'SELECT pg_try_advisory_lock($1::bigint) AS acquired',
      [WORKER_LOCK_KEY]
    );
    lockAcquired = Boolean(lockRes.rows[0]?.acquired);
    if (!lockAcquired) {
      logger.debug('Worker skipped cycle because another worker holds the advisory lock.');
      return;
    }

    const activeWorkspaces = await dbRuntime.db
      .select({ id: workspaces.id })
      .from(workspaces)
      .where(isNull(workspaces.archivedAt));

    const today = getTodayISO();
    const now = new Date();

    for (const ws of activeWorkspaces) {
      await withWorkspaceTx(dbRuntime.db, ws.id, async (tx) => {
        // 1. Sync due/overdue renewal notifications
        await syncWorkspaceNotificationsTx(tx, ws.id, today);

        // 2. Flag past-due open obligations as overdue
        await tx
          .update(financialObligations)
          .set({ status: 'overdue' })
          .where(
            and(
              eq(financialObligations.workspaceId, ws.id),
              eq(financialObligations.status, 'open'),
              lt(financialObligations.dueDate, today)
            )
          );

        // 3. Process pending in-app notification deliveries cleanly
        await tx
          .update(notificationDeliveries)
          .set({
            status: 'delivered',
            sentAt: now,
            attemptCount: sql`${notificationDeliveries.attemptCount} + 1`,
          })
          .where(
            and(
              eq(notificationDeliveries.workspaceId, ws.id),
              eq(notificationDeliveries.channelType, 'in_app'),
              or(
                eq(notificationDeliveries.status, 'pending'),
                eq(notificationDeliveries.status, 'failed')
              ),
              or(
                isNull(notificationDeliveries.nextRetryAt),
                lte(notificationDeliveries.nextRetryAt, now)
              )
            )
          );
      });
    }

    logger.info({ workspacesProcessed: activeWorkspaces.length }, 'SubVault worker cycle completed');
  } finally {
    if (lockAcquired) {
      await client.query('SELECT pg_advisory_unlock($1::bigint)', [WORKER_LOCK_KEY]).catch(() => {});
    }
    client.release();
  }
}

async function main() {
  const env = getEnv();
  const dbRuntime = createDbRuntime(env.DATABASE_URL, { max: 4 });
  logger.info({ intervalMs: env.WORKER_INTERVAL_MS }, 'SubVault background worker started');

  let stopping = false;
  let timer: NodeJS.Timeout | null = null;

  const tick = async () => {
    if (stopping) return;
    try {
      await runMaintenanceCycle(env, dbRuntime);
    } catch (err) {
      logger.error({ err }, 'SubVault worker cycle failed');
    }
    if (!stopping) {
      timer = setTimeout(() => void tick(), env.WORKER_INTERVAL_MS);
    }
  };

  const shutdown = async (signal: string) => {
    if (stopping) return;
    stopping = true;
    if (timer) clearTimeout(timer);
    logger.info({ signal }, 'SubVault worker shutting down');
    await dbRuntime.pool.end().catch(() => {});
    process.exit(0);
  };

  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));

  await tick();
}

main().catch((err) => {
  logger.fatal({ err }, 'SubVault worker crashed on startup');
  process.exit(1);
});
