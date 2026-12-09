import crypto from 'node:crypto';

export interface EncryptedSecretEnvelope {
  encryptedPayload: Buffer;
  payloadIv: Buffer;
  payloadAuthTag: Buffer;
  wrappedDek: Buffer;
  dekIv: Buffer;
  dekAuthTag: Buffer;
  kekVersion: string;
}

function deriveKekBuffer(kekRawOrHex: string): Buffer {
  return crypto.createHash('sha256').update(kekRawOrHex, 'utf8').digest();
}

/**
 * Encrypts a secret payload using AES-256-GCM envelope encryption:
 * 1. Generates a unique 256-bit Data Encryption Key (DEK) per secret version.
 * 2. Encrypts the secret plaintext with the DEK using AES-256-GCM.
 * 3. Wraps (encrypts) the DEK with the master Key Encryption Key (KEK) using AES-256-GCM.
 */
export function encryptSecretPayload(
  plaintext: string,
  kekRawOrHex: string,
  kekVersion = 'v1'
): EncryptedSecretEnvelope {
  const kek = deriveKekBuffer(kekRawOrHex);
  const dek = crypto.randomBytes(32);

  const payloadIv = crypto.randomBytes(12);
  const payloadCipher = crypto.createCipheriv('aes-256-gcm', dek, payloadIv);
  const encryptedPayload = Buffer.concat([
    payloadCipher.update(plaintext, 'utf8'),
    payloadCipher.final(),
  ]);
  const payloadAuthTag = payloadCipher.getAuthTag();

  const dekIv = crypto.randomBytes(12);
  const dekCipher = crypto.createCipheriv('aes-256-gcm', kek, dekIv);
  const wrappedDek = Buffer.concat([dekCipher.update(dek), dekCipher.final()]);
  const dekAuthTag = dekCipher.getAuthTag();

  return {
    encryptedPayload,
    payloadIv,
    payloadAuthTag,
    wrappedDek,
    dekIv,
    dekAuthTag,
    kekVersion,
  };
}

/**
 * Decrypts an AES-256-GCM envelope-encrypted secret version.
 */
export function decryptSecretPayload(
  envelope: {
    encryptedPayload: Buffer;
    payloadIv: Buffer;
    payloadAuthTag: Buffer;
    wrappedDek: Buffer;
    dekIv: Buffer;
    dekAuthTag: Buffer;
  },
  kekRawOrHex: string
): string {
  const kek = deriveKekBuffer(kekRawOrHex);

  const dekDecipher = crypto.createDecipheriv('aes-256-gcm', kek, envelope.dekIv);
  dekDecipher.setAuthTag(envelope.dekAuthTag);
  const dek = Buffer.concat([
    dekDecipher.update(envelope.wrappedDek),
    dekDecipher.final(),
  ]);

  const payloadDecipher = crypto.createDecipheriv(
    'aes-256-gcm',
    dek,
    envelope.payloadIv
  );
  payloadDecipher.setAuthTag(envelope.payloadAuthTag);
  const decrypted = Buffer.concat([
    payloadDecipher.update(envelope.encryptedPayload),
    payloadDecipher.final(),
  ]);

  return decrypted.toString('utf8');
}
