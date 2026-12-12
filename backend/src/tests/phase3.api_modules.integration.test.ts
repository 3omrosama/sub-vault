import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../app.js';
import { loadEnv } from '../config/env.js';
import {
  bootstrapTestDatabase,
  enablePublicRegistrationForTest,
  teardownTestDatabase,
  type TestDbContext,
} from './setup.js';

interface SessionJar {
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

describe('Phase 3–7 — Full Domain Modules, Storage, Finance, Migration & RBAC/RLS Tests', () => {
  let ctx: TestDbContext;
  let app: ReturnType<typeof createApp>;
  let uploadDir: string;
  const TRUSTED_ORIGIN = 'http://192.168.2.251:1721';

  let owner: SessionJar;
  let editor: SessionJar;
  let member: SessionJar;
  let viewer: SessionJar;
  let outsider: SessionJar;
  let workspaceId: string;
  let workspaceBId: string;

  async function registerUser(email: string, fullName: string): Promise<SessionJar> {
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
    inviter: SessionJar,
    invitee: SessionJar,
    role: 'admin' | 'editor' | 'finance' | 'member' | 'viewer'
  ): Promise<void> {
    const inviteRes = await request(app)
      .post(`/api/v1/workspaces/${workspaceId}/invitations`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', cookieHeader(inviter.cookies))
      .set('X-CSRF-Token', inviter.cookies.sv_csrf!)
      .send({ email: invitee.email, role });
    expect(inviteRes.status).toBe(201);

    const acceptRes = await request(app)
      .post(`/api/v1/invitations/${inviteRes.body.data.inviteToken}/accept`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', cookieHeader(invitee.cookies))
      .set('X-CSRF-Token', invitee.cookies.sv_csrf!);
    expect(acceptRes.status).toBe(200);
  }

  beforeAll(async () => {
    uploadDir = fs.mkdtempSync(path.join(os.tmpdir(), 'subvault-uploads-test-'));
    ctx = await bootstrapTestDatabase();
    await enablePublicRegistrationForTest(ctx);
    const env = loadEnv({
      NODE_ENV: 'production',
      PORT: '4000',
      HOST: '127.0.0.1',
      TRUST_PROXY_HOPS: '1',
      CORS_ORIGIN: TRUSTED_ORIGIN,
      PUBLIC_APP_URL: TRUSTED_ORIGIN,
      DATABASE_URL: ctx.appUrl,
      JWT_SECRET: 'test_jwt_secret_minimum_thirty_two_characters_long_001',
      COOKIE_SECRET: 'test_cookie_secret_minimum_thirty_two_characters_long_002',
      VAULT_KEK: 'test_vault_kek_secret_minimum_thirty_two_characters_long_003',
      COOKIE_SECURE: 'false',
      STORAGE_DRIVER: 'local',
      LOCAL_UPLOAD_DIR: uploadDir,
      AUTH_RATE_LIMIT_MAX: '200',
      LOG_LEVEL: 'silent',
    });
    app = createApp({ env, dbRuntime: ctx.appRuntime });

    owner = await registerUser('owner@subvault.local', 'CasaOS Owner');
    editor = await registerUser('editor@subvault.local', 'Team Editor');
    member = await registerUser('member@subvault.local', 'Team Member');
    viewer = await registerUser('viewer@subvault.local', 'Read Only Viewer');
    outsider = await registerUser('outsider@other.local', 'Other Tenant');

    const meOwner = await request(app)
      .get('/api/v1/auth/me')
      .set('Cookie', cookieHeader(owner.cookies));
    expect(meOwner.status).toBe(200);
    workspaceId = meOwner.body.data.activeWorkspaceId;

    const createCompany = await request(app)
      .post('/api/v1/workspaces')
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', cookieHeader(owner.cookies))
      .set('X-CSRF-Token', owner.cookies.sv_csrf!)
      .send({ name: 'Atlas Engineering Ops', defaultCurrency: 'USD' });
    expect(createCompany.status).toBe(201);
    workspaceId = createCompany.body.data.id;

    await inviteAndAccept(owner, editor, 'editor');
    await inviteAndAccept(owner, member, 'member');
    await inviteAndAccept(owner, viewer, 'viewer');

    const meOutsider = await request(app)
      .get('/api/v1/auth/me')
      .set('Cookie', cookieHeader(outsider.cookies));
    workspaceBId = meOutsider.body.data.activeWorkspaceId;
  });

  afterAll(async () => {
    fs.rmSync(uploadDir, { recursive: true, force: true });
    if (ctx) {
      await teardownTestDatabase(ctx);
    }
  });

  it('supports plain HTTP LAN CORS origins with COOKIE_SECURE=false in production', () => {
    const lanEnv = loadEnv({
      NODE_ENV: 'production',
      CORS_ORIGIN: 'http://192.168.2.251:1721',
      PUBLIC_APP_URL: 'http://192.168.2.251:1721',
      DATABASE_URL: ctx.appUrl,
      JWT_SECRET: 'prod_lan_jwt_secret_minimum_thirty_two_characters_long_001',
      COOKIE_SECRET: 'prod_lan_cookie_secret_minimum_thirty_two_characters_long_002',
      VAULT_KEK: 'prod_lan_vault_kek_secret_minimum_thirty_two_characters_003',
      COOKIE_SECURE: 'false',
    });
    expect(lanEnv.COOKIE_SECURE).toBe(false);
    expect(lanEnv.CORS_ORIGIN).toBe('http://192.168.2.251:1721');
  });

  it('executes Catalog CRUD, PCI payment validation, and provider delete guard cleanly', async () => {
    // 1. Default categories seeded with slug
    const listCatRes = await request(app)
      .get(`/api/v1/workspaces/${workspaceId}/categories`)
      .set('Cookie', cookieHeader(owner.cookies));
    expect(listCatRes.status).toBe(200);
    const domainCat = (listCatRes.body.data as Array<{ id: string; slug?: string }>).find(
      (c) => c.slug === 'cat_domains'
    );
    expect(domainCat).toBeDefined();

    // Create + Delete custom category cleanly
    const createCatRes = await request(app)
      .post(`/api/v1/workspaces/${workspaceId}/categories`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', cookieHeader(owner.cookies))
      .set('X-CSRF-Token', owner.cookies.sv_csrf!)
      .send({ name: 'Observability', nameAr: 'المراقبة', color: '#0EA5E9', icon: 'Activity' });
    expect(createCatRes.status).toBe(201);
    const customCatId = createCatRes.body.data.id;

    // 2. Reject raw PAN / CVV in payment methods
    const badPmRes = await request(app)
      .post(`/api/v1/workspaces/${workspaceId}/payment-methods`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', cookieHeader(owner.cookies))
      .set('X-CSRF-Token', owner.cookies.sv_csrf!)
      .send({
        name: 'Unsafe Card',
        type: 'Credit Card',
        reference: '4532123456789012',
        currency: 'USD',
      });
    expect(badPmRes.status).toBe(400);

    // 3. Create 2 payment methods & confirm single default atomicity
    const pm1 = await request(app)
      .post(`/api/v1/workspaces/${workspaceId}/payment-methods`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', cookieHeader(owner.cookies))
      .set('X-CSRF-Token', owner.cookies.sv_csrf!)
      .send({
        name: 'Corporate Visa',
        type: 'Credit Card',
        reference: 'Visa ending 4821',
        last4: '4821',
        cardBrand: 'Visa',
        currency: 'USD',
        isDefault: true,
      });
    expect(pm1.status).toBe(201);

    const pm2 = await request(app)
      .post(`/api/v1/workspaces/${workspaceId}/payment-methods`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', cookieHeader(owner.cookies))
      .set('X-CSRF-Token', owner.cookies.sv_csrf!)
      .send({
        name: 'Euro Debit',
        type: 'Debit Card',
        reference: 'Mastercard ending 9901',
        last4: '9901',
        cardBrand: 'Mastercard',
        currency: 'EUR',
        isDefault: true,
      });
    expect(pm2.status).toBe(201);

    const pmsRes = await request(app)
      .get(`/api/v1/workspaces/${workspaceId}/payment-methods`)
      .set('Cookie', cookieHeader(owner.cookies));
    const defaults = (pmsRes.body.data as Array<{ id: string; isDefault: boolean }>).filter(
      (p) => p.isDefault
    );
    expect(defaults).toHaveLength(1);
    expect(defaults[0]!.id).toBe(pm2.body.data.id);

    // 4. Create Provider + Subscription linked to custom category + provider
    const provRes = await request(app)
      .post(`/api/v1/workspaces/${workspaceId}/providers`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', cookieHeader(owner.cookies))
      .set('X-CSRF-Token', owner.cookies.sv_csrf!)
      .send({
        name: 'Datadog',
        logoText: 'DD',
        logoColor: '#632CA6',
        website: 'https://datadoghq.com',
        categoryId: customCatId,
      });
    expect(provRes.status).toBe(201);
    const providerId = provRes.body.data.id;

    const subRes = await request(app)
      .post(`/api/v1/workspaces/${workspaceId}/subscriptions`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', cookieHeader(owner.cookies))
      .set('X-CSRF-Token', owner.cookies.sv_csrf!)
      .send({
        name: 'Datadog Pro Monitoring',
        categoryId: customCatId,
        providerId,
        status: 'Active',
        price: 120,
        taxAndFees: 5,
        currency: 'EUR',
        billingCycle: 'Monthly',
        purchaseDate: '2026-01-01',
        startDate: '2026-01-01',
        lastPaymentDate: '2026-12-01',
        nextRenewalDate: '2027-01-01',
        expirationDate: '2027-01-01',
        autoRenewal: true,
        paymentMethodId: pm2.body.data.id,
        owner: 'Company',
      });
    expect(subRes.status).toBe(201);
    const subId = subRes.body.data.subscription.id;

    // Deleting provider linked to active subscription must fail with 409
    const blockedDelProv = await request(app)
      .delete(`/api/v1/workspaces/${workspaceId}/providers/${providerId}`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', cookieHeader(owner.cookies))
      .set('X-CSRF-Token', owner.cookies.sv_csrf!);
    expect(blockedDelProv.status).toBe(409);

    // Deleting custom category reassigns subscription to cat_other
    const delCatRes = await request(app)
      .delete(`/api/v1/workspaces/${workspaceId}/categories/${customCatId}`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', cookieHeader(owner.cookies))
      .set('X-CSRF-Token', owner.cookies.sv_csrf!);
    expect(delCatRes.status).toBe(200);

    const subDetailAfterCatDel = await request(app)
      .get(`/api/v1/workspaces/${workspaceId}/subscriptions/${subId}`)
      .set('Cookie', cookieHeader(owner.cookies));
    expect(subDetailAfterCatDel.status).toBe(200);

    // Record renewal payment -> historical FX snapshot + immutable payment_record
    const renewRes = await request(app)
      .post(`/api/v1/workspaces/${workspaceId}/subscriptions/${subId}/payments`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', cookieHeader(owner.cookies))
      .set('X-CSRF-Token', owner.cookies.sv_csrf!)
      .send({
        paidDate: '2026-12-09',
        amount: 125,
        taxAndFees: 5,
        invoiceNumber: 'INV-DD-2026-12',
        paymentMethodId: pm2.body.data.id,
        notes: 'December renewal payment',
      });
    expect(renewRes.status).toBe(201);
    expect(renewRes.body.data.paymentRecord.totalAmount).toBe(130);
    expect(renewRes.body.data.subscription.nextRenewalDate).toBe('2027-01-09');

    // Member cannot delete subscriptions (403); Owner soft-deletes subscription cleanly
    const memberDel = await request(app)
      .delete(`/api/v1/workspaces/${workspaceId}/subscriptions/${subId}`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', cookieHeader(member.cookies))
      .set('X-CSRF-Token', member.cookies.sv_csrf!);
    expect(memberDel.status).toBe(403);

    const ownerDel = await request(app)
      .delete(`/api/v1/workspaces/${workspaceId}/subscriptions/${subId}`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', cookieHeader(owner.cookies))
      .set('X-CSRF-Token', owner.cookies.sv_csrf!);
    expect(ownerDel.status).toBe(200);

    // Soft-deleted sub is excluded from active list while immutable payments remain intact
    const listSubs = await request(app)
      .get(`/api/v1/workspaces/${workspaceId}/subscriptions`)
      .set('Cookie', cookieHeader(owner.cookies));
    expect(
      (listSubs.body.data as Array<{ id: string }>).some((s) => s.id === subId)
    ).toBe(false);

    const paymentsList = await request(app)
      .get(`/api/v1/workspaces/${workspaceId}/payments`)
      .set('Cookie', cookieHeader(owner.cookies));
    expect(paymentsList.status).toBe(200);
    expect(
      (paymentsList.body.data as Array<{ subscriptionId: string; totalAmount: number }>).some(
        (p) => p.subscriptionId === subId && p.totalAmount === 130
      )
    ).toBe(true);

    // Now provider can be safely soft-deleted since no active subscriptions remain
    const delProvOk = await request(app)
      .delete(`/api/v1/workspaces/${workspaceId}/providers/${providerId}`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', cookieHeader(owner.cookies))
      .set('X-CSRF-Token', owner.cookies.sv_csrf!);
    expect(delProvOk.status).toBe(200);
  });

  it('uploads & downloads attachments, manages IT assets, obligations, settings FX history, notifications & backup migration', async () => {
    // Seed a subscription via slug category for attachment + asset linking
    const provRes = await request(app)
      .post(`/api/v1/workspaces/${workspaceId}/providers`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', cookieHeader(owner.cookies))
      .set('X-CSRF-Token', owner.cookies.sv_csrf!)
      .send({ name: 'Hetzner', logoText: 'HZ', logoColor: '#D50C2D', categoryId: 'cat_hosting_vps' });
    expect(provRes.status).toBe(201);
    const hetznerId = provRes.body.data.id;

    const todayStr = new Date().toISOString().slice(0, 10);
    const soonDate = new Date(Date.now() + 5 * 86_400_000).toISOString().slice(0, 10);

    const subRes = await request(app)
      .post(`/api/v1/workspaces/${workspaceId}/subscriptions`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', cookieHeader(owner.cookies))
      .set('X-CSRF-Token', owner.cookies.sv_csrf!)
      .send({
        name: 'Hetzner Cloud AX41',
        categoryId: 'cat_hosting_vps',
        providerId: hetznerId,
        status: 'Active',
        price: 49,
        taxAndFees: 0,
        currency: 'EUR',
        billingCycle: 'Monthly',
        purchaseDate: todayStr,
        startDate: todayStr,
        lastPaymentDate: todayStr,
        nextRenewalDate: soonDate,
        expirationDate: soonDate,
        autoRenewal: true,
        owner: 'Company',
        reminderDays: [30, 14, 7, 3, 1],
      });
    expect(subRes.status).toBe(201);
    const subId = subRes.body.data.subscription.id;

    // 1. Attachment upload + binary download + SHA-256 verification
    const pdfBytes = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n', 'utf8');
    const expectedSha = crypto.createHash('sha256').update(pdfBytes).digest('hex');

    const uploadRes = await request(app)
      .post(`/api/v1/workspaces/${workspaceId}/subscriptions/${subId}/attachments`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', cookieHeader(owner.cookies))
      .set('X-CSRF-Token', owner.cookies.sv_csrf!)
      .send({
        fileName: '../../invoice-hetzner.pdf',
        mimeType: 'application/pdf',
        dataBase64: `data:application/pdf;base64,${pdfBytes.toString('base64')}`,
      });
    expect(uploadRes.status).toBe(201);
    expect(uploadRes.body.data.fileName).toBe('invoice-hetzner.pdf');
    expect(uploadRes.body.data.sha256Checksum).toBe(expectedSha);

    const downloadRes = await request(app)
      .get(`/api/v1/workspaces/${workspaceId}/attachments/${uploadRes.body.data.id}/content`)
      .set('Cookie', cookieHeader(owner.cookies));
    expect(downloadRes.status).toBe(200);
    expect(downloadRes.headers['x-content-type-options']).toBe('nosniff');
    expect(Buffer.from(downloadRes.body).toString('utf8')).toBe(pdfBytes.toString('utf8'));

    // 2. Assets module (server + IP + subscription link + lifecycle events)
    const assetRes = await request(app)
      .post(`/api/v1/workspaces/${workspaceId}/assets`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', cookieHeader(owner.cookies))
      .set('X-CSRF-Token', owner.cookies.sv_csrf!)
      .send({
        assetType: 'server',
        name: 'prod-eu-01.atlas.dev',
        providerId: hetznerId,
        environment: 'production',
        expirationDate: soonDate,
        autoRenewal: true,
        server: {
          providerName: 'Hetzner',
          hostname: 'prod-eu-01.atlas.dev',
          publicIp: '138.201.44.10',
          operatingSystem: 'Ubuntu 24.04 LTS',
          location: 'Falkenstein, DE',
          serviceExpiration: soonDate,
        },
      });
    expect(assetRes.status).toBe(201);
    const assetId = assetRes.body.data.id;

    const ipRes = await request(app)
      .post(`/api/v1/workspaces/${workspaceId}/assets/ips`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', cookieHeader(owner.cookies))
      .set('X-CSRF-Token', owner.cookies.sv_csrf!)
      .send({
        assetId,
        providerId: hetznerId,
        ipAddress: '138.201.44.11',
        ipVersion: 4,
        assignmentType: 'floating',
        isPrimary: false,
      });
    expect(ipRes.status).toBe(201);

    const linkRes = await request(app)
      .post(`/api/v1/workspaces/${workspaceId}/assets/${assetId}/links`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', cookieHeader(owner.cookies))
      .set('X-CSRF-Token', owner.cookies.sv_csrf!)
      .send({ subscriptionId: subId, relationshipRole: 'hosted_on' });
    expect(linkRes.status).toBe(201);

    const eventsRes = await request(app)
      .get(`/api/v1/workspaces/${workspaceId}/assets/${assetId}/events`)
      .set('Cookie', cookieHeader(owner.cookies));
    expect(eventsRes.status).toBe(200);
    expect(eventsRes.body.data.length).toBeGreaterThanOrEqual(2);

    // 3. Finance: Expected, Actual, Obligations + Settings FX rate update without GiST overlap
    const expectedRes = await request(app)
      .get(`/api/v1/workspaces/${workspaceId}/finance/expected-expenses`)
      .set('Cookie', cookieHeader(owner.cookies));
    expect(expectedRes.status).toBe(200);
    expect(expectedRes.body.data.length).toBeGreaterThanOrEqual(1);

    const actualRes = await request(app)
      .get(`/api/v1/workspaces/${workspaceId}/finance/actual-expenses`)
      .set('Cookie', cookieHeader(owner.cookies));
    expect(actualRes.status).toBe(200);

    const obRes = await request(app)
      .post(`/api/v1/workspaces/${workspaceId}/finance/obligations`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', cookieHeader(owner.cookies))
      .set('X-CSRF-Token', owner.cookies.sv_csrf!)
      .send({
        subscriptionId: subId,
        title: 'Hetzner Setup Fee',
        obligationType: 'unpaid_invoice',
        dueDate: soonDate,
        amountDue: 100,
        taxAndFees: 0,
        currency: 'EUR',
      });
    expect(obRes.status).toBe(201);

    const payObRes = await request(app)
      .post(`/api/v1/workspaces/${workspaceId}/finance/obligations/${obRes.body.data.id}/pay`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', cookieHeader(owner.cookies))
      .set('X-CSRF-Token', owner.cookies.sv_csrf!)
      .send({ paidDate: todayStr, amountPaid: 100 });
    expect(payObRes.status).toBe(200);
    expect(payObRes.body.data.obligation.status).toBe('settled');

    const settingsRes1 = await request(app)
      .patch(`/api/v1/workspaces/${workspaceId}/settings`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', cookieHeader(owner.cookies))
      .set('X-CSRF-Token', owner.cookies.sv_csrf!)
      .send({
        defaultCurrency: 'EUR',
        exchangeRates: {
          enabled: true,
          baseCurrency: 'EUR',
          ratesPerUSD: { USD: 1, EUR: 0.91, EGP: 49.8, SAR: 3.75, GBP: 0.78 },
        },
      });
    expect(settingsRes1.status).toBe(200);

    // Updating rates a second time on the SAME day must cleanly close previous range without GiST overlap
    const settingsRes2 = await request(app)
      .patch(`/api/v1/workspaces/${workspaceId}/settings`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', cookieHeader(owner.cookies))
      .set('X-CSRF-Token', owner.cookies.sv_csrf!)
      .send({
        exchangeRates: {
          ratesPerUSD: { EUR: 0.93 },
        },
      });
    expect(settingsRes2.status).toBe(200);
    expect(settingsRes2.body.data.exchangeRates.ratesPerUSD.EUR).toBe(0.93);

    // 4. Notifications generation + read/dismiss + Viewer write denial + Cross-tenant RLS block
    const notifRes = await request(app)
      .get(`/api/v1/workspaces/${workspaceId}/notifications`)
      .set('Cookie', cookieHeader(owner.cookies));
    expect(notifRes.status).toBe(200);
    expect(notifRes.body.data.items.length).toBeGreaterThanOrEqual(1);
    const notifId = notifRes.body.data.items[0].id as string;

    const readNotif = await request(app)
      .post(`/api/v1/workspaces/${workspaceId}/notifications/${notifId}/read`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', cookieHeader(owner.cookies))
      .set('X-CSRF-Token', owner.cookies.sv_csrf!);
    expect(readNotif.status).toBe(200);

    // Editor (Option A least-privilege baseline): operational writes allowed, privileged/delete/finance-write/SMTP denied (403, never 500)
    const editorCreateSub = await request(app)
      .post(`/api/v1/workspaces/${workspaceId}/subscriptions`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', cookieHeader(editor.cookies))
      .set('X-CSRF-Token', editor.cookies.sv_csrf!)
      .send({
        name: 'Editor Managed Monitor',
        categoryId: 'cat_domains',
        providerId: hetznerId,
        price: 15,
        currency: 'USD',
        billingCycle: 'Monthly',
        purchaseDate: todayStr,
        startDate: todayStr,
        nextRenewalDate: soonDate,
        expirationDate: soonDate,
      });
    expect(editorCreateSub.status).toBe(201);
    const editorSubId = editorCreateSub.body.data.subscription.id as string;

    const editorDeleteSub = await request(app)
      .delete(`/api/v1/workspaces/${workspaceId}/subscriptions/${editorSubId}`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', cookieHeader(editor.cookies))
      .set('X-CSRF-Token', editor.cookies.sv_csrf!);
    expect(editorDeleteSub.status).toBe(403);

    const editorManageCategory = await request(app)
      .post(`/api/v1/workspaces/${workspaceId}/categories`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', cookieHeader(editor.cookies))
      .set('X-CSRF-Token', editor.cookies.sv_csrf!)
      .send({ name: 'Blocked Cat', nameAr: 'محظور', color: '#EF4444', icon: 'Lock' });
    expect(editorManageCategory.status).toBe(403);

    const editorRecordPayment = await request(app)
      .post(`/api/v1/workspaces/${workspaceId}/subscriptions/${editorSubId}/payments`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', cookieHeader(editor.cookies))
      .set('X-CSRF-Token', editor.cookies.sv_csrf!)
      .send({ paidDate: todayStr, amount: 15 });
    expect(editorRecordPayment.status).toBe(403);

    const editorWorkspaceSettings = await request(app)
      .patch(`/api/v1/workspaces/${workspaceId}/settings`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', cookieHeader(editor.cookies))
      .set('X-CSRF-Token', editor.cookies.sv_csrf!)
      .send({ defaultCurrency: 'GBP' });
    expect(editorWorkspaceSettings.status).toBe(403);

    const editorSmtpRead = await request(app)
      .get(`/api/v1/workspaces/${workspaceId}/smtp`)
      .set('Cookie', cookieHeader(editor.cookies));
    expect(editorSmtpRead.status).toBe(403);

    // Viewer cannot create subscriptions
    const viewerWrite = await request(app)
      .post(`/api/v1/workspaces/${workspaceId}/subscriptions`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', cookieHeader(viewer.cookies))
      .set('X-CSRF-Token', viewer.cookies.sv_csrf!)
      .send({
        name: 'Should Fail',
        categoryId: 'cat_domains',
        providerId: hetznerId,
        price: 10,
        currency: 'USD',
        billingCycle: 'Monthly',
        purchaseDate: todayStr,
        startDate: todayStr,
        nextRenewalDate: soonDate,
        expirationDate: soonDate,
      });
    expect(viewerWrite.status).toBe(403);

    // Outsider (Workspace B) cannot read Workspace A full state
    const outsiderState = await request(app)
      .get(`/api/v1/workspaces/${workspaceId}/state`)
      .set('Cookie', cookieHeader(outsider.cookies));
    expect(outsiderState.status).toBe(403);

    // 5. Legacy localStorage JSON Migration into Workspace B with string ID remapping + dedup
    const legacyBackup = {
      schemaVersion: 1,
      providers: [
        {
          id: 'prov_namecheap',
          name: 'Namecheap',
          logoText: 'NC',
          logoColor: '#EF4444',
          website: 'https://namecheap.com',
          supportContact: 'support@namecheap.com',
          categoryId: 'cat_domains',
          notes: '',
          createdAt: '2026-01-01',
        },
      ],
      categories: [],
      paymentMethods: [
        {
          id: 'pm_visa',
          name: 'SAR Business Visa',
          type: 'Credit Card',
          reference: 'Visa ending 1122',
          currency: 'SAR',
          isDefault: true,
          notes: '',
          createdAt: '2026-01-01',
        },
      ],
      subscriptions: [
        {
          id: 'sub_legacy_1',
          name: 'subvault.sa',
          categoryId: 'cat_domains',
          providerId: 'prov_namecheap',
          providerWebsite: 'https://namecheap.com',
          description: 'Primary domain',
          status: 'Active',
          accountEmail: 'ops@subvault.sa',
          price: 150,
          taxAndFees: 22.5,
          currency: 'SAR',
          billingCycle: 'Annually',
          purchaseDate: '2026-01-10',
          startDate: '2026-01-10',
          lastPaymentDate: '2026-01-10',
          nextRenewalDate: '2027-01-10',
          expirationDate: '2027-01-10',
          autoRenewal: true,
          paymentMethodId: 'pm_visa',
          invoiceNumber: 'INV-NC-900',
          notes: '',
          relatedAsset: 'subvault.sa',
          internalReference: 'DOM-01',
          owner: 'Company',
          reminderDays: [30, 14, 7],
          archived: false,
          createdAt: '2026-01-10',
          updatedAt: '2026-01-10',
        },
      ],
      paymentRecords: [
        {
          id: 'pay_legacy_1',
          subscriptionId: 'sub_legacy_1',
          subscriptionName: 'subvault.sa',
          providerId: 'prov_namecheap',
          categoryId: 'cat_domains',
          paymentMethodId: 'pm_visa',
          amount: 150,
          taxAndFees: 22.5,
          totalAmount: 172.5,
          currency: 'SAR',
          paidDate: '2026-01-10',
          periodStart: '2026-01-10',
          periodEnd: '2027-01-10',
          invoiceNumber: 'INV-NC-900',
          status: 'Paid',
          notes: 'Imported payment',
        },
      ],
      renewalEvents: [],
      readNotificationIds: [],
      dismissedNotificationIds: [],
      settings: {
        language: 'ar',
        theme: 'dark',
        defaultCurrency: 'SAR',
        workspaceName: 'Migrated Workspace',
        defaultReminderDays: [30, 14, 7],
        exchangeRates: {
          enabled: true,
          baseCurrency: 'SAR',
          ratesPerUSD: { USD: 1, EUR: 0.92, EGP: 49.5, SAR: 3.75, GBP: 0.79 },
          lastUpdated: '2026-01-10',
        },
        sidebarCollapsed: false,
      },
    };

    const importRes = await request(app)
      .post(`/api/v1/workspaces/${workspaceBId}/import`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', cookieHeader(outsider.cookies))
      .set('X-CSRF-Token', outsider.cookies.sv_csrf!)
      .send(legacyBackup);
    expect(importRes.status).toBe(200);
    expect(importRes.body.data.ok).toBe(true);
    expect(importRes.body.data.summary.createdSubscriptions).toBe(1);
    expect(importRes.body.data.summary.createdPaymentRecords).toBe(1);

    // Repeating identical payload returns 409 MIGRATION_ALREADY_IMPORTED cleanly without duplicating rows
    const dupImportRes = await request(app)
      .post(`/api/v1/workspaces/${workspaceBId}/import`)
      .set('Origin', TRUSTED_ORIGIN)
      .set('Cookie', cookieHeader(outsider.cookies))
      .set('X-CSRF-Token', outsider.cookies.sv_csrf!)
      .send(legacyBackup);
    expect(dupImportRes.status).toBe(409);
    expect(dupImportRes.body.error.code).toBe('MIGRATION_ALREADY_IMPORTED');

    // Confirm Workspace B full state loaded cleanly with SAR preserved
    const stateB = await request(app)
      .get(`/api/v1/workspaces/${workspaceBId}/state`)
      .set('Cookie', cookieHeader(outsider.cookies));
    expect(stateB.status).toBe(200);
    expect(stateB.body.data.subscriptions).toHaveLength(1);
    expect(stateB.body.data.subscriptions[0].currency).toBe('SAR');
    expect(stateB.body.data.settings.defaultCurrency).toBe('SAR');
    expect(stateB.body.data.settings.language).toBe('ar');
  });
});
