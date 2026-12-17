import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../app.js';
import { loadEnv, type AppEnv } from '../config/env.js';
import type { DbRuntime } from '../db/index.js';
import { signAccessToken } from '../middleware/auth.js';
import { readRunnerState, requestUpdate } from '../modules/system/update-runner.service.js';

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

interface MockSessionUser {
  sessionId: string;
  userId: string;
  email: string;
  fullName: string;
  isActive: boolean;
  suspendedAt: Date | null;
  platformRole: 'super_admin' | 'user';
  emailVerifiedAt: Date | null;
  lastReauthAt: Date | null;
  activeWorkspaceId: string | null;
}

function makeFakeDbRuntime(
  sessionRow: MockSessionUser | null,
  auditInserts: Array<Record<string, unknown>> = []
): DbRuntime {
  const rows = sessionRow ? [sessionRow] : [];
  const fakeTx = {
    execute: async () => undefined,
    insert: () => ({
      values: async (val: Record<string, unknown>) => {
        auditInserts.push(val);
      },
    }),
  };
  const fakeDb = {
    select: () => ({
      from: () => ({
        innerJoin: () => ({
          where: () => ({
            limit: async () => rows,
          }),
        }),
      }),
    }),
    transaction: async <T>(fn: (tx: typeof fakeTx) => Promise<T>): Promise<T> => fn(fakeTx),
  };
  return {
    pool: { query: async () => ({ rows: [{ ok: 1 }] }) },
    db: fakeDb,
  } as unknown as DbRuntime;
}

