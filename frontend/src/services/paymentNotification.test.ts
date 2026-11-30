import { test } from 'node:test';
import assert from 'node:assert/strict';
import { amountToCents, extractAmountCents, noticeClientId, parsePaymentNotification } from './paymentNotification.ts';

test('el monto se lee en céntimos enteros, también con miles', () => {
  assert.equal(amountToCents('150'), 15000);
  assert.equal(amountToCents('12.90'), 1290);
  assert.equal(amountToCents('50,5'), 5050);
  assert.equal(amountToCents('1,250.50'), 125050);
  assert.equal(amountToCents('1.250,50'), 125050);
  assert.equal(amountToCents('1,250'), 125000);
  assert.equal(amountToCents('250,000'), 25000000);
  assert.equal(amountToCents('1,250,000'), 0, 'más de S/ 1 000 000 no es un abono de comercio');
  assert.equal(amountToCents('0'), 0);
  assert.equal(amountToCents('abc'), 0);
  assert.equal(extractAmountCents('Juan te envió un pago por S/ 1,250.00'), 125000);
  assert.equal(extractAmountCents('Recibiste S/25'), 2500);
  assert.equal(extractAmountCents('te enviaron 30 soles'), 3000);
  assert.equal(extractAmountCents('sin monto'), 0);
});

test('un abono recibido es venta y trae el pagador', () => {
  const y = parsePaymentNotification({ appPackage: 'com.bcp.innovacxion.yapeapp', title: 'Yape', text: 'Juan Pérez te envió un pago por S/ 10.00' });
  assert.deepEqual([y.kind, y.source, y.amountCents, y.payerName], ['INCOMING', 'YAPE', 1000, 'Juan Pérez']);
  const p = parsePaymentNotification({ appPackage: 'pe.bhp.interbank.homebanking', title: 'Plin', text: 'Recibiste S/ 20.00 de María López. Operación: 4521879' });
  assert.deepEqual([p.kind, p.source, p.amountCents, p.payerName, p.operationRef], ['INCOMING', 'PLIN', 2000, 'María López', '4521879']);
});

test('un egreso del propio comercio nunca es venta', () => {
  for (const text of ['Yapeaste S/ 10.00 a Pedro', 'Enviaste S/ 50 a Ana', 'Pagaste S/ 35.50 en Tienda', 'Compra con tarjeta S/ 120.00', 'Retiro en cajero S/ 200']) {
    const r = parsePaymentNotification({ appPackage: 'com.bcp.bank.bcp', title: 'BCP', text });
    assert.notEqual(r.kind, 'INCOMING', text);
  }
});

test('un texto ambiguo no se registra', () => {
  const r = parsePaymentNotification({ appPackage: 'pe.bbva.homebanking', title: 'BBVA', text: 'Tu saldo es S/ 300.00' });
  assert.equal(r.kind, 'UNKNOWN');
});

test('el mismo aviso produce el mismo identificador y avisos distintos no chocan', () => {
  const a = noticeClientId('p', 1000, 'Yape', 'Juan te envió S/ 10');
  assert.equal(a, noticeClientId('p', 1000, 'Yape', 'Juan te envió S/ 10'));
  assert.notEqual(a, noticeClientId('p', 1000, 'Yape', 'Juan te envió S/ 11'));
  assert.notEqual(a, noticeClientId('p', 2000, 'Yape', 'Juan te envió S/ 10'));
});
