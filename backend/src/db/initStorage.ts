import dotenv from 'dotenv';
import { resolveEnvOrFile, type AppEnv } from '../config/env.js';
import { logger } from '../shared/logger.js';
import { MinioS3StorageDriver } from '../shared/storage.js';

dotenv.config();

async function main() {
  const accessKey =
    resolveEnvOrFile(process.env, 'MINIO_ACCESS_KEY') ??
    resolveEnvOrFile(process.env, 'MINIO_ROOT_USER');
  const secretKey =
    resolveEnvOrFile(process.env, 'MINIO_SECRET_KEY') ??
    resolveEnvOrFile(process.env, 'MINIO_ROOT_PASSWORD');

  if (!accessKey || !secretKey) {
    logger.fatal('MINIO_ACCESS_KEY and MINIO_SECRET_KEY (or *_FILE) must be set.');
    process.exit(1);
  }

  const endpoint = process.env.MINIO_ENDPOINT?.trim() || 'minio';
  const port = Number(process.env.MINIO_PORT || '9000');
  const useSsl = process.env.MINIO_USE_SSL?.trim().toLowerCase() === 'true';
  const bucket = process.env.MINIO_BUCKET?.trim() || 'subvault-invoices';

  const driver = new MinioS3StorageDriver({
    MINIO_ENDPOINT: endpoint,
    MINIO_PORT: port,
    MINIO_USE_SSL: useSsl,
    MINIO_BUCKET: bucket,
    MINIO_ACCESS_KEY: accessKey,
    MINIO_SECRET_KEY: secretKey,
  } as AppEnv);

  await driver.ensureBucket();
  logger.info({ endpoint, port, bucket }, 'MinIO object storage bucket verified/created.');
}

main().catch((err) => {
  logger.fatal({ err }, 'MinIO bucket initialization failed.');
  process.exit(1);
});
