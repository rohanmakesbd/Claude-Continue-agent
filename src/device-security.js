import { createHash, randomBytes } from 'node:crypto';
const PAIR_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
export function hashSecret(value) { return createHash('sha256').update(value, 'utf8').digest(); }
export function randomAccessToken() { return randomBytes(32).toString('base64url'); }
export function createPairingCode() {
  const bytes = randomBytes(8); let code = '';
  for (const byte of bytes) code += PAIR_ALPHABET[byte % PAIR_ALPHABET.length];
  return `${code.slice(0, 4)}-${code.slice(4)}`;
}
export function normalizePairingCode(value) {
  if (typeof value !== 'string') return null;
  const normalized = value.replaceAll('-', '').replaceAll(' ', '').toUpperCase();
  return /^[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{8}$/.test(normalized) ? normalized : null;
}
export function deviceInput(name, kind) {
  const cleanName = typeof name === 'string' ? name.trim() : '';
  if (!cleanName || cleanName.length > 100 || /[\u0000-\u001f\u007f]/.test(cleanName)) return null;
  if (!['desktop', 'mobile', 'browser'].includes(kind)) return null;
  return { name: cleanName, kind };
}
