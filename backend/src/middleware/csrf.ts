import crypto from 'node:crypto';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { AppError } from '../shared/errors.js';

export const CSRF_COOKIE_NAME = 'sv_csrf';
export const ACCESS_COOKIE_NAME = 'sv_access';
export const REFRESH_COOKIE_NAME = 'sv_refresh';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

function safeCompare(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function extractOriginFromHeader(headerValue: string | undefined): string | null {
  if (!headerValue) return null;
  try {
    return new URL(headerValue).origin;
  } catch {
    return null;
  }
}

export function generateCsrfToken(): string {
  return crypto.randomBytes(32).toString('hex');
}

/**
 * CSRF & Origin protection for state-changing requests:
 * 1. If Origin or Referer is present on a mutating request, it MUST match an allowed CORS origin.
 * 2. If auth cookies (`sv_access` or `sv_refresh`) are present on a mutating request, the
 *    `X-CSRF-Token` header must timing-safely match the `sv_csrf` double-submit cookie.
 */
export function createCsrfMiddleware(allowedOrigins: string[]): RequestHandler {
  const allowedOriginSet = new Set(
    allowedOrigins
      .map((o) => extractOriginFromHeader(o) ?? o.trim())
      .filter(Boolean)
  );

  return (req: Request, _res: Response, next: NextFunction): void => {
    if (SAFE_METHODS.has(req.method.toUpperCase())) {
      next();
      return;
    }

    const originHeader = req.header('origin');
    const refererHeader = req.header('referer');
    const requestOrigin =
      extractOriginFromHeader(originHeader) ?? extractOriginFromHeader(refererHeader);

    if (originHeader || refererHeader) {
      if (!requestOrigin || !allowedOriginSet.has(requestOrigin)) {
        next(
          new AppError({
            statusCode: 403,
            code: 'CSRF_ORIGIN_MISMATCH',
            message: 'Request origin is not permitted for state-changing operations.',
          })
        );
        return;
      }
    }

    const cookies = (req.cookies || {}) as Record<string, string | undefined>;
    const hasAuthCookie = Boolean(cookies[ACCESS_COOKIE_NAME] || cookies[REFRESH_COOKIE_NAME]);

    if (hasAuthCookie) {
      const csrfCookie = cookies[CSRF_COOKIE_NAME];
      const csrfHeader = req.header('x-csrf-token');

      if (!csrfCookie || !csrfHeader || !safeCompare(csrfCookie, csrfHeader)) {
        next(
          new AppError({
            statusCode: 403,
            code: 'CSRF_TOKEN_INVALID',
            message: 'Missing or invalid CSRF protection token.',
          })
        );
        return;
      }
    }

    next();
  };
}
