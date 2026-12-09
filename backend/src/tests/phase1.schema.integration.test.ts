import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runMigrationsWithLock, withGlobalAuditTx, withWorkspaceTx } from '../db/index.js';
import {
  assetDomains,
  assetIpAddresses,
  assetLifecycleEvents,
  assetOtherItems,
  assets,
  assetServers,
  assetSslCertificates,
  auditLogs,
  categories,
  expectedExpenseSchedules,
  financialObligations,
  notificationDeliveries,
  notifications,
  paymentMethods,
  paymentRecords,
  providers,
  renewalEvents,
  secretAccessLogs,
  secretEntries,
  secretVersions,
  subscriptionAssets,
  subscriptions,
  users,
  workspaceExchangeRateHistory,
  workspaceMembers,
  workspaceNotificationChannels,
  workspaces,
} from '../db/schema/index.js';
import { containsSensitivePaymentData, paymentMethodInputSchema } from '../shared/paymentSafety.js';
import { bootstrapTestDatabase, teardownTestDatabase, type TestDbContext } from './setup.js';

function getPgCode(err: unknown): string | undefined {
  if (!err || typeof err !== 'object') return undefined;
  const direct = (err as { code?: unknown }).code;
  if (typeof direct === 'string') return direct;
  const cause = (err as { cause?: { code?: unknown } }).cause;
  if (cause && typeof cause.code === 'string') return cause.code;
  return undefined;
}

