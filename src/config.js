import { parsePublicOrigin } from './security.js';

const DEFAULT_AUTO_CONTINUE = Object.freeze({
  enabled: false,
  prompt: 'Continue',
  leadSeconds: 15,
  maxAttempts: 3,
  staleRetrySeconds: 600
});

// Builds the runtime configuration from environment variables. Throws early on
// unsafe or missing values instead of failing later at request time.
export function createConfig(env = process.env) {
  const { DATABASE_URL, RCC_PASSWORD, PUBLIC_ORIGIN = 'http://localhost:3000', PORT = '3000' } = env;
  if (!DATABASE_URL) throw new Error('Set DATABASE_URL (PostgreSQL connection string).');
  if (!RCC_PASSWORD || RCC_PASSWORD.length < 16) throw new Error('Set RCC_PASSWORD with at least 16 characters.');
  const origin = parsePublicOrigin(PUBLIC_ORIGIN);
  return {
    DATABASE_URL,
    RCC_PASSWORD,
    PUBLIC_ORIGIN,
    origin,
    port: Number(PORT) || 3000,
    secureCookies: origin.protocol === 'https:',
    vapid: {
      publicKey: env.VAPID_PUBLIC_KEY || '',
      privateKey: env.VAPID_PRIVATE_KEY || '',
      subject: env.VAPID_SUBJECT || 'mailto:rcc@localhost.invalid'
    },
    autoContinue: { ...DEFAULT_AUTO_CONTINUE },
    tickIntervalMs: Number(env.RCC_TICK_INTERVAL_MS) || 5000,
    requestExpirySeconds: Number(env.RCC_REQUEST_EXPIRY_SECONDS) || 300,
    commandTimeoutMs: Number(env.RCC_COMMAND_TIMEOUT_MS) || 20000,
    wsHeartbeatMs: Number(env.RCC_WS_HEARTBEAT_MS) || 30000
  };
}
