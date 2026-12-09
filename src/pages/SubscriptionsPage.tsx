import React, { useEffect, useMemo, useState } from 'react';
import {
  Archive,
  ArchiveRestore,
  ArrowUpDown,
  Ban,
  ChevronLeft,
  ChevronRight,
  Copy,
  Edit3,
  Eye,
  Plus,
  RotateCcw,
  Search,
  Trash2,
} from 'lucide-react';
import { ConfirmDialog } from '../components/common/ConfirmDialog';
import { RenewalCountdownText, StatusLabel } from '../components/common/StatusText';
import { useSubVault } from '../context/SubVaultContext';
import {
  CurrencyCode,
  Subscription,
  SubscriptionOwner,
  SubscriptionStatus,
  SUPPORTED_CURRENCIES,
} from '../types/subvault';
import {
  formatCurrency,
  formatDate,
  getDaysUntil,
  getEffectiveCycleTotal,
} from '../utils/calculations';

type SortField = 'name' | 'price' | 'nextRenewalDate' | 'status';

interface SubscriptionsPageProps {
  presetCategories?: string[];
  moduleHeading?: string;
}

export const SubscriptionsPage: React.FC<SubscriptionsPageProps> = ({
  presetCategories,
  moduleHeading,
}) => {
  const {
    db,
    t,
    pendingSubFilter,
    clearPendingSubFilter,
    openAddSubscription,
    openEditSubscription,
    setInspectedSubscriptionId,
    duplicateSubscription,
    archiveSubscription,
    cancelSubscription,
    reactivateSubscription,
    deleteSubscription,
    getCategoryById,
    getProviderById,
    getCategoryLabel,
  } = useSubVault();

  const lang = db.settings.language;

  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState<string>('ALL');
  const [categoryFilter, setCategoryFilter] = useState<string>('ALL');
  const [providerFilter, setProviderFilter] = useState<string>('ALL');
  const [currencyFilter, setCurrencyFilter] = useState<string>('ALL');
  const [ownerFilter, setOwnerFilter] = useState<string>('ALL');
  const [showArchived, setShowArchived] = useState(false);

  const [sortField, setSortField] = useState<SortField>('nextRenewalDate');
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('asc');
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(10);

  const [confirmState, setConfirmState] = useState<{
    type: 'delete' | 'cancel';
    sub: Subscription;
  } | null>(null);

  // Apply drill-down filter intents from Dashboard / Categories / Providers
  useEffect(() => {
    if (!pendingSubFilter) return;
    setStatusFilter(pendingSubFilter.status || 'ALL');
    setCategoryFilter(pendingSubFilter.categoryId || 'ALL');
    setProviderFilter(pendingSubFilter.providerId || 'ALL');
    setCurrencyFilter(pendingSubFilter.currency || 'ALL');
    if (pendingSubFilter.search !== undefined) setSearch(pendingSubFilter.search);
    setShowArchived(false);
    setPage(1);
    clearPendingSubFilter();
  }, [pendingSubFilter, clearPendingSubFilter]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return db.subscriptions
      .filter((sub) => {
        if (Boolean(sub.archived) !== showArchived) return false;
        if (presetCategories && presetCategories.length > 0) {
          const cat = getCategoryById(sub.categoryId);
          const matchesId = presetCategories.includes(sub.categoryId);
          const matchesSlug = cat?.slug ? presetCategories.includes(cat.slug) : false;
          if (!matchesId && !matchesSlug) return false;
        }
        if (statusFilter !== 'ALL' && sub.status !== statusFilter) return false;
        if (categoryFilter !== 'ALL' && sub.categoryId !== categoryFilter) return false;
        if (providerFilter !== 'ALL' && sub.providerId !== providerFilter) return false;
        if (currencyFilter !== 'ALL' && sub.currency !== currencyFilter) return false;
        if (ownerFilter !== 'ALL' && sub.owner !== ownerFilter) return false;
        if (q) {
          const provName = getProviderById(sub.providerId)?.name.toLowerCase() || '';
          const catName = getCategoryLabel(getCategoryById(sub.categoryId)).toLowerCase();
          const haystack = [
            sub.name,
            provName,
            catName,
            sub.accountEmail,
            sub.relatedAsset,
            sub.invoiceNumber,
            sub.internalReference,
          ]
            .join(' ')
            .toLowerCase();
          if (!haystack.includes(q)) return false;
        }
        return true;
      })
      .sort((a, b) => {
        let cmp = 0;
        if (sortField === 'name') {
          cmp = a.name.localeCompare(b.name);
        } else if (sortField === 'price') {
          cmp = getEffectiveCycleTotal(a) - getEffectiveCycleTotal(b);
        } else if (sortField === 'nextRenewalDate') {
          cmp = a.nextRenewalDate.localeCompare(b.nextRenewalDate);
        } else if (sortField === 'status') {
          cmp = a.status.localeCompare(b.status);
        }
        return sortDir === 'asc' ? cmp : -cmp;
      });
  }, [
    db.subscriptions,
    showArchived,
    presetCategories,
    statusFilter,
    categoryFilter,
    providerFilter,
    currencyFilter,
    ownerFilter,
    search,
    sortField,
    sortDir,
    getProviderById,
    getCategoryById,
    getCategoryLabel,
  ]);

  const totalPages = Math.max(1, Math.ceil(filtered.length / pageSize));
  const safePage = Math.min(page, totalPages);
  const paginated = useMemo(
    () => filtered.slice((safePage - 1) * pageSize, safePage * pageSize),
    [filtered, safePage, pageSize]
  );

  const hasActiveFilters =
    search !== '' ||
    statusFilter !== 'ALL' ||
    categoryFilter !== 'ALL' ||
    providerFilter !== 'ALL' ||
    currencyFilter !== 'ALL' ||
    ownerFilter !== 'ALL' ||
    showArchived;

  const resetAllFilters = () => {
    setSearch('');
    setStatusFilter('ALL');
    setCategoryFilter('ALL');
    setProviderFilter('ALL');
    setCurrencyFilter('ALL');
    setOwnerFilter('ALL');
    setShowArchived(false);
    setPage(1);
  };

  const toggleSort = (field: SortField) => {
    if (sortField === field) {
      setSortDir((prev) => (prev === 'asc' ? 'desc' : 'asc'));
    } else {
      setSortField(field);
      setSortDir('asc');
    }
  };

  const selectClass =
    'h-9 rounded-xl border border-zinc-200 dark:border-white/[0.08] bg-zinc-50 dark:bg-[#1B1B21] px-2.5 text-xs text-zinc-700 dark:text-zinc-200 focus:border-[#8B5CF6] focus:outline-none';

  return (
    <div className="space-y-5">
      {/* Header */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          {moduleHeading && (
            <h2 className="text-lg font-semibold text-zinc-900 dark:text-white">
              {moduleHeading}
            </h2>
          )}
        </div>

        <div className="flex items-center gap-2 self-start sm:self-auto">
          <div className="inline-flex rounded-lg bg-zinc-100 dark:bg-white/[0.04] p-1">
            <button
              type="button"
              onClick={() => {
                setShowArchived(false);
                setPage(1);
              }}
              className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap ${
                !showArchived
                  ? 'bg-white dark:bg-[#24242C] text-zinc-900 dark:text-white shadow-xs'
                  : 'text-zinc-600 dark:text-zinc-400'
              }`}
            >
              {t.subscriptions.hideArchived}
            </button>
            <button
              type="button"
              onClick={() => {
                setShowArchived(true);
                setPage(1);
              }}
              className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap ${
                showArchived
                  ? 'bg-white dark:bg-[#24242C] text-zinc-900 dark:text-white shadow-xs'
                  : 'text-zinc-600 dark:text-zinc-400'
              }`}
            >
              {t.subscriptions.showArchived}
            </button>
          </div>
        </div>
      </div>

      {/* Filter & Search Toolbar */}
      <div className="rounded-2xl border border-zinc-200 dark:border-white/[0.08] bg-white dark:bg-[#141418] p-4 space-y-3">
        <div className="flex flex-col gap-3 lg:flex-row lg:items-center">
          <div className="relative flex-1">
            <Search className="pointer-events-none absolute start-3 top-1/2 h-4 w-4 -translate-y-1/2 text-zinc-400" />
            <input
              type="text"
              value={search}
              onChange={(e) => {
                setSearch(e.target.value);
                setPage(1);
              }}
              placeholder={t.subscriptions.searchPlaceholder}
              className="h-9 w-full rounded-lg border border-zinc-200 dark:border-white/10 bg-zinc-50 dark:bg-[#1B1B21] ps-9 pe-3 text-sm text-zinc-900 dark:text-white placeholder:text-zinc-400 dark:placeholder:text-zinc-500 focus:border-[#8B5CF6] focus:outline-none"
            />
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <select
              value={statusFilter}
              onChange={(e) => {
                setStatusFilter(e.target.value);
                setPage(1);
              }}
              className={selectClass}
              aria-label={t.subscriptions.columns.status}
            >
              <option value="ALL">{t.subscriptions.allStatuses}</option>
              {(['Active', 'Pending', 'Expired', 'Cancelled'] as SubscriptionStatus[]).map((st) => (
                <option key={st} value={st}>
                  {t.statuses[st]}
                </option>
              ))}
            </select>

            {(!presetCategories || presetCategories.length > 1) && (
              <select
                value={categoryFilter}
                onChange={(e) => {
                  setCategoryFilter(e.target.value);
                  setPage(1);
                }}
                className={selectClass}
                aria-label={t.subscriptions.columns.category}
              >
                <option value="ALL">{t.subscriptions.allCategories}</option>
                {db.categories
                  .filter(
                    (cat) =>
                      !presetCategories ||
                      presetCategories.includes(cat.id) ||
                      (cat.slug ? presetCategories.includes(cat.slug) : false)
                  )
                  .map((cat) => (
                    <option key={cat.id} value={cat.id}>
                      {getCategoryLabel(cat)}
                    </option>
                  ))}
              </select>
            )}

            <select
              value={providerFilter}
              onChange={(e) => {
                setProviderFilter(e.target.value);
                setPage(1);
              }}
              className={selectClass}
              aria-label={t.subscriptions.columns.provider}
            >
              <option value="ALL">{t.subscriptions.allProviders}</option>
              {db.providers.map((prov) => (
                <option key={prov.id} value={prov.id}>
                  {prov.name}
                </option>
              ))}
            </select>

            <select
              value={currencyFilter}
              onChange={(e) => {
                setCurrencyFilter(e.target.value);
                setPage(1);
              }}
              className={`${selectClass} font-mono`}
              aria-label={t.subscriptions.form.currency}
            >
              <option value="ALL">{t.subscriptions.allCurrencies}</option>
              {SUPPORTED_CURRENCIES.map((c: CurrencyCode) => (
                <option key={c} value={c}>
                  {c}
                </option>
              ))}
            </select>

            <select
              value={ownerFilter}
              onChange={(e) => {
                setOwnerFilter(e.target.value);
                setPage(1);
              }}
              className={selectClass}
              aria-label={t.subscriptions.columns.owner}
            >
              <option value="ALL">{t.subscriptions.allOwners}</option>
              {(['Company', 'Personal'] as SubscriptionOwner[]).map((o) => (
                <option key={o} value={o}>
                  {t.owners[o]}
                </option>
              ))}
            </select>

            {hasActiveFilters && (
              <button
                type="button"
                onClick={resetAllFilters}
                className="inline-flex h-9 items-center gap-1 rounded-lg px-2.5 text-xs font-medium text-[#8B5CF6] hover:bg-[#8B5CF6]/10 transition-colors whitespace-nowrap"
              >
                <RotateCcw className="h-3.5 w-3.5" />
                <span>{t.actions.resetFilters}</span>
              </button>
            )}
          </div>
        </div>
      </div>

      {/* Data Table */}
      <div className="rounded-2xl border border-zinc-200 dark:border-white/[0.08] bg-white dark:bg-[#141418] overflow-hidden">
        {paginated.length === 0 ? (
          <div className="flex flex-col items-center justify-center px-6 py-16 text-center">
            <p className="text-base font-semibold text-zinc-900 dark:text-white">
              {t.subscriptions.emptyTitle}
            </p>
            <p className="mt-1 max-w-md text-sm text-zinc-500 dark:text-zinc-400">
              {t.subscriptions.emptyDesc}
            </p>
            <button
              type="button"
              onClick={openAddSubscription}
              className="mt-4 inline-flex items-center gap-1.5 rounded-lg bg-[#7C3AED] px-4 py-2 text-sm font-medium text-white hover:bg-[#6D28D9]"
            >
              <Plus className="h-4 w-4" />
              <span>{t.actions.addSubscription}</span>
            </button>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-zinc-200 dark:border-white/[0.07] bg-zinc-50/70 dark:bg-white/[0.02] text-xs font-medium text-zinc-500 dark:text-zinc-400">
                  <th className="px-4 py-3 text-start">
                    <button
                      type="button"
                      onClick={() => toggleSort('name')}
                      className="inline-flex items-center gap-1 hover:text-zinc-900 dark:hover:text-white"
                    >
                      <span>{t.subscriptions.columns.subscription}</span>
                      <ArrowUpDown className="h-3 w-3" />
                    </button>
                  </th>
                  <th className="px-4 py-3 text-start">{t.subscriptions.columns.provider}</th>
                  <th className="px-4 py-3 text-start">{t.subscriptions.columns.category}</th>
                  <th className="px-4 py-3 text-end">
                    <button
                      type="button"
                      onClick={() => toggleSort('price')}
                      className="inline-flex items-center gap-1 hover:text-zinc-900 dark:hover:text-white"
                    >
                      <span>{t.subscriptions.columns.billing}</span>
                      <ArrowUpDown className="h-3 w-3" />
                    </button>
                  </th>
                  <th className="px-4 py-3 text-start">
                    <button
                      type="button"
                      onClick={() => toggleSort('nextRenewalDate')}
                      className="inline-flex items-center gap-1 hover:text-zinc-900 dark:hover:text-white"
                    >
                      <span>{t.subscriptions.columns.nextRenewal}</span>
                      <ArrowUpDown className="h-3 w-3" />
                    </button>
                  </th>
                  <th className="px-4 py-3 text-start">
                    <button
                      type="button"
                      onClick={() => toggleSort('status')}
                      className="inline-flex items-center gap-1 hover:text-zinc-900 dark:hover:text-white"
                    >
                      <span>{t.subscriptions.columns.status}</span>
                      <ArrowUpDown className="h-3 w-3" />
                    </button>
                  </th>
                  <th className="px-4 py-3 text-end">{t.subscriptions.columns.actions}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-zinc-100 dark:divide-white/[0.06]">
                {paginated.map((sub) => {
                  const prov = getProviderById(sub.providerId);
                  const cat = getCategoryById(sub.categoryId);
                  const daysLeft = getDaysUntil(sub.nextRenewalDate);
                  const cycleTotal = getEffectiveCycleTotal(sub);

                  return (
                    <tr
                      key={sub.id}
                      className="group hover:bg-zinc-50/80 dark:hover:bg-white/[0.025] transition-colors"
                    >
                      <td className="px-4 py-3.5 max-w-[270px]">
                        <button
                          type="button"
                          onClick={() => setInspectedSubscriptionId(sub.id)}
                          className="text-start focus-visible:outline-none"
                        >
                          <p className="truncate font-medium text-zinc-900 dark:text-white group-hover:text-[#8B5CF6] transition-colors">
                            {sub.name}
                          </p>
                          <p className="mt-0.5 truncate text-xs text-zinc-500 dark:text-zinc-400">
                            {sub.relatedAsset || sub.accountEmail || t.owners[sub.owner]}
                            {sub.internalReference ? ` · ${sub.internalReference}` : ''}
                          </p>
                        </button>
                      </td>

                      <td className="px-4 py-3.5 whitespace-nowrap">
                        <div className="flex items-center gap-2">
                          {prov && (
                            <span
                              className="flex h-6 w-6 shrink-0 items-center justify-center rounded text-[10px] font-bold text-white"
                              style={{ backgroundColor: prov.logoColor }}
                            >
                              {prov.logoText}
                            </span>
                          )}
                          <span className="text-zinc-700 dark:text-zinc-300">
                            {prov?.name || '—'}
                          </span>
                        </div>
                      </td>

                      <td className="px-4 py-3.5 whitespace-nowrap text-xs text-zinc-600 dark:text-zinc-400">
                        {getCategoryLabel(cat)}
                      </td>

                      <td className="px-4 py-3.5 text-end whitespace-nowrap">
                        <p className="font-mono font-semibold tabular-nums text-zinc-900 dark:text-white">
                          {formatCurrency(cycleTotal, sub.currency, lang)}
                        </p>
                        <p className="text-xs text-zinc-500 dark:text-zinc-400">
                          {t.cycles[sub.billingCycle]} · {t.owners[sub.owner]}
                        </p>
                      </td>

                      <td className="px-4 py-3.5 whitespace-nowrap">
                        <p className="font-mono text-xs text-zinc-800 dark:text-zinc-200 tabular-nums">
                          {formatDate(sub.nextRenewalDate, lang)}
                        </p>
                        <RenewalCountdownText daysRemaining={daysLeft} status={sub.status} />
                      </td>

                      <td className="px-4 py-3.5 whitespace-nowrap">
                        <StatusLabel status={sub.status} />
                      </td>

                      <td className="px-4 py-3.5 whitespace-nowrap text-end">
                        <div className="inline-flex items-center gap-1">
                          <button
                            type="button"
                            onClick={() => setInspectedSubscriptionId(sub.id)}
                            title={t.actions.viewDetails}
                            className="rounded-md p-1.5 text-zinc-500 hover:bg-zinc-200/70 hover:text-zinc-900 dark:text-zinc-400 dark:hover:bg-white/10 dark:hover:text-white transition-colors"
                          >
                            <Eye className="h-4 w-4" />
                          </button>
                          <button
                            type="button"
                            onClick={() => openEditSubscription(sub)}
                            title={t.actions.edit}
                            className="rounded-md p-1.5 text-zinc-500 hover:bg-zinc-200/70 hover:text-zinc-900 dark:text-zinc-400 dark:hover:bg-white/10 dark:hover:text-white transition-colors"
                          >
                            <Edit3 className="h-4 w-4" />
                          </button>
                          <button
                            type="button"
                            onClick={() => duplicateSubscription(sub.id)}
                            title={t.actions.duplicate}
                            className="rounded-md p-1.5 text-zinc-500 hover:bg-zinc-200/70 hover:text-zinc-900 dark:text-zinc-400 dark:hover:bg-white/10 dark:hover:text-white transition-colors"
                          >
                            <Copy className="h-4 w-4" />
                          </button>
                          <button
                            type="button"
                            onClick={() => archiveSubscription(sub.id, !sub.archived)}
                            title={sub.archived ? t.actions.restore : t.actions.archive}
                            className="rounded-md p-1.5 text-zinc-500 hover:bg-zinc-200/70 hover:text-zinc-900 dark:text-zinc-400 dark:hover:bg-white/10 dark:hover:text-white transition-colors"
                          >
                            {sub.archived ? (
                              <ArchiveRestore className="h-4 w-4" />
                            ) : (
                              <Archive className="h-4 w-4" />
                            )}
                          </button>
                          {sub.status !== 'Cancelled' ? (
                            <button
                              type="button"
                              onClick={() => setConfirmState({ type: 'cancel', sub })}
                              title={t.actions.cancelSubscription}
                              className="rounded-md p-1.5 text-amber-600 dark:text-amber-400 hover:bg-amber-500/10 transition-colors"
                            >
                              <Ban className="h-4 w-4" />
                            </button>
                          ) : (
                            <button
                              type="button"
                              onClick={() => reactivateSubscription(sub.id)}
                              title={t.actions.reactivate}
                              className="rounded-md p-1.5 text-emerald-600 dark:text-emerald-400 hover:bg-emerald-500/10 transition-colors"
                            >
                              <RotateCcw className="h-4 w-4" />
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => setConfirmState({ type: 'delete', sub })}
                            title={t.actions.delete}
                            className="rounded-md p-1.5 text-red-500 hover:bg-red-500/10 transition-colors"
                          >
                            <Trash2 className="h-4 w-4" />
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}

        {/* Pagination Bar */}
        {filtered.length > 0 && (
          <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between border-t border-zinc-200 dark:border-white/[0.07] px-4 py-3 text-xs text-zinc-500 dark:text-zinc-400">
            <div className="flex items-center gap-3">
              <span className="tabular-nums">
                {t.subscriptions.showing} {(safePage - 1) * pageSize + 1}–
                {Math.min(safePage * pageSize, filtered.length)} {t.subscriptions.of}{' '}
                {filtered.length} {t.subscriptions.records}
              </span>
              <select
                value={pageSize}
                onChange={(e) => {
                  setPageSize(Number(e.target.value));
                  setPage(1);
                }}
                className="rounded border border-zinc-200 dark:border-white/10 bg-transparent px-2 py-1 text-xs font-mono"
              >
                <option value={10}>10 / page</option>
                <option value={25}>25 / page</option>
                <option value={50}>50 / page</option>
              </select>
            </div>

            <div className="flex items-center gap-1.5">
              <button
                type="button"
                disabled={safePage <= 1}
                onClick={() => setPage((p) => Math.max(1, p - 1))}
                className="inline-flex h-8 w-8 items-center justify-center rounded-lg border border-zinc-200 dark:border-white/10 disabled:opacity-40 hover:bg-zinc-100 dark:hover:bg-white/5"
              >
                <ChevronLeft className="h-4 w-4 rtl:rotate-180" />
              </button>
              <span className="px-2 font-mono tabular-nums text-zinc-700 dark:text-zinc-200">
                {safePage} / {totalPages}
              </span>
              <button
                type="button"
                disabled={safePage >= totalPages}
                onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
                className="inline-flex h-8 w-8 items-center justify-center rounded-lg border border-zinc-200 dark:border-white/10 disabled:opacity-40 hover:bg-zinc-100 dark:hover:bg-white/5"
              >
                <ChevronRight className="h-4 w-4 rtl:rotate-180" />
              </button>
            </div>
          </div>
        )}
      </div>

      {/* Confirmation Dialog for Destructive Actions */}
      <ConfirmDialog
        open={Boolean(confirmState)}
        title={
          confirmState?.type === 'delete'
            ? t.subscriptions.confirmDeleteTitle
            : t.subscriptions.confirmCancelTitle
        }
        body={
          confirmState
            ? `${confirmState.sub.name} — ${
                confirmState.type === 'delete'
                  ? t.subscriptions.confirmDeleteBody
                  : t.subscriptions.confirmCancelBody
              }`
            : ''
        }
        danger={confirmState?.type === 'delete'}
        onCancel={() => setConfirmState(null)}
        onConfirm={async () => {
          if (!confirmState) return;
          const target = confirmState;
          setConfirmState(null);
          if (target.type === 'delete') {
            await deleteSubscription(target.sub.id);
          } else {
            await cancelSubscription(target.sub.id);
          }
        }}
      />
    </div>
  );
};
