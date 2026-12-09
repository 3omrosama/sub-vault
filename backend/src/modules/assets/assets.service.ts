import { and, asc, desc, eq, inArray, isNull } from 'drizzle-orm';
import { withWorkspaceTx, type SubVaultDb } from '../../db/index.js';
import {
  assetDomains,
  assetIpAddresses,
  assetLifecycleEvents,
  assetOtherItems,
  assets,
  assetServers,
  assetSslCertificates,
  providers,
  subscriptionAssets,
  subscriptions,
} from '../../db/schema/index.js';
import { writeAuditLog, type RequestMeta } from '../../shared/audit.js';
import { badRequest, conflict, notFound } from '../../shared/errors.js';
import { assertUuid, getTodayISO, type WorkspaceTx } from '../../shared/workspaceHelpers.js';

export type AssetType = 'domain' | 'server' | 'ssl_certificate' | 'other';
export type AssetStatus = 'active' | 'expiring_soon' | 'expired' | 'decommissioned';

export interface CreateAssetInput {
  assetType: AssetType;
  name: string;
  status?: AssetStatus;
  providerId?: string | null;
  environment?: string;
  expirationDate?: string | null;
  autoRenewal?: boolean;
  reminderDays?: number[];
  notes?: string;
  domain?: {
    domainName: string;
    registrar: string;
    registrationDate?: string | null;
    expirationDate: string;
    dnsProvider?: string;
    nameservers?: string[];
    autoRenewal?: boolean;
    whoisPrivacy?: boolean;
    eppTransferLock?: boolean;
  };
  server?: {
    providerName?: string;
    hostname: string;
    publicIp?: string | null;
    privateIp?: string | null;
    cpuCores?: number | null;
    ramGb?: number | null;
    storageGb?: number | null;
    specifications?: string;
    operatingSystem?: string;
    location?: string;
    serviceExpiration?: string | null;
  };
  ssl?: {
    domainAssetId?: string | null;
    domainName: string;
    sanDomains?: string[];
    issuer: string;
    issueDate: string;
    expirationDate: string;
    autoRenewal?: boolean;
    fingerprintSha256?: string | null;
  };
  other?: {
    itemCategory: string;
    identifier?: string;
    locationOrEndpoint?: string;
    expirationDate?: string | null;
    customAttributes?: Record<string, unknown>;
  };
}

async function assertValidProvider(tx: WorkspaceTx, workspaceId: string, providerId?: string | null) {
  if (!providerId) return null;
  assertUuid(providerId, 'INVALID_PROVIDER_ID', 'Invalid provider identifier.');
  const [found] = await tx
    .select({ id: providers.id })
    .from(providers)
    .where(and(eq(providers.workspaceId, workspaceId), eq(providers.id, providerId), isNull(providers.deletedAt)))
    .limit(1);
  if (!found) {
    throw badRequest('PROVIDER_NOT_FOUND', 'Provider does not exist in this workspace.');
  }
  return found.id;
}

function computeCanonicalIdentifier(input: CreateAssetInput): string | null {
  switch (input.assetType) {
    case 'domain':
      return input.domain?.domainName.trim().toLowerCase() ?? null;
    case 'server':
      return input.server?.hostname.trim().toLowerCase() ?? null;
    case 'ssl_certificate':
      if (!input.ssl) return null;
      return `${input.ssl.domainName.trim().toLowerCase()}:${input.ssl.fingerprintSha256?.trim().toLowerCase() || input.ssl.expirationDate}`;
    case 'other':
      return input.other?.identifier?.trim().toLowerCase() || null;
  }
}

