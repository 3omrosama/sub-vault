import net from 'node:net';
import type { Request } from 'express';

export const DEFAULT_TRUSTED_PROXY_CIDRS = 'loopback';

const PREDEFINED_RANGES: Record<string, readonly string[]> = {
  loopback: ['127.0.0.1/8', '::1/128'],
  linklocal: ['169.254.0.0/16', 'fe80::/10'],
  uniquelocal: ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', 'fc00::/7'],
};

interface CidrMatcher {
  family: 4 | 6;
  network: bigint;
  mask: bigint;
  prefixLength: number;
}

export type TrustProxyFn = (addr: string, hopIndex: number) => boolean;

export interface OriginPolicyOptions {
  trustProxyHops: number;
  trustedProxyCidrs?: string;
  allowedOrigins?: readonly string[];
}

function stripIpv6ZoneId(raw: string): string {
  const zoneIdx = raw.indexOf('%');
  return zoneIdx === -1 ? raw : raw.slice(0, zoneIdx);
}

function parseIpv4ToBigInt(ip: string): bigint | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let value = 0n;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const octet = Number(part);
    if (octet < 0 || octet > 255) return null;
    value = (value << 8n) | BigInt(octet);
  }
  return value;
}

function parseIpv6ToBigInt(ip: string): bigint | null {
  const clean = stripIpv6ZoneId(ip.toLowerCase());
  const doubleColonParts = clean.split('::');
  if (doubleColonParts.length > 2) return null;

  const parseSide = (side: string): number[] | null => {
    if (side === '') return [];
    const tokens = side.split(':');
    const groups: number[] = [];
    for (let i = 0; i < tokens.length; i += 1) {
      const token = tokens[i]!;
      if (token.includes('.')) {
        if (i !== tokens.length - 1) return null;
        const ipv4 = parseIpv4ToBigInt(token);
        if (ipv4 === null) return null;
        groups.push(Number((ipv4 >> 16n) & 0xffffn), Number(ipv4 & 0xffffn));
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(token)) return null;
        groups.push(parseInt(token, 16));
      }
    }
    return groups;
  };

  const left = parseSide(doubleColonParts[0] ?? '');
  if (!left) return null;

  let groups: number[];
  if (doubleColonParts.length === 2) {
    const right = parseSide(doubleColonParts[1] ?? '');
    if (!right) return null;
    const missing = 8 - (left.length + right.length);
    if (missing < 1) return null;
    groups = [...left, ...new Array<number>(missing).fill(0), ...right];
  } else {
    if (left.length !== 8) return null;
    groups = left;
  }

  let value = 0n;
  for (const g of groups) {
    value = (value << 16n) | BigInt(g);
  }
  return value;
}

/**
 * Normalizes an IP address into { family, value }, unwrapping IPv4-mapped IPv6
 * addresses (::ffff:a.b.c.d or ::ffff:xxxx:yyyy) to canonical IPv4 so they
 * cannot bypass IPv4 CIDR rules.
 */
function parseNormalizedIp(raw: string): { family: 4 | 6; value: bigint } | null {
  const trimmed = stripIpv6ZoneId(raw.trim());
  if (!trimmed) return null;

  const version = net.isIP(trimmed);
  if (version === 4) {
    const v4 = parseIpv4ToBigInt(trimmed);
    return v4 === null ? null : { family: 4, value: v4 };
  }
  if (version === 6) {
    const v6 = parseIpv6ToBigInt(trimmed);
    if (v6 === null) return null;
    // ::ffff:0:0/96 is IPv4-mapped IPv6
    if (v6 >> 32n === 0xffffn) {
      return { family: 4, value: v6 & 0xffffffffn };
    }
    return { family: 6, value: v6 };
  }
  return null;
}

function parseSingleCidr(entry: string): CidrMatcher | null {
  const slashIdx = entry.indexOf('/');
  const ipPart = slashIdx === -1 ? entry : entry.slice(0, slashIdx);
  const prefixPart = slashIdx === -1 ? null : entry.slice(slashIdx + 1);

  const parsedIp = parseNormalizedIp(ipPart);
  if (!parsedIp) return null;

  const maxBits = parsedIp.family === 4 ? 32 : 128;
  let prefixLength = maxBits;
  if (prefixPart !== null) {
    if (!/^[1-9]\d{0,2}$/.test(prefixPart)) return null;
    prefixLength = Number(prefixPart);
    if (prefixLength < 1 || prefixLength > maxBits) return null;
  }

  const hostBits = BigInt(maxBits - prefixLength);
  const allOnes = (1n << BigInt(maxBits)) - 1n;
  const mask = (allOnes ^ ((1n << hostBits) - 1n)) & allOnes;

  return {
    family: parsedIp.family,
    network: parsedIp.value & mask,
    mask,
    prefixLength,
  };
}

