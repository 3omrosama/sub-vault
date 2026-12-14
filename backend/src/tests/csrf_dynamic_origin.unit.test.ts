import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import cookieParser from 'cookie-parser';
import express from 'express';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from '../app.js';
import { loadEnv, type AppEnv } from '../config/env.js';
import type { DbRuntime } from '../db/index.js';
import {
  ACCESS_COOKIE_NAME,
  createCsrfMiddleware,
  CSRF_COOKIE_NAME,
  generateCsrfToken,
  REFRESH_COOKIE_NAME,
} from '../middleware/csrf.js';
import { errorHandler } from '../middleware/errorHandler.js';
import { createTrustProxyFn, resolveRequestPublicOrigin } from '../middleware/origin.js';
import { requestIdMiddleware } from '../middleware/requestId.js';

function resolveRealNginxBin(): string | null {
  const candidates = [process.env.NGINX_BIN, '/usr/sbin/nginx', '/usr/bin/nginx'].filter(
    (p): p is string => Boolean(p && p.trim())
  );
  for (const candidate of candidates) {
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      const check = spawnSync(candidate, ['-v'], { encoding: 'utf8' });
      const versionOutput = `${check.stdout ?? ''}${check.stderr ?? ''}`;
      if (check.status === 0 && /nginx version:/i.test(versionOutput)) {
        return candidate;
      }
    } catch {
      // continue checking next candidate
    }
  }
  return null;
}

const REAL_NGINX_BIN = resolveRealNginxBin();
if (process.env.REQUIRE_REAL_NGINX === 'true' && !REAL_NGINX_BIN) {
  throw new Error(
    'REQUIRE_REAL_NGINX=true but no real nginx binary was found (refusing to skip real Nginx tests).'
  );
}

function createUnitEnv(overrides: Record<string, string | undefined> = {}): AppEnv {
  const base: Record<string, string | undefined> = {
    NODE_ENV: 'test',
    PORT: '4000',
    HOST: '127.0.0.1',
    TRUST_PROXY_HOPS: '2',
    DATABASE_URL: 'postgresql://subvault_app:testpass123456@127.0.0.1:5432/subvault_unit',
    JWT_SECRET: 'unit_test_jwt_secret_minimum_thirty_two_characters_0001',
    COOKIE_SECRET: 'unit_test_cookie_secret_minimum_thirty_two_characters_0002',
    VAULT_KEK: 'unit_test_vault_kek_minimum_thirty_two_characters_0003',
    COOKIE_SECURE: 'false',
    LOG_LEVEL: 'silent',
    ...overrides,
  };
  // Delete keys explicitly passed as undefined so defaults take effect cleanly
  for (const [k, v] of Object.entries(base)) {
    if (v === undefined) {
      delete base[k];
    }
  }
  return loadEnv(base as NodeJS.ProcessEnv);
}

function buildTestApp(env: AppEnv): express.Express {
  const app = express();
  const trustProxyFn = createTrustProxyFn({
    trustProxyHops: env.TRUST_PROXY_HOPS,
    trustedProxyCidrs: env.TRUSTED_PROXY_CIDRS,
  });
  app.set('trust proxy', env.TRUST_PROXY_HOPS === 0 ? false : trustProxyFn);
  app.use(requestIdMiddleware);
  app.use(cookieParser(env.COOKIE_SECRET));
  app.use(express.json());
  app.use(
    createCsrfMiddleware({
      allowedOrigins: env.CORS_ORIGIN.split(',')
        .map((o) => o.trim())
        .filter(Boolean),
      trustProxyHops: env.TRUST_PROXY_HOPS,
      trustedProxyCidrs: env.TRUSTED_PROXY_CIDRS,
      trustProxyFn,
    })
  );

  app.get('/api/v1/probe', (req, res) => {
    res.status(200).json({ ok: true, ip: req.ip, protocol: req.protocol });
  });

  app.post('/api/v1/mutate', (_req, res) => {
    res.status(200).json({ ok: true });
  });

  app.patch('/api/v1/mutate', (_req, res) => {
    res.status(200).json({ ok: true });
  });

  app.use(errorHandler);
  return app;
}

function wrapWithSimulatedPeerIp(
  targetApp: express.Express,
  peerAddress: string
): express.Express {
  const wrapper = express();
  wrapper.use((req, res, next) => {
    Object.defineProperty(req.socket, 'remoteAddress', {
      value: peerAddress,
      configurable: true,
    });
    targetApp(req, res, next);
  });
  return wrapper;
}

function sendRawHttp(options: {
  port: number;
  path: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string;
}): Promise<{ status: number; bodyText: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: options.port,
        path: options.path,
        method: options.method ?? 'GET',
        headers: options.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            bodyText: Buffer.concat(chunks).toString('utf8'),
          });
        });
      }
    );
    req.on('error', reject);
    if (options.body !== undefined) {
      req.write(options.body);
    }
    req.end();
  });
}

