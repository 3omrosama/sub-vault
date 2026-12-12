import { NavModuleId } from '../types/subvault';

export const PAGE_QUERY_PARAM = 'page';
export const DEFAULT_NAV_MODULE: NavModuleId = 'dashboard';

const NAV_MODULE_MAP: Record<NavModuleId, true> = {
  dashboard: true,
  subscriptions: true,
  domains: true,
  servers: true,
  software: true,
  providers: true,
  invoices: true,
  calendar: true,
  reports: true,
  categories: true,
  payments: true,
  notifications: true,
  settings: true,
  profile: true,
};

export const VALID_NAV_MODULES = Object.keys(NAV_MODULE_MAP) as NavModuleId[];

export function isValidNavModuleId(value: unknown): value is NavModuleId {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(NAV_MODULE_MAP, value);
}

export function parseNavModuleFromSearch(search: string): NavModuleId {
  if (!search) return DEFAULT_NAV_MODULE;
  try {
    const normalized = search.startsWith('?') ? search : `?${search}`;
    const raw = new URLSearchParams(normalized).get(PAGE_QUERY_PARAM)?.trim();
    return raw && isValidNavModuleId(raw) ? raw : DEFAULT_NAV_MODULE;
  } catch {
    return DEFAULT_NAV_MODULE;
  }
}

export function hasInvalidNavModuleParam(search: string): boolean {
  if (!search) return false;
  try {
    const normalized = search.startsWith('?') ? search : `?${search}`;
    const params = new URLSearchParams(normalized);
    if (!params.has(PAGE_QUERY_PARAM)) return false;
    const raw = params.get(PAGE_QUERY_PARAM)?.trim() ?? '';
    return !isValidNavModuleId(raw);
  } catch {
    return false;
  }
}

export interface RelativeLocationLike {
  pathname: string;
  search: string;
  hash?: string;
}

export function buildRelativeUrlWithPage(
  location: RelativeLocationLike,
  page: NavModuleId
): string {
  const safePage: NavModuleId = isValidNavModuleId(page) ? page : DEFAULT_NAV_MODULE;
  const rawSearch = location.search || '';
  const normalizedSearch = rawSearch.startsWith('?') ? rawSearch.slice(1) : rawSearch;
  const params = new URLSearchParams(normalizedSearch);

  if (safePage === DEFAULT_NAV_MODULE) {
    params.delete(PAGE_QUERY_PARAM);
  } else {
    params.set(PAGE_QUERY_PARAM, safePage);
  }

  const query = params.toString();
  const pathname = location.pathname || '/';
  const hash = location.hash || '';
  return `${pathname}${query ? `?${query}` : ''}${hash}`;
}
