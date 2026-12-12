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

type SmtpActionOutcome = { started: false } | { started: true; stale: boolean };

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
  executeGuardedSmtpAction: <TRes extends { stale?: boolean }>(ctx: {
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
  }) => Promise<SmtpActionOutcome>;
};

async function loadNavigationUtils(): Promise<NavigationModule> {
  const fileUrl = pathToFileURL(path.join(repoRoot, 'src/utils/navigation.ts')).href;
  return (await import(fileUrl)) as NavigationModule;
}

async function loadSmtpFormStateUtils(): Promise<SmtpFormStateModule> {
  const fileUrl = pathToFileURL(path.join(repoRoot, 'src/utils/smtpFormState.ts')).href;
  return (await import(fileUrl)) as SmtpFormStateModule;
}

function createDeferred<T>() {
  let resolve!: (val: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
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

    // Synchronous render reset + keyed form + unified disable & concurrency guards in SettingsPage
    expect(settingsCode).toContain('if (renderedWorkspaceKey !== workspaceSmtpKey)');
    expect(settingsCode).toContain('<form key={workspaceSmtpKey} onSubmit={handleSaveSmtp}');
    expect(settingsCode).toContain('const isAnySmtpActionRunning = smtpSaving || smtpTesting || smtpSendingTest;');
    expect(settingsCode).toContain('const isSmtpControlsDisabled = isAnySmtpActionRunning || smtpLoading;');
    expect(settingsCode).toContain('disabled={isSmtpControlsDisabled}');
    expect(settingsCode).toContain('disabled={isSmtpControlsDisabled || !testRecipientEmail.trim()}');
    expect(settingsCode).toContain('executeGuardedSmtpAction({');
    expect(settingsCode).toContain('smtpLoadError');
    expect(settingsCode).toContain('!canManageSmtp');

    // Context locks each SMTP call to targetWid, flags stale completions, and removes unused activeModuleRef
    expect(ctxCode).toContain('const targetWid = workspaceId ?? activeWorkspaceIdRef.current;');
    expect(ctxCode).toContain('stale: activeWorkspaceIdRef.current !== targetWid');
    expect(ctxCode).toContain('workspaceSwitchSeqRef.current !== seq');
    expect(ctxCode).not.toContain('activeModuleRef');
  });

  it('prevents Save SMTP while Test Connection is running and recovers loading state on completion', async () => {
    const smtp = await loadSmtpFormStateUtils();
    let activeWorkspaceId = 'ws-a';
    let smtpLoading = false;
    let smtpTesting = false;
    let smtpSaving = false;
    let smtpSendingTest = false;
    const busyRef = { current: false };
    const seqRef = { current: 0 };

    const verifyDeferred = createDeferred<{ ok: boolean; latencyMs?: number; stale?: boolean }>();
    let verifyCalls = 0;
    let saveCalls = 0;
    const feedbackLog: string[] = [];

    const verifyPromise = smtp.executeGuardedSmtpAction({
      targetWorkspaceId: activeWorkspaceId,
      canManageSmtp: true,
      isLoading: smtpLoading,
      isAnyActionRunning: smtpSaving || smtpTesting || smtpSendingTest,
      busyRef,
      seqRef,
      getActiveWorkspaceId: () => activeWorkspaceId,
      isMounted: () => true,
      setActionLoading: (v) => {
        smtpTesting = v;
      },
      run: () => {
        verifyCalls += 1;
        return verifyDeferred.promise;
      },
      onResult: (res) => {
        feedbackLog.push(res.ok ? 'verify_ok' : 'verify_err');
      },
    });

    expect(smtpTesting).toBe(true);
    expect(busyRef.current).toBe(true);

    // Attempt Save SMTP while Test Connection is running (even before/with state re-render)
    const blockedSave = await smtp.executeGuardedSmtpAction({
      targetWorkspaceId: activeWorkspaceId,
      canManageSmtp: true,
      isLoading: smtpLoading,
      isAnyActionRunning: smtpSaving || smtpTesting || smtpSendingTest,
      busyRef,
      seqRef,
      getActiveWorkspaceId: () => activeWorkspaceId,
      isMounted: () => true,
      setActionLoading: (v) => {
        smtpSaving = v;
      },
      run: async (): Promise<{ ok: boolean; stale?: boolean }> => {
        saveCalls += 1;
        return { ok: true };
      },
      onResult: () => {
        feedbackLog.push('save_ok');
      },
    });

    expect(blockedSave).toEqual({ started: false });
    expect(saveCalls).toBe(0);
    expect(smtpSaving).toBe(false);
    expect(smtpTesting).toBe(true);

    verifyDeferred.resolve({ ok: true, latencyMs: 42 });
    const verifyOutcome = await verifyPromise;

    expect(verifyOutcome).toEqual({ started: true, stale: false });
    expect(verifyCalls).toBe(1);
    expect(smtpTesting).toBe(false);
    expect(busyRef.current).toBe(false);
    expect(feedbackLog).toEqual(['verify_ok']);
  });

  it('prevents Test Connection while Send Test Email is running (including synchronous programmatic triggers)', async () => {
    const smtp = await loadSmtpFormStateUtils();
    let smtpTesting = false;
    let smtpSaving = false;
    let smtpSendingTest = false;
    const busyRef = { current: false };
    const seqRef = { current: 0 };

    const sendDeferred = createDeferred<{ ok: boolean; error?: string; stale?: boolean }>();
    let sendCalls = 0;
    let verifyCalls = 0;

    const sendPromise = smtp.executeGuardedSmtpAction({
      targetWorkspaceId: 'ws-a',
      canManageSmtp: true,
      isLoading: false,
      isAnyActionRunning: false,
      busyRef,
      seqRef,
      getActiveWorkspaceId: () => 'ws-a',
      isMounted: () => true,
      setActionLoading: (v) => {
        smtpSendingTest = v;
      },
      run: () => {
        sendCalls += 1;
        return sendDeferred.promise;
      },
      onResult: () => {},
    });

    // Simulate programmatic call even if isAnyActionRunning wasn't re-rendered yet; busyRef still blocks
    const blockedVerify = await smtp.executeGuardedSmtpAction({
      targetWorkspaceId: 'ws-a',
      canManageSmtp: true,
      isLoading: false,
      isAnyActionRunning: false,
      busyRef,
      seqRef,
      getActiveWorkspaceId: () => 'ws-a',
      isMounted: () => true,
      setActionLoading: (v) => {
        smtpTesting = v;
      },
      run: async (): Promise<{ ok: boolean; stale?: boolean }> => {
        verifyCalls += 1;
        return { ok: true };
      },
      onResult: () => {},
    });

    expect(blockedVerify).toEqual({ started: false });
    expect(verifyCalls).toBe(0);
    expect(smtpTesting).toBe(false);
    expect(smtpSendingTest).toBe(true);

    sendDeferred.resolve({ ok: false, error: 'SMTP timeout' });
    const sendOutcome = await sendPromise;

    expect(sendOutcome).toEqual({ started: true, stale: false });
    expect(sendCalls).toBe(1);
    expect(smtpSendingTest).toBe(false);
    expect(busyRef.current).toBe(false);
  });

  it('recovers loading state after failures/throws/stale responses/unmount and isolates workspace switches', async () => {
    const smtp = await loadSmtpFormStateUtils();

    // 1. Unexpected thrown rejection recovers loading state & invokes error callback
    let savingFlag = false;
    const busyRef = { current: false };
    const seqRef = { current: 0 };
    const errors: string[] = [];

    const throwOutcome = await smtp.executeGuardedSmtpAction({
      targetWorkspaceId: 'ws-a',
      canManageSmtp: true,
      isLoading: false,
      isAnyActionRunning: false,
      busyRef,
      seqRef,
      getActiveWorkspaceId: () => 'ws-a',
      isMounted: () => true,
      setActionLoading: (v) => {
        savingFlag = v;
      },
      run: async () => {
        throw new Error('Network dropped');
      },
      onResult: () => {},
      onUnexpectedError: (err) => {
        errors.push(err instanceof Error ? err.message : 'unknown');
      },
    });

    expect(throwOutcome).toEqual({ started: true, stale: false });
    expect(savingFlag).toBe(false);
    expect(busyRef.current).toBe(false);
    expect(errors).toEqual(['Network dropped']);

    // 2. Same-workspace stale response skips UI update but still recovers loading state
    let testingFlag = false;
    let resultApplied = false;
    const staleOutcome = await smtp.executeGuardedSmtpAction({
      targetWorkspaceId: 'ws-a',
      canManageSmtp: true,
      isLoading: false,
      isAnyActionRunning: false,
      busyRef,
      seqRef,
      getActiveWorkspaceId: () => 'ws-a',
      isMounted: () => true,
      setActionLoading: (v) => {
        testingFlag = v;
      },
      run: async () => ({ ok: true, stale: true }),
      onResult: () => {
        resultApplied = true;
      },
    });

    expect(staleOutcome).toEqual({ started: true, stale: true });
    expect(resultApplied).toBe(false);
    expect(testingFlag).toBe(false);
    expect(busyRef.current).toBe(false);

    // 3. Workspace switch while ws-a action is in flight resets ws-b cleanly and prevents ws-a from overwriting ws-b
    let activeWorkspaceId = 'ws-a';
    let wsAFeed: string | null = null;
    let wsBFeed: string | null = null;
    let wsTesting = false;
    let wsSaving = false;
    const wsADeferred = createDeferred<{ ok: boolean; stale?: boolean }>();
    const wsBDeferred = createDeferred<{ ok: boolean; stale?: boolean }>();

    const wsAPromise = smtp.executeGuardedSmtpAction({
      targetWorkspaceId: 'ws-a',
      canManageSmtp: true,
      isLoading: false,
      isAnyActionRunning: false,
      busyRef,
      seqRef,
      getActiveWorkspaceId: () => activeWorkspaceId,
      isMounted: () => true,
      setActionLoading: (v) => {
        wsTesting = v;
      },
      run: () => wsADeferred.promise,
      onResult: () => {
        wsAFeed = 'ws-a-done';
      },
    });

    expect(wsTesting).toBe(true);

    // Switch to ws-b (SettingsPage workspace transition resets state & advances seqRef)
    activeWorkspaceId = 'ws-b';
    seqRef.current += 1;
    busyRef.current = false;
    wsTesting = false;
    wsSaving = false;

    // Start action in ws-b while ws-a is still pending
    const wsBPromise = smtp.executeGuardedSmtpAction({
      targetWorkspaceId: 'ws-b',
      canManageSmtp: true,
      isLoading: false,
      isAnyActionRunning: false,
      busyRef,
      seqRef,
      getActiveWorkspaceId: () => activeWorkspaceId,
      isMounted: () => true,
      setActionLoading: (v) => {
        wsSaving = v;
      },
      run: () => wsBDeferred.promise,
      onResult: () => {
        wsBFeed = 'ws-b-done';
      },
    });

    expect(wsSaving).toBe(true);
    expect(busyRef.current).toBe(true);

    // Old ws-a resolves now: must NOT update UI and must NOT clear ws-b's active busyRef/loading
    wsADeferred.resolve({ ok: true });
    const wsAOutcome = await wsAPromise;
    expect(wsAOutcome).toEqual({ started: true, stale: true });
    expect(wsAFeed).toBeNull();
    expect(wsTesting).toBe(false);
    expect(wsSaving).toBe(true);
    expect(busyRef.current).toBe(true);

    // ws-b resolves: applies result and cleans up ws-b loading state
    wsBDeferred.resolve({ ok: true });
    const wsBOutcome = await wsBPromise;
    expect(wsBOutcome).toEqual({ started: true, stale: false });
    expect(wsBFeed).toBe('ws-b-done');
    expect(wsSaving).toBe(false);
    expect(busyRef.current).toBe(false);

    // 4. Component unmount while action is running skips setState after unmount
    let mounted = true;
    let unmountLoadingCalls = 0;
    const unmountDeferred = createDeferred<{ ok: boolean; stale?: boolean }>();
    const unmountPromise = smtp.executeGuardedSmtpAction({
      targetWorkspaceId: 'ws-b',
      canManageSmtp: true,
      isLoading: false,
      isAnyActionRunning: false,
      busyRef,
      seqRef,
      getActiveWorkspaceId: () => activeWorkspaceId,
      isMounted: () => mounted,
      setActionLoading: () => {
        unmountLoadingCalls += 1;
      },
      run: () => unmountDeferred.promise,
      onResult: () => {
        throw new Error('Should not run after unmount');
      },
    });

    expect(unmountLoadingCalls).toBe(1); // setActionLoading(true)
    mounted = false;
    seqRef.current += 1;
    busyRef.current = false;

    unmountDeferred.resolve({ ok: true });
    const unmountOutcome = await unmountPromise;
    expect(unmountOutcome).toEqual({ started: true, stale: true });
    expect(unmountLoadingCalls).toBe(1); // Never called setActionLoading(false) after unmount
  });
});
