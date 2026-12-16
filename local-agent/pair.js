// Pair this machine's agent with the RCC backend using a one-time code.
//   node local-agent/pair.js --url http://localhost:3000 --code RCC-XXXX-XXXX --name "Windows PC"
// Writes local-agent/config.json (or --out path) with device tokens.

import { writeFile, mkdir } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const args = process.argv.slice(2);
function arg(name, fallback = null) {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
}

const url = arg('url', process.env.RCC_URL || 'http://localhost:3000').replace(/\/$/, '');
const code = arg('code', process.env.RCC_PAIRING_CODE);
const name = arg('name', 'Windows PC');
const out = resolve(arg('out', dirname(fileURLToPath(import.meta.url)) + '/config.json'));

if (!code) {
  console.error('Usage: node local-agent/pair.js --url <relay-url> --code <RCC-XXXX-XXXX> [--name "Windows PC"] [--out path]');
  process.exit(1);
}

const r = await fetch(`${url}/api/auth/pair`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ code, name, type: 'desktop', userAgent: `rcc-agent/1.0 (${process.platform})` }),
});
const j = await r.json().catch(() => ({}));
if (!r.ok) {
  console.error(`Pairing failed (${r.status}): ${j.error || r.statusText}`);
  process.exit(1);
}

const config = {
  relayUrl: url,
  deviceId: j.deviceId,
  accessToken: j.accessToken,
  refreshToken: j.refreshToken,
  accessExpires: j.accessExpires,
  refreshExpires: j.refreshExpires,
  httpPort: 39217,
  defaultAdapter: 'sdk',
  statePath: './data/agent-state.sqlite',
  accounts: [],
};
await mkdir(dirname(out), { recursive: true });
await writeFile(out, JSON.stringify(config, null, 2), { mode: 0o600 });
console.log(`Paired device ${j.deviceId} -> ${out}`);
console.log('Next: ensure backend accounts exist, list them in config.accounts with backend ids, then run: node local-agent/index.js');
