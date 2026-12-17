import { constants as fsConstants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import type { AppEnv } from '../../config/env.js';

export type UpdateRunnerStateValue = 'idle' | 'running' | 'success' | 'failed' | 'rolled_back';

export interface RunnerStateDto {
  state: UpdateRunnerStateValue;
  available: boolean;
  reason?: 'runner_unavailable';
  message: string | null;
  requestedBy: string | null;
  previousSha: string | null;
  targetSha: string | null;
  version: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  updatedAt: string | null;
  logTail: string[];
}

export interface RequestUpdateInput {
  requestedBy: string;
  targetSha?: string | null;
}

export interface AcceptedUpdateRequest {
  state: 'running';
  targetSha: string | null;
  requestedBy: string;
  requestedAt: string;
}

export type RequestUpdateResult =
  | { ok: true; data: AcceptedUpdateRequest }
  | {
      ok: false;
      code: 'UPDATE_ALREADY_RUNNING' | 'UPDATE_RUNNER_UNAVAILABLE';
      message: string;
    };

const STATUS_FILENAME = 'status.json';
const REQUEST_FILENAME = 'request.json';
const REQUEST_TMP_FILENAME = 'request.json.tmp';

const runnerStatusFileSchema = z.object({
  state: z.enum(['idle', 'running', 'success', 'failed', 'rolled_back']),
  message: z.string().nullable().optional().default(null),
  requestedBy: z.string().nullable().optional().default(null),
  previousSha: z.string().nullable().optional().default(null),
  targetSha: z.string().nullable().optional().default(null),
  version: z.string().nullable().optional().default(null),
  startedAt: z.string().nullable().optional().default(null),
  finishedAt: z.string().nullable().optional().default(null),
  updatedAt: z.string().nullable().optional().default(null),
  logTail: z.array(z.string()).optional().default([]),
});

function buildUnavailableState(): RunnerStateDto {
  return {
    state: 'idle',
    available: false,
    reason: 'runner_unavailable',
    message: null,
    requestedBy: null,
    previousSha: null,
    targetSha: null,
    version: null,
    startedAt: null,
    finishedAt: null,
    updatedAt: null,
    logTail: [],
  };
}

function buildIdleAvailableState(): RunnerStateDto {
  return {
    state: 'idle',
    available: true,
    message: null,
    requestedBy: null,
    previousSha: null,
    targetSha: null,
    version: null,
    startedAt: null,
    finishedAt: null,
    updatedAt: null,
    logTail: [],
  };
}

function resolveContainedPath(baseDir: string, fileName: string): string | null {
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(resolvedBase, fileName);
  const boundary = resolvedBase.endsWith(path.sep) ? resolvedBase : `${resolvedBase}${path.sep}`;
  if (!resolvedTarget.startsWith(boundary)) {
    return null;
  }
  return resolvedTarget;
}

async function isRunnerDirReady(runnerDir: string): Promise<boolean> {
  try {
    const stats = await fs.stat(runnerDir);
    if (!stats.isDirectory()) {
      return false;
    }
    await fs.access(runnerDir, fsConstants.R_OK | fsConstants.W_OK);
    return true;
  } catch {
    return false;
  }
}

function isErrnoCode(err: unknown, code: string): boolean {
  return Boolean(
    err &&
      typeof err === 'object' &&
      'code' in err &&
      (err as { code?: unknown }).code === code
  );
}

function isFreshRunningState(state: RunnerStateDto, staleMinutes: number): boolean {
  if (state.state !== 'running') {
    return false;
  }
  if (!state.updatedAt) {
    return false;
  }
  const updatedAtMs = Date.parse(state.updatedAt);
  if (Number.isNaN(updatedAtMs)) {
    return false;
  }
  const staleWindowMs = staleMinutes * 60 * 1000;
  return Date.now() - updatedAtMs < staleWindowMs;
}

export async function readRunnerState(
  env: Pick<AppEnv, 'UPDATE_RUNNER_DIR' | 'UPDATE_RUNNER_STALE_MINUTES'>
): Promise<RunnerStateDto> {
  const runnerDir = path.resolve(env.UPDATE_RUNNER_DIR);
  const dirReady = await isRunnerDirReady(runnerDir);
  if (!dirReady) {
    return buildUnavailableState();
  }

  const statusPath = resolveContainedPath(runnerDir, STATUS_FILENAME);
  if (!statusPath) {
    return buildUnavailableState();
  }

  let rawContent: string;
  try {
    rawContent = await fs.readFile(statusPath, 'utf8');
  } catch (err) {
    if (isErrnoCode(err, 'ENOENT')) {
      return buildIdleAvailableState();
    }
    return buildUnavailableState();
  }

  try {
    const parsedJson = JSON.parse(rawContent) as unknown;
    const validated = runnerStatusFileSchema.safeParse(parsedJson);
    if (!validated.success) {
      return buildUnavailableState();
    }
    const state: RunnerStateDto = {
      ...validated.data,
      available: true,
    };
    if (state.state === 'running' && !isFreshRunningState(state, env.UPDATE_RUNNER_STALE_MINUTES)) {
      return {
        ...state,
        state: 'idle',
        message: 'The previous update did not finish.',
      };
    }
    return state;
  } catch {
    return buildUnavailableState();
  }
}

export async function requestUpdate(
  env: Pick<AppEnv, 'UPDATE_RUNNER_DIR' | 'UPDATE_RUNNER_STALE_MINUTES'>,
  input: RequestUpdateInput
): Promise<RequestUpdateResult> {
  const runnerDir = path.resolve(env.UPDATE_RUNNER_DIR);
  const dirReady = await isRunnerDirReady(runnerDir);
  if (!dirReady) {
    return {
      ok: false,
      code: 'UPDATE_RUNNER_UNAVAILABLE',
      message: 'The update runner is not installed or its directory is not writable.',
    };
  }

  const currentState = await readRunnerState(env);
  if (isFreshRunningState(currentState, env.UPDATE_RUNNER_STALE_MINUTES)) {
    return {
      ok: false,
      code: 'UPDATE_ALREADY_RUNNING',
      message: 'An update is already running.',
    };
  }

  const tmpPath = resolveContainedPath(runnerDir, REQUEST_TMP_FILENAME);
  const requestPath = resolveContainedPath(runnerDir, REQUEST_FILENAME);
  if (!tmpPath || !requestPath) {
    return {
      ok: false,
      code: 'UPDATE_RUNNER_UNAVAILABLE',
      message: 'Invalid update runner directory configuration.',
    };
  }

  const requestedAt = new Date().toISOString();
  const targetSha = input.targetSha ?? null;
  const filePayload = {
    targetSha,
    requestedBy: input.requestedBy,
    requestedAt,
  };

  try {
    await fs.writeFile(tmpPath, `${JSON.stringify(filePayload, null, 2)}\n`, {
      encoding: 'utf8',
      mode: 0o644,
    });
    await fs.rename(tmpPath, requestPath);
  } catch {
    await fs.unlink(tmpPath).catch(() => undefined);
    return {
      ok: false,
      code: 'UPDATE_RUNNER_UNAVAILABLE',
      message: 'Unable to write update request to runner directory.',
    };
  }

  return {
    ok: true,
    data: {
      state: 'running',
      targetSha,
      requestedBy: input.requestedBy,
      requestedAt,
    },
  };
}
