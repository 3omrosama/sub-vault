import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../app.js';
import { loadEnv, type AppEnv } from '../config/env.js';
import type { DbRuntime } from '../db/index.js';
import {
  getSystemUpdateStatus,
  resetUpdateCheckCache,
} from '../modules/system/system.service.js';

function createUnitEnv(overrides: Record<string, string | undefined> = {}): AppEnv {
  const base: Record<string, string | undefined> = {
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
    ...overrides,
  };
  for (const [key, value] of Object.entries(base)) {
    if (value === undefined) {
      delete base[key];
    }
  }
  return loadEnv(base as NodeJS.ProcessEnv);
}

function makeFakeDbRuntime(): DbRuntime {
  return {
    pool: { query: async () => ({ rows: [{ ok: 1 }] }) },
    db: {},
  } as unknown as DbRuntime;
}

describe('Phase 9 — Build Version, Health Version & System Update Check (Unit)', () => {
  beforeEach(() => {
    resetUpdateCheckCache();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    resetUpdateCheckCache();
  });

  it('defaults APP_VERSION to 0.0.0-dev and APP_GIT_SHA to unknown and exposes APP_VERSION on GET /api/v1/health', async () => {
    const defaultEnv = createUnitEnv({ APP_VERSION: undefined, APP_GIT_SHA: undefined });
    expect(defaultEnv.APP_VERSION).toBe('0.0.0-dev');
    expect(defaultEnv.APP_GIT_SHA).toBe('unknown');

    const defaultApp = createApp({ env: defaultEnv, dbRuntime: makeFakeDbRuntime() });
    const defaultHealth = await request(defaultApp).get('/api/v1/health');
    expect(defaultHealth.status).toBe(200);
    expect(defaultHealth.body).toMatchObject({
      status: 'ok',
      product: 'SubVault',
      service: 'subvault-api',
      version: '0.0.0-dev',
      apiVersion: 'v1',
      auth: ['cookie', 'bearer'],
    });

    const versionedEnv = createUnitEnv({ APP_VERSION: '1.2.3', APP_GIT_SHA: 'a1b2c3d4e5f60718' });
    const versionedApp = createApp({ env: versionedEnv, dbRuntime: makeFakeDbRuntime() });
    const versionedHealth = await request(versionedApp).get('/api/v1/health');
    expect(versionedHealth.status).toBe(200);
    expect(versionedHealth.body.version).toBe('1.2.3');
  });

  it('requires authentication on GET /api/v1/system/update and returns 401 without a session', async () => {
    const env = createUnitEnv({ APP_VERSION: '1.0.1', APP_GIT_SHA: '1111111222222233333333' });
    const app = createApp({ env, dbRuntime: makeFakeDbRuntime() });

    const res = await request(app).get('/api/v1/system/update');
    expect(res.status).toBe(401);
  });

  it('returns updateAvailable: true with mapped commit subjects when ahead_by > 0', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          status: 'ahead',
          ahead_by: 2,
          commits: [
            {
              sha: 'abcdef1234567890abcdef1234567890abcdef12',
              commit: {
                message: 'feat: add update status endpoint\n\nExtra details on second line',
                author: {
                  name: 'Omar',
                  date: '2026-12-15T10:00:00Z',
                },
              },
            },
            {
              sha: '9876543210fedcba9876543210fedcba98765432',
              commit: {
                message: 'fix: tighten cache handling',
                author: {
                  name: 'SubVault Bot',
                  date: '2026-12-16T12:30:00Z',
                },
              },
            },
          ],
        }),
        {
          status: 200,
          headers: { 'content-type': 'application/json', 'x-ratelimit-remaining': '58' },
        }
      )
    );
    vi.stubGlobal('fetch', fetchMock);

    const env = createUnitEnv({
      APP_VERSION: '1.0.0',
      APP_GIT_SHA: '1234567890abcdef1234567890abcdef12345678',
      GITHUB_TOKEN: 'ghp_unit_test_token_value',
    });

    const result = await getSystemUpdateStatus(env, { requestId: 'req-ahead' });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [calledUrl, calledInit] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(calledUrl).toBe(
      'https://api.github.com/repos/3omrosama/sub-vault/compare/1234567890abcdef1234567890abcdef12345678...main'
    );
    expect(calledInit.headers).toMatchObject({
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      Authorization: 'Bearer ghp_unit_test_token_value',
    });

    expect(result).toMatchObject({
      current: {
        version: '1.0.0',
        commit: '1234567890abcdef1234567890abcdef12345678',
        shortCommit: '1234567',
      },
      latest: {
        commit: '9876543210fedcba9876543210fedcba98765432',
        shortCommit: '9876543',
        committedAt: '2026-12-16T12:30:00Z',
      },
      updateAvailable: true,
      status: 'ok',
      cached: false,
      commits: [
        {
          sha: 'abcdef1234567890abcdef1234567890abcdef12',
          shortCommit: 'abcdef1',
          message: 'feat: add update status endpoint',
          author: 'Omar',
          date: '2026-12-15T10:00:00Z',
        },
        {
          sha: '9876543210fedcba9876543210fedcba98765432',
          shortCommit: '9876543',
          message: 'fix: tighten cache handling',
          author: 'SubVault Bot',
          date: '2026-12-16T12:30:00Z',
        },
      ],
    });
    expect(result.reason).toBeUndefined();
  });

  it('returns updateAvailable: false and empty commits list when branch is identical', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          status: 'identical',
          ahead_by: 0,
          commits: [],
        }),
        {
          status: 200,
          headers: { 'content-type': 'application/json', 'x-ratelimit-remaining': '59' },
        }
      )
    );
    vi.stubGlobal('fetch', fetchMock);

    const env = createUnitEnv({
      APP_VERSION: '1.0.1',
      APP_GIT_SHA: 'aaaaaaa111111122222223333333444444455555',
    });

    const result = await getSystemUpdateStatus(env, { requestId: 'req-identical' });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [, calledInit] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect((calledInit.headers as Record<string, string>).Authorization).toBeUndefined();

    expect(result).toMatchObject({
      status: 'ok',
      updateAvailable: false,
      commits: [],
      cached: false,
      current: {
        version: '1.0.1',
        commit: 'aaaaaaa111111122222223333333444444455555',
        shortCommit: 'aaaaaaa',
      },
      latest: {
        commit: 'aaaaaaa111111122222223333333444444455555',
        shortCommit: 'aaaaaaa',
        committedAt: null,
      },
    });
  });

  it('returns status: unknown and reason: rate_limited on 403 with x-ratelimit-remaining: 0', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ message: 'API rate limit exceeded' }), {
        status: 403,
        headers: { 'content-type': 'application/json', 'x-ratelimit-remaining': '0' },
      })
    );
    vi.stubGlobal('fetch', fetchMock);

    const env = createUnitEnv({
      APP_VERSION: '1.0.1',
      APP_GIT_SHA: 'bbbbbbb111111122222223333333444444455555',
    });

    const result = await getSystemUpdateStatus(env, { requestId: 'req-rate-limit' });
    expect(result).toMatchObject({
      status: 'unknown',
      reason: 'rate_limited',
      updateAvailable: null,
      latest: null,
      commits: [],
      cached: false,
    });
  });

  it('returns status: unknown and reason: github_unreachable when fetch rejects', async () => {
    const fetchMock = vi.fn().mockRejectedValue(new Error('getaddrinfo EAI_AGAIN api.github.com'));
    vi.stubGlobal('fetch', fetchMock);

    const env = createUnitEnv({
      APP_VERSION: '1.0.1',
      APP_GIT_SHA: 'ccccccc111111122222223333333444444455555',
    });

    const result = await getSystemUpdateStatus(env, { requestId: 'req-unreachable' });
    expect(result).toMatchObject({
      status: 'unknown',
      reason: 'github_unreachable',
      updateAvailable: null,
      latest: null,
      commits: [],
      cached: false,
    });
  });

  it('serves cached payload within TTL without calling fetch a second time and collapses concurrent misses', async () => {
    let resolveFetch!: (value: Response) => void;
    const fetchMock = vi.fn().mockImplementation(
      () =>
        new Promise<Response>((resolve) => {
          resolveFetch = resolve;
        })
    );
    vi.stubGlobal('fetch', fetchMock);

    const env = createUnitEnv({
      APP_VERSION: '1.0.1',
      APP_GIT_SHA: 'ddddddd111111122222223333333444444455555',
      UPDATE_CHECK_TTL_SECONDS: '300',
    });

    // Two concurrent misses should share a single GitHub request
    const p1 = getSystemUpdateStatus(env, { requestId: 'req-concurrent-1' });
    const p2 = getSystemUpdateStatus(env, { requestId: 'req-concurrent-2' });

    resolveFetch(
      new Response(
        JSON.stringify({
          status: 'identical',
          ahead_by: 0,
          commits: [],
        }),
        {
          status: 200,
          headers: { 'content-type': 'application/json', 'x-ratelimit-remaining': '50' },
        }
      )
    );

    const [first, concurrentSecond] = await Promise.all([p1, p2]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(first.status).toBe('ok');
    expect(concurrentSecond.status).toBe('ok');

    // Subsequent call within TTL returns cached: true without hitting fetch again
    const cachedCall = await getSystemUpdateStatus(env, { requestId: 'req-cached' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(cachedCall.cached).toBe(true);
    expect(cachedCall.status).toBe('ok');
    expect(cachedCall.updateAvailable).toBe(false);
  });

  it('returns status: unknown and reason: not_configured with zero fetch calls when APP_GIT_SHA is unknown', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const env = createUnitEnv({
      APP_VERSION: '0.0.0-dev',
      APP_GIT_SHA: 'unknown',
    });

    const result = await getSystemUpdateStatus(env, { requestId: 'req-unconfigured' });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      status: 'unknown',
      reason: 'not_configured',
      updateAvailable: null,
      latest: null,
      commits: [],
      cached: false,
      current: {
        version: '0.0.0-dev',
        commit: 'unknown',
        shortCommit: 'unknown',
      },
    });
  });
});
