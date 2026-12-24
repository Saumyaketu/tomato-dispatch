import crypto from 'node:crypto';
import type { JwtPayload, Role } from '../types/domain.js';

export function generateId(): string {
  return crypto.randomUUID();
}

export function sha256Hex(input: string | Buffer): string {
  return crypto.createHash('sha256').update(input).digest('hex');
}

export function canonicalJsonHash(value: unknown): string {
  const normalize = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(normalize);
    if (v && typeof v === 'object') {
      const sorted: Record<string, unknown> = {};
      for (const k of Object.keys(v as Record<string, unknown>).sort()) {
        const val = (v as Record<string, unknown>)[k];
        if (val !== undefined) sorted[k] = normalize(val);
      }
      return sorted;
    }
    return v;
  };
  return sha256Hex(JSON.stringify(normalize(value)));
}

function scryptAsync(password: string, salt: string, keylen: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    crypto.scrypt(password, salt, keylen, (err, derivedKey) => {
      if (err) reject(err);
      else resolve(derivedKey);
    });
  });
}

export async function hashPassword(password: string): Promise<string> {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = (await scryptAsync(password, salt, 64)).toString('hex');
  return `${salt}:${derived}`;
}

export async function verifyPassword(password: string, storedHash: string): Promise<boolean> {
  const parts = storedHash.split(':');
  if (parts.length !== 2) return false;
  const [salt, expectedHex] = parts;
  if (!salt || !expectedHex) return false;
  const actualBuf = await scryptAsync(password, salt, 64);
  const expectedBuf = Buffer.from(expectedHex, 'hex');
  if (actualBuf.length !== expectedBuf.length) return false;
  return crypto.timingSafeEqual(actualBuf, expectedBuf);
}

function base64UrlEncode(input: Buffer | string): string {
  return Buffer.from(input)
    .toString('base64')
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replace(/=+$/g, '');
}

function base64UrlDecode(input: string): Buffer {
  const padLen = (4 - (input.length % 4)) % 4;
  const normalized = input.replaceAll('-', '+').replaceAll('_', '/') + '='.repeat(padLen);
  return Buffer.from(normalized, 'base64');
}

export function signJwt(
  claims: { sub: string; role: Role; name?: string; email?: string },
  secret: string,
  ttlSeconds: number
): string {
  const now = Math.floor(Date.now() / 1000);
  const header = base64UrlEncode(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const payload: JwtPayload = {
    sub: claims.sub,
    role: claims.role,
    ...(claims.name ? { name: claims.name } : {}),
    ...(claims.email ? { email: claims.email } : {}),
    iat: now,
    exp: now + ttlSeconds,
  };
  const body = base64UrlEncode(JSON.stringify(payload));
  const signature = crypto
    .createHmac('sha256', secret)
    .update(`${header}.${body}`)
    .digest();
  return `${header}.${body}.${base64UrlEncode(signature)}`;
}

export function verifyJwt(token: string, secret: string): JwtPayload | null {
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [header, body, sig] = parts;
  if (!header || !body || !sig) return null;

  const expectedSig = crypto
    .createHmac('sha256', secret)
    .update(`${header}.${body}`)
    .digest();
  const actualSig = base64UrlDecode(sig);
  if (actualSig.length !== expectedSig.length) return null;
  if (!crypto.timingSafeEqual(actualSig, expectedSig)) return null;

  try {
    const parsedHeader = JSON.parse(base64UrlDecode(header).toString('utf8')) as { alg?: string };
    if (parsedHeader.alg !== 'HS256') return null;

    const payload = JSON.parse(base64UrlDecode(body).toString('utf8')) as JwtPayload;
    const now = Math.floor(Date.now() / 1000);
    if (!payload.sub || !payload.role || typeof payload.exp !== 'number') return null;
    if (payload.exp <= now) return null;
    return payload;
  } catch {
    return null;
  }
}

export function signWebhookPayload(secret: string, rawBody: string, timestampSeconds: number): string {
  const mac = crypto
    .createHmac('sha256', secret)
    .update(`${timestampSeconds}.${rawBody}`)
    .digest('hex');
  return `t=${timestampSeconds},v1=${mac}`;
}

export interface WebhookVerifyResult {
  valid: boolean;
  reason?: 'MISSING_HEADER' | 'MALFORMED_HEADER' | 'SIGNATURE_EXPIRED' | 'INVALID_SIGNATURE';
  timestamp?: number;
}

export function verifyWebhookSignature(params: {
  header: string | undefined;
  rawBody: string;
  secret: string;
  toleranceSeconds: number;
  nowSeconds?: number;
}): WebhookVerifyResult {
  const { header, rawBody, secret, toleranceSeconds } = params;
  if (!header || typeof header !== 'string') {
    return { valid: false, reason: 'MISSING_HEADER' };
  }

  let timestampStr: string | undefined;
  const v1Signatures: string[] = [];

  for (const part of header.split(',')) {
    const eqIdx = part.indexOf('=');
    if (eqIdx === -1) continue;
    const key = part.slice(0, eqIdx).trim();
    const val = part.slice(eqIdx + 1).trim();
    if (key === 't') timestampStr = val;
    if (key === 'v1' && val) v1Signatures.push(val.toLowerCase());
  }

  if (!timestampStr || v1Signatures.length === 0 || !/^\d+$/.test(timestampStr)) {
    return { valid: false, reason: 'MALFORMED_HEADER' };
  }

  const timestamp = Number(timestampStr);
  const nowSeconds = params.nowSeconds ?? Math.floor(Date.now() / 1000);
  if (!Number.isSafeInteger(timestamp) || Math.abs(nowSeconds - timestamp) > toleranceSeconds) {
    return { valid: false, reason: 'SIGNATURE_EXPIRED', timestamp };
  }

  const expectedHex = crypto
    .createHmac('sha256', secret)
    .update(`${timestampStr}.${rawBody}`)
    .digest('hex');
  const expectedBuf = Buffer.from(expectedHex, 'hex');

  for (const sigHex of v1Signatures) {
    if (!/^[0-9a-f]{64}$/.test(sigHex)) continue;
    const actualBuf = Buffer.from(sigHex, 'hex');
    if (actualBuf.length === expectedBuf.length && crypto.timingSafeEqual(actualBuf, expectedBuf)) {
      return { valid: true, timestamp };
    }
  }

  return { valid: false, reason: 'INVALID_SIGNATURE', timestamp };
}
