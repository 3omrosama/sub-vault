import React, { useCallback, useEffect, useState } from 'react';
import {
  AlertCircle,
  Ban,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Copy,
  Globe,
  KeyRound,
  Link2,
  Loader2,
  Mail,
  Pencil,
  Plus,
  RotateCcw,
  Search,
  Shield,
  ShieldCheck,
  Trash2,
  UserCheck,
  UserPlus,
  Users,
  UserX,
  X,
} from 'lucide-react';
import { useSubVault } from '../../context/SubVaultContext';
import { subVaultRepository } from '../../services/storageRepository';
import {
  AdminInvitationDto,
  AdminSystemSettingsDto,
  AdminUserDto,
  AdminWorkspaceOptionDto,
  InvitableWorkspaceRole,
  InvitationLifecycleStatus,
  PaginationMeta,
  PlatformRole,
  WorkspaceRole,
} from '../../types/subvault';
import { ConfirmDialog } from '../common/ConfirmDialog';

const WORKSPACE_ROLE_OPTIONS: { value: InvitableWorkspaceRole; label: string; labelAr: string }[] = [
  { value: 'admin', label: 'Admin', labelAr: 'مشرف مساحة' },
  { value: 'editor', label: 'Editor', labelAr: 'محرر' },
  { value: 'finance', label: 'Finance', labelAr: 'مالية' },
  { value: 'member', label: 'Member', labelAr: 'عضو' },
  { value: 'viewer', label: 'Viewer', labelAr: 'مشاهد' },
];

const ALL_WORKSPACE_ROLE_OPTIONS: { value: WorkspaceRole; label: string; labelAr: string }[] = [
  { value: 'owner', label: 'Owner', labelAr: 'مالك' },
  ...WORKSPACE_ROLE_OPTIONS,
];

const WORKSPACE_ROLE_SUMMARY: Record<WorkspaceRole, string> = {
  owner: 'Full control over workspace, members, billing, secrets, KEK rotation, and deletion',
  admin: 'Manage workspace members, settings, catalog, subscriptions, finance, and notifications',
  editor: 'Standard operational permissions (same 8 permissions as Member under baseline policy)',
  finance: 'View subscriptions and manage financial records and reports',
  member: 'Create and update subscriptions, assets, and catalog entries',
  viewer: 'Read-only access to workspace subscriptions and reports',
};

function formatShortDate(iso: string | null, lang: 'en' | 'ar'): string {
  if (!iso) return lang === 'ar' ? 'أبدًا' : 'Never';
  try {
    return new Date(iso).toLocaleDateString(lang === 'ar' ? 'ar' : 'en-US', {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
    });
  } catch {
    return iso.slice(0, 10);
  }
}

