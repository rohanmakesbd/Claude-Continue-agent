import { WebSocketServer, WebSocket } from 'ws';
import { randomUUID } from 'node:crypto';
import { hashSecret, randomAccessToken } from './device-security.js';
import { validateAgentMessage } from '../shared/protocol.js';

// Realtime relay hub. One WebSocket endpoint powers three roles:
//   agent  - the paired Windows local agent for one device
//   device - a paired phone/browser (remote control + decisions)
//   owner  - an owner dashboard tab
// Authentication uses one-time, 60 second tickets requested over authenticated
// REST, so long-lived device tokens never appear in URLs or logs.
export class RelayHub {
  constructor({ app, pool, controlPlane, config, logger = () => {} }) {
    this.app = app;
    this.pool = pool;
    this.controlPlane = controlPlane;
    this.config = config;
    this.logger = logger;
    this.wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
    this.agents = new Map(); // deviceId -> ws
    this.devices = new Map(); // ws -> { deviceId }
    this.owners = new Set();
    this.heartbeat = null;
    this.upgradeHandler = (request, socket, head) => this.handleUpgrade(request, socket, head);
  }

  attach() {
    this.app.server.on('upgrade', this.upgradeHandler);
    this.heartbeat = setInterval(() => {
      for (const ws of this.wss.clients) {
        if (ws.isAlive === false) { ws.terminate(); continue; }
        ws.isAlive = false;
        try { ws.ping(); } catch { /* ignore */ }
      }
    }, this.config.wsHeartbeatMs);
    this.heartbeat.unref?.();
  }

  async close() {
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.app.server.off('upgrade', this.upgradeHandler);
    for (const ws of this.wss.clients) { try { ws.close(1001, 'Server shutting down'); } catch { /* ignore */ } }
    await new Promise(resolve => this.wss.close(() => resolve()));
    this.agents.clear(); this.devices.clear(); this.owners.clear();
  }

  async handleUpgrade(request, socket, head) {
    let url;
    try { url = new URL(request.url, 'http://localhost'); } catch { socket.destroy(); return; }
    if (url.pathname !== '/ws') { socket.destroy(); return; }
    const ticket = url.searchParams.get('ticket');
    if (!ticket || !/^[A-Za-z0-9_-]{40,64}$/.test(ticket)) { this.reject(socket, 401, 'Ticket required'); return; }
    let grant;
    try {
      const result = await this.pool.query(
        `UPDATE rcc_ws_tickets SET consumed_at=now()
         WHERE ticket_hash=$1 AND consumed_at IS NULL AND expires_at>now()
         RETURNING device_id, role`,
        [hashSecret(ticket)]
      );
      if (!result.rowCount) { this.reject(socket, 401, 'Invalid or expired ticket'); return; }
      grant = result.rows[0];
      if (grant.role === 'agent' || grant.role === 'device') {
        const device = await this.pool.query('SELECT id,revoked_at FROM rcc_devices WHERE id=$1', [grant.device_id]);
        if (!device.rowCount || device.rows[0].revoked_at) { this.reject(socket, 401, 'Device revoked'); return; }
      }
    } catch (error) {
      this.logger(`WS upgrade failed: ${error.message}`);
      this.reject(socket, 503, 'Relay unavailable'); return;
    }
    this.wss.handleUpgrade(request, socket, head, ws => this.onConnection(ws, grant));
  }

  reject(socket, code, message) {
    try {
      socket.write(`HTTP/1.1 ${code} ${message}\r\nConnection: close\r\n\r\n`);
    } catch { /* ignore */ }
    socket.destroy();
  }

