import crypto from 'node:crypto';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { AppError } from '../shared/errors.js';
import { extractBearerToken } from './bearerToken.js';
import {
  buildAllowedOriginSet,
  createTrustProxyFn,
  DEFAULT_TRUSTED_PROXY_CIDRS,
  extractHttpOrigin,
  isRequestOriginPermitted,
  type TrustProxyFn,
} from './origin.js';

export const CSRF_COOKIE_NAME = 'sv_csrf';
export const ACCESS_COOKIE_NAME = 'sv_access';
export const REFRESH_COOKIE_NAME = 'sv_refresh';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

export interface CsrfMiddlewareOptions {
  allowedOrigins?: readonly string[];
  trustProxyHops?: number;
  trustedProxyCidrs?: string;
  trustProxyFn?: TrustProxyFn;
}

function safeCompare(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export function generateCsrfToken(): string {
  return crypto.randomBytes(32).toString('hex');
}

/**
 * CSRF & Origin protection for state-changing requests:
 * 1. If Origin (or Referer when Origin is absent) is present on a mutating request,
 *    it MUST match either the request's validated dynamic public same-origin or an
 *    explicit entry in the optional CORS allowlist.
 * 2. If auth cookies (`sv_access` or `sv_refresh`) are present on a mutating request,
 *    the `X-CSRF-Token` header must timing-safely match the `sv_csrf` double-submit cookie.
 */
export function createCsrfMiddleware(
  optionsOrAllowedOrigins: CsrfMiddlewareOptions | readonly string[] = {}
): RequestHandler {
  const options: CsrfMiddlewareOptions = Array.isArray(optionsOrAllowedOrigins)
    ? { allowedOrigins: optionsOrAllowedOrigins as readonly string[] }
    : (optionsOrAllowedOrigins as CsrfMiddlewareOptions);

  const trustProxyHops = options.trustProxyHops ?? 0;
  const trustedProxyCidrs = options.trustedProxyCidrs ?? DEFAULT_TRUSTED_PROXY_CIDRS;
  const trustProxyFn =
    options.trustProxyFn ??
    createTrustProxyFn({
      trustProxyHops,
      trustedProxyCidrs,
    });
  const allowedOriginSet = buildAllowedOriginSet(options.allowedOrigins);

  return (req: Request, _res: Response, next: NextFunction): void => {
    if (SAFE_METHODS.has(req.method.toUpperCase())) {
      next();
      return;
    }

    const cookies = (req.cookies || {}) as Record<string, string | undefined>;
    const hasAuthCookie = Boolean(cookies[ACCESS_COOKIE_NAME] || cookies[REFRESH_COOKIE_NAME]);
    const hasBearer = extractBearerToken(req) !== null;
    if (!hasAuthCookie && hasBearer) {
      next();
      return;
    }

    const originHeader = req.headers.origin;
    const refererHeader = req.headers.referer;

    if (originHeader !== undefined) {
      const requestOrigin = extractHttpOrigin(originHeader);
      if (
        !isRequestOriginPermitted(req, requestOrigin, {
          trustProxyHops,
          trustedProxyCidrs,
          trustProxyFn,
          allowedOriginSet,
        })
      ) {
        next(
          new AppError({
            statusCode: 403,
            code: 'CSRF_ORIGIN_MISMATCH',
            message: 'Request origin is not permitted for state-changing operations.',
          })
        );
        return;
      }
    } else if (refererHeader !== undefined) {
      const refererOrigin = extractHttpOrigin(refererHeader);
      if (
        !isRequestOriginPermitted(req, refererOrigin, {
          trustProxyHops,
          trustedProxyCidrs,
          trustProxyFn,
          allowedOriginSet,
        })
      ) {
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
