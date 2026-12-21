// Cierre de Caja Diario automático (Kuota App v3.6):
//   - Calcula total del día en hora de Lima (America/Lima), desglose por canal (Yape, Plin, POS, Agente, Tienda, Banco),
//     ticket promedio, producto/concepto más vendido, variación vs. ayer y abono pendiente 48 h.
//   - Envía resumen nocturno automático (default 21:00 Lima) como notificación emergente/push + WhatsApp del comercio.
import { db } from '../db/database.js';
import { formatSoles, limaDate, limaHour, nowIso } from '../security/time.js';
import { createMerchantNotification } from './pushNotification.service.js';
import { sendMerchantWhatsAppText } from '../routes/agent.routes.js';
import { getLowStockProducts } from './merchantErp.service.js';

export interface DailyCloseSettings {
  enabled: boolean;
  close_hour: number;
  send_whatsapp: boolean;
  last_sent_date: string | null;
}

export interface DailyCloseReport {
  date: string;
  business_name: string;
  total_cents: number;
  expenses_cents: number;
  expenses_count: number;
  net_profit_cents: number;
  count: number;
  avg_ticket_cents: number;
  yesterday_cents: number;
  delta_pct: number | null;
  pending_48h_cents: number;
  is_formal: boolean;
  channels: {
    yape: { cents: number; count: number };
    plin: { cents: number; count: number };
    pos: { cents: number; count: number };
    agent: { cents: number; count: number };
    store: { cents: number; count: number };
    bank: { cents: number; count: number };
  };
  top_concept: { label: string; count: number; cents: number } | null;
  low_stock_count: number;
  low_stock_items: Array<{ id: string; name: string; stock: number }>;
  whatsapp_text: string;
  whatsapp_url: string;
  settings: DailyCloseSettings;
}

function limaRangeForDate(dateStr: string): { startIso: string; endIso: string; prevStartIso: string } {
  const safe = /^\d{4}-\d{2}-\d{2}$/.test(dateStr) ? dateStr : limaDate();
  const [y, m, d] = safe.split('-').map(Number);
  // Lima es UTC-5 todo el año: 00:00 Lima = 05:00 UTC del mismo día.
  const startMs = Date.UTC(y, m - 1, d, 5, 0, 0);
  const endMs = startMs + 24 * 3600_000;
  const prevStartMs = startMs - 24 * 3600_000;
  return {
    startIso: new Date(startMs).toISOString(),
    endIso: new Date(endMs).toISOString(),
    prevStartIso: new Date(prevStartMs).toISOString()
  };
}

export async function getDailyCloseSettings(merchantId: string): Promise<DailyCloseSettings> {
  const row = (await db
    .prepare('SELECT enabled, close_hour, send_whatsapp, last_sent_date FROM daily_close_settings WHERE merchant_id = ?')
    .get(merchantId)) as Record<string, any> | undefined;
  if (!row) {
    return { enabled: true, close_hour: 21, send_whatsapp: true, last_sent_date: null };
  }
  return {
    enabled: Boolean(row.enabled),
    close_hour: Number.isFinite(Number(row.close_hour)) ? Number(row.close_hour) : 21,
    send_whatsapp: Boolean(row.send_whatsapp),
    last_sent_date: row.last_sent_date ? String(row.last_sent_date) : null
  };
}

export async function saveDailyCloseSettings(
  merchantId: string,
  input: { enabled?: boolean; close_hour?: number; send_whatsapp?: boolean }
): Promise<DailyCloseSettings> {
  const cur = await getDailyCloseSettings(merchantId);
  const enabled = typeof input.enabled === 'boolean' ? input.enabled : cur.enabled;
  const rawHour = input.close_hour !== undefined ? Math.floor(Number(input.close_hour)) : cur.close_hour;
  const closeHour = Number.isFinite(rawHour) ? Math.min(23, Math.max(17, rawHour)) : cur.close_hour;
  const sendWhatsapp = typeof input.send_whatsapp === 'boolean' ? input.send_whatsapp : cur.send_whatsapp;
  const now = nowIso();

  await db
    .prepare(
      `INSERT INTO daily_close_settings (merchant_id, enabled, close_hour, send_whatsapp, last_sent_date, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (merchant_id) DO UPDATE SET
         enabled = excluded.enabled,
         close_hour = excluded.close_hour,
         send_whatsapp = excluded.send_whatsapp,
         updated_at = excluded.updated_at`
    )
    .run(merchantId, enabled, closeHour, sendWhatsapp, cur.last_sent_date, now);

  return { enabled, close_hour: closeHour, send_whatsapp: sendWhatsapp, last_sent_date: cur.last_sent_date };
}

