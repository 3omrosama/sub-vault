import crypto from 'node:crypto';
import net from 'node:net';
import tls from 'node:tls';

export type SmtpEncryptionMode = 'none' | 'ssl_tls' | 'starttls';

export interface SmtpConfig {
  host: string;
  port: number;
  encryption: SmtpEncryptionMode;
  username?: string;
  password?: string;
  senderName: string;
  senderEmail: string;
}

export interface SmtpMessage {
  to: string;
  subject: string;
  text: string;
  html?: string;
}

export interface SmtpVerifyResult {
  ok: boolean;
  serverBanner: string;
  latencyMs: number;
}

export interface SmtpSendResult {
  messageId: string;
  response: string;
}

function sanitizeHeaderValue(value: string): string {
  return value.replace(/[\r\n]+/g, ' ').trim();
}

function formatMimeAddress(name: string, email: string): string {
  const cleanEmail = sanitizeHeaderValue(email);
  const cleanName = sanitizeHeaderValue(name);
  if (!cleanName) return `<${cleanEmail}>`;
  const escapedName = cleanName.replace(/"/g, '\\"');
  return `"${escapedName}" <${cleanEmail}>`;
}

function encodeQuotedPrintableUtf8(input: string): string {
  return Buffer.from(input, 'utf8').toString('base64');
}

function buildMimePayload(config: SmtpConfig, message: SmtpMessage, messageId: string): string {
  const boundary = `subvault_mime_${crypto.randomBytes(12).toString('hex')}`;
  const cleanTo = sanitizeHeaderValue(message.to);
  const cleanSubject = sanitizeHeaderValue(message.subject);
  const encodedSubject = `=?UTF-8?B?${Buffer.from(cleanSubject, 'utf8').toString('base64')}?=`;

  const headers = [
    `From: ${formatMimeAddress(config.senderName, config.senderEmail)}`,
    `To: <${cleanTo}>`,
    `Subject: ${encodedSubject}`,
    `Message-ID: <${messageId}>`,
    `Date: ${new Date().toUTCString()}`,
    'MIME-Version: 1.0',
  ];

  if (message.html) {
    headers.push(`Content-Type: multipart/alternative; boundary="${boundary}"`);
    const parts = [
      ...headers,
      '',
      `--${boundary}`,
      'Content-Type: text/plain; charset="UTF-8"',
      'Content-Transfer-Encoding: base64',
      '',
      encodeQuotedPrintableUtf8(message.text),
      `--${boundary}`,
      'Content-Type: text/html; charset="UTF-8"',
      'Content-Transfer-Encoding: base64',
      '',
      encodeQuotedPrintableUtf8(message.html),
      `--${boundary}--`,
      '',
    ];
    return parts.join('\r\n');
  }

  headers.push('Content-Type: text/plain; charset="UTF-8"');
  headers.push('Content-Transfer-Encoding: base64');
  return [...headers, '', encodeQuotedPrintableUtf8(message.text), ''].join('\r\n');
}

class SmtpSession {
  private socket: net.Socket | tls.TLSSocket;
  private buffer = '';
  private pendingResolve: ((resp: { code: number; lines: string[]; raw: string }) => void) | null = null;
  private pendingReject: ((err: Error) => void) | null = null;
  private currentLines: string[] = [];
  private closed = false;

  constructor(socket: net.Socket | tls.TLSSocket) {
    this.socket = socket;
    this.attachListeners(socket);
  }

  private attachListeners(sock: net.Socket | tls.TLSSocket) {
    sock.setEncoding('utf8');
    sock.on('data', (chunk: string) => {
      this.buffer += chunk;
      this.processBuffer();
    });
    sock.on('error', (err: Error) => {
      if (this.pendingReject) {
        const reject = this.pendingReject;
        this.pendingResolve = null;
        this.pendingReject = null;
        reject(err);
      }
    });
    sock.on('close', () => {
      this.closed = true;
      if (this.pendingReject) {
        const reject = this.pendingReject;
        this.pendingResolve = null;
        this.pendingReject = null;
        reject(new Error('SMTP connection closed unexpectedly by server.'));
      }
    });
  }

  private processBuffer() {
    while (true) {
      const idx = this.buffer.indexOf('\n');
      if (idx === -1) break;
      const rawLine = this.buffer.slice(0, idx).replace(/\r$/, '');
      this.buffer = this.buffer.slice(idx + 1);
      if (!rawLine) continue;

      this.currentLines.push(rawLine);
      // Standard SMTP reply line: 3 digits followed by space for final line, or hyphen for continuation
      if (/^\d{3} /.test(rawLine) || (/^\d{3}$/.test(rawLine))) {
        const code = Number.parseInt(rawLine.slice(0, 3), 10);
        const lines = [...this.currentLines];
        this.currentLines = [];
        if (this.pendingResolve) {
          const resolve = this.pendingResolve;
          this.pendingResolve = null;
          this.pendingReject = null;
          resolve({ code, lines, raw: lines.join('\n') });
        }
      }
    }
  }

  public readResponse(timeoutMs: number): Promise<{ code: number; lines: string[]; raw: string }> {
    return new Promise((resolve, reject) => {
      if (this.closed) {
        return reject(new Error('SMTP socket is already closed.'));
      }
      const timer = setTimeout(() => {
        this.pendingResolve = null;
        this.pendingReject = null;
        reject(new Error('SMTP server response timed out.'));
      }, timeoutMs);

      this.pendingResolve = (res) => {
        clearTimeout(timer);
        resolve(res);
      };
      this.pendingReject = (err) => {
        clearTimeout(timer);
        reject(err);
      };
      this.processBuffer();
    });
  }

  public async sendCommand(
    command: string,
    expectedCodes: number[],
    timeoutMs: number
  ): Promise<{ code: number; lines: string[]; raw: string }> {
    const responsePromise = this.readResponse(timeoutMs);
    this.socket.write(`${command}\r\n`);
    const resp = await responsePromise;
    if (!expectedCodes.includes(resp.code)) {
      throw new Error(`SMTP error (${resp.code}): ${resp.raw}`);
    }
    return resp;
  }

  public async upgradeToTls(host: string, timeoutMs: number): Promise<void> {
    const rawSocket = this.socket;
    rawSocket.removeAllListeners('data');
    rawSocket.removeAllListeners('error');
    rawSocket.removeAllListeners('close');

    const tlsSocket = await new Promise<tls.TLSSocket>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error('STARTTLS handshake timed out.'));
      }, timeoutMs);

      const upgraded = tls.connect(
        {
          socket: rawSocket,
          servername: net.isIP(host) ? undefined : host,
          minVersion: 'TLSv1.2',
        },
        () => {
          clearTimeout(timer);
          resolve(upgraded);
        }
      );

      upgraded.once('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });

    this.socket = tlsSocket;
    this.buffer = '';
    this.currentLines = [];
    this.attachListeners(tlsSocket);
  }

  public destroy() {
    if (!this.socket.destroyed) {
      this.socket.destroy();
    }
  }
}

