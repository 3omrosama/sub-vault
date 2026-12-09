import React, { useMemo, useState } from 'react';
import { Edit3, ExternalLink, Mail, Plus, Search, Trash2, X } from 'lucide-react';
import { ConfirmDialog } from '../components/common/ConfirmDialog';
import { useSubVault } from '../context/SubVaultContext';
import { CurrencyCode, Provider } from '../types/subvault';
import {
  formatCurrency,
  getEffectiveCycleTotal,
  normalizeToAnnual,
} from '../utils/calculations';

const PRESET_COLORS = [
  '#8B5CF6',
  '#0EA5E9',
  '#10A37F',
  '#EA580C',
  '#DC2626',
  '#D50C2D',
  '#7C3AED',
  '#0D9488',
  '#F59E0B',
  '#475569',
];

export const ProvidersPage: React.FC = () => {
  const {
    db,
    t,
    addProvider,
    updateProvider,
    deleteProvider,
    getCategoryById,
    getCategoryLabel,
    navigateToSubscriptionsWithFilter,
    setInspectedSubscriptionId,
  } = useSubVault();

  const lang = db.settings.language;
  const [search, setSearch] = useState('');
  const [modalOpen, setModalOpen] = useState(false);
  const [editing, setEditing] = useState<Provider | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<Provider | null>(null);
  const [errorMsg, setErrorMsg] = useState('');

  // Form state
  const [name, setName] = useState('');
  const [logoText, setLogoText] = useState('');
  const [logoColor, setLogoColor] = useState('#8B5CF6');
  const [website, setWebsite] = useState('');
  const [supportContact, setSupportContact] = useState('');
  const [categoryId, setCategoryId] = useState(db.categories[0]?.id || 'cat_other');
  const [notes, setNotes] = useState('');

  const openCreate = () => {
    setEditing(null);
    setName('');
    setLogoText('');
    setLogoColor('#8B5CF6');
    setWebsite('');
    setSupportContact('');
    setCategoryId(db.categories[0]?.id || 'cat_other');
    setNotes('');
    setModalOpen(true);
  };

  const openEdit = (prov: Provider) => {
    setEditing(prov);
    setName(prov.name);
    setLogoText(prov.logoText);
    setLogoColor(prov.logoColor);
    setWebsite(prov.website);
    setSupportContact(prov.supportContact);
    setCategoryId(prov.categoryId);
    setNotes(prov.notes);
    setModalOpen(true);
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim()) return;
    const derivedLogo =
      logoText.trim().toUpperCase().slice(0, 3) ||
      name
        .trim()
        .split(/\s+/)
        .map((w) => w[0])
        .join('')
        .toUpperCase()
        .slice(0, 2);

    const payload = {
      name: name.trim(),
      logoText: derivedLogo,
      logoColor,
      website: website.trim(),
      supportContact: supportContact.trim(),
      categoryId,
      notes: notes.trim(),
    };

    if (editing) {
      updateProvider(editing.id, payload);
    } else {
      addProvider(payload);
    }
    setModalOpen(false);
  };

  const enrichedProviders = useMemo(() => {
    const q = search.trim().toLowerCase();
    return db.providers
      .filter((p) => {
        if (!q) return true;
        return (
          p.name.toLowerCase().includes(q) ||
          p.website.toLowerCase().includes(q) ||
          p.supportContact.toLowerCase().includes(q) ||
          p.notes.toLowerCase().includes(q)
        );
      })
      .map((prov) => {
        const subs = db.subscriptions.filter((s) => !s.archived && s.providerId === prov.id);
        const activeSubs = subs.filter((s) => s.status === 'Active');
        const annualByCurrency: Partial<Record<CurrencyCode, number>> = {};
        for (const sub of activeSubs) {
          const annual = normalizeToAnnual(
            getEffectiveCycleTotal(sub),
            sub.billingCycle,
            sub.customCycleDays
          );
          annualByCurrency[sub.currency] = (annualByCurrency[sub.currency] || 0) + annual;
        }
        return { prov, subs, activeSubs, annualByCurrency };
      });
  }, [db.providers, db.subscriptions, search]);

  const inputClass =
    'w-full rounded-lg border border-zinc-200 dark:border-white/10 bg-zinc-50 dark:bg-[#1B1B21] px-3 py-2 text-sm text-zinc-900 dark:text-white focus:border-[#8B5CF6] focus:outline-none';

  return (
    <div className="space-y-6">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <h2 className="text-2xl font-bold tracking-tight text-zinc-900 dark:text-white">
            {t.providers.title}
          </h2>
          <p className="mt-1 text-sm text-zinc-600 dark:text-zinc-400">
            {t.providers.subtitle}
          </p>
        </div>

        <button
          type="button"
          onClick={openCreate}
          className="inline-flex h-9 items-center gap-1.5 rounded-lg bg-[#7C3AED] px-4 text-sm font-medium text-white hover:bg-[#6D28D9] transition-colors self-start sm:self-auto whitespace-nowrap"
        >
          <Plus className="h-4 w-4" />
          <span>{t.actions.addProvider}</span>
        </button>
      </div>

      {errorMsg && (
        <div className="flex items-center justify-between rounded-lg border border-red-500/30 bg-red-500/10 px-4 py-3 text-xs text-red-600 dark:text-red-400">
          <span>{errorMsg}</span>
          <button type="button" onClick={() => setErrorMsg('')}>
            <X className="h-4 w-4" />
          </button>
        </div>
      )}

      {/* Search */}
      <div className="relative max-w-md">
        <Search className="pointer-events-none absolute start-3 top-1/2 h-4 w-4 -translate-y-1/2 text-zinc-400" />
        <input
          type="text"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder={t.providers.searchPlaceholder}
          className="h-10 w-full rounded-lg border border-zinc-200 dark:border-white/10 bg-white dark:bg-[#141418] ps-9 pe-3 text-sm text-zinc-900 dark:text-white placeholder:text-zinc-400 focus:border-[#8B5CF6] focus:outline-none"
        />
      </div>

      {/* Providers Grid */}
      <div className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3">
        {enrichedProviders.map(({ prov, subs, annualByCurrency }) => {
          const cat = getCategoryById(prov.categoryId);
          const spendEntries = Object.entries(annualByCurrency) as [CurrencyCode, number][];

          return (
            <article
              key={prov.id}
              className="flex flex-col justify-between rounded-2xl border border-zinc-200 dark:border-white/[0.08] bg-white dark:bg-[#141418] p-5"
            >
              <div>
                <div className="flex items-start justify-between gap-3">
                  <div className="flex items-center gap-3 min-w-0">
                    <div
                      className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg text-sm font-bold text-white"
                      style={{ backgroundColor: prov.logoColor }}
                    >
                      {prov.logoText}
                    </div>
                    <div className="min-w-0">
                      <h3 className="truncate text-base font-semibold text-zinc-900 dark:text-white">
                        {prov.name}
                      </h3>
                      <p className="text-xs text-zinc-500 dark:text-zinc-400">
                        {getCategoryLabel(cat)}
                      </p>
                    </div>
                  </div>

                  <div className="flex items-center gap-1 shrink-0">
                    <button
                      type="button"
                      onClick={() => openEdit(prov)}
                      className="rounded-md p-1.5 text-zinc-400 hover:bg-zinc-100 hover:text-zinc-800 dark:hover:bg-white/5 dark:hover:text-white"
                      title={t.actions.edit}
                    >
                      <Edit3 className="h-3.5 w-3.5" />
                    </button>
                    <button
                      type="button"
                      onClick={() => setDeleteTarget(prov)}
                      className="rounded-md p-1.5 text-zinc-400 hover:bg-red-500/10 hover:text-red-500"
                      title={t.actions.delete}
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>

                {prov.notes && (
                  <p className="mt-3 text-xs leading-relaxed text-zinc-600 dark:text-zinc-400">
                    {prov.notes}
                  </p>
                )}

                <div className="mt-4 space-y-1.5 text-xs text-zinc-600 dark:text-zinc-400">
                  {prov.website && (
                    <a
                      href={prov.website}
                      target="_blank"
                      rel="noreferrer"
                      className="flex items-center gap-1.5 text-[#8B5CF6] hover:underline truncate"
                    >
                      <ExternalLink className="h-3.5 w-3.5 shrink-0" />
                      <span className="truncate">{prov.website.replace(/^https?:\/\//, '')}</span>
                    </a>
                  )}
                  {prov.supportContact && (
                    <div className="flex items-center gap-1.5 truncate">
                      <Mail className="h-3.5 w-3.5 shrink-0 text-zinc-400" />
                      <span className="truncate">{prov.supportContact}</span>
                    </div>
                  )}
                </div>
              </div>

              {/* Associated Subscriptions & Annual Spend */}
              <div className="mt-5 border-t border-zinc-200 dark:border-white/[0.07] pt-4 space-y-3">
                <div className="flex items-start justify-between gap-2 text-xs">
                  <span className="text-zinc-500 dark:text-zinc-400">
                    {t.providers.totalSpending}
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
                          {formatCurrency(val, code, lang)}/yr
                        </p>
                      ))
                    )}
                  </div>
                </div>

                <div>
                  <div className="flex items-center justify-between text-xs mb-1.5">
                    <span className="text-zinc-500 dark:text-zinc-400">
                      {t.providers.associatedSubs} ({subs.length})
                    </span>
                    {subs.length > 0 && (
                      <button
                        type="button"
                        onClick={() =>
                          navigateToSubscriptionsWithFilter({ providerId: prov.id })
                        }
                        className="text-[#8B5CF6] hover:underline font-medium"
                      >
                        {t.dashboard.viewAll}
                      </button>
                    )}
                  </div>
                  {subs.length === 0 ? (
                    <p className="text-xs text-zinc-400 dark:text-zinc-500">
                      {t.providers.noSubs}
                    </p>
                  ) : (
                    <div className="space-y-1">
                      {subs.slice(0, 3).map((sub) => (
                        <button
                          key={sub.id}
                          type="button"
                          onClick={() => setInspectedSubscriptionId(sub.id)}
                          className="flex w-full items-center justify-between text-xs py-1 text-start text-zinc-700 dark:text-zinc-300 hover:text-[#8B5CF6] transition-colors"
                        >
                          <span className="truncate pe-2">{sub.name}</span>
                          <span className="font-mono tabular-nums text-zinc-500 dark:text-zinc-400 shrink-0">
                            {formatCurrency(getEffectiveCycleTotal(sub), sub.currency, lang)}
                          </span>
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            </article>
          );
        })}
      </div>

      {/* Add/Edit Provider Modal */}
      {modalOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/65 backdrop-blur-xs p-4"
          role="dialog"
          aria-modal="true"
        >
          <div className="w-full max-w-lg rounded-2xl border border-zinc-200 dark:border-white/10 bg-white dark:bg-[#141418] p-6 shadow-2xl">
            <div className="flex items-center justify-between mb-5">
              <h3 className="text-lg font-semibold text-zinc-900 dark:text-white">
                {editing ? t.providers.editTitle : t.providers.addTitle}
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
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
                <div className="sm:col-span-2">
                  <label className="block text-xs font-medium text-zinc-600 dark:text-zinc-300 mb-1.5">
                    {t.providers.name} *
                  </label>
                  <input
                    type="text"
                    required
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    className={inputClass}
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-zinc-600 dark:text-zinc-300 mb-1.5">
                    {t.providers.logoText}
                  </label>
                  <input
                    type="text"
                    maxLength={3}
                    value={logoText}
                    onChange={(e) => setLogoText(e.target.value)}
                    placeholder="e.g. AWS"
                    className={`${inputClass} font-mono uppercase`}
                  />
                </div>
              </div>

              <div>
                <label className="block text-xs font-medium text-zinc-600 dark:text-zinc-300 mb-1.5">
                  {t.providers.logoColor}
                </label>
                <div className="flex flex-wrap gap-2">
                  {PRESET_COLORS.map((hex) => (
                    <button
                      key={hex}
                      type="button"
                      onClick={() => setLogoColor(hex)}
                      className={`h-7 w-7 rounded-md transition-transform ${
                        logoColor === hex ? 'ring-2 ring-offset-2 ring-[#8B5CF6] dark:ring-offset-[#141418] scale-105' : ''
                      }`}
                      style={{ backgroundColor: hex }}
                      aria-label={hex}
                    />
                  ))}
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div>
                  <label className="block text-xs font-medium text-zinc-600 dark:text-zinc-300 mb-1.5">
                    {t.providers.website}
                  </label>
                  <input
                    type="url"
                    value={website}
                    onChange={(e) => setWebsite(e.target.value)}
                    placeholder="https://"
                    className={inputClass}
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-zinc-600 dark:text-zinc-300 mb-1.5">
                    {t.providers.supportContact}
                  </label>
                  <input
                    type="text"
                    value={supportContact}
                    onChange={(e) => setSupportContact(e.target.value)}
                    placeholder="support@vendor.com"
                    className={inputClass}
                  />
                </div>
              </div>

              <div>
                <label className="block text-xs font-medium text-zinc-600 dark:text-zinc-300 mb-1.5">
                  {t.providers.category}
                </label>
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
                <label className="block text-xs font-medium text-zinc-600 dark:text-zinc-300 mb-1.5">
                  {t.providers.notes}
                </label>
                <textarea
                  rows={2}
                  value={notes}
                  onChange={(e) => setNotes(e.target.value)}
                  className={inputClass}
                />
              </div>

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
        title={t.providers.confirmDeleteTitle}
        body={t.providers.confirmDeleteBody}
        onCancel={() => setDeleteTarget(null)}
        onConfirm={async () => {
          if (!deleteTarget) return;
          const targetId = deleteTarget.id;
          setDeleteTarget(null);
          const res = await deleteProvider(targetId);
          if (!res.ok && res.error) setErrorMsg(res.error);
        }}
      />
    </div>
  );
};
