import { Router } from 'express';
import type { Pool } from 'pg';
import type { AppEnv } from '../config/env.js';
import { checkDbHealth } from '../db/index.js';

const PRODUCT_NAME = 'SubVault';
const API_VERSION = 'v1';

export function createHealthRouter(pool: Pool, env: AppEnv): Router {
  const router = Router();

  router.get('/', (_req, res) => {
    res.status(200).json({
      status: 'ok',
      product: PRODUCT_NAME,
      service: 'subvault-api',
      version: env.APP_VERSION,
      apiVersion: API_VERSION,
      auth: ['cookie', 'bearer'],
      timestamp: new Date().toISOString(),
    });
  });

  router.get('/live', (req, res) => {
    res.status(200).json({
      status: 'ok',
      service: 'subvault-api',
      timestamp: new Date().toISOString(),
      requestId: req.requestId,
    });
  });

  router.get('/ready', async (req, res) => {
    const dbStatus = await checkDbHealth(pool);
    if (!dbStatus.ok) {
      res.status(503).json({
        status: 'degraded',
        service: 'subvault-api',
        checks: {
          database: { ok: false, latencyMs: dbStatus.latencyMs },
        },
        timestamp: new Date().toISOString(),
        requestId: req.requestId,
      });
      return;
    }

    res.status(200).json({
      status: 'ready',
      service: 'subvault-api',
      checks: {
        database: { ok: true, latencyMs: dbStatus.latencyMs },
      },
      timestamp: new Date().toISOString(),
      requestId: req.requestId,
    });
  });

  return router;
}