export async function buildDailyCloseReport(merchantId: string, targetDate?: string): Promise<DailyCloseReport> {
  const date = targetDate && /^\d{4}-\d{2}-\d{2}$/.test(targetDate) ? targetDate : limaDate();
  const { startIso, endIso, prevStartIso } = limaRangeForDate(date);

  const merchant = (await db
    .prepare('SELECT id, business_name, ruc_verified FROM merchant_profiles WHERE id = ?')
    .get(merchantId)) as { id: string; business_name?: string; ruc_verified?: boolean } | undefined;

  const todayRows = (await db
    .prepare(
      `SELECT source, amount_cents, concept, payer_name
       FROM sales
       WHERE merchant_id = ? AND status = 'VALIDATED' AND occurred_at >= ? AND occurred_at < ?`
    )
    .all(merchantId, startIso, endIso)) as Array<{
    source: string;
    amount_cents: number;
    concept?: string | null;
    payer_name?: string | null;
  }>;

  const prevAgg = (await db
    .prepare(
      `SELECT coalesce(sum(amount_cents), 0) AS total
       FROM sales
       WHERE merchant_id = ? AND status = 'VALIDATED' AND occurred_at >= ? AND occurred_at < ?`
    )
    .get(merchantId, prevStartIso, startIso)) as { total: number } | undefined;

  const expAgg = (await db
    .prepare(
      `SELECT coalesce(sum(amount_cents), 0) AS total, count(*) AS cnt
       FROM merchant_expenses
       WHERE merchant_id = ? AND occurred_at >= ? AND occurred_at < ?`
    )
    .get(merchantId, startIso, endIso)) as { total: number; cnt: number } | undefined;

  const channels = {
    yape: { cents: 0, count: 0 },
    plin: { cents: 0, count: 0 },
    pos: { cents: 0, count: 0 },
    agent: { cents: 0, count: 0 },
    store: { cents: 0, count: 0 },
    bank: { cents: 0, count: 0 }
  };

  let totalCents = 0;
  let posGrossToday = 0;
  const conceptMap = new Map<string, { label: string; count: number; cents: number }>();

  for (const r of todayRows) {
    const cents = Math.max(0, Number(r.amount_cents || 0));
    totalCents += cents;
    const src = String(r.source || '').toUpperCase();
    if (src === 'YAPE') {
      channels.yape.cents += cents;
      channels.yape.count += 1;
    } else if (src === 'PLIN') {
      channels.plin.cents += cents;
      channels.plin.count += 1;
    } else if (src === 'PAYMENT_LINK') {
      channels.pos.cents += cents;
      channels.pos.count += 1;
      posGrossToday += cents;
    } else if (src === 'AGENT_QR' || src === 'AGENT_POS') {
      channels.agent.cents += cents;
      channels.agent.count += 1;
      if (src === 'AGENT_POS') posGrossToday += cents;
    } else if (src === 'STORE_WEB') {
      channels.store.cents += cents;
      channels.store.count += 1;
      posGrossToday += cents;
    } else {
      channels.bank.cents += cents;
      channels.bank.count += 1;
    }

    const rawLabel = (r.concept || '').trim();
    if (rawLabel && !/^Pago (Yape|Plin|Transferencia) (de |validado)/i.test(rawLabel)) {
      const key = rawLabel.toLowerCase();
      const prev = conceptMap.get(key) ?? { label: rawLabel.slice(0, 48), count: 0, cents: 0 };
      prev.count += 1;
      prev.cents += cents;
      conceptMap.set(key, prev);
    }
  }

  let topConcept: { label: string; count: number; cents: number } | null = null;
  for (const item of conceptMap.values()) {
    if (!topConcept || item.cents > topConcept.cents || (item.cents === topConcept.cents && item.count > topConcept.count)) {
      topConcept = item;
    }
  }

  const count = todayRows.length;
  const expensesCents = Math.max(0, Number(expAgg?.total || 0));
  const expensesCount = Math.max(0, Number(expAgg?.cnt || 0));
  const netProfitCents = totalCents - expensesCents;
  const avgTicketCents = count > 0 ? Math.round(totalCents / count) : 0;
  const yesterdayCents = Number(prevAgg?.total || 0);
  const deltaPct = yesterdayCents > 0 ? Math.round(((totalCents - yesterdayCents) / yesterdayCents) * 100) : null;
  const isFormal = merchant?.ruc_verified === true;
  const pending48hCents = isFormal ? Math.round(posGrossToday * 0.99) : 0;
  const businessName = merchant?.business_name || 'Mi Negocio';
  const settings = await getDailyCloseSettings(merchantId);
  const lowStockRows = await getLowStockProducts(merchantId, 3);
  const lowStockItems = lowStockRows.map((p) => ({ id: p.id, name: p.name, stock: p.stock }));

  const lines: string[] = [
    `📊 *Cierre de caja · ${businessName}* (${date})`,
    `Total validado: *${formatSoles(totalCents)}* (${count} ${count === 1 ? 'venta' : 'ventas'})`
  ];
  if (expensesCents > 0) {
    lines.push(`💸 Gastos del día: -${formatSoles(expensesCents)} (${expensesCount})`);
    lines.push(`✅ *Utilidad neta: ${formatSoles(netProfitCents)}*`);
  }
  if (deltaPct !== null) {
    lines.push(`Vs. ayer: ${deltaPct >= 0 ? `+${deltaPct}%` : `${deltaPct}%`} (${formatSoles(yesterdayCents)})`);
  }
  const breakdown: string[] = [];
  if (channels.yape.count > 0) breakdown.push(`• Yape: ${formatSoles(channels.yape.cents)} (${channels.yape.count})`);
  if (channels.plin.count > 0) breakdown.push(`• Plin: ${formatSoles(channels.plin.cents)} (${channels.plin.count})`);
  if (channels.pos.count > 0) breakdown.push(`• Kuota POS: ${formatSoles(channels.pos.cents)} (${channels.pos.count})`);
  if (channels.agent.count > 0) breakdown.push(`• Agente WA: ${formatSoles(channels.agent.cents)} (${channels.agent.count})`);
  if (channels.store.count > 0) breakdown.push(`• Tienda online: ${formatSoles(channels.store.cents)} (${channels.store.count})`);
  if (channels.bank.count > 0) breakdown.push(`• Banco: ${formatSoles(channels.bank.cents)} (${channels.bank.count})`);
  if (breakdown.length) {
    lines.push('', ...breakdown);
  }
  if (topConcept) {
    lines.push('', `⭐ Destacado: ${topConcept.label} (${formatSoles(topConcept.cents)})`);
  }
  if (pending48hCents > 0) {
    lines.push(`🏦 Por abonar en 48 h hábiles: ${formatSoles(pending48hCents)}`);
  }
  if (lowStockItems.length > 0) {
    const names = lowStockItems
      .slice(0, 3)
      .map((p) => `${p.name} (${p.stock})`)
      .join(', ');
    lines.push(`⚠️ Stock bajo: ${names}`);
  }
  lines.push('', 'Enviado por Kuota App');

  const whatsappText = lines.join('\n');
  const whatsappUrl = `https://wa.me/?text=${encodeURIComponent(whatsappText)}`;

  return {
    date,
    business_name: businessName,
    total_cents: totalCents,
    expenses_cents: expensesCents,
    expenses_count: expensesCount,
    net_profit_cents: netProfitCents,
    count,
    avg_ticket_cents: avgTicketCents,
    yesterday_cents: yesterdayCents,
    delta_pct: deltaPct,
    pending_48h_cents: pending48hCents,
    is_formal: isFormal,
    channels,
    top_concept: topConcept,
    low_stock_count: lowStockItems.length,
    low_stock_items: lowStockItems,
    whatsapp_text: whatsappText,
    whatsapp_url: whatsappUrl,
    settings
  };
}