describe('Phase 10 — File-Based Update Runner Service & Super-Admin Routes (Unit)', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'subvault-update-runner-test-'));
  });

  afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  it('requestUpdate writes a valid request.json atomically into the runner directory and returns the accepted request', async () => {
    const env = createUnitEnv({ UPDATE_RUNNER_DIR: tempDir });
    const targetSha = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';

    const result = await requestUpdate(env, {
      requestedBy: 'user-super-admin-1',
      targetSha,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.data).toMatchObject({
      state: 'running',
      targetSha,
      requestedBy: 'user-super-admin-1',
    });
    expect(Number.isNaN(Date.parse(result.data.requestedAt))).toBe(false);

    const entries = await fs.readdir(tempDir);
    expect(entries).toEqual(['request.json']);

    const written = JSON.parse(
      await fs.readFile(path.join(tempDir, 'request.json'), 'utf8')
    ) as Record<string, unknown>;
    expect(written).toEqual({
      targetSha,
      requestedBy: 'user-super-admin-1',
      requestedAt: result.data.requestedAt,
    });
  });

  it('requestUpdate refuses with UPDATE_ALREADY_RUNNING for a fresh running status and allows stale running status', async () => {
    const env = createUnitEnv({
      UPDATE_RUNNER_DIR: tempDir,
      UPDATE_RUNNER_STALE_MINUTES: '30',
    });

    const freshStatus = {
      state: 'running',
      message: 'Building images',
      requestedBy: 'admin-1',
      previousSha: '1111111111111111111111111111111111111111',
      targetSha: '2222222222222222222222222222222222222222',
      version: null,
      startedAt: new Date(Date.now() - 2 * 60 * 1000).toISOString(),
      finishedAt: null,
      updatedAt: new Date(Date.now() - 60 * 1000).toISOString(),
      logTail: ['Step 1/4: git pull'],
    };
    await fs.writeFile(path.join(tempDir, 'status.json'), JSON.stringify(freshStatus), 'utf8');

    const refused = await requestUpdate(env, { requestedBy: 'admin-2' });
    expect(refused).toMatchObject({
      ok: false,
      code: 'UPDATE_ALREADY_RUNNING',
    });
    await expect(fs.access(path.join(tempDir, 'request.json'))).rejects.toThrow();

    // Now mark status.json as stale (older than 30 minutes)
    const staleStatus = {
      ...freshStatus,
      updatedAt: new Date(Date.now() - 35 * 60 * 1000).toISOString(),
    };
    await fs.writeFile(path.join(tempDir, 'status.json'), JSON.stringify(staleStatus), 'utf8');

    const accepted = await requestUpdate(env, { requestedBy: 'admin-2' });
    expect(accepted.ok).toBe(true);
    const written = JSON.parse(
      await fs.readFile(path.join(tempDir, 'request.json'), 'utf8')
    ) as Record<string, unknown>;
    expect(written.requestedBy).toBe('admin-2');
  });

  it('readRunnerState returns runner_unavailable when the directory does not exist and parses a valid status.json including logTail', async () => {
    const missingDir = path.join(tempDir, 'does-not-exist');
    const unavailable = await readRunnerState(createUnitEnv({ UPDATE_RUNNER_DIR: missingDir }));
    expect(unavailable).toMatchObject({
      state: 'idle',
      available: false,
      reason: 'runner_unavailable',
      logTail: [],
    });

    const statusPayload = {
      state: 'failed',
      message: 'Healthcheck timed out',
      requestedBy: 'admin-1',
      previousSha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      targetSha: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      version: '1.2.0',
      startedAt: '2026-12-16T10:00:00.000Z',
      finishedAt: '2026-12-16T10:03:00.000Z',
      updatedAt: '2026-12-16T10:03:00.000Z',
      logTail: ['Pulling origin/main', 'Building subvault-api', 'ERROR: healthcheck failed'],
    };
    await fs.writeFile(path.join(tempDir, 'status.json'), JSON.stringify(statusPayload), 'utf8');

    const parsed = await readRunnerState(createUnitEnv({ UPDATE_RUNNER_DIR: tempDir }));
    expect(parsed).toEqual({
      ...statusPayload,
      step: null,
      stepIndex: null,
      stepsTotal: null,
      lastDurationSeconds: null,
      available: true,
    });
  });

  it('readRunnerState reads a stale running status.json (updatedAt older than UPDATE_RUNNER_STALE_MINUTES) back as idle', async () => {
    const env = createUnitEnv({
      UPDATE_RUNNER_DIR: tempDir,
      UPDATE_RUNNER_STALE_MINUTES: '30',
    });
    const staleUpdatedAt = new Date(Date.now() - 45 * 60 * 1000).toISOString();
    const staleStatus = {
      state: 'running',
      message: 'Rebuilding subvault-api',
      requestedBy: 'admin-1',
      previousSha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      targetSha: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      version: null,
      startedAt: staleUpdatedAt,
      finishedAt: null,
      updatedAt: staleUpdatedAt,
      logTail: ['Building image...'],
    };
    await fs.writeFile(path.join(tempDir, 'status.json'), JSON.stringify(staleStatus), 'utf8');

    const result = await readRunnerState(env);
    expect(result).toEqual({
      ...staleStatus,
      step: null,
      stepIndex: null,
      stepsTotal: null,
      lastDurationSeconds: null,
      available: true,
      state: 'idle',
      message: 'The previous update did not finish.',
    });
  });

  it('readRunnerState returns live progress fields (startedAt, step, stepIndex, stepsTotal, lastDurationSeconds) and surfaces queued request.json as pending', async () => {
    const env = createUnitEnv({ UPDATE_RUNNER_DIR: tempDir });
    const startedAt = new Date(Date.now() - 15_000).toISOString();
    const updatedAt = new Date().toISOString();

    const runningPayload = {
      state: 'running',
      message: 'building',
      requestedBy: 'admin-1',
      previousSha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      targetSha: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      version: null,
      startedAt,
      finishedAt: null,
      updatedAt,
      step: 'building',
      stepIndex: 2,
      stepsTotal: 4,
      lastDurationSeconds: 98,
      logTail: ['Building images...'],
    };
    await fs.writeFile(path.join(tempDir, 'status.json'), JSON.stringify(runningPayload), 'utf8');

    const activeState = await readRunnerState(env);
    expect(activeState).toEqual({
      ...runningPayload,
      available: true,
    });

    // When a previous run succeeded and a newer request.json is queued, state is 'pending' with lastDurationSeconds preserved
    const finishedPayload = {
      ...runningPayload,
      state: 'success',
      step: 'done',
      stepIndex: 4,
      updatedAt: new Date(Date.now() - 60_000).toISOString(),
      finishedAt: new Date(Date.now() - 60_000).toISOString(),
      lastDurationSeconds: 98,
    };
    await fs.writeFile(path.join(tempDir, 'status.json'), JSON.stringify(finishedPayload), 'utf8');

    const requested = await requestUpdate(env, {
      requestedBy: 'admin-1',
      targetSha: 'cccccccccccccccccccccccccccccccccccccccc',
    });
    expect(requested.ok).toBe(true);

    const pendingState = await readRunnerState(env);
    expect(pendingState).toMatchObject({
      state: 'pending',
      available: true,
      step: 'fetching',
      stepIndex: 0,
      stepsTotal: 4,
      lastDurationSeconds: 98,
      targetSha: 'cccccccccccccccccccccccccccccccccccccccc',
    });
    expect(pendingState.startedAt).toBeTruthy();
  });

  it('POST /api/v1/system/update/apply enforces auth (401), super-admin (403), accepts super-admin (202), rejects concurrent running (409), and returns 503 when runner dir is missing', async () => {
    const env = createUnitEnv({ UPDATE_RUNNER_DIR: tempDir });

    const regularUser: MockSessionUser = {
      sessionId: '11111111-1111-4111-8111-111111111111',
      userId: '22222222-2222-4222-8222-222222222222',
      email: 'member@example.com',
      fullName: 'Regular User',
      isActive: true,
      suspendedAt: null,
      platformRole: 'user',
      emailVerifiedAt: new Date('2026-01-01T00:00:00Z'),
      lastReauthAt: new Date(),
      activeWorkspaceId: null,
    };

    const superAdminUser: MockSessionUser = {
      sessionId: '33333333-3333-4333-8333-333333333333',
      userId: '44444444-4444-4444-8444-444444444444',
      email: 'admin@example.com',
      fullName: 'Super Admin',
      isActive: true,
      suspendedAt: null,
      platformRole: 'super_admin',
      emailVerifiedAt: new Date('2026-01-01T00:00:00Z'),
      lastReauthAt: new Date(),
      activeWorkspaceId: null,
    };

    // 1. Unauthenticated -> 401 and nothing written to disk
    const anonApp = createApp({ env, dbRuntime: makeFakeDbRuntime(null) });
    const anonRes = await request(anonApp).post('/api/v1/system/update/apply').send({});
    expect(anonRes.status).toBe(401);
    expect(await fs.readdir(tempDir)).toEqual([]);

    // 2. Non-super-admin -> 403 and nothing written to disk
    const userApp = createApp({ env, dbRuntime: makeFakeDbRuntime(regularUser) });
    const userToken = signAccessToken(
      { sub: regularUser.userId, sid: regularUser.sessionId },
      env
    );
    const forbiddenRes = await request(userApp)
      .post('/api/v1/system/update/apply')
      .set('Authorization', `Bearer ${userToken}`)
      .send({});
    expect(forbiddenRes.status).toBe(403);
    expect(await fs.readdir(tempDir)).toEqual([]);

    // 3. Super admin with invalid targetSha -> 400 and nothing written to disk
    const auditInserts: Array<Record<string, unknown>> = [];
    const adminApp = createApp({ env, dbRuntime: makeFakeDbRuntime(superAdminUser, auditInserts) });
    const adminToken = signAccessToken(
      { sub: superAdminUser.userId, sid: superAdminUser.sessionId },
      env
    );
    const badBodyRes = await request(adminApp)
      .post('/api/v1/system/update/apply')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ targetSha: 'not-a-valid-40-char-sha' });
    expect(badBodyRes.status).toBe(400);
    expect(await fs.readdir(tempDir)).toEqual([]);
    expect(auditInserts).toHaveLength(0);

    // 4. Super admin valid request -> 202, request.json written, and platform audit log recorded
    const targetSha = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
    const okRes = await request(adminApp)
      .post('/api/v1/system/update/apply')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ targetSha });
    expect(okRes.status).toBe(202);
    expect(okRes.body.data).toMatchObject({
      state: 'running',
      targetSha,
    });
    expect(typeof okRes.body.data.requestedAt).toBe('string');
    expect(await fs.readdir(tempDir)).toContain('request.json');
    expect(auditInserts).toHaveLength(1);
    expect(auditInserts[0]).toMatchObject({
      workspaceId: null,
      auditScope: 'platform',
      actorUserId: superAdminUser.userId,
      action: 'system.update_requested',
      entityType: 'system_update',
      afterState: {
        targetSha,
        requestedAt: okRes.body.data.requestedAt,
      },
    });
    expect(JSON.stringify(auditInserts[0])).not.toContain('logTail');

    // 5. While status.json marks the run as running, second POST -> 409 UPDATE_ALREADY_RUNNING
    await fs.writeFile(
      path.join(tempDir, 'status.json'),
      JSON.stringify({
        state: 'running',
        requestedBy: superAdminUser.userId,
        updatedAt: new Date().toISOString(),
        logTail: ['Rebuilding containers...'],
      }),
      'utf8'
    );
    const conflictRes = await request(adminApp)
      .post('/api/v1/system/update/apply')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({});
    expect(conflictRes.status).toBe(409);
    expect(conflictRes.body.error.code).toBe('UPDATE_ALREADY_RUNNING');

    // GET /update/apply returns runnerState including logTail for super admin
    const statusRes = await request(adminApp)
      .get('/api/v1/system/update/apply')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(statusRes.status).toBe(200);
    expect(statusRes.body.data).toMatchObject({
      state: 'running',
      available: true,
      logTail: ['Rebuilding containers...'],
    });

    // 6. Missing runner dir -> 503 UPDATE_RUNNER_UNAVAILABLE
    const missingDirEnv = createUnitEnv({
      UPDATE_RUNNER_DIR: path.join(tempDir, 'nonexistent-runner-dir'),
    });
    const missingDirApp = createApp({
      env: missingDirEnv,
      dbRuntime: makeFakeDbRuntime(superAdminUser),
    });
    const missingToken = signAccessToken(
      { sub: superAdminUser.userId, sid: superAdminUser.sessionId },
      missingDirEnv
    );
    const unavailableRes = await request(missingDirApp)
      .post('/api/v1/system/update/apply')
      .set('Authorization', `Bearer ${missingToken}`)
      .send({});
    expect(unavailableRes.status).toBe(503);
    expect(unavailableRes.body.error.code).toBe('UPDATE_RUNNER_UNAVAILABLE');
  });
});
