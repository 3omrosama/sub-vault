import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { createServer as createViteServer } from 'vite';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BACKEND_DIR = path.join(__dirname, 'backend');
const TSX_BIN = path.join(BACKEND_DIR, 'node_modules', '.bin', 'tsx');
const STATE_FILE = '/tmp/subvault_preview_state.json';
const UPLOAD_DIR = '/tmp/subvault_preview_uploads';
const PG_DATA_DIR = '/tmp/pg16_subvault';

const API_HOST = '127.0.0.1';
const API_PORT = 4000;
const WEB_PORT = 3000;

interface PreviewSecrets {
  dbAppPassword: string;
  jwtSecret: string;
  cookieSecret: string;
  vaultKek: string;
}

function loadOrCreatePreviewSecrets(): PreviewSecrets {
  if (fs.existsSync(STATE_FILE)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')) as Partial<PreviewSecrets>;
      if (parsed.dbAppPassword && parsed.jwtSecret && parsed.cookieSecret) {
        if (!parsed.vaultKek) {
          // Preserve exact key continuity for any secrets already encrypted in subvault_preview
          parsed.vaultKek = crypto
            .createHmac('sha256', parsed.cookieSecret)
            .update('subvault-vault-kek-v1')
            .digest('hex');
          fs.writeFileSync(STATE_FILE, JSON.stringify(parsed, null, 2), { mode: 0o600 });
        }
        return parsed as PreviewSecrets;
      }
    } catch {
      // Regenerate corrupted preview secret file cleanly
    }
  }
  const secrets: PreviewSecrets = {
    dbAppPassword: crypto.randomBytes(24).toString('hex'),
    jwtSecret: crypto.randomBytes(32).toString('hex'),
    cookieSecret: crypto.randomBytes(32).toString('hex'),
    vaultKek: crypto.randomBytes(32).toString('hex'),
  };
  fs.writeFileSync(STATE_FILE, JSON.stringify(secrets, null, 2), { mode: 0o600 });
  return secrets;
}

function checkTcpPort(host: string, port: number, timeoutMs = 800): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host, port });
    const done = (ok: boolean) => {
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => done(true));
    socket.once('timeout', () => done(false));
    socket.once('error', () => done(false));
  });
}

async function ensurePostgresRunning(): Promise<void> {
  if (await checkTcpPort('127.0.0.1', 5432)) {
    return;
  }

  if (fs.existsSync(path.join(PG_DATA_DIR, 'PG_VERSION'))) {
    try {
      execFileSync(
        'su',
        [
          '-s',
          '/bin/sh',
          'postgres',
          '-c',
          `/usr/lib/postgresql/16/bin/pg_ctl -D ${PG_DATA_DIR} -l ${PG_DATA_DIR}/logfile start`,
        ],
        { stdio: 'inherit' }
      );
    } catch (err) {
      console.warn('[SubVault Server] Could not start PostgreSQL cluster automatically:', err);
    }
  }

  for (let i = 0; i < 20; i += 1) {
    if (await checkTcpPort('127.0.0.1', 5432)) {
      return;
    }
    await new Promise((r) => setTimeout(r, 250));
  }
}

function buildBackendEnv(secrets: PreviewSecrets): NodeJS.ProcessEnv {
  const appUrl = process.env.APP_URL?.trim();
  const originCandidates = [
    'http://localhost:3000',
    'http://127.0.0.1:3000',
    ...(process.env.CORS_ORIGIN ? process.env.CORS_ORIGIN.split(',').map((o) => o.trim()) : []),
  ];
  if (appUrl) {
    originCandidates.push(appUrl);
    if (appUrl.includes('://ais-dev-')) {
      originCandidates.push(appUrl.replace('://ais-dev-', '://ais-pre-'));
    }
  }
  const corsOrigin = Array.from(new Set(originCandidates.filter(Boolean))).join(',');
  const isHttpsPreview = Boolean(appUrl && appUrl.startsWith('https://'));

  const dbHost = process.env.DB_HOST || '127.0.0.1';
  const dbPort = process.env.DB_PORT || '5432';
  const dbName = process.env.DB_NAME || 'subvault_preview';
  const dbAdminUser = process.env.DB_ADMIN_USER || 'postgres';
  const dbAdminPassword = process.env.DB_ADMIN_PASSWORD || 'subvault_local_test_pg16';
  const dbAppUser = process.env.DB_APP_USER || 'subvault_app';

  fs.mkdirSync(UPLOAD_DIR, { recursive: true });

  return {
    ...process.env,
    NODE_ENV: process.env.NODE_ENV === 'production' ? 'production' : 'development',
    HOST: API_HOST,
    PORT: String(API_PORT),
    TRUST_PROXY_HOPS: '1',
    CORS_ORIGIN: corsOrigin,
    COOKIE_SECURE: isHttpsPreview ? 'true' : 'false',
    ...(isHttpsPreview ? { COOKIE_SAME_SITE: 'none' } : {}),
    DB_HOST: dbHost,
    DB_PORT: dbPort,
    DB_NAME: dbName,
    DB_ADMIN_USER: dbAdminUser,
    DB_ADMIN_PASSWORD: dbAdminPassword,
    DB_APP_USER: dbAppUser,
    DB_APP_PASSWORD: secrets.dbAppPassword,
    JWT_SECRET: secrets.jwtSecret,
    COOKIE_SECRET: secrets.cookieSecret,
    VAULT_KEK: secrets.vaultKek,
    STORAGE_DRIVER: 'local',
    LOCAL_UPLOAD_DIR: UPLOAD_DIR,
    WORKER_INTERVAL_MS: process.env.WORKER_INTERVAL_MS || '60000',
    LOG_LEVEL: process.env.LOG_LEVEL || 'info',
  };
}

