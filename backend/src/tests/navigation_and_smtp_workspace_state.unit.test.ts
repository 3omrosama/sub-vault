import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';

const currentDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(currentDir, '../../..');

type NavigationModule = {
  DEFAULT_NAV_MODULE: string;
  VALID_NAV_MODULES: string[];
  isValidNavModuleId: (value: unknown) => boolean;
  parseNavModuleFromSearch: (search: string) => string;
  hasInvalidNavModuleParam: (search: string) => boolean;
  buildRelativeUrlWithPage: (
    location: { pathname: string; search: string; hash?: string },
    page: string
  ) => string;
};

type SmtpFormStateModule = {
  createDefaultSmtpFormState: () => {
    configured: boolean;
    isEnabled: boolean;
    host: string;
    port: string;
    encryption: string;
    username: string;
    password: string;
    hasSavedPassword: boolean;
    senderName: string;
    senderEmail: string;
  };
  smtpFormStateFromDto: (dto: {
    configured: boolean;
    isEnabled: boolean;
    host: string;
    port: number;
    encryption: 'none' | 'ssl_tls' | 'starttls';
    username: string;
    senderName: string;
    senderEmail: string;
    hasPassword: boolean;
    updatedAt: string | null;
  }) => ReturnType<SmtpFormStateModule['createDefaultSmtpFormState']>;
  isSmtpOperationCurrent: (params: {
    targetWorkspaceId: string | null | undefined;
    activeWorkspaceId: string | null | undefined;
    requestSeq: number;
    currentSeq: number;
  }) => boolean;
};

async function loadNavigationUtils(): Promise<NavigationModule> {
  const fileUrl = pathToFileURL(path.join(repoRoot, 'src/utils/navigation.ts')).href;
  return (await import(fileUrl)) as NavigationModule;
}

async function loadSmtpFormStateUtils(): Promise<SmtpFormStateModule> {
  const fileUrl = pathToFileURL(path.join(repoRoot, 'src/utils/smtpFormState.ts')).href;
  return (await import(fileUrl)) as SmtpFormStateModule;
}

describe('URL ?page= navigation persistence & validation', () => {
  it('validates all NavModuleId values and defaults missing or invalid values to dashboard', async () => {
    const nav = await loadNavigationUtils();

    expect(nav.DEFAULT_NAV_MODULE).toBe('dashboard');
    expect(nav.VALID_NAV_MODULES).toEqual(
      expect.arrayContaining([
        'dashboard',
        'subscriptions',
        'domains',
        'servers',
        'software',
        'providers',
        'invoices',
        'calendar',
        'reports',
        'categories',
        'payments',
        'notifications',
        'settings',
        'profile',
      ])
    );

    for (const mod of nav.VALID_NAV_MODULES) {
      expect(nav.isValidNavModuleId(mod)).toBe(true);
      expect(nav.parseNavModuleFromSearch(`?page=${mod}`)).toBe(mod);
    }

    expect(nav.parseNavModuleFromSearch('')).toBe('dashboard');
    expect(nav.parseNavModuleFromSearch('?resetToken=tok_123')).toBe('dashboard');
    expect(nav.parseNavModuleFromSearch('?page=')).toBe('dashboard');
    expect(nav.parseNavModuleFromSearch('?page=unknown_module')).toBe('dashboard');
    expect(nav.parseNavModuleFromSearch('?page=Settings')).toBe('dashboard');
    expect(nav.parseNavModuleFromSearch('?page=../../admin')).toBe('dashboard');

    expect(nav.hasInvalidNavModuleParam('')).toBe(false);
    expect(nav.hasInvalidNavModuleParam('?resetToken=abc')).toBe(false);
    expect(nav.hasInvalidNavModuleParam('?page=settings')).toBe(false);
    expect(nav.hasInvalidNavModuleParam('?page=bogus')).toBe(true);
    expect(nav.hasInvalidNavModuleParam('?page=')).toBe(true);
  });

  it('builds relative URLs with ?page= while preserving resetToken, inviteToken, other params, and hash', async () => {
    const nav = await loadNavigationUtils();

    expect(
      nav.buildRelativeUrlWithPage({ pathname: '/', search: '', hash: '' }, 'settings')
    ).toBe('/?page=settings');

    expect(
      nav.buildRelativeUrlWithPage(
        { pathname: '/app', search: '?resetToken=abc123&foo=1', hash: '#top' },
        'reports'
      )
    ).toBe('/app?resetToken=abc123&foo=1&page=reports#top');

    expect(
      nav.buildRelativeUrlWithPage(
        { pathname: '/', search: '?inviteToken=inv_999&page=settings', hash: '' },
        'dashboard'
      )
    ).toBe('/?inviteToken=inv_999');

    expect(
      nav.buildRelativeUrlWithPage({ pathname: '/', search: '?page=settings', hash: '' }, 'dashboard')
    ).toBe('/');
  });

  it('supports browser Back/Forward query string transitions cleanly', async () => {
    const nav = await loadNavigationUtils();
    const historyStack: string[] = ['/'];

    const url1 = nav.buildRelativeUrlWithPage({ pathname: '/', search: '' }, 'settings');
    historyStack.push(url1);
    const url2 = nav.buildRelativeUrlWithPage(
      { pathname: '/', search: url1.split('?')[1] ? `?${url1.split('?')[1]}` : '' },
      'invoices'
    );
    historyStack.push(url2);

    expect(historyStack).toEqual(['/', '/?page=settings', '/?page=invoices']);
    expect(nav.parseNavModuleFromSearch(historyStack[2]!.split('?')[1] || '')).toBe('invoices');
    expect(nav.parseNavModuleFromSearch(historyStack[1]!.split('?')[1] || '')).toBe('settings');
    expect(nav.parseNavModuleFromSearch(historyStack[0]!.split('?')[1] || '')).toBe('dashboard');
  });

  it('wires URL ?page= state, popstate listener, and query-preserving token cleanup in SubVaultContext & App', () => {
    const ctxCode = fs.readFileSync(path.join(repoRoot, 'src/context/SubVaultContext.tsx'), 'utf8');
    const appCode = fs.readFileSync(path.join(repoRoot, 'src/App.tsx'), 'utf8');

    expect(ctxCode).toContain('parseNavModuleFromSearch(window.location.search)');
    expect(ctxCode).toContain('window.history.pushState');
    expect(ctxCode).toContain('window.history.replaceState');
    expect(ctxCode).toContain("window.addEventListener('popstate', handlePopState)");
    expect(ctxCode).toContain('buildRelativeUrlWithPage(window.location');

    expect(appCode).toContain("url.searchParams.delete('resetToken')");
    expect(appCode).toContain("url.searchParams.delete('inviteToken')");
  });
});

