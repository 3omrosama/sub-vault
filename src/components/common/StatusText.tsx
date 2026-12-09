import React from 'react';
import { AlertCircle, CheckCircle2, Clock, XCircle } from 'lucide-react';
import { useSubVault } from '../../context/SubVaultContext';
import { SubscriptionStatus } from '../../types/subvault';

/**
 * Unboxed semantic status readout — avoids candy pill clutter while pairing
 * clear icon + label + accessible semantic hue.
 */
export const StatusLabel: React.FC<{ status: SubscriptionStatus }> = ({ status }) => {
  const { t } = useSubVault();

  const config: Record<
    SubscriptionStatus,
    { textClass: string; Icon: React.ComponentType<{ className?: string }> }
  > = {
    Active: {
      textClass: 'text-emerald-600 dark:text-emerald-400',
      Icon: CheckCircle2,
    },
    Pending: {
      textClass: 'text-amber-600 dark:text-amber-400',
      Icon: Clock,
    },
    Expired: {
      textClass: 'text-red-600 dark:text-red-400',
      Icon: AlertCircle,
    },
    Cancelled: {
      textClass: 'text-zinc-500 dark:text-zinc-400',
      Icon: XCircle,
    },
  };

  const { textClass, Icon } = config[status];

  return (
    <span className={`inline-flex items-center gap-1.5 text-xs font-medium whitespace-nowrap ${textClass}`}>
      <Icon className="h-3.5 w-3.5 shrink-0" />
      <span>{t.statuses[status]}</span>
    </span>
  );
};

export const RenewalCountdownText: React.FC<{ daysRemaining: number; status: SubscriptionStatus }> = ({
  daysRemaining,
  status,
}) => {
  const { t } = useSubVault();

  if (status === 'Cancelled') {
    return <span className="text-xs text-zinc-400 dark:text-zinc-500">—</span>;
  }

  if (daysRemaining < 0) {
    return (
      <span className="text-xs font-medium text-red-600 dark:text-red-400 tabular-nums whitespace-nowrap">
        {t.dashboard.overdueBy} {Math.abs(daysRemaining)} {t.dashboard.days}
      </span>
    );
  }

  if (daysRemaining === 0) {
    return (
      <span className="text-xs font-semibold text-amber-600 dark:text-amber-400 whitespace-nowrap">
        {t.dashboard.dueToday}
      </span>
    );
  }

  const urgencyClass =
    daysRemaining <= 7
      ? 'text-amber-600 dark:text-amber-400 font-medium'
      : 'text-zinc-500 dark:text-zinc-400';

  return (
    <span className={`text-xs tabular-nums whitespace-nowrap ${urgencyClass}`}>
      {daysRemaining} {t.dashboard.daysLeft}
    </span>
  );
};
