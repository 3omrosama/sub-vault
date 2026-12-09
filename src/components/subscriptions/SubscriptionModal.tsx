import React, { useEffect, useMemo, useState } from 'react';
import { AlertTriangle, FileText, Trash2, Upload, X } from 'lucide-react';
import { useSubVault } from '../../context/SubVaultContext';
import {
  BILLING_CYCLES,
  BillingCycle,
  CurrencyCode,
  InvoiceAttachment,
  REMINDER_DAY_OPTIONS,
  SubscriptionOwner,
  SubscriptionStatus,
  SUPPORTED_CURRENCIES,
} from '../../types/subvault';
import {
  calculateNextRenewalDate,
  findPotentialDuplicate,
  getTodayISO,
} from '../../utils/calculations';

export const SubscriptionModal: React.FC = () => {
  const {
    db,
    t,
    isSubModalOpen,
    editingSubscription,
    closeSubModal,
    addSubscription,
    updateSubscription,
    getCategoryLabel,
  } = useSubVault();

  const today = getTodayISO();

  const [name, setName] = useState('');
  const [categoryId, setCategoryId] = useState('cat_software');
  const [providerId, setProviderId] = useState(db.providers[0]?.id || '');
  const [providerWebsite, setProviderWebsite] = useState('');
  const [description, setDescription] = useState('');
  const [status, setStatus] = useState<SubscriptionStatus>('Active');
  const [accountEmail, setAccountEmail] = useState('');
  const [accountUsername, setAccountUsername] = useState('');

  const [price, setPrice] = useState('0');
  const [currency, setCurrency] = useState<CurrencyCode>(db.settings.defaultCurrency);
  const [billingCycle, setBillingCycle] = useState<BillingCycle>('Monthly');
  const [customCycleDays, setCustomCycleDays] = useState('30');
  const [purchaseDate, setPurchaseDate] = useState(today);
  const [startDate, setStartDate] = useState(today);
  const [lastPaymentDate, setLastPaymentDate] = useState(today);
  const [nextRenewalDate, setNextRenewalDate] = useState(calculateNextRenewalDate(today, 'Monthly'));
  const [expirationDate, setExpirationDate] = useState(calculateNextRenewalDate(today, 'Monthly'));
  const [manualRenewalOverride, setManualRenewalOverride] = useState(false);
  const [autoRenewal, setAutoRenewal] = useState(true);
  const [taxAndFees, setTaxAndFees] = useState('0');
  const [paymentMethodId, setPaymentMethodId] = useState(db.paymentMethods[0]?.id || '');

  const [invoiceNumber, setInvoiceNumber] = useState('');
  const [invoiceAttachment, setInvoiceAttachment] = useState<InvoiceAttachment | undefined>(undefined);
  const [notes, setNotes] = useState('');
  const [relatedAsset, setRelatedAsset] = useState('');
  const [internalReference, setInternalReference] = useState('');
  const [owner, setOwner] = useState<SubscriptionOwner>('Company');
  const [reminderDays, setReminderDays] = useState<number[]>(db.settings.defaultReminderDays);
  const [fileError, setFileError] = useState('');
  const [isSaving, setIsSaving] = useState(false);

  useEffect(() => {
    if (!isSubModalOpen) return;
    setFileError('');

    if (editingSubscription) {
      setName(editingSubscription.name);
      setCategoryId(editingSubscription.categoryId);
      setProviderId(editingSubscription.providerId);
      setProviderWebsite(editingSubscription.providerWebsite);
      setDescription(editingSubscription.description);
      setStatus(editingSubscription.status);
      setAccountEmail(editingSubscription.accountEmail);
      setAccountUsername(editingSubscription.accountUsername || '');
      setPrice(String(editingSubscription.price));
      setCurrency(editingSubscription.currency);
      setBillingCycle(editingSubscription.billingCycle);
      setCustomCycleDays(String(editingSubscription.customCycleDays || 30));
      setPurchaseDate(editingSubscription.purchaseDate);
      setStartDate(editingSubscription.startDate);
      setLastPaymentDate(editingSubscription.lastPaymentDate);
      setNextRenewalDate(editingSubscription.nextRenewalDate);
      setExpirationDate(editingSubscription.expirationDate);
      setManualRenewalOverride(true);
      setAutoRenewal(editingSubscription.autoRenewal);
      setTaxAndFees(String(editingSubscription.taxAndFees));
      setPaymentMethodId(editingSubscription.paymentMethodId);
      setInvoiceNumber(editingSubscription.invoiceNumber);
      setInvoiceAttachment(editingSubscription.invoiceAttachment);
      setNotes(editingSubscription.notes);
      setRelatedAsset(editingSubscription.relatedAsset);
      setInternalReference(editingSubscription.internalReference);
      setOwner(editingSubscription.owner);
      setReminderDays(editingSubscription.reminderDays || [30, 14, 7, 3, 1]);
    } else {
      const defaultProv = db.providers[0];
      const defaultPm = db.paymentMethods.find((p) => p.isDefault) || db.paymentMethods[0];
      const defaultCat =
        db.categories.find((c) => c.slug === 'cat_software') || db.categories[0];
      const calcNext = calculateNextRenewalDate(today, 'Monthly');
      setName('');
      setCategoryId(defaultCat?.id || '');
      setProviderId(defaultProv?.id || '');
      setProviderWebsite(defaultProv?.website || '');
      setDescription('');
      setStatus('Active');
      setAccountEmail('');
      setAccountUsername('');
      setPrice('');
      setCurrency(db.settings.defaultCurrency);
      setBillingCycle('Monthly');
      setCustomCycleDays('30');
      setPurchaseDate(today);
      setStartDate(today);
      setLastPaymentDate(today);
      setNextRenewalDate(calcNext);
      setExpirationDate(calcNext);
      setManualRenewalOverride(false);
      setAutoRenewal(true);
      setTaxAndFees('0');
      setPaymentMethodId(defaultPm?.id || '');
      setInvoiceNumber('');
      setInvoiceAttachment(undefined);
      setNotes('');
      setRelatedAsset('');
      setInternalReference('');
      setOwner('Company');
      setReminderDays([...db.settings.defaultReminderDays]);
    }
  }, [isSubModalOpen, editingSubscription, db.providers, db.paymentMethods, db.categories, db.settings, today]);

  // Auto-recalculate next renewal date when base date or cycle changes (unless manual override enabled)
  useEffect(() => {
    if (!isSubModalOpen || manualRenewalOverride) return;
    const base = lastPaymentDate || startDate || today;
    const computed = calculateNextRenewalDate(base, billingCycle, Number(customCycleDays));
    setNextRenewalDate(computed);
    setExpirationDate(computed);
  }, [isSubModalOpen, manualRenewalOverride, lastPaymentDate, startDate, billingCycle, customCycleDays, today]);

  const potentialDuplicate = useMemo(() => {
    if (!name.trim() || !providerId) return undefined;
    return findPotentialDuplicate(
      { name, providerId, accountEmail, relatedAsset },
      db.subscriptions,
      editingSubscription?.id
    );
  }, [name, providerId, accountEmail, relatedAsset, db.subscriptions, editingSubscription?.id]);

  if (!isSubModalOpen) return null;

  const handleProviderChange = (newProviderId: string) => {
    setProviderId(newProviderId);
    const prov = db.providers.find((p) => p.id === newProviderId);
    if (prov && !editingSubscription) {
      setProviderWebsite(prov.website);
    }
  };

  const toggleReminderDay = (day: number) => {
    setReminderDays((prev) =>
      prev.includes(day) ? prev.filter((d) => d !== day) : [...prev, day].sort((a, b) => b - a)
    );
  };

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    setFileError('');
    const file = e.target.files?.[0];
    if (!file) return;
    const allowedMimes = new Set([
      'application/pdf',
      'image/png',
      'image/jpeg',
      'image/webp',
    ]);
    if (!allowedMimes.has(file.type)) {
      setFileError('Only PDF, PNG, JPEG, and WEBP files are supported.');
      return;
    }
    if (file.size > 10 * 1024 * 1024) {
      setFileError('File exceeds 10 MB attachment limit.');
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      setInvoiceAttachment({
        fileName: file.name,
        mimeType: file.type || 'application/pdf',
        sizeBytes: file.size,
        uploadedAt: getTodayISO(),
        dataUrl: typeof reader.result === 'string' ? reader.result : undefined,
      });
    };
    reader.readAsDataURL(file);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim() || isSaving) return;

    const payload = {
      name: name.trim(),
      categoryId,
      providerId,
      providerWebsite: providerWebsite.trim(),
      description: description.trim(),
      status,
      accountEmail: accountEmail.trim(),
      accountUsername: accountUsername.trim() || undefined,
      price: Math.max(0, Number(price) || 0),
      currency,
      billingCycle,
      customCycleDays: billingCycle === 'Custom' ? Math.max(1, Number(customCycleDays) || 30) : undefined,
      purchaseDate,
      startDate,
      lastPaymentDate,
      nextRenewalDate,
      expirationDate,
      autoRenewal,
      taxAndFees: Math.max(0, Number(taxAndFees) || 0),
      paymentMethodId,
      invoiceNumber: invoiceNumber.trim(),
      invoiceAttachment,
      notes: notes.trim(),
      relatedAsset: relatedAsset.trim(),
      internalReference: internalReference.trim(),
      owner,
      reminderDays,
    };

    setIsSaving(true);
    try {
      if (editingSubscription) {
        await updateSubscription(editingSubscription.id, payload);
      } else {
        await addSubscription(payload);
      }
      closeSubModal();
    } finally {
      setIsSaving(false);
    }
  };

  const inputClass =
    'w-full rounded-lg border border-zinc-200 dark:border-white/10 bg-zinc-50 dark:bg-[#1B1B21] px-3 py-2 text-sm text-zinc-900 dark:text-white placeholder:text-zinc-400 dark:placeholder:text-zinc-500 focus:border-[#8B5CF6] focus:outline-none focus:ring-2 focus:ring-[#8B5CF6]/20 transition-colors';
  const labelClass = 'block text-xs font-medium text-zinc-600 dark:text-zinc-300 mb-1.5';

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 backdrop-blur-xs p-3 sm:p-5"
      role="dialog"
      aria-modal="true"
    >
      <div className="flex max-h-[92vh] w-full max-w-4xl flex-col rounded-2xl border border-zinc-200 dark:border-white/10 bg-white dark:bg-[#141418] shadow-2xl">
        {/* Header */}
        <div className="flex items-center justify-between border-b border-zinc-200 dark:border-white/[0.08] px-6 py-4">
          <h2 className="text-lg font-semibold text-zinc-900 dark:text-white">
            {editingSubscription ? t.subscriptions.form.editTitle : t.subscriptions.form.createTitle}
          </h2>
          <button
            type="button"
            onClick={closeSubModal}
            className="rounded-lg p-1.5 text-zinc-400 hover:bg-zinc-100 hover:text-zinc-700 dark:hover:bg-white/5 dark:hover:text-zinc-200"
            aria-label={t.actions.close}
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        {/* Scrollable form body */}
        <form id="subvault-sub-form" onSubmit={handleSubmit} className="flex-1 overflow-y-auto px-6 py-5 space-y-7">
          {potentialDuplicate && (
            <div className="flex items-start gap-3 rounded-lg border border-amber-500/30 bg-amber-500/10 p-3.5 text-xs text-amber-800 dark:text-amber-300">
              <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" />
              <div>
                <p className="font-semibold">
                  {t.subscriptions.form.duplicateWarning} {potentialDuplicate.name}
                </p>
                <p className="mt-0.5 opacity-90">{t.subscriptions.form.duplicateWarningSub}</p>
              </div>
            </div>
          )}

          {/* Section 1: Basic Information */}
          <div>
            <h3 className="text-sm font-semibold text-zinc-900 dark:text-white border-b border-zinc-200 dark:border-white/[0.07] pb-2 mb-4">
              {t.subscriptions.form.basicSection}
            </h3>
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
              <div className="sm:col-span-2">
                <label className={labelClass}>{t.subscriptions.form.name} *</label>
                <input
                  type="text"
                  required
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="e.g., Hetzner Cloud VPS — EU-Prod"
                  className={inputClass}
                />
              </div>

              <div>
                <label className={labelClass}>{t.subscriptions.form.status}</label>
                <select
                  value={status}
                  onChange={(e) => setStatus(e.target.value as SubscriptionStatus)}
                  className={inputClass}
                >
                  {(['Active', 'Pending', 'Expired', 'Cancelled'] as SubscriptionStatus[]).map((st) => (
                    <option key={st} value={st}>
                      {t.statuses[st]}
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label className={labelClass}>{t.subscriptions.form.category}</label>
                <select
                  value={categoryId}
                  onChange={(e) => setCategoryId(e.target.value)}
                  className={inputClass}
                >
                  {db.categories.map((cat) => (
                    <option key={cat.id} value={cat.id}>
                      {getCategoryLabel(cat)}
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label className={labelClass}>{t.subscriptions.form.provider}</label>
                <select
                  value={providerId}
                  onChange={(e) => handleProviderChange(e.target.value)}
                  className={inputClass}
                >
                  {db.providers.map((prov) => (
                    <option key={prov.id} value={prov.id}>
                      {prov.name}
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label className={labelClass}>{t.subscriptions.form.providerWebsite}</label>
                <input
                  type="url"
                  value={providerWebsite}
                  onChange={(e) => setProviderWebsite(e.target.value)}
                  placeholder="https://"
                  className={inputClass}
                />
              </div>

              <div>
                <label className={labelClass}>{t.subscriptions.form.accountEmail}</label>
                <input
                  type="email"
                  value={accountEmail}
                  onChange={(e) => setAccountEmail(e.target.value)}
                  placeholder="ops@company.com"
                  className={inputClass}
                />
              </div>

              <div>
                <label className={labelClass}>{t.subscriptions.form.accountUsername}</label>
                <input
                  type="text"
                  value={accountUsername}
                  onChange={(e) => setAccountUsername(e.target.value)}
                  placeholder="admin-user"
                  className={inputClass}
                />
              </div>

              <div>
                <label className={labelClass}>{t.subscriptions.form.owner}</label>
                <select
                  value={owner}
                  onChange={(e) => setOwner(e.target.value as SubscriptionOwner)}
                  className={inputClass}
                >
                  <option value="Company">{t.owners.Company}</option>
                  <option value="Personal">{t.owners.Personal}</option>
                </select>
              </div>

              <div className="sm:col-span-2 lg:col-span-3">
                <label className={labelClass}>{t.subscriptions.form.description}</label>
                <textarea
                  rows={2}
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                  className={inputClass}
                />
              </div>
            </div>
          </div>

          {/* Section 2: Billing Information */}
          <div>
            <h3 className="text-sm font-semibold text-zinc-900 dark:text-white border-b border-zinc-200 dark:border-white/[0.07] pb-2 mb-4">
              {t.subscriptions.form.billingSection}
            </h3>
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
              <div>
                <label className={labelClass}>{t.subscriptions.form.price} *</label>
                <input
                  type="number"
                  step="0.01"
                  min="0"
                  required
                  value={price}
                  onChange={(e) => setPrice(e.target.value)}
                  className={`${inputClass} font-mono tabular-nums`}
                />
              </div>

              <div>
                <label className={labelClass}>{t.subscriptions.form.taxAndFees}</label>
                <input
                  type="number"
                  step="0.01"
                  min="0"
                  value={taxAndFees}
                  onChange={(e) => setTaxAndFees(e.target.value)}
                  className={`${inputClass} font-mono tabular-nums`}
                />
              </div>

              <div>
                <label className={labelClass}>{t.subscriptions.form.currency}</label>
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

              <div>
                <label className={labelClass}>{t.subscriptions.form.billingCycle}</label>
                <select
                  value={billingCycle}
                  onChange={(e) => {
                    setBillingCycle(e.target.value as BillingCycle);
                    setManualRenewalOverride(false);
                  }}
                  className={inputClass}
                >
                  {BILLING_CYCLES.map((cycle) => (
                    <option key={cycle} value={cycle}>
                      {t.cycles[cycle]}
                    </option>
                  ))}
                </select>
              </div>

              {billingCycle === 'Custom' && (
                <div>
                  <label className={labelClass}>{t.subscriptions.form.customCycleDays}</label>
                  <input
                    type="number"
                    min="1"
                    value={customCycleDays}
                    onChange={(e) => {
                      setCustomCycleDays(e.target.value);
                      setManualRenewalOverride(false);
                    }}
                    className={`${inputClass} font-mono tabular-nums`}
                  />
                </div>
              )}

              <div>
                <label className={labelClass}>{t.subscriptions.form.purchaseDate}</label>
                <input
                  type="date"
                  value={purchaseDate}
                  onChange={(e) => setPurchaseDate(e.target.value)}
                  className={`${inputClass} font-mono`}
                />
              </div>

              <div>
                <label className={labelClass}>{t.subscriptions.form.startDate}</label>
                <input
                  type="date"
                  value={startDate}
                  onChange={(e) => setStartDate(e.target.value)}
                  className={`${inputClass} font-mono`}
                />
              </div>

              <div>
                <label className={labelClass}>{t.subscriptions.form.lastPaymentDate}</label>
                <input
                  type="date"
                  value={lastPaymentDate}
                  onChange={(e) => {
                    setLastPaymentDate(e.target.value);
                    setManualRenewalOverride(false);
                  }}
                  className={`${inputClass} font-mono`}
                />
              </div>

              <div>
                <label className={labelClass}>{t.subscriptions.form.paymentMethod}</label>
                <select
                  value={paymentMethodId}
                  onChange={(e) => setPaymentMethodId(e.target.value)}
                  className={inputClass}
                >
                  <option value="">—</option>
                  {db.paymentMethods.map((pm) => (
                    <option key={pm.id} value={pm.id}>
                      {pm.name} ({pm.reference})
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label className={labelClass}>{t.subscriptions.form.nextRenewalDate}</label>
                <input
                  type="date"
                  required
                  value={nextRenewalDate}
                  onChange={(e) => {
                    setManualRenewalOverride(true);
                    setNextRenewalDate(e.target.value);
                  }}
                  className={`${inputClass} font-mono`}
                />
                <p className="mt-1 text-[11px] text-zinc-500 dark:text-zinc-400">
                  {manualRenewalOverride
                    ? t.subscriptions.form.manualOverride
                    : t.subscriptions.form.autoCalculateHint}
                </p>
              </div>

              <div>
                <label className={labelClass}>{t.subscriptions.form.expirationDate}</label>
                <input
                  type="date"
                  value={expirationDate}
                  onChange={(e) => setExpirationDate(e.target.value)}
                  className={`${inputClass} font-mono`}
                />
              </div>

              <div className="sm:col-span-2 flex items-center pt-5">
                <label className="inline-flex items-center gap-2.5 cursor-pointer select-none text-sm text-zinc-800 dark:text-zinc-200">
                  <input
                    type="checkbox"
                    checked={autoRenewal}
                    onChange={(e) => setAutoRenewal(e.target.checked)}
                    className="h-4 w-4 rounded border-zinc-300 dark:border-white/20 accent-[#8B5CF6]"
                  />
                  <span>{t.subscriptions.form.autoRenewal}</span>
                </label>
              </div>
            </div>
          </div>

          {/* Section 3: Additional Information */}
          <div>
            <h3 className="text-sm font-semibold text-zinc-900 dark:text-white border-b border-zinc-200 dark:border-white/[0.07] pb-2 mb-4">
              {t.subscriptions.form.additionalSection}
            </h3>
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
              <div>
                <label className={labelClass}>{t.subscriptions.form.invoiceNumber}</label>
                <input
                  type="text"
                  value={invoiceNumber}
                  onChange={(e) => setInvoiceNumber(e.target.value)}
                  placeholder="INV-2026-001"
                  className={`${inputClass} font-mono`}
                />
              </div>

              <div>
                <label className={labelClass}>{t.subscriptions.form.relatedAsset}</label>
                <input
                  type="text"
                  value={relatedAsset}
                  onChange={(e) => setRelatedAsset(e.target.value)}
                  placeholder="example.io / prod-vps-01"
                  className={inputClass}
                />
              </div>

              <div>
                <label className={labelClass}>{t.subscriptions.form.internalReference}</label>
                <input
                  type="text"
                  value={internalReference}
                  onChange={(e) => setInternalReference(e.target.value)}
                  placeholder="IT-INFRA-012"
                  className={`${inputClass} font-mono`}
                />
              </div>

              {/* Invoice file attachment */}
              <div className="sm:col-span-3">
                <label className={labelClass}>{t.subscriptions.form.invoiceAttachment}</label>
                {invoiceAttachment ? (
                  <div className="flex items-center justify-between gap-3 rounded-lg border border-zinc-200 dark:border-white/10 bg-zinc-50 dark:bg-[#1B1B21] px-3.5 py-2.5 text-sm">
                    <div className="flex items-center gap-2.5 min-w-0">
                      <FileText className="h-4 w-4 text-[#8B5CF6] shrink-0" />
                      <span className="truncate text-zinc-800 dark:text-zinc-200">
                        {invoiceAttachment.fileName}
                      </span>
                      <span className="text-xs font-mono text-zinc-400 shrink-0">
                        ({Math.max(1, Math.round(invoiceAttachment.sizeBytes / 1024))} KB)
                      </span>
                    </div>
                    <button
                      type="button"
                      onClick={() => setInvoiceAttachment(undefined)}
                      className="inline-flex items-center gap-1 text-xs font-medium text-red-500 hover:text-red-400"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                      <span>{t.subscriptions.form.removeFile}</span>
                    </button>
                  </div>
                ) : (
                  <label className="flex cursor-pointer items-center justify-center gap-2 rounded-lg border border-dashed border-zinc-300 dark:border-white/15 bg-zinc-50/50 dark:bg-[#1B1B21]/60 px-4 py-3 text-xs text-zinc-500 dark:text-zinc-400 hover:border-[#8B5CF6] transition-colors">
                    <Upload className="h-4 w-4 text-zinc-400" />
                    <span>{t.subscriptions.form.uploadHint}</span>
                    <input
                      type="file"
                      accept=".pdf,image/png,image/jpeg,image/webp"
                      onChange={handleFileChange}
                      className="sr-only"
                    />
                  </label>
                )}
                {fileError && <p className="mt-1 text-xs text-red-500">{fileError}</p>}
              </div>

              <div className="sm:col-span-3">
                <label className={labelClass}>{t.subscriptions.form.notes}</label>
                <textarea
                  rows={2}
                  value={notes}
                  onChange={(e) => setNotes(e.target.value)}
                  className={inputClass}
                />
              </div>
            </div>
          </div>

          {/* Section 4: Per-Subscription Renewal Reminders */}
          <div>
            <h3 className="text-sm font-semibold text-zinc-900 dark:text-white border-b border-zinc-200 dark:border-white/[0.07] pb-2 mb-3">
              {t.subscriptions.form.remindersSection}
            </h3>
            <div className="flex flex-wrap gap-2">
              {REMINDER_DAY_OPTIONS.map((day) => {
                const selected = reminderDays.includes(day);
                return (
                  <button
                    key={day}
                    type="button"
                    onClick={() => toggleReminderDay(day)}
                    className={`rounded-lg border px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap ${
                      selected
                        ? 'border-[#8B5CF6] bg-[#8B5CF6]/12 text-[#8B5CF6] dark:text-[#C4B5FD]'
                        : 'border-zinc-200 dark:border-white/10 text-zinc-600 dark:text-zinc-400 hover:bg-zinc-100 dark:hover:bg-white/[0.04]'
                    }`}
                  >
                    {day} {t.subscriptions.form.daysBefore}
                  </button>
                );
              })}
            </div>
          </div>
        </form>

        {/* Footer actions */}
        <div className="flex items-center justify-end gap-2.5 border-t border-zinc-200 dark:border-white/[0.08] px-6 py-4">
          <button
            type="button"
            onClick={closeSubModal}
            className="rounded-lg border border-zinc-200 dark:border-white/10 px-4 py-2 text-sm font-medium text-zinc-700 dark:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-white/5 transition-colors"
          >
            {t.actions.cancel}
          </button>
          <button
            type="submit"
            form="subvault-sub-form"
            disabled={isSaving}
            className="rounded-lg bg-[#7C3AED] px-5 py-2 text-sm font-medium text-white hover:bg-[#6D28D9] disabled:opacity-60 transition-colors"
          >
            {editingSubscription ? t.actions.save : t.actions.create}
          </button>
        </div>
      </div>
    </div>
  );
};
