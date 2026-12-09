import http from 'node:http';
import { createApp } from './app.js';
import { getEnv } from './config/env.js';
import { createDbRuntime } from './db/index.js';
import { logger } from './shared/logger.js';

const env = getEnv();
const dbRuntime = createDbRuntime(env.DATABASE_URL, {
  max: env.DB_POOL_MAX,
  idleTimeoutMillis: env.DB_IDLE_TIMEOUT_MS,
  connectionTimeoutMillis: env.DB_CONNECTION_TIMEOUT_MS,
});

const app = createApp({ env, dbRuntime });
const server = http.createServer(app);

server.listen(env.PORT, env.HOST, () => {
  logger.info(
    { host: env.HOST, port: env.PORT, env: env.NODE_ENV },
    'SubVault backend API listening'
  );
});

let shuttingDown = false;

async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info({ signal }, 'Graceful shutdown initiated');

  server.close(async (closeErr) => {
    if (closeErr) {
      logger.error({ err: closeErr }, 'Error while closing HTTP server');
    }
    try {
      await dbRuntime.pool.end();
      logger.info('PostgreSQL pool closed cleanly');
      process.exit(closeErr ? 1 : 0);
    } catch (poolErr) {
      logger.error({ err: poolErr }, 'Error closing PostgreSQL pool');
      process.exit(1);
    }
  });

  // Safety timeout to avoid hanging containers on shutdown
  setTimeout(() => {
    logger.fatal('Forced shutdown after timeout');
    process.exit(1);
  }, 10_000).unref();
}

process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
