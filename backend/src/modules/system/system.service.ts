import type { AppEnv } from '../../config/env.js';
import { logger } from '../../shared/logger.js';

export type UpdateCheckReason =
  | 'not_configured'
  | 'github_unreachable'
  | 'rate_limited'
  | 'github_error'
  | 'commit_not_found';

export interface UpdateCommitItem {
  sha: string;
  shortCommit: string;
  message: string;
  author: string | null;
  date: string | null;
}

export interface UpdateStatusDto {
  current: {
    version: string;
    commit: string;
    shortCommit: string;
  };
  latest: {
    commit: string;
    shortCommit: string;
    committedAt: string | null;
  } | null;
  updateAvailable: boolean | null;
  aheadBy: number | null;
  status: 'ok' | 'unknown';
  reason?: UpdateCheckReason;
  commits: UpdateCommitItem[];
  checkedAt: string;
  cached: boolean;
}

interface CacheEntry {
  payload: UpdateStatusDto;
  expiresAt: number;
}

interface GitHubCompareCommit {
  sha?: unknown;
  commit?: {
    message?: unknown;
    author?: {
      name?: unknown;
      date?: unknown;
    } | null;
  } | null;
}

interface GitHubCompareResponse {
  status?: unknown;
  ahead_by?: unknown;
  commits?: unknown;
  base_commit?: GitHubCompareCommit | null;
}

export interface UpdateCheckOptions {
  requestId?: string;
  log?: Pick<typeof logger, 'warn'>;
}

const VALID_REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

const updateStatusCache = new Map<string, CacheEntry>();
const inFlightRequests = new Map<string, Promise<UpdateStatusDto>>();

export function resetUpdateCheckCache(): void {
  updateStatusCache.clear();
  inFlightRequests.clear();
}

function toShortCommit(commit: string): string {
  return commit.slice(0, 7);
}