export async function listAssets(
  db: SubVaultDb,
  workspaceId: string,
  query?: { assetType?: AssetType; providerId?: string }
) {
  return withWorkspaceTx(db, workspaceId, async (tx) => {
    const conditions = [eq(assets.workspaceId, workspaceId), isNull(assets.deletedAt)];
    if (query?.assetType) conditions.push(eq(assets.assetType, query.assetType));
    if (query?.providerId) {
      assertUuid(query.providerId, 'INVALID_PROVIDER_ID', 'Invalid provider identifier.');
      conditions.push(eq(assets.providerId, query.providerId));
    }

    const baseRows = await tx
      .select()
      .from(assets)
      .where(and(...conditions))
      .orderBy(asc(assets.name));

    if (baseRows.length === 0) return [];
    const assetIds = baseRows.map((a) => a.id);

    const [domains, servers, ssls, others, ips, subLinks] = await Promise.all([
      tx.select().from(assetDomains).where(inArray(assetDomains.assetId, assetIds)),
      tx.select().from(assetServers).where(inArray(assetServers.assetId, assetIds)),
      tx.select().from(assetSslCertificates).where(inArray(assetSslCertificates.assetId, assetIds)),
      tx.select().from(assetOtherItems).where(inArray(assetOtherItems.assetId, assetIds)),
      tx
        .select()
        .from(assetIpAddresses)
        .where(and(inArray(assetIpAddresses.assetId, assetIds), isNull(assetIpAddresses.deletedAt))),
      tx.select().from(subscriptionAssets).where(inArray(subscriptionAssets.assetId, assetIds)),
    ]);

    const domainMap = new Map(domains.map((d) => [d.assetId, d]));
    const serverMap = new Map(servers.map((s) => [s.assetId, s]));
    const sslMap = new Map(ssls.map((s) => [s.assetId, s]));
    const otherMap = new Map(others.map((o) => [o.assetId, o]));

    const ipMap = new Map<string, (typeof assetIpAddresses.$inferSelect)[]>();
    for (const ip of ips) {
      if (!ip.assetId) continue;
      const arr = ipMap.get(ip.assetId) ?? [];
      arr.push(ip);
      ipMap.set(ip.assetId, arr);
    }

    const linkMap = new Map<string, string[]>();
    for (const lnk of subLinks) {
      const arr = linkMap.get(lnk.assetId) ?? [];
      arr.push(lnk.subscriptionId);
      linkMap.set(lnk.assetId, arr);
    }

    return baseRows.map((a) => ({
      ...a,
      domain: domainMap.get(a.id) ?? null,
      server: serverMap.get(a.id) ?? null,
      ssl: sslMap.get(a.id) ?? null,
      other: otherMap.get(a.id) ?? null,
      ipAddresses: ipMap.get(a.id) ?? [],
      linkedSubscriptionIds: linkMap.get(a.id) ?? [],
    }));
  });
}

