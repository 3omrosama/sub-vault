import cookieParser from 'cookie-parser';
import express, { type Request } from 'express';
import type { Pool } from 'pg';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { loadEnv } from '../config/env.js';
import {
  CLIENT_TYPE_HEADER,
  extractBearerToken,
  isNativeClientRequest,
} from '../middleware/bearerToken.js';
import {
  ACCESS_COOKIE_NAME,
  createCsrfMiddleware,
  CSRF_COOKIE_NAME,
  generateCsrfToken,
  REFRESH_COOKIE_NAME,
} from '../middleware/csrf.js';
import { errorHandler } from '../middleware/errorHandler.js';
import { requestIdMiddleware } from '../middleware/requestId.js';
import { createHealthRouter } from '../routes/health.js';

function makeHeaderRequest(headers: Record<string, string | undefined>): Request {
  const normalized: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(headers)) {
    normalized[key.toLowerCase()] = value;
  }
  return {
    headers: normalized,
    header(name: string) {
      return normalized[name.toLowerCase()];
    },
  } as unknown as Request;
}

function buildCsrfTestApp(): express.Express {
  const app = express();
  app.use(requestIdMiddleware);
  app.use(cookieParser());
  app.use(express.json());
  app.use(createCsrfMiddleware({ trustProxyHops: 1 }));

  app.get('/api/v1/probe', (_req, res) => {
    res.status(200).json({ ok: true });
  });

  app.post('/api/v1/mutate', (_req, res) => {
    res.status(200).json({ ok: true });
  });

  app.use(errorHandler);
  return app;
}

describe('Native client bearer token helpers', () => {
  it('extractBearerToken extracts tokens from valid Authorization Bearer headers', () => {
    expect(extractBearerToken(makeHeaderRequest({ authorization: 'Bearer abc' }))).toBe('abc');
    expect(extractBearerToken(makeHeaderRequest({ authorization: 'bearer  abc' }))).toBe('abc');
  });

  it('extractBearerToken returns null for missing, non-Bearer, or empty Bearer headers', () => {
    expect(extractBearerToken(makeHeaderRequest({}))).toBeNull();
    expect(extractBearerToken(makeHeaderRequest({ authorization: 'Basic abc' }))).toBeNull();
    expect(extractBearerToken(makeHeaderRequest({ authorization: 'Bearer' }))).toBeNull();
    expect(extractBearerToken(makeHeaderRequest({ authorization: 'Bearer   ' }))).toBeNull();
  });

  it('isNativeClientRequest matches x-client-type: native case-insensitively', () => {
    expect(isNativeClientRequest(makeHeaderRequest({ [CLIENT_TYPE_HEADER]: 'native' }))).toBe(true);
    expect(isNativeClientRequest(makeHeaderRequest({ [CLIENT_TYPE_HEADER]: 'Native' }))).toBe(true);
    expect(isNativeClientRequest(makeHeaderRequest({}))).toBe(false);
    expect(isNativeClientRequest(makeHeaderRequest({ [CLIENT_TYPE_HEADER]: 'web' }))).toBe(false);
  });
});

describe('CSRF middleware bearer vs cookie matrix', () => {
  it('passes mutating request when neither auth cookie nor bearer token is present', async () => {
    const app = buildCsrfTestApp();
    const res = await request(app).post('/api/v1/mutate').send({});
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true });
  });

  it('rejects mutating request with auth cookie and missing X-CSRF-Token', async () => {
    const app = buildCsrfTestApp();
    const csrfToken = generateCsrfToken();

    const accessRes = await request(app)
      .post('/api/v1/mutate')
      .set('Cookie', `${ACCESS_COOKIE_NAME}=cookie-access; ${CSRF_COOKIE_NAME}=${csrfToken}`)
      .send({});
    expect(accessRes.status).toBe(403);
    expect(accessRes.body.error.code).toBe('CSRF_TOKEN_INVALID');

    const refreshRes = await request(app)
      .post('/api/v1/mutate')
      .set('Cookie', `${REFRESH_COOKIE_NAME}=cookie-refresh; ${CSRF_COOKIE_NAME}=${csrfToken}`)
      .send({});
    expect(refreshRes.status).toBe(403);
    expect(refreshRes.body.error.code).toBe('CSRF_TOKEN_INVALID');
  });

  it('passes mutating request with bearer token only and no cookie or CSRF token', async () => {
    const app = buildCsrfTestApp();
    const res = await request(app)
      .post('/api/v1/mutate')
      .set('Authorization', 'Bearer valid-native-token')
      .send({});
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true });
  });

  it('still rejects mutating request carrying both auth cookie and bearer token without CSRF token', async () => {
    const app = buildCsrfTestApp();
    const csrfToken = generateCsrfToken();

    const res = await request(app)
      .post('/api/v1/mutate')
      .set('Authorization', 'Bearer valid-native-token')
      .set('Cookie', `${ACCESS_COOKIE_NAME}=cookie-access; ${CSRF_COOKIE_NAME}=${csrfToken}`)
      .send({});
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('CSRF_TOKEN_INVALID');
  });

  it('passes safe GET request with bearer token', async () => {
    const app = buildCsrfTestApp();
    const res = await request(app)
      .get('/api/v1/probe')
      .set('Authorization', 'Bearer valid-native-token');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true });
  });
});

describe('Health discovery endpoint', () => {
  it('serves GET /api/v1/health with product discovery metadata and no cookies', async () => {
    const env = loadEnv({
      NODE_ENV: 'test',
      PORT: '4000',
      HOST: '127.0.0.1',
      TRUST_PROXY_HOPS: '1',
      DATABASE_URL: 'postgresql://subvault_app:testpass123456@127.0.0.1:5432/subvault_unit',
      JWT_SECRET: 'unit_test_jwt_secret_minimum_thirty_two_characters_0001',
      COOKIE_SECRET: 'unit_test_cookie_secret_minimum_thirty_two_characters_0002',
      VAULT_KEK: 'unit_test_vault_kek_minimum_thirty_two_characters_0003',
      COOKIE_SECURE: 'false',
      LOG_LEVEL: 'silent',
    });
    const app = express();
    app.use(requestIdMiddleware);
    // GET / does not touch the database pool.
    const unusedPool = {} as Pool;
    app.use('/api/v1/health', createHealthRouter(unusedPool, env));

    const res = await request(app).get('/api/v1/health');
    expect(res.status).toBe(200);
    expect(res.headers['set-cookie']).toBeUndefined();
    expect(res.body).toMatchObject({
      status: 'ok',
      product: 'SubVault',
      service: 'subvault-api',
      version: env.APP_VERSION,
      apiVersion: 'v1',
      auth: ['cookie', 'bearer'],
    });
    expect(typeof res.body.timestamp).toBe('string');
    expect(Number.isNaN(Date.parse(res.body.timestamp))).toBe(false);
  });
});
