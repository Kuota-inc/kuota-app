// Rangos y texto del reporte de ventas. Funciones puras: el servidor calcula los números, aquí solo se muestran.
import type { SalesReport } from '../api/client.ts';

export const soles = (c: number) => `S/ ${(c / 100).toLocaleString('es-PE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
export const limaToday = () => new Date().toLocaleDateString('en-CA', { timeZone: 'America/Lima' });
const iso = (d: Date) => d.toISOString().slice(0, 10);
export const dmy = (day: string) => `${day.slice(8, 10)}/${day.slice(5, 7)}/${day.slice(0, 4)}`;

export type PresetKey = 'week' | 'month' | 'prev';
export const PRESETS: Array<{ key: PresetKey; label: string }> = [
  { key: 'week', label: 'Últimos 7 días' },
  { key: 'month', label: 'Este mes' },
  { key: 'prev', label: 'Mes anterior' }
];

/** Rangos en días de Lima; el servidor vuelve a validarlos. */
export function presetRange(key: PresetKey, today = limaToday()): { from: string; to: string } {
  const t = new Date(`${today}T00:00:00Z`);
  if (key === 'week') return { from: iso(new Date(t.getTime() - 6 * 86_400_000)), to: today };
  if (key === 'month') return { from: `${today.slice(0, 7)}-01`, to: today };
  const firstThis = new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth(), 1));
  const lastPrev = new Date(firstThis.getTime() - 86_400_000);
  return { from: iso(new Date(Date.UTC(lastPrev.getUTCFullYear(), lastPrev.getUTCMonth(), 1))), to: iso(lastPrev) };
}

/** Texto para WhatsApp. Lo declarado se dice como declarado: no se presenta como comprobado. */
export function reportText(r: SalesReport, businessName?: string): string {
  return [
    `Reporte de ventas${businessName ? ` · ${businessName}` : ''}`,
    `Del ${dmy(r.from)} al ${dmy(r.to)}`,
    `Total registrado: ${soles(r.total_cents)} en ${r.count} venta${r.count === 1 ? '' : 's'}`,
    `Ticket promedio: ${soles(r.avg_ticket_cents)}`,
    `Comprobado: ${soles(r.verified.total_cents)} (${r.verified.count})`,
    `Declarado, sin comprobar: ${soles(r.declared.total_cents)} (${r.declared.count})`,
    'Generado con Kuota'
  ].join('\n');
}
