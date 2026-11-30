import { test } from 'node:test';
import assert from 'node:assert/strict';
import { closingText, solesToCents } from './cashbookText.ts';

test('montos: formatos comunes sin errores de redondeo', () => {
  assert.equal(solesToCents('12'), 1200);
  assert.equal(solesToCents('12.5'), 1250);
  assert.equal(solesToCents('12,50'), 1250);
  assert.equal(solesToCents('0.29'), 29);
  assert.equal(solesToCents('19.99'), 1999);
  assert.equal(solesToCents('S/ 1,250.00'), 125000);
  assert.equal(solesToCents('1.250,00'), 125000);
  assert.equal(solesToCents('0'), null);
  assert.equal(solesToCents('abc'), null);
  assert.equal(solesToCents('-5'), null);
  assert.equal(solesToCents('1.234'), 123400, 'tres dígitos tras el separador = miles');
  assert.equal(solesToCents(''), null);
});

test('cierre: ganancia o pérdida, nunca un signo escondido', () => {
  const f = (c: number) => `S/${(c / 100).toFixed(2)}`;
  const base = { from: '2026-03-10', to: '2026-03-10', income_cents: 14000, income_declared_cents: 10000, expenses_cents: 3500, net_cents: 10500 };
  assert.match(closingText(base, f), /^Cierre del día 10\/03/);
  assert.match(closingText(base, f), /Ganancia: S\/105\.00/);
  assert.match(closingText({ ...base, expenses_cents: 20000, net_cents: -6000 }, f), /Pérdida: S\/60\.00/);
  assert.match(closingText({ ...base, to: '2026-03-16' }, f), /Resumen del 10\/03 al 16\/03/);
});
