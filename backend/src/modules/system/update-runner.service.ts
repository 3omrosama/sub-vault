import { constants as fsConstants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import type { AppEnv } from '../../config/env.js';

export type UpdateRunnerStateValue =
  | 'idle'
  | 'pending'
  | 'running'
  | 'success'
  | 'failed'
  | 'rolled_back'
  | 'skipped';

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
  step: string | null;
  stepIndex: number | null;
  stepsTotal: number | null;
  lastDurationSeconds: number | null;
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
  state: z.enum(['idle', 'pending', 'running', 'success', 'failed', 'rolled_back', 'skipped']),
  message: z.string().nullable().optional().default(null),
  requestedBy: z.string().nullable().optional().default(null),
  previousSha: z.string().nullable().optional().default(null),
  targetSha: z.string().nullable().optional().default(null),
  version: z.string().nullable().optional().default(null),
  startedAt: z.string().nullable().optional().default(null),
  finishedAt: z.string().nullable().optional().default(null),
  updatedAt: z.string().nullable().optional().default(null),
  step: z.string().nullable().optional().default(null),
  stepIndex: z.number().int().min(0).nullable().optional().default(null),
  stepsTotal: z.number().int().min(1).nullable().optional().default(null),
  lastDurationSeconds: z.number().min(0).nullable().optional().default(null),
  logTail: z.array(z.string()).optional().default([]),
});

const pendingRequestFileSchema = z.object({
  targetSha: z.string().nullable().optional().default(null),
  requestedBy: z.string().nullable().optional().default(null),
  requestedAt: z.string().nullable().optional().default(null),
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
    step: null,
    stepIndex: null,
    stepsTotal: null,
    lastDurationSeconds: null,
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
    step: null,
    stepIndex: null,
    stepsTotal: null,
    lastDurationSeconds: null,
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

function isTimestampWithinStaleWindow(timestamp: string | null, staleMinutes: number): boolean {
  if (!timestamp) {
    return false;
  }
  const timestampMs = Date.parse(timestamp);
  if (Number.isNaN(timestampMs)) {
    return false;
  }
  const staleWindowMs = staleMinutes * 60 * 1000;
  return Date.now() - timestampMs < staleWindowMs;
}

function isFreshRunningState(state: RunnerStateDto, staleMinutes: number): boolean {
  if (state.state !== 'running' && state.state !== 'pending') {
    return false;
  }
  return isTimestampWithinStaleWindow(state.updatedAt, staleMinutes);
}

async function readPendingRequestFile(
  runnerDir: string,
  staleMinutes: number
): Promise<z.infer<typeof pendingRequestFileSchema> | null> {
  const requestPath = resolveContainedPath(runnerDir, REQUEST_FILENAME);
  if (!requestPath) {
    return null;
  }
  try {
    const raw = await fs.readFile(requestPath, 'utf8');
    const parsed = pendingRequestFileSchema.safeParse(JSON.parse(raw) as unknown);
    if (!parsed.success) {
      return null;
    }
    if (!isTimestampWithinStaleWindow(parsed.data.requestedAt, staleMinutes)) {
      return null;
    }
    return parsed.data;
  } catch {
    return null;
  }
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

  let statusState: RunnerStateDto | null = null;
  let statusMissing = false;

  try {
    const rawContent = await fs.readFile(statusPath, 'utf8');
    const parsedJson = JSON.parse(rawContent) as unknown;
    const validated = runnerStatusFileSchema.safeParse(parsedJson);
    if (!validated.success) {
      return buildUnavailableState();
    }
    statusState = {
      ...validated.data,
      available: true,
    };
    if (
      (statusState.state === 'running' || statusState.state === 'pending') &&
      !isFreshRunningState(statusState, env.UPDATE_RUNNER_STALE_MINUTES)
    ) {
      statusState = {
        ...statusState,
        state: 'idle',
        message: 'The previous update did not finish.',
      };
    }
  } catch (err) {
    if (isErrnoCode(err, 'ENOENT')) {
      statusMissing = true;
    } else {
      return buildUnavailableState();
    }
  }

  // If request.json exists and is fresher than status.json (not yet picked up by self-update.sh),
  // surface 'pending' so UI polling stays active instead of seeing the previous run's terminal state.
  const pendingReq = await readPendingRequestFile(runnerDir, env.UPDATE_RUNNER_STALE_MINUTES);
  if (pendingReq) {
    const reqMs = pendingReq.requestedAt ? Date.parse(pendingReq.requestedAt) : Number.NaN;
    const statusMs = statusState?.updatedAt ? Date.parse(statusState.updatedAt) : Number.NaN;
    const statusIsFreshRunning =
      statusState !== null &&
      statusState.state === 'running' &&
      isFreshRunningState(statusState, env.UPDATE_RUNNER_STALE_MINUTES);
    const requestIsNewerThanStatus =
      statusMissing ||
      (!statusIsFreshRunning &&
        (Number.isNaN(statusMs) || (!Number.isNaN(reqMs) && reqMs > statusMs)));

    if (requestIsNewerThanStatus) {
      return {
        state: 'pending',
        available: true,
        message: null,
        requestedBy: pendingReq.requestedBy,
        previousSha: statusState?.previousSha ?? null,
        targetSha: pendingReq.targetSha,
        version: null,
        startedAt: pendingReq.requestedAt,
        finishedAt: null,
        updatedAt: pendingReq.requestedAt,
        step: 'fetching',
        stepIndex: 0,
        stepsTotal: 4,
        lastDurationSeconds: statusState?.lastDurationSeconds ?? null,
        logTail: [],
      };
    }
  }

  return statusState ?? buildIdleAvailableState();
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
