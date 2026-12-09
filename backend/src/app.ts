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
import { createAuthRouter } from './modules/auth/auth.routes.js';
import {
  createInvitationsRouter,
  createWorkspacesRouter,
} from './modules/workspaces/workspaces.routes.js';
import { createHealthRouter } from './routes/health.js';
import { createLogger } from './shared/logger.js';

export function createApp(deps: { env: AppEnv; dbRuntime: DbRuntime }): Express {
  const { env, dbRuntime } = deps;
  const app = express();
  const httpLogger = createLogger(env.NODE_ENV === 'test' ? 'silent' : env.LOG_LEVEL);

  // Explicit proxy trust for aaPanel Nginx -> Docker Edge Nginx -> Express
  app.set('trust proxy', env.TRUST_PROXY_HOPS);
  app.disable('x-powered-by');

  app.use(requestIdMiddleware);
  app.use(
    helmet({
      contentSecurityPolicy: false,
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
  app.use(express.json({ limit: '2mb' }));
  app.use(createCsrfMiddleware(allowedOrigins));

  // Phase 1 routes: health & readiness probes
  app.use('/api/v1/health', createHealthRouter(dbRuntime.pool));

  // Phase 2 routes: Authentication, Sessions, Workspaces, Invitations & RBAC
  app.use('/api/v1/auth', createAuthRouter(dbRuntime.db, env));
  app.use('/api/v1/workspaces', createWorkspacesRouter(dbRuntime.db, env));
  app.use('/api/v1/invitations', createInvitationsRouter(dbRuntime.db, env));

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}