export async function createAsset(
  db: SubVaultDb,
  workspaceId: string,
  actorUserId: string,
  input: CreateAssetInput,
  meta: RequestMeta
) {
  return withWorkspaceTx(db, workspaceId, async (tx) => {
    const providerId = await assertValidProvider(tx, workspaceId, input.providerId);
    const canonicalIdentifier = computeCanonicalIdentifier(input);

    if (canonicalIdentifier) {
      const dup = await tx
        .select({ id: assets.id })
        .from(assets)
        .where(
          and(
            eq(assets.workspaceId, workspaceId),
            eq(assets.assetType, input.assetType),
            eq(assets.canonicalIdentifier, canonicalIdentifier),
            isNull(assets.deletedAt)
          )
        )
        .limit(1);
      if (dup.length > 0) {
        throw conflict('ASSET_EXISTS', 'An active asset with this identifier already exists.');
      }
    }

    const expirationDate =
      input.expirationDate ??
      input.domain?.expirationDate ??
      input.server?.serviceExpiration ??
      input.ssl?.expirationDate ??
      input.other?.expirationDate ??
      null;

    const [created] = await tx
      .insert(assets)
      .values({
        workspaceId,
        assetType: input.assetType,
        name: input.name.trim(),
        canonicalIdentifier,
        status: input.status ?? 'active',
        providerId,
        ownerUserId: actorUserId,
        environment: input.environment?.trim() || 'production',
        expirationDate,
        autoRenewal: input.autoRenewal ?? input.domain?.autoRenewal ?? input.ssl?.autoRenewal ?? false,
        reminderDays:
          input.reminderDays && input.reminderDays.length > 0
            ? input.reminderDays
            : [30, 14, 7, 3, 1],
        notes: input.notes?.trim() ?? '',
        createdBy: actorUserId,
        updatedBy: actorUserId,
      })
      .returning();

    if (input.assetType === 'domain') {
      if (!input.domain) throw badRequest('MISSING_DOMAIN_DETAILS', 'Domain details are required.');
      await tx.insert(assetDomains).values({
        assetId: created!.id,
        workspaceId,
        domainName: input.domain.domainName.trim().toLowerCase(),
        registrar: input.domain.registrar.trim(),
        registrationDate: input.domain.registrationDate ?? null,
        expirationDate: input.domain.expirationDate,
        dnsProvider: input.domain.dnsProvider?.trim() ?? '',
        nameservers: input.domain.nameservers ?? [],
        autoRenewal: input.domain.autoRenewal ?? true,
        whoisPrivacy: input.domain.whoisPrivacy ?? true,
        eppTransferLock: input.domain.eppTransferLock ?? true,
      });
    } else if (input.assetType === 'server') {
      if (!input.server) throw badRequest('MISSING_SERVER_DETAILS', 'Server details are required.');
      await tx.insert(assetServers).values({
        assetId: created!.id,
        workspaceId,
        providerName: input.server.providerName?.trim() ?? '',
        hostname: input.server.hostname.trim(),
        publicIp: input.server.publicIp?.trim() || null,
        privateIp: input.server.privateIp?.trim() || null,
        cpuCores: input.server.cpuCores ?? null,
        ramGb:
          input.server.ramGb !== undefined && input.server.ramGb !== null
            ? input.server.ramGb.toFixed(2)
            : null,
        storageGb: input.server.storageGb ?? null,
        specifications: input.server.specifications?.trim() ?? '',
        operatingSystem: input.server.operatingSystem?.trim() ?? '',
        location: input.server.location?.trim() ?? '',
        serviceExpiration: input.server.serviceExpiration ?? null,
      });
    } else if (input.assetType === 'ssl_certificate') {
      if (!input.ssl) throw badRequest('MISSING_SSL_DETAILS', 'SSL certificate details are required.');
      await tx.insert(assetSslCertificates).values({
        assetId: created!.id,
        workspaceId,
        domainAssetId: input.ssl.domainAssetId ?? null,
        domainName: input.ssl.domainName.trim().toLowerCase(),
        sanDomains: input.ssl.sanDomains ?? [],
        issuer: input.ssl.issuer.trim(),
        issueDate: input.ssl.issueDate,
        expirationDate: input.ssl.expirationDate,
        autoRenewal: input.ssl.autoRenewal ?? false,
        fingerprintSha256: input.ssl.fingerprintSha256?.trim() ?? null,
      });
    } else if (input.assetType === 'other') {
      await tx.insert(assetOtherItems).values({
        assetId: created!.id,
        workspaceId,
        itemCategory: input.other?.itemCategory?.trim() || 'IT Asset',
        identifier: input.other?.identifier?.trim() ?? '',
        locationOrEndpoint: input.other?.locationOrEndpoint?.trim() ?? '',
        expirationDate: input.other?.expirationDate ?? null,
        customAttributes: input.other?.customAttributes ?? {},
      });
    }

    await tx.insert(assetLifecycleEvents).values({
      workspaceId,
      assetId: created!.id,
      eventType: 'created',
      eventDate: getTodayISO(),
      newState: { assetType: created!.assetType, name: created!.name, status: created!.status },
      notes: 'Asset created.',
      actorUserId,
    });

    await writeAuditLog(tx, {
      workspaceId,
      actorUserId,
      action: 'asset.created',
      entityType: 'asset',
      entityId: created!.id,
      afterState: { assetType: created!.assetType, name: created!.name },
      ...meta,
    });

    return created!;
  });
}

