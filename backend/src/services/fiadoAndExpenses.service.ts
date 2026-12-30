// Cuaderno de Fiado / Cuentas por Cobrar + Registro de Gastos Diarios (Kuota App v3.9).
import { db } from '../db/database.js';
import { randomId } from '../security/crypto.js';
import { formatSoles, limaDate, nowIso } from '../security/time.js';
import { sendMerchantWhatsAppText } from './agentMessaging.service.js';
import { emitMerchantPayment } from './paymentEventsBus.js';

export const EXPENSE_CATEGORIES = ['MERCADERIA', 'PROVEEDOR', 'SERVICIOS', 'PERSONAL', 'ALQUILER', 'OTROS'] as const;
export type ExpenseCategory = (typeof EXPENSE_CATEGORIES)[number];

export const EXPENSE_CHANNELS = ['CASH', 'YAPE', 'PLIN', 'BANK'] as const;
export type ExpenseChannel = (typeof EXPENSE_CHANNELS)[number];

function cleanPeruPhone9(raw: unknown): string {
  return String(raw ?? '')
    .replace(/\D/g, '')
    .replace(/^51(?=\d{9}$)/, '');
}

function limaRangeIso(dateStr: string, daysBack = 0): { startIso: string; endIso: string } {
  const safe = /^\d{4}-\d{2}-\d{2}$/.test(dateStr) ? dateStr : limaDate();
  const [y, m, d] = safe.split('-').map(Number);
  const endMs = Date.UTC(y, m - 1, d + 1, 5, 0, 0);
  const startMs = Date.UTC(y, m - 1, d - daysBack, 5, 0, 0);
  return {
    startIso: new Date(startMs).toISOString(),
    endIso: new Date(endMs).toISOString()
  };
}

// ── 1. Cuaderno de Fiado / Cuentas por Cobrar ─────────────────────────────────────────────

export async function listReceivables(merchantId: string, filter: 'open' | 'paid' | 'all' = 'open') {
  const today = limaDate();
  const whereStatus =
    filter === 'open'
      ? "AND status IN ('OPEN', 'PARTIAL')"
      : filter === 'paid'
        ? "AND status = 'PAID'"
        : "AND status <> 'CANCELLED'";

  const rows = (await db
    .prepare(
      `SELECT id, customer_name, customer_phone, concept, total_cents, paid_cents, status, due_date, last_reminded_at, created_at, updated_at
       FROM merchant_receivables
       WHERE merchant_id = ? ${whereStatus}
       ORDER BY
         CASE WHEN status IN ('OPEN', 'PARTIAL') THEN 0 ELSE 1 END,
         COALESCE(due_date, '9999-12-31') ASC,
         created_at DESC
       LIMIT 100`
    )
    .all(merchantId)) as Array<Record<string, any>>;

  const allOpen = (await db
    .prepare(
      `SELECT total_cents, paid_cents, due_date
       FROM merchant_receivables
       WHERE merchant_id = ? AND status IN ('OPEN', 'PARTIAL')`
    )
    .all(merchantId)) as Array<{ total_cents: number; paid_cents: number; due_date: string | null }>;

  let totalPendingCents = 0;
  let overdueCount = 0;
  for (const r of allOpen) {
    const rem = Math.max(0, Number(r.total_cents || 0) - Number(r.paid_cents || 0));
    totalPendingCents += rem;
    if (r.due_date && r.due_date < today && rem > 0) overdueCount += 1;
  }

  const items = rows.map((r) => {
    const total = Math.max(0, Number(r.total_cents || 0));
    const paid = Math.max(0, Number(r.paid_cents || 0));
    const remaining = Math.max(0, total - paid);
    const isOverdue = Boolean(r.due_date && r.due_date < today && remaining > 0 && r.status !== 'PAID');
    return {
      id: r.id,
      customer_name: r.customer_name,
      customer_phone: r.customer_phone || null,
      concept: r.concept,
      total_cents: total,
      paid_cents: paid,
      remaining_cents: remaining,
      status: r.status,
      due_date: r.due_date || null,
      is_overdue: isOverdue,
      last_reminded_at: r.last_reminded_at || null,
      created_at: r.created_at,
      updated_at: r.updated_at
    };
  });

  return {
    summary: {
      open_count: allOpen.length,
      total_pending_cents: totalPendingCents,
      overdue_count: overdueCount
    },
    items
  };
}

