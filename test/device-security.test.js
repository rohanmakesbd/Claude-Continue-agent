import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { createPairingCode, normalizePairingCode, deviceInput, hashSecret, randomAccessToken } from '../src/device-security.js';

test('pairing codes normalize human separators and reject malformed values', () => {
  const code = createPairingCode();
  assert.match(code, /^[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{4}-[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{4}$/);
  assert.equal(normalizePairingCode(code.toLowerCase()), code.replace('-', ''));
  assert.equal(normalizePairingCode('AAAA-0000'), null);
  assert.equal(normalizePairingCode('bad'), null);
  assert.equal(normalizePairingCode({}), null);
});
test('opaque device tokens are high entropy and only a hash is persisted', () => {
  const first = randomAccessToken(), second = randomAccessToken();
  assert.match(first, /^[A-Za-z0-9_-]{43}$/);
  assert.notEqual(first, second);
  assert.notEqual(hashSecret(first).toString('hex'), first);
  assert.equal(hashSecret(first).length, 32);
});
test('device labels and kinds are validated', () => {
  assert.deepEqual(deviceInput(' Phone ', 'mobile'), { name: 'Phone', kind: 'mobile' });
  assert.equal(deviceInput('', 'mobile'), null);
  assert.equal(deviceInput('x'.repeat(101), 'mobile'), null);
  assert.equal(deviceInput('Desktop', 'root'), null);
});
