#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs';

const MAGIC = Buffer.from('SVB1', 'ascii'); // 4 bytes
const IV_BYTES = 12;
const TAG_BYTES = 16;

function parseArgs(argv) {
  const args = {};
  for (let i = 2; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === 'encrypt' || token === 'decrypt') {
      args.mode = token;
    } else if (token === '--in') {
      args.input = argv[++i];
    } else if (token === '--out') {
      args.output = argv[++i];
    } else if (token === '--key-file') {
      args.keyFile = argv[++i];
    }
  }
  return args;
}

function loadKey(keyFile) {
  const raw = fs.readFileSync(keyFile, 'utf8').trim();
  if (!raw || raw.length < 32) {
    throw new Error('Backup encryption key must be at least 32 characters.');
  }
  return crypto.createHash('sha256').update(raw, 'utf8').digest();
}

function encryptFile(inputPath, outputPath, key) {
  const plaintext = fs.readFileSync(inputPath);
  const iv = crypto.randomBytes(IV_BYTES);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const authTag = cipher.getAuthTag();
  const payload = Buffer.concat([MAGIC, iv, authTag, encrypted]);
  fs.writeFileSync(outputPath, payload, { mode: 0o600 });
}

function decryptFile(inputPath, outputPath, key) {
  const data = fs.readFileSync(inputPath);
  if (data.length < MAGIC.length + IV_BYTES + TAG_BYTES) {
    throw new Error('Encrypted backup file is corrupted or truncated.');
  }
  const magic = data.subarray(0, MAGIC.length);
  if (!magic.equals(MAGIC)) {
    throw new Error('Invalid backup encryption header (expected SVB1).');
  }
  const iv = data.subarray(MAGIC.length, MAGIC.length + IV_BYTES);
  const authTag = data.subarray(MAGIC.length + IV_BYTES, MAGIC.length + IV_BYTES + TAG_BYTES);
  const ciphertext = data.subarray(MAGIC.length + IV_BYTES + TAG_BYTES);

  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(authTag);
  const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  fs.writeFileSync(outputPath, plaintext, { mode: 0o600 });
}

const args = parseArgs(process.argv);
if (!args.mode || !args.input || !args.output || !args.keyFile) {
  console.error('Usage: backup-crypto.mjs <encrypt|decrypt> --in <file> --out <file> --key-file <key>');
  process.exit(1);
}

const key = loadKey(args.keyFile);
if (args.mode === 'encrypt') {
  encryptFile(args.input, args.output, key);
} else {
  decryptFile(args.input, args.output, key);
}
