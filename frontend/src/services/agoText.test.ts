import { test } from 'node:test';
import assert from 'node:assert/strict';
import { agoText } from './agoText.ts';

const now = Date.parse('2026-11-30T18:00:00Z');
test('minutos, horas y días', () => {
  assert.equal(agoText('2026-11-30T17:59:40Z', now), 'Hace un momento');
  assert.equal(agoText('2026-11-30T17:55:00Z', now), 'Hace 5 min');
  assert.equal(agoText('2026-11-30T15:00:00Z', now), 'Hace 3 h');
  assert.equal(agoText('2026-11-28T18:00:00Z', now), 'Hace 2 d');
});
test('una fecha futura o inválida no rompe', () => {
  assert.equal(agoText('2026-12-01T00:00:00Z', now), 'Hace un momento');
  assert.equal(agoText('no es fecha', now), '');
});