describe('Phase 1 — PostgreSQL 16 Schema, Migrations & Integrity Integration Tests', () => {
  let ctx: TestDbContext;

  let userAId: string;
  let userBId: string;
  let wsAId: string;
  let wsBId: string;
  let catAOtherId: string;
  let catBDefaultId: string;
  let provAId: string;
  let provBId: string;
  let pmAId: string;
  let subAId: string;

  beforeAll(async () => {
    ctx = await bootstrapTestDatabase();

    // Seed two isolated users & workspaces via admin connection
    const [uA] = await ctx.adminRuntime.db
      .insert(users)
      .values({
        email: 'owner-a@subvault.test',
        passwordHash: '$argon2id$v=19$m=65536,t=3,p=1$placeholderhashA',
        fullName: 'Workspace A Owner',
      })
      .returning();
    const [uB] = await ctx.adminRuntime.db
      .insert(users)
      .values({
        email: 'owner-b@subvault.test',
        passwordHash: '$argon2id$v=19$m=65536,t=3,p=1$placeholderhashB',
        fullName: 'Workspace B Owner',
      })
      .returning();

    userAId = uA!.id;
    userBId = uB!.id;

    const [wA] = await ctx.adminRuntime.db
      .insert(workspaces)
      .values({ name: 'Personal Vault A', slug: 'personal-a', type: 'personal', createdBy: userAId })
      .returning();
    const [wB] = await ctx.adminRuntime.db
      .insert(workspaces)
      .values({ name: 'Company Vault B', slug: 'company-b', type: 'company', createdBy: userBId })
      .returning();

    wsAId = wA!.id;
    wsBId = wB!.id;

    await ctx.adminRuntime.db.insert(workspaceMembers).values([
      { workspaceId: wsAId, userId: userAId, role: 'owner' },
      { workspaceId: wsBId, userId: userBId, role: 'owner' },
    ]);

    // Seed Workspace A baseline catalog & subscription using app role + RLS context
    await withWorkspaceTx(ctx.appRuntime.db, wsAId, async (tx) => {
      const [catA] = await tx
        .insert(categories)
        .values({
          workspaceId: wsAId,
          slug: 'cat_other',
          name: 'Other Services',
          nameAr: 'خدمات أخرى',
          color: '#8B5CF6',
          icon: 'Layers',
          isDefault: true,
        })
        .returning();
      catAOtherId = catA!.id;

      const [provA] = await tx
        .insert(providers)
        .values({
          workspaceId: wsAId,
          name: 'Hetzner Cloud',
          logoText: 'HZ',
          logoColor: '#D50C2D',
          defaultCategoryId: catAOtherId,
        })
        .returning();
      provAId = provA!.id;

      const [pmA] = await tx
        .insert(paymentMethods)
        .values({
          workspaceId: wsAId,
          name: 'Corporate Visa',
          type: 'Credit Card',
          reference: 'Visa Corporate Ending 4821',
          last4: '4821',
          cardBrand: 'Visa',
          currency: 'USD',
          expiryHint: '08/28',
          isDefault: true,
        })
        .returning();
      pmAId = pmA!.id;

      const [subA] = await tx
        .insert(subscriptions)
        .values({
          workspaceId: wsAId,
          ownerUserId: userAId,
          ownerScope: 'Personal',
          name: 'Hetzner Dedicated Cluster',
          categoryId: catAOtherId,
          providerId: provAId,
          paymentMethodId: pmAId,
          price: '120.00',
          taxAndFees: '18.00',
          currency: 'EUR',
          billingCycle: 'Monthly',
          purchaseDate: '2026-01-01',
          startDate: '2026-01-01',
          lastPaymentDate: '2026-02-01',
          nextRenewalDate: '2026-03-01',
          expirationDate: '2026-03-01',
        })
        .returning();
      subAId = subA!.id;
    });

    // Seed Workspace B baseline catalog
    await withWorkspaceTx(ctx.appRuntime.db, wsBId, async (tx) => {
      const [catB] = await tx
        .insert(categories)
        .values({
          workspaceId: wsBId,
          slug: 'cat_domains',
          name: 'Domains',
          nameAr: 'النطاقات',
          color: '#7C3AED',
          icon: 'Globe',
          isDefault: true,
        })
        .returning();
      catBDefaultId = catB!.id;

      const [provB] = await tx
        .insert(providers)
        .values({
          workspaceId: wsBId,
          name: 'Cloudflare',
          logoText: 'CF',
          logoColor: '#F38020',
          defaultCategoryId: catBDefaultId,
        })
        .returning();
      provBId = provB!.id;
    });
  });

  afterAll(async () => {
    if (ctx) {
      await teardownTestDatabase(ctx);
    }
  });

  it('verifies PostgreSQL 16 engine version, 34 schema tables, and repeatable migrations', async () => {
    const versionRes = await ctx.adminRuntime.pool.query<{ server_version: string }>(
      'SHOW server_version'
    );
    expect(versionRes.rows[0]?.server_version.startsWith('16.')).toBe(true);

    // Re-running advisory-locked migrations must be cleanly idempotent
    await expect(runMigrationsWithLock(ctx.adminUrl)).resolves.toBeUndefined();

    const tablesRes = await ctx.adminRuntime.pool.query<{ table_name: string }>(
      `SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE'`
    );
    const tableNames = new Set(tablesRes.rows.map((r) => r.table_name));

    const expectedTables = [
      'users',
      'sessions',
      'organizations',
      'workspaces',
      'workspace_members',
      'workspace_invitations',
      'categories',
      'providers',
      'payment_methods',
      'workspace_settings',
      'subscriptions',
      'renewal_events',
      'assets',
      'asset_domains',
      'asset_servers',
      'asset_ssl_certificates',
      'asset_other_items',
      'asset_ip_addresses',
      'subscription_assets',
      'asset_lifecycle_events',
      'workspace_exchange_rate_history',
      'expected_expense_schedules',
      'financial_obligations',
      'payment_records',
      'invoice_attachments',
      'secret_entries',
      'secret_versions',
      'secret_access_logs',
      'notifications',
      'notification_user_states',
      'workspace_notification_channels',
      'notification_deliveries',
      'audit_logs',
      'migration_imports',
    ];

    expect(expectedTables).toHaveLength(34);
    for (const tbl of expectedTables) {
      expect(tableNames.has(tbl), `Missing expected table: ${tbl}`).toBe(true);
    }
  });

  it('enforces fail-closed PostgreSQL Row-Level Security (RLS) via non-superuser role', async () => {
    // 1. Without workspace context set, non-superuser role sees 0 tenant rows (fail-closed)
    const noCtxProviders = await ctx.appRuntime.db.select().from(providers);
    expect(noCtxProviders).toHaveLength(0);

    const noCtxSubs = await ctx.appRuntime.db.select().from(subscriptions);
    expect(noCtxSubs).toHaveLength(0);

    // 2. Inside Workspace A context, only Workspace A rows are visible
    const wsAProviders = await withWorkspaceTx(ctx.appRuntime.db, wsAId, (tx) =>
      tx.select().from(providers)
    );
    expect(wsAProviders).toHaveLength(1);
    expect(wsAProviders[0]?.id).toBe(provAId);

    // 3. Inside Workspace B context, Workspace A's subscriptions are completely invisible
    const wsBSubs = await withWorkspaceTx(ctx.appRuntime.db, wsBId, (tx) =>
      tx.select().from(subscriptions)
    );
    expect(wsBSubs).toHaveLength(0);

    // 4. Attempting to write a Workspace B record while in Workspace A RLS context is rejected (42501)
    let rlsInsertErr: unknown;
    try {
      await withWorkspaceTx(ctx.appRuntime.db, wsAId, (tx) =>
        tx.insert(providers).values({
          workspaceId: wsBId,
          name: 'Cross-Tenant Injection Provider',
          logoText: 'XX',
          logoColor: '#000000',
        })
      );
    } catch (err) {
      rlsInsertErr = err;
    }
    expect(getPgCode(rlsInsertErr)).toBe('42501');

    // 5. Global audit logs (workspace_id IS NULL) are writable via withGlobalAuditTx and isolated from workspace queries
    await withGlobalAuditTx(ctx.appRuntime.db, (tx) =>
      tx.insert(auditLogs).values({
        workspaceId: null,
        actorUserId: userAId,
        action: 'auth.login_failed',
        entityType: 'user',
        entityId: userAId,
        requestId: 'req_test_global_audit',
      })
    );

    const wsAAudits = await withWorkspaceTx(ctx.appRuntime.db, wsAId, (tx) =>
      tx.select().from(auditLogs)
    );
    expect(wsAAudits).toHaveLength(0);
  });

  it('enforces composite tenant-safe foreign keys (blocks cross-workspace references even for admin)', async () => {
    // Attempt to insert a Workspace A subscription referencing Workspace B's provider
    let fkErr: unknown;
    try {
      await ctx.adminRuntime.db.insert(subscriptions).values({
        workspaceId: wsAId,
        name: 'Cross-Tenant Linked Sub',
        categoryId: catAOtherId,
        providerId: provBId, // belongs to Workspace B!
        price: '10.00',
        currency: 'USD',
        billingCycle: 'Monthly',
        purchaseDate: '2026-01-01',
        startDate: '2026-01-01',
        nextRenewalDate: '2026-02-01',
        expirationDate: '2026-02-01',
      });
    } catch (err) {
      fkErr = err;
    }
    expect(getPgCode(fkErr)).toBe('23503');
  });

  it('enforces PCI-safe payment metadata (rejects PAN & CVV in Zod and PostgreSQL CHECK constraints)', async () => {
    // Zod schema checks
    expect(containsSensitivePaymentData('4111111111111111')).toBe(true);
    expect(containsSensitivePaymentData('4111-1111-1111-1111')).toBe(true);
    expect(containsSensitivePaymentData('4111 1111 1111 1111')).toBe(true);
    expect(containsSensitivePaymentData('Visa ending 4821 CVV: 842')).toBe(true);
    expect(containsSensitivePaymentData('Visa ending 4821')).toBe(false);

    expect(
      paymentMethodInputSchema.safeParse({
        name: 'Safe Card',
        type: 'Credit Card',
        reference: 'Corporate Visa',
        last4: '4821',
        cardBrand: 'Visa',
        currency: 'USD',
        expiryHint: '10/29',
        notes: 'Managed by Finance team',
        isDefault: false,
      }).success
    ).toBe(true);

    expect(
      paymentMethodInputSchema.safeParse({
        name: 'Unsafe Card',
        type: 'Credit Card',
        reference: '4111-2222-3333-4444',
        last4: '4444',
        currency: 'USD',
      }).success
    ).toBe(false);

    // PostgreSQL CHECK constraint enforcement (direct DB insert bypassing Zod)
    const badPayloads = [
      { reference: '4111111111111111', notes: '', last4: '1111' },
      { reference: '4111-2222-3333-4444', notes: '', last4: '4444' },
      { reference: '4111 2222 3333 4444', notes: '', last4: '4444' },
      { reference: 'Corporate Visa', notes: 'Card CVV: 942', last4: '4821' },
      { reference: 'Corporate Visa', notes: '', last4: '12AB' },
    ];

    for (const bad of badPayloads) {
      let errCode: string | undefined;
      try {
        await withWorkspaceTx(ctx.appRuntime.db, wsAId, (tx) =>
          tx.insert(paymentMethods).values({
            workspaceId: wsAId,
            name: 'Rejected PM',
            type: 'Credit Card',
            reference: bad.reference,
            notes: bad.notes,
            last4: bad.last4,
            currency: 'USD',
            isDefault: false,
          })
        );
      } catch (err) {
        errCode = getPgCode(err);
      }
      expect(errCode, `Expected check_violation for payload ${JSON.stringify(bad)}`).toBe('23514');
    }

    // Single active default per workspace partial unique index
    let dupDefaultErr: unknown;
    try {
      await withWorkspaceTx(ctx.appRuntime.db, wsAId, (tx) =>
        tx.insert(paymentMethods).values({
          workspaceId: wsAId,
          name: 'Second Default Attempt',
          type: 'PayPal',
          reference: 'billing@company.com',
          currency: 'USD',
          isDefault: true,
        })
      );
    } catch (err) {
      dupDefaultErr = err;
    }
    expect(getPgCode(dupDefaultErr)).toBe('23505');
  });

  it('supports multiple domains, servers, SSL certs, IPs, other assets per provider + M:N links + soft-delete uniqueness', async () => {
    await withWorkspaceTx(ctx.appRuntime.db, wsAId, async (tx) => {
      // Create Domain, Server, SSL Certificate, and Other IT Asset all under provAId
      const [domainAsset] = await tx
        .insert(assets)
        .values({
          workspaceId: wsAId,
          assetType: 'domain',
          name: 'subvault.io',
          canonicalIdentifier: 'subvault.io',
          providerId: provAId,
          expirationDate: '2027-06-01',
          autoRenewal: true,
        })
        .returning();

      await tx.insert(assetDomains).values({
        assetId: domainAsset!.id,
        workspaceId: wsAId,
        domainName: 'subvault.io',
        registrar: 'Namecheap',
        registrationDate: '2024-06-01',
        expirationDate: '2027-06-01',
        dnsProvider: 'Cloudflare',
        nameservers: ['ns1.cloudflare.com', 'ns2.cloudflare.com'],
        autoRenewal: true,
      });

      const [serverAsset] = await tx
        .insert(assets)
        .values({
          workspaceId: wsAId,
          assetType: 'server',
          name: 'prod-eu-01',
          canonicalIdentifier: 'prod-eu-01.subvault.io',
          providerId: provAId,
          expirationDate: '2026-12-31',
        })
        .returning();

      await tx.insert(assetServers).values({
        assetId: serverAsset!.id,
        workspaceId: wsAId,
        providerName: 'Hetzner Cloud',
        hostname: 'prod-eu-01.subvault.io',
        publicIp: '203.0.113.10',
        cpuCores: 8,
        ramGb: '32.00',
        storageGb: 320,
        specifications: '8 vCPU / 32 GB RAM / 320 GB NVMe',
        operatingSystem: 'Ubuntu 24.04 LTS',
        location: 'Falkenstein, DE',
        serviceExpiration: '2026-12-31',
      });

      // Multiple IPv4 + IPv6 floating IPs attached to the same server & provider
      const [ip1, ip2] = await tx
        .insert(assetIpAddresses)
        .values([
          {
            workspaceId: wsAId,
            assetId: serverAsset!.id,
            providerId: provAId,
            ipAddress: '203.0.113.10',
            ipVersion: 4,
            cidrPrefix: 32,
            assignmentType: 'public_static',
            isPrimary: true,
          },
          {
            workspaceId: wsAId,
            assetId: serverAsset!.id,
            providerId: provAId,
            ipAddress: '2001:db8::10',
            ipVersion: 6,
            cidrPrefix: 64,
            assignmentType: 'floating',
            isPrimary: false,
          },
        ])
        .returning();
      expect(ip1?.id).toBeTruthy();
      expect(ip2?.id).toBeTruthy();

      const [sslAsset] = await tx
        .insert(assets)
        .values({
          workspaceId: wsAId,
          assetType: 'ssl_certificate',
          name: 'Wildcard *.subvault.io',
          canonicalIdentifier: '*.subvault.io:sha256-abc',
          providerId: provAId,
          expirationDate: '2027-01-15',
        })
        .returning();

      await tx.insert(assetSslCertificates).values({
        assetId: sslAsset!.id,
        workspaceId: wsAId,
        domainAssetId: domainAsset!.id,
        domainName: '*.subvault.io',
        sanDomains: ['subvault.io', '*.subvault.io'],
        issuer: "Let's Encrypt",
        issueDate: '2026-01-15',
        expirationDate: '2027-01-15',
        autoRenewal: true,
      });

      const [otherAsset] = await tx
        .insert(assets)
        .values({
          workspaceId: wsAId,
          assetType: 'other',
          name: 'Backup Object Bucket',
          providerId: provAId,
        })
        .returning();

      await tx.insert(assetOtherItems).values({
        assetId: otherAsset!.id,
        workspaceId: wsAId,
        itemCategory: 'Object Storage',
        identifier: 's3://subvault-eu-backups',
        locationOrEndpoint: 'eu-central-1',
        customAttributes: { versioning: true },
      });

      // M:N link: link multiple assets (domain + server + SSL) to the same subscription
      await tx.insert(subscriptionAssets).values([
        {
          workspaceId: wsAId,
          subscriptionId: subAId,
          assetId: domainAsset!.id,
          relationshipRole: 'dns',
          linkedBy: userAId,
        },
        {
          workspaceId: wsAId,
          subscriptionId: subAId,
          assetId: serverAsset!.id,
          relationshipRole: 'hosting',
          linkedBy: userAId,
        },
        {
          workspaceId: wsAId,
          subscriptionId: subAId,
          assetId: sslAsset!.id,
          relationshipRole: 'ssl',
          linkedBy: userAId,
        },
      ]);

      // Independent asset lifecycle event
      const [lcEvent] = await tx
        .insert(assetLifecycleEvents)
        .values({
          workspaceId: wsAId,
          assetId: serverAsset!.id,
          eventType: 'specs_updated',
          eventDate: '2026-02-10',
          previousState: { ramGb: 16 },
          newState: { ramGb: 32 },
          notes: 'Upgraded server RAM to 32 GB',
          actorUserId: userAId,
        })
        .returning();
      expect(lcEvent?.eventType).toBe('specs_updated');

      // Soft-delete partial unique constraint test: soft-delete domainAsset and recreate same canonical domain
      await tx
        .update(assets)
        .set({ deletedAt: new Date(), status: 'decommissioned' })
        .where(eq(assets.id, domainAsset!.id));

      const [recreatedDomain] = await tx
        .insert(assets)
        .values({
          workspaceId: wsAId,
          assetType: 'domain',
          name: 'subvault.io (re-registered)',
          canonicalIdentifier: 'subvault.io',
          providerId: provAId,
          expirationDate: '2028-06-01',
        })
        .returning();
      expect(recreatedDomain?.id).not.toBe(domainAsset!.id);
    });
  });

  it('enforces generated financial columns, ledger/currency immutability triggers, and non-overlapping historical FX ranges', async () => {
    await withWorkspaceTx(ctx.appRuntime.db, wsAId, async (tx) => {
      // 1. Historical FX non-overlapping GiST exclusion constraint
      await tx.insert(workspaceExchangeRateHistory).values([
        {
          workspaceId: wsAId,
          currency: 'EUR',
          ratePerUsd: '0.92000000',
          effectiveFrom: '2025-01-01',
          effectiveTo: '2025-07-01',
        },
        {
          workspaceId: wsAId,
          currency: 'EUR',
          ratePerUsd: '0.95000000',
          effectiveFrom: '2025-07-01',
          effectiveTo: null,
        },
      ]);

      // Overlapping date range must fail with 23P01 (exclusion_violation)
      let overlapErr: unknown;
      try {
        await tx.execute(sql`SAVEPOINT sp_fx_overlap`);
        await tx.insert(workspaceExchangeRateHistory).values({
          workspaceId: wsAId,
          currency: 'EUR',
          ratePerUsd: '0.94000000',
          effectiveFrom: '2025-06-01',
          effectiveTo: '2025-08-01',
        });
      } catch (err) {
        overlapErr = err;
        await tx.execute(sql`ROLLBACK TO SAVEPOINT sp_fx_overlap`);
      }
      expect(getPgCode(overlapErr)).toBe('23P01');

      // 2. Expected expense schedule generated total
      const [exp] = await tx
        .insert(expectedExpenseSchedules)
        .values({
          workspaceId: wsAId,
          subscriptionId: subAId,
          scheduledDueDate: '2026-04-01',
          expectedAmount: '120.00',
          expectedTax: '18.00',
          currency: 'EUR',
        })
        .returning();
      expect(exp?.expectedTotal).toBe('138.00');

      // 3. Outstanding financial obligation generated columns & currency immutability
      const [obl] = await tx
        .insert(financialObligations)
        .values({
          workspaceId: wsAId,
          subscriptionId: subAId,
          providerId: provAId,
          providerNameSnapshot: 'Hetzner Cloud',
          title: 'March 2026 Renewal Invoice',
          obligationType: 'renewal_due',
          dueDate: '2026-03-01',
          amountDue: '120.00',
          taxAndFees: '18.00',
          amountPaid: '50.00',
          currency: 'EUR',
          status: 'partially_paid',
          dedupeKey: `renewal:${subAId}:2026-03-01`,
        })
        .returning();
      expect(obl?.totalDue).toBe('138.00');
      expect(obl?.amountRemaining).toBe('88.00');

      let oblCurrencyErr: unknown;
      try {
        await tx.execute(sql`SAVEPOINT sp_obl_curr`);
        await tx
          .update(financialObligations)
          .set({ currency: 'USD' })
          .where(eq(financialObligations.id, obl!.id));
      } catch (err) {
        oblCurrencyErr = err;
        await tx.execute(sql`ROLLBACK TO SAVEPOINT sp_obl_curr`);
      }
      expect(getPgCode(oblCurrencyErr)).toBe('23514');

      // 4. Historical payment record generated total, FX snapshot, & strict immutability trigger
      const [pay] = await tx
        .insert(paymentRecords)
        .values({
          workspaceId: wsAId,
          subscriptionId: subAId,
          subscriptionNameSnapshot: 'Hetzner Dedicated Cluster',
          obligationId: obl!.id,
          providerId: provAId,
          providerNameSnapshot: 'Hetzner Cloud',
          categoryId: catAOtherId,
          categoryNameSnapshot: 'Other Services',
          paymentMethodId: pmAId,
          paymentMethodSnapshot: 'Corporate Visa (4821)',
          amount: '120.00',
          taxAndFees: '18.00',
          currency: 'EUR',
          fxBaseCurrencySnapshot: 'USD',
          fxRateToBaseSnapshot: '1.08695652',
          fxRateEffectiveDate: '2026-02-01',
          baseAmountSnapshot: '150.00',
          paidDate: '2026-02-01',
          periodStart: '2026-02-01',
          periodEnd: '2026-03-01',
          invoiceNumber: 'INV-2026-001',
          status: 'Paid',
        })
        .returning();
      expect(pay?.totalAmount).toBe('138.00');

      // Link renewal_events -> payment_records via cross-module composite FK
      await tx.insert(renewalEvents).values({
        workspaceId: wsAId,
        subscriptionId: subAId,
        subscriptionNameSnapshot: 'Hetzner Dedicated Cluster',
        paymentRecordId: pay!.id,
        eventDate: '2026-02-01',
        type: 'Renewed',
        amount: '138.00',
        currency: 'EUR',
      });

      // Mutating original currency on payment_records must fail (23514)
      let payCurrencyErr: unknown;
      try {
        await tx.execute(sql`SAVEPOINT sp_pay_curr`);
        await tx
          .update(paymentRecords)
          .set({ currency: 'USD' })
          .where(eq(paymentRecords.id, pay!.id));
      } catch (err) {
        payCurrencyErr = err;
        await tx.execute(sql`ROLLBACK TO SAVEPOINT sp_pay_curr`);
      }
      expect(getPgCode(payCurrencyErr)).toBe('23514');

      // Deleting a payment_records row must fail (23001)
      let payDelErr: unknown;
      try {
        await tx.execute(sql`SAVEPOINT sp_pay_del`);
        await tx.delete(paymentRecords).where(eq(paymentRecords.id, pay!.id));
      } catch (err) {
        payDelErr = err;
        await tx.execute(sql`ROLLBACK TO SAVEPOINT sp_pay_del`);
      }
      expect(getPgCode(payDelErr)).toBe('23001');

      // Legitimate refund status update succeeds without altering original currency/amount
      const [refunded] = await tx
        .update(paymentRecords)
        .set({ status: 'Refunded', refundAmount: '138.00', notes: 'Provider credit refund' })
        .where(eq(paymentRecords.id, pay!.id))
        .returning();
      expect(refunded?.status).toBe('Refunded');
      expect(refunded?.currency).toBe('EUR');
    });
  });

  it('enforces append-only audit/secret logs, default category protection, and notification delivery deduplication', async () => {
    await withWorkspaceTx(ctx.appRuntime.db, wsAId, async (tx) => {
      // 1. Default category cannot be deleted (trigger 23001)
      let delCatErr: unknown;
      try {
        await tx.execute(sql`SAVEPOINT sp_del_cat`);
        await tx.delete(categories).where(eq(categories.id, catAOtherId));
      } catch (err) {
        delCatErr = err;
        await tx.execute(sql`ROLLBACK TO SAVEPOINT sp_del_cat`);
      }
      expect(getPgCode(delCatErr)).toBe('23001');

      // 2. Append-only audit_logs & secret_access_logs cannot be updated or deleted
      const [audit] = await tx
        .insert(auditLogs)
        .values({
          workspaceId: wsAId,
          actorUserId: userAId,
          action: 'subscription.created',
          entityType: 'subscription',
          entityId: subAId,
          requestId: 'req_test_audit_1',
        })
        .returning();

      let auditUpdateErr: unknown;
      try {
        await tx.execute(sql`SAVEPOINT sp_audit_upd`);
        await tx
          .update(auditLogs)
          .set({ action: 'tampered' })
          .where(eq(auditLogs.id, audit!.id));
      } catch (err) {
        auditUpdateErr = err;
        await tx.execute(sql`ROLLBACK TO SAVEPOINT sp_audit_upd`);
      }
      expect(getPgCode(auditUpdateErr)).toBe('23001');

      // Secret entry + version + access log immutability
      const [secret] = await tx
        .insert(secretEntries)
        .values({
          workspaceId: wsAId,
          name: 'Hetzner API Token',
          secretType: 'api_key',
          providerId: provAId,
          keyPrefixHint: 'hz_live_••••9a2f',
          createdBy: userAId,
        })
        .returning();

      await tx.insert(secretVersions).values({
        secretId: secret!.id,
        workspaceId: wsAId,
        version: 1,
        kekVersion: 'v1',
        wrappedDek: Buffer.from('wrapped-dek-bytes'),
        dekIv: Buffer.alloc(12, 1),
        dekAuthTag: Buffer.alloc(16, 2),
        encryptedPayload: Buffer.from('ciphertext-bytes'),
        payloadIv: Buffer.alloc(12, 3),
        payloadAuthTag: Buffer.alloc(16, 4),
        createdBy: userAId,
      });

      const [secLog] = await tx
        .insert(secretAccessLogs)
        .values({
          workspaceId: wsAId,
          secretId: secret!.id,
          secretNameSnapshot: 'Hetzner API Token',
          secretVersion: 1,
          actorUserId: userAId,
          action: 'revealed',
          reason: 'Verify DNS rotation',
          requestId: 'req_test_reveal_1',
        })
        .returning();

      let secLogDelErr: unknown;
      try {
        await tx.execute(sql`SAVEPOINT sp_sec_del`);
        await tx.delete(secretAccessLogs).where(eq(secretAccessLogs.id, secLog!.id));
      } catch (err) {
        secLogDelErr = err;
        await tx.execute(sql`ROLLBACK TO SAVEPOINT sp_sec_del`);
      }
      expect(getPgCode(secLogDelErr)).toBe('23001');

      // 3. Provider-independent notification channel + delivery deduplication
      const [channel] = await tx
        .insert(workspaceNotificationChannels)
        .values({
          workspaceId: wsAId,
          channelType: 'telegram',
          displayName: 'Ops Alerts Bot',
          isEnabled: true,
          configSecretId: secret!.id,
          routingConfig: { chatIds: ['-1001234567890'] },
        })
        .returning();

      const [notif] = await tx
        .insert(notifications)
        .values({
          workspaceId: wsAId,
          source: 'subscription',
          subscriptionId: subAId,
          providerId: provAId,
          dedupeKey: `due:${subAId}:2026-03-01:7`,
          title: 'Hetzner Dedicated Cluster renews in 7 days',
          dueDate: '2026-03-01',
          reminderThreshold: 7,
          severity: 'upcoming',
          amount: '138.00',
          currency: 'EUR',
          autoRenewal: true,
        })
        .returning();

      await tx.insert(notificationDeliveries).values({
        workspaceId: wsAId,
        notificationId: notif!.id,
        channelId: channel!.id,
        channelType: 'telegram',
        recipientTarget: '-1001234567890',
        idempotencyKey: `deliv:${notif!.id}:${channel!.id}:-1001234567890`,
        status: 'pending',
      });

      // Duplicate delivery for same (notification, channel, recipient) fails with 23505
      let dupDelivErr: unknown;
      try {
        await tx.execute(sql`SAVEPOINT sp_dup_deliv`);
        await tx.insert(notificationDeliveries).values({
          workspaceId: wsAId,
          notificationId: notif!.id,
          channelId: channel!.id,
          channelType: 'telegram',
          recipientTarget: '-1001234567890',
          idempotencyKey: `deliv-other-key`,
          status: 'pending',
        });
      } catch (err) {
        dupDelivErr = err;
        await tx.execute(sql`ROLLBACK TO SAVEPOINT sp_dup_deliv`);
      }
      expect(getPgCode(dupDelivErr)).toBe('23505');
    });
  });
});
