import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  ArrowUpCircle,
  CheckCircle2,
  Clock,
  GitCommitHorizontal,
  Info,
  Loader2,
  RefreshCw,
  RotateCcw,
} from 'lucide-react';
import { ConfirmDialog } from '../common/ConfirmDialog';
import { useSubVault } from '../../context/SubVaultContext';
import { ApiClientError, apiRequest } from '../../services/apiClient';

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

interface ApplyUpdateAcceptedDto {
  state: 'running';
  targetSha: string | null;
  requestedAt: string;
}

type PluralBucket = 'zero' | 'one' | 'two' | 'few' | 'many' | 'other';

interface DurationCopy {
  connector: string;
  minute: Record<PluralBucket, string>;
  second: Record<PluralBucket, string>;
}

const POLL_INTERVAL_MS = 2000;
const STALE_WARNING_MS = 30 * 60 * 1000;

function isActiveRunnerState(state: UpdateRunnerStateValue | null | undefined): boolean {
  return state === 'pending' || state === 'running';
}

function parseCooldownRemainingSeconds(message: string | null | undefined): number | null {
  if (!message) return null;
  const match = message.match(/(\d+)\s*s\b/i);
  if (!match || !match[1]) return null;
  const parsed = Number.parseInt(match[1], 10);
  return Number.isNaN(parsed) || parsed <= 0 ? null : parsed;
}

function selectPluralBucket(n: number, locale: 'en' | 'ar'): PluralBucket {
  try {
    const rule = new Intl.PluralRules(locale).select(n);
    if (
      rule === 'zero' ||
      rule === 'one' ||
      rule === 'two' ||
      rule === 'few' ||
      rule === 'many' ||
      rule === 'other'
    ) {
      return rule;
    }
  } catch {
    // Fallback handled below
  }
  if (n === 0) return 'zero';
  if (n === 1) return 'one';
  if (n === 2) return 'two';
  if (locale === 'ar') {
    const mod100 = n % 100;
    if (mod100 >= 3 && mod100 <= 10) return 'few';
    if (mod100 >= 11 && mod100 <= 99) return 'many';
  }
  return 'other';
}

function formatDurationUnit(
  n: number,
  locale: 'en' | 'ar',
  forms: Record<PluralBucket, string>
): string {
  const bucket = selectPluralBucket(n, locale);
  return forms[bucket].replace('{n}', String(n));
}

function formatDuration(
  totalSeconds: number,
  locale: 'en' | 'ar',
  durationCopy: DurationCopy
): string {
  const safeSeconds = Math.max(0, Math.floor(totalSeconds));
  const minutes = Math.floor(safeSeconds / 60);
  const seconds = safeSeconds % 60;

  if (minutes > 0 && seconds > 0) {
    return `${formatDurationUnit(minutes, locale, durationCopy.minute)}${durationCopy.connector}${formatDurationUnit(seconds, locale, durationCopy.second)}`;
  }
  if (minutes > 0) {
    return formatDurationUnit(minutes, locale, durationCopy.minute);
  }
  return formatDurationUnit(seconds, locale, durationCopy.second);
}

function formatDateTime(iso: string | null | undefined, locale: string): string {
  if (!iso) return '';
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return '';
  try {
    return new Intl.DateTimeFormat(locale, {
      dateStyle: 'medium',
      timeStyle: 'short',
    }).format(parsed);
  } catch {
    return parsed.toISOString();
  }
}

function formatCommitDate(iso: string | null | undefined, locale: string): string {
  if (!iso) return '';
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return '';
  try {
    return new Intl.DateTimeFormat(locale, {
      dateStyle: 'medium',
    }).format(parsed);
  } catch {
    return parsed.toISOString().slice(0, 10);
  }
}

