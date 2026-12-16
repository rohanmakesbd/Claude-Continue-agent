// Web Push with VAPID. When VAPID keys are configured, notifications are
// delivered via web-push to subscribed browsers (Android PWA install).
// Without keys the service stays up: notifications are stored as history
// and delivered in-app via WebSocket — never silently dropped.

import { setVapidDetails, sendNotification, generateVAPIDKeys } from 'web-push';

export function createPushService({ vapidPublicKey, vapidPrivateKey, vapidSubject = 'mailto:admin@rcc.local', query }) {
  const configured = Boolean(vapidPublicKey && vapidPrivateKey);
  if (configured) {
    try {
      setVapidDetails(vapidSubject, vapidPublicKey, vapidPrivateKey);
    } catch (err) {
      console.error('[rcc] VAPID setup failed, push degraded to in-app:', err.message);
    }
  }
  const ready = configured;

  async function listSubscriptions(deviceId = null) {
    if (!query) return [];
    if (deviceId) {
      return (await query('SELECT * FROM push_subscriptions WHERE device_id = $1', [deviceId])).rows;
    }
    return (await query('SELECT * FROM push_subscriptions')).rows;
  }

  async function subscribe({ deviceId, endpoint, p256dh, auth }) {
    await query(
      `INSERT INTO push_subscriptions (device_id, endpoint, p256dh, auth)
       VALUES ($1,$2,$3,$4)
       ON CONFLICT (endpoint) DO UPDATE SET device_id = EXCLUDED.device_id, p256dh = EXCLUDED.p256dh, auth = EXCLUDED.auth`,
      [deviceId, endpoint, p256dh, auth],
    );
  }

  async function unsubscribe(endpoint) {
    await query('DELETE FROM push_subscriptions WHERE endpoint = $1', [endpoint]);
  }

  /**
   * Send a push to one device's subscriptions. Returns {sent, failed, degraded}.
   * Failures remove dead subscriptions (404/410) so the list self-heals.
   */
  async function sendToDevice(deviceId, notification) {
    const subs = await listSubscriptions(deviceId);
    const payload = JSON.stringify(notification);
    let sent = 0;
    let failed = 0;
    if (!ready) return { sent: 0, failed: 0, degraded: true, storedOnly: true };
    for (const sub of subs) {
      try {
        await sendNotification(
          { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } },
          payload,
          { TTL: 60 * 60, topic: notification.type || 'rcc' },
        );
        sent += 1;
      } catch (err) {
        failed += 1;
        const status = err && err.statusCode;
        if (status === 404 || status === 410) {
          await unsubscribe(sub.endpoint).catch(() => {});
        }
        console.error('[rcc] push failed:', status || err.message);
      }
    }
    return { sent, failed, degraded: false };
  }

  /** Fan out to all subscribed devices. */
  async function broadcast(notification) {
    const subs = await listSubscriptions();
    const byDevice = new Map();
    for (const s of subs) {
      if (!byDevice.has(s.device_id)) byDevice.set(s.device_id, []);
      byDevice.get(s.device_id).push(s);
    }
    let sent = 0;
    let failed = 0;
    if (!ready) return { sent: 0, failed: 0, degraded: true, devices: byDevice.size };
    for (const [deviceId, list] of byDevice) {
      for (const sub of list) {
        try {
          await sendNotification(
            { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } },
            JSON.stringify(notification),
            { TTL: 60 * 60 },
          );
          sent += 1;
        } catch (err) {
          failed += 1;
          const status = err && err.statusCode;
          if (status === 404 || status === 410) await unsubscribe(sub.endpoint).catch(() => {});
        }
      }
    }
    return { sent, failed, degraded: false, devices: byDevice.size };
  }

  return { ready, subscribe, unsubscribe, sendToDevice, broadcast, listSubscriptions };
}

/** Generate a VAPID key pair (run once: node src/gen-vapid.js). */
export function generateVapidKeys() {
  return generateVAPIDKeys();
}
