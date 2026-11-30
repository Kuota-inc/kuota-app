import assert from 'node:assert/strict';
import { test } from 'node:test';
import { receiptText } from './purchaseReceipt.ts';

const base = {
  id: 'pur_1', receipt_number: 'KQ-REC-8921-PE', provider_name: 'Don Lucho', total_cents: 23600, down_payment_cents: 11800,
  financed_cents: 11800, installments_count: 3, paid_installments: 1, status: 'ACTIVE_ON_TIME', issued_at: '2026-10-24 15:00:00', settled_at: null
};

test('el recibo muestra importes en soles y el avance de cuotas', () => {
  const t = receiptText(base);
  assert.match(t, /Recibo de compra a crédito KQ-REC-8921-PE/);
  assert.match(t, /Total: S\/ 236\.00/);
  assert.match(t, /Financiado: S\/ 118\.00 en 3 cuotas/);
  assert.match(t, /Estado: 1 de 3 cuotas pagadas/);
  assert.match(t, /24 de octubre de 2026/);
});

test('una compra saldada lo dice y no inventa número si falta', () => {
  const t = receiptText({ ...base, receipt_number: null, settled_at: '2026-11-21 10:00:00' });
  assert.match(t, /^Recibo de compra a crédito\n/);
  assert.match(t, /Estado: pagada el 21 de noviembre de 2026/);
});
