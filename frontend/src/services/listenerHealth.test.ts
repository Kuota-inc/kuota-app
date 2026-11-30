import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LISTENER_FIX_STEPS, listenerSeemsSilent } from './listenerHealth.ts';

const sig = (listener_count: number, manual_count: number) => ({ window_days: 7, listener_count, manual_count, last_listener_at: null });

test('solo sospecha si está ACTIVO, hay ventas a mano y ningún aviso', () => {
  assert.equal(listenerSeemsSilent('ACTIVE', sig(0, 3)), true);
  assert.equal(listenerSeemsSilent('ACTIVE', sig(2, 3)), false);
  assert.equal(listenerSeemsSilent('ACTIVE', sig(0, 0)), false);
});

test('sin permiso, apagado, sin soporte o sin datos no se avisa (ya tienen su propio estado)', () => {
  for (const st of ['NO_PERMISSION', 'OFF', 'UNSUPPORTED'] as const) assert.equal(listenerSeemsSilent(st, sig(0, 5)), false);
  assert.equal(listenerSeemsSilent('ACTIVE', null), false);
  assert.equal(listenerSeemsSilent('ACTIVE', undefined), false);
});

test('la guía tiene pasos', () => {
  assert.ok(LISTENER_FIX_STEPS.length >= 3);
});
