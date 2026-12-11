import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../app.js';
import { loadEnv } from '../config/env.js';
import { withWorkspaceTx } from '../db/index.js';
import { writeAuditLog } from '../shared/audit.js';
import {
  bootstrapTestDatabase,
  enablePublicRegistrationForTest,
  teardownTestDatabase,
  type TestDbContext,
} from './setup.js';

interface UserSessionJar {
  userId: string;
  email: string;
  cookies: Record<string, string>;
}

function parseCookies(setCookieHeaders: string[] | string | undefined): Record<string, string> {
  const list = Array.isArray(setCookieHeaders)
    ? setCookieHeaders
    : setCookieHeaders
      ? [setCookieHeaders]
      : [];
  const jar: Record<string, string> = {};
  for (const raw of list) {
    const firstPart = raw.split(';')[0] ?? '';
    const eqIdx = firstPart.indexOf('=');
    if (eqIdx > 0) {
      jar[firstPart.slice(0, eqIdx).trim()] = firstPart.slice(eqIdx + 1).trim();
    }
  }
  return jar;
}

function cookieHeader(jar: Record<string, string>): string {
  return Object.entries(jar)
    .map(([k, v]) => `${k}=${v}`)
    .join('; ');
}

describe('Phase 2 — Workspaces, Invitations & Reconciled 6-Role RBAC Matrix Integration Tests', () => {
  let ctx: TestDbContext;
  let app: ReturnType<typeof createApp>;
  const TRUSTED_ORIGIN = 'https://subvault.example.com';

  let owner: UserSessionJar;
  let admin: UserSessionJar;
  let editor: UserSessionJar;
  let finance: UserSessionJar;
  let member: UserSessionJar;
  let viewer: UserSessionJar;
  let outsider: UserSessionJar;
  let companyWsId: string;

  async function registerHelper(email: string, fullName: string): Promise<UserSessionJar> {
    const res = await request(app)
      .post('/api/v1/auth/register')
      .set('Origin', TRUSTED_ORIGIN)
      .send({ email, password: 'StrongPassword#2026', fullName });
    expect(res.status).toBe(201);
    return {
      userId: res.body.data.user.id,
      email,
      cookies: parseCookies(res.headers['set-cookie']),
    };
  }

  async function inviteAndAccept(
    inviter: UserSessionJar,
    invitee: UserSessionJar,
    role: 'admin' | 'editor' | 'finance' | 'member' | 'viewer'
  ): Promise<void> {
    const inviteRes = await request(app)
      .post(`/api/v1/workspaces/${companyWsId}/invitations`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', cookieHeader(inviter.cookies))
      .set('X-CSRF-Token', inviter.cookies.sv_csrf!)
      .send({ email: invitee.email, role });
    expect(inviteRes.status).toBe(201);
    const token = inviteRes.body.data.inviteToken as string;

    // Outsider cannot hijack another user's invitation token
    const hijackRes = await request(app)
      .post(`/api/v1/invitations/${token}/accept`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', cookieHeader(outsider.cookies))
      .set('X-CSRF-Token', outsider.cookies.sv_csrf!);
    expect(hijackRes.status).toBe(403);

    // Intended invitee accepts cleanly
    const acceptRes = await request(app)
      .post(`/api/v1/invitations/${token}/accept`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', cookieHeader(invitee.cookies))
      .set('X-CSRF-Token', invitee.cookies.sv_csrf!);
    expect(acceptRes.status).toBe(200);
    expect(acceptRes.body.data.role).toBe(role);

    // Reusing single-use token fails
    const replayRes = await request(app)
      .post(`/api/v1/invitations/${token}/accept`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', cookieHeader(invitee.cookies))
      .set('X-CSRF-Token', invitee.cookies.sv_csrf!);
    expect(replayRes.status).toBe(404);
  }

  beforeAll(async () => {
    ctx = await bootstrapTestDatabase();
    await enablePublicRegistrationForTest(ctx);
    const env = loadEnv({
      NODE_ENV: 'test',
      PORT: '4000',
      HOST: '127.0.0.1',
      TRUST_PROXY_HOPS: '2',
      CORS_ORIGIN: TRUSTED_ORIGIN,
      DATABASE_URL: ctx.appUrl,
      COOKIE_SECURE: 'false',
      AUTH_RATE_LIMIT_MAX: '100',
      LOG_LEVEL: 'silent',
    });
    app = createApp({ env, dbRuntime: ctx.appRuntime });

    owner = await registerHelper('owner@acme.test', 'Acme Owner');
    admin = await registerHelper('admin@acme.test', 'Acme Admin');
    editor = await registerHelper('editor@acme.test', 'Acme Editor');
    finance = await registerHelper('finance@acme.test', 'Acme Finance');
    member = await registerHelper('member@acme.test', 'Acme Member');
    viewer = await registerHelper('viewer@acme.test', 'Acme Viewer');
    outsider = await registerHelper('outsider@other.test', 'External User');

    // Owner creates Company workspace
    const createWs = await request(app)
      .post('/api/v1/workspaces')
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', cookieHeader(owner.cookies))
      .set('X-CSRF-Token', owner.cookies.sv_csrf!)
      .send({ name: 'Acme Cloud Operations', defaultCurrency: 'EUR' });

    expect(createWs.status).toBe(201);
    expect(createWs.body.data.type).toBe('company');
    expect(createWs.body.data.role).toBe('owner');
    companyWsId = createWs.body.data.id;

    // Invite all 5 additional roles into Company workspace
    await inviteAndAccept(owner, admin, 'admin');
    await inviteAndAccept(admin, editor, 'editor');
    await inviteAndAccept(admin, finance, 'finance');
    await inviteAndAccept(admin, member, 'member');
    await inviteAndAccept(admin, viewer, 'viewer');

    // Insert a secret audit event to test finance audit log filtering vs owner/admin visibility
    await withWorkspaceTx(ctx.appRuntime.db, companyWsId, async (tx) => {
      await writeAuditLog(tx, {
        workspaceId: companyWsId,
        actorUserId: owner.userId,
        action: 'secret.revealed',
        entityType: 'secret',
        afterState: { secretName: 'AWS Root Key', apiSecret: 'SHOULD_BE_REDACTED' },
        requestId: 'req_secret_audit_test',
      });
    });
  });

  afterAll(async () => {
    if (ctx) {
      await teardownTestDatabase(ctx);
    }
  });

  it('persists workspace switching on session and blocks outsider cross-workspace access', async () => {
    const switchRes = await request(app)
      .post(`/api/v1/workspaces/${companyWsId}/switch`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', cookieHeader(owner.cookies))
      .set('X-CSRF-Token', owner.cookies.sv_csrf!);
    expect(switchRes.status).toBe(200);
    expect(switchRes.body.data.activeWorkspaceId).toBe(companyWsId);

    const meRes = await request(app)
      .get('/api/v1/auth/me')
      .set('Cookie', cookieHeader(owner.cookies));
    expect(meRes.status).toBe(200);
    expect(meRes.body.data.activeWorkspaceId).toBe(companyWsId);

    // Outsider cannot view workspace, members, or audit logs
    const outsiderGet = await request(app)
      .get(`/api/v1/workspaces/${companyWsId}`)
      .set('Cookie', cookieHeader(outsider.cookies));
    expect(outsiderGet.status).toBe(403);
  });

  it('enforces the reconciled 6-role RBAC matrix across auth, workspace, member, and audit endpoints', async () => {
    // 0. Editor user can log in, fetch /auth/me, and list /workspaces without crashing
    const editorLogin = await request(app)
      .post('/api/v1/auth/login')
      .set('Origin', TRUSTED_ORIGIN)
      .send({ email: editor.email, password: 'StrongPassword#2026' });
    expect(editorLogin.status).toBe(200);
    const editorWsEntry = (
      editorLogin.body.data.workspaces as Array<{ id: string; role: string; permissions: string[] }>
    ).find((w) => w.id === companyWsId);
    expect(editorWsEntry?.role).toBe('editor');
    expect(editorWsEntry?.permissions).toHaveLength(8);
    expect(editorWsEntry?.permissions).not.toContain('workspace:manage_settings');

    const editorMe = await request(app)
      .get('/api/v1/auth/me')
      .set('Cookie', cookieHeader(editor.cookies));
    expect(editorMe.status).toBe(200);

    const editorWorkspaces = await request(app)
      .get('/api/v1/workspaces')
      .set('Cookie', cookieHeader(editor.cookies));
    expect(editorWorkspaces.status).toBe(200);

    // 1. workspace:read (GET /:wid & GET /:wid/members) -> allowed for ALL 6 roles
    for (const actor of [owner, admin, editor, finance, member, viewer]) {
      const wsRes = await request(app)
        .get(`/api/v1/workspaces/${companyWsId}`)
        .set('Cookie', cookieHeader(actor.cookies));
      expect(wsRes.status).toBe(200);

      const memRes = await request(app)
        .get(`/api/v1/workspaces/${companyWsId}/members`)
        .set('Cookie', cookieHeader(actor.cookies));
      expect(memRes.status).toBe(200);
      expect(memRes.body.data).toHaveLength(6);
    }

    // 2. workspace:manage_settings (PATCH /:wid) -> owner & admin ONLY; editor/finance/member/viewer -> 403
    for (const allowed of [owner, admin]) {
      const res = await request(app)
        .patch(`/api/v1/workspaces/${companyWsId}`)
        .set('Origin', TRUSTED_ORIGIN)
        .set('Cookie', cookieHeader(allowed.cookies))
        .set('X-CSRF-Token', allowed.cookies.sv_csrf!)
        .send({ name: `Acme Cloud Ops (${allowed.email.split('@')[0]})` });
      expect(res.status).toBe(200);
    }
    for (const denied of [editor, finance, member, viewer]) {
      const res = await request(app)
        .patch(`/api/v1/workspaces/${companyWsId}`)
        .set('Origin', TRUSTED_ORIGIN)
        .set('Cookie', cookieHeader(denied.cookies))
        .set('X-CSRF-Token', denied.cookies.sv_csrf!)
        .send({ name: 'Unauthorized Rename' });
      expect(res.status).toBe(403);
    }

    // 3. workspace:manage_members (POST /:wid/invitations) -> editor/finance/member/viewer denied; admin cannot invite admin
    for (const denied of [editor, finance, member, viewer]) {
      const res = await request(app)
        .post(`/api/v1/workspaces/${companyWsId}/invitations`)
        .set('Origin', TRUSTED_ORIGIN)
        .set('Cookie', cookieHeader(denied.cookies))
        .set('X-CSRF-Token', denied.cookies.sv_csrf!)
        .send({ email: 'newperson@acme.test', role: 'viewer' });
      expect(res.status).toBe(403);
    }
    const adminInviteAdmin = await request(app)
      .post(`/api/v1/workspaces/${companyWsId}/invitations`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', cookieHeader(admin.cookies))
      .set('X-CSRF-Token', admin.cookies.sv_csrf!)
      .send({ email: 'another-admin@acme.test', role: 'admin' });
    expect(adminInviteAdmin.status).toBe(403);

    // 4. audit:read (GET /:wid/audit-logs) -> owner/admin see all (including redacted secret audits);
    //    finance sees non-secret audits only; editor, member & viewer denied (403)
    const ownerAudits = await request(app)
      .get(`/api/v1/workspaces/${companyWsId}/audit-logs`)
      .set('Cookie', cookieHeader(owner.cookies));
    expect(ownerAudits.status).toBe(200);
    const secretAudit = (ownerAudits.body.data as Array<{ action: string; afterState: any }>).find(
      (a) => a.action === 'secret.revealed'
    );
    expect(secretAudit).toBeDefined();
    expect(secretAudit!.afterState.apiSecret).toBe('[REDACTED]');

    const financeAudits = await request(app)
      .get(`/api/v1/workspaces/${companyWsId}/audit-logs`)
      .set('Cookie', cookieHeader(finance.cookies));
    expect(financeAudits.status).toBe(200);
    expect(
      (financeAudits.body.data as Array<{ action: string }>).some((a) =>
        a.action.startsWith('secret.')
      )
    ).toBe(false);

    for (const denied of [editor, member, viewer]) {
      const res = await request(app)
        .get(`/api/v1/workspaces/${companyWsId}/audit-logs`)
        .set('Cookie', cookieHeader(denied.cookies));
      expect(res.status).toBe(403);
    }
  });

  it('enforces owner_ops governance (protects last owner, blocks admin from demoting/archiving)', async () => {
    // Admin cannot demote owner or promote member to admin
    const adminDemoteOwner = await request(app)
      .patch(`/api/v1/workspaces/${companyWsId}/members/${owner.userId}`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', cookieHeader(admin.cookies))
      .set('X-CSRF-Token', admin.cookies.sv_csrf!)
      .send({ role: 'viewer' });
    expect(adminDemoteOwner.status).toBe(403);

    const adminPromoteAdmin = await request(app)
      .patch(`/api/v1/workspaces/${companyWsId}/members/${member.userId}`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', cookieHeader(admin.cookies))
      .set('X-CSRF-Token', admin.cookies.sv_csrf!)
      .send({ role: 'admin' });
    expect(adminPromoteAdmin.status).toBe(403);

    // Admin CAN change viewer -> editor -> member, but cannot promote editor -> admin
    const adminUpdateViewerToEditor = await request(app)
      .patch(`/api/v1/workspaces/${companyWsId}/members/${viewer.userId}`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', cookieHeader(admin.cookies))
      .set('X-CSRF-Token', admin.cookies.sv_csrf!)
      .send({ role: 'editor' });
    expect(adminUpdateViewerToEditor.status).toBe(200);
    expect(adminUpdateViewerToEditor.body.data.role).toBe('editor');
    expect(adminUpdateViewerToEditor.body.data.permissions).toHaveLength(8);

    const adminPromoteEditorToAdmin = await request(app)
      .patch(`/api/v1/workspaces/${companyWsId}/members/${editor.userId}`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', cookieHeader(admin.cookies))
      .set('X-CSRF-Token', admin.cookies.sv_csrf!)
      .send({ role: 'admin' });
    expect(adminPromoteEditorToAdmin.status).toBe(403);

    const adminUpdateViewer = await request(app)
      .patch(`/api/v1/workspaces/${companyWsId}/members/${viewer.userId}`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', cookieHeader(admin.cookies))
      .set('X-CSRF-Token', admin.cookies.sv_csrf!)
      .send({ role: 'member' });
    expect(adminUpdateViewer.status).toBe(200);
    expect(adminUpdateViewer.body.data.role).toBe('member');

    // Even owner cannot demote or remove the LAST owner (409 LAST_OWNER_PROTECTED)
    const demoteLastOwner = await request(app)
      .patch(`/api/v1/workspaces/${companyWsId}/members/${owner.userId}`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', cookieHeader(owner.cookies))
      .set('X-CSRF-Token', owner.cookies.sv_csrf!)
      .send({ role: 'admin' });
    expect(demoteLastOwner.status).toBe(409);
    expect(demoteLastOwner.body.error.code).toBe('LAST_OWNER_PROTECTED');

    const removeLastOwner = await request(app)
      .delete(`/api/v1/workspaces/${companyWsId}/members/${owner.userId}`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', cookieHeader(owner.cookies))
      .set('X-CSRF-Token', owner.cookies.sv_csrf!);
    expect(removeLastOwner.status).toBe(409);
    expect(removeLastOwner.body.error.code).toBe('LAST_OWNER_PROTECTED');

    // Admin cannot archive workspace; owner CAN archive workspace
    const adminArchive = await request(app)
      .post(`/api/v1/workspaces/${companyWsId}/archive`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', cookieHeader(admin.cookies))
      .set('X-CSRF-Token', admin.cookies.sv_csrf!);
    expect(adminArchive.status).toBe(403);

    const ownerArchive = await request(app)
      .post(`/api/v1/workspaces/${companyWsId}/archive`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', cookieHeader(owner.cookies))
      .set('X-CSRF-Token', owner.cookies.sv_csrf!);
    expect(ownerArchive.status).toBe(200);
    expect(ownerArchive.body.data.archivedAt).toBeTruthy();

    // Subsequent mutations on archived workspace are rejected (403 WORKSPACE_ARCHIVED)
    const editArchived = await request(app)
      .patch(`/api/v1/workspaces/${companyWsId}`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', cookieHeader(owner.cookies))
      .set('X-CSRF-Token', owner.cookies.sv_csrf!)
      .send({ name: 'Should Fail' });
    expect(editArchived.status).toBe(403);
    expect(editArchived.body.error.code).toBe('WORKSPACE_ARCHIVED');
  });
});
