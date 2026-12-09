import React, { useMemo, useState } from 'react';
import {
  Building,
  CreditCard,
  Edit3,
  Plus,
  ShieldCheck,
  Trash2,
  Wallet,
  X,
} from 'lucide-react';
import { ConfirmDialog } from '../components/common/ConfirmDialog';
import { useSubVault } from '../context/SubVaultContext';
import {
  CurrencyCode,
  PaymentMethod,
  PaymentMethodType,
  SUPPORTED_CURRENCIES,
} from '../types/subvault';
import {
  formatCurrency,
  getEffectiveCycleTotal,
  normalizeToMonthly,
} from '../utils/calculations';

const PAYMENT_TYPES: PaymentMethodType[] = [
  'Credit Card',
  'Debit Card',
  'PayPal',
  'Bank Transfer',
  'Other',
];

function containsFullCardNumber(text: string): boolean {
  const digitsOnly = text.replace(/[\s-]/g, '');
  return /\d{13,19}/.test(digitsOnly);
}

export const PaymentMethodsPage: React.FC = () => {
  const {
    db,
    t,
    addPaymentMethod,
    updatePaymentMethod,
    deletePaymentMethod,
    setInspectedSubscriptionId,
  } = useSubVault();

  const lang = db.settings.language;
  const [modalOpen, setModalOpen] = useState(false);
  const [editing, setEditing] = useState<PaymentMethod | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<PaymentMethod | null>(null);
  const [validationError, setValidationError] = useState('');

  const [name, setName] = useState('');
  const [type, setType] = useState<PaymentMethodType>('Credit Card');
  const [reference, setReference] = useState('');
  const [currency, setCurrency] = useState<CurrencyCode>(db.settings.defaultCurrency);
  const [expiryHint, setExpiryHint] = useState('');
  const [notes, setNotes] = useState('');
  const [isDefault, setIsDefault] = useState(false);

  const openCreate = () => {
    setEditing(null);
    setValidationError('');
    setName('');
    setType('Credit Card');
    setReference('');
    setCurrency(db.settings.defaultCurrency);
    setExpiryHint('');
    setNotes('');
    setIsDefault(false);
    setModalOpen(true);
  };

  const openEdit = (pm: PaymentMethod) => {
    setEditing(pm);
    setValidationError('');
    setName(pm.name);
    setType(pm.type);
    setReference(pm.reference);
    setCurrency(pm.currency);
    setExpiryHint(pm.expiryHint || '');
    setNotes(pm.notes);
    setIsDefault(pm.isDefault);
    setModalOpen(true);
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    setValidationError('');
    if (!name.trim()) return;

    if (containsFullCardNumber(reference) || containsFullCardNumber(notes)) {
      setValidationError(t.payments.sensitiveWarning);
      return;
    }

    const payload = {
      name: name.trim(),
      type,
      reference: reference.trim(),
      currency,
      expiryHint: expiryHint.trim() || undefined,
      notes: notes.trim(),
      isDefault,
    };

    if (editing) {
      updatePaymentMethod(editing.id, payload);
    } else {
      addPaymentMethod(payload);
    }
    setModalOpen(false);
  };

  const enriched = useMemo(() => {
    return db.paymentMethods.map((pm) => {
      const subs = db.subscriptions.filter(
        (s) => !s.archived && s.paymentMethodId === pm.id
      );
      const activeSubs = subs.filter((s) => s.status === 'Active');
      const monthlyByCurrency: Partial<Record<CurrencyCode, number>> = {};
      for (const s of activeSubs) {
        const m = normalizeToMonthly(getEffectiveCycleTotal(s), s.billingCycle, s.customCycleDays);
        monthlyByCurrency[s.currency] = (monthlyByCurrency[s.currency] || 0) + m;
      }
      return { pm, subs, monthlyByCurrency };
    });
  }, [db.paymentMethods, db.subscriptions]);

  const getIcon = (pmType: PaymentMethodType) => {
    if (pmType === 'Bank Transfer') return Building;
    if (pmType === 'PayPal' || pmType === 'Other') return Wallet;
    return CreditCard;
  };

  const inputClass =
    'w-full rounded-lg border border-zinc-200 dark:border-white/10 bg-zinc-50 dark:bg-[#1B1B21] px-3 py-2 text-sm text-zinc-900 dark:text-white focus:border-[#8B5CF6] focus:outline-none';

  return (
    <div className="space-y-6">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <h2 className="text-2xl font-bold tracking-tight text-zinc-900 dark:text-white">
            {t.payments.title}
          </h2>
          <p className="mt-1 text-sm text-zinc-600 dark:text-zinc-400">
            {t.payments.subtitle}
          </p>
        </div>

        <button
          type="button"
          onClick={openCreate}
          className="inline-flex h-9 items-center gap-1.5 rounded-lg bg-[#7C3AED] px-4 text-sm font-medium text-white hover:bg-[#6D28D9] transition-colors self-start sm:self-auto whitespace-nowrap"
        >
          <Plus className="h-4 w-4" />
          <span>{t.actions.addPaymentMethod}</span>
        </button>
      </div>

      {/* Security Policy Notice */}
      <div className="flex items-start gap-3 rounded-xl border border-emerald-500/25 bg-emerald-500/[0.06] px-4 py-3 text-xs text-emerald-800 dark:text-emerald-300">
        <ShieldCheck className="h-4 w-4 shrink-0 mt-0.5" />
        <p className="leading-relaxed">{t.payments.securityBanner}</p>
      </div>

      {/* Cards Grid */}
      <div className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3">
        {enriched.map(({ pm, subs, monthlyByCurrency }) => {
          const Icon = getIcon(pm.type);
          const spendEntries = Object.entries(monthlyByCurrency) as [CurrencyCode, number][];

          return (
            <div
              key={pm.id}
              className="flex flex-col justify-between rounded-2xl border border-zinc-200 dark:border-white/[0.08] bg-white dark:bg-[#141418] p-5"
            >
              <div>
                <div className="flex items-start justify-between gap-2">
                  <div className="flex items-center gap-3 min-w-0">
                    <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-[#8B5CF6]/12 text-[#8B5CF6]">
                      <Icon className="h-5 w-5" />
                    </div>
                    <div className="min-w-0">
                      <h3 className="truncate text-base font-semibold text-zinc-900 dark:text-white">
                        {pm.name}
                      </h3>
                      <p className="text-xs text-zinc-500 dark:text-zinc-400">
                        {t.paymentTypes[pm.type]}
                        {pm.isDefault ? ` · ${t.payments.defaultTag}` : ''}
                      </p>
                    </div>
                  </div>

                  <div className="flex items-center gap-1 shrink-0">
                    <button
                      type="button"
                      onClick={() => openEdit(pm)}
                      className="rounded-md p-1.5 text-zinc-400 hover:bg-zinc-100 hover:text-zinc-800 dark:hover:bg-white/5 dark:hover:text-white"
                      title={t.actions.edit}
                    >
                      <Edit3 className="h-3.5 w-3.5" />
                    </button>
                    <button
                      type="button"
                      onClick={() => setDeleteTarget(pm)}
                      className="rounded-md p-1.5 text-zinc-400 hover:bg-red-500/10 hover:text-red-500"
                      title={t.actions.delete}
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>

                <div className="mt-4 flex items-center justify-between text-xs border-y border-zinc-100 dark:border-white/[0.06] py-2.5">
                  <span className="font-mono text-zinc-700 dark:text-zinc-200">
                    {pm.reference || '—'}
                  </span>
                  <span className="font-mono text-zinc-500 dark:text-zinc-400">
                    {pm.currency}
                    {pm.expiryHint ? ` · ${pm.expiryHint}` : ''}
                  </span>
                </div>

                {pm.notes && (
                  <p className="mt-3 text-xs leading-relaxed text-zinc-600 dark:text-zinc-400">
                    {pm.notes}
                  </p>
                )}
              </div>

              <div className="mt-5 pt-3 border-t border-zinc-100 dark:border-white/[0.06] space-y-2.5">
                <div className="flex items-start justify-between text-xs">
                  <span className="text-zinc-500 dark:text-zinc-400">
                    {t.payments.linkedSubs} ({subs.length})
                  </span>
                  <div className="text-end">
                    {spendEntries.length === 0 ? (
                      <span className="font-mono text-zinc-400">—</span>
                    ) : (
                      spendEntries.map(([code, val]) => (
                        <p
                          key={code}
                          className="font-mono font-semibold tabular-nums text-zinc-900 dark:text-white"
                        >
                          {formatCurrency(val, code, lang)}/mo
                        </p>
                      ))
                    )}
                  </div>
                </div>

                {subs.slice(0, 3).map((sub) => (
                  <button
                    key={sub.id}
                    type="button"
                    onClick={() => setInspectedSubscriptionId(sub.id)}
                    className="flex w-full items-center justify-between text-xs text-zinc-600 dark:text-zinc-300 hover:text-[#8B5CF6]"
                  >
                    <span className="truncate pe-2">{sub.name}</span>
                    <span className="font-mono tabular-nums text-zinc-400 shrink-0">
                      {formatCurrency(getEffectiveCycleTotal(sub), sub.currency, lang)}
                    </span>
                  </button>
                ))}
              </div>
            </div>
          );
        })}
      </div>

      {/* Add/Edit Modal */}
      {modalOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/65 backdrop-blur-xs p-4"
          role="dialog"
          aria-modal="true"
        >
          <div className="w-full max-w-md rounded-2xl border border-zinc-200 dark:border-white/10 bg-white dark:bg-[#141418] p-6 shadow-2xl">
            <div className="flex items-center justify-between mb-5">
              <h3 className="text-lg font-semibold text-zinc-900 dark:text-white">
                {editing ? t.payments.editTitle : t.payments.addTitle}
              </h3>
              <button
                type="button"
                onClick={() => setModalOpen(false)}
                className="rounded-lg p-1 text-zinc-400 hover:bg-zinc-100 dark:hover:bg-white/5"
              >
                <X className="h-5 w-5" />
              </button>
            </div>

            <form onSubmit={handleSubmit} className="space-y-4">
              {validationError && (
                <div className="rounded-lg border border-red-500/30 bg-red-500/10 p-3 text-xs text-red-600 dark:text-red-400">
                  {validationError}
                </div>
              )}

              <div>
                <label className="block text-xs font-medium text-zinc-600 dark:text-zinc-300 mb-1.5">
                  {t.payments.name} *
                </label>
                <input
                  type="text"
                  required
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="e.g., Corporate Visa Business"
                  className={inputClass}
                />
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-medium text-zinc-600 dark:text-zinc-300 mb-1.5">
                    {t.payments.type}
                  </label>
                  <select
                    value={type}
                    onChange={(e) => setType(e.target.value as PaymentMethodType)}
                    className={inputClass}
                  >
                    {PAYMENT_TYPES.map((pt) => (
                      <option key={pt} value={pt}>
                        {t.paymentTypes[pt]}
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label className="block text-xs font-medium text-zinc-600 dark:text-zinc-300 mb-1.5">
                    {t.payments.currency}
                  </label>
                  <select
                    value={currency}
                    onChange={(e) => setCurrency(e.target.value as CurrencyCode)}
                    className={`${inputClass} font-mono`}
                  >
                    {SUPPORTED_CURRENCIES.map((c) => (
                      <option key={c} value={c}>
                        {c}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              <div>
                <label className="block text-xs font-medium text-zinc-600 dark:text-zinc-300 mb-1.5">
                  {t.payments.reference} *
                </label>
                <input
                  type="text"
                  required
                  value={reference}
                  onChange={(e) => setReference(e.target.value)}
                  placeholder="Visa ending 4821 / IBAN ending 9042"
                  className={inputClass}
                />
              </div>

              <div>
                <label className="block text-xs font-medium text-zinc-600 dark:text-zinc-300 mb-1.5">
                  {t.payments.expiryHint}
                </label>
                <input
                  type="text"
                  value={expiryHint}
                  onChange={(e) => setExpiryHint(e.target.value)}
                  placeholder="09/2028"
                  className={`${inputClass} font-mono`}
                />
              </div>

              <div>
                <label className="block text-xs font-medium text-zinc-600 dark:text-zinc-300 mb-1.5">
                  {t.payments.notes}
                </label>
                <textarea
                  rows={2}
                  value={notes}
                  onChange={(e) => setNotes(e.target.value)}
                  className={inputClass}
                />
              </div>

              <label className="inline-flex items-center gap-2 cursor-pointer text-xs text-zinc-700 dark:text-zinc-300">
                <input
                  type="checkbox"
                  checked={isDefault}
                  onChange={(e) => setIsDefault(e.target.checked)}
                  className="h-4 w-4 rounded accent-[#8B5CF6]"
                />
                <span>{t.payments.isDefault}</span>
              </label>

              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setModalOpen(false)}
                  className="rounded-lg border border-zinc-200 dark:border-white/10 px-4 py-2 text-sm font-medium text-zinc-700 dark:text-zinc-300"
                >
                  {t.actions.cancel}
                </button>
                <button
                  type="submit"
                  className="rounded-lg bg-[#7C3AED] px-5 py-2 text-sm font-medium text-white hover:bg-[#6D28D9]"
                >
                  {editing ? t.actions.save : t.actions.create}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      <ConfirmDialog
        open={Boolean(deleteTarget)}
        title={t.payments.confirmDeleteTitle}
        body={t.payments.confirmDeleteBody}
        onCancel={() => setDeleteTarget(null)}
        onConfirm={() => {
          if (deleteTarget) deletePaymentMethod(deleteTarget.id);
          setDeleteTarget(null);
        }}
      />
    </div>
  );
};