function bootstrapDatabaseAndMigrations(backendEnv: NodeJS.ProcessEnv): void {
  const dbName = backendEnv.DB_NAME!;
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(dbName)) {
    throw new Error(`Invalid preview database name: ${dbName}`);
  }
  const adminUrl = `postgresql://${encodeURIComponent(backendEnv.DB_ADMIN_USER!)}:${encodeURIComponent(backendEnv.DB_ADMIN_PASSWORD!)}@${backendEnv.DB_HOST}:${backendEnv.DB_PORT}/postgres`;

  execFileSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `
      import { Pool } from 'pg';
      const pool = new Pool({ connectionString: ${JSON.stringify(adminUrl)} });
      try {
        const res = await pool.query('SELECT 1 FROM pg_database WHERE datname = $1', [${JSON.stringify(dbName)}]);
        if (res.rowCount === 0) {
          await pool.query(${JSON.stringify(`CREATE DATABASE "${dbName}" ENCODING 'UTF8'`)});
        }
      } finally {
        await pool.end();
      }
      `,
    ],
    { cwd: BACKEND_DIR, env: backendEnv, stdio: 'inherit' }
  );

  execFileSync(TSX_BIN, ['src/db/migrate.ts'], {
    cwd: BACKEND_DIR,
    env: backendEnv,
    stdio: 'inherit',
  });
}

async function waitForBackendReady(timeoutMs = 15000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://${API_HOST}:${API_PORT}/api/v1/health/ready`);
      if (res.ok) return;
    } catch {
      // Backend still starting
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  console.warn('[SubVault Server] Backend health check did not respond within timeout; continuing.');
}

async function startServer() {
  const secrets = loadOrCreatePreviewSecrets();
  const backendEnv = buildBackendEnv(secrets);

  await ensurePostgresRunning();
  bootstrapDatabaseAndMigrations(backendEnv);

  const apiProc: ChildProcess = spawn(TSX_BIN, ['src/server.ts'], {
    cwd: BACKEND_DIR,
    env: backendEnv,
    stdio: 'inherit',
  });

  const workerProc: ChildProcess = spawn(TSX_BIN, ['src/worker.ts'], {
    cwd: BACKEND_DIR,
    env: backendEnv,
    stdio: 'inherit',
  });

  await waitForBackendReady();

  const app = express();
  app.set('trust proxy', 1);

  // Proxy /api/* to the internal Express + PostgreSQL backend without buffering streams
  app.use('/api', (req, res) => {
    const proxyHeaders: http.OutgoingHttpHeaders = { ...req.headers };
    proxyHeaders.host = `${API_HOST}:${API_PORT}`;

    const proxyReq = http.request(
      {
        hostname: API_HOST,
        port: API_PORT,
        path: req.originalUrl,
        method: req.method,
        headers: proxyHeaders,
      },
      (proxyRes) => {
        res.status(proxyRes.statusCode || 502);
        for (const [key, value] of Object.entries(proxyRes.headers)) {
          if (value !== undefined) {
            res.setHeader(key, value);
          }
        }
        proxyRes.pipe(res);
      }
    );

    proxyReq.on('error', (err) => {
      if (!res.headersSent) {
        res.status(502).json({
          error: {
            code: 'BACKEND_UNAVAILABLE',
            message: err.message || 'Backend API unavailable.',
          },
        });
      }
    });

    req.on('aborted', () => {
      proxyReq.destroy();
    });

    req.pipe(proxyReq);
  });

  if (process.env.NODE_ENV === 'production') {
    const distDir = path.join(__dirname, 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  } else {
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        hmr: process.env.DISABLE_HMR !== 'true',
      },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  }

  const httpServer = app.listen(WEB_PORT, '0.0.0.0', () => {
    console.log(`[SubVault] Full-stack server running at http://0.0.0.0:${WEB_PORT}`);
  });

  let stopping = false;
  const shutdown = () => {
    if (stopping) return;
    stopping = true;
    apiProc.kill('SIGTERM');
    workerProc.kill('SIGTERM');
    httpServer.close(() => {
      process.exit(0);
    });
    httpServer.closeIdleConnections?.();
    setTimeout(() => {
      apiProc.kill('SIGKILL');
      workerProc.kill('SIGKILL');
      process.exit(0);
    }, 2000).unref();
  };

  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

startServer().catch((err) => {
  console.error('[SubVault Server] Fatal startup error:', err);
  process.exit(1);
});