export async function createReceivable(
  merchantId: string,
  input: {
    customer_name: string;
    customer_phone?: string;
    concept?: string;
    total_cents: number;
    due_date?: string;
  }
) {
  const name = String(input.customer_name || '').trim().slice(0, 80);
  if (name.length < 2) throw Object.assign(new Error('Ingresa el nombre del cliente.'), { status: 422, code: 'CUSTOMER_NAME_REQUIRED' });
  const totalCents = Math.round(Number(input.total_cents || 0));
  if (!Number.isFinite(totalCents) || totalCents < 100 || totalCents > 50_000_000) {
    throw Object.assign(new Error('Ingresa un monto válido (mínimo S/ 1.00).'), { status: 422, code: 'AMOUNT_INVALID' });
  }
  const phone9 = cleanPeruPhone9(input.customer_phone);
  const customerPhone = phone9.length === 9 ? `+51${phone9}` : null;
  const concept = String(input.concept || '').trim().slice(0, 120) || 'Fiado en tienda';
  const dueDate =
    typeof input.due_date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(input.due_date.trim()) ? input.due_date.trim() : null;

  const id = randomId('fia');
  const now = nowIso();

  await db
    .prepare(
      `INSERT INTO merchant_receivables
         (id, merchant_id, customer_name, customer_phone, concept, total_cents, paid_cents, status, due_date, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 0, 'OPEN', ?, ?, ?)`
    )
    .run(id, merchantId, name, customerPhone, concept, totalCents, dueDate, now, now);

  return {
    id,
    customer_name: name,
    customer_phone: customerPhone,
    concept,
    total_cents: totalCents,
    paid_cents: 0,
    remaining_cents: totalCents,
    status: 'OPEN',
    due_date: dueDate,
    is_overdue: Boolean(dueDate && dueDate < limaDate()),
    created_at: now
  };
}

