import { Router } from 'express';
import type { Pool } from 'pg';
import { checkDbHealth } from '../db/index.js';

export function createHealthRouter(pool: Pool): Router {
  const router = Router();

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
