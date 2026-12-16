import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  ArrowUpCircle,
  CheckCircle2,
  Clock,
  GitCommitHorizontal,
  Info,
  Loader2,
  RefreshCw,
  RotateCcw,
} from 'lucide-react';
import { useSubVault } from '../../context/SubVaultContext';
import { apiRequest } from '../../services/apiClient';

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
  const { db, t } = useSubVault();
  const locale = db.settings.language === 'ar' ? 'ar' : 'en';
  const copy = t.settings.update;

  const [data, setData] = useState<UpdateStatusDto | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [requestError, setRequestError] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const requestSeqRef = useRef(0);
  const fallbackErrorRef = useRef(copy.unknownBody);
  fallbackErrorRef.current = copy.unknownBody;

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

  useEffect(() => {
    mountedRef.current = true;
    void fetchUpdateStatus();
    return () => {
      mountedRef.current = false;
      requestSeqRef.current += 1;
    };
  }, [fetchUpdateStatus]);

  const unknownMessage = (() => {
    if (!data || data.status !== 'unknown') return copy.unknownBody;
    if (data.reason === 'rate_limited') return copy.rateLimited;
    if (data.reason === 'not_configured') return copy.notConfigured;
    return copy.unknownBody;
  })();

  const formattedCheckedAt = data ? formatDateTime(data.checkedAt, locale) : '';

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
          disabled={loading}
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
            onClick={() => void fetchUpdateStatus()}
            className="inline-flex h-8 items-center gap-1.5 self-start sm:self-auto rounded-xl border border-zinc-200 dark:border-white/[0.08] bg-white dark:bg-[#1B1B21] px-3 text-xs font-medium text-zinc-700 dark:text-zinc-200 hover:border-[#8B5CF6]/50 transition-colors shrink-0"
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

      {/* Disabled Phase 1 update action */}
      <div className="border-t border-zinc-100 dark:border-white/[0.06] pt-4 space-y-2">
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
      </div>
    </section>
  );
};
