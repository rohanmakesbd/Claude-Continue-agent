// Audit log helper — records who did what (owner/device/agent/system),
// which account it touched, and when. Never records secrets or raw tokens.

import { randomUUID } from 'node:crypto';
import { cleanText } from './security.js';

export function createAuditLogger({ query }) {
  return async function audit({ actorType, actorId = null, action, targetType = null, targetId = null, accountId = null, detail = null }) {
    if (!actorType || !action) return;
    let safeDetail = null;
    if (detail !== null && detail !== undefined) {
      try {
        const text = typeof detail === 'string' ? detail : JSON.stringify(detail);
        // Stored as a JSON string so both PostgreSQL (jsonb) and SQLite (text) accept it.
        safeDetail = JSON.stringify({ note: cleanText(text, 2000) });
      } catch {
        safeDetail = JSON.stringify({ note: '[unserializable]' });
      }
    }
    try {
      await query(
        `INSERT INTO audit_log (id, actor_type, actor_id, action, target_type, target_id, account_id, detail)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [randomUUID(), actorType, actorId && cleanText(actorId, 200), cleanText(action, 200),
         targetType && cleanText(targetType, 100), targetId && cleanText(targetId, 200), accountId, safeDetail],
      );
    } catch (err) {
      // Audit failure must never break the main action, but should be visible.
      console.error('[rcc] audit write failed:', err.message);
    }
  };
}