export const UsersManagementSection: React.FC = () => {
  const { db, authUser, refreshSystemStatus } = useSubVault();
  const lang = db.settings.language;

  // System settings (Public Registration toggle)
  const [sysSettings, setSysSettings] = useState<AdminSystemSettingsDto | null>(null);
  const [sysLoading, setSysLoading] = useState(true);
  const [sysSaving, setSysSaving] = useState(false);
  const [confirmRegToggle, setConfirmRegToggle] = useState<boolean | null>(null);

  // Users directory state
  const [usersList, setUsersList] = useState<AdminUserDto[]>([]);
  const [usersPagination, setUsersPagination] = useState<PaginationMeta>({
    page: 1,
    pageSize: 10,
    total: 0,
    totalPages: 1,
  });
  const [usersLoading, setUsersLoading] = useState(true);
  const [userSearch, setUserSearch] = useState('');
  const [userRoleFilter, setUserRoleFilter] = useState<'all' | PlatformRole>('all');
  const [userStatusFilter, setUserStatusFilter] = useState<'all' | 'active' | 'inactive'>('all');
  const [userPage, setUserPage] = useState(1);

  // Invitations state
  const [invitations, setInvitations] = useState<AdminInvitationDto[]>([]);
  const [invitesPagination, setInvitesPagination] = useState<PaginationMeta>({
    page: 1,
    pageSize: 10,
    total: 0,
    totalPages: 1,
  });
  const [invitesLoading, setInvitesLoading] = useState(true);
  const [inviteSearch, setInviteSearch] = useState('');
  const [inviteStatusFilter, setInviteStatusFilter] = useState<'all' | InvitationLifecycleStatus>('all');
  const [invitePage, setInvitePage] = useState(1);
  const [workspaceOptions, setWorkspaceOptions] = useState<AdminWorkspaceOptionDto[]>([]);
  const [rolePermissionsMatrix, setRolePermissionsMatrix] = useState<
    Record<WorkspaceRole, string[]> | null
  >(null);

  // Feedback banner
  const [banner, setBanner] = useState<{ type: 'success' | 'error'; text: string } | null>(null);

  // Generated invite link banner
  const [generatedInvite, setGeneratedInvite] = useState<{
    email: string;
    url: string;
    emailDispatched: boolean;
    emailNotice: string | null;
  } | null>(null);
  const [copiedUrl, setCopiedUrl] = useState(false);

  // Create Invitation Modal
  const [inviteModalOpen, setInviteModalOpen] = useState(false);
  const [newInviteEmail, setNewInviteEmail] = useState('');
  const [newInvitePlatformRole, setNewInvitePlatformRole] = useState<PlatformRole>('user');
  const [newInviteWorkspaceId, setNewInviteWorkspaceId] = useState('');
  const [newInviteWorkspaceRole, setNewInviteWorkspaceRole] =
    useState<InvitableWorkspaceRole>('member');
  const [newInviteExpiryDays, setNewInviteExpiryDays] = useState('7');
  const [inviteSubmitting, setInviteSubmitting] = useState(false);
  const [inviteModalError, setInviteModalError] = useState('');

  // Edit User Modal (profile + platform role + workspace roles + role-derived permission inspection)
  const [editingUser, setEditingUser] = useState<AdminUserDto | null>(null);
  const [editFullName, setEditFullName] = useState('');
  const [editPlatformRole, setEditPlatformRole] = useState<PlatformRole>('user');
  const [editMemberships, setEditMemberships] = useState<Record<string, WorkspaceRole>>({});
  const [removedWorkspaceIds, setRemovedWorkspaceIds] = useState<Set<string>>(new Set());
  const [expandedPermissionWsId, setExpandedPermissionWsId] = useState<string | null>(null);
  const [addWorkspaceId, setAddWorkspaceId] = useState('');
  const [addWorkspaceRole, setAddWorkspaceRole] = useState<WorkspaceRole>('member');
  const [editSaving, setEditSaving] = useState(false);
  const [editModalError, setEditModalError] = useState('');

  // Confirmation dialogs
  const [confirmDeactivateUser, setConfirmDeactivateUser] = useState<AdminUserDto | null>(null);
  const [confirmRevokeInvite, setConfirmRevokeInvite] = useState<AdminInvitationDto | null>(null);
  const [confirmPrivilegeChange, setConfirmPrivilegeChange] = useState<{
    title: string;
    body: string;
  } | null>(null);

  const showBanner = (type: 'success' | 'error', text: string) => {
    setBanner({ type, text });
  };

  const loadSystemSettings = useCallback(async () => {
    setSysLoading(true);
    try {
      const data = await subVaultRepository.getAdminSystemSettings();
      setSysSettings(data);
    } catch (err) {
      showBanner('error', err instanceof Error ? err.message : 'Failed to load system settings.');
    } finally {
      setSysLoading(false);
    }
  }, []);

  const loadWorkspaces = useCallback(async () => {
    try {
      const res = await subVaultRepository.listAdminWorkspacesWithRbac();
      setWorkspaceOptions(res.items);
      setRolePermissionsMatrix(res.rolePermissions);
    } catch {
      // Non-critical lookup
    }
  }, []);

  const loadUsers = useCallback(async () => {
    setUsersLoading(true);
    try {
      const res = await subVaultRepository.listAdminUsers({
        q: userSearch,
        role: userRoleFilter,
        status: userStatusFilter,
        page: userPage,
        pageSize: 10,
      });
      setUsersList(res.items);
      setUsersPagination(res.pagination);
    } catch (err) {
      showBanner('error', err instanceof Error ? err.message : 'Failed to load users.');
    } finally {
      setUsersLoading(false);
    }
  }, [userSearch, userRoleFilter, userStatusFilter, userPage]);

  const loadInvitations = useCallback(async () => {
    setInvitesLoading(true);
    try {
      const res = await subVaultRepository.listAdminInvitations({
        q: inviteSearch,
        status: inviteStatusFilter,
        page: invitePage,
        pageSize: 10,
      });
      setInvitations(res.items);
      setInvitesPagination(res.pagination);
    } catch (err) {
      showBanner('error', err instanceof Error ? err.message : 'Failed to load invitations.');
    } finally {
      setInvitesLoading(false);
    }
  }, [inviteSearch, inviteStatusFilter, invitePage]);

  useEffect(() => {
    void loadSystemSettings();
    void loadWorkspaces();
  }, [loadSystemSettings, loadWorkspaces]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      void loadUsers();
    }, 180);
    return () => window.clearTimeout(timer);
  }, [loadUsers]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      void loadInvitations();
    }, 180);
    return () => window.clearTimeout(timer);
  }, [loadInvitations]);

  const handleConfirmRegistrationToggle = async () => {
    if (confirmRegToggle === null) return;
    const nextValue = confirmRegToggle;
    setConfirmRegToggle(null);
    setSysSaving(true);
    try {
      const updated = await subVaultRepository.updateAdminSystemSettings({
        publicRegistrationEnabled: nextValue,
      });
      setSysSettings(updated);
      await refreshSystemStatus();
      showBanner(
        'success',
        nextValue
          ? lang === 'ar'
            ? 'تم تفعيل التسجيل العام بنجاح.'
            : 'Public registration has been enabled.'
          : lang === 'ar'
            ? 'تم تعطيل التسجيل العام (الدعوات فقط).'
            : 'Public registration has been disabled (invitation-only).'
      );
    } catch (err) {
      showBanner('error', err instanceof Error ? err.message : 'Failed to update registration setting.');
    } finally {
      setSysSaving(false);
    }
  };

  const openEditUser = (u: AdminUserDto) => {
    const initialMemberships: Record<string, WorkspaceRole> = {};
    for (const ws of u.workspaces) {
      initialMemberships[ws.workspaceId] = ws.role;
    }
    setEditingUser(u);
    setEditFullName(u.fullName);
    setEditPlatformRole(u.platformRole);
    setEditMemberships(initialMemberships);
    setRemovedWorkspaceIds(new Set());
    setExpandedPermissionWsId(null);
    setAddWorkspaceId('');
    setAddWorkspaceRole('member');
    setEditModalError('');
    setConfirmPrivilegeChange(null);
  };

  const buildEditUserPayload = () => {
    if (!editingUser) return null;
    const origMap = new Map(editingUser.workspaces.map((w) => [w.workspaceId, w.role]));
    const workspaceMemberships: Array<{ workspaceId: string; role: WorkspaceRole }> = [];
    const removeIds: string[] = [];

    for (const wsId of removedWorkspaceIds) {
      if (origMap.has(wsId)) {
        removeIds.push(wsId);
      }
    }

    for (const [wsId, role] of Object.entries(editMemberships)) {
      if (removedWorkspaceIds.has(wsId)) continue;
      const prevRole = origMap.get(wsId);
      if (!prevRole || prevRole !== role) {
        workspaceMemberships.push({ workspaceId: wsId, role });
      }
    }

    const payload: {
      fullName?: string;
      platformRole?: PlatformRole;
      workspaceMemberships?: Array<{ workspaceId: string; role: WorkspaceRole }>;
      removeWorkspaceIds?: string[];
    } = {};

    if (editFullName.trim() !== editingUser.fullName) {
      payload.fullName = editFullName.trim();
    }
    if (editPlatformRole !== editingUser.platformRole) {
      payload.platformRole = editPlatformRole;
    }
    if (workspaceMemberships.length > 0) {
      payload.workspaceMemberships = workspaceMemberships;
    }
    if (removeIds.length > 0) {
      payload.removeWorkspaceIds = removeIds;
    }

    return payload;
  };

  const commitEditUser = async () => {
    if (!editingUser) return;
    const payload = buildEditUserPayload();
    if (!payload || Object.keys(payload).length === 0) {
      setEditingUser(null);
      setConfirmPrivilegeChange(null);
      return;
    }

    setEditSaving(true);
    setEditModalError('');
    try {
      await subVaultRepository.updateAdminUser(editingUser.id, payload);
      setEditingUser(null);
      setConfirmPrivilegeChange(null);
      await loadUsers();
      showBanner(
        'success',
        lang === 'ar'
          ? 'تم تحديث بيانات المستخدم وصلاحيات المساحات بنجاح.'
          : 'User account and workspace access updated successfully.'
      );
    } catch (err) {
      setConfirmPrivilegeChange(null);
      setEditModalError(err instanceof Error ? err.message : 'Failed to update user.');
    } finally {
      setEditSaving(false);
    }
  };

  const handleEditUserSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingUser) return;
    if (editFullName.trim().length < 2) {
      setEditModalError(
        lang === 'ar' ? 'الاسم الكامل قصير جدًا.' : 'Full name must be at least 2 characters.'
      );
      return;
    }

    const isDemotingSuperAdmin =
      editingUser.platformRole === 'super_admin' && editPlatformRole === 'user';
    const ownerImpactNames = editingUser.workspaces
      .filter((ws) => {
        if (ws.role !== 'owner') return false;
        if (removedWorkspaceIds.has(ws.workspaceId)) return true;
        return editMemberships[ws.workspaceId] !== 'owner';
      })
      .map((ws) => ws.workspaceName);

    if (isDemotingSuperAdmin || ownerImpactNames.length > 0) {
      const title = isDemotingSuperAdmin
        ? lang === 'ar'
          ? 'تأكيد خفض الصلاحيات الحساسة'
          : 'Confirm Privilege Downgrade'
        : lang === 'ar'
          ? 'تأكيد تعديل ملكية مساحة العمل'
          : 'Confirm Workspace Owner Change';

      const parts: string[] = [];
      if (isDemotingSuperAdmin) {
        parts.push(
          lang === 'ar'
            ? `سيتم إزالة صلاحيات المشرف العام من ${editingUser.email}.`
            : `${editingUser.email} will lose platform-wide Super Administrator privileges.`
        );
      }
      if (ownerImpactNames.length > 0) {
        parts.push(
          lang === 'ar'
            ? `سيتم تغيير أو إزالة دور المالك في: ${ownerImpactNames.join('، ')}.`
            : `Workspace owner access will be removed or downgraded for: ${ownerImpactNames.join(', ')}.`
        );
      }

      setConfirmPrivilegeChange({
        title,
        body: parts.join(' '),
      });
      return;
    }

    await commitEditUser();
  };

  const handleStageAddWorkspace = () => {
    if (!addWorkspaceId) return;
    setEditMemberships((prev) => ({
      ...prev,
      [addWorkspaceId]: addWorkspaceRole,
    }));
    setRemovedWorkspaceIds((prev) => {
      const next = new Set(prev);
      next.delete(addWorkspaceId);
      return next;
    });
    setAddWorkspaceId('');
    setAddWorkspaceRole('member');
  };

  const handleStageRemoveWorkspace = (workspaceId: string) => {
    setRemovedWorkspaceIds((prev) => {
      const next = new Set(prev);
      next.add(workspaceId);
      return next;
    });
    if (editingUser && !editingUser.workspaces.some((w) => w.workspaceId === workspaceId)) {
      setEditMemberships((prev) => {
        const copy = { ...prev };
        delete copy[workspaceId];
        return copy;
      });
      setRemovedWorkspaceIds((prev) => {
        const next = new Set(prev);
        next.delete(workspaceId);
        return next;
      });
    }
  };

  const handleUndoRemoveWorkspace = (workspaceId: string) => {
    setRemovedWorkspaceIds((prev) => {
      const next = new Set(prev);
      next.delete(workspaceId);
      return next;
    });
  };

  const handleToggleUserStatus = async (target: AdminUserDto) => {
    if (target.isActive) {
      setConfirmDeactivateUser(target);
      return;
    }
    try {
      await subVaultRepository.updateAdminUser(target.id, { isActive: true });
      await loadUsers();
      showBanner(
        'success',
        lang === 'ar'
          ? `تم إعادة تفعيل حساب ${target.email}.`
          : `Reactivated ${target.email}.`
      );
    } catch (err) {
      showBanner('error', err instanceof Error ? err.message : 'Failed to activate user.');
    }
  };

  const confirmDeactivateAction = async () => {
    if (!confirmDeactivateUser) return;
    const target = confirmDeactivateUser;
    setConfirmDeactivateUser(null);
    try {
      const res = await subVaultRepository.updateAdminUser(target.id, { isActive: false });
      await loadUsers();
      showBanner(
        'success',
        lang === 'ar'
          ? `تم تعطيل حساب ${target.email} وإلغاء ${res.revokedSessionsCount} جلسة نشطة.`
          : `Deactivated ${target.email} and revoked ${res.revokedSessionsCount} active session(s).`
      );
    } catch (err) {
      showBanner('error', err instanceof Error ? err.message : 'Failed to deactivate user.');
    }
  };

  const handleCreateInvitation = async (e: React.FormEvent) => {
    e.preventDefault();
    setInviteModalError('');
    setInviteSubmitting(true);
    try {
      const res = await subVaultRepository.createAdminInvitation({
        email: newInviteEmail.trim(),
        platformRole: newInvitePlatformRole,
        workspaceId: newInviteWorkspaceId || null,
        workspaceRole: newInviteWorkspaceId ? newInviteWorkspaceRole : null,
        expiresInDays: Number.parseInt(newInviteExpiryDays, 10) || 7,
      });
      setGeneratedInvite({
        email: res.invitation.email,
        url: res.inviteUrl,
        emailDispatched: res.emailDispatched,
        emailNotice: res.emailNotice,
      });
      setCopiedUrl(false);
      setInviteModalOpen(false);
      setNewInviteEmail('');
      setNewInvitePlatformRole('user');
      setNewInviteWorkspaceId('');
      setNewInviteWorkspaceRole('member');
      setNewInviteExpiryDays('7');
      await loadInvitations();
      showBanner(
        'success',
        res.emailDispatched
          ? lang === 'ar'
            ? `تم إرسال دعوة إلى ${res.invitation.email} عبر البريد.`
            : `Invitation sent to ${res.invitation.email}.`
          : lang === 'ar'
            ? `تم إنشاء رابط الدعوة لـ ${res.invitation.email}.`
            : `Invitation link generated for ${res.invitation.email}.`
      );
    } catch (err) {
      setInviteModalError(err instanceof Error ? err.message : 'Failed to generate invitation.');
    } finally {
      setInviteSubmitting(false);
    }
  };

  const handleConfirmRevokeInvite = async () => {
    if (!confirmRevokeInvite) return;
    const target = confirmRevokeInvite;
    setConfirmRevokeInvite(null);
    try {
      await subVaultRepository.revokeAdminInvitation(target.id);
      await loadInvitations();
      showBanner(
        'success',
        lang === 'ar'
          ? `تم إلغاء الدعوة المرسلة إلى ${target.email}.`
          : `Revoked invitation for ${target.email}.`
      );
    } catch (err) {
      showBanner('error', err instanceof Error ? err.message : 'Failed to revoke invitation.');
    }
  };

  const handleCopyInviteUrl = async (url: string) => {
    try {
      await navigator.clipboard.writeText(url);
      setCopiedUrl(true);
      setTimeout(() => setCopiedUrl(false), 2500);
    } catch {
      // Clipboard fallback ignored
    }
  };

  const inputClass =
    'w-full rounded-xl border border-zinc-200 dark:border-white/10 bg-zinc-50 dark:bg-[#1B1B21] px-3 py-2 text-xs text-zinc-900 dark:text-white focus:border-[#8B5CF6] focus:outline-none';

  return (
    <div className="space-y-6">
      {banner && (
        <div
          className={`flex items-center justify-between gap-3 rounded-xl border px-4 py-3 text-xs ${
            banner.type === 'success'
              ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300'
              : 'border-red-500/30 bg-red-500/10 text-red-600 dark:text-red-400'
          }`}
        >
          <div className="flex items-center gap-2 min-w-0">
            {banner.type === 'success' ? (
              <CheckCircle2 className="h-4 w-4 shrink-0" />
            ) : (
              <AlertCircle className="h-4 w-4 shrink-0" />
            )}
            <span>{banner.text}</span>
          </div>
          <button
            type="button"
            onClick={() => setBanner(null)}
            className="rounded p-1 hover:bg-black/5 dark:hover:bg-white/5 shrink-0"
            aria-label="Close message"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {/* Card 1: Public Registration Control */}
      <section className="rounded-2xl border border-zinc-200 dark:border-white/[0.08] bg-white dark:bg-[#141418] p-6">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div className="flex items-start gap-3">
            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-[#8B5CF6]/15 text-[#8B5CF6]">
              <Globe className="h-4.5 w-4.5" />
            </div>
            <div>
              <h3 className="text-base font-semibold text-zinc-900 dark:text-white">
                {lang === 'ar' ? 'التحكم في التسجيل العام' : 'Public Registration Control'}
              </h3>
              <p className="mt-0.5 text-xs leading-relaxed text-zinc-500 dark:text-zinc-400">
                {lang === 'ar'
                  ? 'التسجيل العام معطّل افتراضيًا للأمان. عند التعطيل، يمكن إنشاء الحسابات فقط عبر روابط الدعوة.'
                  : 'Disabled by default. When turned off, new accounts can only be created via administrator invitations.'}
              </p>
              {sysSettings && (
                <p className="mt-1.5 text-[11px] text-zinc-400 dark:text-zinc-500">
                  {sysSettings.smtpConfigured
                    ? lang === 'ar'
                      ? 'بريد النظام (System SMTP) مُعدّ لإرسال الدعوات تلقائيًا.'
                      : 'System SMTP is configured — invitation emails are dispatched automatically.'
                    : lang === 'ar'
                      ? 'بريد النظام غير مُعدّ — سيتم إنشاء روابط دعوة قابلة للنسخ والمشاركة يدويًا.'
                      : 'System SMTP is not configured — generated invitations provide copyable onboarding links.'}
                </p>
              )}
            </div>
          </div>

          <div className="flex items-center gap-3 self-start sm:self-center shrink-0">
            {sysLoading ? (
              <Loader2 className="h-4 w-4 animate-spin text-[#8B5CF6]" />
            ) : (
              <>
                <span className="text-xs font-medium text-zinc-600 dark:text-zinc-300">
                  {sysSettings?.publicRegistrationEnabled
                    ? lang === 'ar'
                      ? 'مفعّل'
                      : 'Enabled'
                    : lang === 'ar'
                      ? 'معطّل (دعوات فقط)'
                      : 'Disabled'}
                </span>
                <button
                  type="button"
                  role="switch"
                  aria-checked={Boolean(sysSettings?.publicRegistrationEnabled)}
                  disabled={sysSaving}
                  onClick={() =>
                    setConfirmRegToggle(!(sysSettings?.publicRegistrationEnabled ?? false))
                  }
                  className={`relative inline-flex h-6 w-11 shrink-0 cursor-pointer items-center rounded-full transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#8B5CF6] disabled:opacity-60 ${
                    sysSettings?.publicRegistrationEnabled
                      ? 'bg-[#7C3AED]'
                      : 'bg-zinc-300 dark:bg-zinc-700'
                  }`}
                >
                  <span
                    className={`inline-block h-4 w-4 transform rounded-full bg-white shadow transition-transform ${
                      sysSettings?.publicRegistrationEnabled
                        ? 'translate-x-6 rtl:-translate-x-6'
                        : 'translate-x-1 rtl:-translate-x-1'
                    }`}
                  />
                </button>
              </>
            )}
          </div>
        </div>
      </section>

      {/* Card 2: Users Directory */}
      <section className="rounded-2xl border border-zinc-200 dark:border-white/[0.08] bg-white dark:bg-[#141418] p-6 space-y-5">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-[#8B5CF6]/15 text-[#8B5CF6]">
              <Users className="h-4.5 w-4.5" />
            </div>
            <div>
              <h3 className="text-base font-semibold text-zinc-900 dark:text-white">
                {lang === 'ar' ? 'إدارة المستخدمين' : 'Users Directory'}
              </h3>
              <p className="text-xs text-zinc-500 dark:text-zinc-400 tabular-nums">
                {lang === 'ar'
                  ? `${usersPagination.total} مستخدم مسجل في النظام`
                  : `${usersPagination.total} total user account${usersPagination.total === 1 ? '' : 's'}`}
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={() => {
              setInviteModalError('');
              setInviteModalOpen(true);
            }}
            className="inline-flex h-9 items-center justify-center gap-1.5 rounded-xl bg-[#7C3AED] px-4 text-xs font-semibold text-white hover:bg-[#6D28D9] transition-colors whitespace-nowrap"
          >
            <UserPlus className="h-3.5 w-3.5" />
            <span>{lang === 'ar' ? 'دعوة مستخدم جديد' : 'Invite User'}</span>
          </button>
        </div>

        {/* Search & Filters */}
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-12">
          <div className="relative sm:col-span-6">
            <Search className="pointer-events-none absolute start-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-zinc-400" />
            <input
              type="text"
              value={userSearch}
              onChange={(e) => {
                setUserSearch(e.target.value);
                setUserPage(1);
              }}
              placeholder={
                lang === 'ar' ? 'ابحث بالاسم أو البريد الإلكتروني...' : 'Search by name or email...'
              }
              className={`${inputClass} ps-9`}
            />
          </div>

          <div className="sm:col-span-3">
            <select
              value={userRoleFilter}
              onChange={(e) => {
                setUserRoleFilter(e.target.value as 'all' | PlatformRole);
                setUserPage(1);
              }}
              className={inputClass}
              aria-label="Filter by role"
            >
              <option value="all">{lang === 'ar' ? 'كل الأدوار' : 'All Roles'}</option>
              <option value="super_admin">
                {lang === 'ar' ? 'مشرف عام (Super Admin)' : 'Super Admin'}
              </option>
              <option value="user">{lang === 'ar' ? 'مستخدم قياسي' : 'Standard User'}</option>
            </select>
          </div>

          <div className="sm:col-span-3">
            <select
              value={userStatusFilter}
              onChange={(e) => {
                setUserStatusFilter(e.target.value as 'all' | 'active' | 'inactive');
                setUserPage(1);
              }}
              className={inputClass}
              aria-label="Filter by status"
            >
              <option value="all">{lang === 'ar' ? 'كل الحالات' : 'All Statuses'}</option>
              <option value="active">{lang === 'ar' ? 'نشط' : 'Active'}</option>
              <option value="inactive">{lang === 'ar' ? 'معطّل' : 'Inactive'}</option>
            </select>
          </div>
        </div>

        {/* Users Table */}
        <div className="overflow-x-auto -mx-6 px-6">
          {usersLoading ? (
            <div className="flex items-center justify-center py-10 text-xs text-zinc-500 gap-2">
              <Loader2 className="h-4 w-4 animate-spin text-[#8B5CF6]" />
              <span>{lang === 'ar' ? 'جارٍ تحميل المستخدمين...' : 'Loading users...'}</span>
            </div>
          ) : usersList.length === 0 ? (
            <div className="py-10 text-center text-xs text-zinc-500 dark:text-zinc-400">
              {lang === 'ar'
                ? 'لا يوجد مستخدمون مطابقون لخيارات البحث.'
                : 'No user accounts match the current filters.'}
            </div>
          ) : (
            <table className="w-full min-w-[680px] text-start text-xs">
              <thead>
                <tr className="border-b border-zinc-200 dark:border-white/[0.07] text-[11px] font-semibold text-zinc-500 dark:text-zinc-400">
                  <th className="py-2.5 pe-4 text-start">{lang === 'ar' ? 'المستخدم' : 'User'}</th>
                  <th className="py-2.5 px-3 text-start">{lang === 'ar' ? 'الدور' : 'Role'}</th>
                  <th className="py-2.5 px-3 text-start">{lang === 'ar' ? 'الحالة' : 'Status'}</th>
                  <th className="py-2.5 px-3 text-start">{lang === 'ar' ? 'تاريخ الإنشاء' : 'Created'}</th>
                  <th className="py-2.5 px-3 text-start">{lang === 'ar' ? 'آخر دخول' : 'Last Login'}</th>
                  <th className="py-2.5 ps-3 text-end">{lang === 'ar' ? 'إجراءات' : 'Actions'}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-zinc-100 dark:divide-white/[0.05]">
                {usersList.map((u) => {
                  const isSelf = u.id === authUser?.id;
                  return (
                    <tr key={u.id} className="hover:bg-zinc-50/70 dark:hover:bg-white/[0.02]">
                      <td className="py-3 pe-4">
                        <div className="font-medium text-zinc-900 dark:text-white">
                          {u.fullName}
                          {isSelf && (
                            <span className="ms-1.5 text-[11px] font-normal text-zinc-400">
                              ({lang === 'ar' ? 'أنت' : 'You'})
                            </span>
                          )}
                        </div>
                        <div className="font-mono text-[11px] text-zinc-500 dark:text-zinc-400">
                          {u.email}
                        </div>
                      </td>

                      <td className="py-3 px-3">
                        <div className="inline-flex items-center gap-1.5 font-medium text-zinc-800 dark:text-zinc-200">
                          {u.platformRole === 'super_admin' ? (
                            <ShieldCheck className="h-3.5 w-3.5 text-[#8B5CF6]" />
                          ) : (
                            <Shield className="h-3.5 w-3.5 text-zinc-400" />
                          )}
                          <span>
                            {u.platformRole === 'super_admin'
                              ? lang === 'ar'
                                ? 'مشرف عام'
                                : 'Super Admin'
                              : lang === 'ar'
                                ? 'مستخدم'
                                : 'User'}
                          </span>
                        </div>
                        {u.workspaces.length > 0 && (
                          <div className="mt-0.5 text-[11px] text-zinc-400 truncate max-w-[180px]">
                            {u.workspaces
                              .slice(0, 2)
                              .map((w) => `${w.workspaceName} (${w.role})`)
                              .join(', ')}
                            {u.workspaces.length > 2 ? ` +${u.workspaces.length - 2}` : ''}
                          </div>
                        )}
                      </td>

                      <td className="py-3 px-3">
                        <span className="inline-flex items-center gap-1.5 font-medium">
                          <span
                            className={`h-1.5 w-1.5 rounded-full ${
                              u.isActive ? 'bg-emerald-500' : 'bg-zinc-400 dark:bg-zinc-600'
                            }`}
                          />
                          <span
                            className={
                              u.isActive
                                ? 'text-emerald-600 dark:text-emerald-400'
                                : 'text-zinc-500 dark:text-zinc-400'
                            }
                          >
                            {u.isActive
                              ? lang === 'ar'
                                ? 'نشط'
                                : 'Active'
                              : lang === 'ar'
                                ? 'معطّل'
                                : 'Inactive'}
                          </span>
                        </span>
                      </td>

                      <td className="py-3 px-3 font-mono tabular-nums text-zinc-500 dark:text-zinc-400 whitespace-nowrap">
                        {formatShortDate(u.createdAt, lang)}
                      </td>

                      <td className="py-3 px-3 font-mono tabular-nums text-zinc-500 dark:text-zinc-400 whitespace-nowrap">
                        {formatShortDate(u.lastLoginAt, lang)}
                      </td>

                      <td className="py-3 ps-3 text-end whitespace-nowrap">
                        <div className="inline-flex items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() => openEditUser(u)}
                            className="inline-flex h-7 items-center gap-1 rounded-lg border border-zinc-200 dark:border-white/10 px-2.5 text-[11px] font-medium text-zinc-700 dark:text-zinc-200 hover:border-[#8B5CF6]/50 transition-colors"
                          >
                            <Pencil className="h-3 w-3" />
                            <span>{lang === 'ar' ? 'تعديل' : 'Edit'}</span>
                          </button>

                          {!isSelf && (
                            <button
                              type="button"
                              onClick={() => void handleToggleUserStatus(u)}
                              className={`inline-flex h-7 items-center gap-1 rounded-lg border px-2.5 text-[11px] font-medium transition-colors ${
                                u.isActive
                                  ? 'border-red-500/25 text-red-600 dark:text-red-400 hover:bg-red-500/10'
                                  : 'border-emerald-500/25 text-emerald-600 dark:text-emerald-400 hover:bg-emerald-500/10'
                              }`}
                            >
                              {u.isActive ? (
                                <>
                                  <UserX className="h-3 w-3" />
                                  <span>{lang === 'ar' ? 'تعطيل' : 'Deactivate'}</span>
                                </>
                              ) : (
                                <>
                                  <UserCheck className="h-3 w-3" />
                                  <span>{lang === 'ar' ? 'تفعيل' : 'Activate'}</span>
                                </>
                              )}
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </div>

        {/* Users Pagination */}
        {usersPagination.totalPages > 1 && (
          <div className="flex items-center justify-between border-t border-zinc-100 dark:border-white/[0.06] pt-3 text-xs text-zinc-500 dark:text-zinc-400">
            <span className="font-mono tabular-nums">
              {lang === 'ar'
                ? `صفحة ${usersPagination.page} من ${usersPagination.totalPages}`
                : `Page ${usersPagination.page} of ${usersPagination.totalPages}`}
            </span>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                disabled={usersPagination.page <= 1}
                onClick={() => setUserPage((p) => Math.max(1, p - 1))}
                className="inline-flex h-8 items-center gap-1 rounded-lg border border-zinc-200 dark:border-white/10 px-2.5 disabled:opacity-40 hover:bg-zinc-100 dark:hover:bg-white/5"
              >
                <ChevronLeft className="h-3.5 w-3.5" />
                <span>{lang === 'ar' ? 'السابق' : 'Prev'}</span>
              </button>
              <button
                type="button"
                disabled={usersPagination.page >= usersPagination.totalPages}
                onClick={() => setUserPage((p) => Math.min(usersPagination.totalPages, p + 1))}
                className="inline-flex h-8 items-center gap-1 rounded-lg border border-zinc-200 dark:border-white/10 px-2.5 disabled:opacity-40 hover:bg-zinc-100 dark:hover:bg-white/5"
              >
                <span>{lang === 'ar' ? 'التالي' : 'Next'}</span>
                <ChevronRight className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>
        )}
      </section>

      {/* Card 3: Invitations Management */}
      <section className="rounded-2xl border border-zinc-200 dark:border-white/[0.08] bg-white dark:bg-[#141418] p-6 space-y-5">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-[#8B5CF6]/15 text-[#8B5CF6]">
              <Mail className="h-4.5 w-4.5" />
            </div>
            <div>
              <h3 className="text-base font-semibold text-zinc-900 dark:text-white">
                {lang === 'ar' ? 'دعوات الانضمام' : 'User Invitations'}
              </h3>
              <p className="text-xs text-zinc-500 dark:text-zinc-400">
                {lang === 'ar'
                  ? 'روابط دعوة آمنة لمرة واحدة ومحددة المدة لتسجيل المستخدمين بصلاحيات محددة مسبقًا.'
                  : 'Single-use, time-limited onboarding invitations with server-enforced roles.'}
              </p>
            </div>
          </div>
        </div>

        {/* One-time Copyable Invite Link Box */}
        {generatedInvite && (
          <div className="rounded-xl border border-[#8B5CF6]/35 bg-[#8B5CF6]/[0.06] p-4 space-y-2.5">
            <div className="flex items-start justify-between gap-2">
              <div className="flex items-center gap-2 text-xs font-semibold text-zinc-900 dark:text-white">
                <Link2 className="h-4 w-4 text-[#8B5CF6]" />
                <span>
                  {lang === 'ar'
                    ? `رابط الدعوة لـ ${generatedInvite.email}`
                    : `Invitation link for ${generatedInvite.email}`}
                </span>
              </div>
              <button
                type="button"
                onClick={() => setGeneratedInvite(null)}
                className="rounded p-1 text-zinc-400 hover:text-zinc-900 dark:hover:text-white"
                aria-label="Dismiss invitation link"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>

            {generatedInvite.emailNotice && (
              <p className="text-[11px] text-zinc-600 dark:text-zinc-300">
                {generatedInvite.emailNotice}
              </p>
            )}

            <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2">
              <input
                type="text"
                readOnly
                value={generatedInvite.url}
                onFocus={(e) => e.currentTarget.select()}
                className="flex-1 rounded-lg border border-zinc-200 dark:border-white/10 bg-white dark:bg-[#141418] px-3 py-2 font-mono text-[11px] text-zinc-800 dark:text-zinc-200 focus:outline-none"
              />
              <button
                type="button"
                onClick={() => void handleCopyInviteUrl(generatedInvite.url)}
                className="inline-flex h-9 items-center justify-center gap-1.5 rounded-lg bg-[#7C3AED] px-3.5 text-xs font-medium text-white hover:bg-[#6D28D9] whitespace-nowrap"
              >
                {copiedUrl ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
                <span>
                  {copiedUrl
                    ? lang === 'ar'
                      ? 'تم النسخ'
                      : 'Copied'
                    : lang === 'ar'
                      ? 'نسخ الرابط'
                      : 'Copy Link'}
                </span>
              </button>
            </div>
            <p className="text-[11px] text-zinc-500 dark:text-zinc-400">
              {lang === 'ar'
                ? 'لأسباب أمنية، لا يُخزّن هذا الرابط بشكل نصي ولن يُعرض مرة أخرى بعد إغلاق هذه الرسالة.'
                : 'For security, only the cryptographic hash is stored — this raw link is shown once.'}
            </p>
          </div>
        )}

        {/* Invitations Filter Row */}
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-12">
          <div className="relative sm:col-span-8">
            <Search className="pointer-events-none absolute start-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-zinc-400" />
            <input
              type="text"
              value={inviteSearch}
              onChange={(e) => {
                setInviteSearch(e.target.value);
                setInvitePage(1);
              }}
              placeholder={lang === 'ar' ? 'ابحث ببريد المدعو...' : 'Filter invitations by email...'}
              className={`${inputClass} ps-9`}
            />
          </div>

          <div className="sm:col-span-4">
            <select
              value={inviteStatusFilter}
              onChange={(e) => {
                setInviteStatusFilter(e.target.value as 'all' | InvitationLifecycleStatus);
                setInvitePage(1);
              }}
              className={inputClass}
              aria-label="Filter invitations by status"
            >
              <option value="all">{lang === 'ar' ? 'كل الحالات' : 'All Statuses'}</option>
              <option value="pending">{lang === 'ar' ? 'قيد الانتظار' : 'Pending'}</option>
              <option value="accepted">{lang === 'ar' ? 'مقبولة' : 'Accepted'}</option>
              <option value="expired">{lang === 'ar' ? 'منتهية' : 'Expired'}</option>
              <option value="revoked">{lang === 'ar' ? 'ملغاة' : 'Revoked'}</option>
            </select>
          </div>
        </div>

        {/* Invitations Table */}
        <div className="overflow-x-auto -mx-6 px-6">
          {invitesLoading ? (
            <div className="flex items-center justify-center py-8 text-xs text-zinc-500 gap-2">
              <Loader2 className="h-4 w-4 animate-spin text-[#8B5CF6]" />
              <span>{lang === 'ar' ? 'جارٍ تحميل الدعوات...' : 'Loading invitations...'}</span>
            </div>
          ) : invitations.length === 0 ? (
            <div className="py-8 text-center text-xs text-zinc-500 dark:text-zinc-400">
              {lang === 'ar' ? 'لا توجد دعوات بعد.' : 'No invitations found.'}
            </div>
          ) : (
            <table className="w-full min-w-[680px] text-start text-xs">
              <thead>
                <tr className="border-b border-zinc-200 dark:border-white/[0.07] text-[11px] font-semibold text-zinc-500 dark:text-zinc-400">
                  <th className="py-2.5 pe-4 text-start">{lang === 'ar' ? 'البريد الإلكتروني' : 'Email'}</th>
                  <th className="py-2.5 px-3 text-start">{lang === 'ar' ? 'الصلاحية والمساحة' : 'Role & Scope'}</th>
                  <th className="py-2.5 px-3 text-start">{lang === 'ar' ? 'الحالة' : 'Status'}</th>
                  <th className="py-2.5 px-3 text-start">{lang === 'ar' ? 'تنتهي في' : 'Expires'}</th>
                  <th className="py-2.5 px-3 text-start">{lang === 'ar' ? 'بواسطة' : 'Invited By'}</th>
                  <th className="py-2.5 ps-3 text-end">{lang === 'ar' ? 'إجراء' : 'Action'}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-zinc-100 dark:divide-white/[0.05]">
                {invitations.map((inv) => {
                  const statusTone =
                    inv.status === 'pending'
                      ? 'text-amber-600 dark:text-amber-400'
                      : inv.status === 'accepted'
                        ? 'text-emerald-600 dark:text-emerald-400'
                        : inv.status === 'revoked'
                          ? 'text-red-600 dark:text-red-400'
                          : 'text-zinc-500 dark:text-zinc-400';

                  return (
                    <tr key={inv.id} className="hover:bg-zinc-50/70 dark:hover:bg-white/[0.02]">
                      <td className="py-3 pe-4 font-mono text-zinc-900 dark:text-white">
                        {inv.email}
                      </td>
                      <td className="py-3 px-3">
                        <div className="font-medium text-zinc-800 dark:text-zinc-200">
                          {inv.platformRole === 'super_admin'
                            ? lang === 'ar'
                              ? 'مشرف عام'
                              : 'Super Admin'
                            : lang === 'ar'
                              ? 'مستخدم قياسي'
                              : 'Standard User'}
                        </div>
                        <div className="text-[11px] text-zinc-400">
                          {inv.workspaceName && inv.workspaceRole
                            ? `${inv.workspaceName} (${inv.workspaceRole})`
                            : lang === 'ar'
                              ? 'مساحة شخصية جديدة'
                              : 'New personal vault'}
                        </div>
                      </td>
                      <td className={`py-3 px-3 font-medium capitalize ${statusTone}`}>
                        {inv.status}
                      </td>
                      <td className="py-3 px-3 font-mono tabular-nums text-zinc-500 dark:text-zinc-400 whitespace-nowrap">
                        {formatShortDate(inv.expiresAt, lang)}
                      </td>
                      <td className="py-3 px-3 text-zinc-500 dark:text-zinc-400 truncate max-w-[160px]">
                        {inv.invitedByName}
                      </td>
                      <td className="py-3 ps-3 text-end whitespace-nowrap">
                        {inv.status === 'pending' ? (
                          <button
                            type="button"
                            onClick={() => setConfirmRevokeInvite(inv)}
                            className="inline-flex h-7 items-center gap-1 rounded-lg border border-red-500/25 px-2.5 text-[11px] font-medium text-red-600 dark:text-red-400 hover:bg-red-500/10 transition-colors"
                          >
                            <Ban className="h-3 w-3" />
                            <span>{lang === 'ar' ? 'إلغاء' : 'Revoke'}</span>
                          </button>
                        ) : (
                          <span className="text-zinc-400">—</span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </div>

        {/* Invitations Pagination */}
        {invitesPagination.totalPages > 1 && (
          <div className="flex items-center justify-between border-t border-zinc-100 dark:border-white/[0.06] pt-3 text-xs text-zinc-500 dark:text-zinc-400">
            <span className="font-mono tabular-nums">
              {lang === 'ar'
                ? `صفحة ${invitesPagination.page} من ${invitesPagination.totalPages}`
                : `Page ${invitesPagination.page} of ${invitesPagination.totalPages}`}
            </span>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                disabled={invitesPagination.page <= 1}
                onClick={() => setInvitePage((p) => Math.max(1, p - 1))}
                className="inline-flex h-8 items-center gap-1 rounded-lg border border-zinc-200 dark:border-white/10 px-2.5 disabled:opacity-40 hover:bg-zinc-100 dark:hover:bg-white/5"
              >
                <ChevronLeft className="h-3.5 w-3.5" />
                <span>{lang === 'ar' ? 'السابق' : 'Prev'}</span>
              </button>
              <button
                type="button"
                disabled={invitesPagination.page >= invitesPagination.totalPages}
                onClick={() => setInvitePage((p) => Math.min(invitesPagination.totalPages, p + 1))}
                className="inline-flex h-8 items-center gap-1 rounded-lg border border-zinc-200 dark:border-white/10 px-2.5 disabled:opacity-40 hover:bg-zinc-100 dark:hover:bg-white/5"
              >
                <span>{lang === 'ar' ? 'التالي' : 'Next'}</span>
                <ChevronRight className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>
        )}
      </section>

      {/* Generate Invitation Modal */}
      {inviteModalOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 backdrop-blur-xs p-4"
          role="dialog"
          aria-modal="true"
        >
          <div className="w-full max-w-md rounded-2xl border border-zinc-200 dark:border-white/10 bg-white dark:bg-[#141418] p-6 shadow-2xl">
            <div className="flex items-center justify-between gap-2 pb-3 border-b border-zinc-100 dark:border-white/[0.06]">
              <h3 className="text-base font-semibold text-zinc-900 dark:text-white">
                {lang === 'ar' ? 'إنشاء دعوة مستخدم جديد' : 'Invite New User'}
              </h3>
              <button
                type="button"
                onClick={() => setInviteModalOpen(false)}
                className="rounded-lg p-1 text-zinc-400 hover:text-zinc-900 dark:hover:text-white"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            {inviteModalError && (
              <div className="mt-4 flex items-start gap-2 rounded-xl border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-600 dark:text-red-400">
                <AlertCircle className="h-4 w-4 shrink-0 mt-0.5" />
                <span>{inviteModalError}</span>
              </div>
            )}

            <form onSubmit={handleCreateInvitation} className="mt-4 space-y-4">
              <div>
                <label className="block text-xs font-medium text-zinc-600 dark:text-zinc-300 mb-1.5">
                  {lang === 'ar' ? 'البريد الإلكتروني للمدعو' : 'Invitee Email Address'}
                </label>
                <input
                  type="email"
                  required
                  value={newInviteEmail}
                  onChange={(e) => setNewInviteEmail(e.target.value)}
                  placeholder="teammate@company.com"
                  className={inputClass}
                />
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-medium text-zinc-600 dark:text-zinc-300 mb-1.5">
                    {lang === 'ar' ? 'صلاحية النظام' : 'Platform Role'}
                  </label>
                  <select
                    value={newInvitePlatformRole}
                    onChange={(e) => setNewInvitePlatformRole(e.target.value as PlatformRole)}
                    className={inputClass}
                  >
                    <option value="user">{lang === 'ar' ? 'مستخدم قياسي' : 'Standard User'}</option>
                    <option value="super_admin">
                      {lang === 'ar' ? 'مشرف عام' : 'Super Admin'}
                    </option>
                  </select>
                </div>

                <div>
                  <label className="block text-xs font-medium text-zinc-600 dark:text-zinc-300 mb-1.5">
                    {lang === 'ar' ? 'مدة الصلاحية' : 'Expires In'}
                  </label>
                  <select
                    value={newInviteExpiryDays}
                    onChange={(e) => setNewInviteExpiryDays(e.target.value)}
                    className={inputClass}
                  >
                    <option value="1">1 {lang === 'ar' ? 'يوم' : 'day'}</option>
                    <option value="3">3 {lang === 'ar' ? 'أيام' : 'days'}</option>
                    <option value="7">7 {lang === 'ar' ? 'أيام' : 'days'}</option>
                    <option value="14">14 {lang === 'ar' ? 'يومًا' : 'days'}</option>
                    <option value="30">30 {lang === 'ar' ? 'يومًا' : 'days'}</option>
                  </select>
                </div>
              </div>

              <div>
                <label className="block text-xs font-medium text-zinc-600 dark:text-zinc-300 mb-1.5">
                  {lang === 'ar' ? 'تعيين مساحة عمل (اختياري)' : 'Workspace Assignment (Optional)'}
                </label>
                <select
                  value={newInviteWorkspaceId}
                  onChange={(e) => setNewInviteWorkspaceId(e.target.value)}
                  className={inputClass}
                >
                  <option value="">
                    {lang === 'ar' ? 'مساحة شخصية جديدة خاصة بالمستخدم' : 'Create new personal vault'}
                  </option>
                  {workspaceOptions.map((ws) => (
                    <option key={ws.id} value={ws.id}>
                      {ws.name} ({ws.type})
                    </option>
                  ))}
                </select>
              </div>

              {newInviteWorkspaceId && (
                <div>
                  <label className="block text-xs font-medium text-zinc-600 dark:text-zinc-300 mb-1.5">
                    {lang === 'ar' ? 'الدور داخل المساحة' : 'Workspace Role'}
                  </label>
                  <select
                    value={newInviteWorkspaceRole}
                    onChange={(e) =>
                      setNewInviteWorkspaceRole(e.target.value as InvitableWorkspaceRole)
                    }
                    className={inputClass}
                  >
                    {WORKSPACE_ROLE_OPTIONS.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {lang === 'ar' ? opt.labelAr : opt.label}
                      </option>
                    ))}
                  </select>
                  <p className="mt-1.5 text-[11px] text-zinc-500 dark:text-zinc-400">
                    {WORKSPACE_ROLE_SUMMARY[newInviteWorkspaceRole]}
                  </p>
                </div>
              )}

              <div className="flex items-center justify-end gap-2 pt-2 border-t border-zinc-100 dark:border-white/[0.06]">
                <button
                  type="button"
                  onClick={() => setInviteModalOpen(false)}
                  className="rounded-lg border border-zinc-200 dark:border-white/10 px-3.5 py-2 text-xs font-medium text-zinc-600 dark:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-white/5"
                >
                  {lang === 'ar' ? 'إلغاء' : 'Cancel'}
                </button>
                <button
                  type="submit"
                  disabled={inviteSubmitting}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-[#7C3AED] px-4 py-2 text-xs font-semibold text-white hover:bg-[#6D28D9] disabled:opacity-60"
                >
                  {inviteSubmitting && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                  <span>{lang === 'ar' ? 'إنشاء الدعوة' : 'Generate Invitation'}</span>
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Edit User Modal */}
      {editingUser && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 backdrop-blur-xs p-4"
          role="dialog"
          aria-modal="true"
        >
          <div className="w-full max-w-xl max-h-[90vh] overflow-y-auto rounded-2xl border border-zinc-200 dark:border-white/10 bg-white dark:bg-[#141418] p-6 shadow-2xl">
            <div className="flex items-center justify-between gap-2 pb-3 border-b border-zinc-100 dark:border-white/[0.06]">
              <h3 className="text-base font-semibold text-zinc-900 dark:text-white">
                {lang === 'ar' ? 'تعديل حساب المستخدم والصلاحيات' : 'Edit User Account & Access'}
              </h3>
              <button
                type="button"
                onClick={() => setEditingUser(null)}
                className="rounded-lg p-1 text-zinc-400 hover:text-zinc-900 dark:hover:text-white"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            {editModalError && (
              <div className="mt-4 flex items-start gap-2 rounded-xl border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-600 dark:text-red-400">
                <AlertCircle className="h-4 w-4 shrink-0 mt-0.5" />
                <span>{editModalError}</span>
              </div>
            )}

            <form onSubmit={handleEditUserSubmit} className="mt-4 space-y-4">
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div>
                  <label className="block text-xs font-medium text-zinc-600 dark:text-zinc-300 mb-1">
                    {lang === 'ar' ? 'البريد الإلكتروني' : 'Email'}
                  </label>
                  <div className="rounded-xl border border-zinc-200/80 dark:border-white/[0.06] bg-zinc-100/70 dark:bg-white/[0.03] px-3 py-2 font-mono text-xs text-zinc-600 dark:text-zinc-300 truncate">
                    {editingUser.email}
                  </div>
                </div>

                <div>
                  <label className="block text-xs font-medium text-zinc-600 dark:text-zinc-300 mb-1">
                    {lang === 'ar' ? 'صلاحية النظام' : 'Platform Role'}
                  </label>
                  <select
                    value={editPlatformRole}
                    onChange={(e) => setEditPlatformRole(e.target.value as PlatformRole)}
                    className={inputClass}
                  >
                    <option value="user">{lang === 'ar' ? 'مستخدم قياسي' : 'Standard User'}</option>
                    <option value="super_admin">
                      {lang === 'ar' ? 'مشرف عام (Super Admin)' : 'Super Administrator'}
                    </option>
                  </select>
                </div>
              </div>

              <div>
                <label className="block text-xs font-medium text-zinc-600 dark:text-zinc-300 mb-1.5">
                  {lang === 'ar' ? 'الاسم الكامل' : 'Full Name'}
                </label>
                <input
                  type="text"
                  required
                  minLength={2}
                  maxLength={120}
                  value={editFullName}
                  onChange={(e) => setEditFullName(e.target.value)}
                  className={inputClass}
                />
                <p className="mt-1 text-[11px] text-zinc-400">
                  {lang === 'ar'
                    ? 'يحمي النظام آخر مشرف عام نشط من خفض الصلاحية أو التعطيل.'
                    : 'The last active Super Administrator is protected from demotion or deactivation.'}
                </p>
              </div>

              {/* Workspace Roles & Role-Derived Permissions */}
              <div className="space-y-2.5 pt-2 border-t border-zinc-100 dark:border-white/[0.06]">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5">
                    <KeyRound className="h-3.5 w-3.5 text-[#8B5CF6]" />
                    <span className="text-xs font-semibold text-zinc-800 dark:text-zinc-200">
                      {lang === 'ar'
                        ? 'أدوار مساحات العمل والصلاحيات المشتقة'
                        : 'Workspace Roles & Derived Permissions'}
                    </span>
                  </div>
                </div>
                <p className="text-[11px] leading-relaxed text-zinc-500 dark:text-zinc-400">
                  {lang === 'ar'
                    ? 'تُشتق الصلاحيات تلقائيًا وبشكل صارم من دور مساحة العمل (RBAC مشتق من الدور دون تجاوزات فردية). يتمتع المحرر والعضو بنفس الصلاحيات التشغيلية الـ 8.'
                    : 'Permissions are strictly derived from the assigned workspace role on the server (no per-user overrides). Editor and Member share the 8-permission baseline.'}
                </p>

                <div className="space-y-2">
                  {Object.keys(editMemberships).length === 0 ? (
                    <div className="rounded-xl border border-dashed border-zinc-200 dark:border-white/10 px-3 py-3 text-center text-[11px] text-zinc-500 dark:text-zinc-400">
                      {lang === 'ar'
                        ? 'لا توجد عضويات مساحات عمل نشطة لهذا المستخدم.'
                        : 'No active workspace memberships assigned.'}
                    </div>
                  ) : (
                    Object.entries(editMemberships).map(([wsId, role]) => {
                      const existingMeta = editingUser.workspaces.find(
                        (w) => w.workspaceId === wsId
                      );
                      const wsOption = workspaceOptions.find((w) => w.id === wsId);
                      const wsName = existingMeta?.workspaceName ?? wsOption?.name ?? wsId;
                      const wsType = existingMeta?.workspaceType ?? wsOption?.type ?? 'company';
                      const isRemoved = removedWorkspaceIds.has(wsId);
                      const isExpanded = expandedPermissionWsId === wsId;
                      const permsForRole =
                        rolePermissionsMatrix?.[role] ?? existingMeta?.permissions ?? [];

                      return (
                        <div
                          key={wsId}
                          className={`rounded-xl border p-3 transition-colors ${
                            isRemoved
                              ? 'border-red-500/30 bg-red-500/[0.04]'
                              : 'border-zinc-200/80 dark:border-white/[0.08] bg-zinc-50/70 dark:bg-white/[0.02]'
                          }`}
                        >
                          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                            <div className="min-w-0">
                              <div className="flex items-center gap-2">
                                <span
                                  className={`text-xs font-medium truncate ${
                                    isRemoved
                                      ? 'line-through text-zinc-400'
                                      : 'text-zinc-900 dark:text-white'
                                  }`}
                                >
                                  {wsName}
                                </span>
                                <span className="text-[10px] uppercase tracking-wider text-zinc-400 font-mono">
                                  {wsType}
                                </span>
                              </div>
                              <p className="mt-0.5 text-[11px] text-zinc-500 dark:text-zinc-400">
                                {isRemoved
                                  ? lang === 'ar'
                                    ? 'مجدول للإزالة عند الحفظ'
                                    : 'Marked for removal on save'
                                  : WORKSPACE_ROLE_SUMMARY[role]}
                              </p>
                            </div>

                            <div className="flex items-center gap-1.5 shrink-0">
                              {!isRemoved && (
                                <select
                                  aria-label={`Role for ${wsName}`}
                                  value={role}
                                  onChange={(e) =>
                                    setEditMemberships((prev) => ({
                                      ...prev,
                                      [wsId]: e.target.value as WorkspaceRole,
                                    }))
                                  }
                                  className="rounded-lg border border-zinc-200 dark:border-white/10 bg-white dark:bg-[#1B1B21] px-2.5 py-1.5 text-xs text-zinc-900 dark:text-white focus:border-[#8B5CF6] focus:outline-none"
                                >
                                  {ALL_WORKSPACE_ROLE_OPTIONS.map((opt) => (
                                    <option key={opt.value} value={opt.value}>
                                      {lang === 'ar' ? opt.labelAr : opt.label}
                                    </option>
                                  ))}
                                </select>
                              )}

                              <button
                                type="button"
                                onClick={() =>
                                  setExpandedPermissionWsId(isExpanded ? null : wsId)
                                }
                                className="inline-flex h-7 items-center gap-1 rounded-lg border border-zinc-200 dark:border-white/10 px-2 text-[11px] font-medium text-zinc-600 dark:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-white/5"
                                title="Inspect role-derived permissions"
                              >
                                <span className="font-mono tabular-nums">{permsForRole.length}</span>
                                {isExpanded ? (
                                  <ChevronUp className="h-3 w-3" />
                                ) : (
                                  <ChevronDown className="h-3 w-3" />
                                )}
                              </button>

                              {isRemoved ? (
                                <button
                                  type="button"
                                  onClick={() => handleUndoRemoveWorkspace(wsId)}
                                  className="inline-flex h-7 items-center gap-1 rounded-lg border border-zinc-200 dark:border-white/10 px-2 text-[11px] text-zinc-600 dark:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-white/5"
                                  title="Undo removal"
                                >
                                  <RotateCcw className="h-3 w-3" />
                                </button>
                              ) : (
                                <button
                                  type="button"
                                  onClick={() => handleStageRemoveWorkspace(wsId)}
                                  className="inline-flex h-7 items-center justify-center rounded-lg border border-red-500/25 px-2 text-red-600 dark:text-red-400 hover:bg-red-500/10"
                                  aria-label={`Remove from ${wsName}`}
                                  title="Remove workspace access"
                                >
                                  <Trash2 className="h-3 w-3" />
                                </button>
                              )}
                            </div>
                          </div>

                          {isExpanded && !isRemoved && (
                            <div className="mt-2.5 border-t border-zinc-200/70 dark:border-white/[0.06] pt-2">
                              <div className="mb-1.5 text-[10px] font-semibold uppercase tracking-wider text-zinc-400">
                                {lang === 'ar'
                                  ? `الصلاحيات الفعلية لدور ${role}`
                                  : `Effective Permissions (${role})`}
                              </div>
                              <div className="grid grid-cols-2 gap-1 font-mono text-[10px] text-zinc-600 dark:text-zinc-300">
                                {permsForRole.map((perm) => (
                                  <div key={perm} className="flex items-center gap-1 truncate">
                                    <Check className="h-2.5 w-2.5 shrink-0 text-emerald-500" />
                                    <span className="truncate">{perm}</span>
                                  </div>
                                ))}
                              </div>
                            </div>
                          )}
                        </div>
                      );
                    })
                  )}
                </div>

                {/* Add Workspace Membership Row */}
                {(() => {
                  const availableWorkspaces = workspaceOptions.filter(
                    (ws) => !(ws.id in editMemberships) || removedWorkspaceIds.has(ws.id)
                  );
                  if (availableWorkspaces.length === 0) return null;
                  return (
                    <div className="rounded-xl border border-dashed border-zinc-200 dark:border-white/10 bg-zinc-50/40 dark:bg-white/[0.01] p-2.5">
                      <div className="mb-1.5 text-[11px] font-medium text-zinc-600 dark:text-zinc-300">
                        {lang === 'ar' ? 'إضافة إلى مساحة عمل' : 'Assign Additional Workspace'}
                      </div>
                      <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2">
                        <select
                          aria-label="Select workspace to add"
                          value={addWorkspaceId}
                          onChange={(e) => setAddWorkspaceId(e.target.value)}
                          className={`${inputClass} flex-1`}
                        >
                          <option value="">
                            {lang === 'ar' ? 'اختر مساحة عمل...' : 'Select workspace...'}
                          </option>
                          {availableWorkspaces.map((ws) => (
                            <option key={ws.id} value={ws.id}>
                              {ws.name} ({ws.type})
                            </option>
                          ))}
                        </select>
                        <select
                          aria-label="Select role for added workspace"
                          value={addWorkspaceRole}
                          onChange={(e) => setAddWorkspaceRole(e.target.value as WorkspaceRole)}
                          className="rounded-xl border border-zinc-200 dark:border-white/10 bg-zinc-50 dark:bg-[#1B1B21] px-2.5 py-2 text-xs text-zinc-900 dark:text-white focus:border-[#8B5CF6] focus:outline-none sm:w-32"
                        >
                          {ALL_WORKSPACE_ROLE_OPTIONS.map((opt) => (
                            <option key={opt.value} value={opt.value}>
                              {lang === 'ar' ? opt.labelAr : opt.label}
                            </option>
                          ))}
                        </select>
                        <button
                          type="button"
                          disabled={!addWorkspaceId}
                          onClick={handleStageAddWorkspace}
                          className="inline-flex h-8 items-center justify-center gap-1 rounded-xl border border-[#8B5CF6]/40 bg-[#8B5CF6]/10 px-3 text-xs font-medium text-[#7C3AED] dark:text-[#A78BFA] hover:bg-[#8B5CF6]/20 disabled:opacity-40 whitespace-nowrap"
                        >
                          <Plus className="h-3.5 w-3.5" />
                          <span>{lang === 'ar' ? 'إضافة' : 'Add'}</span>
                        </button>
                      </div>
                    </div>
                  );
                })()}
              </div>

              <div className="flex items-center justify-end gap-2 pt-2 border-t border-zinc-100 dark:border-white/[0.06]">
                <button
                  type="button"
                  onClick={() => setEditingUser(null)}
                  className="rounded-lg border border-zinc-200 dark:border-white/10 px-3.5 py-2 text-xs font-medium text-zinc-600 dark:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-white/5"
                >
                  {lang === 'ar' ? 'إلغاء' : 'Cancel'}
                </button>
                <button
                  type="submit"
                  disabled={editSaving}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-[#7C3AED] px-4 py-2 text-xs font-semibold text-white hover:bg-[#6D28D9] disabled:opacity-60"
                >
                  {editSaving && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                  <span>{lang === 'ar' ? 'حفظ التغييرات' : 'Save Changes'}</span>
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Confirmation Dialogs */}
      <ConfirmDialog
        open={confirmRegToggle !== null}
        title={
          confirmRegToggle
            ? lang === 'ar'
              ? 'تفعيل التسجيل العام؟'
              : 'Enable Public Registration?'
            : lang === 'ar'
              ? 'تعطيل التسجيل العام؟'
              : 'Disable Public Registration?'
        }
        body={
          confirmRegToggle
            ? lang === 'ar'
              ? 'سيتمكن أي زائر من إنشاء حساب جديد في SubVault. يمكنك إيقاف ذلك في أي وقت.'
              : 'Anyone with access to this instance will be able to register a new standard account.'
            : lang === 'ar'
              ? 'سيتم رفض جميع طلبات التسجيل العام وسيقتصر إنشاء الحسابات على الدعوات فقط.'
              : 'Public signup endpoints and UI will reject new registrations; only invited users can join.'
        }
        confirmLabel={
          confirmRegToggle
            ? lang === 'ar'
              ? 'تفعيل'
              : 'Enable'
            : lang === 'ar'
              ? 'تعطيل'
              : 'Disable'
        }
        danger={Boolean(confirmRegToggle)}
        onCancel={() => setConfirmRegToggle(null)}
        onConfirm={() => void handleConfirmRegistrationToggle()}
      />

      <ConfirmDialog
        open={confirmDeactivateUser !== null}
        title={lang === 'ar' ? 'تعطيل حساب المستخدم؟' : 'Deactivate User Account?'}
        body={
          confirmDeactivateUser
            ? lang === 'ar'
              ? `سيتم تعطيل حساب ${confirmDeactivateUser.email} وإلغاء جميع جلساته النشطة فورًا.`
              : `${confirmDeactivateUser.email} will immediately lose access and all active sessions will be revoked.`
            : ''
        }
        confirmLabel={lang === 'ar' ? 'تعطيل الحساب' : 'Deactivate Account'}
        danger
        onCancel={() => setConfirmDeactivateUser(null)}
        onConfirm={() => void confirmDeactivateAction()}
      />

      <ConfirmDialog
        open={confirmRevokeInvite !== null}
        title={lang === 'ar' ? 'إلغاء الدعوة؟' : 'Revoke Invitation?'}
        body={
          confirmRevokeInvite
            ? lang === 'ar'
              ? `لن يتمكن ${confirmRevokeInvite.email} من استخدام رابط الدعوة هذا بعد إلغائه.`
              : `The onboarding link sent to ${confirmRevokeInvite.email} will immediately stop working.`
            : ''
        }
        confirmLabel={lang === 'ar' ? 'إلغاء الدعوة' : 'Revoke Invitation'}
        danger
        onCancel={() => setConfirmRevokeInvite(null)}
        onConfirm={() => void handleConfirmRevokeInvite()}
      />

      <ConfirmDialog
        open={confirmPrivilegeChange !== null}
        title={confirmPrivilegeChange?.title ?? ''}
        body={confirmPrivilegeChange?.body ?? ''}
        confirmLabel={lang === 'ar' ? 'تأكيد التعديل' : 'Confirm Changes'}
        danger
        onCancel={() => setConfirmPrivilegeChange(null)}
        onConfirm={() => void commitEditUser()}
      />
    </div>
  );
};
