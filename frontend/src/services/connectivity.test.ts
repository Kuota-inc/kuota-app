import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isOnline, onConnectivityChange } from './connectivity.ts';

test('isOnline refleja navigator.onLine', () => {
  assert.equal(isOnline({ onLine: true }), true);
  assert.equal(isOnline({ onLine: false }), false);
});

test('avisa al perder y recuperar la red, y deja de avisar al desuscribirse', () => {
  const t = new EventTarget();
  const seen: boolean[] = [];
  const stop = onConnectivityChange((v) => seen.push(v), t);
  t.dispatchEvent(new Event('offline'));
  t.dispatchEvent(new Event('online'));
  stop();
  t.dispatchEvent(new Event('offline'));
  assert.deepEqual(seen, [false, true]);
});