export const UpdateSection: React.FC = () => {
  const { authUser, db, t } = useSubVault();
  const locale = db.settings.language === 'ar' ? 'ar' : 'en';
  const copy = t.settings.update;
  const isSuperAdmin = authUser?.platformRole === 'super_admin';

  const [data, setData] = useState<UpdateStatusDto | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [requestError, setRequestError] = useState<string | null>(null);

  const [runnerState, setRunnerState] = useState<RunnerStateDto | null>(null);
  const [runnerLoading, setRunnerLoading] = useState<boolean>(isSuperAdmin);
  const [confirmOpen, setConfirmOpen] = useState<boolean>(false);
  const [applySubmitting, setApplySubmitting] = useState<boolean>(false);
  const [applyNotice, setApplyNotice] = useState<{
    tone: 'amber' | 'neutral' | 'red';
    message: string;
  } | null>(null);
  const [nowMs, setNowMs] = useState<number>(() => Date.now());

  const mountedRef = useRef(true);
  const requestSeqRef = useRef(0);
  const pollTimerRef = useRef<number | null>(null);
  const pollStartedAtRef = useRef<number | null>(null);
  const fallbackErrorRef = useRef(copy.unknownBody);
  fallbackErrorRef.current = copy.unknownBody;

  const isRunning = applySubmitting || isActiveRunnerState(runnerState?.state);
  const isRunnerAvailable = runnerState?.available === true;

  const clearPollTimer = useCallback(() => {
    if (pollTimerRef.current !== null) {
      window.clearTimeout(pollTimerRef.current);
      pollTimerRef.current = null;
    }
  }, []);

  const fetchUpdateStatus = useCallback(async () => {
    const seq = ++requestSeqRef.current;
    setLoading(true);
    setRequestError(null);

    try {
      const response = await apiRequest<{ data: UpdateStatusDto }>('/api/v1/system/update');
      if (!mountedRef.current || seq !== requestSeqRef.current) return;
      setData(response.data);
    } catch (err) {
      if (!mountedRef.current || seq !== requestSeqRef.current) return;
      setRequestError(err instanceof Error ? err.message : fallbackErrorRef.current);
    } finally {
      if (mountedRef.current && seq === requestSeqRef.current) {
        setLoading(false);
      }
    }
  }, []);

  const fetchRunnerState = useCallback(async (): Promise<RunnerStateDto | null> => {
    try {
      const response = await apiRequest<{ data: RunnerStateDto }>('/api/v1/system/update/apply');
      if (!mountedRef.current) return null;
      setRunnerState(response.data);
      if (response.data.state === 'skipped') {
        setNowMs(Date.now());
      }
      if (
        response.data.available &&
        !isActiveRunnerState(response.data.state) &&
        response.data.state !== 'idle'
      ) {
        setApplyNotice(null);
      }
      return response.data;
    } catch (err) {
      if (!mountedRef.current) return null;
      if (err instanceof ApiClientError && err.status === 503) {
        setRunnerState({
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
        });
      }
      return null;
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    void fetchUpdateStatus();

    if (isSuperAdmin) {
      setRunnerLoading(true);
      void fetchRunnerState().finally(() => {
        if (mountedRef.current) {
          setRunnerLoading(false);
        }
      });
    } else {
      setRunnerState(null);
      setRunnerLoading(false);
    }

    return () => {
      mountedRef.current = false;
      requestSeqRef.current += 1;
      clearPollTimer();
    };
  }, [clearPollTimer, fetchRunnerState, fetchUpdateStatus, isSuperAdmin]);

  // Poll GET /api/v1/system/update/apply every 2s while state is pending or running; never poll when idle or terminal
  useEffect(() => {
    if (!isSuperAdmin || !isActiveRunnerState(runnerState?.state)) {
      clearPollTimer();
      pollStartedAtRef.current = null;
      return;
    }

    if (pollStartedAtRef.current === null) {
      pollStartedAtRef.current = Date.now();
    }

    let cancelled = false;

    const scheduleNext = () => {
      clearPollTimer();
      if (cancelled || !mountedRef.current) return;
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
        return;
      }

      pollTimerRef.current = window.setTimeout(async () => {
        pollTimerRef.current = null;
        if (cancelled || !mountedRef.current) return;
        if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
          return;
        }

        const next = await fetchRunnerState();
        if (cancelled || !mountedRef.current) return;
        if (next && !isActiveRunnerState(next.state)) {
          pollStartedAtRef.current = null;
          if (next.state === 'idle' && next.message) {
            setApplyNotice({ tone: 'amber', message: copy.takingLonger });
          } else {
            setApplyNotice(null);
          }
          if (next.state === 'success') {
            void fetchUpdateStatus();
          }
          return;
        }
        scheduleNext();
      }, POLL_INTERVAL_MS);
    };

    const handleVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        clearPollTimer();
      } else if (!cancelled && mountedRef.current) {
        scheduleNext();
      }
    };

    scheduleNext();
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', handleVisibilityChange);
    }

    return () => {
      cancelled = true;
      clearPollTimer();
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', handleVisibilityChange);
      }
    };
  }, [clearPollTimer, copy.takingLonger, fetchRunnerState, fetchUpdateStatus, isSuperAdmin, runnerState?.state]);

  const skippedCooldownRemainingSec = (() => {
    if (runnerState?.state !== 'skipped') return null;
    const remainingAtSkipSec = parseCooldownRemainingSeconds(runnerState.message);
    const finishedAtMs = runnerState.finishedAt ? Date.parse(runnerState.finishedAt) : Number.NaN;
    if (remainingAtSkipSec === null || Number.isNaN(finishedAtMs)) {
      return null;
    }
    const liveRemainingSec = Math.ceil(
      (finishedAtMs + remainingAtSkipSec * 1000 - nowMs) / 1000
    );
    return liveRemainingSec > 0 ? liveRemainingSec : null;
  })();

  // Update the elapsed timer (or active skipped cooldown countdown) once per second with zero network requests
  useEffect(() => {
    const shouldTickElapsed = isRunning && Boolean(runnerState?.startedAt);
    const shouldTickCooldown = skippedCooldownRemainingSec !== null;
    if (!shouldTickElapsed && !shouldTickCooldown) {
      return;
    }
    setNowMs(Date.now());
    const intervalId = window.setInterval(() => {
      setNowMs(Date.now());
    }, 1000);
    return () => {
      window.clearInterval(intervalId);
    };
  }, [isRunning, runnerState?.startedAt, skippedCooldownRemainingSec !== null]);

  const handleConfirmUpdate = async () => {
    setConfirmOpen(false);
    if (!isSuperAdmin || isRunning || !isRunnerAvailable) return;

    setApplySubmitting(true);
    setApplyNotice(null);

    try {
      const response = await apiRequest<{ data: ApplyUpdateAcceptedDto }>(
        '/api/v1/system/update/apply',
        {
          method: 'POST',
          body: {},
        }
      );
      if (!mountedRef.current) return;
      const startedIso = response.data.requestedAt;
      pollStartedAtRef.current = Date.now();
      setNowMs(Date.now());
      setRunnerState((prev) => ({
        state: 'pending',
        available: true,
        message: null,
        requestedBy: authUser?.id ?? prev?.requestedBy ?? null,
        previousSha: prev?.previousSha ?? data?.current.commit ?? null,
        targetSha: response.data.targetSha,
        version: null,
        startedAt: startedIso,
        finishedAt: null,
        updatedAt: startedIso,
        step: 'fetching',
        stepIndex: 0,
        stepsTotal: 4,
        lastDurationSeconds: prev?.lastDurationSeconds ?? null,
        logTail: [],
      }));
    } catch (err) {
      if (!mountedRef.current) return;
      if (err instanceof ApiClientError && err.status === 409) {
        setApplyNotice({ tone: 'amber', message: copy.alreadyRunning });
        void fetchRunnerState();
      } else if (err instanceof ApiClientError && err.status === 503) {
        setApplyNotice({ tone: 'neutral', message: copy.runnerUnavailable });
        setRunnerState((prev) => ({
          state: prev?.state ?? 'idle',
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
          lastDurationSeconds: prev?.lastDurationSeconds ?? null,
          logTail: [],
        }));
      } else {
        setApplyNotice({
          tone: 'red',
          message: err instanceof Error ? err.message : copy.failed,
        });
      }
    } finally {
      if (mountedRef.current) {
        setApplySubmitting(false);
      }
    }
  };

  const unknownMessage = (() => {
    if (!data || data.status !== 'unknown') return copy.unknownBody;
    if (data.reason === 'rate_limited') return copy.rateLimited;
    if (data.reason === 'not_configured') return copy.notConfigured;
    return copy.unknownBody;
  })();

  const formattedCheckedAt = data ? formatDateTime(data.checkedAt, locale) : '';
  const visibleLogLines = runnerState?.logTail ? runnerState.logTail.slice(-20) : [];

  const startedAtMs = runnerState?.startedAt ? Date.parse(runnerState.startedAt) : Number.NaN;
  const updatedAtMs = runnerState?.updatedAt ? Date.parse(runnerState.updatedAt) : Number.NaN;
  const elapsedSeconds =
    isRunning && !Number.isNaN(startedAtMs)
      ? Math.max(0, Math.floor((nowMs - startedAtMs) / 1000))
      : null;
  const formattedElapsed =
    elapsedSeconds !== null ? formatDuration(elapsedSeconds, locale, copy.duration) : null;
  const formattedLastDuration =
    runnerState?.lastDurationSeconds !== null && runnerState?.lastDurationSeconds !== undefined
      ? copy.lastUpdateTook.replace(
          '{duration}',
          formatDuration(runnerState.lastDurationSeconds, locale, copy.duration)
        )
      : null;

  const isPastStaleThreshold =
    isRunning &&
    ((elapsedSeconds !== null && elapsedSeconds * 1000 >= STALE_WARNING_MS) ||
      (!Number.isNaN(updatedAtMs) && nowMs - updatedAtMs >= STALE_WARNING_MS));

  const isRollingBack =
    runnerState?.step === 'rolling_back' || runnerState?.step === 'rollback';
  const stepsTotal = runnerState?.stepsTotal ?? (isRollingBack ? 5 : 4);
  const currentStepIndex =
    runnerState?.stepIndex ??
    (isRollingBack ? 5 : runnerState?.state === 'running' ? 1 : 0);

  const currentStepLabel = (() => {
    if (runnerState?.state === 'pending' && currentStepIndex === 0) {
      return copy.stepPending;
    }
    switch (runnerState?.step) {
      case 'fetching':
        return copy.stepFetching;
      case 'building':
        return copy.stepBuilding;
      case 'restarting':
        return copy.stepRestarting;
      case 'done':
        return copy.stepDone;
      case 'rolling_back':
      case 'rollback':
        return copy.stepRollingBack;
      default:
        if (currentStepIndex === 1) return copy.stepFetching;
        if (currentStepIndex === 2) return copy.stepBuilding;
        if (currentStepIndex === 3) return copy.stepRestarting;
        if (currentStepIndex === 4) return copy.stepDone;
        if (currentStepIndex >= 5) return copy.stepRollingBack;
        return copy.running;
    }
  })();

  const stepItems = isRollingBack
    ? [
        { index: 1, key: 'fetching', label: copy.stepFetching },
        { index: 2, key: 'building', label: copy.stepBuilding },
        { index: 3, key: 'restarting', label: copy.stepRestarting },
        { index: 4, key: 'done', label: copy.stepDone },
        { index: 5, key: 'rolling_back', label: copy.stepRollingBack },
      ]
    : [
        { index: 1, key: 'fetching', label: copy.stepFetching },
        { index: 2, key: 'building', label: copy.stepBuilding },
        { index: 3, key: 'restarting', label: copy.stepRestarting },
        { index: 4, key: 'done', label: copy.stepDone },
      ];

  const skippedMessage = (() => {
    if (runnerState?.state !== 'skipped') return null;
    if (skippedCooldownRemainingSec !== null) {
      return copy.skippedCooldown.replace(
        '{remaining}',
        formatDuration(skippedCooldownRemainingSec, locale, copy.duration)
      );
    }
    return copy.skipped;
  })();

  return (
    <section className="rounded-2xl border border-zinc-200 dark:border-white/[0.08] bg-white dark:bg-[#141418] p-6 space-y-5">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-zinc-100 dark:border-white/[0.06] pb-4">
        <div className="flex items-start gap-3">
          <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-[#8B5CF6]/15 text-[#8B5CF6]">
            <ArrowUpCircle className="h-4.5 w-4.5" />
          </div>
          <div>
            <h3 className="text-base font-semibold text-zinc-900 dark:text-white">
              {copy.title}
            </h3>
            <p className="mt-0.5 text-xs leading-relaxed text-zinc-500 dark:text-zinc-400">
              {copy.subtitle}
            </p>
          </div>
        </div>

        <button
          type="button"
          disabled={loading || isRunning}
          onClick={() => void fetchUpdateStatus()}
          className="inline-flex h-9 items-center gap-1.5 self-start sm:self-auto rounded-xl border border-zinc-200 dark:border-white/[0.08] bg-zinc-50 dark:bg-[#1B1B21] px-3.5 text-xs font-medium text-zinc-700 dark:text-zinc-200 hover:border-[#8B5CF6]/50 disabled:opacity-60 transition-colors shrink-0"
        >
          {loading ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin text-[#8B5CF6]" />
          ) : (
            <RefreshCw className="h-3.5 w-3.5 text-[#8B5CF6]" />
          )}
          <span>{copy.checkAgain}</span>
        </button>
      </div>

      {loading && !data ? (
        <div className="flex items-center justify-center py-8 text-xs text-zinc-500 dark:text-zinc-400 gap-2">
          <Loader2 className="h-4 w-4 animate-spin text-[#8B5CF6]" />
          <span>{copy.title}...</span>
        </div>
      ) : requestError && !data ? (
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 rounded-xl border border-zinc-200 dark:border-white/[0.08] bg-zinc-50 dark:bg-white/[0.02] px-4 py-3 text-xs text-zinc-600 dark:text-zinc-300">
          <div className="flex items-start gap-2">
            <Info className="h-4 w-4 shrink-0 mt-0.5 text-zinc-500 dark:text-zinc-400" />
            <div>
              <p className="font-medium text-zinc-900 dark:text-white">{copy.unknownTitle}</p>
              <p className="mt-0.5 text-zinc-500 dark:text-zinc-400">{requestError}</p>
            </div>
          </div>
          <button
            type="button"
            disabled={isRunning}
            onClick={() => void fetchUpdateStatus()}
            className="inline-flex h-8 items-center gap-1.5 self-start sm:self-auto rounded-xl border border-zinc-200 dark:border-white/[0.08] bg-white dark:bg-[#1B1B21] px-3 text-xs font-medium text-zinc-700 dark:text-zinc-200 hover:border-[#8B5CF6]/50 disabled:opacity-60 transition-colors shrink-0"
          >
            <RotateCcw className="h-3.5 w-3.5" />
            <span>{copy.retry}</span>
          </button>
        </div>
      ) : data ? (
        <div className="space-y-4">
          {/* Current version & commit metadata */}
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="rounded-xl border border-zinc-200 dark:border-white/[0.08] bg-zinc-50/70 dark:bg-white/[0.02] px-4 py-3">
              <div className="text-xs text-zinc-500 dark:text-zinc-400">{copy.currentVersion}</div>
              <div className="mt-1 text-sm font-semibold font-mono text-zinc-900 dark:text-white">
                {data.current.version}
              </div>
            </div>

            <div className="rounded-xl border border-zinc-200 dark:border-white/[0.08] bg-zinc-50/70 dark:bg-white/[0.02] px-4 py-3">
              <div className="text-xs text-zinc-500 dark:text-zinc-400">{copy.currentCommit}</div>
              <div className="mt-1 inline-flex items-center gap-1.5 text-sm font-semibold font-mono text-zinc-900 dark:text-white">
                <GitCommitHorizontal className="h-4 w-4 text-[#8B5CF6]" />
                <span>{data.current.shortCommit}</span>
              </div>
            </div>
          </div>

          {/* Status presentation */}
          {data.status === 'ok' && data.updateAvailable === false && (
            <div className="flex items-center gap-2.5 rounded-xl border border-emerald-500/25 bg-emerald-500/10 px-4 py-3 text-sm font-medium text-emerald-700 dark:text-emerald-400">
              <CheckCircle2 className="h-4 w-4 shrink-0" />
              <span>{copy.upToDate}</span>
            </div>
          )}

          {data.status === 'ok' && data.updateAvailable === true && (
            <div className="space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-500/25 bg-amber-500/10 px-4 py-3">
                <div className="inline-flex items-center gap-2 text-sm font-medium text-amber-800 dark:text-amber-300">
                  <ArrowUpCircle className="h-4 w-4 shrink-0" />
                  <span>{copy.updateAvailable}</span>
                </div>
                <span className="inline-flex items-center rounded-lg border border-amber-500/30 bg-amber-500/15 px-2.5 py-0.5 text-xs font-semibold text-amber-800 dark:text-amber-200 tabular-nums">
                  {data.aheadBy !== null && data.aheadBy > 0 ? data.aheadBy : data.commits.length}{' '}
                  {copy.newCommits}
                </span>
              </div>

              <div className="rounded-xl border border-zinc-200 dark:border-white/[0.08] bg-zinc-50/50 dark:bg-white/[0.02] p-4 space-y-3">
                <h4 className="text-xs font-semibold uppercase tracking-wide text-zinc-600 dark:text-zinc-300">
                  {copy.changesTitle}
                </h4>
                {data.commits.length === 0 ? (
                  <p className="text-xs text-zinc-500 dark:text-zinc-400">{copy.noChanges}</p>
                ) : (
                  <ul className="divide-y divide-zinc-200/70 dark:divide-white/[0.06]">
                    {data.commits.map((commit) => {
                      const commitDate = formatCommitDate(commit.date, locale);
                      return (
                        <li
                          key={commit.sha}
                          className="flex flex-col sm:flex-row sm:items-center justify-between gap-1.5 py-2.5 first:pt-0 last:pb-0 text-xs"
                        >
                          <div className="flex items-start gap-2 min-w-0">
                            <span className="shrink-0 rounded-md border border-zinc-200 dark:border-white/[0.08] bg-white dark:bg-[#1B1B21] px-1.5 py-0.5 font-mono text-[11px] text-[#7C3AED] dark:text-[#C4B5FD]">
                              {commit.shortCommit}
                            </span>
                            <span className="text-sm text-zinc-800 dark:text-zinc-200 break-words">
                              {commit.message}
                            </span>
                          </div>
                          {commitDate && (
                            <span className="shrink-0 text-xs text-zinc-500 dark:text-zinc-400 tabular-nums">
                              {commitDate}
                            </span>
                          )}
                        </li>
                      );
                    })}
                  </ul>
                )}
              </div>
            </div>
          )}

          {data.status === 'unknown' && (
            <div className="flex items-start gap-2.5 rounded-xl border border-zinc-200 dark:border-white/[0.08] bg-zinc-50 dark:bg-white/[0.02] px-4 py-3 text-xs text-zinc-600 dark:text-zinc-300">
              <Info className="h-4 w-4 shrink-0 mt-0.5 text-zinc-500 dark:text-zinc-400" />
              <div className="space-y-0.5">
                <p className="text-sm font-medium text-zinc-900 dark:text-white">
                  {copy.unknownTitle}
                </p>
                <p className="leading-relaxed text-zinc-500 dark:text-zinc-400">
                  {unknownMessage}
                </p>
              </div>
            </div>
          )}

          {/* Last checked & cached info */}
          <div className="flex flex-wrap items-center gap-3 text-xs text-zinc-500 dark:text-zinc-400">
            {formattedCheckedAt && (
              <span className="inline-flex items-center gap-1.5">
                <Clock className="h-3.5 w-3.5" />
                <span>
                  {copy.lastChecked}: {formattedCheckedAt}
                </span>
              </span>
            )}
            {data.cached && (
              <span className="inline-flex items-center rounded-lg border border-zinc-200 dark:border-white/[0.08] bg-zinc-100 dark:bg-white/[0.04] px-2 py-0.5 text-[11px] font-medium text-zinc-600 dark:text-zinc-300">
                {copy.cached}
              </span>
            )}
          </div>
        </div>
      ) : null}

      {/* Super-admin update runner progress / result blocks */}
      {isSuperAdmin && (
        <div className="space-y-3">
          {applyNotice && (
            <div
              className={`flex items-start gap-2.5 rounded-xl border px-4 py-3 text-xs ${
                applyNotice.tone === 'amber'
                  ? 'border-amber-500/25 bg-amber-500/10 text-amber-800 dark:text-amber-300'
                  : applyNotice.tone === 'red'
                    ? 'border-red-500/30 bg-red-500/10 text-red-700 dark:text-red-300'
                    : 'border-zinc-200 dark:border-white/[0.08] bg-zinc-50 dark:bg-white/[0.02] text-zinc-600 dark:text-zinc-300'
              }`}
            >
              <Info className="h-4 w-4 shrink-0 mt-0.5" />
              <span>{applyNotice.message}</span>
            </div>
          )}

          {isRunning && (
            <div
              className={`rounded-xl border p-4 space-y-3 ${
                isRollingBack
                  ? 'border-amber-500/30 bg-amber-500/10 text-amber-800 dark:text-amber-300'
                  : 'border-[#8B5CF6]/30 bg-[#8B5CF6]/10 text-[#6D28D9] dark:text-[#C4B5FD]'
              }`}
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2.5 text-sm font-medium">
                  <Loader2 className="h-4 w-4 shrink-0 animate-spin" />
                  <span>{currentStepLabel}</span>
                </div>
                <div className="flex flex-wrap items-center gap-3 text-xs font-medium tabular-nums">
                  {currentStepIndex > 0 && (
                    <span>
                      {copy.stepCounter
                        .replace('{current}', String(Math.min(currentStepIndex, stepsTotal)))
                        .replace('{total}', String(stepsTotal))}
                    </span>
                  )}
                  {formattedElapsed && (
                    <span
                      className={`inline-flex items-center gap-1 rounded-lg border bg-white/60 dark:bg-black/20 px-2 py-0.5 font-mono ${
                        isRollingBack ? 'border-amber-500/30' : 'border-[#8B5CF6]/30'
                      }`}
                    >
                      <Clock className="h-3 w-3" />
                      <span>
                        {copy.elapsed}: {formattedElapsed}
                      </span>
                    </span>
                  )}
                </div>
              </div>

              <div
                className={`grid gap-1.5 ${isRollingBack ? 'grid-cols-5' : 'grid-cols-4'}`}
                aria-hidden="true"
              >
                {stepItems.map((item) => {
                  const isCompleted = currentStepIndex > item.index;
                  const isCurrent = currentStepIndex === item.index;
                  const barActiveClass = isRollingBack
                    ? isCurrent
                      ? 'bg-amber-500 animate-pulse'
                      : 'bg-amber-500/60'
                    : isCurrent
                      ? 'bg-[#8B5CF6] animate-pulse'
                      : 'bg-[#8B5CF6]';
                  const barIdleClass = isRollingBack ? 'bg-amber-500/20' : 'bg-[#8B5CF6]/20';
                  return (
                    <div key={item.key} className="space-y-1">
                      <div
                        className={`h-1.5 rounded-full transition-colors ${
                          isCompleted || isCurrent ? barActiveClass : barIdleClass
                        }`}
                      />
                      <div
                        className={`truncate text-[11px] ${
                          isCurrent || isCompleted ? 'font-medium opacity-100' : 'opacity-60'
                        }`}
                      >
                        {item.index}. {item.label}
                      </div>
                    </div>
                  );
                })}
              </div>

              {isPastStaleThreshold && (
                <div className="flex items-start gap-2 rounded-lg border border-amber-500/30 bg-amber-500/15 px-3 py-2 text-xs text-amber-900 dark:text-amber-200">
                  <AlertTriangle className="h-3.5 w-3.5 shrink-0 mt-0.5" />
                  <span>{copy.takingLonger}</span>
                </div>
              )}

              {formattedLastDuration && (
                <div className="text-xs opacity-80">{formattedLastDuration}</div>
              )}
            </div>
          )}

          {!isRunning && runnerState?.state === 'skipped' && skippedMessage && (
            <div className="flex items-start gap-2.5 rounded-xl border border-amber-500/25 bg-amber-500/10 px-4 py-3 text-sm text-amber-800 dark:text-amber-300">
              <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" />
              <span>{skippedMessage}</span>
            </div>
          )}

          {!isRunning && !applyNotice && runnerState?.state === 'idle' && runnerState.message && (
            <div className="flex items-start gap-2.5 rounded-xl border border-amber-500/25 bg-amber-500/10 px-4 py-3 text-sm text-amber-800 dark:text-amber-300">
              <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" />
              <div className="space-y-0.5">
                <p className="font-medium">{runnerState.message}</p>
                <p className="text-xs opacity-90">{copy.takingLonger}</p>
              </div>
            </div>
          )}

          {!isRunning && runnerState?.state === 'success' && (
            <div className="flex items-start gap-2.5 rounded-xl border border-emerald-500/25 bg-emerald-500/10 px-4 py-3 text-sm text-emerald-700 dark:text-emerald-400">
              <CheckCircle2 className="h-4 w-4 shrink-0 mt-0.5" />
              <div className="space-y-0.5">
                {runnerState.version && (
                  <p className="font-semibold font-mono">{runnerState.version}</p>
                )}
                <p>{copy.reloadHint}</p>
                {formattedLastDuration && (
                  <p className="text-xs text-emerald-700/80 dark:text-emerald-300/80">
                    {formattedLastDuration}
                  </p>
                )}
              </div>
            </div>
          )}

          {!isRunning && runnerState?.state === 'rolled_back' && (
            <div className="flex items-start gap-2.5 rounded-xl border border-amber-500/25 bg-amber-500/10 px-4 py-3 text-sm text-amber-800 dark:text-amber-300">
              <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" />
              <span>{copy.rolledBack}</span>
            </div>
          )}

          {!isRunning && runnerState?.state === 'failed' && (
            <div className="rounded-xl border border-red-500/30 bg-red-500/10 p-4 space-y-3 text-red-700 dark:text-red-300">
              <div className="flex items-start gap-2.5 text-sm font-medium">
                <AlertCircle className="h-4 w-4 shrink-0 mt-0.5" />
                <span>{copy.failed}</span>
              </div>
              {visibleLogLines.length > 0 && (
                <div className="space-y-1.5">
                  <div className="text-xs font-semibold text-red-700/90 dark:text-red-300/90">
                    {copy.logTitle}
                  </div>
                  <pre className="max-h-60 overflow-auto rounded-lg border border-red-500/20 bg-zinc-950/90 p-3 font-mono text-xs leading-relaxed text-zinc-100 whitespace-pre-wrap break-words">
                    {visibleLogLines.join('\n')}
                  </pre>
                </div>
              )}
            </div>
          )}

          {!isRunning && runnerState?.state !== 'success' && formattedLastDuration && (
            <div className="flex items-center gap-1.5 text-xs text-zinc-500 dark:text-zinc-400">
              <Clock className="h-3.5 w-3.5" />
              <span>{formattedLastDuration}</span>
            </div>
          )}
        </div>
      )}

      {/* Update action footer */}
      <div className="border-t border-zinc-100 dark:border-white/[0.06] pt-4 space-y-2">
        {!isSuperAdmin ? (
          <>
            <button
              type="button"
              disabled
              aria-disabled="true"
              className="inline-flex h-9 items-center justify-center gap-1.5 rounded-xl bg-[#7C3AED] px-4 text-xs font-semibold text-white opacity-50 cursor-not-allowed"
            >
              <ArrowUpCircle className="h-3.5 w-3.5" />
              <span>{copy.updateNow}</span>
            </button>
            <p className="text-xs leading-relaxed text-zinc-500 dark:text-zinc-400">
              {copy.notWired}
            </p>
          </>
        ) : runnerLoading ? (
          <button
            type="button"
            disabled
            aria-disabled="true"
            className="inline-flex h-9 items-center justify-center gap-1.5 rounded-xl bg-[#7C3AED] px-4 text-xs font-semibold text-white opacity-50 cursor-not-allowed"
          >
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
            <span>{copy.updateNow}</span>
          </button>
        ) : isRunnerAvailable ? (
          <button
            type="button"
            disabled={isRunning}
            aria-disabled={isRunning ? 'true' : undefined}
            onClick={() => setConfirmOpen(true)}
            className="inline-flex h-9 items-center justify-center gap-1.5 rounded-xl bg-[#7C3AED] px-4 text-xs font-semibold text-white hover:bg-[#6D28D9] disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
          >
            {isRunning ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <ArrowUpCircle className="h-3.5 w-3.5" />
            )}
            <span>{copy.updateNow}</span>
          </button>
        ) : (
          <>
            <button
              type="button"
              disabled
              aria-disabled="true"
              className="inline-flex h-9 items-center justify-center gap-1.5 rounded-xl bg-[#7C3AED] px-4 text-xs font-semibold text-white opacity-50 cursor-not-allowed"
            >
              <ArrowUpCircle className="h-3.5 w-3.5" />
              <span>{copy.updateNow}</span>
            </button>
            <p className="text-xs leading-relaxed text-zinc-500 dark:text-zinc-400">
              {copy.runnerUnavailable}
            </p>
          </>
        )}
      </div>

      <ConfirmDialog
        open={confirmOpen}
        title={copy.confirmTitle}
        body={copy.confirmBody}
        danger
        confirmLabel={copy.confirmAction}
        onCancel={() => setConfirmOpen(false)}
        onConfirm={() => void handleConfirmUpdate()}
      />
    </section>
  );
};