export async function sendDailyCloseSummary(merchantId: string, opts?: { date?: string; force?: boolean }) {
  const report = await buildDailyCloseReport(merchantId, opts?.date);
  const title = `Cierre de caja · ${formatSoles(report.total_cents)}`;
  const deltaStr =
    report.delta_pct !== null ? ` (${report.delta_pct >= 0 ? `+${report.delta_pct}%` : `${report.delta_pct}%`} vs ayer)` : '';
  const body =
    report.count > 0
      ? `${report.count} ${report.count === 1 ? 'venta validada' : 'ventas validadas'} hoy${deltaStr}. Yape/Plin: ${formatSoles(report.channels.yape.cents + report.channels.plin.cents)} · POS: ${formatSoles(report.channels.pos.cents)}.`
      : 'Hoy no registraste ventas validadas. Revisa que tu Validador Yape y Plin esté activo.';

  const notif = await createMerchantNotification(merchantId, {
    kind: 'DAILY_CLOSE',
    title,
    body,
    refId: report.date,
    openTab: 'ventas'
  });

  // Envío opcional a WhatsApp propio del comercio si el usuario lo tiene habilitado y con teléfono configurado
  let whatsappDelivered = false;
  if (report.settings.send_whatsapp && process.env.NODE_ENV !== 'test') {
    const owner = (await db
      .prepare(
        `SELECT coalesce(u.phone, m.phone) AS phone
         FROM merchant_profiles m
         LEFT JOIN users u ON u.id = m.user_id
         WHERE m.id = ?`
      )
      .get(merchantId)) as { phone?: string | null } | undefined;
    if (owner?.phone) {
      const agCfg = (await db
        .prepare(
          `SELECT wa_provider, meta_phone_number_id, meta_access_token_enc
           FROM agent_configs WHERE merchant_id = ?`
        )
        .get(merchantId)) as Record<string, any> | undefined;
      const sent = await sendMerchantWhatsAppText(agCfg, owner.phone, report.whatsapp_text).catch(() => null);
      whatsappDelivered = Boolean(sent?.delivered);
    }
  }

  await db
    .prepare(
      `INSERT INTO daily_close_settings (merchant_id, enabled, close_hour, send_whatsapp, last_sent_date, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (merchant_id) DO UPDATE SET
         last_sent_date = excluded.last_sent_date,
         updated_at = excluded.updated_at`
    )
    .run(merchantId, report.settings.enabled, report.settings.close_hour, report.settings.send_whatsapp, report.date, nowIso());

  return {
    sent: true,
    notification_id: notif.id,
    whatsapp_delivered: whatsappDelivered,
    report: {
      ...report,
      settings: { ...report.settings, last_sent_date: report.date }
    }
  };
}

