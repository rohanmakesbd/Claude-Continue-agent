// Relay WS client for the local agent: authenticated connection, ack-tracked
// sends, durable offline queue flush, heartbeat, token refresh, exponential
// reconnect. Events queued while offline are replayed on reconnect — a
// dropped network never loses a question/permission/status (roadmap step 2).

import WebSocket from 'ws';
import { randomUUID } from 'node:crypto';
import { CONTRACT_VERSION, MSG, envelope, validateEnvelope } from '../shared/contract.js';

const ACK_TIMEOUT_MS = 10_000;

export class RelayClient {
  /**
   * @param {object} opts
   * @param {string} opts.url            e.g. wss://relay.example/ws
   * @param {string} opts.accessToken
   * @param {string} [opts.refreshToken]
   * @param {object} opts.state          state.js handle (queue persistence)
   * @param {(msg)=>void} opts.onMessage validated relay messages
   * @param {()=>Promise<{accessToken,refreshToken}>} [opts.onRefresh]
   */
  constructor({ url, accessToken, refreshToken, state, onMessage, onRefresh, onStatus }) {
    this.url = url;
    this.accessToken = accessToken;
    this.refreshToken = refreshToken;
    this.state = state;
    this.onMessage = onMessage || (() => {});
    this.onRefresh = onRefresh;
    this.onStatus = onStatus || (() => {});
    this.ws = null;
    this.closed = false;
    this.backoffMs = 1_000;
    this.maxBackoffMs = 30_000;
    this.pendingAcks = new Map(); // messageId -> {resolve, timer}
    this.heartbeat = null;
    this.reconnectTimer = null;
  }

  get isOpen() { return Boolean(this.ws && this.ws.readyState === WebSocket.OPEN); }

  connect() {
    if (this.closed) return;
    const ws = new WebSocket(this.url, { headers: { Authorization: `Bearer ${this.accessToken}` } });
    this.ws = ws;
    ws.on('open', () => {
      this.backoffMs = 1_000;
      this.onStatus({ state: 'connected' });
      this._flushQueue();
      this._sendRaw(envelope(MSG.AGENT_HELLO, { agent: 'rcc-local', v: CONTRACT_VERSION }));
      clearInterval(this.heartbeat);
      this.heartbeat = setInterval(() => {
        this._sendRaw(envelope(MSG.AGENT_HEARTBEAT, { t: Date.now() }));
      }, 25_000);
      this.heartbeat.unref?.();
    });
    ws.on('message', (raw) => {
      let parsed;
      try { parsed = JSON.parse(raw.toString()); } catch { return; }
      const check = validateEnvelope(parsed);
      if (!check.ok) return;
      const msg = check.msg;
      if (msg.type === MSG.RELAY_PING || (msg.type === MSG.RELAY_WELCOME && msg.payload?.ack)) {
        const p = this.pendingAcks.get(msg.payload?.ack || msg.id);
        if (p) { clearTimeout(p.timer); this.pendingAcks.delete(msg.payload?.ack); p.resolve(msg); }
      }
      if (msg.type === MSG.AGENT_ACK && msg.payload?.ref) {
        const p = this.pendingAcks.get(msg.payload.ref);
        if (p) { clearTimeout(p.timer); this.pendingAcks.delete(msg.payload.ref); p.resolve(msg); }
      }
      if (msg.type === MSG.RELAY_ERROR && msg.payload?.ref) {
        const p = this.pendingAcks.get(msg.payload.ref);
        if (p) {
          clearTimeout(p.timer);
          this.pendingAcks.delete(msg.payload.ref);
          p.resolve({ ...msg, isError: true });
        }
      }
      this.onMessage(msg);
    });
    ws.on('close', async (code) => {
      clearInterval(this.heartbeat);
      this.onStatus({ state: 'disconnected', code });
      // 4001-ish auth failures: try a token refresh once before reconnecting.
      if ((code === 4401 || code === 1008) && this.onRefresh && this.refreshToken) {
        try {
          const next = await this.onRefresh();
          if (next?.accessToken) {
            this.accessToken = next.accessToken;
            this.refreshToken = next.refreshToken || this.refreshToken;
          }
        } catch { /* fall through to backoff reconnect */ }
      }
      this._scheduleReconnect();
    });
    ws.on('error', () => { /* close handler drives reconnect */ });
  }

  _scheduleReconnect() {
    if (this.closed) return;
    clearTimeout(this.reconnectTimer);
    const jitter = Math.floor(Math.random() * 500);
    this.reconnectTimer = setTimeout(() => this.connect(), this.backoffMs + jitter);
    this.reconnectTimer.unref?.();
    this.backoffMs = Math.min(this.backoffMs * 2, this.maxBackoffMs);
  }

  /**
   * Send a message. If the socket is down, persist to the offline queue and
   * flush later. With expectAck, resolves with the ack (or rejects on timeout).
   */
  send(type, payload, { expectAck = true, meta = {} } = {}) {
    const msg = envelope(type, payload, meta);
    if (!this.isOpen) {
      this.state.enqueue(msg);
      this.onStatus({ state: 'queued', queue: this.state.queueSize() });
      return Promise.resolve({ queued: true, id: msg.id });
    }
    if (!expectAck) {
      this._sendRaw(msg);
      return Promise.resolve({ sent: true, id: msg.id });
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingAcks.delete(msg.id);
        // Preserve the event: queue it for replay instead of losing it.
        this.state.enqueue(msg);
        reject(Object.assign(new Error('ack timeout — queued for replay'), { queued: true }));
      }, ACK_TIMEOUT_MS);
      timer.unref?.();
      this.pendingAcks.set(msg.id, { resolve, timer });
      this._sendRaw(msg);
    });
  }

  _sendRaw(msg) {
    if (this.isOpen) this.ws.send(JSON.stringify(msg));
  }

  _flushQueue() {
    const queued = this.state.listQueued();
    for (const item of queued) {
      try {
        this._sendRaw(item.envelope);
        this.state.markSent(item.id);
      } catch { break; }
    }
    if (queued.length) this.onStatus({ state: 'flushed', count: queued.length });
  }

  close() {
    this.closed = true;
    clearInterval(this.heartbeat);
    clearTimeout(this.reconnectTimer);
    for (const [, p] of this.pendingAcks) clearTimeout(p.timer);
    this.pendingAcks.clear();
    try { this.ws?.close(); } catch { /* ignore */ }
  }
}