function expandTrustedProxyTokens(rawCidrs: string): string[] {
  const tokens = rawCidrs
    .split(',')
    .map((t) => t.trim())
    .filter(Boolean);

  const expanded: string[] = [];
  for (const token of tokens) {
    const lower = token.toLowerCase();
    const predefined = PREDEFINED_RANGES[lower];
    if (predefined) {
      expanded.push(...predefined);
    } else {
      expanded.push(token);
    }
  }
  return expanded;
}

export function validateTrustedProxyCidrs(rawCidrs: string): string | null {
  const entries = expandTrustedProxyTokens(rawCidrs);
  for (const entry of entries) {
    if (!parseSingleCidr(entry)) {
      return `Invalid TRUSTED_PROXY_CIDRS entry: "${entry}". Expected loopback, linklocal, uniquelocal, or valid non-/0 IP/CIDR.`;
    }
  }
  return null;
}

export function validateSubnetCidr(rawCidr: string): string | null {
  const trimmed = rawCidr.trim();
  if (!trimmed.includes('/')) {
    return `Invalid subnet CIDR "${rawCidr}". Expected explicit prefix length (e.g. 172.28.0.0/24).`;
  }
  if (!parseSingleCidr(trimmed)) {
    return `Invalid subnet CIDR "${rawCidr}". Expected valid non-/0 IPv4 or IPv6 CIDR (e.g. 172.28.0.0/24).`;
  }
  return null;
}

function compileTrustedProxyMatchers(rawCidrs: string): CidrMatcher[] {
  const entries = expandTrustedProxyTokens(rawCidrs);
  const matchers: CidrMatcher[] = [];
  for (const entry of entries) {
    const parsed = parseSingleCidr(entry);
    if (!parsed) {
      throw new Error(`Invalid trusted proxy CIDR: "${entry}"`);
    }
    matchers.push(parsed);
  }
  return matchers;
}

export function isCidrCoveredByTrustedProxyCidrs(
  subnetCidr: string,
  trustedProxyCidrs: string
): boolean {
  const subnet = parseSingleCidr(subnetCidr.trim());
  if (!subnet) return false;
  const matchers = compileTrustedProxyMatchers(trustedProxyCidrs);
  for (const matcher of matchers) {
    if (
      matcher.family === subnet.family &&
      matcher.prefixLength <= subnet.prefixLength &&
      (subnet.network & matcher.mask) === matcher.network
    ) {
      return true;
    }
  }
  return false;
}

function isAddressInMatchers(addr: string, matchers: readonly CidrMatcher[]): boolean {
  if (!addr || matchers.length === 0) return false;
  const parsed = parseNormalizedIp(addr);
  if (!parsed) return false;

  for (const matcher of matchers) {
    if (matcher.family === parsed.family && (parsed.value & matcher.mask) === matcher.network) {
      return true;
    }
  }
  return false;
}

export function createTrustProxyFn(options: {
  trustProxyHops: number;
  trustedProxyCidrs?: string;
}): TrustProxyFn {
  const hops = Number.isFinite(options.trustProxyHops)
    ? Math.max(0, Math.floor(options.trustProxyHops))
    : 0;
  if (hops === 0) {
    return () => false;
  }

  const rawCidrs =
    options.trustedProxyCidrs !== undefined
      ? options.trustedProxyCidrs
      : DEFAULT_TRUSTED_PROXY_CIDRS;
  const matchers = compileTrustedProxyMatchers(rawCidrs);
  if (matchers.length === 0) {
    return () => false;
  }

  return (addr: string, hopIndex: number): boolean => {
    if (hopIndex >= hops) return false;
    return isAddressInMatchers(addr, matchers);
  };
}

/**
 * Extracts and validates an HTTP/HTTPS origin from an Origin or Referer header.
 * Explicitly rejects `'null'`, non-HTTP(S) schemes, embedded credentials, and whitespace/CRLF.
 */