export async function recordReceivablePayment(
  merchantId: string,
  receivableId: string,
  input: { amount_cents?: number; channel?: string; note?: string }
) {
  const row = (await db
    .prepare('SELECT * FROM merchant_receivables WHERE id = ? AND merchant_id = ?')
    .get(receivableId, merchantId)) as Record<string, any> | undefined;
  if (!row || row.status === 'CANCELLED') {
    throw Object.assign(new Error('Cuenta por cobrar no encontrada.'), { status: 404, code: 'RECEIVABLE_NOT_FOUND' });
  }

  const remaining = Math.max(0, Number(row.total_cents || 0) - Number(row.paid_cents || 0));
  if (remaining <= 0 || row.status === 'PAID') {
    throw Object.assign(new Error('Esta cuenta ya fue cancelada por completo.'), { status: 409, code: 'RECEIVABLE_ALREADY_PAID' });
  }

  const requested = input.amount_cents !== undefined ? Math.round(Number(input.amount_cents)) : remaining;
  if (!Number.isFinite(requested) || requested <= 0) {
    throw Object.assign(new Error('Ingresa un monto de abono válido.'), { status: 422, code: 'AMOUNT_INVALID' });
  }
  const applied = Math.min(requested, remaining);
  const newPaid = Number(row.paid_cents || 0) + applied;
  const newStatus = newPaid >= Number(row.total_cents || 0) ? 'PAID' : 'PARTIAL';

  const rawChannel = String(input.channel || 'YAPE').toUpperCase();
  const channel = ['YAPE', 'PLIN', 'CASH', 'BANK'].includes(rawChannel) ? rawChannel : 'YAPE';
  const saleSource = channel === 'CASH' ? 'MANUAL' : channel;
  const note = typeof input.note === 'string' ? input.note.trim().slice(0, 120) : null;

  const payId = randomId('fpay');
  const saleId = randomId('sale');
  const now = nowIso();
  const concept = `Abono fiado · ${row.customer_name}`;

  await db.tx(async () => {
    await db
      .prepare('UPDATE merchant_receivables SET paid_cents = ?, status = ?, updated_at = ? WHERE id = ? AND merchant_id = ?')
      .run(newPaid, newStatus, now, receivableId, merchantId);

    await db
      .prepare(
        `INSERT INTO sales (id, merchant_id, source, amount_cents, concept, payer_name, channel_type, status, verified, occurred_at)
         VALUES (?, ?, ?, ?, ?, ?, 'PHYSICAL', 'VALIDATED', 1, ?)`
      )
      .run(saleId, merchantId, saleSource, applied, concept, row.customer_name, now);

    await db
      .prepare(
        `INSERT INTO merchant_receivable_payments (id, receivable_id, merchant_id, amount_cents, channel, note, sale_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(payId, receivableId, merchantId, applied, channel, note, saleId, now);
  });

  emitMerchantPayment(merchantId, {
    id: saleId,
    amount_cents: applied,
    source: saleSource,
    payer_name: row.customer_name,
    concept,
    operation_ref: null,
    security_code: null,
    occurred_at: now
  });

  return {
    payment_id: payId,
    sale_id: saleId,
    applied_cents: applied,
    paid_cents: newPaid,
    remaining_cents: Math.max(0, Number(row.total_cents || 0) - newPaid),
    status: newStatus
  };
}

export async function sendReceivableReminder(merchantId: string, receivableId: string) {
  const row = (await db
    .prepare('SELECT * FROM merchant_receivables WHERE id = ? AND merchant_id = ?')
    .get(receivableId, merchantId)) as Record<string, any> | undefined;
  if (!row || row.status === 'CANCELLED') {
    throw Object.assign(new Error('Cuenta por cobrar no encontrada.'), { status: 404, code: 'RECEIVABLE_NOT_FOUND' });
  }
  const remaining = Math.max(0, Number(row.total_cents || 0) - Number(row.paid_cents || 0));
  if (remaining <= 0) {
    throw Object.assign(new Error('Esta cuenta ya está pagada.'), { status: 409, code: 'RECEIVABLE_ALREADY_PAID' });
  }

  const merchant = (await db
    .prepare('SELECT business_name FROM merchant_profiles WHERE id = ?')
    .get(merchantId)) as { business_name?: string } | undefined;
  const biz = merchant?.business_name || 'nuestro negocio';
  const dueNote = row.due_date ? ` (fecha acordada: ${row.due_date})` : '';
  const text = `Hola ${row.customer_name} 👋 Te saluda *${biz}*. Te recordamos amablemente tu saldo pendiente de *${formatSoles(remaining)}* por "${row.concept}"${dueNote}. Puedes cancelarlo por Yape, Plin o en tienda cuando gustes. ¡Muchas gracias!`;

  const phone9 = cleanPeruPhone9(row.customer_phone);
  const whatsappUrl =
    phone9.length === 9
      ? `https://wa.me/51${phone9}?text=${encodeURIComponent(text)}`
      : `https://wa.me/?text=${encodeURIComponent(text)}`;

  let delivered = false;
  if (phone9.length === 9 && process.env.NODE_ENV !== 'test') {
    const agCfg = (await db
      .prepare(
        `SELECT wa_provider, meta_phone_number_id, meta_access_token_enc
         FROM agent_configs WHERE merchant_id = ?`
      )
      .get(merchantId)) as Record<string, any> | undefined;
    const sent = await sendMerchantWhatsAppText(agCfg, `+51${phone9}`, text).catch(() => null);
    delivered = Boolean(sent?.delivered);
  }

  const now = nowIso();
  await db
    .prepare('UPDATE merchant_receivables SET last_reminded_at = ?, updated_at = ? WHERE id = ? AND merchant_id = ?')
    .run(now, now, receivableId, merchantId);

  return {
    delivered,
    reminded_at: now,
    whatsapp_text: text,
    whatsapp_url: whatsappUrl
  };
}

export async function cancelReceivable(merchantId: string, receivableId: string) {
  await db
    .prepare("UPDATE merchant_receivables SET status = 'CANCELLED', updated_at = ? WHERE id = ? AND merchant_id = ?")
    .run(nowIso(), receivableId, merchantId);
  return { cancelled: true };
}

// ── 2. Registro de Gastos Diarios ─────────────────────────────────────────────────────────

const MAX_EXPENSE_CENTS = 999_999_999; // S/ 9,999,999.99

function sanitizeExpenseTags(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const cleaned = item.trim().replace(/\s+/g, ' ').slice(0, 24);
    if (!cleaned) continue;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(cleaned);
    if (out.length >= 5) break;
  }
  return out;
}

function parseStoredTags(raw: unknown): string[] {
  if (Array.isArray(raw)) return sanitizeExpenseTags(raw);
  if (typeof raw !== 'string' || !raw.trim()) return [];
  try {
    return sanitizeExpenseTags(JSON.parse(raw));
  } catch {
    return [];
  }
}

function normalizeExpenseOccurredAt(raw: unknown, fallbackIso: string): string {
  if (typeof raw !== 'string' || !raw.trim()) return fallbackIso;
  const trimmed = raw.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    const [y, m, d] = trimmed.split('-').map(Number);
    const dt = new Date(Date.UTC(y, m - 1, d, 17, 0, 0));
    if (!Number.isNaN(dt.getTime())) return dt.toISOString();
    return fallbackIso;
  }
  const ms = Date.parse(trimmed);
  if (Number.isNaN(ms)) return fallbackIso;
  return new Date(ms).toISOString();
}

export async function listExpenses(
  merchantId: string,
  opts?: { date?: string; period?: 'today' | 'week' | 'month' }
) {
  const period = opts?.period || 'today';
  const baseDate = opts?.date && /^\d{4}-\d{2}-\d{2}$/.test(opts.date) ? opts.date : limaDate();
  const daysBack = period === 'month' ? 29 : period === 'week' ? 6 : 0;
  const { startIso, endIso } = limaRangeIso(baseDate, daysBack);

  const rows = (await db
    .prepare(
      `SELECT id, category, description, amount_cents, channel, tags_json, note, occurred_at, created_at
       FROM merchant_expenses
       WHERE merchant_id = ? AND occurred_at >= ? AND occurred_at < ?
       ORDER BY occurred_at DESC
       LIMIT 100`
    )
    .all(merchantId, startIso, endIso)) as Array<{
    id: string;
    category: string;
    description: string;
    amount_cents: number;
    channel: string;
    tags_json?: string | null;
    note?: string | null;
    occurred_at: string;
    created_at: string;
  }>;

  let totalCents = 0;
  const byCategory: Record<string, number> = {};
  const items = rows.map((it) => {
    const c = Math.max(0, Number(it.amount_cents || 0));
    totalCents += c;
    byCategory[it.category] = (byCategory[it.category] || 0) + c;
    return {
      id: it.id,
      category: it.category,
      description: it.description,
      amount_cents: c,
      channel: it.channel,
      tags: parseStoredTags(it.tags_json),
      note: typeof it.note === 'string' && it.note.trim() ? it.note.trim() : null,
      occurred_at: it.occurred_at,
      created_at: it.created_at
    };
  });

  return {
    period,
    date: baseDate,
    total_cents: totalCents,
    count: items.length,
    by_category: byCategory,
    items
  };
}

export async function createExpense(
  merchantId: string,
  input: {
    category?: string;
    description: string;
    amount_cents: number;
    channel?: string;
    occurred_at?: string;
    tags?: unknown;
    note?: unknown;
  }
) {
  const desc = String(input.description || '').trim().slice(0, 140);
  if (desc.length < 2) {
    throw Object.assign(new Error('Describe brevemente el gasto (ej. Panadero, Luz, Mercadería).'), {
      status: 422,
      code: 'DESCRIPTION_REQUIRED'
    });
  }
  const amountCents = Math.round(Number(input.amount_cents || 0));
  if (!Number.isFinite(amountCents) || amountCents < 10 || amountCents > MAX_EXPENSE_CENTS) {
    throw Object.assign(new Error('Ingresa un monto de gasto válido (entre S/ 0.10 y S/ 9,999,999.99).'), {
      status: 422,
      code: 'AMOUNT_INVALID'
    });
  }
  const rawCat = String(input.category || 'MERCADERIA').toUpperCase();
  const category: ExpenseCategory = (EXPENSE_CATEGORIES as readonly string[]).includes(rawCat)
    ? (rawCat as ExpenseCategory)
    : 'OTROS';
  const rawCh = String(input.channel || 'CASH').toUpperCase();
  const channel: ExpenseChannel = (EXPENSE_CHANNELS as readonly string[]).includes(rawCh)
    ? (rawCh as ExpenseChannel)
    : 'CASH';
  const tags = sanitizeExpenseTags(input.tags);
  const noteRaw = typeof input.note === 'string' ? input.note.trim().slice(0, 200) : '';
  const note = noteRaw.length > 0 ? noteRaw : null;
  const now = nowIso();
  const occurredAt = normalizeExpenseOccurredAt(input.occurred_at, now);

  const id = randomId('exp');
  await db
    .prepare(
      `INSERT INTO merchant_expenses (id, merchant_id, category, description, amount_cents, channel, tags_json, note, occurred_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(id, merchantId, category, desc, amountCents, channel, JSON.stringify(tags), note, occurredAt, now);

  return {
    id,
    category,
    description: desc,
    amount_cents: amountCents,
    channel,
    tags,
    note,
    occurred_at: occurredAt,
    created_at: now
  };
}

export async function deleteExpense(merchantId: string, expenseId: string) {
  await db.prepare('DELETE FROM merchant_expenses WHERE id = ? AND merchant_id = ?').run(expenseId, merchantId);
  return { deleted: true };
}
