// Notificaciones del comercio: preferencias push, "no leídas" de la campana
// del Home y recordatorio del próximo taller.
import { db } from '../db/database.js';

export interface FeedItem {
  id: string;
  kind: 'INSTALLMENT_DUE' | 'INSTALLMENT_OVERDUE' | 'INSTALLMENT_PAID' | 'PURCHASE_ISSUED';
  title: string;
  body: string;
  at: string; // ISO
  unread: boolean;
}

const DAY_MS = 86_400_000;
/** Las columnas de fecha son texto UTC ('YYYY-MM-DD HH:MM:SS' o ISO): se leen siempre como UTC, nunca como hora local del servidor. */
function utc(text: string): Date {
  const t = String(text).trim().replace(' ', 'T');
  return new Date(/Z$|[+-]\d\d:?\d\d$|^\d{4}-\d\d-\d\d$/.test(t) ? t : `${t}Z`);
}
const soles = (cents: number) => `S/ ${(cents / 100).toFixed(2)}`;

/**
 * Bandeja derivada de datos reales (cuotas y compras a crédito): no se inventan avisos.
 * "No leído" = ocurrió después de la última vez que abrió la campana.
 */
export async function notificationFeed(merchantId: string, now = new Date()): Promise<FeedItem[]> {
  const p = await prefs(merchantId);
  const seenAt = p.last_seen_at ? utc(p.last_seen_at).getTime() : 0;
  const rows = await db.prepare(`
    SELECT i.id, i.number, i.amount_cents, i.due_date, i.status, i.paid_at, cp.installments_count
    FROM installments i JOIN credit_purchases cp ON cp.id = i.purchase_id
    WHERE cp.merchant_id = ?
  `).all(merchantId) as any[];
  const purchases = await db.prepare(
    'SELECT id, total_cents, issued_at FROM credit_purchases WHERE merchant_id = ? ORDER BY issued_at DESC LIMIT 10'
  ).all(merchantId) as any[];

  const nowMs = now.getTime();
  const items: FeedItem[] = [];
  const push = (it: Omit<FeedItem, 'unread' | 'at'>, at: Date) => {
    if (Number.isNaN(at.getTime())) return;
    items.push({ ...it, at: at.toISOString(), unread: at.getTime() > seenAt });
  };

  for (const r of rows) {
    const due = utc(r.due_date);
    const label = `Cuota ${r.number} de ${r.installments_count}`;
    if (r.status === 'PAID') {
      const paid = r.paid_at ? utc(r.paid_at) : null;
      if (paid && nowMs - paid.getTime() <= 30 * DAY_MS) {
        push({ id: `paid:${r.id}`, kind: 'INSTALLMENT_PAID', title: 'Pago registrado', body: `${label} · ${soles(r.amount_cents)}` }, paid);
      }
    } else if (due.getTime() < nowMs) {
      push({ id: `overdue:${r.id}`, kind: 'INSTALLMENT_OVERDUE', title: 'Cuota vencida', body: `${label} · ${soles(r.amount_cents)}. Págala para cuidar tu score.` }, due);
    } else if (due.getTime() - nowMs <= 3 * DAY_MS) {
      push({ id: `due:${r.id}`, kind: 'INSTALLMENT_DUE', title: 'Tu cuota vence pronto', body: `${label} · ${soles(r.amount_cents)}` }, new Date(due.getTime() - 3 * DAY_MS));
    }
  }
  for (const c of purchases) {
    if (nowMs - utc(c.issued_at).getTime() <= 30 * DAY_MS) {
      push({ id: `purchase:${c.id}`, kind: 'PURCHASE_ISSUED', title: 'Compra a crédito registrada', body: `Total ${soles(c.total_cents)}` }, utc(c.issued_at));
    }
  }
  return items.sort((a, b) => b.at.localeCompare(a.at)).slice(0, 30);
}

