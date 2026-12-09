import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../app.js';
import { loadEnv } from '../config/env.js';
import { bootstrapTestDatabase, teardownTestDatabase, type TestDbContext } from './setup.js';

describe('Phase 1 — Express Foundation, Health Probes & Error Envelope Integration Tests', () => {
  let ctx: TestDbContext;
  let app: ReturnType<typeof createApp>;

  beforeAll(async () => {
    ctx = await bootstrapTestDatabase();
    const env = loadEnv({
      NODE_ENV: 'test',
      PORT: '4000',
      HOST: '127.0.0.1',
      TRUST_PROXY_HOPS: '2',
      CORS_ORIGIN: 'https://subvault.example.com',
      DATABASE_URL: ctx.appUrl,
      LOG_LEVEL: 'silent',
    });
    app = createApp({ env, dbRuntime: ctx.appRuntime });
  });

  afterAll(async () => {
    if (ctx) {
      await teardownTestDatabase(ctx);
    }
  });

  it('rejects wildcard CORS_ORIGIN=* in environment configuration', () => {
    expect(() =>
      loadEnv({
        NODE_ENV: 'production',
        CORS_ORIGIN: '*',
        DATABASE_URL: ctx.appUrl,
      })
    ).toThrow(/CORS_ORIGIN must not be wildcard/);
  });

  it('serves GET /api/v1/health/live with requestId tracing header', async () => {
    const res = await request(app)
      .get('/api/v1/health/live')
      .set('X-Request-Id', 'req_custom_trace_01');

    expect(res.status).toBe(200);
    expect(res.headers['x-request-id']).toBe('req_custom_trace_01');
    expect(res.headers['x-powered-by']).toBeUndefined();
    expect(res.body).toMatchObject({
      status: 'ok',
      service: 'subvault-api',
      requestId: 'req_custom_trace_01',
    });
  });

  it('serves GET /api/v1/health/ready verifying live PostgreSQL 16 connectivity', async () => {
    const res = await request(app).get('/api/v1/health/ready');

    expect(res.status).toBe(200);
    expect(res.body.status).toBe('ready');
    expect(res.body.checks.database.ok).toBe(true);
    expect(typeof res.body.checks.database.latencyMs).toBe('number');
  });

  it('returns standardized 404 JSON error envelope with requestId for unknown routes', async () => {
    const res = await request(app).get('/api/v1/does-not-exist');

    expect(res.status).toBe(404);
    expect(res.body.error).toMatchObject({
      code: 'ROUTE_NOT_FOUND',
    });
    expect(typeof res.body.error.requestId).toBe('string');
  });

  it('returns standardized 400 INVALID_JSON error envelope for malformed JSON payloads', async () => {
    const res = await request(app)
      .post('/api/v1/health/live')
      .set('Content-Type', 'application/json')
      .send('{"broken":');

    expect(res.status).toBe(400);
    expect(res.body.error).toMatchObject({
      code: 'INVALID_JSON',
    });
    expect(typeof res.body.error.requestId).toBe('string');
  });

  it('enforces explicit CORS origin allowlist (allows trusted origin, blocks untrusted)', async () => {
    const allowed = await request(app)
      .get('/api/v1/health/live')
      .set('Origin', 'https://subvault.example.com');
    expect(allowed.headers['access-control-allow-origin']).toBe('https://subvault.example.com');
    expect(allowed.headers['access-control-allow-credentials']).toBe('true');

    const blocked = await request(app)
      .get('/api/v1/health/live')
      .set('Origin', 'https://evil.example.org');
    expect(blocked.headers['access-control-allow-origin']).toBeUndefined();
  });
});
