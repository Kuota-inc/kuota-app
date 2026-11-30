// Reporte de liquidación del comercio: por día, lo cobrado (bruto), la comisión de Kuota y su IGV,
// lo neto a abonar y cuánto ya se liquidó. Solo cobros por link (Kuota Payments). Los estados de
// desembolso (rechazado, devuelto) no existen hasta integrar 360 Pay: aquí solo hay «liquidado» y
// «por liquidar», y se señala lo que pasó su plazo estimado sin liquidarse.
import { IGV_BPS } from '../security/pricing.js';

export interface PaidLinkRow {
  id: string;
  amount_cents: number;
  fee_cents: number;
  net_cents: number;
  paid_at: string;
  settled_at: string | null;
}

export interface SettlementDay {
  day: string;
  count: number;
  gross_cents: number;
  fee_base_cents: number;
  igv_cents: number;
  net_cents: number;
  settled_cents: number;
  pending_cents: number;
  overdue_count: number;
}

const LIMA_OFFSET_MS = 5 * 3_600_000;
export const limaDay = (iso: string) => new Date(Date.parse(iso) - LIMA_OFFSET_MS).toISOString().slice(0, 10);

/** Separa la comisión total en base + IGV sin perder un céntimo: base + IGV = comisión. */
export function splitFee(feeCents: number) {
  const base = Math.round((feeCents * 10_000) / (10_000 + IGV_BPS));
  return { base, igv: feeCents - base };
}

export function buildSettlementReport(rows: PaidLinkRow[], now: Date, estimatedHours: number) {
  const days = new Map<string, SettlementDay>();
  for (const r of rows) {
    const day = limaDay(r.paid_at);
    const d =
      days.get(day) ??
      { day, count: 0, gross_cents: 0, fee_base_cents: 0, igv_cents: 0, net_cents: 0, settled_cents: 0, pending_cents: 0, overdue_count: 0 };
    const { base, igv } = splitFee(r.fee_cents);
    d.count += 1;
    d.gross_cents += r.amount_cents;
    d.fee_base_cents += base;
    d.igv_cents += igv;
    d.net_cents += r.net_cents;
    if (r.settled_at) d.settled_cents += r.net_cents;
    else {
      d.pending_cents += r.net_cents;
      if (now.getTime() >= Date.parse(r.paid_at) + estimatedHours * 3_600_000) d.overdue_count += 1;
    }
    days.set(day, d);
  }
  const by_day = [...days.values()].sort((a, b) => a.day.localeCompare(b.day));
  const sum = (k: keyof Omit<SettlementDay, 'day'>) => by_day.reduce((t, d) => t + d[k], 0);
  return {
    totals: {
      count: sum('count'),
      gross_cents: sum('gross_cents'),
      fee_base_cents: sum('fee_base_cents'),
      igv_cents: sum('igv_cents'),
      net_cents: sum('net_cents'),
      settled_cents: sum('settled_cents'),
      pending_cents: sum('pending_cents'),
      overdue_count: sum('overdue_count')
    },
    by_day
  };
}

const soles = (c: number) => (c / 100).toFixed(2);

/** CSV para el contador: montos en soles con punto decimal, una fila por día y una de totales. */
export function settlementCsv(report: ReturnType<typeof buildSettlementReport>): string {
  const head = 'fecha,cobros,bruto,comision_sin_igv,igv,neto,liquidado,por_liquidar,atrasados';
  const line = (label: string, d: Omit<SettlementDay, 'day'>) =>
    [label, d.count, soles(d.gross_cents), soles(d.fee_base_cents), soles(d.igv_cents), soles(d.net_cents), soles(d.settled_cents), soles(d.pending_cents), d.overdue_count].join(',');
  return [head, ...report.by_day.map((d) => line(d.day, d)), line('TOTAL', report.totals)].join('\n') + '\n';
}