export async function linkAssetToSubscription(
  db: SubVaultDb,
  workspaceId: string,
  actorUserId: string,
  assetId: string,
  subscriptionId: string,
  relationshipRole = 'primary',
  meta: RequestMeta
) {
  assertUuid(assetId, 'INVALID_ASSET_ID', 'Invalid asset identifier.');
  assertUuid(subscriptionId, 'INVALID_SUBSCRIPTION_ID', 'Invalid subscription identifier.');

  return withWorkspaceTx(db, workspaceId, async (tx) => {
    const [asset] = await tx
      .select({ id: assets.id, name: assets.name })
      .from(assets)
      .where(and(eq(assets.workspaceId, workspaceId), eq(assets.id, assetId), isNull(assets.deletedAt)))
      .limit(1);
    if (!asset) throw notFound('ASSET_NOT_FOUND', 'Asset not found.');

    const [sub] = await tx
      .select({ id: subscriptions.id, name: subscriptions.name })
      .from(subscriptions)
      .where(
        and(
          eq(subscriptions.workspaceId, workspaceId),
          eq(subscriptions.id, subscriptionId),
          isNull(subscriptions.deletedAt)
        )
      )
      .limit(1);
    if (!sub) throw notFound('SUBSCRIPTION_NOT_FOUND', 'Subscription not found.');

    const [link] = await tx
      .insert(subscriptionAssets)
      .values({
        workspaceId,
        subscriptionId,
        assetId,
        relationshipRole: relationshipRole.trim() || 'primary',
        linkedBy: actorUserId,
      })
      .onConflictDoUpdate({
        target: [subscriptionAssets.subscriptionId, subscriptionAssets.assetId],
        set: { relationshipRole: relationshipRole.trim() || 'primary' },
      })
      .returning();

    await tx.insert(assetLifecycleEvents).values({
      workspaceId,
      assetId,
      eventType: 'subscription_linked',
      eventDate: getTodayISO(),
      newState: { subscriptionId, subscriptionName: sub.name, relationshipRole },
      notes: `Linked to subscription ${sub.name}.`,
      actorUserId,
    });

    await writeAuditLog(tx, {
      workspaceId,
      actorUserId,
      action: 'asset.subscription_linked',
      entityType: 'asset',
      entityId: assetId,
      afterState: { subscriptionId, relationshipRole },
      ...meta,
    });

    return link!;
  });
}

export async function unlinkAssetFromSubscription(
  db: SubVaultDb,
  workspaceId: string,
  actorUserId: string,
  assetId: string,
  subscriptionId: string,
  meta: RequestMeta
) {
  assertUuid(assetId, 'INVALID_ASSET_ID', 'Invalid asset identifier.');
  assertUuid(subscriptionId, 'INVALID_SUBSCRIPTION_ID', 'Invalid subscription identifier.');
  return withWorkspaceTx(db, workspaceId, async (tx) => {
    const deleted = await tx
      .delete(subscriptionAssets)
      .where(
        and(
          eq(subscriptionAssets.workspaceId, workspaceId),
          eq(subscriptionAssets.assetId, assetId),
          eq(subscriptionAssets.subscriptionId, subscriptionId)
        )
      )
      .returning();

    if (deleted.length === 0) {
      throw notFound('ASSET_LINK_NOT_FOUND', 'Subscription-asset link not found.');
    }

    await tx.insert(assetLifecycleEvents).values({
      workspaceId,
      assetId,
      eventType: 'subscription_unlinked',
      eventDate: getTodayISO(),
      previousState: { subscriptionId },
      notes: `Unlinked from subscription ${subscriptionId}.`,
      actorUserId,
    });

    await writeAuditLog(tx, {
      workspaceId,
      actorUserId,
      action: 'asset.subscription_unlinked',
      entityType: 'asset',
      entityId: assetId,
      beforeState: { subscriptionId },
      ...meta,
    });

    return { unlinked: true };
  });
}