async function openSmtpSession(
  config: SmtpConfig,
  timeoutMs: number
): Promise<{ session: SmtpSession; banner: string }> {
  const socket = await new Promise<net.Socket | tls.TLSSocket>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`SMTP connection to ${config.host}:${config.port} timed out.`));
    }, timeoutMs);

    const onError = (err: Error) => {
      clearTimeout(timer);
      reject(err);
    };

    if (config.encryption === 'ssl_tls') {
      const tlsSock = tls.connect(
        {
          host: config.host,
          port: config.port,
          servername: net.isIP(config.host) ? undefined : config.host,
          minVersion: 'TLSv1.2',
        },
        () => {
          clearTimeout(timer);
          tlsSock.removeListener('error', onError);
          resolve(tlsSock);
        }
      );
      tlsSock.once('error', onError);
    } else {
      const plainSock = net.createConnection({ host: config.host, port: config.port }, () => {
        clearTimeout(timer);
        plainSock.removeListener('error', onError);
        resolve(plainSock);
      });
      plainSock.once('error', onError);
    }
  });

  const session = new SmtpSession(socket);
  try {
    const greeting = await session.readResponse(timeoutMs);
    if (greeting.code !== 220) {
      throw new Error(`Unexpected SMTP greeting (${greeting.code}): ${greeting.raw}`);
    }

    const ehloResp = await session.sendCommand('EHLO subvault.local', [250], timeoutMs);

    if (config.encryption === 'starttls') {
      const supportsStartTls = ehloResp.lines.some((l) => /STARTTLS/i.test(l));
      if (!supportsStartTls) {
        throw new Error('SMTP server does not advertise STARTTLS support.');
      }
      await session.sendCommand('STARTTLS', [220], timeoutMs);
      await session.upgradeToTls(config.host, timeoutMs);
      await session.sendCommand('EHLO subvault.local', [250], timeoutMs);
    }

    const username = config.username?.trim();
    const password = config.password ?? '';
    if (username) {
      const plainToken = Buffer.from(`\u0000${username}\u0000${password}`, 'utf8').toString('base64');
      try {
        await session.sendCommand(`AUTH PLAIN ${plainToken}`, [235], timeoutMs);
      } catch {
        // Fallback to AUTH LOGIN if AUTH PLAIN is not accepted
        await session.sendCommand('AUTH LOGIN', [334], timeoutMs);
        await session.sendCommand(Buffer.from(username, 'utf8').toString('base64'), [334], timeoutMs);
        await session.sendCommand(Buffer.from(password, 'utf8').toString('base64'), [235], timeoutMs);
      }
    }

    return { session, banner: greeting.raw };
  } catch (err) {
    session.destroy();
    throw err;
  }
}

