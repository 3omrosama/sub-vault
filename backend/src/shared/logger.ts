import pino from 'pino';

export const REDACT_PATHS = [
  'req.headers.authorization',
  'req.headers.cookie',
  'res.headers["set-cookie"]',
  '*.password',
  '*.currentPassword',
  '*.newPassword',
  '*.smtpPassword',
  '*.passwordHash',
  '*.apiKey',
  '*.apiSecret',
  '*.secret',
  '*.secretPayload',
  '*.token',
  '*.resetToken',
  '*.code',
  '*.vaultKek',
  '*.refreshToken',
  '*.cvv',
  '*.cvc',
  '*.pan',
  '*.cardNumber',
  '*.sshPrivateKey',
  '*.totpSecret',
  'req.body.password',
  'req.body.currentPassword',
  'req.body.newPassword',
  'req.body.smtpPassword',
  'req.body.token',
  'req.body.code',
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
