import { Router } from 'express';
import type { Pool } from 'pg';
import { checkDbHealth } from '../db/index.js';

const PRODUCT_NAME = 'SubVault';
// Bump APP_VERSION with each release.
const APP_VERSION = '1.0.0';
const API_VERSION = 'v1';

export function createHealthRouter(pool: Pool): Router {
  const router = Router();

  router.get('/', (_req, res) => {
    res.status(200).json({
      status: 'ok',
      product: PRODUCT_NAME,
      service: 'subvault-api',
      version: APP_VERSION,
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
