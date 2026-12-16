// Device registry: one-time pairing codes, hashed device access tokens,
// short-lived access + rotating refresh tokens, revocation, listing.
// Tokens are never stored raw — only SHA-256 hashes. Comparison is constant time.

import crypto from 'node:crypto';
import { DEVICE_TYPES } from '../shared/contract.js';

const ACCESS_TTL_MS = 15 * 60 * 1000;        // 15 minutes
const REFRESH_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
const PAIRING_TTL_MS = 5 * 60 * 1000;        // 5 minutes

function sha256(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex');
}

function constantTimeEqualHex(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  try {
    return crypto.timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
  } catch {
    return false;
  }
}

/** Human-friendly pairing code: RCC-XXXX-XXXX (unambiguous alphabet). */
export function generatePairingCode() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = crypto.randomBytes(8);
  let out = '';
  for (let i = 0; i < 8; i++) {
    if (i === 4) out += '-';
    out += alphabet[bytes[i] % alphabet.length];
  }
  return `RCC-${out}`;
}

/** Issue a device token pair. Returns raw tokens (show once) + hashes. */
export function issueDeviceTokens(now = Date.now()) {
  const accessToken = crypto.randomBytes(32).toString('base64url');
  const refreshToken = crypto.randomBytes(32).toString('base64url');
  return {
    accessToken,
    refreshToken,
    accessHash: sha256(accessToken),
    refreshHash: sha256(refreshToken),
    accessExpires: new Date(now + ACCESS_TTL_MS).toISOString(),
    refreshExpires: new Date(now + REFRESH_TTL_MS).toISOString(),
  };
}

/** Rotate refresh token: old refresh becomes invalid, new pair issued. */
export function rotateDeviceTokens(oldRefreshHash, now = Date.now()) {
  const next = issueDeviceTokens(now);
  return { ...next, oldRefreshHash };
}

export function hashToken(token) {
  return sha256(token);
}

function timeMs(value) {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return value.getTime();
  const t = Date.parse(value);
  return Number.isNaN(t) ? null : t;
}

/**
 * Verify an access token against a stored device row.
 * @returns {ok:boolean, reason?:string}
 */
export function verifyAccessToken(device, token, now = Date.now()) {
  if (!device) return { ok: false, reason: 'unknown_device' };
  if (device.revoked) return { ok: false, reason: 'revoked' };
  if (!device.token_hash || !constantTimeEqualHex(device.token_hash, sha256(token))) {
    return { ok: false, reason: 'bad_token' };
  }
  const exp = timeMs(device.access_expires);
  if (exp !== null && exp < now) return { ok: false, reason: 'expired' };
  return { ok: true };
}

export function verifyRefreshToken(device, token, now = Date.now()) {
  if (!device) return { ok: false, reason: 'unknown_device' };
  if (device.revoked) return { ok: false, reason: 'revoked' };
  if (!device.refresh_hash || !constantTimeEqualHex(device.refresh_hash, sha256(token))) {
    return { ok: false, reason: 'bad_token' };
  }
  const exp = timeMs(device.refresh_expires);
  if (exp !== null && exp < now) return { ok: false, reason: 'expired' };
  return { ok: true };
}

export function normalizeDeviceType(type) {
  return DEVICE_TYPES.includes(type) ? type : null;
}

export function pairingExpiry(now = Date.now()) {
  return new Date(now + PAIRING_TTL_MS).toISOString();
}

export { ACCESS_TTL_MS, REFRESH_TTL_MS, PAIRING_TTL_MS, sha256, constantTimeEqualHex };