describe('Workspace SMTP form state isolation & async race protection', () => {
  it('creates clean default values for unconfigured workspaces and ignores stale leftover DTO values', async () => {
    const smtp = await loadSmtpFormStateUtils();

    const defaults = smtp.createDefaultSmtpFormState();
    expect(defaults).toEqual({
      configured: false,
      isEnabled: true,
      host: '',
      port: '587',
      encryption: 'starttls',
      username: '',
      password: '',
      hasSavedPassword: false,
      senderName: 'SubVault Alerts',
      senderEmail: '',
    });

    const unconfiguredDtoWithGarbage = smtp.smtpFormStateFromDto({
      configured: false,
      isEnabled: false,
      host: 'leaked.smtp.internal',
      port: 465,
      encryption: 'ssl_tls',
      username: 'leaked-user',
      senderName: 'Leaked Sender',
      senderEmail: 'leak@example.com',
      hasPassword: true,
      updatedAt: null,
    });
    expect(unconfiguredDtoWithGarbage).toEqual(defaults);
  });

  it('hydrates configured workspace SMTP settings without retaining plaintext password input', async () => {
    const smtp = await loadSmtpFormStateUtils();

    const wsA = smtp.smtpFormStateFromDto({
      configured: true,
      isEnabled: true,
      host: 'smtp.workspace-a.com',
      port: 465,
      encryption: 'ssl_tls',
      username: 'mailer@workspace-a.com',
      senderName: 'Workspace A Billing',
      senderEmail: 'billing@workspace-a.com',
      hasPassword: true,
      updatedAt: '2026-12-01T00:00:00.000Z',
    });

    expect(wsA).toEqual({
      configured: true,
      isEnabled: true,
      host: 'smtp.workspace-a.com',
      port: '465',
      encryption: 'ssl_tls',
      username: 'mailer@workspace-a.com',
      password: '',
      hasSavedPassword: true,
      senderName: 'Workspace A Billing',
      senderEmail: 'billing@workspace-a.com',
    });
  });

  it('rejects stale async responses when active workspace changes or a newer request supersedes', async () => {
    const smtp = await loadSmtpFormStateUtils();

    expect(
      smtp.isSmtpOperationCurrent({
        targetWorkspaceId: 'ws-a',
        activeWorkspaceId: 'ws-b',
        requestSeq: 2,
        currentSeq: 2,
      })
    ).toBe(false);

    expect(
      smtp.isSmtpOperationCurrent({
        targetWorkspaceId: 'ws-a',
        activeWorkspaceId: 'ws-a',
        requestSeq: 1,
        currentSeq: 2,
      })
    ).toBe(false);

    expect(
      smtp.isSmtpOperationCurrent({
        targetWorkspaceId: null,
        activeWorkspaceId: null,
        requestSeq: 1,
        currentSeq: 1,
      })
    ).toBe(false);

    expect(
      smtp.isSmtpOperationCurrent({
        targetWorkspaceId: 'ws-b',
        activeWorkspaceId: 'ws-b',
        requestSeq: 3,
        currentSeq: 3,
      })
    ).toBe(true);
  });

  it('enforces synchronous workspace-switch reset, explicit target workspace binding, and error/permission states in SettingsPage & SubVaultContext', () => {
    const settingsCode = fs.readFileSync(path.join(repoRoot, 'src/pages/SettingsPage.tsx'), 'utf8');
    const ctxCode = fs.readFileSync(path.join(repoRoot, 'src/context/SubVaultContext.tsx'), 'utf8');

    // Synchronous render reset + keyed form + race guard in SettingsPage
    expect(settingsCode).toContain('if (renderedWorkspaceKey !== workspaceSmtpKey)');
    expect(settingsCode).toContain('<form key={workspaceSmtpKey} onSubmit={handleSaveSmtp}');
    expect(settingsCode).toContain('getWorkspaceSmtpSettings(targetWorkspaceId)');
    expect(settingsCode).toContain('saveWorkspaceSmtpSettings(');
    expect(settingsCode).toContain('testWorkspaceSmtpSettings(');
    expect(settingsCode).toContain('isSmtpOperationCurrent({');
    expect(settingsCode).toContain('smtpLoadError');
    expect(settingsCode).toContain('!canManageSmtp');

    // Context locks each SMTP call to targetWid and flags stale cross-workspace completions
    expect(ctxCode).toContain('const targetWid = workspaceId ?? activeWorkspaceIdRef.current;');
    expect(ctxCode).toContain('stale: activeWorkspaceIdRef.current !== targetWid');
    expect(ctxCode).toContain('workspaceSwitchSeqRef.current !== seq');
  });
});
