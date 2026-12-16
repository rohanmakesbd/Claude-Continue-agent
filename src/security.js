import { timingSafeEqual, createHash, randomBytes } from 'node:crypto';
export function secretEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  return timingSafeEqual(createHash('sha256').update(a).digest(), createHash('sha256').update(b).digest());
}
export function token() { return randomBytes(32).toString('base64url'); }
export function validOrigin(origin, expected) { return typeof origin === 'string' && origin === expected; }
export const platforms = ['code', 'website', 'desktop'];
export const statuses = ['unknown', 'running', 'waiting', 'limited', 'completed', 'failed'];
export function cleanText(value, max) {
  return typeof value === 'string' && value.trim().length > 0 && value.trim().length <= max ? value.trim() : null;
}
