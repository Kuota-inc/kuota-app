// Montos del cuaderno: de lo que escribe la persona a céntimos enteros, sin pasar por decimales flotantes.

/** "12", "12.5", "12,50", "S/ 1,250.00" → céntimos; null si no es un monto válido (> 0). */
export function solesToCents(text: string): number | null {
  const t = text.replace(/s\/\.?/i, '').replace(/\s/g, '');
  const m = /^(\d{1,3}(?:[.,]\d{3})+|\d+)(?:[.,](\d{1,2}))?$/.exec(t);
  if (!m) return null;
  const cents = Number(m[1].replace(/[.,]/g, '')) * 100 + Number(((m[2] ?? '') + '00').slice(0, 2));
  return Number.isSafeInteger(cents) && cents > 0 ? cents : null;
}

/** Texto del cierre del día para compartir. Lo declarado se rotula como tal. */
export function closingText(b: { from: string; to: string; income_cents: number; income_declared_cents: number; expenses_cents: number; net_cents: number }, fmt: (c: number) => string): string {
  return [
    b.from === b.to ? `Cierre del día ${b.from.slice(8, 10)}/${b.from.slice(5, 7)}` : `Resumen del ${b.from.slice(8, 10)}/${b.from.slice(5, 7)} al ${b.to.slice(8, 10)}/${b.to.slice(5, 7)}`,
    `Ingresos: ${fmt(b.income_cents)} (declarado, sin comprobar: ${fmt(b.income_declared_cents)})`,
    `Egresos: ${fmt(b.expenses_cents)}`,
    `${b.net_cents < 0 ? 'Pérdida' : 'Ganancia'}: ${fmt(Math.abs(b.net_cents))}`
  ].join('\n');
}
