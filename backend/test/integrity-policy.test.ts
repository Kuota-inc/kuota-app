import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Request } from 'express';
import { checkIntegrity, integrityNonce, INTEGRITY_PROTECTED_ACTIONS } from '../src/security/integrityPolicy.js';

const reqWith = (token?: string) => ({ headers: token ? { 'x-integrity-token': token } : {} }) as unknown as Request;

test('el nonce es el mismo vector que usa el frontend', () => {
  assert.equal(integrityNonce('mer_x', 'LINK_ISSUE'), 'rRxmH5hzzAp-aBml9S_zTsa9cnaekNTGPjbt0m_EdmE');
});

test('las acciones que mueven dinero exigen integridad', () => {
  assert.deepEqual([...INTEGRITY_PROTECTED_ACTIONS].sort(), ['CREDIT_PURCHASE', 'LINK_ISSUE']);
});

test('se verifica el token de la cabecera contra el nonce de ESA cuenta y acción', async () => {
  const seen: Array<{ token?: string; nonce: string }> = [];
  const verdict = await checkIntegrity(reqWith('tok'), 'mer_x', 'LINK_ISSUE', async (token, nonce) => {
    seen.push({ token, nonce });
    return { ok: false, reason: 'DEVICE_INTEGRITY_FAIL:' };
  });
  assert.equal(verdict.ok, false);
  assert.deepEqual(seen, [{ token: 'tok', nonce: integrityNonce('mer_x', 'LINK_ISSUE') }]);
});

test('sin cabecera el verificador recibe token vacío (en producción con clave configurada lo rechaza)', async () => {
  let got: string | undefined = 'x';
  await checkIntegrity(reqWith(), 'mer_x', 'CREDIT_PURCHASE', async (token) => {
    got = token;
    return { ok: true };
  });
  assert.equal(got, undefined);
});
