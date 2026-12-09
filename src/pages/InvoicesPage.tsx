import React, { useMemo, useState } from 'react';
import { Download, Eye, FileSpreadsheet, Paperclip, Search } from 'lucide-react';
import { useSubVault } from '../context/SubVaultContext';
import { subVaultRepository } from '../services/storageRepository';
import { CurrencyCode, InvoiceAttachment, SUPPORTED_CURRENCIES } from '../types/subvault';
import { formatCurrency, formatDate, getTodayISO } from '../utils/calculations';
import { ExportColumn, exportToCsv, exportToExcel } from '../utils/exporters';

export const InvoicesPage: React.FC = () => {
  const {
    db,
    t,
    setInspectedSubscriptionId,
    getProviderById,
    getPaymentMethodById,
  } = useSubVault();

  const lang = db.settings.language;
  const [search, setSearch] = useState('');
  const [currencyFilter, setCurrencyFilter] = useState<string>('ALL');

  const subscriptionMap = useMemo(
    () => new Map(db.subscriptions.map((s) => [s.id, s])),
    [db.subscriptions]
  );

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return [...db.paymentRecords]
      .sort((a, b) => b.paidDate.localeCompare(a.paidDate))
      .filter((rec) => {
        if (currencyFilter !== 'ALL' && rec.currency !== currencyFilter) return false;
        if (q) {
          const prov = getProviderById(rec.providerId)?.name.toLowerCase() || '';
          const match =
            rec.invoiceNumber.toLowerCase().includes(q) ||
            rec.subscriptionName.toLowerCase().includes(q) ||
            prov.includes(q);
          if (!match) return false;
        }
        return true;
      });
  }, [db.paymentRecords, search, currencyFilter, getProviderById]);

  // Strict per-currency settled invoice totals
  const totalsByCurrency = useMemo(() => {
    const map = new Map<CurrencyCode, number>();
    for (const rec of filtered) {
      if (rec.status !== 'Paid') continue;
      map.set(rec.currency, (map.get(rec.currency) || 0) + rec.totalAmount);
    }
    return Array.from(map.entries());
  }, [filtered]);

  const handleDownloadAttachment = async (att: InvoiceAttachment) => {
    if (att.dataUrl) {
      const a = document.createElement('a');
      a.href = att.dataUrl;
      a.download = att.fileName;
      a.click();
      return;
    }
    if (att.downloadUrl) {
      const blob = await subVaultRepository.downloadAttachmentBlob(att.downloadUrl);
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = att.fileName;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    }
  };

  const handleExport = (format: 'csv' | 'xlsx') => {
    const cols: ExportColumn<(typeof filtered)[number]>[] = [
      { header: 'Invoice #', accessor: (r) => r.invoiceNumber },
      { header: 'Subscription', accessor: (r) => r.subscriptionName },
      { header: 'Provider', accessor: (r) => getProviderById(r.providerId)?.name || '—' },
      { header: 'Paid Date', accessor: (r) => r.paidDate },
      { header: 'Period Start', accessor: (r) => r.periodStart },
      { header: 'Period End', accessor: (r) => r.periodEnd },
      { header: 'Subtotal', accessor: (r) => r.amount },
      { header: 'Tax & Fees', accessor: (r) => r.taxAndFees },
      { header: 'Total Paid', accessor: (r) => r.totalAmount },
      { header: 'Currency', accessor: (r) => r.currency },
      { header: 'Payment Method', accessor: (r) => getPaymentMethodById(r.paymentMethodId)?.name || '—' },
      { header: 'Status', accessor: (r) => r.status },
    ];
    const stamp = getTodayISO();
    if (format === 'csv') exportToCsv(`subvault-invoices-${stamp}`, filtered, cols);
    else exportToExcel(`subvault-invoices-${stamp}`, 'Invoices', filtered, cols);
  };

  return (
    <div className="space-y-6">
      {/* Top KPI Summary Strip */}
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <div className="rounded-2xl border border-zinc-200 dark:border-white/[0.08] bg-white dark:bg-[#141418] p-5">
          <p className="text-xs font-medium text-zinc-500 dark:text-zinc-400">
            {t.invoices.totalInvoices}
          </p>
          <p className="mt-2 text-3xl font-bold font-mono tabular-nums text-zinc-900 dark:text-white">
            {filtered.length}
          </p>
        </div>

        {totalsByCurrency.slice(0, 3).map(([code, total]) => (
          <div
            key={code}
            className="rounded-2xl border border-zinc-200 dark:border-white/[0.08] bg-white dark:bg-[#141418] p-5"
          >
            <p className="text-xs font-medium text-zinc-500 dark:text-zinc-400">
              {t.invoices.total} ({code})
            </p>
            <p className="mt-2 text-2xl font-bold font-mono tabular-nums text-zinc-900 dark:text-white">
              {formatCurrency(total, code, lang)}
            </p>
          </div>
        ))}
      </div>

      {/* Filter & Export Bar */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between rounded-2xl border border-zinc-200 dark:border-white/[0.08] bg-white dark:bg-[#141418] p-4">
        <div className="flex flex-wrap items-center gap-2.5 flex-1">
          <div className="relative flex-1 min-w-[220px]">
            <Search className="pointer-events-none absolute start-3 top-1/2 h-4 w-4 -translate-y-1/2 text-zinc-400" />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder={t.invoices.searchPlaceholder}
              className="h-9 w-full rounded-xl border border-zinc-200 dark:border-white/[0.08] bg-zinc-50 dark:bg-[#1B1B21] ps-9 pe-3 text-sm text-zinc-900 dark:text-white placeholder:text-zinc-400 focus:border-[#8B5CF6] focus:outline-none"
            />
          </div>

          <select
            value={currencyFilter}
            onChange={(e) => setCurrencyFilter(e.target.value)}
            className="h-9 rounded-xl border border-zinc-200 dark:border-white/[0.08] bg-zinc-50 dark:bg-[#1B1B21] px-3 text-xs font-mono text-zinc-700 dark:text-zinc-200 focus:border-[#8B5CF6] focus:outline-none"
          >
            <option value="ALL">{t.subscriptions.allCurrencies}</option>
            {SUPPORTED_CURRENCIES.map((c) => (
              <option key={c} value={c}>
                {c}
              </option>
            ))}
          </select>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={() => handleExport('csv')}
            className="inline-flex h-9 items-center gap-1.5 rounded-xl border border-zinc-200 dark:border-white/10 px-3.5 text-xs font-medium text-zinc-700 dark:text-zinc-200 hover:bg-zinc-100 dark:hover:bg-white/[0.05] whitespace-nowrap"
          >
            <Download className="h-3.5 w-3.5" />
            <span>{t.actions.exportCsv}</span>
          </button>
          <button
            type="button"
            onClick={() => handleExport('xlsx')}
            className="inline-flex h-9 items-center gap-1.5 rounded-xl bg-[#7C3AED] px-3.5 text-xs font-medium text-white hover:bg-[#6D28D9] whitespace-nowrap"
          >
            <FileSpreadsheet className="h-3.5 w-3.5" />
            <span>{t.actions.exportExcel}</span>
          </button>
        </div>
      </div>

      {/* Invoices Table */}
      <div className="rounded-2xl border border-zinc-200 dark:border-white/[0.08] bg-white dark:bg-[#141418] overflow-hidden">
        {filtered.length === 0 ? (
          <div className="px-6 py-16 text-center">
            <p className="text-base font-semibold text-zinc-900 dark:text-white">
              {t.invoices.emptyTitle}
            </p>
            <p className="mt-1 text-xs text-zinc-500 dark:text-zinc-400">
              {t.invoices.emptyDesc}
            </p>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-zinc-200 dark:border-white/[0.06] bg-zinc-50/70 dark:bg-[#18181E] text-xs font-medium text-zinc-500 dark:text-zinc-400">
                  <th className="px-4 py-3 text-start">{t.invoices.invoiceNo}</th>
                  <th className="px-4 py-3 text-start">{t.subscriptions.columns.subscription}</th>
                  <th className="px-4 py-3 text-start">{t.invoices.paidDate}</th>
                  <th className="px-4 py-3 text-start">{t.invoices.paymentMethod}</th>
                  <th className="px-4 py-3 text-end">{t.invoices.amount}</th>
                  <th className="px-4 py-3 text-end">{t.invoices.tax}</th>
                  <th className="px-4 py-3 text-end">{t.invoices.total}</th>
                  <th className="px-4 py-3 text-end">{t.subscriptions.columns.actions}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-zinc-100 dark:divide-white/[0.05]">
                {filtered.map((rec) => {
                  const prov = getProviderById(rec.providerId);
                  const pm = getPaymentMethodById(rec.paymentMethodId);
                  const linkedSub = subscriptionMap.get(rec.subscriptionId);

                  return (
                    <tr
                      key={rec.id}
                      className="hover:bg-zinc-50/80 dark:hover:bg-white/[0.025] transition-colors"
                    >
                      <td className="px-4 py-3.5 font-mono text-xs font-medium text-[#8B5CF6] whitespace-nowrap">
                        {rec.invoiceNumber || '—'}
                      </td>
                      <td className="px-4 py-3.5">
                        <p className="font-medium text-zinc-900 dark:text-white text-xs sm:text-sm">
                          {rec.subscriptionName}
                        </p>
                        <p className="text-xs text-zinc-500 dark:text-zinc-400">
                          {prov?.name || '—'}
                        </p>
                      </td>
                      <td className="px-4 py-3.5 font-mono text-xs tabular-nums text-zinc-700 dark:text-zinc-300 whitespace-nowrap">
                        {formatDate(rec.paidDate, lang)}
                      </td>
                      <td className="px-4 py-3.5 text-xs text-zinc-600 dark:text-zinc-400 whitespace-nowrap">
                        {pm ? `${pm.name}` : '—'}
                      </td>
                      <td className="px-4 py-3.5 text-end font-mono text-xs tabular-nums text-zinc-600 dark:text-zinc-300 whitespace-nowrap">
                        {formatCurrency(rec.amount, rec.currency, lang)}
                      </td>
                      <td className="px-4 py-3.5 text-end font-mono text-xs tabular-nums text-zinc-500 dark:text-zinc-400 whitespace-nowrap">
                        {formatCurrency(rec.taxAndFees, rec.currency, lang)}
                      </td>
                      <td className="px-4 py-3.5 text-end font-mono text-xs font-semibold tabular-nums text-zinc-900 dark:text-white whitespace-nowrap">
                        {formatCurrency(rec.totalAmount, rec.currency, lang)}
                      </td>
                      <td className="px-4 py-3.5 text-end whitespace-nowrap">
                        <div className="inline-flex items-center gap-1">
                          {(linkedSub?.invoiceAttachment?.downloadUrl ||
                            linkedSub?.invoiceAttachment?.dataUrl) && (
                            <button
                              type="button"
                              onClick={() =>
                                linkedSub?.invoiceAttachment &&
                                void handleDownloadAttachment(linkedSub.invoiceAttachment)
                              }
                              title={t.actions.downloadAttachment}
                              className="rounded-lg p-1.5 text-zinc-400 hover:bg-zinc-100 hover:text-[#8B5CF6] dark:hover:bg-white/[0.06]"
                            >
                              <Paperclip className="h-4 w-4" />
                            </button>
                          )}
                          {linkedSub && (
                            <button
                              type="button"
                              onClick={() => setInspectedSubscriptionId(linkedSub.id)}
                              title={t.actions.viewDetails}
                              className="rounded-lg p-1.5 text-zinc-400 hover:bg-zinc-100 hover:text-zinc-900 dark:hover:bg-white/[0.06] dark:hover:text-white"
                            >
                              <Eye className="h-4 w-4" />
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
};
