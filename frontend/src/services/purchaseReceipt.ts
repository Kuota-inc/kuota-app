// Recibo de una compra a crédito en texto, para compartirlo por WhatsApp o correo. Solo usa lo que dijo el servidor.
import type { CreditPurchaseSummary } from '../api/client';

const soles = (cents: number) => `S/ ${(cents / 100).toFixed(2)}`;
const day = (iso: string) =>
  new Date(`${iso.replace(' ', 'T')}${/Z|[+-]\d\d:?\d\d$/.test(iso) ? '' : 'Z'}`).toLocaleDateString('es-PE', {
    day: 'numeric', month: 'long', year: 'numeric', timeZone: 'America/Lima'
  });

export function receiptText(p: CreditPurchaseSummary): string {
  const lines = [
    `Recibo de compra a crédito${p.receipt_number ? ` ${p.receipt_number}` : ''}`,
    `Proveedor: ${p.provider_name || 'Proveedor'}`,
    `Fecha: ${day(p.issued_at)}`,
    `Total: ${soles(p.total_cents)}`,
    `Pago inicial: ${soles(p.down_payment_cents)}`,
    `Financiado: ${soles(p.financed_cents)} en ${p.installments_count} cuotas`,
    p.settled_at ? `Estado: pagada el ${day(p.settled_at)}` : `Estado: ${p.paid_installments} de ${p.installments_count} cuotas pagadas`,
    'Emitido por Kuota.'
  ];
  return lines.join('\n');
}