describe('Dynamic Same-Origin CORS, Trusted Reverse Proxy & CSRF Protection (Unit)', () => {
  it('allows omitting CORS_ORIGIN in production/staging/test while defaulting TRUSTED_PROXY_CIDRS to loopback and rejecting wildcard "*"', () => {
    const prodNoCors = createUnitEnv({
      NODE_ENV: 'production',
      CORS_ORIGIN: undefined,
      PUBLIC_APP_URL: 'https://new-domain.example.com',
      COOKIE_SECURE: 'true',
    });
    expect(prodNoCors.CORS_ORIGIN).toBe('');
    expect(prodNoCors.TRUSTED_PROXY_CIDRS).toBe('loopback');

    expect(() =>
      createUnitEnv({
        NODE_ENV: 'production',
        CORS_ORIGIN: '*',
        PUBLIC_APP_URL: 'https://new-domain.example.com',
        COOKIE_SECURE: 'true',
      })
    ).toThrow(/CORS_ORIGIN must not be wildcard/);

    expect(() =>
      createUnitEnv({
        NODE_ENV: 'production',
        CORS_ORIGIN: 'https://app.example.com, *',
        PUBLIC_APP_URL: 'https://app.example.com',
        COOKIE_SECURE: 'true',
      })
    ).toThrow(/CORS_ORIGIN must not be wildcard/);

    expect(() =>
      createUnitEnv({
        TRUSTED_PROXY_CIDRS: 'not-a-valid-cidr',
      })
    ).toThrow(/TRUSTED_PROXY_CIDRS/);

    expect(() =>
      createUnitEnv({
        TRUSTED_PROXY_CIDRS: '0.0.0.0/0',
      })
    ).toThrow(/TRUSTED_PROXY_CIDRS/);

    expect(() =>
      createUnitEnv({
        EDGE_NET_SUBNET: '172.28.0.0',
      })
    ).toThrow(/EDGE_NET_SUBNET/);

    expect(() =>
      createUnitEnv({
        EDGE_NET_SUBNET: '0.0.0.0/0',
      })
    ).toThrow(/EDGE_NET_SUBNET/);

    expect(() =>
      createUnitEnv({
        TRUST_PROXY_HOPS: '1',
        EDGE_NET_SUBNET: '172.30.0.0/24',
        TRUSTED_PROXY_CIDRS: 'loopback,172.28.0.0/24',
      })
    ).toThrow(/EDGE_NET_SUBNET \(172\.30\.0\.0\/24\) is not covered by TRUSTED_PROXY_CIDRS/);

    expect(() =>
      createUnitEnv({
        TRUST_PROXY_HOPS: '2',
        EDGE_NET_SUBNET: '172.28.0.0/24',
        TRUSTED_PROXY_CIDRS: '',
      })
    ).toThrow(/EDGE_NET_SUBNET \(172\.28\.0\.0\/24\) is not covered by TRUSTED_PROXY_CIDRS/);

    const consistentDockerEnv = createUnitEnv({
      TRUST_PROXY_HOPS: '2',
      EDGE_NET_SUBNET: '172.30.0.0/24',
      TRUSTED_PROXY_CIDRS: 'loopback,172.30.0.0/24,192.168.2.10/32',
    });
    expect(consistentDockerEnv.EDGE_NET_SUBNET).toBe('172.30.0.0/24');
  });

  it('allows Same-Origin requests over HTTPS (domain & subdomain) behind trusted reverse proxy without static CORS_ORIGIN', async () => {
    const env = createUnitEnv({
      CORS_ORIGIN: '',
      TRUST_PROXY_HOPS: '2',
    });
    const app = buildTestApp(env);

    // 1. Primary HTTPS domain behind aaPanel/Nginx (Host + X-Forwarded-Proto)
    const domainRes = await request(app)
      .post('/api/v1/mutate')
      .set('Host', 'vault.example.com')
      .set('X-Forwarded-Proto', 'https')
      .set('Origin', 'https://vault.example.com')
      .send({});
    expect(domainRes.status).toBe(200);

    // 2. HTTPS subdomain with X-Forwarded-Host (even if internal Host differs)
    const subdomainRes = await request(app)
      .post('/api/v1/mutate')
      .set('Host', '127.0.0.1:4000')
      .set('X-Forwarded-Host', 'billing.eu.example.org')
      .set('X-Forwarded-Proto', 'https')
      .set('Origin', 'https://billing.eu.example.org')
      .send({});
    expect(subdomainRes.status).toBe(200);

    // 3. Same-Origin HTTPS via Referer when Origin header is absent
    const refererRes = await request(app)
      .post('/api/v1/mutate')
      .set('Host', 'app.example.org')
      .set('X-Forwarded-Proto', 'https')
      .set('Referer', 'https://app.example.org/settings?tab=smtp')
      .send({});
    expect(refererRes.status).toBe(200);
  });

  it('allows Same-Origin requests over HTTP when operating in HTTP/test/LAN environments', async () => {
    const env = createUnitEnv({
      NODE_ENV: 'test',
      CORS_ORIGIN: '',
      COOKIE_SECURE: 'false',
      TRUST_PROXY_HOPS: '1',
    });
    const app = buildTestApp(env);

    const res = await request(app)
      .post('/api/v1/mutate')
      .set('Host', 'staging.subvault.local')
      .set('X-Forwarded-Proto', 'http')
      .set('Origin', 'http://staging.subvault.local')
      .send({});
    expect(res.status).toBe(200);
  });

  it('allows Same-Origin requests using IP address and Port (IPv4 and IPv6)', async () => {
    const env = createUnitEnv({
      CORS_ORIGIN: '',
      TRUST_PROXY_HOPS: '1',
    });
    const app = buildTestApp(env);

    const ipv4Res = await request(app)
      .post('/api/v1/mutate')
      .set('Host', '192.168.2.251:1721')
      .set('X-Forwarded-Proto', 'http')
      .set('Origin', 'http://192.168.2.251:1721')
      .send({});
    expect(ipv4Res.status).toBe(200);

    const ipv4HttpsPortRes = await request(app)
      .post('/api/v1/mutate')
      .set('Host', '203.0.113.10:8443')
      .set('X-Forwarded-Proto', 'https')
      .set('Origin', 'https://203.0.113.10:8443')
      .send({});
    expect(ipv4HttpsPortRes.status).toBe(200);

    const ipv6Res = await request(app)
      .post('/api/v1/mutate')
      .set('Host', '[::1]:3000')
      .set('Origin', 'http://[::1]:3000')
      .send({});
    expect(ipv6Res.status).toBe(200);
  });

  it('rejects requests from an external domain Origin', async () => {
    const env = createUnitEnv({
      CORS_ORIGIN: '',
      TRUST_PROXY_HOPS: '2',
    });
    const app = buildTestApp(env);

    const res = await request(app)
      .post('/api/v1/mutate')
      .set('Host', 'vault.example.com')
      .set('X-Forwarded-Proto', 'https')
      .set('Origin', 'https://attacker.evil.com')
      .send({});

    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('CSRF_ORIGIN_MISMATCH');
  });

  it('rejects spoofed Origins that do not exactly match the Public Host, scheme, or port', async () => {
    const env = createUnitEnv({
      CORS_ORIGIN: '',
      TRUST_PROXY_HOPS: '1',
    });
    const app = buildTestApp(env);

    const cases = [
      // Lookalike suffix domain
      { host: 'app.example.com', proto: 'https', origin: 'https://app.example.com.evil.com' },
      // Subdomain mismatch
      { host: 'app.example.com', proto: 'https', origin: 'https://evil.app.example.com' },
      // Protocol mismatch (HTTP Origin against HTTPS public host)
      { host: 'app.example.com', proto: 'https', origin: 'http://app.example.com' },
      // Port mismatch
      { host: '192.168.2.251:1721', proto: 'http', origin: 'http://192.168.2.251:9999' },
      // Opaque "null" Origin
      { host: 'app.example.com', proto: 'https', origin: 'null' },
      // Non-HTTP scheme Origin
      { host: 'app.example.com', proto: 'https', origin: 'file:///etc/passwd' },
    ];

    for (const c of cases) {
      const res = await request(app)
        .post('/api/v1/mutate')
        .set('Host', c.host)
        .set('X-Forwarded-Proto', c.proto)
        .set('Origin', c.origin)
        .send({});
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('CSRF_ORIGIN_MISMATCH');
    }

    // Malformed Host / conflicting X-Forwarded-Host fails closed
    const spoofedHostAtRes = await request(app)
      .post('/api/v1/mutate')
      .set('Host', 'trusted.example.com@evil.com')
      .set('Origin', 'http://evil.com')
      .send({});
    expect(spoofedHostAtRes.status).toBe(403);
    expect(spoofedHostAtRes.body.error.code).toBe('CSRF_ORIGIN_MISMATCH');

    const conflictingXfhRes = await request(app)
      .post('/api/v1/mutate')
      .set('Host', 'app.example.com')
      .set('X-Forwarded-Host', 'evil.com, app.example.com')
      .set('X-Forwarded-Proto', 'https')
      .set('Origin', 'https://evil.com')
      .send({});
    expect(conflictingXfhRes.status).toBe(403);
    expect(conflictingXfhRes.body.error.code).toBe('CSRF_ORIGIN_MISMATCH');
  });

  it('rejects spoofed Forwarded headers from untrusted sources and ignores them in Express trust proxy', async () => {
    // Case A: Direct untrusted public peer IP (outside loopback/linklocal/uniquelocal)
    const mockUntrustedReq = {
      headers: {
        host: 'vault.example.com',
        'x-forwarded-host': 'evil.attacker.com',
        'x-forwarded-proto': 'https',
        origin: 'https://evil.attacker.com',
      },
      socket: {
        remoteAddress: '198.51.100.42',
        encrypted: false,
      },
    } as unknown as express.Request;

    expect(
      resolveRequestPublicOrigin(mockUntrustedReq, {
        trustProxyHops: 2,
        trustedProxyCidrs: 'loopback,linklocal,uniquelocal',
      })
    ).toBe('http://vault.example.com');

    // Also test middleware rejection over real HTTP when 127.0.0.1 is NOT in TRUSTED_PROXY_CIDRS
    const strictProxyEnv = createUnitEnv({
      CORS_ORIGIN: '',
      TRUST_PROXY_HOPS: '1',
      TRUSTED_PROXY_CIDRS: '10.250.0.1/32',
    });
    const strictApp = buildTestApp(strictProxyEnv);

    const untrustedForwardedRes = await request(strictApp)
      .post('/api/v1/mutate')
      .set('Host', 'vault.example.com')
      .set('X-Forwarded-Host', 'evil.attacker.com')
      .set('X-Forwarded-Proto', 'https')
      .set('Origin', 'https://evil.attacker.com')
      .send({});
    expect(untrustedForwardedRes.status).toBe(403);
    expect(untrustedForwardedRes.body.error.code).toBe('CSRF_ORIGIN_MISMATCH');

    // Express req.ip and req.protocol must also ignore forged X-Forwarded-* from untrusted peers
    const probeUntrusted = await request(strictApp)
      .get('/api/v1/probe')
      .set('X-Forwarded-For', '203.0.113.99')
      .set('X-Forwarded-Proto', 'https');
    expect(probeUntrusted.status).toBe(200);
    expect(probeUntrusted.body.protocol).toBe('http');
    expect(probeUntrusted.body.ip).not.toBe('203.0.113.99');

    // Case B: TRUST_PROXY_HOPS=0 disables all X-Forwarded-* trust even from loopback
    const noProxyEnv = createUnitEnv({
      CORS_ORIGIN: '',
      TRUST_PROXY_HOPS: '0',
    });
    const noProxyApp = buildTestApp(noProxyEnv);

    const noProxyRes = await request(noProxyApp)
      .post('/api/v1/mutate')
      .set('Host', 'vault.example.com')
      .set('X-Forwarded-Host', 'evil.attacker.com')
      .set('X-Forwarded-Proto', 'https')
      .set('Origin', 'https://evil.attacker.com')
      .send({});
    expect(noProxyRes.status).toBe(403);
    expect(noProxyRes.body.error.code).toBe('CSRF_ORIGIN_MISMATCH');

    // Case C: Client injects leftmost X-Forwarded-Proto beyond TRUST_PROXY_HOPS=1
    const oneHopEnv = createUnitEnv({
      CORS_ORIGIN: '',
      TRUST_PROXY_HOPS: '1',
    });
    const oneHopApp = buildTestApp(oneHopEnv);
    const hopLimitRes = await request(oneHopApp)
      .post('/api/v1/mutate')
      .set('Host', 'vault.example.com')
      .set('X-Forwarded-Proto', 'https, http')
      .set('Origin', 'https://vault.example.com')
      .send({});
    expect(hopLimitRes.status).toBe(403);
    expect(hopLimitRes.body.error.code).toBe('CSRF_ORIGIN_MISMATCH');
  });

  it('rejects requests carrying authentication cookies without a valid matching X-CSRF-Token even when Same-Origin matches', async () => {
    const env = createUnitEnv({ CORS_ORIGIN: '', TRUST_PROXY_HOPS: '1' });
    const app = buildTestApp(env);
    const csrfToken = generateCsrfToken();

    // 1. sv_access cookie without X-CSRF-Token header
    const missingHeader = await request(app)
      .patch('/api/v1/mutate')
      .set('Host', 'dynamic-domain.example.com')
      .set('X-Forwarded-Proto', 'https')
      .set('Origin', 'https://dynamic-domain.example.com')
      .set('Cookie', `${ACCESS_COOKIE_NAME}=fake.jwt.token; ${CSRF_COOKIE_NAME}=${csrfToken}`)
      .send({});
    expect(missingHeader.status).toBe(403);
    expect(missingHeader.body.error.code).toBe('CSRF_TOKEN_INVALID');

    // 2. sv_access cookie with mismatched X-CSRF-Token header
    const wrongHeader = await request(app)
      .patch('/api/v1/mutate')
      .set('Host', 'dynamic-domain.example.com')
      .set('X-Forwarded-Proto', 'https')
      .set('Origin', 'https://dynamic-domain.example.com')
      .set('Cookie', `${ACCESS_COOKIE_NAME}=fake.jwt.token; ${CSRF_COOKIE_NAME}=${csrfToken}`)
      .set('X-CSRF-Token', generateCsrfToken())
      .send({});
    expect(wrongHeader.status).toBe(403);
    expect(wrongHeader.body.error.code).toBe('CSRF_TOKEN_INVALID');

    // 3. sv_refresh cookie without sv_csrf cookie
    const missingCookie = await request(app)
      .post('/api/v1/mutate')
      .set('Host', 'dynamic-domain.example.com')
      .set('X-Forwarded-Proto', 'https')
      .set('Origin', 'https://dynamic-domain.example.com')
      .set('Cookie', `${REFRESH_COOKIE_NAME}=opaque-refresh-token`)
      .set('X-CSRF-Token', csrfToken)
      .send({});
    expect(missingCookie.status).toBe(403);
    expect(missingCookie.body.error.code).toBe('CSRF_TOKEN_INVALID');

    // 4. Auth cookie with both Origin and Referer omitted still enforces Double-Submit CSRF
    const omittedOriginNoCsrf = await request(app)
      .post('/api/v1/mutate')
      .set('Host', 'dynamic-domain.example.com')
      .set('X-Forwarded-Proto', 'https')
      .set('Cookie', `${ACCESS_COOKIE_NAME}=fake.jwt.token; ${CSRF_COOKIE_NAME}=${csrfToken}`)
      .send({});
    expect(omittedOriginNoCsrf.status).toBe(403);
    expect(omittedOriginNoCsrf.body.error.code).toBe('CSRF_TOKEN_INVALID');
  });

  it('permits Same-Origin requests carrying authentication cookies with a valid matching CSRF double-submit token', async () => {
    const env = createUnitEnv({ CORS_ORIGIN: '', TRUST_PROXY_HOPS: '2' });
    const app = buildTestApp(env);
    const csrfToken = generateCsrfToken();

    const okRes = await request(app)
      .patch('/api/v1/mutate')
      .set('Host', 'custom.client-panel.io')
      .set('X-Forwarded-Proto', 'https')
      .set('Origin', 'https://custom.client-panel.io')
      .set('Cookie', `${ACCESS_COOKIE_NAME}=fake.jwt.token; ${CSRF_COOKIE_NAME}=${csrfToken}`)
      .set('X-CSRF-Token', csrfToken)
      .send({});

    expect(okRes.status).toBe(200);
    expect(okRes.body).toEqual({ ok: true });
  });

  it('preserves safe GET, HEAD, and OPTIONS behavior and enforces dynamic Same-Origin + optional CORS allowlist in createApp without wildcard "*"', async () => {
    const env = createUnitEnv({
      CORS_ORIGIN: 'https://partner-portal.example.org',
      TRUST_PROXY_HOPS: '2',
    });
    const fakeDbRuntime = {
      pool: { query: async () => ({ rows: [{ ok: 1 }] }) },
      db: {},
    } as unknown as DbRuntime;

    const app = createApp({ env, dbRuntime: fakeDbRuntime });

    // Safe GET with auth cookie & no X-CSRF-Token succeeds; dynamic Same-Origin gets exact CORS header
    const sameOriginGet = await request(app)
      .get('/api/v1/health/live')
      .set('Host', 'new-tenant.example.com')
      .set('X-Forwarded-Proto', 'https')
      .set('Origin', 'https://new-tenant.example.com')
      .set('Cookie', `${ACCESS_COOKIE_NAME}=fake.jwt.token`);
    expect(sameOriginGet.status).toBe(200);
    expect(sameOriginGet.headers['access-control-allow-origin']).toBe(
      'https://new-tenant.example.com'
    );
    expect(sameOriginGet.headers['access-control-allow-credentials']).toBe('true');

    // HEAD request remains permitted
    const headRes = await request(app)
      .head('/api/v1/health/live')
      .set('Host', 'new-tenant.example.com')
      .set('X-Forwarded-Proto', 'https')
      .set('Cookie', `${ACCESS_COOKIE_NAME}=fake.jwt.token`);
    expect(headRes.status).toBe(200);

    // OPTIONS preflight for dynamic Same-Origin returns 204 with exact Origin (never "*")
    const sameOriginOptions = await request(app)
      .options('/api/v1/auth/login')
      .set('Host', '192.168.10.25:1721')
      .set('X-Forwarded-Proto', 'http')
      .set('Origin', 'http://192.168.10.25:1721')
      .set('Access-Control-Request-Method', 'POST');
    expect(sameOriginOptions.status).toBe(204);
    expect(sameOriginOptions.headers['access-control-allow-origin']).toBe(
      'http://192.168.10.25:1721'
    );
    expect(sameOriginOptions.headers['access-control-allow-credentials']).toBe('true');

    // Optional CORS_ORIGIN allowlist entry is also permitted
    const allowlistOptions = await request(app)
      .options('/api/v1/auth/login')
      .set('Host', 'new-tenant.example.com')
      .set('X-Forwarded-Proto', 'https')
      .set('Origin', 'https://partner-portal.example.org')
      .set('Access-Control-Request-Method', 'POST');
    expect(allowlistOptions.status).toBe(204);
    expect(allowlistOptions.headers['access-control-allow-origin']).toBe(
      'https://partner-portal.example.org'
    );

    // Untrusted external Origin gets NO Access-Control-Allow-Origin on GET or OPTIONS
    const untrustedGet = await request(app)
      .get('/api/v1/health/live')
      .set('Host', 'new-tenant.example.com')
      .set('X-Forwarded-Proto', 'https')
      .set('Origin', 'https://evil.external.test');
    expect(untrustedGet.status).toBe(200);
    expect(untrustedGet.headers['access-control-allow-origin']).toBeUndefined();
    expect(untrustedGet.headers['access-control-allow-credentials']).toBeUndefined();

    const untrustedOptions = await request(app)
      .options('/api/v1/auth/login')
      .set('Host', 'new-tenant.example.com')
      .set('X-Forwarded-Proto', 'https')
      .set('Origin', 'https://evil.external.test')
      .set('Access-Control-Request-Method', 'POST');
    expect(untrustedOptions.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('verifies docker/nginx/default.conf restricts X-Forwarded-Proto to trusted upstream proxies and blocks direct-port spoofing', () => {
    const currentDir = path.dirname(fileURLToPath(import.meta.url));
    const nginxConf = fs.readFileSync(
      path.resolve(currentDir, '../../../docker/nginx/default.conf'),
      'utf8'
    );
    const entrypointScript = fs.readFileSync(
      path.resolve(currentDir, '../../../docker/nginx/15-configure-trusted-proxies.sh'),
      'utf8'
    );

    expect(nginxConf).toContain('geo $subvault_trusted_upstream_proxy');
    expect(nginxConf).toContain('default 0;');
    expect(nginxConf).toContain('127.0.0.1/32 1;');
    expect(nginxConf).toContain('::1/128 1;');
    expect(nginxConf).not.toContain('172.28.0.1/32');
    expect(nginxConf).not.toContain('0.0.0.0/0 1;');
    expect(nginxConf).not.toContain('10.0.0.0/8');
    expect(nginxConf).not.toContain('192.168.0.0/16');
    expect(nginxConf).not.toContain('172.16.0.0/12');
    expect(nginxConf).toContain(
      'map "$subvault_trusted_upstream_proxy:$http_x_forwarded_proto" $subvault_forwarded_proto'
    );
    expect(nginxConf).toContain('default $scheme;');
    expect(nginxConf).toContain('proxy_set_header Host $http_host;');
    expect(nginxConf).toContain('proxy_set_header X-Forwarded-Host $http_host;');
    expect(nginxConf).toContain('proxy_set_header X-Forwarded-Proto $subvault_forwarded_proto;');
    expect(entrypointScript).toContain('TRUSTED_UPSTREAM_PROXY_CIDRS');
    expect(entrypointScript).toContain('-t -c');
    expect(entrypointScript).toContain('mv -f "$STAGED_TARGET" "$CONF_FILE"');
    expect(entrypointScript).not.toContain('cp "$TMP_CONF" "$CONF_FILE"');
  });

  it('validates shell/CIDR parsing in 15-configure-trusted-proxies.sh and preserves original config on invalid CIDR or nginx -t error without claiming real nginx -t success', () => {
    const currentDir = path.dirname(fileURLToPath(import.meta.url));
    const scriptPath = path.resolve(
      currentDir,
      '../../../docker/nginx/15-configure-trusted-proxies.sh'
    );
    const defaultConfRaw = fs.readFileSync(
      path.resolve(currentDir, '../../../docker/nginx/default.conf'),
      'utf8'
    );

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'subvault-nginx-shell-test-'));
    try {
      const confDir = path.join(tmpDir, 'conf.d');
      fs.mkdirSync(confDir, { recursive: true });
      const confFile = path.join(confDir, 'default.conf');
      const testableDefaultConf = defaultConfRaw.replace(/subvault-api:4000/g, '127.0.0.1:4000');
      const mainNginxConf = path.join(tmpDir, 'nginx.conf');
      fs.writeFileSync(
        mainNginxConf,
        [
          `pid ${path.join(tmpDir, 'nginx.pid')};`,
          'events { worker_connections 64; }',
          'http {',
          `  include ${confDir}/*.conf;`,
          '}',
        ].join('\n'),
        'utf8'
      );

      // Failing nginx mock is used strictly to verify error-path preservation when nginx -t exits non-zero;
      // real nginx -t success is tested exclusively in the separate Real Nginx test block below.
      const failingNginx = path.join(tmpDir, 'fail-nginx.sh');
      fs.writeFileSync(failingNginx, '#!/bin/sh\necho "simulated nginx -t failure" >&2\nexit 1\n', {
        mode: 0o755,
      });

      const resetConfWithMode = (mode = 0o640) => {
        fs.writeFileSync(confFile, testableDefaultConf, 'utf8');
        fs.chmodSync(confFile, mode);
        return fs.statSync(confFile);
      };

      // 1. Empty TRUSTED_UPSTREAM_PROXY_CIDRS exits 0 immediately without invoking nginx or touching default.conf
      const emptyBeforeStat = resetConfWithMode(0o640);
      const emptyRes = spawnSync('/bin/sh', [scriptPath], {
        env: {
          ...process.env,
          CONF_FILE: confFile,
          NGINX_MAIN_CONF: mainNginxConf,
          NGINX_BIN: failingNginx, // proves nginx is never invoked when env is empty
          TRUSTED_UPSTREAM_PROXY_CIDRS: '',
        },
        encoding: 'utf8',
      });
      expect(emptyRes.status).toBe(0);
      const emptyAfterStat = fs.statSync(confFile);
      expect(fs.readFileSync(confFile, 'utf8')).toBe(testableDefaultConf);
      expect(emptyAfterStat.ino).toBe(emptyBeforeStat.ino);
      expect(emptyAfterStat.mode & 0o777).toBe(0o640);
      expect(emptyAfterStat.uid).toBe(emptyBeforeStat.uid);
      expect(emptyAfterStat.gid).toBe(emptyBeforeStat.gid);

      // 2. Invalid CIDRs fail during shell/awk validation before nginx -t and leave default.conf untouched
      const invalidInputs = [
        '999.1.2.3/24',
        '192.168.1.0/33',
        '0.0.0.0/0',
        '::/0',
        '::1/129',
        '192.168.01.1/32',
        '127.0.0.1/32;evil',
        'proxy.example.com',
        'none,192.168.2.10/32',
        ',',
      ];
      for (const badCidrs of invalidInputs) {
        const beforeStat = resetConfWithMode(0o644);
        const res = spawnSync('/bin/sh', [scriptPath], {
          env: {
            ...process.env,
            CONF_FILE: confFile,
            NGINX_MAIN_CONF: mainNginxConf,
            NGINX_BIN: failingNginx,
            TRUSTED_UPSTREAM_PROXY_CIDRS: badCidrs,
          },
          encoding: 'utf8',
        });
        expect(res.status).not.toBe(0);
        expect(res.stderr).not.toContain("failed 'nginx -t'");
        const afterStat = fs.statSync(confFile);
        expect(fs.readFileSync(confFile, 'utf8')).toBe(testableDefaultConf);
        expect(afterStat.ino).toBe(beforeStat.ino);
        expect(afterStat.mode & 0o777).toBe(0o644);
        expect(fs.readdirSync(confDir)).toEqual(['default.conf']);
      }

      // 3. Non-zero nginx -t aborts before atomic mv and preserves default.conf byte-for-byte & same inode
      const failBeforeStat = resetConfWithMode(0o640);
      const failTestRes = spawnSync('/bin/sh', [scriptPath], {
        env: {
          ...process.env,
          CONF_FILE: confFile,
          NGINX_MAIN_CONF: mainNginxConf,
          NGINX_BIN: failingNginx,
          TRUSTED_UPSTREAM_PROXY_CIDRS: '192.168.2.10/32',
        },
        encoding: 'utf8',
      });
      expect(failTestRes.status).not.toBe(0);
      expect(failTestRes.stderr).toContain("failed 'nginx -t'");
      const failAfterStat = fs.statSync(confFile);
      expect(fs.readFileSync(confFile, 'utf8')).toBe(testableDefaultConf);
      expect(failAfterStat.ino).toBe(failBeforeStat.ino);
      expect(failAfterStat.mode & 0o777).toBe(0o640);
      expect(fs.readdirSync(confDir)).toEqual(['default.conf']);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it.runIf(Boolean(REAL_NGINX_BIN))(
    'executes 15-configure-trusted-proxies.sh against REAL nginx -t (empty, IPv4, IPv6, none, and real nginx -t failure)',
    () => {
      const currentDir = path.dirname(fileURLToPath(import.meta.url));
      const scriptPath = path.resolve(
        currentDir,
        '../../../docker/nginx/15-configure-trusted-proxies.sh'
      );
      const defaultConfRaw = fs.readFileSync(
        path.resolve(currentDir, '../../../docker/nginx/default.conf'),
        'utf8'
      );

      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'subvault-real-nginx-script-test-'));
      try {
        const confDir = path.join(tmpDir, 'conf.d');
        fs.mkdirSync(confDir, { recursive: true });
        for (const sub of ['body', 'proxy', 'fastcgi', 'uwsgi', 'scgi']) {
          fs.mkdirSync(path.join(tmpDir, sub), { recursive: true });
        }
        const confFile = path.join(confDir, 'default.conf');
        const testableDefaultConf = defaultConfRaw.replace(/subvault-api:4000/g, '127.0.0.1:4000');
        const mainNginxConf = path.join(tmpDir, 'nginx.conf');
        fs.writeFileSync(
          mainNginxConf,
          [
            `pid ${path.join(tmpDir, 'nginx.pid')};`,
            'events { worker_connections 64; }',
            'http {',
            `  client_body_temp_path ${path.join(tmpDir, 'body')};`,
            `  proxy_temp_path ${path.join(tmpDir, 'proxy')};`,
            `  fastcgi_temp_path ${path.join(tmpDir, 'fastcgi')};`,
            `  uwsgi_temp_path ${path.join(tmpDir, 'uwsgi')};`,
            `  scgi_temp_path ${path.join(tmpDir, 'scgi')};`,
            '  access_log off;',
            `  error_log ${path.join(tmpDir, 'error.log')} warn;`,
            `  include ${confDir}/*.conf;`,
            '}',
          ].join('\n'),
          'utf8'
        );

        const resetConfWithMode = (mode = 0o640) => {
          fs.writeFileSync(confFile, testableDefaultConf, 'utf8');
          fs.chmodSync(confFile, mode);
          return fs.statSync(confFile);
        };

        // 0. Empty TRUSTED_UPSTREAM_PROXY_CIDRS leaves default.conf untouched and valid under REAL nginx -t
        const emptyBeforeStat = resetConfWithMode(0o640);
        const emptyRes = spawnSync('/bin/sh', [scriptPath], {
          env: {
            ...process.env,
            CONF_FILE: confFile,
            NGINX_MAIN_CONF: mainNginxConf,
            NGINX_BIN: REAL_NGINX_BIN!,
            TRUSTED_UPSTREAM_PROXY_CIDRS: '',
          },
          encoding: 'utf8',
        });
        expect(emptyRes.status).toBe(0);
        const emptyAfterStat = fs.statSync(confFile);
        expect(fs.readFileSync(confFile, 'utf8')).toBe(testableDefaultConf);
        expect(emptyAfterStat.ino).toBe(emptyBeforeStat.ino);
        expect(emptyAfterStat.mode & 0o777).toBe(0o640);
        expect(emptyAfterStat.uid).toBe(emptyBeforeStat.uid);
        expect(emptyAfterStat.gid).toBe(emptyBeforeStat.gid);
        expect(fs.readdirSync(confDir)).toEqual(['default.conf']);
        expect(spawnSync(REAL_NGINX_BIN!, ['-t', '-c', mainNginxConf]).status).toBe(0);

        // 1. Valid IPv4 CIDR passes REAL nginx -t, atomically swaps via mv (new inode), and preserves mode/owner
        const ipv4BeforeStat = resetConfWithMode(0o640);
        const ipv4Res = spawnSync('/bin/sh', [scriptPath], {
          env: {
            ...process.env,
            CONF_FILE: confFile,
            NGINX_MAIN_CONF: mainNginxConf,
            NGINX_BIN: REAL_NGINX_BIN!,
            TRUSTED_UPSTREAM_PROXY_CIDRS: '192.168.2.10/32',
          },
          encoding: 'utf8',
        });
        expect(ipv4Res.status).toBe(0);
        const ipv4AfterStat = fs.statSync(confFile);
        expect(fs.readFileSync(confFile, 'utf8')).toContain('192.168.2.10/32 1;');
        expect(ipv4AfterStat.ino).not.toBe(ipv4BeforeStat.ino);
        expect(ipv4AfterStat.mode & 0o777).toBe(0o640);
        expect(ipv4AfterStat.uid).toBe(ipv4BeforeStat.uid);
        expect(ipv4AfterStat.gid).toBe(ipv4BeforeStat.gid);
        expect(fs.readdirSync(confDir)).toEqual(['default.conf']);
        expect(spawnSync(REAL_NGINX_BIN!, ['-t', '-c', mainNginxConf]).status).toBe(0);

        // 2. Valid IPv6 CIDRs pass REAL nginx -t, atomically swap via mv, and preserve mode/owner
        const ipv6BeforeStat = resetConfWithMode(0o644);
        const ipv6Res = spawnSync('/bin/sh', [scriptPath], {
          env: {
            ...process.env,
            CONF_FILE: confFile,
            NGINX_MAIN_CONF: mainNginxConf,
            NGINX_BIN: REAL_NGINX_BIN!,
            TRUSTED_UPSTREAM_PROXY_CIDRS: '2001:db8::/64, ::1/128',
          },
          encoding: 'utf8',
        });
        expect(ipv6Res.status).toBe(0);
        const ipv6AfterStat = fs.statSync(confFile);
        const ipv6Conf = fs.readFileSync(confFile, 'utf8');
        expect(ipv6Conf).toContain('2001:db8::/64 1;');
        expect(ipv6Conf).toContain('::1/128 1;');
        expect(ipv6AfterStat.ino).not.toBe(ipv6BeforeStat.ino);
        expect(ipv6AfterStat.mode & 0o777).toBe(0o644);
        expect(ipv6AfterStat.uid).toBe(ipv6BeforeStat.uid);
        expect(ipv6AfterStat.gid).toBe(ipv6BeforeStat.gid);
        expect(fs.readdirSync(confDir)).toEqual(['default.conf']);
        expect(spawnSync(REAL_NGINX_BIN!, ['-t', '-c', mainNginxConf]).status).toBe(0);

        // 3. "none" removes all upstream trust entries, passes REAL nginx -t, and preserves mode/owner
        const noneBeforeStat = fs.statSync(confFile);
        const noneRes = spawnSync('/bin/sh', [scriptPath], {
          env: {
            ...process.env,
            CONF_FILE: confFile,
            NGINX_MAIN_CONF: mainNginxConf,
            NGINX_BIN: REAL_NGINX_BIN!,
            TRUSTED_UPSTREAM_PROXY_CIDRS: 'NONE',
          },
          encoding: 'utf8',
        });
        expect(noneRes.status).toBe(0);
        const noneAfterStat = fs.statSync(confFile);
        const noneConf = fs.readFileSync(confFile, 'utf8');
        expect(noneConf).toContain('default 0;');
        expect(noneConf).not.toContain('2001:db8::/64 1;');
        expect(noneConf).not.toContain('127.0.0.1/32 1;');
        expect(noneAfterStat.ino).not.toBe(noneBeforeStat.ino);
        expect(noneAfterStat.mode & 0o777).toBe(0o644);
        expect(noneAfterStat.uid).toBe(noneBeforeStat.uid);
        expect(noneAfterStat.gid).toBe(noneBeforeStat.gid);
        expect(fs.readdirSync(confDir)).toEqual(['default.conf']);
        expect(spawnSync(REAL_NGINX_BIN!, ['-t', '-c', mainNginxConf]).status).toBe(0);

        // 4. REAL nginx -t failure (sibling invalid directive rejected by actual nginx binary)
        // must fail non-zero and preserve default.conf byte-for-byte & same inode
        const brokenBeforeStat = resetConfWithMode(0o640);
        const brokenSibling = path.join(confDir, 'broken.conf');
        fs.writeFileSync(brokenSibling, 'invalid_subvault_directive_for_real_nginx_t;\n', 'utf8');
        const realFailRes = spawnSync('/bin/sh', [scriptPath], {
          env: {
            ...process.env,
            CONF_FILE: confFile,
            NGINX_MAIN_CONF: mainNginxConf,
            NGINX_BIN: REAL_NGINX_BIN!,
            TRUSTED_UPSTREAM_PROXY_CIDRS: '192.168.2.10/32',
          },
          encoding: 'utf8',
        });
        expect(realFailRes.status).not.toBe(0);
        expect(realFailRes.stderr).toContain("failed 'nginx -t'");
        const brokenAfterStat = fs.statSync(confFile);
        expect(fs.readFileSync(confFile, 'utf8')).toBe(testableDefaultConf);
        expect(brokenAfterStat.ino).toBe(brokenBeforeStat.ino);
        expect(brokenAfterStat.mode & 0o777).toBe(0o640);
        expect(fs.readdirSync(confDir).sort()).toEqual(['broken.conf', 'default.conf']);
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    }
  );

  it('rejects requests from untrusted private-network addresses (RFC1918, ULA, link-local) and fails closed on insufficient proxy trust', async () => {
    // 1. Default TRUSTED_PROXY_CIDRS ("loopback") must NOT trust any RFC1918/private/link-local peer
    const defaultEnv = createUnitEnv({
      CORS_ORIGIN: '',
      TRUST_PROXY_HOPS: '2',
      TRUSTED_PROXY_CIDRS: undefined,
    });
    const baseApp = buildTestApp(defaultEnv);

    const untrustedPrivatePeers = [
      '10.0.0.5',
      '172.16.5.10',
      '172.17.0.9',
      '172.28.0.3', // even Docker edge_net is untrusted unless explicitly configured
      '192.168.1.50',
      '169.254.169.254',
      'fd00::1',
      '::ffff:192.168.1.50',
      '::ffff:10.0.0.5',
    ];

    for (const peerIp of untrustedPrivatePeers) {
      const peerApp = wrapWithSimulatedPeerIp(baseApp, peerIp);

      const mutateRes = await request(peerApp)
        .post('/api/v1/mutate')
        .set('Host', 'vault.example.com')
        .set('X-Forwarded-Proto', 'https')
        .set('X-Forwarded-Host', 'spoofed.example.com')
        .set('Origin', 'https://vault.example.com')
        .send({});
      expect(mutateRes.status).toBe(403);
      expect(mutateRes.body.error.code).toBe('CSRF_ORIGIN_MISMATCH');

      const probeRes = await request(peerApp)
        .get('/api/v1/probe')
        .set('X-Forwarded-For', '203.0.113.55')
        .set('X-Forwarded-Proto', 'https');
      expect(probeRes.status).toBe(200);
      expect(probeRes.body.protocol).toBe('http');
      expect(probeRes.body.ip).not.toBe('203.0.113.55');
    }

    // 2. Docker-scoped configuration ("loopback,172.28.0.0/24") rejects unrelated private subnets in X-Forwarded-For
    const dockerEnv = createUnitEnv({
      CORS_ORIGIN: '',
      TRUST_PROXY_HOPS: '2',
      TRUSTED_PROXY_CIDRS: 'loopback,172.28.0.0/24',
    });
    const dockerEdgeApp = wrapWithSimulatedPeerIp(buildTestApp(dockerEnv), '172.28.0.3');

    // Edge Nginx (172.28.0.3) receives traffic directly from untrusted RFC1918 IP 10.99.0.5 (which forged XFF: 8.8.8.8)
    const probeUntrustedXff = await request(dockerEdgeApp)
      .get('/api/v1/probe')
      .set('X-Forwarded-For', '8.8.8.8, 10.99.0.5')
      .set('X-Forwarded-Proto', 'http');
    expect(probeUntrustedXff.status).toBe(200);
    expect(probeUntrustedXff.body.ip).toBe('10.99.0.5');

    // Hop-by-hop XFF verification stops at untrusted 10.99.0.5 (1 verified hop, not 2), so leftmost forged proto is ignored
    const forgedMultiProto = await request(dockerEdgeApp)
      .post('/api/v1/mutate')
      .set('Host', 'vault.example.com')
      .set('X-Forwarded-For', '10.99.0.5')
      .set('X-Forwarded-Proto', 'https, http')
      .set('Origin', 'https://vault.example.com')
      .send({});
    expect(forgedMultiProto.status).toBe(403);
    expect(forgedMultiProto.body.error.code).toBe('CSRF_ORIGIN_MISMATCH');

    // 3. Insufficient proxy trust (empty TRUSTED_PROXY_CIDRS) fails safely even when TRUST_PROXY_HOPS > 0
    const emptyTrustEnv = createUnitEnv({
      CORS_ORIGIN: '',
      TRUST_PROXY_HOPS: '2',
      TRUSTED_PROXY_CIDRS: '',
    });
    const emptyTrustApp = wrapWithSimulatedPeerIp(buildTestApp(emptyTrustEnv), '172.28.0.3');
    const emptyTrustRes = await request(emptyTrustApp)
      .post('/api/v1/mutate')
      .set('Host', 'vault.example.com')
      .set('X-Forwarded-Proto', 'https')
      .set('Origin', 'https://vault.example.com')
      .send({});
    expect(emptyTrustRes.status).toBe(403);
    expect(emptyTrustRes.body.error.code).toBe('CSRF_ORIGIN_MISMATCH');
  });

  it('rejects a request reaching Edge Nginx directly with a forged X-Forwarded-Proto header', async () => {
    const dockerEnv = createUnitEnv({
      CORS_ORIGIN: '',
      TRUST_PROXY_HOPS: '2',
      TRUSTED_PROXY_CIDRS: 'loopback,172.28.0.0/24',
    });
    const fakeDbRuntime = {
      pool: { query: async () => ({ rows: [{ ok: 1 }] }) },
      db: {},
    } as unknown as DbRuntime;
    const expressApp = createApp({ env: dockerEnv, dbRuntime: fakeDbRuntime });

    // Step A: Edge Nginx receives a direct client request (e.g., 192.168.2.99 or 203.0.113.50)
    // claiming X-Forwarded-Proto: https on published HTTP port 1721.
    // Because geo $subvault_trusted_upstream_proxy is 0, Edge Nginx overwrites X-Forwarded-Proto to $scheme ("http").
    const edgeProxiedApp = wrapWithSimulatedPeerIp(expressApp, '172.28.0.3');
    const forgedDirectToEdge = await request(edgeProxiedApp)
      .post('/api/v1/auth/login')
      .set('Host', 'vault.example.com')
      .set('X-Forwarded-Host', 'vault.example.com')
      .set('X-Forwarded-Proto', 'http') // Edge Nginx forced $scheme=http despite client forging https
      .set('X-Forwarded-For', '203.0.113.50')
      .set('Origin', 'https://vault.example.com')
      .send({ email: 'admin@example.com', password: 'Password123!' });

    expect(forgedDirectToEdge.status).toBe(403);
    expect(forgedDirectToEdge.body.error.code).toBe('CSRF_ORIGIN_MISMATCH');
    expect(forgedDirectToEdge.headers['access-control-allow-origin']).toBeUndefined();
  });

  it.runIf(Boolean(REAL_NGINX_BIN))(
    'runs REAL Nginx -> Express E2E verifying untrusted peer forging X-Forwarded-Proto: https is stripped and rejected',
    async () => {
      const currentDir = path.dirname(fileURLToPath(import.meta.url));
      const baseNginxConf = fs.readFileSync(
        path.resolve(currentDir, '../../../docker/nginx/default.conf'),
        'utf8'
      );

      const expressServer = http.createServer(
        wrapWithSimulatedPeerIp(
          buildTestApp(
            createUnitEnv({
              CORS_ORIGIN: '',
              TRUST_PROXY_HOPS: '2',
              TRUSTED_PROXY_CIDRS: 'loopback',
            })
          ),
          '127.0.0.1'
        )
      );
      await new Promise<void>((resolve) => expressServer.listen(0, '127.0.0.1', () => resolve()));
      const expressPort = (expressServer.address() as { port: number }).port;

      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'subvault-nginx-test-'));
      let nginxProc: ChildProcess | null = null;
      try {
        const probeSock = http.createServer();
        await new Promise<void>((resolve) => probeSock.listen(0, '127.0.0.1', () => resolve()));
        const nginxPort = (probeSock.address() as { port: number }).port;
        await new Promise<void>((resolve) => probeSock.close(() => resolve()));

        // Transform default.conf into an isolated unprivileged nginx test config where 127.0.0.1 is untrusted
        const untrustedSiteConf = baseNginxConf
          .replace(/listen 80;/, `listen 127.0.0.1:${nginxPort};`)
          .replace(/127\.0\.0\.1\/32 1;\n/, '')
          .replace(/::1\/128 1;\n/, '')
          .replace(/http:\/\/subvault-api:4000;/, `http://127.0.0.1:${expressPort};`);

        fs.writeFileSync(path.join(tmpDir, 'site.conf'), untrustedSiteConf, 'utf8');
        fs.writeFileSync(
          path.join(tmpDir, 'nginx.conf'),
          [
            `pid ${path.join(tmpDir, 'nginx.pid')};`,
            'events { worker_connections 64; }',
            'http {',
            `  client_body_temp_path ${path.join(tmpDir, 'body')};`,
            `  proxy_temp_path ${path.join(tmpDir, 'proxy')};`,
            `  fastcgi_temp_path ${path.join(tmpDir, 'fastcgi')};`,
            `  uwsgi_temp_path ${path.join(tmpDir, 'uwsgi')};`,
            `  scgi_temp_path ${path.join(tmpDir, 'scgi')};`,
            `  access_log off;`,
            `  error_log ${path.join(tmpDir, 'error.log')} warn;`,
            `  include ${path.join(tmpDir, 'site.conf')};`,
            '}',
          ].join('\n'),
          'utf8'
        );

        nginxProc = spawn(
          REAL_NGINX_BIN!,
          ['-g', 'daemon off;', '-c', path.join(tmpDir, 'nginx.conf')],
          { stdio: 'ignore' }
        );

        for (let i = 0; i < 30; i += 1) {
          try {
            const probe = await fetch(`http://127.0.0.1:${nginxPort}/api/v1/probe`);
            if (probe.ok) break;
          } catch {
            await new Promise((r) => setTimeout(r, 50));
          }
        }

        const realNginxRes = await sendRawHttp({
          port: nginxPort,
          path: '/api/v1/mutate',
          method: 'POST',
          headers: {
            Host: 'vault.example.com',
            'X-Forwarded-Proto': 'https',
            Origin: 'https://vault.example.com',
            'Content-Type': 'application/json',
            'Content-Length': '2',
          },
          body: '{}',
        });
        expect(realNginxRes.status).toBe(403);
        const body = JSON.parse(realNginxRes.bodyText) as { error?: { code?: string } };
        expect(body.error?.code).toBe('CSRF_ORIGIN_MISMATCH');
      } finally {
        if (nginxProc) {
          nginxProc.kill('SIGTERM');
          await new Promise<void>((resolve) => {
            nginxProc!.once('exit', () => resolve());
            setTimeout(resolve, 1000);
          });
        }
        await new Promise<void>((resolve) => expressServer.close(() => resolve()));
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    }
  );

  it('supports the legitimate aaPanel -> Edge Nginx -> Express HTTPS chain and legitimate HTTP/HTTPS deployments', async () => {
    const dockerEnv = createUnitEnv({
      NODE_ENV: 'production',
      CORS_ORIGIN: '',
      PUBLIC_APP_URL: 'https://vault.customer.com',
      COOKIE_SECURE: 'true',
      TRUST_PROXY_HOPS: '2',
      TRUSTED_PROXY_CIDRS: 'loopback,172.28.0.0/24',
    });
    const fakeDbRuntime = {
      pool: { query: async () => ({ rows: [{ ok: 1 }] }) },
      db: {},
    } as unknown as DbRuntime;

    const app = createApp({ env: dockerEnv, dbRuntime: fakeDbRuntime });
    // Express receives connection from Edge Nginx (172.28.0.3) on edge_net,
    // while Edge Nginx received aaPanel connection via edge_net gateway (172.28.0.1)
    const edgeNginxPeerApp = wrapWithSimulatedPeerIp(app, '172.28.0.3');
    const csrfToken = generateCsrfToken();

    // 1. Legitimate aaPanel -> Edge Nginx -> Express HTTPS GET + OPTIONS + CSRF-protected mutation
    const getRes = await request(edgeNginxPeerApp)
      .get('/api/v1/health/live')
      .set('Host', 'vault.customer.com')
      .set('X-Forwarded-Host', 'vault.customer.com')
      .set('X-Forwarded-Proto', 'https')
      .set('X-Forwarded-For', '203.0.113.77, 172.28.0.1')
      .set('Origin', 'https://vault.customer.com');
    expect(getRes.status).toBe(200);
    expect(getRes.headers['access-control-allow-origin']).toBe('https://vault.customer.com');
    expect(getRes.headers['access-control-allow-credentials']).toBe('true');

    // Verify req.ip and req.protocol through buildTestApp simulating exact aaPanel -> Edge Nginx -> Express headers
    const probeApp = wrapWithSimulatedPeerIp(buildTestApp(dockerEnv), '172.28.0.3');
    const probeRes = await request(probeApp)
      .get('/api/v1/probe')
      .set('Host', 'vault.customer.com')
      .set('X-Forwarded-Host', 'vault.customer.com')
      .set('X-Forwarded-Proto', 'https')
      .set('X-Forwarded-For', '203.0.113.77, 172.28.0.1');
    expect(probeRes.status).toBe(200);
    expect(probeRes.body.protocol).toBe('https');
    expect(probeRes.body.ip).toBe('203.0.113.77');

    const httpsMutation = await request(probeApp)
      .patch('/api/v1/mutate')
      .set('Host', 'sub.customer.com')
      .set('X-Forwarded-Host', 'sub.customer.com')
      .set('X-Forwarded-Proto', 'https')
      .set('X-Forwarded-For', '203.0.113.77, 172.28.0.1')
      .set('Origin', 'https://sub.customer.com')
      .set('Cookie', `${ACCESS_COOKIE_NAME}=fake.jwt.token; ${CSRF_COOKIE_NAME}=${csrfToken}`)
      .set('X-CSRF-Token', csrfToken)
      .send({});
    expect(httpsMutation.status).toBe(200);

    // 2. Legitimate direct HTTP LAN deployment (e.g., CasaOS http://192.168.2.251:1721 -> Edge Nginx -> Express)
    const lanHttpEnv = createUnitEnv({
      NODE_ENV: 'production',
      CORS_ORIGIN: '',
      PUBLIC_APP_URL: 'http://192.168.2.251:1721',
      COOKIE_SECURE: 'false',
      TRUST_PROXY_HOPS: '1',
      TRUSTED_PROXY_CIDRS: 'loopback,172.28.0.0/24',
    });
    const lanApp = wrapWithSimulatedPeerIp(buildTestApp(lanHttpEnv), '172.28.0.3');
    const lanMutation = await request(lanApp)
      .post('/api/v1/mutate')
      .set('Host', '192.168.2.251:1721')
      .set('X-Forwarded-Host', '192.168.2.251:1721')
      .set('X-Forwarded-Proto', 'http')
      .set('X-Forwarded-For', '192.168.2.50')
      .set('Origin', 'http://192.168.2.251:1721')
      .set('Cookie', `${ACCESS_COOKIE_NAME}=fake.jwt.token; ${CSRF_COOKIE_NAME}=${csrfToken}`)
      .set('X-CSRF-Token', csrfToken)
      .send({});
    expect(lanMutation.status).toBe(200);

    // 3. Verified non-172.28.0.1 aaPanel source IP on LAN (e.g., 192.168.2.10/32)
    // vs untrusted LAN neighbor (192.168.2.99)
    const lanAaPanelEnv = createUnitEnv({
      NODE_ENV: 'production',
      CORS_ORIGIN: '',
      PUBLIC_APP_URL: 'https://vault.customer.com',
      COOKIE_SECURE: 'true',
      TRUST_PROXY_HOPS: '2',
      EDGE_NET_SUBNET: '172.28.0.0/24',
      TRUSTED_PROXY_CIDRS: 'loopback,172.28.0.0/24,192.168.2.10/32',
    });
    const lanAaPanelApp = wrapWithSimulatedPeerIp(buildTestApp(lanAaPanelEnv), '172.28.0.3');

    const trustedAaPanelProbe = await request(lanAaPanelApp)
      .get('/api/v1/probe')
      .set('Host', 'vault.customer.com')
      .set('X-Forwarded-Proto', 'https')
      .set('X-Forwarded-For', '203.0.113.88, 192.168.2.10');
    expect(trustedAaPanelProbe.status).toBe(200);
    expect(trustedAaPanelProbe.body).toEqual({
      ok: true,
      ip: '203.0.113.88',
      protocol: 'https',
    });

    const untrustedLanProbe = await request(lanAaPanelApp)
      .get('/api/v1/probe')
      .set('Host', '192.168.2.251:1721')
      .set('X-Forwarded-Proto', 'http')
      .set('X-Forwarded-For', '8.8.8.8, 192.168.2.99');
    expect(untrustedLanProbe.status).toBe(200);
    expect(untrustedLanProbe.body.ip).toBe('192.168.2.99');
  });

  it.runIf(Boolean(REAL_NGINX_BIN))(
    'runs REAL Nginx -> Express E2E verifying trusted upstream proxy preserves X-Forwarded-Proto: https and client IP',
    async () => {
      const currentDir = path.dirname(fileURLToPath(import.meta.url));
      const baseNginxConf = fs.readFileSync(
        path.resolve(currentDir, '../../../docker/nginx/default.conf'),
        'utf8'
      );

      const expressServer = http.createServer(
        wrapWithSimulatedPeerIp(
          buildTestApp(
            createUnitEnv({
              CORS_ORIGIN: '',
              TRUST_PROXY_HOPS: '2',
              TRUSTED_PROXY_CIDRS: 'loopback',
            })
          ),
          '127.0.0.1'
        )
      );
      await new Promise<void>((resolve) => expressServer.listen(0, '127.0.0.1', () => resolve()));
      const expressPort = (expressServer.address() as { port: number }).port;

      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'subvault-nginx-aapanel-test-'));
      let nginxProc: ChildProcess | null = null;
      try {
        const probeSock = http.createServer();
        await new Promise<void>((resolve) => probeSock.listen(0, '127.0.0.1', () => resolve()));
        const nginxPort = (probeSock.address() as { port: number }).port;
        await new Promise<void>((resolve) => probeSock.close(() => resolve()));

        // Keep 127.0.0.1/32 1 in geo (simulating trusted aaPanel -> Edge Nginx -> Express)
        const trustedSiteConf = baseNginxConf
          .replace(/listen 80;/, `listen 127.0.0.1:${nginxPort};`)
          .replace(/http:\/\/subvault-api:4000;/, `http://127.0.0.1:${expressPort};`);

        fs.writeFileSync(path.join(tmpDir, 'site.conf'), trustedSiteConf, 'utf8');
        fs.writeFileSync(
          path.join(tmpDir, 'nginx.conf'),
          [
            `pid ${path.join(tmpDir, 'nginx.pid')};`,
            'events { worker_connections 64; }',
            'http {',
            `  client_body_temp_path ${path.join(tmpDir, 'body')};`,
            `  proxy_temp_path ${path.join(tmpDir, 'proxy')};`,
            `  fastcgi_temp_path ${path.join(tmpDir, 'fastcgi')};`,
            `  uwsgi_temp_path ${path.join(tmpDir, 'uwsgi')};`,
            `  scgi_temp_path ${path.join(tmpDir, 'scgi')};`,
            `  access_log off;`,
            `  error_log ${path.join(tmpDir, 'error.log')} warn;`,
            `  include ${path.join(tmpDir, 'site.conf')};`,
            '}',
          ].join('\n'),
          'utf8'
        );

        nginxProc = spawn(
          REAL_NGINX_BIN!,
          ['-g', 'daemon off;', '-c', path.join(tmpDir, 'nginx.conf')],
          { stdio: 'ignore' }
        );

        for (let i = 0; i < 30; i += 1) {
          try {
            const probe = await fetch(`http://127.0.0.1:${nginxPort}/api/v1/probe`);
            if (probe.ok) break;
          } catch {
            await new Promise((r) => setTimeout(r, 50));
          }
        }

        const probeViaNginx = await sendRawHttp({
          port: nginxPort,
          path: '/api/v1/probe',
          method: 'GET',
          headers: {
            Host: 'vault.customer.com',
            'X-Forwarded-Proto': 'https',
            'X-Forwarded-For': '203.0.113.77',
          },
        });
        expect(probeViaNginx.status).toBe(200);
        const probeJson = JSON.parse(probeViaNginx.bodyText) as {
          ok: boolean;
          ip: string;
          protocol: string;
        };
        expect(probeJson).toEqual({
          ok: true,
          ip: '203.0.113.77',
          protocol: 'https',
        });

        const mutateViaNginx = await sendRawHttp({
          port: nginxPort,
          path: '/api/v1/mutate',
          method: 'POST',
          headers: {
            Host: 'vault.customer.com',
            'X-Forwarded-Proto': 'https',
            'X-Forwarded-For': '203.0.113.77',
            Origin: 'https://vault.customer.com',
            'Content-Type': 'application/json',
            'Content-Length': '2',
          },
          body: '{}',
        });
        expect(mutateViaNginx.status).toBe(200);
      } finally {
        if (nginxProc) {
          nginxProc.kill('SIGTERM');
          await new Promise<void>((resolve) => {
            nginxProc!.once('exit', () => resolve());
            setTimeout(resolve, 1000);
          });
        }
        await new Promise<void>((resolve) => expressServer.close(() => resolve()));
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    }
  );

  it('defaults production Compose CORS_ORIGIN to empty so Dynamic Same-Origin applies without forcing a static LAN allowlist', async () => {
    const currentDir = path.dirname(fileURLToPath(import.meta.url));
    const prodCompose = fs.readFileSync(
      path.resolve(currentDir, '../../../docker-compose.yml'),
      'utf8'
    );
    expect(prodCompose).toContain('CORS_ORIGIN: ${CORS_ORIGIN:-}');
    expect(prodCompose).not.toContain('CORS_ORIGIN: ${CORS_ORIGIN:-http://');
    expect(prodCompose).not.toContain('CORS_ORIGIN: *');
    expect(prodCompose).toContain('TRUSTED_PROXY_CIDRS: ${TRUSTED_PROXY_CIDRS-loopback,172.28.0.0/24}');

    const env = createUnitEnv({
      NODE_ENV: 'production',
      CORS_ORIGIN: '',
      PUBLIC_APP_URL: 'https://vault.customer.com',
      COOKIE_SECURE: 'true',
      TRUST_PROXY_HOPS: '2',
      TRUSTED_PROXY_CIDRS: 'loopback,172.28.0.0/24',
    });
    const fakeDbRuntime = {
      pool: { query: async () => ({ rows: [{ ok: 1 }] }) },
      db: {},
    } as unknown as DbRuntime;
    const edgeApp = wrapWithSimulatedPeerIp(createApp({ env, dbRuntime: fakeDbRuntime }), '172.28.0.3');

    // Cross-origin request from the old LAN URL against the HTTPS domain must be rejected when CORS_ORIGIN is empty
    const crossOriginLanRes = await request(edgeApp)
      .post('/api/v1/auth/login')
      .set('Host', 'vault.customer.com')
      .set('X-Forwarded-Host', 'vault.customer.com')
      .set('X-Forwarded-Proto', 'https')
      .set('X-Forwarded-For', '203.0.113.77, 172.28.0.1')
      .set('Origin', 'http://192.168.2.251:1721')
      .send({ email: 'admin@example.com', password: 'Password123!' });
    expect(crossOriginLanRes.status).toBe(403);
    expect(crossOriginLanRes.body.error.code).toBe('CSRF_ORIGIN_MISMATCH');
    expect(crossOriginLanRes.headers['access-control-allow-origin']).toBeUndefined();

    // Dynamic Same-Origin for the LAN URL itself still works when actually served on http://192.168.2.251:1721
    const sameOriginLanOptions = await request(edgeApp)
      .options('/api/v1/auth/login')
      .set('Host', '192.168.2.251:1721')
      .set('X-Forwarded-Host', '192.168.2.251:1721')
      .set('X-Forwarded-Proto', 'http')
      .set('Origin', 'http://192.168.2.251:1721')
      .set('Access-Control-Request-Method', 'POST');
    expect(sameOriginLanOptions.status).toBe(204);
    expect(sameOriginLanOptions.headers['access-control-allow-origin']).toBe(
      'http://192.168.2.251:1721'
    );
  });

  it('rejects COOKIE_SECURE=false in production and staging when PUBLIC_APP_URL uses https:// even when CORS_ORIGIN is empty, and accepts COOKIE_SECURE=true', () => {
    // 1. Production with https:// PUBLIC_APP_URL, empty CORS_ORIGIN, COOKIE_SECURE=false -> REJECTED
    expect(() =>
      createUnitEnv({
        NODE_ENV: 'production',
        CORS_ORIGIN: '',
        PUBLIC_APP_URL: 'https://vault.example.com',
        COOKIE_SECURE: 'false',
      })
    ).toThrow(/COOKIE_SECURE must be true/);

    // 2. Staging with https:// PUBLIC_APP_URL, empty CORS_ORIGIN, COOKIE_SECURE=false -> REJECTED
    expect(() =>
      createUnitEnv({
        NODE_ENV: 'staging',
        CORS_ORIGIN: '',
        PUBLIC_APP_URL: 'https://staging.vault.example.com',
        COOKIE_SECURE: 'false',
      })
    ).toThrow(/COOKIE_SECURE must be true/);

    // 3. Production with https:// PUBLIC_APP_URL and HTTP-only CORS_ORIGIN, COOKIE_SECURE=false -> REJECTED
    expect(() =>
      createUnitEnv({
        NODE_ENV: 'production',
        CORS_ORIGIN: 'http://192.168.2.251:1721',
        PUBLIC_APP_URL: 'https://vault.example.com',
        COOKIE_SECURE: 'false',
      })
    ).toThrow(/COOKIE_SECURE must be true/);

    // 4. Production & Staging with https:// PUBLIC_APP_URL, empty CORS_ORIGIN, COOKIE_SECURE=true -> ACCEPTED
    const prodSecure = createUnitEnv({
      NODE_ENV: 'production',
      CORS_ORIGIN: '',
      PUBLIC_APP_URL: 'https://vault.example.com',
      COOKIE_SECURE: 'true',
    });
    expect(prodSecure.COOKIE_SECURE).toBe(true);
    expect(prodSecure.CORS_ORIGIN).toBe('');

    const stagingSecure = createUnitEnv({
      NODE_ENV: 'staging',
      CORS_ORIGIN: '',
      PUBLIC_APP_URL: 'https://staging.vault.example.com',
      COOKIE_SECURE: 'true',
    });
    expect(stagingSecure.COOKIE_SECURE).toBe(true);

    // 5. Production with https:// PUBLIC_APP_URL and omitted COOKIE_SECURE defaults to COOKIE_SECURE=true
    const prodDefaultSecure = createUnitEnv({
      NODE_ENV: 'production',
      CORS_ORIGIN: '',
      PUBLIC_APP_URL: 'https://vault.example.com',
      COOKIE_SECURE: undefined,
    });
    expect(prodDefaultSecure.COOKIE_SECURE).toBe(true);

    // 6. Production LAN HTTP deployment (http:// PUBLIC_APP_URL, empty CORS_ORIGIN, COOKIE_SECURE=false) remains valid
    const prodLanHttp = createUnitEnv({
      NODE_ENV: 'production',
      CORS_ORIGIN: '',
      PUBLIC_APP_URL: 'http://192.168.2.251:1721',
      COOKIE_SECURE: 'false',
    });
    expect(prodLanHttp.COOKIE_SECURE).toBe(false);
  });

  it('enforces EDGE_NET_SUBNET / TRUSTED_PROXY_CIDRS consistency in development profile when DEV_NET_SUBNET changes', () => {
    expect(() =>
      createUnitEnv({
        NODE_ENV: 'development',
        TRUST_PROXY_HOPS: '1',
        EDGE_NET_SUBNET: '10.99.0.0/24',
        TRUSTED_PROXY_CIDRS: 'loopback,172.29.0.0/24',
      })
    ).toThrow(/EDGE_NET_SUBNET \(10\.99\.0\.0\/24\) is not covered by TRUSTED_PROXY_CIDRS/);

    const validDev = createUnitEnv({
      NODE_ENV: 'development',
      TRUST_PROXY_HOPS: '1',
      EDGE_NET_SUBNET: '10.99.0.0/24',
      TRUSTED_PROXY_CIDRS: 'loopback,10.99.0.0/24',
    });
    expect(validDev.EDGE_NET_SUBNET).toBe('10.99.0.0/24');
    expect(validDev.TRUSTED_PROXY_CIDRS).toBe('loopback,10.99.0.0/24');
  });
});