/** Próximo taller: mañana a las 19:00 hora de Lima (UTC-5, sin horario de verano). */
export function nextWorkshop(now = new Date()) {
  const LIMA_OFFSET_H = -5;
  const lima = new Date(now.getTime() + LIMA_OFFSET_H * 3600_000);
  const startsUtc = Date.UTC(lima.getUTCFullYear(), lima.getUTCMonth(), lima.getUTCDate() + 1, 19 - LIMA_OFFSET_H);
  return {
    id: 'wk_sunat_formalizacion',
    title: 'Mentorías y Formalización: Cómo declarar tus ingresos ante SUNAT sin enredos',
    speaker: 'Especialista Contable B2B',
    channel: 'Vía Zoom',
    seats_note: 'Cupos limitados',
    starts_at: new Date(startsUtc).toISOString(),
    free_for_clients: true
  };
}

type PrefRow = { push_enabled: number; last_seen_at: string | null };

async function prefs(merchantId: string): Promise<PrefRow> {
  return (
    (await db.prepare('SELECT push_enabled, last_seen_at FROM notification_preferences WHERE merchant_id = ?')
      .get(merchantId) as PrefRow | undefined) ?? { push_enabled: 1, last_seen_at: null }
  );
}

export async function unreadCount(merchantId: string): Promise<number> {
  return (await notificationFeed(merchantId)).filter((i) => i.unread).length;
}

export async function getNotificationState(merchantId: string) {
  const p = await prefs(merchantId);
  const workshop = nextWorkshop();
  const reminder = await db
    .prepare('SELECT 1 FROM workshop_reminders WHERE merchant_id = ? AND workshop_id = ?')
    .get(merchantId, workshop.id);
  return {
    push_enabled: p.push_enabled === 1,
    unread_count: await unreadCount(merchantId),
    workshop: { ...workshop, reminder_set: !!reminder }
  };
}

export async function markSeen(merchantId: string) {
  await db.prepare(`
    INSERT INTO notification_preferences (merchant_id, last_seen_at)
    VALUES (?, utc_now_text())
    ON CONFLICT(merchant_id) DO UPDATE SET last_seen_at = utc_now_text()
  `).run(merchantId);
}

export type PreferencesInput = { push_enabled: boolean; workshop_reminder: boolean };

/** Valida el cuerpo del PUT; devuelve un mensaje de error o los valores. */
export function parsePreferences(body: any): PreferencesInput | string {
  if (!body || typeof body !== 'object') return 'Cuerpo JSON requerido.';
  const { push_enabled, workshop_reminder } = body;
  if (typeof push_enabled !== 'boolean') return 'push_enabled debe ser booleano.';
  if (typeof workshop_reminder !== 'boolean') return 'workshop_reminder debe ser booleano.';
  return { push_enabled, workshop_reminder };
}

export async function savePreferences(merchantId: string, input: PreferencesInput) {
  const workshopId = nextWorkshop().id;
  await db.transaction(async () => {
    await db.prepare(`
      INSERT INTO notification_preferences (merchant_id, push_enabled, last_seen_at, updated_at)
      VALUES (?, ?, utc_now_text(), utc_now_text())
      ON CONFLICT(merchant_id) DO UPDATE SET
        push_enabled = excluded.push_enabled,
        last_seen_at = COALESCE(notification_preferences.last_seen_at, excluded.last_seen_at),
        updated_at = excluded.updated_at
    `).run(merchantId, input.push_enabled ? 1 : 0);
    if (input.workshop_reminder) {
      await db.prepare('INSERT INTO workshop_reminders (merchant_id, workshop_id) VALUES (?, ?) ON CONFLICT DO NOTHING')
        .run(merchantId, workshopId);
    } else {
      await db.prepare('DELETE FROM workshop_reminders WHERE merchant_id = ? AND workshop_id = ?')
        .run(merchantId, workshopId);
    }
  })();
  return getNotificationState(merchantId);
}
