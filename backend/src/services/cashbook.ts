// Cuaderno digital: categorías y validación de egresos. El servidor decide qué se acepta.
import { MAX_PRICE_CENTS } from './productCatalog.js';

export const EXPENSE_CATEGORIES = {
  MERCADERIA: 'Mercadería',
  SERVICIOS: 'Servicios (luz, agua, internet)',
  ALQUILER: 'Alquiler',
  TRANSPORTE: 'Transporte',
  SUELDOS: 'Sueldos',
  OTROS: 'Otros'
} as const;
export type ExpenseCategory = keyof typeof EXPENSE_CATEGORIES;
export const MAX_BACKDATE_DAYS = 93;

export interface ExpenseInput { amount_cents: number; category: ExpenseCategory; concept: string | null; occurred_at: string | null }

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const utcText = (d: Date) => d.toISOString().slice(0, 19).replace('T', ' ');

/** Valida el cuerpo de un egreso. `occurred_on` es un día de Lima; se guarda a las 12:00 de Lima (17:00 UTC). */
export function parseExpense(body: any, now = new Date()): { ok: true; value: ExpenseInput } | { ok: false; code: string; message: string } {
  const { amount_cents, category, concept, occurred_on } = body ?? {};
  if (!Number.isInteger(amount_cents) || amount_cents <= 0 || amount_cents > MAX_PRICE_CENTS) {
    return { ok: false, code: 'EXPENSE_AMOUNT_INVALID', message: 'Ingresa un monto mayor a S/ 0.' };
  }
  if (typeof category !== 'string' || !(category in EXPENSE_CATEGORIES)) {
    return { ok: false, code: 'EXPENSE_CATEGORY_INVALID', message: 'Elige una categoría.' };
  }
  let occurred: string | null = null;
  if (occurred_on !== undefined && occurred_on !== null) {
    if (typeof occurred_on !== 'string' || !DAY_RE.test(occurred_on)) {
      return { ok: false, code: 'EXPENSE_DATE_INVALID', message: 'La fecha debe ser AAAA-MM-DD.' };
    }
    const [y, m, d] = occurred_on.split('-').map(Number);
    const at = new Date(Date.UTC(y, m - 1, d, 17));
    if (at.getUTCMonth() !== m - 1 || at.getUTCDate() !== d) return { ok: false, code: 'EXPENSE_DATE_INVALID', message: 'Esa fecha no existe.' };
    // El día de Lima no puede ser futuro ni muy antiguo.
    const todayLima = new Date(now.getTime() - 5 * 3_600_000).toISOString().slice(0, 10);
    if (occurred_on > todayLima) return { ok: false, code: 'EXPENSE_DATE_INVALID', message: 'No puedes registrar un gasto con fecha futura.' };
    if (now.getTime() - at.getTime() > MAX_BACKDATE_DAYS * 86_400_000) {
      return { ok: false, code: 'EXPENSE_DATE_INVALID', message: `Solo puedes registrar gastos de los últimos ${MAX_BACKDATE_DAYS} días.` };
    }
    occurred = utcText(at);
  }
  const text = typeof concept === 'string' ? concept.trim().slice(0, 120) : '';
  return { ok: true, value: { amount_cents, category: category as ExpenseCategory, concept: text || null, occurred_at: occurred } };
}