export async function verifySmtpConnection(
  config: SmtpConfig,
  timeoutMs = 10000
): Promise<SmtpVerifyResult> {
  const start = Date.now();
  const { session, banner } = await openSmtpSession(config, timeoutMs);
  try {
    await session.sendCommand('QUIT', [221, 250], timeoutMs).catch(() => undefined);
    return {
      ok: true,
      serverBanner: banner,
      latencyMs: Date.now() - start,
    };
  } finally {
    session.destroy();
  }
}

export async function sendSmtpMail(
  config: SmtpConfig,
  message: SmtpMessage,
  timeoutMs = 12000
): Promise<SmtpSendResult> {
  const { session } = await openSmtpSession(config, timeoutMs);
  try {
    const cleanSender = sanitizeHeaderValue(config.senderEmail);
    const cleanRecipient = sanitizeHeaderValue(message.to);
    const domain = cleanSender.split('@')[1] || 'subvault.local';
    const messageId = `${crypto.randomUUID()}@${domain}`;

    await session.sendCommand(`MAIL FROM:<${cleanSender}>`, [250], timeoutMs);
    await session.sendCommand(`RCPT TO:<${cleanRecipient}>`, [250, 251], timeoutMs);
    await session.sendCommand('DATA', [354], timeoutMs);

    const mimePayload = buildMimePayload(config, message, messageId);
    // Dot-stuffing per RFC 5321 section 4.5.2
    const dotStuffed = mimePayload
      .split('\r\n')
      .map((line) => (line.startsWith('.') ? `.${line}` : line))
      .join('\r\n');

    const dataResp = await session.sendCommand(`${dotStuffed}\r\n.`, [250], timeoutMs);
    await session.sendCommand('QUIT', [221, 250], timeoutMs).catch(() => undefined);

    return {
      messageId,
      response: dataResp.raw,
    };
  } finally {
    session.destroy();
  }
}
