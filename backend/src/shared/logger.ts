import pino from 'pino';

export const REDACT_PATHS = [
  'req.headers.authorization',
  'req.headers.cookie',
  'res.headers["set-cookie"]',
  '*.password',
  '*.passwordHash',
  '*.apiKey',
  '*.apiSecret',
  '*.secret',
  '*.secretPayload',
  '*.token',
  '*.refreshToken',
  '*.cvv',
  '*.cvc',
  '*.pan',
  '*.cardNumber',
  '*.sshPrivateKey',
  '*.totpSecret',
];

export function createLogger(level: string = process.env.LOG_LEVEL || 'info') {
  return pino({
    level,
    redact: {
      paths: REDACT_PATHS,
      censor: '[REDACTED]',
    },
    base: {
      service: 'subvault-api',
    },
    timestamp: pino.stdTimeFunctions.isoTime,
  });
}

export const logger = createLogger();
