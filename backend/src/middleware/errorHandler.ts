import type { NextFunction, Request, Response } from 'express';
import { ZodError } from 'zod';
import { AppError, type ErrorDetail } from '../shared/errors.js';
import { logger } from '../shared/logger.js';

interface PgDatabaseError extends Error {
  code?: string;
  constraint?: string;
  detail?: string;
}

function isPgError(err: unknown): err is PgDatabaseError {
  return Boolean(
    err &&
      typeof err === 'object' &&
      'code' in err &&
      typeof (err as { code?: unknown }).code === 'string'
  );
}

export function notFoundHandler(req: Request, res: Response): void {
  res.status(404).json({
    error: {
      code: 'ROUTE_NOT_FOUND',
      message: `Route ${req.method} ${req.path} not found.`,
      requestId: req.requestId,
    },
  });
}

export function errorHandler(
  err: unknown,
  req: Request,
  res: Response,
  _next: NextFunction
): void {
  const requestId = req.requestId || 'req_unknown';

  // 1. Malformed JSON body from express.json()
  if (err instanceof SyntaxError && 'status' in err && (err as { status?: unknown }).status === 400) {
    res.status(400).json({
      error: {
        code: 'INVALID_JSON',
        message: 'Malformed JSON request body.',
        requestId,
      },
    });
    return;
  }

  // 2. Zod validation errors
  if (err instanceof ZodError) {
    const details: ErrorDetail[] = err.issues.map((issue) => ({
      field: issue.path.join('.') || undefined,
      reason: issue.message,
    }));
    res.status(400).json({
      error: {
        code: 'VALIDATION_ERROR',
        message: 'Request validation failed.',
        requestId,
        details,
      },
    });
    return;
  }

  // 3. Domain AppError
  if (err instanceof AppError) {
    res.status(err.statusCode).json({
      error: {
        code: err.code,
        message: err.message,
        requestId,
        ...(err.details ? { details: err.details } : {}),
      },
    });
    return;
  }

  // 4. PostgreSQL constraint & integrity errors
  if (isPgError(err)) {
    if (err.code === '23505') {
      res.status(409).json({
        error: {
          code: 'CONFLICT_DUPLICATE',
          message: 'A conflicting record already exists.',
          requestId,
        },
      });
      return;
    }
    if (err.code === '23503' || err.code === '23001') {
      res.status(409).json({
        error: {
          code: 'REFERENTIAL_INTEGRITY_VIOLATION',
          message: 'Operation violates relational integrity constraints.',
          requestId,
        },
      });
      return;
    }
    if (err.code === '23514' || err.code === '23P01') {
      res.status(400).json({
        error: {
          code: 'CONSTRAINT_VIOLATION',
          message: 'Input violates database integrity rules.',
          requestId,
        },
      });
      return;
    }
  }

  // 5. Unexpected internal error (never leak stack traces or internal SQL details)
  logger.error({ err, requestId, method: req.method, path: req.path }, 'Unhandled server error');
  res.status(500).json({
    error: {
      code: 'INTERNAL_SERVER_ERROR',
      message: 'An unexpected error occurred.',
      requestId,
    },
  });
}
