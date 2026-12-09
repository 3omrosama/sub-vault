import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { AppEnv } from '../config/env.js';

export interface ObjectStorageDriver {
  putObject(key: string, data: Buffer, contentType: string): Promise<void>;
  getObject(key: string): Promise<Buffer | null>;
  deleteObject(key: string): Promise<void>;
  healthCheck(): Promise<{ ok: boolean; driver: 'minio' | 'local' }>;
}

const SAFE_STORAGE_KEY_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9/._-]{1,400}$/;

export function sanitizeStorageKey(key: string): string {
  const cleaned = key.replace(/^\/+/, '');
  if (!SAFE_STORAGE_KEY_REGEX.test(cleaned) || cleaned.includes('..')) {
    throw new Error('Invalid attachment storage key.');
  }
  return cleaned;
}

class LocalDiskStorageDriver implements ObjectStorageDriver {
  private readonly baseDir: string;

  constructor(uploadDir: string) {
    this.baseDir = path.resolve(uploadDir);
  }

  private resolveSafePath(key: string): string {
    const safeKey = sanitizeStorageKey(key);
    const target = path.resolve(this.baseDir, safeKey);
    if (!target.startsWith(this.baseDir + path.sep)) {
      throw new Error('Storage path traversal blocked.');
    }
    return target;
  }

  async putObject(key: string, data: Buffer): Promise<void> {
    const target = this.resolveSafePath(key);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, data);
  }

  async getObject(key: string): Promise<Buffer | null> {
    const target = this.resolveSafePath(key);
    try {
      return await fs.readFile(target);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return null;
      }
      throw err;
    }
  }

  async deleteObject(key: string): Promise<void> {
    const target = this.resolveSafePath(key);
    try {
      await fs.unlink(target);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw err;
      }
    }
  }

  async healthCheck(): Promise<{ ok: boolean; driver: 'local' }> {
    await fs.mkdir(this.baseDir, { recursive: true });
    return { ok: true, driver: 'local' };
  }
}

function hmacSha256(key: Buffer | string, data: string): Buffer {
  return crypto.createHmac('sha256', key).update(data, 'utf8').digest();
}

