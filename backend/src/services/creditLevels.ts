// Motor de niveles de la línea aKuotas!: una compra pagada a tiempo suma a la racha; al llegar a
// `promote_after_on_time` compras seguidas sube un nivel (con el cupo y la inicial de ese nivel);
// una compra con cualquier cuota atrasada baja un nivel y reinicia la racha. La tabla `credit_levels`
// es la única fuente de las reglas (inicial, cupo y compras para subir).
import { db } from '../db/database.js';

export type LevelChange = 'PROMOTED' | 'DEMOTED' | 'NONE';

export interface LevelDecisionInput {
  level: number;
  consecutive: number;
  promoteAfter: number;
  maxLevel: number;
  late: boolean;
}

/** Regla pura: devuelve el nivel y la racha que quedan tras cerrar una compra. */
export function decideLevelChange(i: LevelDecisionInput): { level: number; consecutive: number; change: LevelChange } {
  if (i.late) {
    const level = Math.max(1, i.level - 1);
    return { level, consecutive: 0, change: level < i.level ? 'DEMOTED' : 'NONE' };
  }
  const consecutive = i.consecutive + 1;
  if (consecutive >= i.promoteAfter && i.level < i.maxLevel) return { level: i.level + 1, consecutive: 0, change: 'PROMOTED' };
  return { level: i.level, consecutive, change: 'NONE' };
}

/** Días de atraso entre el vencimiento y el día de pago (ambos AAAA-MM-DD); 0 si pagó a tiempo. */
export function lateDaysOf(dueDate: string, paidDay: string): number {
  const ms = Date.parse(`${paidDay.slice(0, 10)}T00:00:00Z`) - Date.parse(`${dueDate.slice(0, 10)}T00:00:00Z`);
  return Number.isFinite(ms) ? Math.max(0, Math.round(ms / 86_400_000)) : 0;
}

/** Cierra una compra ya liquidada: aplica promoción o descenso a su línea. Se llama dentro de la transacción del pago. */
export async function applyPurchaseOutcome(lineId: string, purchaseId: string) {
  const line = (await db.prepare('SELECT level, consecutive_on_time FROM credit_lines WHERE id = ?').get(lineId)) as
    | { level: number | null; consecutive_on_time: number | null }
    | undefined;
  if (!line) return { level: 1, consecutive: 0, change: 'NONE' as LevelChange };
  const current = Number(line.level ?? 1);
  const row = (await db.prepare('SELECT promote_after_on_time FROM credit_levels WHERE level = ?').get(current)) as { promote_after_on_time: number | null } | undefined;
  const max = (await db.prepare('SELECT MAX(level) AS m FROM credit_levels').get()) as { m: number | null };
  const lateRow = (await db.prepare('SELECT COUNT(*) AS n FROM installments WHERE purchase_id = ? AND late_days > 0').get(purchaseId)) as { n: number };
  const next = decideLevelChange({
    level: current,
    consecutive: Number(line.consecutive_on_time ?? 0),
    promoteAfter: Number(row?.promote_after_on_time ?? 3) || 3,
    maxLevel: Number(max?.m ?? 6),
    late: Number(lateRow.n) > 0
  });
  if (next.change === 'NONE') {
    await db.prepare('UPDATE credit_lines SET consecutive_on_time = ?, updated_at = utc_now_text() WHERE id = ?').run(next.consecutive, lineId);
  } else {
    const target = (await db.prepare('SELECT max_line_cents FROM credit_levels WHERE level = ?').get(next.level)) as { max_line_cents: number } | undefined;
    await db
      .prepare('UPDATE credit_lines SET level = ?, total_limit_cents = COALESCE(?, total_limit_cents), consecutive_on_time = ?, updated_at = utc_now_text() WHERE id = ?')
      .run(next.level, target?.max_line_cents ?? null, next.consecutive, lineId);
  }
  return next;
}
