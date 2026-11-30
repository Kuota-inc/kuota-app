import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ANALYTICS_EVENTS, errorInfo, sanitizeProps } from './analyticsEvents.ts';

test('sanitizeProps: quita datos personales y secretos por nombre de clave', () => {
  const out = sanitizeProps({ phone: '987654321', dni: '47891234', user_name: 'Ana', pin: '123456', token: 'abc', email: 'a@b.pe', role: 'MERCHANT' });
  assert.deepEqual(out, { role: 'MERCHANT' });
});

test('sanitizeProps: montos en céntimos enteros; números largos en texto se descartan', () => {
  assert.deepEqual(sanitizeProps({ amount_cents: 1850, total_cents: 18.5 }), { amount_cents: 1850 });
  assert.deepEqual(sanitizeProps({ ref: '47891234', step: 'identity' }), { step: 'identity' });
});

test('sanitizeProps: solo valores simples y acotados', () => {
  assert.deepEqual(sanitizeProps({ ok: true, n: 3, bad: NaN, obj: { a: 1 }, arr: [1], long: 'x'.repeat(65), none: null, undef: undefined }), { ok: true, n: 3 });
  assert.deepEqual(sanitizeProps(undefined), {});
});

test('errorInfo: nunca incluye el mensaje', () => {
  const err = Object.assign(new Error('Fallo con el DNI 47891234'), { name: 'ApiError', status: 500, code: 'INTERNAL_ERROR' });
  const info = errorInfo(err, 'promise');
  assert.deepEqual(info, { kind: 'promise', error_name: 'ApiError', status: 500, code: 'INTERNAL_ERROR' });
  assert.ok(!JSON.stringify(info).includes('47891234'));
  assert.deepEqual(errorInfo('texto raro', 'window'), { kind: 'window', error_name: 'Error' });
  assert.deepEqual(errorInfo({ name: '<script>', code: 'no valido' }, 'render'), { kind: 'render', error_name: 'Error' });
});

test('el catálogo de eventos no tiene repetidos', () => {
  assert.equal(new Set(ANALYTICS_EVENTS).size, ANALYTICS_EVENTS.length);
  assert.ok(ANALYTICS_EVENTS.includes('app_error'));
});