function sha256Hex(data: Buffer | string): string {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function encodeS3Path(rawPath: string): string {
  return rawPath
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/');
}

/**
 * Minimal, dependency-free S3-compatible client using AWS SigV4 for MinIO path-style object storage.
 */
export class MinioS3StorageDriver implements ObjectStorageDriver {
  private readonly scheme: 'http' | 'https';
  private readonly hostHeader: string;
  private readonly baseUrl: string;
  private readonly bucket: string;
  private readonly accessKey: string;
  private readonly secretKey: string;
  private readonly region = 'us-east-1';

  constructor(env: AppEnv) {
    this.scheme = env.MINIO_USE_SSL ? 'https' : 'http';
    const isDefaultPort =
      (this.scheme === 'http' && env.MINIO_PORT === 80) ||
      (this.scheme === 'https' && env.MINIO_PORT === 443);
    this.hostHeader = isDefaultPort ? env.MINIO_ENDPOINT : `${env.MINIO_ENDPOINT}:${env.MINIO_PORT}`;
    this.baseUrl = `${this.scheme}://${this.hostHeader}`;
    this.bucket = env.MINIO_BUCKET;
    this.accessKey = env.MINIO_ACCESS_KEY!;
    this.secretKey = env.MINIO_SECRET_KEY!;
  }

  private signHeaders(method: string, pathWithBucket: string, body: Buffer, extraHeaders?: Record<string, string>): Record<string, string> {
    const now = new Date();
    const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
    const dateStamp = amzDate.slice(0, 8);
    const payloadHash = sha256Hex(body);

    const headers: Record<string, string> = {
      host: this.hostHeader,
      'x-amz-content-sha256': payloadHash,
      'x-amz-date': amzDate,
      ...extraHeaders,
    };

    const sortedKeys = Object.keys(headers)
      .map((k) => k.toLowerCase())
      .sort();

    const canonicalHeaders = sortedKeys
      .map((k) => {
        const val = Object.entries(headers).find(([orig]) => orig.toLowerCase() === k)?.[1] ?? '';
        return `${k}:${val.trim()}\n`;
      })
      .join('');
    const signedHeaders = sortedKeys.join(';');

    const canonicalUri = encodeS3Path(pathWithBucket);
    const canonicalRequest = [
      method.toUpperCase(),
      canonicalUri,
      '',
      canonicalHeaders,
      signedHeaders,
      payloadHash,
    ].join('\n');

    const credentialScope = `${dateStamp}/${this.region}/s3/aws4_request`;
    const stringToSign = [
      'AWS4-HMAC-SHA256',
      amzDate,
      credentialScope,
      sha256Hex(canonicalRequest),
    ].join('\n');

    const kDate = hmacSha256(`AWS4${this.secretKey}`, dateStamp);
    const kRegion = hmacSha256(kDate, this.region);
    const kService = hmacSha256(kRegion, 's3');
    const kSigning = hmacSha256(kService, 'aws4_request');
    const signature = crypto.createHmac('sha256', kSigning).update(stringToSign, 'utf8').digest('hex');

    const authorization = `AWS4-HMAC-SHA256 Credential=${this.accessKey}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

    const out: Record<string, string> = {
      'x-amz-content-sha256': payloadHash,
      'x-amz-date': amzDate,
      Authorization: authorization,
    };
    if (extraHeaders) {
      for (const [k, v] of Object.entries(extraHeaders)) {
        out[k] = v;
      }
    }
    return out;
  }

  async ensureBucket(): Promise<void> {
    const bucketPath = `/${this.bucket}`;
    const empty = Buffer.alloc(0);
    const headRes = await fetch(`${this.baseUrl}${bucketPath}`, {
      method: 'HEAD',
      headers: this.signHeaders('HEAD', bucketPath, empty),
    });
    if (headRes.ok) return;
    if (headRes.status === 404) {
      const createRes = await fetch(`${this.baseUrl}${bucketPath}`, {
        method: 'PUT',
        headers: this.signHeaders('PUT', bucketPath, empty),
      });
      if (!createRes.ok && createRes.status !== 409) {
        throw new Error(`MinIO bucket creation failed (${createRes.status})`);
      }
      return;
    }
    throw new Error(`MinIO bucket check failed (${headRes.status})`);
  }

  async putObject(key: string, data: Buffer, contentType: string): Promise<void> {
    const safeKey = sanitizeStorageKey(key);
    const objectPath = `/${this.bucket}/${safeKey}`;
    const headers = this.signHeaders('PUT', objectPath, data, {
      'content-type': contentType,
    });
    let res = await fetch(`${this.baseUrl}${encodeS3Path(objectPath)}`, {
      method: 'PUT',
      headers,
      body: new Uint8Array(data),
    });
    if (res.status === 404) {
      await this.ensureBucket();
      res = await fetch(`${this.baseUrl}${encodeS3Path(objectPath)}`, {
        method: 'PUT',
        headers: this.signHeaders('PUT', objectPath, data, { 'content-type': contentType }),
        body: new Uint8Array(data),
      });
    }
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(`MinIO putObject failed (${res.status}): ${text.slice(0, 200)}`);
    }
  }

  async getObject(key: string): Promise<Buffer | null> {
    const safeKey = sanitizeStorageKey(key);
    const objectPath = `/${this.bucket}/${safeKey}`;
    const empty = Buffer.alloc(0);
    const res = await fetch(`${this.baseUrl}${encodeS3Path(objectPath)}`, {
      method: 'GET',
      headers: this.signHeaders('GET', objectPath, empty),
    });
    if (res.status === 404) return null;
    if (!res.ok) {
      throw new Error(`MinIO getObject failed (${res.status})`);
    }
    const ab = await res.arrayBuffer();
    return Buffer.from(ab);
  }

  async deleteObject(key: string): Promise<void> {
    const safeKey = sanitizeStorageKey(key);
    const objectPath = `/${this.bucket}/${safeKey}`;
    const empty = Buffer.alloc(0);
    const res = await fetch(`${this.baseUrl}${encodeS3Path(objectPath)}`, {
      method: 'DELETE',
      headers: this.signHeaders('DELETE', objectPath, empty),
    });
    if (!res.ok && res.status !== 404) {
      throw new Error(`MinIO deleteObject failed (${res.status})`);
    }
  }

  async healthCheck(): Promise<{ ok: boolean; driver: 'minio' }> {
    try {
      const bucketPath = `/${this.bucket}`;
      const empty = Buffer.alloc(0);
      const res = await fetch(`${this.baseUrl}${bucketPath}`, {
        method: 'HEAD',
        headers: this.signHeaders('HEAD', bucketPath, empty),
      });
      return { ok: res.ok || res.status === 404, driver: 'minio' };
    } catch {
      return { ok: false, driver: 'minio' };
    }
  }
}

export function createStorageDriver(env: AppEnv): ObjectStorageDriver {
  if (env.STORAGE_DRIVER === 'minio') {
    return new MinioS3StorageDriver(env);
  }
  return new LocalDiskStorageDriver(env.LOCAL_UPLOAD_DIR);
}
