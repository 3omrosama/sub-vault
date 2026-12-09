export class ApiClientError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: Array<{ field?: string; reason: string }>;

  constructor(
    status: number,
    code: string,
    message: string,
    details?: Array<{ field?: string; reason: string }>
  ) {
    super(message);
    this.name = 'ApiClientError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export function getCsrfToken(): string | null {
  if (typeof document === 'undefined') return null;
  const parts = document.cookie.split(';');
  for (const raw of parts) {
    const idx = raw.indexOf('=');
    if (idx <= 0) continue;
    const key = raw.slice(0, idx).trim();
    if (key === 'sv_csrf') {
      return decodeURIComponent(raw.slice(idx + 1).trim());
    }
  }
  return null;
}

let unauthorizedHandler: (() => void) | null = null;
let refreshInFlight: Promise<boolean> | null = null;

export function setUnauthorizedHandler(fn: (() => void) | null): void {
  unauthorizedHandler = fn;
}

async function tryRefreshSession(): Promise<boolean> {
  if (refreshInFlight) return refreshInFlight;

  refreshInFlight = (async () => {
    try {
      const headers: Record<string, string> = {};
      const csrf = getCsrfToken();
      if (csrf) headers['X-CSRF-Token'] = csrf;

      const res = await fetch('/api/v1/auth/refresh', {
        method: 'POST',
        credentials: 'include',
        headers,
      });
      return res.ok;
    } catch {
      return false;
    } finally {
      refreshInFlight = null;
    }
  })();

  return refreshInFlight;
}

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const SKIP_REFRESH_PATHS = new Set([
  '/api/v1/auth/login',
  '/api/v1/auth/register',
  '/api/v1/auth/refresh',
]);

export async function apiRequest<T>(
  path: string,
  options: {
    method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
    body?: unknown;
    skipRefresh?: boolean;
  } = {}
): Promise<T> {
  const method = options.method || 'GET';

  const execute = async (): Promise<Response> => {
    const headers: Record<string, string> = {};
    if (options.body !== undefined) {
      headers['Content-Type'] = 'application/json';
    }
    if (!SAFE_METHODS.has(method)) {
      const csrf = getCsrfToken();
      if (csrf) {
        headers['X-CSRF-Token'] = csrf;
      }
    }

    return fetch(path, {
      method,
      credentials: 'include',
      headers,
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
    });
  };

  let res = await execute();

  if (
    res.status === 401 &&
    !options.skipRefresh &&
    !SKIP_REFRESH_PATHS.has(path)
  ) {
    const refreshed = await tryRefreshSession();
    if (refreshed) {
      res = await execute();
    } else {
      unauthorizedHandler?.();
    }
  }

  const text = await res.text();
  let parsed: Record<string, unknown> | null = null;
  if (text) {
    try {
      parsed = JSON.parse(text) as Record<string, unknown>;
    } catch {
      parsed = null;
    }
  }

  if (!res.ok) {
    const errObj =
      parsed && typeof parsed.error === 'object' && parsed.error !== null
        ? (parsed.error as {
            code?: string;
            message?: string;
            details?: Array<{ field?: string; reason: string }>;
          })
        : null;
    throw new ApiClientError(
      res.status,
      errObj?.code || `HTTP_${res.status}`,
      errObj?.message || `Request failed with status ${res.status}.`,
      errObj?.details
    );
  }

  return (parsed ?? ({} as Record<string, unknown>)) as T;
}

export async function apiDownloadBlob(url: string): Promise<Blob> {
  let res = await fetch(url, {
    method: 'GET',
    credentials: 'include',
  });
  if (res.status === 401) {
    const refreshed = await tryRefreshSession();
    if (refreshed) {
      res = await fetch(url, {
        method: 'GET',
        credentials: 'include',
      });
    } else {
      unauthorizedHandler?.();
    }
  }
  if (!res.ok) {
    throw new ApiClientError(res.status, `HTTP_${res.status}`, 'Failed to download attachment.');
  }
  return res.blob();
}
