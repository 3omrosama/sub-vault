import rateLimit from 'express-rate-limit';
import type { Request } from 'express';
import type { AppEnv } from '../config/env.js';

export function createAuthRateLimiter(env: AppEnv) {
  return rateLimit({
    windowMs: env.AUTH_RATE_LIMIT_WINDOW_MS,
    limit: env.AUTH_RATE_LIMIT_MAX,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    keyGenerator: (req: Request) => {
      const ip = req.ip || 'unknown';
      const bodyEmail =
        req.body && typeof (req.body as { email?: unknown }).email === 'string'
          ? (req.body as { email: string }).email.trim().toLowerCase()
          : '';
      return bodyEmail ? `${ip}:${bodyEmail}` : ip;
    },
    handler: (req, res) => {
      res.status(429).json({
        error: {
          code: 'RATE_LIMIT_EXCEEDED',
          message: 'Too many authentication attempts. Please try again later.',
          requestId: req.requestId,
        },
      });
    },
  });
}

export function createPasswordRecoveryRateLimiter(env: AppEnv) {
  return rateLimit({
    windowMs: env.AUTH_RATE_LIMIT_WINDOW_MS,
    limit: Math.max(5, Math.min(env.AUTH_RATE_LIMIT_MAX, 10)),
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    keyGenerator: (req: Request) => {
      const ip = req.ip || 'unknown';
      const bodyEmail =
        req.body && typeof (req.body as { email?: unknown }).email === 'string'
          ? (req.body as { email: string }).email.trim().toLowerCase()
          : '';
      return bodyEmail ? `pwreset:${ip}:${bodyEmail}` : `pwreset:${ip}`;
    },
    handler: (req, res) => {
      res.status(429).json({
        error: {
          code: 'RATE_LIMIT_EXCEEDED',
          message: 'Too many password recovery attempts. Please wait before trying again.',
          requestId: req.requestId,
        },
      });
    },
  });
}