export function extractHttpOrigin(headerValue: string | string[] | undefined): string | null {
  if (typeof headerValue !== 'string') return null;
  const trimmed = headerValue.trim();
  if (!trimmed || /[\r\n\s]/.test(trimmed)) return null;

  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    if (!parsed.hostname || parsed.username !== '' || parsed.password !== '') {
      return null;
    }
    if (/^https?:\/\/[^/?#]*@/i.test(trimmed)) {
      return null;
    }
    if (!parsed.origin || parsed.origin === 'null') {
      return null;
    }
    return parsed.origin;
  } catch {
    return null;
  }
}

/**
 * Validates and normalizes a single authority (`host[:port]`) value from `Host` or
 * an individual entry of `X-Forwarded-Host`. Fails closed on spoofing patterns such as
 * `@`, whitespace, control characters, paths, queries, fragments, commas, or invalid ports.
 */
export function normalizeSingleAuthorityHost(raw: string | string[] | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const candidate = raw.trim();
  if (!candidate) return null;
  if (/[\x00-\x20\x7f,@/?#\\]/.test(candidate)) return null;

  const closingBracketIdx = candidate.lastIndexOf(']');
  if (candidate.startsWith('[')) {
    if (closingBracketIdx === -1) return null;
  } else if (closingBracketIdx !== -1) {
    return null;
  }

  const colonIdx = candidate.indexOf(':', closingBracketIdx !== -1 ? closingBracketIdx : 0);
  if (colonIdx !== -1) {
    const portStr = candidate.slice(colonIdx + 1);
    if (!/^\d{1,5}$/.test(portStr)) return null;
    const portNum = Number(portStr);
    if (portNum < 1 || portNum > 65535) return null;
  }

  try {
    const parsed = new URL(`http://${candidate}`);
    if (
      parsed.username !== '' ||
      parsed.password !== '' ||
      parsed.pathname !== '/' ||
      parsed.search !== '' ||
      parsed.hash !== '' ||
      !parsed.hostname
    ) {
      return null;
    }
    return parsed.host;
  } catch {
    return null;
  }
}

function buildCanonicalOrigin(protocol: 'http' | 'https', authorityHost: string): string | null {
  try {
    const parsed = new URL(`${protocol}://${authorityHost}`);
    if (
      parsed.protocol !== `${protocol}:` ||
      !parsed.hostname ||
      parsed.username !== '' ||
      parsed.password !== '' ||
      parsed.pathname !== '/' ||
      parsed.search !== '' ||
      parsed.hash !== '' ||
      parsed.origin === 'null'
    ) {
      return null;
    }
    return parsed.origin;
  } catch {
    return null;
  }
}

function resolveTrustedForwardedProto(
  rawHeader: string | string[] | undefined,
  trustHops: number
): { valid: boolean; protocol?: 'http' | 'https' } {
  if (rawHeader === undefined) {
    return { valid: true };
  }
  if (typeof rawHeader !== 'string') {
    return { valid: false };
  }
  const entries = rawHeader.split(',').map((part) => part.trim().toLowerCase());
  if (entries.length === 0 || entries.some((p) => p !== 'http' && p !== 'https')) {
    return { valid: false };
  }
  const selected =
    entries.length > trustHops ? entries[entries.length - trustHops]! : entries[0]!;
  return { valid: true, protocol: selected as 'http' | 'https' };
}

function resolveTrustedForwardedHost(
  rawHeader: string | string[] | undefined,
  trustHops: number
): { valid: boolean; host?: string } {
  if (rawHeader === undefined) {
    return { valid: true };
  }
  if (typeof rawHeader !== 'string') {
    return { valid: false };
  }
  if (rawHeader.trim() === '') {
    return { valid: true };
  }

  const rawEntries = rawHeader.split(',');
  const normalizedEntries: string[] = [];
  for (const rawEntry of rawEntries) {
    const normalized = normalizeSingleAuthorityHost(rawEntry);
    if (!normalized) {
      return { valid: false };
    }
    normalizedEntries.push(normalized);
  }

  const relevant =
    normalizedEntries.length > trustHops
      ? normalizedEntries.slice(normalizedEntries.length - trustHops)
      : normalizedEntries;

  // Reject conflicting host values within trusted hops to prevent header-smuggling ambiguity
  if (new Set(relevant).size > 1) {
    return { valid: false };
  }

  return { valid: true, host: relevant[0]! };
}

function parseForwardedForEntries(rawHeader: string | string[] | undefined): string[] {
  if (typeof rawHeader !== 'string') return [];
  return rawHeader
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean);
}

/**
 * Counts consecutive trusted proxy hops starting from the direct TCP socket peer (hop 0)
 * and walking right-to-left through `X-Forwarded-For` up to `trustHops`.
 */
export function countVerifiedTrustedProxyHops(
  req: Request,
  trustHops: number,
  trustProxyFn: TrustProxyFn
): number {
  if (trustHops <= 0) return 0;

  const socket = req.socket as { remoteAddress?: string } | undefined;
  const remoteAddress = socket?.remoteAddress ?? '';
  if (!trustProxyFn(remoteAddress, 0)) {
    return 0;
  }

  let verifiedHops = 1;
  if (trustHops === 1) {
    return verifiedHops;
  }

  const xffEntries = parseForwardedForEntries(req.headers['x-forwarded-for']);
  for (let hopIndex = 1; hopIndex < trustHops; hopIndex += 1) {
    const xffIdx = xffEntries.length - hopIndex;
    if (xffIdx < 0) break;
    const hopAddr = xffEntries[xffIdx]!;
    if (!trustProxyFn(hopAddr, hopIndex)) {
      break;
    }
    verifiedHops += 1;
  }

  return verifiedHops;
}

/**
 * Resolves the canonical public origin (`scheme://host[:port]`) serving this request.
 *
 * Security invariants:
 * - Forwarded headers (`X-Forwarded-Proto`, `X-Forwarded-Host`) are trusted ONLY when
 *   `trustProxyHops > 0` AND the direct TCP peer (`req.socket.remoteAddress`) belongs to
 *   a configured trusted proxy subnet, capped at consecutive verified hops in `X-Forwarded-For`.
 * - Malformed `Host` or `X-Forwarded-*` headers always fail closed (`null`).
 */
export function resolveRequestPublicOrigin(
  req: Request,
  options: {
    trustProxyHops: number;
    trustedProxyCidrs?: string;
    trustProxyFn?: TrustProxyFn;
  }
): string | null {
  const trustHops = Number.isFinite(options.trustProxyHops)
    ? Math.max(0, Math.floor(options.trustProxyHops))
    : 0;
  const trustProxyFn =
    options.trustProxyFn ??
    createTrustProxyFn({
      trustProxyHops: trustHops,
      trustedProxyCidrs: options.trustedProxyCidrs,
    });

  const socket = req.socket as { remoteAddress?: string; encrypted?: boolean } | undefined;
  const verifiedHops = countVerifiedTrustedProxyHops(req, trustHops, trustProxyFn);
  const isTrustedProxy = verifiedHops > 0;
  const socketProtocol: 'http' | 'https' = socket?.encrypted ? 'https' : 'http';

  const rawHostHeader = req.headers.host;
  const directHost =
    rawHostHeader !== undefined ? normalizeSingleAuthorityHost(rawHostHeader) : null;
  if (rawHostHeader !== undefined && !directHost) {
    return null;
  }

  if (!isTrustedProxy) {
    if (!directHost) return null;
    return buildCanonicalOrigin(socketProtocol, directHost);
  }

  const protoResult = resolveTrustedForwardedProto(
    req.headers['x-forwarded-proto'],
    verifiedHops
  );
  if (!protoResult.valid) {
    return null;
  }

  const hostResult = resolveTrustedForwardedHost(req.headers['x-forwarded-host'], verifiedHops);
  if (!hostResult.valid) {
    return null;
  }

  const resolvedProtocol = protoResult.protocol ?? socketProtocol;
  const resolvedHost = hostResult.host ?? directHost;
  if (!resolvedHost) {
    return null;
  }

  return buildCanonicalOrigin(resolvedProtocol, resolvedHost);
}

export function buildAllowedOriginSet(allowedOrigins: readonly string[] = []): Set<string> {
  const set = new Set<string>();
  for (const raw of allowedOrigins) {
    const normalized = extractHttpOrigin(raw);
    if (normalized) {
      set.add(normalized);
    }
  }
  return set;
}

export function isRequestOriginPermitted(
  req: Request,
  candidateOrigin: string | null,
  policy: {
    trustProxyHops: number;
    trustedProxyCidrs?: string;
    trustProxyFn?: TrustProxyFn;
    allowedOriginSet: ReadonlySet<string>;
  }
): boolean {
  if (!candidateOrigin) return false;
  if (policy.allowedOriginSet.has(candidateOrigin)) {
    return true;
  }
  const publicOrigin = resolveRequestPublicOrigin(req, {
    trustProxyHops: policy.trustProxyHops,
    trustedProxyCidrs: policy.trustedProxyCidrs,
    trustProxyFn: policy.trustProxyFn,
  });
  return publicOrigin !== null && publicOrigin === candidateOrigin;
}
