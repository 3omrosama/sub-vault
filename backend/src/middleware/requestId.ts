import crypto from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';

const SAFE_REQUEST_ID_REGEX = /^[a-zA-Z0-9._-]{8,64}$/;

declare global {
  namespace Express {
    interface Request {
      requestId: string;
    }
  }
}

export function requestIdMiddleware(req: Request, res: Response, next: NextFunction): void {
  const incoming = req.header('x-request-id');
  const requestId =
    incoming && SAFE_REQUEST_ID_REGEX.test(incoming)
      ? incoming
      : `req_${crypto.randomBytes(12).toString('hex')}`;

  req.requestId = requestId;
  res.setHeader('X-Request-Id', requestId);
  next();
}
