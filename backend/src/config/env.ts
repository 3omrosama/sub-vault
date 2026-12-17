import crypto from 'node:crypto';
import fs from 'node:fs';
import dotenv from 'dotenv';
import { z } from 'zod';
import {
  DEFAULT_TRUSTED_PROXY_CIDRS,
  extractHttpOrigin,
  isCidrCoveredByTrustedProxyCidrs,
  validateSubnetCidr,
  validateTrustedProxyCidrs,
} from '../middleware/origin.js';

dotenv.config();

/**
 * Reads a configuration secret from either `KEY` or Docker Secret file `KEY_FILE` (e.g. /run/secrets/*).
 * When both are present, `KEY_FILE` takes precedence to favor mounted Docker Secrets over env vars.
 */
export function resolveEnvOrFile(
  source: NodeJS.ProcessEnv,
  key: string
): string | undefined {
  const fileKey = `${key}_FILE`;
  const filePath = source[fileKey]?.trim();
  if (filePath) {
    if (!fs.existsSync(filePath)) {
      throw new Error(`Secret file specified by ${fileKey} does not exist: ${filePath}`);
    }
    const content = fs.readFileSync(filePath, 'utf8').trim();
    if (!content) {
      throw new Error(`Secret file specified by ${fileKey} is empty: ${filePath}`);
    }
    return content;
  }
  const direct = source[key]?.trim();
  return direct && direct.length > 0 ? direct : undefined;
}

function buildPostgresUrlFromParts(options: {
  host?: string;
  port?: string;
  dbName?: string;
  user?: string;
  password?: string;
}): string | undefined {
  if (!options.host || !options.dbName || !options.user || !options.password) {
    return undefined;
  }
  const port = options.port || '5432';
  const encodedUser = encodeURIComponent(options.user);
  const encodedPass = encodeURIComponent(options.password);
  return `postgresql://${encodedUser}:${encodedPass}@${options.host}:${port}/${options.dbName}`;
}

const PG_IDENTIFIER_REGEX = /^[a-z_][a-z0-9_]{0,62}$/;

export type PublicAppUrlValidationResult =
  | { ok: true; normalized: string }
  | { ok: false; message: string };

/**
 * Validates and normalizes PUBLIC_APP_URL for trusted link generation (e.g., password reset emails).
 * Only http:// and https:// URLs without embedded credentials, CR/LF, whitespace, query, or hash are allowed.
 */
export function validatePublicAppUrl(raw: string): PublicAppUrlValidationResult {
  if (/[\r\n]/.test(raw)) {
    return { ok: false, message: 'PUBLIC_APP_URL must not contain CR or LF characters.' };
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, message: 'PUBLIC_APP_URL must be a non-empty http:// or https:// URL.' };
  }
  if (/\s/.test(trimmed)) {
    return { ok: false, message: 'PUBLIC_APP_URL must not contain whitespace.' };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, message: 'PUBLIC_APP_URL must be a valid http:// or https:// URL.' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, message: 'PUBLIC_APP_URL must use http:// or https:// protocol.' };
  }
  if (!parsed.hostname) {
    return { ok: false, message: 'PUBLIC_APP_URL must include a valid host.' };
  }
  if (
    parsed.username !== '' ||
    parsed.password !== '' ||
    /^https?:\/\/[^/?#]*@/i.test(trimmed)
  ) {
    return { ok: false, message: 'PUBLIC_APP_URL must not contain embedded credentials.' };
  }
  if (parsed.search !== '' || parsed.hash !== '') {
    return {
      ok: false,
      message: 'PUBLIC_APP_URL must not contain query parameters or URL fragments.',
    };
  }
  const cleanPath = parsed.pathname.replace(/\/+$/, '');
  return {
    ok: true,
    normalized: `${parsed.origin}${cleanPath}`,
  };
}

const envSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'staging', 'production']).default('development'),
    PORT: z.coerce.number().int().min(1).max(65535).default(4000),
    HOST: z.string().min(1).default('127.0.0.1'),
    APP_VERSION: z.string().default('0.0.0-dev'),
    APP_GIT_SHA: z.string().default('unknown'),
    TRUST_PROXY_HOPS: z.coerce.number().int().min(0).max(10).default(2),
    EDGE_NET_SUBNET: z
      .string()
      .trim()
      .superRefine((val, ctx) => {
        if (!val) return;
        const errorMsg = validateSubnetCidr(val);
        if (errorMsg) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: errorMsg,
          });
        }
      })
      .optional(),
    TRUSTED_PROXY_CIDRS: z
      .string()
      .default(DEFAULT_TRUSTED_PROXY_CIDRS)
      .superRefine((val, ctx) => {
        const errorMsg = validateTrustedProxyCidrs(val);
        if (errorMsg) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: errorMsg,
          });
        }
      }),
    CORS_ORIGIN: z
      .string()
      .default('')
      .transform((val) => val.trim())
      .superRefine((val, ctx) => {
        if (!val) return;
        const entries = val
          .split(',')
          .map((o) => o.trim())
          .filter(Boolean);
        if (entries.some((o) => o === '*')) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: 'CORS_ORIGIN must not be wildcard "*" for authenticated API security.',
          });
          return;
        }
        for (const entry of entries) {
          if (!extractHttpOrigin(entry)) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              message: `CORS_ORIGIN contains an invalid origin: "${entry}". Expected http:// or https:// origin.`,
            });
            return;
          }
        }
      }),
    DATABASE_URL: z
      .string()
      .min(1, 'DATABASE_URL (or DATABASE_URL_FILE / DB_* parts) is required')
      .refine(
        (val) => val.startsWith('postgres://') || val.startsWith('postgresql://'),
        'DATABASE_URL must be a valid PostgreSQL connection string'
      ),
    MIGRATION_DATABASE_URL: z
      .string()
      .optional()
      .refine(
        (val) => !val || val.startsWith('postgres://') || val.startsWith('postgresql://'),
        'MIGRATION_DATABASE_URL must be a valid PostgreSQL connection string'
      ),
    DB_APP_USER: z
      .string()
      .regex(PG_IDENTIFIER_REGEX, 'DB_APP_USER must be a lowercase PostgreSQL identifier')
      .default('subvault_app'),
    DB_APP_PASSWORD: z.string().min(12).optional(),
    DB_POOL_MAX: z.coerce.number().int().min(1).max(100).default(20),
    DB_IDLE_TIMEOUT_MS: z.coerce.number().int().min(1000).default(30000),
    DB_CONNECTION_TIMEOUT_MS: z.coerce.number().int().min(500).default(5000),
    JWT_SECRET: z.string().min(32, 'JWT_SECRET must be at least 32 characters'),
    COOKIE_SECRET: z.string().min(32, 'COOKIE_SECRET must be at least 32 characters'),
    VAULT_KEK: z.string().min(32, 'VAULT_KEK must be at least 32 characters'),
    PUBLIC_APP_URL: z
      .string()
      .superRefine((val, ctx) => {
        const result = validatePublicAppUrl(val);
        if (!result.ok) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: result.message,
          });
        }
      })
      .transform((val) => {
        const result = validatePublicAppUrl(val);
        return result.ok ? result.normalized : val;
      })
      .optional(),
    COOKIE_SECURE: z.boolean(),
    COOKIE_SAME_SITE: z.enum(['lax', 'strict', 'none']).optional(),
    ACCESS_TOKEN_TTL_SECONDS: z.coerce.number().int().min(60).max(3600).default(900),
    REFRESH_TOKEN_TTL_DAYS: z.coerce.number().int().min(1).max(90).default(30),
    REAUTH_WINDOW_MINUTES: z.coerce.number().int().min(1).max(60).default(15),
    AUTH_RATE_LIMIT_WINDOW_MS: z.coerce.number().int().min(1000).default(15 * 60 * 1000),
    AUTH_RATE_LIMIT_MAX: z.coerce.number().int().min(1).max(1000).default(20),
    STORAGE_DRIVER: z.enum(['local', 'minio']).default('local'),
    LOCAL_UPLOAD_DIR: z.string().min(1).default('./data/uploads'),
    MINIO_ENDPOINT: z.string().min(1).default('minio'),
    MINIO_PORT: z.coerce.number().int().min(1).max(65535).default(9000),
    MINIO_USE_SSL: z.boolean().default(false),
    MINIO_BUCKET: z.string().min(3).max(63).default('subvault-invoices'),
    MINIO_ACCESS_KEY: z.string().optional(),
    MINIO_SECRET_KEY: z.string().optional(),
    SYSTEM_SMTP_HOST: z
      .string()
      .trim()
      .min(1)
      .max(255)
      .refine((v) => !/[\s\r\n]/.test(v), 'SYSTEM_SMTP_HOST must not contain whitespace')
      .optional(),
    SYSTEM_SMTP_PORT: z.coerce.number().int().min(1).max(65535).default(587),
    SYSTEM_SMTP_ENCRYPTION: z.enum(['none', 'ssl_tls', 'starttls']).default('starttls'),
    SYSTEM_SMTP_USERNAME: z
      .string()
      .refine((v) => !/[\r\n]/.test(v), 'SYSTEM_SMTP_USERNAME must not contain CR or LF characters')
      .transform((v) => v.trim())
      .refine(
        (v) => v.length > 0 && v.length <= 255,
        'SYSTEM_SMTP_USERNAME must be between 1 and 255 characters'
      )
      .optional(),
    SYSTEM_SMTP_PASSWORD: z.string().min(1).max(512).optional(),
    SYSTEM_SMTP_SENDER_NAME: z.string().trim().min(1).max(120).default('SubVault'),
    SYSTEM_SMTP_SENDER_EMAIL: z
      .string()
      .trim()
      .email('SYSTEM_SMTP_SENDER_EMAIL must be a valid email address')
      .max(255)
      .optional(),
    WORKER_INTERVAL_MS: z.coerce.number().int().min(5000).default(60000),
    GITHUB_TOKEN: z.string().min(1).optional(),
    UPDATE_CHECK_REPO: z
      .string()
      .trim()
      .regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/, 'UPDATE_CHECK_REPO must be in owner/repo format')
      .default('3omrosama/sub-vault'),
    UPDATE_CHECK_BRANCH: z
      .string()
      .trim()
      .min(1)
      .refine((v) => !/[\s\r\n]/.test(v), 'UPDATE_CHECK_BRANCH must not contain whitespace')
      .default('main'),
    UPDATE_CHECK_TTL_SECONDS: z.coerce.number().int().min(0).default(300),
    UPDATE_CHECK_TIMEOUT_MS: z.coerce.number().int().min(1).default(4000),
    UPDATE_RUNNER_DIR: z.string().trim().min(1).default('/var/lib/subvault-update'),
    UPDATE_RUNNER_POLL_MS: z.coerce.number().int().min(100).default(3000),
    UPDATE_RUNNER_STALE_MINUTES: z.coerce.number().int().min(1).default(30),
    LOG_LEVEL: z
      .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'])
      .default('info'),
  })
  .superRefine((data, ctx) => {
    const origins = data.CORS_ORIGIN.split(',')
      .map((o) => o.trim().toLowerCase())
      .filter(Boolean);
    const hasHttpsOrigin = origins.some((o) => o.startsWith('https://'));
    const hasHttpsPublicUrl = Boolean(data.PUBLIC_APP_URL?.toLowerCase().startsWith('https://'));

    if ((data.NODE_ENV === 'production' || data.NODE_ENV === 'staging') && !data.PUBLIC_APP_URL) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['PUBLIC_APP_URL'],
        message: 'PUBLIC_APP_URL is required in staging and production environments.',
      });
    }

    if (
      (data.NODE_ENV === 'production' || data.NODE_ENV === 'staging') &&
      (hasHttpsPublicUrl || hasHttpsOrigin) &&
      !data.COOKIE_SECURE
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['COOKIE_SECURE'],
        message:
          'COOKIE_SECURE must be true in staging and production environments when PUBLIC_APP_URL or CORS_ORIGIN uses HTTPS.',
      });
    }

    if (data.COOKIE_SAME_SITE === 'none' && !data.COOKIE_SECURE) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['COOKIE_SAME_SITE'],
        message: 'COOKIE_SAME_SITE=none requires COOKIE_SECURE=true.',
      });
    }

    if (
      data.EDGE_NET_SUBNET &&
      data.TRUST_PROXY_HOPS > 0 &&
      validateTrustedProxyCidrs(data.TRUSTED_PROXY_CIDRS) === null &&
      validateSubnetCidr(data.EDGE_NET_SUBNET) === null &&
      !isCidrCoveredByTrustedProxyCidrs(data.EDGE_NET_SUBNET, data.TRUSTED_PROXY_CIDRS)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['TRUSTED_PROXY_CIDRS'],
        message: `EDGE_NET_SUBNET (${data.EDGE_NET_SUBNET}) is not covered by TRUSTED_PROXY_CIDRS ("${data.TRUSTED_PROXY_CIDRS}"). Include ${data.EDGE_NET_SUBNET} in TRUSTED_PROXY_CIDRS so Edge Nginx requests on edge_net are trusted.`,
      });
    }

    if (data.STORAGE_DRIVER === 'minio' && (!data.MINIO_ACCESS_KEY || !data.MINIO_SECRET_KEY)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['MINIO_ACCESS_KEY'],
        message: 'MINIO_ACCESS_KEY and MINIO_SECRET_KEY (or *_FILE) are required when STORAGE_DRIVER=minio.',
      });
    }

    const hasSystemSmtpHost = Boolean(data.SYSTEM_SMTP_HOST);
    const hasSystemSmtpSender = Boolean(data.SYSTEM_SMTP_SENDER_EMAIL);
    const hasSystemSmtpUser = Boolean(data.SYSTEM_SMTP_USERNAME);
    const hasSystemSmtpPass = Boolean(data.SYSTEM_SMTP_PASSWORD);

    if (hasSystemSmtpHost !== hasSystemSmtpSender) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: [hasSystemSmtpHost ? 'SYSTEM_SMTP_SENDER_EMAIL' : 'SYSTEM_SMTP_HOST'],
        message:
          'SYSTEM_SMTP_HOST and SYSTEM_SMTP_SENDER_EMAIL must both be configured together to enable system SMTP.',
      });
    }

    if (hasSystemSmtpUser !== hasSystemSmtpPass) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: [hasSystemSmtpUser ? 'SYSTEM_SMTP_PASSWORD' : 'SYSTEM_SMTP_USERNAME'],
        message: 'SYSTEM_SMTP_USERNAME and SYSTEM_SMTP_PASSWORD must both be configured together.',
      });
    }

    if ((hasSystemSmtpUser || hasSystemSmtpPass) && (!hasSystemSmtpHost || !hasSystemSmtpSender)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['SYSTEM_SMTP_HOST'],
        message:
          'SYSTEM_SMTP_USERNAME and SYSTEM_SMTP_PASSWORD cannot be configured when SYSTEM_SMTP_HOST and SYSTEM_SMTP_SENDER_EMAIL are absent.',
      });
    }
  });

