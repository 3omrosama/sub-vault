import type { Request } from 'express';

export const CLIENT_TYPE_HEADER = 'x-client-type';
export const NATIVE_CLIENT_VALUE = 'native';

const BEARER_HEADER_PATTERN = /^Bearer\s+(\S+)$/i;

function readHeader(req: Request, name: string): string | null {
  const fromHeaders = req.headers?.[name];
  if (typeof fromHeaders === 'string') {
    return fromHeaders;
  }
  if (typeof req.header === 'function') {
    const value = req.header(name);
    if (typeof value === 'string') {
      return value;
    }
  }
  return null;
}

export function extractBearerToken(req: Request): string | null {
  const header = readHeader(req, 'authorization');
  if (!header) {
    return null;
  }
  const match = header.trim().match(BEARER_HEADER_PATTERN);
  return match?.[1] ?? null;
}

export function isNativeClientRequest(req: Request): boolean {
  const header = readHeader(req, CLIENT_TYPE_HEADER);
  if (!header) {
    return false;
  }
  return header.trim().toLowerCase() === NATIVE_CLIENT_VALUE;
}
