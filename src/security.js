import { timingSafeEqual, createHash, randomBytes } from 'node:crypto';
export function secretEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  return timingSafeEqual(createHash('sha256').update(a).digest(), createHash('sha256').update(b).digest());
}
export function token() { return randomBytes(32).toString('base64url'); }
export function hashToken(value) { return createHash('sha256').update(String(value), 'utf8').digest(); }
export function validOrigin(origin, expected) { return typeof origin === 'string' && origin === expected; }
export const platforms = ['code', 'website', 'desktop'];
export const statuses = ['unknown', 'running', 'waiting', 'limited', 'completed', 'failed'];
export function cleanText(value, max) {
  return typeof value === 'string' && value.trim().length > 0 && value.trim().length <= max ? value.trim() : null;
}

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export function isUuid(value) { return typeof value === 'string' && UUID_RE.test(value); }

// Reads the RCC public origin configuration and enforces HTTPS except localhost.
export function parsePublicOrigin(PUBLIC_ORIGIN = 'http://localhost:3000') {
  let origin;
  try { origin = new URL(PUBLIC_ORIGIN); } catch { throw new Error('PUBLIC_ORIGIN must be a valid URL origin.'); }
  if (origin.origin !== PUBLIC_ORIGIN) throw new Error('PUBLIC_ORIGIN must be an exact origin without a path.');
  if (origin.protocol !== 'https:' && !(origin.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(origin.hostname))) {
    throw new Error('PUBLIC_ORIGIN must be an HTTPS origin (HTTP allowed only on localhost).');
  }
  return origin;
}

export function securityHeaders() {
  return {
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'"
  };
}
