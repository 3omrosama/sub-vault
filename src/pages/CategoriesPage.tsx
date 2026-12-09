import React, { useMemo, useState } from 'react';
import { ArrowRight, Edit3, Plus, Trash2, X } from 'lucide-react';
import { ConfirmDialog } from '../components/common/ConfirmDialog';
import { useSubVault } from '../context/SubVaultContext';
import { Category, CurrencyCode } from '../types/subvault';
import {
  formatCurrency,
  getEffectiveCycleTotal,
  normalizeToMonthly,
} from '../utils/calculations';

const CATEGORY_COLORS = [
  '#8B5CF6',
  '#0EA5E9',
  '#6366F1',
  '#10B981',
  '#A855F7',
  '#06B6D4',
  '#EC4899',
  '#F59E0B',
  '#EF4444',
  '#64748B',
];

export const CategoriesPage: React.FC = () => {
  const {
    db,
    t,
    addCategory,
    updateCategory,
    deleteCategory,
    getCategoryLabel,
    navigateToSubscriptionsWithFilter,
  } = useSubVault();

  const lang = db.settings.language;

  const [modalOpen, setModalOpen] = useState(false);
  const [editing, setEditing] = useState<Category | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<Category | null>(null);

  const [name, setName] = useState('');
  const [nameAr, setNameAr] = useState('');
  const [description, setDescription] = useState('');
  const [color, setColor] = useState('#8B5CF6');

  const openCreate = () => {
    setEditing(null);
    setName('');
    setNameAr('');
    setDescription('');
    setColor('#8B5CF6');
    setModalOpen(true);
  };

  const openEdit = (cat: Category) => {
    setEditing(cat);
    setName(cat.name);
    setNameAr(cat.nameAr);
    setDescription(cat.description);
    setColor(cat.color);
    setModalOpen(true);
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim()) return;
    if (editing) {
      updateCategory(editing.id, {
        name: name.trim(),
        nameAr: nameAr.trim() || name.trim(),
        description: description.trim(),
        color,
      });
    } else {
      addCategory({
        name: name.trim(),
        nameAr: nameAr.trim() || name.trim(),
        description: description.trim(),
        color,
        icon: 'Layers',
      });
    }
    setModalOpen(false);
  };

  const rows = useMemo(() => {
    return db.categories.map((cat) => {
      const subs = db.subscriptions.filter((s) => !s.archived && s.categoryId === cat.id);
      const activeSubs = subs.filter((s) => s.status === 'Active');
      const monthlyByCurrency: Partial<Record<CurrencyCode, number>> = {};
      for (const s of activeSubs) {
        const m = normalizeToMonthly(getEffectiveCycleTotal(s), s.billingCycle, s.customCycleDays);
        monthlyByCurrency[s.currency] = (monthlyByCurrency[s.currency] || 0) + m;
      }
      return { cat, totalCount: subs.length, activeCount: activeSubs.length, monthlyByCurrency };
    });
  }, [db.categories, db.subscriptions]);

  const inputClass =
    'w-full rounded-lg border border-zinc-200 dark:border-white/10 bg-zinc-50 dark:bg-[#1B1B21] px-3 py-2 text-sm text-zinc-900 dark:text-white focus:border-[#8B5CF6] focus:outline-none';

  return (
    <div className="space-y-6">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <h2 className="text-2xl font-bold tracking-tight text-zinc-900 dark:text-white">
            {t.categories.title}
          </h2>
          <p className="mt-1 text-sm text-zinc-600 dark:text-zinc-400">
            {t.categories.subtitle}
          </p>
        </div>

        <button
          type="button"
          onClick={openCreate}
          className="inline-flex h-9 items-center gap-1.5 rounded-lg bg-[#7C3AED] px-4 text-sm font-medium text-white hover:bg-[#6D28D9] transition-colors self-start sm:self-auto whitespace-nowrap"
        >
          <Plus className="h-4 w-4" />
          <span>{t.actions.addCategory}</span>
        </button>
      </div>

      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
        {rows.map(({ cat, totalCount, activeCount, monthlyByCurrency }) => {
          const spendEntries = Object.entries(monthlyByCurrency) as [CurrencyCode, number][];
          return (
            <div
              key={cat.id}
              className="flex flex-col justify-between rounded-2xl border border-zinc-200 dark:border-white/[0.08] bg-white dark:bg-[#141418] p-5"
            >
              <div>
                <div className="flex items-start justify-between gap-2">
                  <div className="flex items-center gap-2.5 min-w-0">
                    <span
                      className="h-3 w-3 shrink-0 rounded-xs"
                      style={{ backgroundColor: cat.color }}
                    />
                    <h3 className="truncate text-base font-semibold text-zinc-900 dark:text-white">
                      {getCategoryLabel(cat)}
                    </h3>
                  </div>

                  <div className="flex items-center gap-1 shrink-0">
                    <button
                      type="button"
                      onClick={() => openEdit(cat)}
                      className="rounded-md p-1.5 text-zinc-400 hover:bg-zinc-100 hover:text-zinc-800 dark:hover:bg-white/5 dark:hover:text-white"
                      title={t.actions.edit}
                    >
                      <Edit3 className="h-3.5 w-3.5" />
                    </button>
                    {!cat.isDefault && (
                      <button
                        type="button"
                        onClick={() => setDeleteTarget(cat)}
                        className="rounded-md p-1.5 text-zinc-400 hover:bg-red-500/10 hover:text-red-500"
                        title={t.actions.delete}
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    )}
                  </div>
                </div>

                <p className="mt-1 text-[11px] text-zinc-400 dark:text-zinc-500">
                  {cat.isDefault ? t.categories.defaultLabel : t.categories.customLabel}
                </p>

                {cat.description && (
                  <p className="mt-2.5 text-xs leading-relaxed text-zinc-600 dark:text-zinc-400">
                    {cat.description}
                  </p>
                )}
              </div>

              <div className="mt-5 border-t border-zinc-200 dark:border-white/[0.07] pt-3.5">
                <div className="flex items-start justify-between gap-2 text-xs">
                  <div>
                    <p className="text-zinc-500 dark:text-zinc-400">
                      {t.categories.subscriptionsCount}
                    </p>
                    <p className="mt-0.5 font-mono font-semibold tabular-nums text-zinc-900 dark:text-white">
                      {totalCount}{' '}
                      <span className="font-sans font-normal text-zinc-400">
                        ({activeCount} {t.dashboard.activeCountLabel})
                      </span>
                    </p>
                  </div>
                  <div className="text-end">
                    <p className="text-zinc-500 dark:text-zinc-400">
                      {t.categories.monthlySpend}
                    </p>
                    {spendEntries.length === 0 ? (
                      <p className="mt-0.5 font-mono text-zinc-400">—</p>
                    ) : (
                      spendEntries.map(([code, val]) => (
                        <p
                          key={code}
                          className="mt-0.5 font-mono font-semibold tabular-nums text-zinc-900 dark:text-white"
                        >
                          {formatCurrency(val, code, lang)}
                        </p>
                      ))
                    )}
                  </div>
                </div>

                <button
                  type="button"
                  onClick={() => navigateToSubscriptionsWithFilter({ categoryId: cat.id })}
                  className="mt-3.5 inline-flex items-center gap-1 text-xs font-medium text-[#8B5CF6] hover:text-[#A78BFA]"
                >
                  <span>{t.categories.viewSubscriptions}</span>
                  <ArrowRight className="h-3.5 w-3.5 rtl:rotate-180" />
                </button>
              </div>
            </div>
          );
        })}
      </div>

      {/* Add/Edit Category Modal */}
      {modalOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/65 backdrop-blur-xs p-4"
          role="dialog"
          aria-modal="true"
        >
          <div className="w-full max-w-md rounded-2xl border border-zinc-200 dark:border-white/10 bg-white dark:bg-[#141418] p-6 shadow-2xl">
            <div className="flex items-center justify-between mb-5">
              <h3 className="text-lg font-semibold text-zinc-900 dark:text-white">
                {editing ? t.categories.editTitle : t.categories.addTitle}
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
              <div>
                <label className="block text-xs font-medium text-zinc-600 dark:text-zinc-300 mb-1.5">
                  {t.categories.name} *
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
                  {t.categories.nameAr}
                </label>
                <input
                  type="text"
                  dir="rtl"
                  value={nameAr}
                  onChange={(e) => setNameAr(e.target.value)}
                  className={inputClass}
                />
              </div>

              <div>
                <label className="block text-xs font-medium text-zinc-600 dark:text-zinc-300 mb-1.5">
                  {t.categories.description}
                </label>
                <textarea
                  rows={2}
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                  className={inputClass}
                />
              </div>

              <div>
                <label className="block text-xs font-medium text-zinc-600 dark:text-zinc-300 mb-1.5">
                  {t.categories.color}
                </label>
                <div className="flex flex-wrap gap-2">
                  {CATEGORY_COLORS.map((hex) => (
                    <button
                      key={hex}
                      type="button"
                      onClick={() => setColor(hex)}
                      className={`h-7 w-7 rounded-md transition-transform ${
                        color === hex
                          ? 'ring-2 ring-offset-2 ring-[#8B5CF6] dark:ring-offset-[#141418] scale-105'
                          : ''
                      }`}
                      style={{ backgroundColor: hex }}
                      aria-label={hex}
                    />
                  ))}
                </div>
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
        title={t.categories.confirmDeleteTitle}
        body={t.categories.confirmDeleteBody}
        onCancel={() => setDeleteTarget(null)}
        onConfirm={() => {
          if (deleteTarget) deleteCategory(deleteTarget.id);
          setDeleteTarget(null);
        }}
      />
    </div>
  );
};
