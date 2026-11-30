// Bandeja de avisos del Proveedor, derivada de sus pedidos reales (compras a crédito hechas en su negocio).
// No se inventan avisos: si no hay pedidos, la bandeja está vacía.
import { db } from '../db/database.js';

export interface ProviderFeedItem {
  id: string;
  kind: 'NEW_ORDER' | 'ORDER_SETTLED';
  title: string;
  body: string;
  at: string; // ISO
  unread: boolean;
}

const DAY_MS = 86_400_000;
/** Las columnas de fecha son texto UTC: se leen siempre como UTC. */
function utc(text: string): Date {
  const t = String(text).trim().replace(' ', 'T');
  return new Date(/Z$|[+-]\d\d:?\d\d$|^\d{4}-\d\d-\d\d$/.test(t) ? t : `${t}Z`);
}
const soles = (cents: number) => `S/ ${(cents / 100).toFixed(2)}`;

export async function providerFeed(providerId: string, now = new Date()): Promise<ProviderFeedItem[]> {
  const me = (await db.prepare('SELECT notifications_seen_at FROM provider_profiles WHERE id = ?').get(providerId)) as { notifications_seen_at: string | null } | undefined;
  const seenAt = me?.notifications_seen_at ? utc(me.notifications_seen_at).getTime() : 0;
  const rows = (await db.prepare(`
    SELECT cp.id, cp.total_cents, cp.installments_count, cp.issued_at, cp.settled_at, mp.business_name
    FROM credit_purchases cp LEFT JOIN merchant_profiles mp ON mp.id = cp.merchant_id
    WHERE cp.provider_id = ?
    ORDER BY cp.issued_at DESC LIMIT 50
  `).all(providerId)) as any[];

  const nowMs = now.getTime();
  const items: ProviderFeedItem[] = [];
  const push = (it: Omit<ProviderFeedItem, 'unread' | 'at'>, at: Date) => {
    if (Number.isNaN(at.getTime()) || nowMs - at.getTime() > 30 * DAY_MS) return;
    items.push({ ...it, at: at.toISOString(), unread: at.getTime() > seenAt });
  };
  for (const r of rows) {
    const customer = r.business_name || 'Un comercio';
    push({ id: `order:${r.id}`, kind: 'NEW_ORDER', title: 'Nuevo pedido con crédito', body: `${customer} · ${soles(r.total_cents)} en ${r.installments_count} cuotas` }, utc(r.issued_at));
    if (r.settled_at) {
      push({ id: `settled:${r.id}`, kind: 'ORDER_SETTLED', title: 'Compra saldada', body: `${customer} terminó de pagar su compra de ${soles(r.total_cents)}` }, utc(r.settled_at));
    }
  }
  return items.sort((a, b) => b.at.localeCompare(a.at)).slice(0, 30);
}

export async function markProviderSeen(providerId: string): Promise<void> {
  await db.prepare('UPDATE provider_profiles SET notifications_seen_at = utc_now_text() WHERE id = ?').run(providerId);
}
