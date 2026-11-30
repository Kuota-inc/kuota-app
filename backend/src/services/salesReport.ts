// Reporte de ventas por rango de días de Lima. El servidor calcula todo; el cliente solo lo muestra y lo comparte.
export const MAX_REPORT_DAYS = 93;

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const toUtcText = (d: Date) => d.toISOString().slice(0, 19).replace('T', ' ');

/** Días de Lima (UTC-5, sin horario de verano) → intervalo [start, end) en el texto UTC de la base. */
export function limaRangeToUtc(from: unknown, to: unknown): { start: string; end: string; days: number; from: string; to: string } | { error: string } {
  if (typeof from !== 'string' || typeof to !== 'string' || !DAY_RE.test(from) || !DAY_RE.test(to)) {
    return { error: 'Indica las fechas como AAAA-MM-DD.' };
  }
  const [fy, fm, fd] = from.split('-').map(Number);
  const [ty, tm, td] = to.split('-').map(Number);
  const a = new Date(Date.UTC(fy, fm - 1, fd, 5));
  const b = new Date(Date.UTC(ty, tm - 1, td + 1, 5));
  // Fechas imposibles (30 de febrero) no se "corrigen" en silencio.
  if (a.getUTCMonth() !== fm - 1 || a.getUTCDate() !== fd || new Date(Date.UTC(ty, tm - 1, td, 5)).getUTCDate() !== td) {
    return { error: 'Esa fecha no existe.' };
  }
  const days = Math.round((b.getTime() - a.getTime()) / 86_400_000);
  if (days < 1) return { error: 'La fecha de inicio debe ser anterior o igual a la final.' };
  if (days > MAX_REPORT_DAYS) return { error: `El reporte admite hasta ${MAX_REPORT_DAYS} días.` };
  return { start: toUtcText(a), end: toUtcText(b), days, from, to };
}
