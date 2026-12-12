import cookieParser from 'cookie-parser';
import cors from 'cors';
import express, { type Express } from 'express';
import helmet from 'helmet';
import { pinoHttp } from 'pino-http';
import type { AppEnv } from './config/env.js';
import type { DbRuntime } from './db/index.js';
import { createCsrfMiddleware } from './middleware/csrf.js';
import { errorHandler, notFoundHandler } from './middleware/errorHandler.js';
import { requestIdMiddleware } from './middleware/requestId.js';
import { createAdminRouter } from './modules/admin/admin.routes.js';
import { createAuthRouter } from './modules/auth/auth.routes.js';
import { createAssetsRouter } from './modules/assets/assets.routes.js';
import { createAttachmentsRouter } from './modules/attachments/attachments.routes.js';
import { createCatalogRouter } from './modules/catalog/catalog.routes.js';
import { createFinanceRouter } from './modules/finance/finance.routes.js';
import { createMigrationRouter } from './modules/migration/migration.routes.js';
import { createNotificationsRouter } from './modules/notifications/notifications.routes.js';
import {
  createOnboardingInvitationsRouter,
  createSetupRouter,
} from './modules/onboarding/onboarding.routes.js';
import { createSubscriptionsRouter } from './modules/subscriptions/subscriptions.routes.js';
import {
  createInvitationsRouter,
  createWorkspacesRouter,
} from './modules/workspaces/workspaces.routes.js';
import { createHealthRouter } from './routes/health.js';
import { createLogger } from './shared/logger.js';
import { createStorageDriver } from './shared/storage.js';

export function createApp(deps: { env: AppEnv; dbRuntime: DbRuntime }): Express {
  const { env, dbRuntime } = deps;
  const app = express();
  const httpLogger = createLogger(env.NODE_ENV === 'test' ? 'silent' : env.LOG_LEVEL);
  const storage = createStorageDriver(env);

  // Explicit proxy trust for Nginx -> Express
  app.set('trust proxy', env.TRUST_PROXY_HOPS);
  app.disable('x-powered-by');

  app.use(requestIdMiddleware);
  app.use(
    helmet({
      contentSecurityPolicy: false,
      hsts: env.COOKIE_SECURE ? undefined : false,
      crossOriginResourcePolicy: { policy: 'same-origin' },
    })
  );

  const allowedOrigins = env.CORS_ORIGIN.split(',')
    .map((o) => o.trim())
    .filter(Boolean);

  app.use(
    cors({
      origin: (origin, callback) => {
        if (!origin) {
          callback(null, true);
          return;
        }
        if (allowedOrigins.includes(origin)) {
          callback(null, true);
          return;
        }
        callback(null, false);
      },
      credentials: true,
      methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
      allowedHeaders: ['Content-Type', 'X-CSRF-Token', 'X-Request-Id'],
    })
  );

  app.use(
    pinoHttp({
      logger: httpLogger,
      genReqId: (req) => (req as express.Request).requestId,
      autoLogging: env.NODE_ENV !== 'test',
    })
  );

  app.use(cookieParser(env.COOKIE_SECRET));
  app.use((req, res, next) => {
    const isLargePayloadRoute =
      req.path.endsWith('/attachments') || req.path.endsWith('/import');
    express.json({ limit: isLargePayloadRoute ? '25mb' : '5mb' })(req, res, next);
  });
  app.use(createCsrfMiddleware(allowedOrigins));

  // Health & readiness probes
  app.use('/api/v1/health', createHealthRouter(dbRuntime.pool));

  // First Installation, Onboarding Invitations, & Super Admin Access Management
  app.use('/api/v1/setup', createSetupRouter(dbRuntime.db, env));
  app.use('/api/v1/onboarding/invitations', createOnboardingInvitationsRouter(dbRuntime.db, env));
  app.use('/api/v1/admin', createAdminRouter(dbRuntime.db, env));

  // Authentication, Sessions, Workspaces, Invitations & RBAC
  app.use('/api/v1/auth', createAuthRouter(dbRuntime.db, env, storage));
  app.use('/api/v1/workspaces', createWorkspacesRouter(dbRuntime.db, env));
  app.use('/api/v1/invitations', createInvitationsRouter(dbRuntime.db, env));

  // Workspace-scoped domain modules
  app.use('/api/v1/workspaces/:wid', createCatalogRouter(dbRuntime.db, env));
  app.use('/api/v1/workspaces/:wid/subscriptions', createSubscriptionsRouter(dbRuntime.db, env));
  app.use('/api/v1/workspaces/:wid', createAttachmentsRouter(dbRuntime.db, env, storage));
  app.use('/api/v1/workspaces/:wid/assets', createAssetsRouter(dbRuntime.db, env));
  app.use('/api/v1/workspaces/:wid', createFinanceRouter(dbRuntime.db, env));
  app.use('/api/v1/workspaces/:wid', createNotificationsRouter(dbRuntime.db, env));
  app.use('/api/v1/workspaces/:wid', createMigrationRouter(dbRuntime.db, env, storage));

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}