export async function assignIpAddress(
  db: SubVaultDb,
  workspaceId: string,
  actorUserId: string,
  input: {
    assetId?: string | null;
    providerId?: string | null;
    ipAddress: string;
    ipVersion: 4 | 6;
    cidrPrefix?: number | null;
    assignmentType?: 'public_static' | 'private' | 'floating' | 'elastic' | 'failover' | 'vpn';
    ptrRecord?: string;
    isPrimary?: boolean;
    notes?: string;
  },
  meta: RequestMeta
) {
  return withWorkspaceTx(db, workspaceId, async (tx) => {
    if (input.assetId) {
      assertUuid(input.assetId, 'INVALID_ASSET_ID', 'Invalid asset identifier.');
      const [asset] = await tx
        .select({ id: assets.id })
        .from(assets)
        .where(and(eq(assets.workspaceId, workspaceId), eq(assets.id, input.assetId), isNull(assets.deletedAt)))
        .limit(1);
      if (!asset) throw notFound('ASSET_NOT_FOUND', 'Asset not found.');
    }
    const providerId = await assertValidProvider(tx, workspaceId, input.providerId);

    const dup = await tx
      .select({ id: assetIpAddresses.id })
      .from(assetIpAddresses)
      .where(
        and(
          eq(assetIpAddresses.workspaceId, workspaceId),
          eq(assetIpAddresses.ipAddress, input.ipAddress.trim()),
          isNull(assetIpAddresses.deletedAt)
        )
      )
      .limit(1);
    if (dup.length > 0) {
      throw conflict('IP_ALREADY_ASSIGNED', 'This IP address is already tracked in this workspace.');
    }

    const [created] = await tx
      .insert(assetIpAddresses)
      .values({
        workspaceId,
        assetId: input.assetId ?? null,
        providerId,
        ipAddress: input.ipAddress.trim(),
        ipVersion: input.ipVersion,
        cidrPrefix: input.cidrPrefix ?? null,
        assignmentType: input.assignmentType ?? 'public_static',
        ptrRecord: input.ptrRecord?.trim() ?? '',
        isPrimary: Boolean(input.isPrimary),
        status: 'active',
        notes: input.notes?.trim() ?? '',
      })
      .returning();

    if (input.assetId) {
      await tx.insert(assetLifecycleEvents).values({
        workspaceId,
        assetId: input.assetId,
        eventType: 'ip_assigned',
        eventDate: getTodayISO(),
        newState: { ipAddress: created!.ipAddress, assignmentType: created!.assignmentType },
        notes: `IP address ${created!.ipAddress} assigned.`,
        actorUserId,
      });
    }

    await writeAuditLog(tx, {
      workspaceId,
      actorUserId,
      action: 'asset.ip_assigned',
      entityType: 'asset_ip_address',
      entityId: created!.id,
      afterState: { ipAddress: created!.ipAddress, assetId: input.assetId ?? null },
      ...meta,
    });

    return created!;
  });
}

export async function listAssetLifecycleEvents(
  db: SubVaultDb,
  workspaceId: string,
  assetId: string
) {
  assertUuid(assetId, 'INVALID_ASSET_ID', 'Invalid asset identifier.');
  return withWorkspaceTx(db, workspaceId, async (tx) => {
    return tx
      .select()
      .from(assetLifecycleEvents)
      .where(
        and(
          eq(assetLifecycleEvents.workspaceId, workspaceId),
          eq(assetLifecycleEvents.assetId, assetId)
        )
      )
      .orderBy(desc(assetLifecycleEvents.eventDate), desc(assetLifecycleEvents.createdAt));
  });
}

export async function softDeleteAsset(
  db: SubVaultDb,
  workspaceId: string,
  actorUserId: string,
  assetId: string,
  meta: RequestMeta
) {
  assertUuid(assetId, 'INVALID_ASSET_ID', 'Invalid asset identifier.');
  return withWorkspaceTx(db, workspaceId, async (tx) => {
    const [existing] = await tx
      .select()
      .from(assets)
      .where(and(eq(assets.workspaceId, workspaceId), eq(assets.id, assetId), isNull(assets.deletedAt)))
      .limit(1);

    if (!existing) throw notFound('ASSET_NOT_FOUND', 'Asset not found.');

    await tx
      .update(assets)
      .set({ deletedAt: new Date(), status: 'decommissioned', updatedBy: actorUserId })
      .where(and(eq(assets.workspaceId, workspaceId), eq(assets.id, assetId)));

    await tx
      .update(assetIpAddresses)
      .set({ deletedAt: new Date(), status: 'decommissioned' })
      .where(and(eq(assetIpAddresses.workspaceId, workspaceId), eq(assetIpAddresses.assetId, assetId)));

    await tx.insert(assetLifecycleEvents).values({
      workspaceId,
      assetId,
      eventType: 'decommissioned',
      eventDate: getTodayISO(),
      previousState: { status: existing.status },
      newState: { status: 'decommissioned' },
      notes: 'Asset decommissioned.',
      actorUserId,
    });

    await writeAuditLog(tx, {
      workspaceId,
      actorUserId,
      action: 'asset.deleted',
      entityType: 'asset',
      entityId: assetId,
      beforeState: { name: existing.name, assetType: existing.assetType },
      ...meta,
    });

    return { deleted: true };
  });
}
