import webpush from 'web-push';
import { randomUUID } from 'node:crypto';
import { jsonValue } from './db.js';

const BASE64URL = /^[A-Za-z0-9_-]+=*$/;

// Validates a browser PushSubscription JSON payload.
export function validatePushSubscription(body) {
  if (!body || typeof body !== 'object') return null;
  const endpoint = body.endpoint;
  const keys = body.keys;
  if (typeof endpoint !== 'string' || endpoint.length < 12 || endpoint.length > 2048) return null;
  let url;
  try { url = new URL(endpoint); } catch { return null; }
  if (url.protocol !== 'https:') return null;
  if (!keys || typeof keys !== 'object') return null;
  const p256dh = keys.p256dh, auth = keys.auth;
  if (typeof p256dh !== 'string' || typeof auth !== 'string') return null;
  if (p256dh.length < 40 || p256dh.length > 200 || !BASE64URL.test(p256dh)) return null;
  if (auth.length < 12 || auth.length > 100 || !BASE64URL.test(auth)) return null;
  return { endpoint, p256dh, auth };
}

export function pushPayloadFor(notification) {
  if (!notification || typeof notification !== 'object') return null;
  const data = notification.data || {};
  return JSON.stringify({
    title: String(notification.title || 'RCC').slice(0, 120),
    body: String(notification.body || '').slice(0, 400),
    kind: notification.kind || 'system',
    notificationId: notification.id || null,
    url: typeof data.url === 'string' ? data.url.slice(0, 300) : '/',
    data
  });
}

// Web Push delivery with VAPID. If env keys are absent, a key pair is generated
// once and persisted in rcc_settings so paired phones can still subscribe.
export class PushService {
  constructor({ pool, config, sender, logger = () => {} }) {
    this.pool = pool;
    this.config = config;
    this.sender = sender; // injectable for tests: async (subscription, payload) => {}
    this.logger = logger;
    this.keys = null;
    this.ready = false;
  }

  async init() {
    if (this.sender) { this.ready = true; this.keys = { publicKey: 'test-public-key' }; return; }
    try {
      let { publicKey, privateKey } = this.config.vapid || {};
      if (!publicKey || !privateKey) {
        const row = await this.pool.query("SELECT value FROM rcc_settings WHERE key='vapid'");
        const stored = row.rowCount ? jsonValue(row.rows[0].value) : null;
        if (stored?.publicKey && stored?.privateKey) {
          publicKey = stored.publicKey; privateKey = stored.privateKey;
        } else {
          const generated = webpush.generateVAPIDKeys();
          publicKey = generated.publicKey; privateKey = generated.privateKey;
          await this.pool.query(
            "INSERT INTO rcc_settings(key,value) VALUES('vapid',$1) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=now()",
            [JSON.stringify({ publicKey, privateKey })]
          );
        }
      }
      webpush.setVapidDetails(this.config.vapid?.subject || 'mailto:rcc@localhost.invalid', publicKey, privateKey);
      this.keys = { publicKey };
      this.ready = true;
    } catch (error) {
      this.logger(`Push init failed: ${error.message}`);
      this.ready = false;
    }
  }

  publicKey() { return this.keys?.publicKey || ''; }

  async subscribe(deviceId, subscription) {
    const id = randomUUID();
    await this.pool.query(
      `INSERT INTO rcc_push_subscriptions(id,device_id,endpoint,p256dh,auth) VALUES($1,$2,$3,$4,$5)
       ON CONFLICT(endpoint) DO UPDATE SET device_id=excluded.device_id, p256dh=excluded.p256dh, auth=excluded.auth, failure_count=0`,
      [id, deviceId, subscription.endpoint, subscription.p256dh, subscription.auth]
    );
    return id;
  }

  async unsubscribe(deviceId, endpoint) {
    const result = await this.pool.query('DELETE FROM rcc_push_subscriptions WHERE endpoint=$1 AND device_id=$2', [endpoint, deviceId]);
    return result.rowCount > 0;
  }

  async send(subscriptions, notification) {
    const payload = pushPayloadFor(notification);
    if (!payload) return { sent: 0, removed: 0 };
    let sent = 0; let removed = 0;
    for (const sub of subscriptions) {
      const subscription = { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } };
      try {
        if (this.sender) await this.sender(subscription, payload);
        else if (this.ready) await webpush.sendNotification(subscription, payload, { TTL: 3600 });
        else continue;
        sent += 1;
        await this.pool.query('UPDATE rcc_push_subscriptions SET last_success_at=now(), failure_count=0 WHERE id=$1', [sub.id]);
      } catch (error) {
        const status = error?.statusCode || error?.status;
        if (status === 404 || status === 410) {
          await this.pool.query('DELETE FROM rcc_push_subscriptions WHERE id=$1', [sub.id]);
          removed += 1;
        } else {
          await this.pool.query('UPDATE rcc_push_subscriptions SET failure_count=failure_count+1 WHERE id=$1', [sub.id]);
          this.logger(`Push delivery failed for ${sub.id}: ${error.message}`);
        }
      }
    }
    return { sent, removed };
  }

  async sendToAll(notification, { excludeDeviceId } = {}) {
    const rows = await this.pool.query('SELECT id,device_id,endpoint,p256dh,auth FROM rcc_push_subscriptions');
    const subscriptions = rows.rows.filter(row => row.device_id !== excludeDeviceId);
    return this.send(subscriptions, notification);
  }
}