function isPlaceholderCommit(commit: string): boolean {
  const trimmed = commit.trim();
  if (!trimmed) return true;
  const lower = trimmed.toLowerCase();
  if (lower === 'unknown' || lower === 'dev' || lower === 'development') return true;
  if (/^0\.0\.0(-|$)/i.test(trimmed) || /-dev$/i.test(trimmed)) return true;
  if (/[\s\r\n/\\?#]/.test(trimmed)) return true;
  return false;
}

export function buildUnknownUpdateStatus(
  env: Pick<AppEnv, 'APP_VERSION' | 'APP_GIT_SHA'>,
  reason: UpdateCheckReason,
  checkedAt: string = new Date().toISOString()
): UpdateStatusDto {
  const commit = env.APP_GIT_SHA.trim() || 'unknown';
  return {
    current: {
      version: env.APP_VERSION,
      commit,
      shortCommit: toShortCommit(commit),
    },
    latest: null,
    updateAvailable: null,
    aheadBy: null,
    status: 'unknown',
    reason,
    commits: [],
    checkedAt,
    cached: false,
  };
}

function mapGitHubCommits(rawCommits: unknown): UpdateCommitItem[] {
  if (!Array.isArray(rawCommits)) {
    return [];
  }
  const mapped: UpdateCommitItem[] = [];
  for (const item of rawCommits) {
    if (!item || typeof item !== 'object') continue;
    const entry = item as GitHubCompareCommit;
    if (typeof entry.sha !== 'string' || entry.sha.trim().length === 0) continue;
    const sha = entry.sha.trim();
    const rawMessage = typeof entry.commit?.message === 'string' ? entry.commit.message : '';
    const firstLine = rawMessage.split(/\r?\n/, 1)[0]?.trim() ?? '';
    const author =
      typeof entry.commit?.author?.name === 'string' ? entry.commit.author.name : null;
    const date = typeof entry.commit?.author?.date === 'string' ? entry.commit.author.date : null;

    mapped.push({
      sha,
      shortCommit: toShortCommit(sha),
      message: firstLine,
      author,
      date,
    });
  }
  return mapped;
}

async function fetchGitHubUpdateStatus(
  env: AppEnv,
  currentCommit: string,
  branch: string,
  options: UpdateCheckOptions
): Promise<UpdateStatusDto> {
  const log = options.log ?? logger;
  const requestId = options.requestId;
  const repo = env.UPDATE_CHECK_REPO.trim();
  const checkedAt = new Date().toISOString();

  if (!VALID_REPO_PATTERN.test(repo)) {
    log.warn({ requestId, reason: 'not_configured' }, 'Invalid UPDATE_CHECK_REPO configuration');
    return buildUnknownUpdateStatus(env, 'not_configured', checkedAt);
  }

  const encodedBranch = branch
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/');
  const compareUrl = `https://api.github.com/repos/${repo}/compare/${encodeURIComponent(
    currentCommit
  )}...${encodedBranch}`;

  const headers: Record<string, string> = {
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'SubVault',
  };
  if (env.GITHUB_TOKEN) {
    headers.Authorization = `Bearer ${env.GITHUB_TOKEN}`;
  }

  let response: Response;
  try {
    response = await fetch(compareUrl, {
      method: 'GET',
      headers,
      signal: AbortSignal.timeout(env.UPDATE_CHECK_TIMEOUT_MS),
    });
  } catch (err) {
    log.warn(
      {
        requestId,
        repo,
        branch,
        reason: 'github_unreachable',
        errorMessage: err instanceof Error ? err.message : 'Unknown fetch error',
      },
      'System update check could not reach GitHub'
    );
    return buildUnknownUpdateStatus(env, 'github_unreachable', checkedAt);
  }

  const rateLimitRemaining = response.headers?.get?.('x-ratelimit-remaining');
  if (response.status === 403 || response.status === 429 || rateLimitRemaining === '0') {
    log.warn(
      {
        requestId,
        repo,
        branch,
        statusCode: response.status,
        reason: 'rate_limited',
      },
      'System update check was rate-limited by GitHub'
    );
    return buildUnknownUpdateStatus(env, 'rate_limited', checkedAt);
  }

  if (response.status === 404) {
    log.warn(
      {
        requestId,
        repo,
        branch,
        statusCode: response.status,
        reason: 'commit_not_found',
      },
      'System update check commit or branch not found on GitHub'
    );
    return buildUnknownUpdateStatus(env, 'commit_not_found', checkedAt);
  }

  if (!response.ok) {
    log.warn(
      {
        requestId,
        repo,
        branch,
        statusCode: response.status,
        reason: 'github_error',
      },
      'System update check received non-2xx response from GitHub'
    );
    return buildUnknownUpdateStatus(env, 'github_error', checkedAt);
  }

  let body: GitHubCompareResponse;
  try {
    const parsed = (await response.json()) as unknown;
    if (!parsed || typeof parsed !== 'object') {
      throw new Error('Unexpected GitHub response payload');
    }
    body = parsed as GitHubCompareResponse;
  } catch (err) {
    log.warn(
      {
        requestId,
        repo,
        branch,
        reason: 'github_error',
        errorMessage: err instanceof Error ? err.message : 'Invalid JSON response',
      },
      'System update check failed to parse GitHub response'
    );
    return buildUnknownUpdateStatus(env, 'github_error', checkedAt);
  }

  const commits = mapGitHubCommits(body.commits);
  const aheadBy =
    typeof body.ahead_by === 'number' && Number.isFinite(body.ahead_by) ? body.ahead_by : 0;
  const updateAvailable = aheadBy > 0;

  let latest: UpdateStatusDto['latest'] = null;
  const headCommit = commits[commits.length - 1];
  if (headCommit) {
    latest = {
      commit: headCommit.sha,
      shortCommit: headCommit.shortCommit,
      committedAt: headCommit.date,
    };
  } else if (typeof body.base_commit?.sha === 'string' && body.base_commit.sha.trim().length > 0) {
    const baseSha = body.base_commit.sha.trim();
    latest = {
      commit: baseSha,
      shortCommit: toShortCommit(baseSha),
      committedAt:
        typeof body.base_commit?.commit?.author?.date === 'string'
          ? body.base_commit.commit.author.date
          : null,
    };
  } else if (body.status === 'identical') {
    latest = {
      commit: currentCommit,
      shortCommit: toShortCommit(currentCommit),
      committedAt: null,
    };
  }

  return {
    current: {
      version: env.APP_VERSION,
      commit: currentCommit,
      shortCommit: toShortCommit(currentCommit),
    },
    latest,
    updateAvailable,
    aheadBy,
    status: 'ok',
    commits,
    checkedAt,
    cached: false,
  };
}

export async function getSystemUpdateStatus(
  env: AppEnv,
  options: UpdateCheckOptions = {}
): Promise<UpdateStatusDto> {
  const currentCommit = env.APP_GIT_SHA.trim() || 'unknown';
  const branch = env.UPDATE_CHECK_BRANCH.trim() || 'main';

  if (isPlaceholderCommit(currentCommit)) {
    return buildUnknownUpdateStatus(env, 'not_configured');
  }

  const cacheKey = `${currentCommit}:${branch}`;
  const now = Date.now();
  const cachedEntry = updateStatusCache.get(cacheKey);
  if (cachedEntry && now < cachedEntry.expiresAt) {
    return {
      ...cachedEntry.payload,
      cached: true,
    };
  }

  const existingInFlight = inFlightRequests.get(cacheKey);
  if (existingInFlight) {
    const shared = await existingInFlight;
    return {
      ...shared,
      cached: false,
    };
  }

  const requestPromise = fetchGitHubUpdateStatus(env, currentCommit, branch, options)
    .then((result) => {
      if (result.status === 'ok' && env.UPDATE_CHECK_TTL_SECONDS > 0) {
        updateStatusCache.set(cacheKey, {
          payload: result,
          expiresAt: Date.now() + env.UPDATE_CHECK_TTL_SECONDS * 1000,
        });
      }
      return result;
    })
    .finally(() => {
      inFlightRequests.delete(cacheKey);
    });

  inFlightRequests.set(cacheKey, requestPromise);
  return requestPromise;
}