export type AppEnv = z.infer<typeof envSchema>;

let cachedEnv: AppEnv | null = null;

function parseOptionalBool(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined || value.trim() === '') return fallback;
  const normalized = value.trim().toLowerCase();
  if (normalized === 'true' || normalized === '1') return true;
  if (normalized === 'false' || normalized === '0') return false;
  return fallback;
}

export function loadEnv(source: NodeJS.ProcessEnv = process.env): AppEnv {
  const nodeEnv = source.NODE_ENV || 'development';
  const isProdLike = nodeEnv === 'production' || nodeEnv === 'staging';

  const dbAppUser = source.DB_APP_USER?.trim() || 'subvault_app';
  const dbAppPassword = resolveEnvOrFile(source, 'DB_APP_PASSWORD');
  const dbAdminUser = source.DB_ADMIN_USER?.trim() || 'postgres';
  const dbAdminPassword = resolveEnvOrFile(source, 'DB_ADMIN_PASSWORD');

  const databaseUrl =
    resolveEnvOrFile(source, 'DATABASE_URL') ??
    buildPostgresUrlFromParts({
      host: source.DB_HOST,
      port: source.DB_PORT,
      dbName: source.DB_NAME,
      user: dbAppUser,
      password: dbAppPassword,
    });

  const migrationDatabaseUrl =
    resolveEnvOrFile(source, 'MIGRATION_DATABASE_URL') ??
    buildPostgresUrlFromParts({
      host: source.DB_HOST,
      port: source.DB_PORT,
      dbName: source.DB_NAME,
      user: dbAdminUser,
      password: dbAdminPassword,
    });

  // In production/staging, secrets MUST be explicitly supplied via env or Docker Secret *_FILE.
  // In local dev/test only, ephemeral in-memory random keys are generated if omitted.
  const jwtSecret =
    resolveEnvOrFile(source, 'JWT_SECRET') ??
    (isProdLike ? undefined : crypto.randomBytes(32).toString('hex'));

  const cookieSecret =
    resolveEnvOrFile(source, 'COOKIE_SECRET') ??
    (isProdLike ? undefined : crypto.randomBytes(32).toString('hex'));

  const vaultKek =
    resolveEnvOrFile(source, 'VAULT_KEK') ??
    (isProdLike ? undefined : crypto.randomBytes(32).toString('hex'));

  const rawCorsOrigin = source.CORS_ORIGIN?.trim() ?? '';
  const hasHttpsOrigin = rawCorsOrigin
    .split(',')
    .map((o) => o.trim().toLowerCase())
    .filter(Boolean)
    .some((o) => o.startsWith('https://'));

  const rawPublicAppUrl = source.PUBLIC_APP_URL;
  const publicAppUrl =
    rawPublicAppUrl !== undefined &&
    (rawPublicAppUrl.trim().length > 0 || /[\r\n]/.test(rawPublicAppUrl))
      ? rawPublicAppUrl
      : undefined;
  const hasHttpsPublicUrl = Boolean(publicAppUrl?.trim().toLowerCase().startsWith('https://'));

  const cookieSecure = parseOptionalBool(
    source.COOKIE_SECURE,
    isProdLike && (hasHttpsOrigin || hasHttpsPublicUrl)
  );
  const trustedProxyCidrs =
    source.TRUSTED_PROXY_CIDRS !== undefined
      ? source.TRUSTED_PROXY_CIDRS.trim()
      : DEFAULT_TRUSTED_PROXY_CIDRS;
  const rawEdgeNetSubnet = source.EDGE_NET_SUBNET?.trim();
  const edgeNetSubnet = rawEdgeNetSubnet && rawEdgeNetSubnet.length > 0 ? rawEdgeNetSubnet : undefined;

  const minioUseSsl = parseOptionalBool(source.MINIO_USE_SSL, false);
  const minioAccessKey =
    resolveEnvOrFile(source, 'MINIO_ACCESS_KEY') ?? resolveEnvOrFile(source, 'MINIO_ROOT_USER');
  const minioSecretKey =
    resolveEnvOrFile(source, 'MINIO_SECRET_KEY') ?? resolveEnvOrFile(source, 'MINIO_ROOT_PASSWORD');

  const systemSmtpHost = resolveEnvOrFile(source, 'SYSTEM_SMTP_HOST');
  const systemSmtpPort = source.SYSTEM_SMTP_PORT?.trim() || undefined;
  const systemSmtpEncryption = source.SYSTEM_SMTP_ENCRYPTION?.trim() || undefined;
  const rawSystemSmtpUsername = source.SYSTEM_SMTP_USERNAME_FILE?.trim()
    ? resolveEnvOrFile(source, 'SYSTEM_SMTP_USERNAME')
    : source.SYSTEM_SMTP_USERNAME;
  const systemSmtpUsername =
    rawSystemSmtpUsername !== undefined &&
    (rawSystemSmtpUsername.trim().length > 0 || /[\r\n]/.test(rawSystemSmtpUsername))
      ? rawSystemSmtpUsername
      : undefined;
  const systemSmtpPassword = resolveEnvOrFile(source, 'SYSTEM_SMTP_PASSWORD');
  const systemSmtpSenderName = source.SYSTEM_SMTP_SENDER_NAME?.trim() || undefined;
  const systemSmtpSenderEmail = resolveEnvOrFile(source, 'SYSTEM_SMTP_SENDER_EMAIL')?.toLowerCase();

  const appVersion = source.APP_VERSION?.trim() || undefined;
  const appGitSha = source.APP_GIT_SHA?.trim() || undefined;
  const githubToken = resolveEnvOrFile(source, 'GITHUB_TOKEN');
  const updateCheckRepo = source.UPDATE_CHECK_REPO?.trim() || undefined;
  const updateCheckBranch = source.UPDATE_CHECK_BRANCH?.trim() || undefined;
  const updateCheckTtlSeconds = source.UPDATE_CHECK_TTL_SECONDS?.trim() || undefined;
  const updateCheckTimeoutMs = source.UPDATE_CHECK_TIMEOUT_MS?.trim() || undefined;
  const updateRunnerDir = source.UPDATE_RUNNER_DIR?.trim() || undefined;
  const updateRunnerPollMs = source.UPDATE_RUNNER_POLL_MS?.trim() || undefined;
  const updateRunnerStaleMinutes = source.UPDATE_RUNNER_STALE_MINUTES?.trim() || undefined;

  const parsed = envSchema.safeParse({
    ...source,
    NODE_ENV: nodeEnv,
    APP_VERSION: appVersion,
    APP_GIT_SHA: appGitSha,
    EDGE_NET_SUBNET: edgeNetSubnet,
    TRUSTED_PROXY_CIDRS: trustedProxyCidrs,
    CORS_ORIGIN: rawCorsOrigin,
    DATABASE_URL: databaseUrl,
    MIGRATION_DATABASE_URL: migrationDatabaseUrl,
    DB_APP_USER: dbAppUser,
    DB_APP_PASSWORD: dbAppPassword,
    JWT_SECRET: jwtSecret,
    COOKIE_SECRET: cookieSecret,
    VAULT_KEK: vaultKek,
    PUBLIC_APP_URL: publicAppUrl,
    COOKIE_SECURE: cookieSecure,
    MINIO_USE_SSL: minioUseSsl,
    MINIO_ACCESS_KEY: minioAccessKey,
    MINIO_SECRET_KEY: minioSecretKey,
    SYSTEM_SMTP_HOST: systemSmtpHost,
    SYSTEM_SMTP_PORT: systemSmtpPort,
    SYSTEM_SMTP_ENCRYPTION: systemSmtpEncryption,
    SYSTEM_SMTP_USERNAME: systemSmtpUsername,
    SYSTEM_SMTP_PASSWORD: systemSmtpPassword,
    SYSTEM_SMTP_SENDER_NAME: systemSmtpSenderName,
    SYSTEM_SMTP_SENDER_EMAIL: systemSmtpSenderEmail,
    GITHUB_TOKEN: githubToken,
    UPDATE_CHECK_REPO: updateCheckRepo,
    UPDATE_CHECK_BRANCH: updateCheckBranch,
    UPDATE_CHECK_TTL_SECONDS: updateCheckTtlSeconds,
    UPDATE_CHECK_TIMEOUT_MS: updateCheckTimeoutMs,
    UPDATE_RUNNER_DIR: updateRunnerDir,
    UPDATE_RUNNER_POLL_MS: updateRunnerPollMs,
    UPDATE_RUNNER_STALE_MINUTES: updateRunnerStaleMinutes,
  });

  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => `${issue.path.join('.') || 'env'}: ${issue.message}`)
      .join('; ');
    throw new Error(`Invalid backend environment configuration: ${details}`);
  }
  return parsed.data;
}

export function getEnv(): AppEnv {
  if (!cachedEnv) {
    cachedEnv = loadEnv();
  }
  return cachedEnv;
}

export function resetEnvCache(): void {
  cachedEnv = null;
}
