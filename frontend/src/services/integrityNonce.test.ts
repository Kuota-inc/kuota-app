import assert from 'node:assert/strict';
import { test } from 'node:test';
import { integrityNonce } from './integrityNonce.ts';

test('el nonce coincide con el que calcula el servidor (vector compartido con backend/test/integrity-policy.test.ts)', async () => {
  assert.equal(await integrityNonce('mer_x', 'LINK_ISSUE'), 'rRxmH5hzzAp-aBml9S_zTsa9cnaekNTGPjbt0m_EdmE');
});

test('el nonce cambia con la cuenta y con la acción', async () => {
  const a = await integrityNonce('mer_x', 'LINK_ISSUE');
  assert.notEqual(a, await integrityNonce('mer_y', 'LINK_ISSUE'));
  assert.notEqual(a, await integrityNonce('mer_x', 'CREDIT_PURCHASE'));
});
