import React, { useEffect, useMemo, useState } from 'react';
import {
  Calendar,
  Download,
  Edit3,
  ExternalLink,
  History,
  Receipt,
  RefreshCw,
  X,
} from 'lucide-react';
import { useSubVault } from '../../context/SubVaultContext';
import { subVaultRepository } from '../../services/storageRepository';
import {
  calculateNextRenewalDate,
  formatCurrency,
  formatDate,
  getDaysUntil,
  getEffectiveCycleTotal,
  getTodayISO,
  normalizeToAnnual,
  normalizeToMonthly,
} from '../../utils/calculations';
import { RenewalCountdownText, StatusLabel } from '../common/StatusText';

export const SubscriptionDetailDrawer: React.FC = () => {
  const {
    db,
    t,
    inspectedSubscriptionId,
    setInspectedSubscriptionId,
    openEditSubscription,
    recordRenewalPayment,
    adjustRenewalDate,
    getCategoryById,
    getProviderById,
    getPaymentMethodById,
    getCategoryLabel,
  } = useSubVault();

  const lang = db.settings.language;
  const sub = useMemo(
    () => db.subscriptions.find((s) => s.id === inspectedSubscriptionId) || null,
    [db.subscriptions, inspectedSubscriptionId]
  );

  const [showRecordPayment, setShowRecordPayment] = useState(false);
  const [showAdjustDate, setShowAdjustDate] = useState(false);

  const [payDate, setPayDate] = useState(getTodayISO());
  const [payAmount, setPayAmount] = useState('');
  const [payTax, setPayTax] = useState('');
  const [payInvoice, setPayInvoice] = useState('');
  const [payMethodId, setPayMethodId] = useState('');
  const [payNotes, setPayNotes] = useState('');

  const [newRenewalDate, setNewRenewalDate] = useState('');
  const [adjustReason, setAdjustReason] = useState('');

  useEffect(() => {
    setShowRecordPayment(false);
    setShowAdjustDate(false);
  }, [inspectedSubscriptionId]);

  const payments = useMemo(
    () =>
      db.paymentRecords
        .filter((p) => p.subscriptionId === inspectedSubscriptionId)
        .sort((a, b) => b.paidDate.localeCompare(a.paidDate)),
    [db.paymentRecords, inspectedSubscriptionId]
  );

  const events = useMemo(
    () =>
      db.renewalEvents
        .filter((e) => e.subscriptionId === inspectedSubscriptionId)
        .sort((a, b) => b.eventDate.localeCompare(a.eventDate)),
    [db.renewalEvents, inspectedSubscriptionId]
  );

  if (!sub) return null;

  const provider = getProviderById(sub.providerId);
  const category = getCategoryById(sub.categoryId);
  const pm = getPaymentMethodById(sub.paymentMethodId);
  const cycleTotal = getEffectiveCycleTotal(sub);
  const monthlyEquiv = normalizeToMonthly(cycleTotal, sub.billingCycle, sub.customCycleDays);
  const annualEquiv = normalizeToAnnual(cycleTotal, sub.billingCycle, sub.customCycleDays);
  const daysLeft = getDaysUntil(sub.nextRenewalDate);

  const openPaymentForm = () => {
    setShowAdjustDate(false);
    setPayDate(getTodayISO());
    setPayAmount(String(sub.price));
    setPayTax(String(sub.taxAndFees));
    setPayInvoice(`INV-${Date.now().toString().slice(-6)}`);
    setPayMethodId(sub.paymentMethodId);
    setPayNotes('');
    setShowRecordPayment(true);
  };

  const openAdjustForm = () => {
    setShowRecordPayment(false);
    setNewRenewalDate(sub.nextRenewalDate);
    setAdjustReason('');
    setShowAdjustDate(true);
  };

  const handlePaymentSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    recordRenewalPayment(sub.id, {
      paidDate: payDate,
      amount: Math.max(0, Number(payAmount) || 0),
      taxAndFees: Math.max(0, Number(payTax) || 0),
      invoiceNumber: payInvoice.trim(),
      paymentMethodId: payMethodId,
      notes: payNotes.trim(),
    });
    setShowRecordPayment(false);
  };

  const handleAdjustSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!newRenewalDate) return;
    adjustRenewalDate(sub.id, newRenewalDate, adjustReason.trim());
    setShowAdjustDate(false);
  };

  const handleDownloadAttachment = async () => {
    const att = sub.invoiceAttachment;
    if (!att) return;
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

  const inputClass =
    'w-full rounded-lg border border-zinc-200 dark:border-white/10 bg-white dark:bg-[#1B1B21] px-3 py-1.5 text-sm text-zinc-900 dark:text-white focus:border-[#8B5CF6] focus:outline-none';

  return (
    <div className="fixed inset-0 z-50 flex justify-end bg-black/60 backdrop-blur-xs">
      <div
        className="fixed inset-0"
        onClick={() => setInspectedSubscriptionId(null)}
        aria-hidden="true"
      />
      <aside className="relative z-10 flex h-full w-full max-w-xl flex-col border-s border-zinc-200 dark:border-white/10 bg-white dark:bg-[#141418] shadow-2xl">
        {/* Top Header */}
        <div className="flex items-start justify-between gap-4 border-b border-zinc-200 dark:border-white/[0.08] px-6 py-5">
          <div className="min-w-0">
            <div className="flex items-center gap-2.5">
              {provider && (
                <span
                  className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-xs font-bold text-white"
                  style={{ backgroundColor: provider.logoColor }}
                >
                  {provider.logoText}
                </span>
              )}
              <div className="min-w-0">
                <h2 className="truncate text-lg font-semibold text-zinc-900 dark:text-white">
                  {sub.name}
                </h2>
                <div className="mt-0.5 flex flex-wrap items-center gap-2 text-xs text-zinc-500 dark:text-zinc-400">
                  <span>{provider?.name}</span>
                  <span aria-hidden="true">·</span>
                  <span>{getCategoryLabel(category)}</span>
                  <span aria-hidden="true">·</span>
                  <StatusLabel status={sub.status} />
                </div>
              </div>
            </div>
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              onClick={() => openEditSubscription(sub)}
              className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-zinc-200 dark:border-white/10 px-2.5 text-xs font-medium text-zinc-700 dark:text-zinc-200 hover:bg-zinc-100 dark:hover:bg-white/5"
            >
              <Edit3 className="h-3.5 w-3.5" />
              <span>{t.actions.edit}</span>
            </button>
            <button
              type="button"
              onClick={() => setInspectedSubscriptionId(null)}
              className="rounded-lg p-1.5 text-zinc-400 hover:bg-zinc-100 dark:hover:bg-white/5"
              aria-label={t.actions.close}
            >
              <X className="h-4.5 w-4.5" />
            </button>
          </div>
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto px-6 py-5 space-y-6">
          {/* Cost Summary Grid */}
          <div className="grid grid-cols-3 gap-3 border-b border-zinc-200 dark:border-white/[0.08] pb-5">
            <div>
              <p className="text-xs text-zinc-500 dark:text-zinc-400">
                {t.subscriptions.detail.cycleTotal}
              </p>
              <p className="mt-1 text-base font-mono font-bold tabular-nums text-zinc-900 dark:text-white">
                {formatCurrency(cycleTotal, sub.currency, lang)}
              </p>
              <p className="text-[11px] text-zinc-500 dark:text-zinc-400">
                {t.cycles[sub.billingCycle]}
              </p>
            </div>
            <div>
              <p className="text-xs text-zinc-500 dark:text-zinc-400">
                {t.subscriptions.detail.monthlyEquiv}
              </p>
              <p className="mt-1 text-base font-mono font-semibold tabular-nums text-zinc-800 dark:text-zinc-200">
                {formatCurrency(monthlyEquiv, sub.currency, lang)}
              </p>
              <p className="text-[11px] text-zinc-500 dark:text-zinc-400">
                {sub.autoRenewal
                  ? t.subscriptions.detail.autoRenewYes
                  : t.subscriptions.detail.autoRenewNo}
              </p>
            </div>
            <div>
              <p className="text-xs text-zinc-500 dark:text-zinc-400">
                {t.subscriptions.detail.annualEquiv}
              </p>
              <p className="mt-1 text-base font-mono font-semibold tabular-nums text-zinc-800 dark:text-zinc-200">
                {formatCurrency(annualEquiv, sub.currency, lang)}
              </p>
              <RenewalCountdownText daysRemaining={daysLeft} status={sub.status} />
            </div>
          </div>

          {/* Primary Operational Actions */}
          <div className="flex flex-wrap gap-2.5">
            <button
              type="button"
              onClick={openPaymentForm}
              className="inline-flex items-center gap-1.5 rounded-lg bg-[#7C3AED] px-3.5 py-2 text-xs font-medium text-white hover:bg-[#6D28D9] transition-colors"
            >
              <RefreshCw className="h-3.5 w-3.5" />
              <span>{t.actions.recordPayment}</span>
            </button>
            <button
              type="button"
              onClick={openAdjustForm}
              className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-200 dark:border-white/10 px-3.5 py-2 text-xs font-medium text-zinc-700 dark:text-zinc-200 hover:bg-zinc-100 dark:hover:bg-white/5 transition-colors"
            >
              <Calendar className="h-3.5 w-3.5" />
              <span>{t.actions.adjustDate}</span>
            </button>
            {(sub.invoiceAttachment?.downloadUrl || sub.invoiceAttachment?.dataUrl) && (
              <button
                type="button"
                onClick={handleDownloadAttachment}
                className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-200 dark:border-white/10 px-3.5 py-2 text-xs font-medium text-zinc-700 dark:text-zinc-200 hover:bg-zinc-100 dark:hover:bg-white/5 transition-colors"
              >
                <Download className="h-3.5 w-3.5" />
                <span>{t.actions.downloadAttachment}</span>
              </button>
            )}
          </div>

          {/* Inline Record Renewal Payment Form */}
          {showRecordPayment && (
            <form
              onSubmit={handlePaymentSubmit}
              className="rounded-xl border border-[#8B5CF6]/30 bg-[#8B5CF6]/[0.05] p-4 space-y-3"
            >
              <div>
                <h4 className="text-sm font-semibold text-zinc-900 dark:text-white">
                  {t.subscriptions.detail.recordPaymentTitle}
                </h4>
                <p className="text-xs text-zinc-500 dark:text-zinc-400 mt-0.5">
                  {t.subscriptions.detail.recordPaymentDesc}
                </p>
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs text-zinc-500 dark:text-zinc-400 mb-1">
                    {t.subscriptions.form.lastPaymentDate}
                  </label>
                  <input
                    type="date"
                    required
                    value={payDate}
                    onChange={(e) => setPayDate(e.target.value)}
                    className={`${inputClass} font-mono`}
                  />
                </div>
                <div>
                  <label className="block text-xs text-zinc-500 dark:text-zinc-400 mb-1">
                    {t.subscriptions.form.invoiceNumber}
                  </label>
                  <input
                    type="text"
                    value={payInvoice}
                    onChange={(e) => setPayInvoice(e.target.value)}
                    className={`${inputClass} font-mono`}
                  />
                </div>
                <div>
                  <label className="block text-xs text-zinc-500 dark:text-zinc-400 mb-1">
                    {t.subscriptions.form.price} ({sub.currency})
                  </label>
                  <input
                    type="number"
                    step="0.01"
                    min="0"
                    required
                    value={payAmount}
                    onChange={(e) => setPayAmount(e.target.value)}
                    className={`${inputClass} font-mono tabular-nums`}
                  />
                </div>
                <div>
                  <label className="block text-xs text-zinc-500 dark:text-zinc-400 mb-1">
                    {t.subscriptions.form.taxAndFees}
                  </label>
                  <input
                    type="number"
                    step="0.01"
                    min="0"
                    value={payTax}
                    onChange={(e) => setPayTax(e.target.value)}
                    className={`${inputClass} font-mono tabular-nums`}
                  />
                </div>
                <div className="col-span-2">
                  <label className="block text-xs text-zinc-500 dark:text-zinc-400 mb-1">
                    {t.subscriptions.form.paymentMethod}
                  </label>
                  <select
                    value={payMethodId}
                    onChange={(e) => setPayMethodId(e.target.value)}
                    className={inputClass}
                  >
                    {db.paymentMethods.map((method) => (
                      <option key={method.id} value={method.id}>
                        {method.name} ({method.reference})
                      </option>
                    ))}
                  </select>
                </div>
                <div className="col-span-2">
                  <label className="block text-xs text-zinc-500 dark:text-zinc-400 mb-1">
                    {t.subscriptions.form.notes}
                  </label>
                  <input
                    type="text"
                    value={payNotes}
                    onChange={(e) => setPayNotes(e.target.value)}
                    placeholder={`Next renewal → ${calculateNextRenewalDate(payDate, sub.billingCycle, sub.customCycleDays)}`}
                    className={inputClass}
                  />
                </div>
              </div>
              <div className="flex justify-end gap-2 pt-1">
                <button
                  type="button"
                  onClick={() => setShowRecordPayment(false)}
                  className="rounded-lg border border-zinc-200 dark:border-white/10 px-3 py-1.5 text-xs font-medium text-zinc-600 dark:text-zinc-300"
                >
                  {t.actions.cancel}
                </button>
                <button
                  type="submit"
                  className="rounded-lg bg-[#7C3AED] px-3.5 py-1.5 text-xs font-medium text-white hover:bg-[#6D28D9]"
                >
                  {t.actions.save}
                </button>
              </div>
            </form>
          )}

          {/* Inline Adjust Renewal Date Form */}
          {showAdjustDate && (
            <form
              onSubmit={handleAdjustSubmit}
              className="rounded-2xl border border-zinc-200 dark:border-white/10 bg-zinc-50 dark:bg-white/[0.03] p-4 space-y-3"
            >
              <h4 className="text-sm font-semibold text-zinc-900 dark:text-white">
                {t.subscriptions.detail.adjustDateTitle}
              </h4>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs text-zinc-500 dark:text-zinc-400 mb-1">
                    {t.subscriptions.detail.newDateLabel}
                  </label>
                  <input
                    type="date"
                    required
                    value={newRenewalDate}
                    onChange={(e) => setNewRenewalDate(e.target.value)}
                    className={`${inputClass} font-mono`}
                  />
                </div>
                <div>
                  <label className="block text-xs text-zinc-500 dark:text-zinc-400 mb-1">
                    {t.subscriptions.detail.reasonLabel}
                  </label>
                  <input
                    type="text"
                    value={adjustReason}
                    onChange={(e) => setAdjustReason(e.target.value)}
                    className={inputClass}
                  />
                </div>
              </div>
              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setShowAdjustDate(false)}
                  className="rounded-lg border border-zinc-200 dark:border-white/10 px-3 py-1.5 text-xs font-medium text-zinc-600 dark:text-zinc-300"
                >
                  {t.actions.cancel}
                </button>
                <button
                  type="submit"
                  className="rounded-lg bg-[#7C3AED] px-3.5 py-1.5 text-xs font-medium text-white hover:bg-[#6D28D9]"
                >
                  {t.actions.save}
                </button>
              </div>
            </form>
          )}

          {/* Metadata Specification Table */}
          <div>
            <h3 className="text-xs font-semibold text-zinc-500 dark:text-zinc-400 mb-3">
              {t.subscriptions.detail.overview}
            </h3>
            <dl className="grid grid-cols-2 gap-x-4 gap-y-3 text-xs border-b border-zinc-200 dark:border-white/[0.08] pb-5">
              <div>
                <dt className="text-zinc-500 dark:text-zinc-400">{t.subscriptions.form.nextRenewalDate}</dt>
                <dd className="mt-0.5 font-mono font-medium text-zinc-900 dark:text-white">
                  {formatDate(sub.nextRenewalDate, lang)}
                </dd>
              </div>
              <div>
                <dt className="text-zinc-500 dark:text-zinc-400">{t.subscriptions.form.lastPaymentDate}</dt>
                <dd className="mt-0.5 font-mono text-zinc-800 dark:text-zinc-200">
                  {formatDate(sub.lastPaymentDate, lang)}
                </dd>
              </div>
              <div>
                <dt className="text-zinc-500 dark:text-zinc-400">{t.subscriptions.form.accountEmail}</dt>
                <dd className="mt-0.5 text-zinc-800 dark:text-zinc-200 truncate">
                  {sub.accountEmail || '—'}
                </dd>
              </div>
              <div>
                <dt className="text-zinc-500 dark:text-zinc-400">{t.subscriptions.form.paymentMethod}</dt>
                <dd className="mt-0.5 text-zinc-800 dark:text-zinc-200 truncate">
                  {pm ? `${pm.name} (${pm.reference})` : '—'}
                </dd>
              </div>
              <div>
                <dt className="text-zinc-500 dark:text-zinc-400">{t.subscriptions.form.relatedAsset}</dt>
                <dd className="mt-0.5 font-mono text-zinc-800 dark:text-zinc-200 truncate">
                  {sub.relatedAsset || '—'}
                </dd>
              </div>
              <div>
                <dt className="text-zinc-500 dark:text-zinc-400">{t.subscriptions.form.internalReference}</dt>
                <dd className="mt-0.5 font-mono text-zinc-800 dark:text-zinc-200">
                  {sub.internalReference || '—'}
                </dd>
              </div>
              <div>
                <dt className="text-zinc-500 dark:text-zinc-400">{t.subscriptions.form.invoiceNumber}</dt>
                <dd className="mt-0.5 font-mono text-zinc-800 dark:text-zinc-200">
                  {sub.invoiceNumber || '—'}
                </dd>
              </div>
              <div>
                <dt className="text-zinc-500 dark:text-zinc-400">{t.subscriptions.form.owner}</dt>
                <dd className="mt-0.5 text-zinc-800 dark:text-zinc-200">
                  {t.owners[sub.owner]}
                </dd>
              </div>
              {sub.providerWebsite && (
                <div className="col-span-2">
                  <dt className="text-zinc-500 dark:text-zinc-400">{t.subscriptions.form.providerWebsite}</dt>
                  <dd className="mt-0.5">
                    <a
                      href={sub.providerWebsite}
                      target="_blank"
                      rel="noreferrer"
                      className="inline-flex items-center gap-1 text-[#8B5CF6] hover:underline"
                    >
                      <span>{sub.providerWebsite}</span>
                      <ExternalLink className="h-3 w-3" />
                    </a>
                  </dd>
                </div>
              )}
              {sub.notes && (
                <div className="col-span-2">
                  <dt className="text-zinc-500 dark:text-zinc-400">{t.subscriptions.form.notes}</dt>
                  <dd className="mt-0.5 text-zinc-700 dark:text-zinc-300 leading-relaxed">
                    {sub.notes}
                  </dd>
                </div>
              )}
            </dl>
          </div>

          {/* Payment History */}
          <div>
            <div className="flex items-center gap-2 mb-3">
              <Receipt className="h-4 w-4 text-zinc-400" />
              <h3 className="text-sm font-semibold text-zinc-900 dark:text-white">
                {t.subscriptions.detail.paymentHistory} ({payments.length})
              </h3>
            </div>
            {payments.length === 0 ? (
              <p className="text-xs text-zinc-500 dark:text-zinc-400">
                {t.subscriptions.detail.noPayments}
              </p>
            ) : (
              <div className="divide-y divide-zinc-100 dark:divide-white/[0.06] border-t border-b border-zinc-100 dark:border-white/[0.06]">
                {payments.map((p) => (
                  <div key={p.id} className="flex items-center justify-between py-2.5 text-xs">
                    <div>
                      <p className="font-mono font-medium text-zinc-800 dark:text-zinc-200">
                        {formatDate(p.paidDate, lang)}
                      </p>
                      <p className="text-zinc-500 dark:text-zinc-400 font-mono">
                        {p.invoiceNumber || '—'}
                      </p>
                    </div>
                    <div className="text-end">
                      <p className="font-mono font-semibold tabular-nums text-zinc-900 dark:text-white">
                        {formatCurrency(p.totalAmount, p.currency, lang)}
                      </p>
                      <p className="text-emerald-600 dark:text-emerald-400">{p.status}</p>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* Renewal & Lifecycle History */}
          <div>
            <div className="flex items-center gap-2 mb-3">
              <History className="h-4 w-4 text-zinc-400" />
              <h3 className="text-sm font-semibold text-zinc-900 dark:text-white">
                {t.subscriptions.detail.renewalHistory} ({events.length})
              </h3>
            </div>
            {events.length === 0 ? (
              <p className="text-xs text-zinc-500 dark:text-zinc-400">
                {t.subscriptions.detail.noEvents}
              </p>
            ) : (
              <div className="space-y-3">
                {events.map((ev) => (
                  <div
                    key={ev.id}
                    className="flex items-start justify-between gap-3 text-xs border-b border-zinc-100 dark:border-white/[0.05] pb-2.5"
                  >
                    <div>
                      <p className="font-medium text-zinc-900 dark:text-white">{ev.type}</p>
                      <p className="text-zinc-500 dark:text-zinc-400 mt-0.5">{ev.notes}</p>
                      {ev.newRenewalDate && (
                        <p className="font-mono text-[11px] text-zinc-500 dark:text-zinc-400 mt-0.5">
                          {ev.previousRenewalDate ? `${ev.previousRenewalDate} → ` : ''}
                          {ev.newRenewalDate}
                        </p>
                      )}
                    </div>
                    <span className="font-mono text-zinc-400 shrink-0">
                      {formatDate(ev.eventDate, lang)}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      </aside>
    </div>
  );
};
