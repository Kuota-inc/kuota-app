import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isRucChecksumValid } from './ruc.ts';

test('RUC: módulo 11, prefijo y formato', () => {
  assert.equal(isRucChecksumValid('20100047218'), true);
  assert.equal(isRucChecksumValid('20100041953'), true);
  assert.equal(isRucChecksumValid('20100047219'), false, 'dígito verificador alterado');
  assert.equal(isRucChecksumValid('30100047218'), false, 'prefijo no válido');
  assert.equal(isRucChecksumValid('2010004721'), false);
  assert.equal(isRucChecksumValid('20-100.047 218'), true);
  assert.equal(isRucChecksumValid(''), false);
});
