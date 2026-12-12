import { SmtpEncryptionMode, SmtpSettingsDto } from '../types/subvault';

export interface SmtpFormState {
  configured: boolean;
  isEnabled: boolean;
  host: string;
  port: string;
  encryption: SmtpEncryptionMode;
  username: string;
  password: string;
  hasSavedPassword: boolean;
  senderName: string;
  senderEmail: string;
}

export const DEFAULT_SMTP_SENDER_NAME = 'SubVault Alerts';
export const DEFAULT_SMTP_PORT = '587';

export function createDefaultSmtpFormState(): SmtpFormState {
  return {
    configured: false,
    isEnabled: true,
    host: '',
    port: DEFAULT_SMTP_PORT,
    encryption: 'starttls',
    username: '',
    password: '',
    hasSavedPassword: false,
    senderName: DEFAULT_SMTP_SENDER_NAME,
    senderEmail: '',
  };
}

export function smtpFormStateFromDto(dto: SmtpSettingsDto): SmtpFormState {
  if (!dto.configured) {
    return createDefaultSmtpFormState();
  }

  return {
    configured: true,
    isEnabled: dto.isEnabled,
    host: dto.host || '',
    port: String(dto.port || 587),
    encryption: dto.encryption || 'starttls',
    username: dto.username || '',
    password: '',
    hasSavedPassword: Boolean(dto.hasPassword),
    senderName: dto.senderName || DEFAULT_SMTP_SENDER_NAME,
    senderEmail: dto.senderEmail || '',
  };
}

export function isSmtpOperationCurrent(params: {
  targetWorkspaceId: string | null | undefined;
  activeWorkspaceId: string | null | undefined;
  requestSeq: number;
  currentSeq: number;
}): boolean {
  return (
    Boolean(params.targetWorkspaceId) &&
    params.targetWorkspaceId === params.activeWorkspaceId &&
    params.requestSeq === params.currentSeq
  );
}

export interface SmtpActionRunContext<TRes extends { stale?: boolean }> {
  targetWorkspaceId: string | null | undefined;
  canManageSmtp: boolean;
  isLoading: boolean;
  isAnyActionRunning: boolean;
  busyRef: { current: boolean };
  seqRef: { current: number };
  getActiveWorkspaceId: () => string | null | undefined;
  isMounted: () => boolean;
  setActionLoading: (loading: boolean) => void;
  run: (workspaceId: string) => Promise<TRes>;
  onResult: (res: TRes) => void;
  onUnexpectedError?: (err: unknown) => void;
}

export type SmtpActionRunOutcome =
  | { started: false }
  | { started: true; stale: boolean };

export async function executeGuardedSmtpAction<TRes extends { stale?: boolean }>(
  ctx: SmtpActionRunContext<TRes>
): Promise<SmtpActionRunOutcome> {
  if (
    !ctx.targetWorkspaceId ||
    !ctx.canManageSmtp ||
    ctx.isLoading ||
    ctx.isAnyActionRunning ||
    ctx.busyRef.current
  ) {
    return { started: false };
  }

  const targetWorkspaceId = ctx.targetWorkspaceId;
  const actionSeq = ++ctx.seqRef.current;
  ctx.busyRef.current = true;
  ctx.setActionLoading(true);

  try {
    const res = await ctx.run(targetWorkspaceId);
    const stillCurrent =
      ctx.isMounted() &&
      !res.stale &&
      isSmtpOperationCurrent({
        targetWorkspaceId,
        activeWorkspaceId: ctx.getActiveWorkspaceId(),
        requestSeq: actionSeq,
        currentSeq: ctx.seqRef.current,
      });

    if (!stillCurrent) {
      return { started: true, stale: true };
    }

    ctx.onResult(res);
    return { started: true, stale: false };
  } catch (err) {
    const stillCurrent =
      ctx.isMounted() &&
      isSmtpOperationCurrent({
        targetWorkspaceId,
        activeWorkspaceId: ctx.getActiveWorkspaceId(),
        requestSeq: actionSeq,
        currentSeq: ctx.seqRef.current,
      });

    if (stillCurrent && ctx.onUnexpectedError) {
      ctx.onUnexpectedError(err);
    }
    return { started: true, stale: !stillCurrent };
  } finally {
    const stillOwnsAction =
      ctx.getActiveWorkspaceId() === targetWorkspaceId &&
      ctx.seqRef.current === actionSeq;

    if (stillOwnsAction) {
      ctx.busyRef.current = false;
      if (ctx.isMounted()) {
        ctx.setActionLoading(false);
      }
    }
  }
}