  onConnection(ws, grant) {
    ws.isAlive = true;
    ws.meta = { role: grant.role, deviceId: grant.device_id || null, connectionId: randomUUID(), connectedAt: Date.now() };
    ws.on('pong', () => { ws.isAlive = true; });
    ws.on('message', data => this.onMessage(ws, data).catch(error => this.logger(`WS message error: ${error.message}`)));
    ws.on('close', () => this.onClose(ws));
    ws.on('error', () => { try { ws.terminate(); } catch { /* ignore */ } });

    if (grant.role === 'agent') {
      const previous = this.agents.get(grant.device_id);
      this.agents.set(grant.device_id, ws);
      if (previous && previous !== ws) { try { previous.close(4001, 'Replaced by a new agent connection'); } catch { /* ignore */ } }
      this.send(ws, { type: 'agent.welcome', protocol: 1, serverTime: new Date().toISOString() });
      this.broadcast({ type: 'agent.online', deviceId: grant.device_id, online: true });
    } else if (grant.role === 'device') {
      this.devices.set(ws, { deviceId: grant.device_id });
      this.send(ws, { type: 'hello', role: 'device', deviceId: grant.device_id });
    } else {
      this.owners.add(ws);
      this.send(ws, { type: 'hello', role: 'owner' });
    }
  }

  async onMessage(ws, raw) {
    let frame;
    try { frame = JSON.parse(String(raw)); } catch { return; }
    if (!frame || typeof frame !== 'object') return;
    ws.isAlive = true;
    const role = ws.meta.role;
    if (role === 'agent') {
      if (frame.type === 'agent.hello') {
        await this.controlPlane.agentHello(ws.meta.deviceId, frame, ws);
        return;
      }
      if (frame.type === 'agent.heartbeat') {
        await this.controlPlane.agentHeartbeat(ws.meta.deviceId, frame);
        this.send(ws, { type: 'agent.heartbeat.ack', serverTime: new Date().toISOString() });
        return;
      }
      const validated = validateAgentMessage(frame);
      if (!validated.ok) {
        this.logger(`Rejected agent frame from ${ws.meta.deviceId}: ${validated.error}`);
        return;
      }
      await this.controlPlane.handleAgentMessage(ws.meta.deviceId, validated.message, ws);
      return;
    }
    if (role === 'device' || role === 'owner') {
      if (frame.type === 'ping') { this.send(ws, { type: 'pong' }); return; }
      // Watchers are read-only over the socket; state changes go through REST
      // so origin checks, CSRF and rate limiting all apply uniformly.
    }
  }

  onClose(ws) {
    const { role, deviceId } = ws.meta;
    if (role === 'agent') {
      if (this.agents.get(deviceId) === ws) {
        this.agents.delete(deviceId);
        this.broadcast({ type: 'agent.online', deviceId, online: false });
        this.controlPlane.agentDisconnected(deviceId).catch(() => {});
      }
    } else if (role === 'device') {
      this.devices.delete(ws);
    } else {
      this.owners.delete(ws);
    }
  }

  send(ws, message) {
    if (!ws || ws.readyState !== WebSocket.OPEN) return false;
    try { ws.send(JSON.stringify(message)); return true; } catch { return false; }
  }

  sendToAgent(deviceId, message) {
    const ws = this.agents.get(deviceId);
    if (!ws || ws.readyState !== WebSocket.OPEN) return false;
    return this.send(ws, message);
  }

  // Force-drops every socket tied to a device (agent, phone, owner tickets).
  dropDevice(deviceId) {
    const agent = this.agents.get(deviceId);
    if (agent) { try { agent.close(4003, 'Device revoked'); } catch { /* ignore */ } this.agents.delete(deviceId); }
    for (const [ws, meta] of this.devices.entries()) {
      if (meta.deviceId === deviceId) { try { ws.close(4003, 'Device revoked'); } catch { /* ignore */ } this.devices.delete(ws); }
    }
  }

  agentOnline(deviceId) {
    const ws = this.agents.get(deviceId);
    return Boolean(ws && ws.readyState === WebSocket.OPEN);
  }

  // Broadcasts a realtime state event to every connected owner and phone.
  broadcast(message) {
    for (const ws of this.owners) this.send(ws, message);
    for (const ws of this.devices.keys()) this.send(ws, message);
  }
}