/**
 * Ejecutado periódicamente en el servidor: despacha el cierre diario a los comercios cuya hora Lima llegó.
 * v5.22 (escala 5,000+ comercios):
 *   - Filtra directamente en SQL solo comercios con ventas validadas hoy (evita escanear comercios sin movimiento).
 *   - Pagina por lotes (default 120, KUOTA_DAILY_CLOSE_BATCH_SIZE) con concurrencia acotada (default 8)
 *     y presupuesto de tiempo (22 s) para nunca hacer timeout a las 21:00 Lima dentro de Vercel Fluid Compute.
 */
export async function runDueDailyCloses(opts?: {
  batchSize?: number;
  concurrency?: number;
  maxDurationMs?: number;
}): Promise<{ today: string; hour: number; dispatched: number; failed: number; remaining: number; timed_out: boolean }> {
  const today = limaDate();
  const hourNow = limaHour();
  const { startIso, endIso } = limaRangeForDate(today);
  const defaultBatch = Number(process.env.KUOTA_DAILY_CLOSE_BATCH_SIZE) || 120;
  const batchSize = Math.max(1, Math.min(500, opts?.batchSize ?? defaultBatch));
  const concurrency = Math.max(1, Math.min(16, opts?.concurrency ?? (Number(process.env.KUOTA_DAILY_CLOSE_CONCURRENCY) || 8)));
  const maxDurationMs = Math.max(2000, opts?.maxDurationMs ?? 22_000);
  const deadline = Date.now() + maxDurationMs;

  const candidates = (await db
    .prepare(
      `SELECT m.id
       FROM merchant_profiles m
       LEFT JOIN daily_close_settings s ON s.merchant_id = m.id
       WHERE coalesce(s.enabled, TRUE) = TRUE
         AND coalesce(s.close_hour, 21) <= ?
         AND (s.last_sent_date IS NULL OR s.last_sent_date <> ?)
         AND EXISTS (
           SELECT 1 FROM sales sa
           WHERE sa.merchant_id = m.id
             AND sa.status = 'VALIDATED'
             AND sa.occurred_at >= ?
             AND sa.occurred_at < ?
         )
       ORDER BY m.id ASC
       LIMIT ?`
    )
    .all(hourNow, today, startIso, endIso, batchSize)) as Array<{ id: string }>;

  let dispatched = 0;
  let failed = 0;
  let timedOut = false;
  let cursor = 0;

  const workerCount = Math.min(concurrency, Math.max(1, candidates.length));
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (cursor < candidates.length) {
        if (Date.now() >= deadline) {
          timedOut = true;
          return;
        }
        const idx = cursor++;
        if (idx >= candidates.length) return;
        const c = candidates[idx];
        try {
          await sendDailyCloseSummary(c.id, { date: today });
          dispatched += 1;
        } catch {
          failed += 1;
        }
      }
    })
  );

  const remRow = (await db
    .prepare(
      `SELECT count(*) AS n
       FROM merchant_profiles m
       LEFT JOIN daily_close_settings s ON s.merchant_id = m.id
       WHERE coalesce(s.enabled, TRUE) = TRUE
         AND coalesce(s.close_hour, 21) <= ?
         AND (s.last_sent_date IS NULL OR s.last_sent_date <> ?)
         AND EXISTS (
           SELECT 1 FROM sales sa
           WHERE sa.merchant_id = m.id
             AND sa.status = 'VALIDATED'
             AND sa.occurred_at >= ?
             AND sa.occurred_at < ?
         )`
    )
    .get(hourNow, today, startIso, endIso)) as { n?: number } | undefined;

  return {
    today,
    hour: hourNow,
    dispatched,
    failed,
    remaining: Number(remRow?.n || 0),
    timed_out: timedOut
  };
}
