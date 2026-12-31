// Rutas internas de operaciones (token de administrador): conciliación,
// verificación de la bitácora, reglas y listas antifraude, cola de revisión,
// revocación masiva de sesiones e interruptores de funciones.
import { Router, type Request } from 'express';
import { paymentsDb as db, db as coreDb, isPoolerActive } from '../db/client.js';
import { config, secrets } from '../security/config.js';
import { anchorAuditChain, audit, recentAudit, verifyAuditChain } from '../security/audit.js';
import { revokeSessions } from '../security/auth.js';
import { alertMerchant, paymentEvent } from '../security/events.js';
import { rateLimit, requireAdmin, requireAdminRole, requireDualControl } from '../security/guards.js';
import { clientIp, fail, headerString } from '../security/http.js';
import { getLinkById } from '../security/links.js';
import { runReconciliation, validProviderReport } from '../security/reconciliation.js';
import { KNOWN_RULES, riskMetrics } from '../security/risk.js';
import { formatSoles, nowIso } from '../security/time.js';
import { randomId } from '../security/crypto.js';
import { notifyComplaintResponded } from '../services/complaints.js';
import { errorMonitorReport } from '../services/errorMonitor.service.js';
import { mailEnabled } from '../services/mailer.js';
import { reniecEnabled, reniecProviderName } from '../integrations/reniec.js';
import { dniOcrCapabilities } from '../services/dniOcr.service.js';
import { sunatPaidEnabled, sunatPaidProviderName } from '../services/sunat.service.js';
import { whatsappCloudEnabled, twilioSmsEnabled } from '../integrations/messaging.js';
import { sentryEnabled } from '../services/sentryClient.js';
import { internalBuildAllowlist } from '../integrations/playIntegrity.js';
import { playIntegrityMode } from '../security/playIntegrity.js';
import { runMaintenanceCycle } from '../services/maintenance.service.js';
import { getMediaStorageProvider } from '../services/mediaStorage.service.js';
import { isFcmConfigured } from '../services/pushNotification.service.js';
import { upstashRedisEnabled } from '../integrations/upstashRedis.js';
import { getFaceMatchMetrics } from '../services/faceMatch.service.js';
import { getUsageCostsReport } from '../services/usageCaps.service.js';
import { syncMerchantIdentityLevel } from '../services/kyc.service.js';
import { isLaunchFeatureEnabled, featureOffResponse } from '../security/features.js';
import { dispatchDuePaymentReminders } from './paymentLink.routes.js';

export const internalRouter = Router();
internalRouter.use(rateLimit({ name: 'internal-admin', windowMs: 60_000, max: 120 }));
// Frente 4: aceptar X-Admin-Token además de Authorization: Bearer <token> (sin modificar security/auth.ts).
internalRouter.use((req, _res, next) => {
  const xAdmin = headerString(req, 'x-admin-token');
  if (xAdmin && !req.headers.authorization) {
    req.headers.authorization = `Bearer ${xAdmin}`;
  }
  next();
});
internalRouter.use(requireAdmin(secrets.adminToken));

// P1-9: Identidad del operador: si se envió X-Admin-Actor en la cabecera autenticada,
// tiene prioridad y no puede ser suplantada por req.body.analyst.
const actor = (req: Request) => {
  if (headerString(req, 'x-admin-actor')?.trim() && req.admin?.actorId) {
    return req.admin.actorId;
  }
  if (typeof req.body?.analyst === 'string' && req.body.analyst.trim()) {
    return req.body.analyst.trim().slice(0, 60);
  }
  return req.admin?.actorId ?? 'ops';
};

// ------------------------------------------------------------ conciliación
internalRouter.post('/reconciliation/run', async (req, res) => {
  const date = req.body?.business_date;
  if (date !== undefined && (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date))) {
    return fail(res, 422, 'DATE_INVALID', 'business_date debe ser AAAA-MM-DD.');
  }
  const report = validProviderReport(req.body?.provider_report);
  if (!report) return fail(res, 422, 'REPORT_INVALID', 'provider_report debe ser una lista de { gateway_ref, amount_minor, status? }.');
  res.json(await runReconciliation({ businessDate: date, providerReport: report }));
});

// Disparador para cron diario (Railway Cron, curl, etc.): corre la conciliación interna sin reporte de 360pay.
internalRouter.post('/reconciliation/scheduled', async (_req, res) => {
  res.json(await runReconciliation());
});

// Ejecución manual o programada de las 7 tareas de mantenimiento (outbox, reaper, daily close, watchdog, prune, complaints, audit).
internalRouter.post('/maintenance/run', async (_req, res) => {
  res.json(await runMaintenanceCycle());
});

internalRouter.get('/reconciliation/runs', async (_req, res) => {
  const rows = await db.prepare('SELECT * FROM reconciliation_runs ORDER BY run_at DESC LIMIT 20').all() as {
    summary_json: string;
    exceptions_json: string;
  }[];
  res.json({
    data: rows.map(({ summary_json, exceptions_json, ...r }) => ({ ...r, summary: JSON.parse(summary_json), exceptions: JSON.parse(exceptions_json) }))
  });
});

// ------------------------------------------------- Libro de Reclamaciones
// Pendientes primero y por fecha límite de respuesta (15 días hábiles).
internalRouter.get('/complaints', async (req, res) => {
  const status = typeof req.query.status === 'string' ? req.query.status : null;
  const rows = await coreDb.all(
    `SELECT * FROM complaints ${status ? 'WHERE status = ?' : ''} ORDER BY (status = 'RECEIVED') DESC, due_at ASC LIMIT 200`,
    ...(status ? [status] : [])
  );
  res.json({ data: rows });
});

internalRouter.post('/complaints/:code/respond', async (req, res) => {
  const response = typeof req.body?.response === 'string' ? req.body.response.trim().slice(0, 4000) : '';
  if (response.length < 5) return fail(res, 422, 'RESPONSE_REQUIRED', 'Escribe la respuesta al cliente.');
  const done = await coreDb.run(
    "UPDATE complaints SET status = 'RESPONDED', response = ?, responded_at = ? WHERE code = ? AND status = 'RECEIVED'",
    response,
    nowIso(),
    req.params.code
  );
  if (!done.changes) return fail(res, 404, 'COMPLAINT_NOT_FOUND', 'Reclamo no encontrado o ya respondido.');
  await audit({ actorType: 'ADMIN', actorId: actor(req), action: 'COMPLAINT_RESPONDED', target: req.params.code, result: 'OK', ip: clientIp(req) });
  // La respuesta llega al correo del cliente.
  const c = await coreDb.get<{ full_name: string; email: string }>('SELECT full_name, email FROM complaints WHERE code = ?', req.params.code);
  const emailed = c ? await notifyComplaintResponded({ code: req.params.code, full_name: c.full_name, email: c.email, response }) : false;
  res.json({ success: true, email_sent: emailed });
});

// ---------------------------------------------------------------- bitácora
internalRouter.get('/audit/verify', async (_req, res) => res.json(await verifyAuditChain()));
internalRouter.post('/audit/anchor', async (req, res) => res.json(await anchorAuditChain(typeof req.body?.note === 'string' ? req.body.note : undefined)));
internalRouter.get('/audit', async (req, res) => res.json({ data: await recentAudit(Number(req.query.limit) || 50) }));

// ----------------------------------------------------------------- riesgo
internalRouter.get('/risk/rules', async (_req, res) => {
  const rows = await db.prepare('SELECT * FROM risk_rules ORDER BY context, id').all() as { params_json: string; enabled: number }[];
  res.json({ data: rows.map(({ params_json, enabled, ...r }) => ({ ...r, enabled: enabled === 1, params: JSON.parse(params_json) })) });
});

internalRouter.put('/risk/rules/:id', requireAdminRole('SUPER'), requireDualControl, async (req, res) => {
  const ruleId = String(req.params.id);
  const row = await db.prepare('SELECT * FROM risk_rules WHERE id = ?').get(ruleId) as { params_json: string } | undefined;
  if (!row || !KNOWN_RULES.has(ruleId)) return fail(res, 404, 'RULE_NOT_FOUND', 'Regla no encontrada.');
  const { enabled, action, params } = req.body ?? {};
  if (enabled !== undefined && typeof enabled !== 'boolean') return fail(res, 422, 'ENABLED_INVALID', 'enabled debe ser booleano.');
  if (action !== undefined && !['STEP_UP', 'REVIEW', 'BLOCK'].includes(action)) return fail(res, 422, 'ACTION_INVALID', 'Acción inválida.');
  const current = JSON.parse(row.params_json) as Record<string, number>;
  if (params !== undefined) {
    // Solo se ajustan umbrales existentes y numéricos: no se inyecta lógica.
    const valid =
      params && typeof params === 'object' && Object.entries(params).every(([k, v]) => k in current && typeof v === 'number' && Number.isFinite(v) && v >= 0);
    if (!valid) return fail(res, 422, 'PARAMS_INVALID', `Parámetros válidos: ${Object.keys(current).join(', ') || 'ninguno'}.`);
  }
  const next = { ...current, ...(params ?? {}) };
  await db.prepare(`
    UPDATE risk_rules SET enabled = COALESCE(?, enabled), action = COALESCE(?, action), params_json = ?, updated_at = ? WHERE id = ?
  `).run(enabled === undefined ? null : enabled ? 1 : 0, action ?? null, JSON.stringify(next), nowIso(), ruleId);
  await audit({ actorType: 'ADMIN', actorId: actor(req), action: 'RISK_RULE_UPDATED', target: ruleId, result: 'OK', ip: clientIp(req), details: { enabled, action, params: next } });
  const updated = await db.prepare('SELECT * FROM risk_rules WHERE id = ?').get(ruleId) as { params_json: string; enabled: number };
  res.json({ ...updated, enabled: updated.enabled === 1, params: JSON.parse(updated.params_json) });
});

internalRouter.get('/risk/lists', async (_req, res) => res.json({ data: await db.prepare('SELECT * FROM risk_lists ORDER BY created_at DESC').all() }));

internalRouter.post('/risk/lists', requireAdminRole('SUPER'), requireDualControl, async (req, res) => {
  const { list, kind, value, reason } = req.body ?? {};
  if (!['BLACK', 'GRAY', 'WHITE'].includes(list) || !['MERCHANT', 'DEVICE', 'IP'].includes(kind) || typeof value !== 'string' || !value || value.length > 100) {
    return fail(res, 422, 'LIST_ENTRY_INVALID', 'Se espera { list: BLACK|GRAY|WHITE, kind: MERCHANT|DEVICE|IP, value }.');
  }
  await db.prepare(`
    INSERT INTO risk_lists (list, kind, value, reason, created_at) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(kind, value) DO UPDATE SET list = excluded.list, reason = excluded.reason, created_at = excluded.created_at
  `).run(list, kind, value, typeof reason === 'string' ? reason.slice(0, 200) : null, nowIso());
  await audit({ actorType: 'ADMIN', actorId: actor(req), action: 'RISK_LIST_SET', target: `${kind}:${value}`, result: 'OK', ip: clientIp(req), details: { list } });
  res.status(201).json({ list, kind, value });
});

internalRouter.delete('/risk/lists/:kind/:value', async (req, res) => {
  const removed = (await db.prepare('DELETE FROM risk_lists WHERE kind = ? AND value = ?').run(req.params.kind, req.params.value)).changes;
  await audit({ actorType: 'ADMIN', actorId: actor(req), action: 'RISK_LIST_REMOVED', target: `${req.params.kind}:${req.params.value}`, result: removed ? 'OK' : 'FAILED', ip: clientIp(req) });
  res.status(removed ? 204 : 404).end();
});

internalRouter.get('/risk/reviews', async (req, res) => {
  const open = req.query.status !== 'all';
  const rows = await db
    .prepare(`
      SELECT r.*, d.reasons_json, l.amount_cents, l.concept, l.device_id
      FROM risk_reviews r JOIN risk_decisions d ON d.id = r.decision_id JOIN payment_links l ON l.id = r.link_id
      ${open ? 'WHERE r.resolved_at IS NULL' : ''}
      ORDER BY r.opened_at DESC LIMIT 100
    `)
    .all() as { reasons_json: string }[];
  res.json({ data: rows.map(({ reasons_json, ...r }) => ({ ...r, reasons: JSON.parse(reasons_json) })) });
});

// Resolución del analista. Un fraude confirmado alimenta la lista gris del dispositivo.
internalRouter.post('/risk/reviews/:linkId/resolve', async (req, res) => {
  const { resolution, label, note } = req.body ?? {};
  if (!['RELEASE', 'REJECT'].includes(resolution) || !['LEGIT', 'FRAUD'].includes(label)) {
    return fail(res, 422, 'RESOLUTION_INVALID', 'Se espera { resolution: RELEASE|REJECT, label: LEGIT|FRAUD }.');
  }
  if (resolution === 'RELEASE' && label === 'FRAUD') return fail(res, 422, 'RESOLUTION_INVALID', 'No se libera un cobro marcado como fraude.');
  const review = await db.prepare('SELECT * FROM risk_reviews WHERE link_id = ?').get(req.params.linkId) as { resolved_at: string | null } | undefined;
  const link = await getLinkById(req.params.linkId);
  if (!review || !link) return fail(res, 404, 'REVIEW_NOT_FOUND', 'Revisión no encontrada.');
  if (review.resolved_at) return fail(res, 409, 'REVIEW_RESOLVED', 'Esta revisión ya fue resuelta.');
  const analyst = actor(req);
  const now = nowIso();
  await db.transaction(async () => {
    await db.prepare('UPDATE risk_reviews SET resolved_at = ?, resolution = ?, label = ?, analyst = ?, note = ? WHERE link_id = ?').run(
      now,
      resolution,
      label,
      analyst,
      typeof note === 'string' ? note.slice(0, 500) : null,
      link.id
    );
    if (link.status === 'ON_HOLD') {
      if (resolution === 'RELEASE') {
        await db.prepare("UPDATE payment_links SET status = 'DRAFT' WHERE id = ? AND status = 'ON_HOLD'").run(link.id);
        await paymentEvent(link.id, 'RELEASED', { analyst });
        await alertMerchant(link.merchant_id, 'LINK_HELD', `Tu cobro de ${formatSoles(link.amount_cents)} fue aprobado`, 'Ya puedes emitirlo y compartirlo.', link.id);
      } else {
        await db.prepare("UPDATE payment_links SET status = 'CANCELLED', cancelled_at = ? WHERE id = ? AND status = 'ON_HOLD'").run(now, link.id);
        await paymentEvent(link.id, 'CANCELLED', { by: 'RISK_REVIEW', analyst });
        await alertMerchant(link.merchant_id, 'LINK_HELD', `No pudimos aprobar tu cobro de ${formatSoles(link.amount_cents)}`, 'Si crees que es un error, escríbenos por el WhatsApp oficial.', link.id);
      }
    }
    if (label === 'FRAUD' && link.device_id) {
      await db.prepare(`
        INSERT INTO risk_lists (list, kind, value, reason, created_at) VALUES ('GRAY', 'DEVICE', ?, ?, ?)
        ON CONFLICT(kind, value) DO NOTHING
      `).run(link.device_id, `Fraude confirmado en ${link.id}`, now);
    }
    await audit({ actorType: 'ADMIN', actorId: analyst, action: 'RISK_REVIEW_RESOLVED', target: link.id, result: 'OK', ip: clientIp(req), details: { resolution, label } });
  })();
  res.json({ link_id: link.id, resolution, label, status: (await getLinkById(link.id))!.status });
});

internalRouter.get('/risk/metrics', async (_req, res) => res.json(await riskMetrics()));

// ------------------------------------------------------------------- KYC
// Cola de verificaciones de identidad (Didit + segunda opinión técnica sin imágenes) para operaciones.
internalRouter.get('/kyc', async (req, res) => {
  const status = typeof req.query.status === 'string' ? req.query.status.toUpperCase() : null;
  const rows = await coreDb.all(
    `SELECT k.public_id, k.status, k.provider, k.provider_session_id, k.decision_status, k.decision_reason,
            k.decision_summary_json, k.created_at, k.verified_at, m.business_name, m.dni
     FROM kyc_requests k LEFT JOIN merchant_profiles m ON m.session_id = k.session_id
     ${status ? 'WHERE k.status = ?' : ''} ORDER BY k.created_at DESC LIMIT 50`,
    ...(status ? [status] : [])
  );
  res.json({ data: rows.map(({ decision_summary_json, ...r }: any) => ({ ...r, summary: decision_summary_json ? JSON.parse(decision_summary_json) : null })) });
});

// Telemetría de deriva y puerta de modo shadow (sin PII ni imágenes).
internalRouter.get('/kyc/face-metrics', async (req, res) => {
  if (!isLaunchFeatureEnabled('FACE_MATCH')) return featureOffResponse(res, 'FACE_MATCH');
  const days = Number(req.query.days ?? 7);
  res.json(await getFaceMatchMetrics(Number.isFinite(days) ? days : 7));
});

// Frente 4 · Gasto diario y mensual por servicio (WHATSAPP, GEMINI, DIDIT, SMS) y por comercio.
internalRouter.get('/costs', async (_req, res) => {
  res.json(await getUsageCostsReport());
});

// Resolución manual de casos KYC en zona gris / IN_REVIEW con etiquetado obligatorio para recalibración.
// Operaciones nunca ve imágenes; decide sobre evidencia técnica (Didit + distancias/umbrales/modelo).
internalRouter.post('/kyc/:publicId/review', async (req, res) => {
  const decision = req.body?.decision === 'approve' ? 'APPROVED' : req.body?.decision === 'reject' ? 'REJECTED' : null;
  const label = ['GENUINE', 'IMPOSTOR', 'QUALITY_ISSUE'].includes(String(req.body?.label || '').toUpperCase())
    ? String(req.body.label).toUpperCase()
    : null;
  if (!decision) return fail(res, 422, 'DECISION_INVALID', 'Usa decision: approve o reject.');
  if (!label) return fail(res, 422, 'LABEL_REQUIRED', 'Etiqueta obligatoria: GENUINE, IMPOSTOR o QUALITY_ISSUE.');

  const kyc = (await coreDb.get(
    'SELECT id, session_id, public_id, status, decision_reason FROM kyc_requests WHERE public_id = ?',
    req.params.publicId
  )) as { id: string; session_id: string; public_id: string; status: string; decision_reason: string | null } | undefined;
  if (!kyc) return fail(res, 404, 'KYC_NOT_FOUND', 'Solicitud KYC no encontrada.');
  if (kyc.status === 'APPROVED') {
    return fail(res, 409, 'KYC_ALREADY_APPROVED', 'Este KYC ya fue aprobado y no puede degradarse.');
  }

  const reviewer = actor(req);
  const now = nowIso();
  const reason = decision === 'APPROVED' ? 'OPS_MANUAL_REVIEW_APPROVED' : `OPS_MANUAL_REVIEW_${label}`;
  await coreDb.tx(async () => {
    await coreDb.run(
      `UPDATE kyc_requests SET status = ?, decision_reason = ?, progress_pct = 100, verified_at = ?, updated_at = utc_now_text() WHERE id = ?`,
      decision,
      reason,
      now,
      kyc.id
    );
    await coreDb.run(
      `UPDATE merchant_profiles
       SET kyc_status = ?,
           identity_level = CASE
             WHEN ? = 'APPROVED' AND ruc_verified = TRUE AND settlement_account_masked IS NOT NULL THEN 2
             WHEN ? = 'APPROVED' THEN GREATEST(identity_level, 1)
             ELSE identity_level
           END,
           updated_at = utc_now_text()
       WHERE session_id = ?`,
      decision,
      decision,
      decision,
      kyc.session_id
    );
    await coreDb.run(
      'UPDATE face_verifications SET ops_label = ?, ops_reviewed_by = ?, ops_reviewed_at = ? WHERE kyc_request_id = ? OR session_id = ?',
      label,
      reviewer,
      now,
      kyc.id,
      kyc.session_id
    );
  });
  await audit({
    actorType: 'ADMIN',
    actorId: reviewer,
    action: 'KYC_MANUAL_REVIEW_RESOLVED',
    target: kyc.public_id,
    result: 'OK',
    ip: clientIp(req),
    details: { decision, label }
  });
  res.json({ request_id: kyc.public_id, status: decision, label, reviewed_by: reviewer, reviewed_at: now });
});

// ------------------------------------------------- titularidad del RUC (KYB manual)
internalRouter.get('/ruc-reviews', async (_req, res) => {
  const rows = await coreDb.all(
    `SELECT id, business_name, ruc, dni, legal_rep_dni, full_name, phone, ruc_review_status, ruc_review_at
     FROM merchant_profiles WHERE ruc_review_status = 'PENDING' ORDER BY ruc_review_at ASC LIMIT 100`
  );
  res.json({ data: rows });
});

internalRouter.post('/ruc-reviews/:merchantId/:decision', async (req, res) => {
  const decision = req.params.decision === 'approve' ? 'APPROVED' : req.params.decision === 'reject' ? 'REJECTED' : null;
  if (!decision) return fail(res, 422, 'DECISION_INVALID', 'Usa approve o reject.');
  const m = (await coreDb.get("SELECT id, ruc FROM merchant_profiles WHERE id = ? AND ruc_review_status = 'PENDING'", req.params.merchantId)) as { id: string; ruc: string } | undefined;
  if (!m) return fail(res, 404, 'REVIEW_NOT_FOUND', 'No hay revisión pendiente para ese comercio.');
  if (decision === 'APPROVED') {
    const taken = await coreDb.get('SELECT id FROM merchant_profiles WHERE ruc = ? AND ruc_verified = TRUE AND id <> ?', m.ruc, m.id);
    if (taken) return fail(res, 409, 'RUC_ALREADY_REGISTERED', 'Otro comercio ya tiene ese RUC verificado.');
  }
  await coreDb.run(
    'UPDATE merchant_profiles SET ruc_verified = ?, ruc_review_status = ?, ruc_review_at = ?, ruc = CASE WHEN ? THEN ruc ELSE NULL END WHERE id = ?',
    decision === 'APPROVED', decision, nowIso(), decision === 'APPROVED', m.id
  );
  if (decision === 'APPROVED') {
    await syncMerchantIdentityLevel(m.id);
  }
  await audit({ actorType: 'ADMIN', actorId: actor(req), action: 'RUC_REVIEW', target: m.id, result: 'OK', ip: clientIp(req), details: { decision } });
  res.json({ merchant_id: m.id, ruc_review_status: decision });
});

// ------------------------------------------------------- respuesta a incidentes
internalRouter.post('/sessions/revoke', async (req, res, next) => {
  if (req.body?.all === true) {
    return requireAdminRole('SUPER')(req, res, () => {
      requireDualControl(req, res, () => {
        void handleRevokeSessions(req, res).catch(next);
      });
    });
  }
  return handleRevokeSessions(req, res);
});

async function handleRevokeSessions(req: Request, res: import('express').Response) {
  const merchantId = req.body?.merchant_id;
  let closed: number;
  const now = nowIso();
  if (typeof merchantId === 'string') {
    closed = await revokeSessions(merchantId);
    await db.prepare('UPDATE merchant_devices SET identity_token_hash = NULL, identity_token_expires_at = NULL WHERE merchant_id = ?').run(merchantId);
    await db.prepare('UPDATE refresh_tokens SET revoked_at = ? WHERE merchant_id = ? AND revoked_at IS NULL').run(now, merchantId);
    await db.prepare('UPDATE biometric_keys SET revoked_at = ? WHERE merchant_id = ? AND revoked_at IS NULL').run(now, merchantId);
  } else if (req.body?.all === true) {
    closed = (await db.prepare('UPDATE merchant_sessions SET revoked_at = ? WHERE revoked_at IS NULL').run(now)).changes;
    await db.prepare('UPDATE merchant_devices SET identity_token_hash = NULL, identity_token_expires_at = NULL WHERE identity_token_hash IS NOT NULL').run();
    await db.prepare('UPDATE refresh_tokens SET revoked_at = ? WHERE revoked_at IS NULL').run(now);
    await db.prepare('UPDATE biometric_keys SET revoked_at = ? WHERE revoked_at IS NULL').run(now);
  } else {
    return fail(res, 422, 'TARGET_REQUIRED', 'Indica merchant_id o all: true.');
  }
  await audit({ actorType: 'ADMIN', actorId: actor(req), action: 'SESSIONS_REVOKED', target: merchantId ?? 'ALL', result: 'OK', ip: clientIp(req), details: { closed, approver: headerString(req, 'x-admin-approver') ?? undefined } });
  res.json({ sessions_closed: closed });
}

internalRouter.get('/features', async (_req, res) => res.json({ data: await db.prepare('SELECT * FROM feature_flags').all() }));

internalRouter.put('/features/:name', requireAdminRole('SUPER'), requireDualControl, async (req, res) => {
  const featureName = String(req.params.name);
  const { enabled, reason } = req.body ?? {};
  if (typeof enabled !== 'boolean') return fail(res, 422, 'ENABLED_INVALID', 'enabled debe ser booleano.');
  const changed = (await db
    .prepare('UPDATE feature_flags SET enabled = ?, reason = ?, updated_at = ? WHERE name = ?')
    .run(enabled ? 1 : 0, typeof reason === 'string' ? reason.slice(0, 200) : null, nowIso(), featureName)).changes;
  if (!changed) return fail(res, 404, 'FEATURE_NOT_FOUND', 'Función no encontrada.');
  await audit({ actorType: 'ADMIN', actorId: actor(req), action: 'FEATURE_TOGGLED', target: featureName, result: 'OK', ip: clientIp(req), details: { enabled } });
  res.json({ name: featureName, enabled });
});

// ── APK-018 · Disparador cron de recordatorios WhatsApp programados ─────────────────────────────
internalRouter.post('/reminders/dispatch', async (_req, res) => {
  const result = await dispatchDuePaymentReminders();
  res.json(result);
});

// ── APK-028 · Registrar evento de abono bancario (SETTLED / REJECTED / RETURNED) ────────────────
internalRouter.post('/payout-events', requireAdminRole('SUPER'), async (req, res) => {
  const b = (req.body ?? {}) as Record<string, any>;
  const merchantId = typeof b.merchant_id === 'string' ? b.merchant_id.trim() : '';
  const status = ['SCHEDULED', 'SETTLED', 'REJECTED', 'RETURNED'].includes(b.status) ? (b.status as string) : null;
  const amountCents = Math.round(Number(b.amount_cents || 0));
  if (!merchantId || !status || amountCents <= 0) {
    return fail(res, 422, 'PAYOUT_EVENT_INVALID', 'Envía merchant_id, amount_cents (>0) y status (SCHEDULED|SETTLED|REJECTED|RETURNED).');
  }
  const id = randomId('paye', 8);
  const ts = nowIso();
  const reason = typeof b.reason === 'string' ? b.reason.trim().slice(0, 200) : null;
  const saleId = typeof b.sale_id === 'string' ? b.sale_id.trim().slice(0, 40) : null;
  const linkId = typeof b.link_id === 'string' ? b.link_id.trim().slice(0, 40) : null;
  const dest = typeof b.destination_masked === 'string' ? b.destination_masked.trim().slice(0, 60) : null;

  await coreDb
    .prepare(
      `INSERT INTO public.payout_events (id, merchant_id, link_id, sale_id, amount_cents, status, reason, destination_masked, occurred_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(id, merchantId, linkId, saleId, amountCents, status, reason, dest, ts);

  if (status === 'REJECTED' || status === 'RETURNED') {
    await coreDb
      .prepare("INSERT INTO public.merchant_notifications (id, merchant_id, kind, title, body, ref_id, created_at) VALUES (?, ?, 'PAYOUT_ALERT', ?, ?, ?, ?)")
      .run(
        randomId('ntf', 8),
        merchantId,
        status === 'REJECTED' ? `Abono rechazado por ${formatSoles(amountCents)}` : `Abono devuelto por ${formatSoles(amountCents)}`,
        reason || 'Revisa tu cuenta de abono en Cuenta › Cuenta de abono (P6) para reprocesarlo.',
        saleId || id,
        ts
      );
  }
  await audit({ actorType: 'ADMIN', actorId: actor(req), action: 'PAYOUT_EVENT_RECORDED', target: id, result: 'OK', ip: clientIp(req), details: { merchant_id: merchantId, status, amount_cents: amountCents } });
  res.status(201).json({ id, merchant_id: merchantId, sale_id: saleId, status, reason, occurred_at: ts });
});

// ── Backoffice Ops: listado de payouts, disputas (APK-021) y eliminaciones ARCO (APK-062) ─────
internalRouter.get('/payout-events', async (_req, res) => {
  const rows = await coreDb.all(
    `SELECT p.*, m.business_name
     FROM public.payout_events p
     LEFT JOIN public.merchant_profiles m ON m.id = p.merchant_id
     ORDER BY p.occurred_at DESC LIMIT 80`
  );
  res.json({ data: rows });
});

internalRouter.get('/disputes', async (req, res) => {
  const status = typeof req.query.status === 'string' ? req.query.status.toUpperCase() : 'ALL';
  const valid = ['OPEN', 'EVIDENCE_SUBMITTED', 'RESOLVED_MERCHANT', 'RESOLVED_BUYER'];
  const filter = valid.includes(status) ? status : null;
  const rows = await coreDb.all(
    `SELECT d.*, m.business_name
     FROM public.payment_disputes d
     LEFT JOIN public.merchant_profiles m ON m.id = d.merchant_id
     ${filter ? 'WHERE d.status = ?' : ''}
     ORDER BY (d.status IN ('OPEN', 'EVIDENCE_SUBMITTED')) DESC, d.created_at DESC LIMIT 100`,
    ...(filter ? [filter] : [])
  );
  res.json({ data: rows });
});

internalRouter.post('/disputes/:id/resolve', async (req, res) => {
  const status = req.body?.status === 'RESOLVED_MERCHANT' || req.body?.status === 'RESOLVED_BUYER' ? (req.body.status as string) : null;
  if (!status) {
    return fail(res, 422, 'STATUS_INVALID', 'Usa RESOLVED_MERCHANT o RESOLVED_BUYER.');
  }
  const note = typeof req.body?.note === 'string' ? req.body.note.trim().slice(0, 400) : null;
  const existing = (await coreDb.get('SELECT * FROM public.payment_disputes WHERE id = ?', req.params.id)) as Record<string, any> | undefined;
  if (!existing) return fail(res, 404, 'DISPUTE_NOT_FOUND', 'Disputa no encontrada.');
  const ts = nowIso();
  const nextEvidence = note
    ? [existing.evidence_note, `[Resolución Ops] ${note}`].filter(Boolean).join(' · ').slice(0, 600)
    : existing.evidence_note;

  await coreDb.run(
    'UPDATE public.payment_disputes SET status = ?, evidence_note = ?, updated_at = ? WHERE id = ?',
    status,
    nextEvidence ?? null,
    ts,
    existing.id
  );
  await coreDb.run(
    "INSERT INTO public.merchant_notifications (id, merchant_id, kind, title, body, ref_id, created_at) VALUES (?, ?, 'POS_DISPUTE', ?, ?, ?, ?)",
    randomId('ntf', 8),
    existing.merchant_id,
    status === 'RESOLVED_MERCHANT' ? 'Disputa resuelta a tu favor' : 'Disputa resuelta a favor del cliente',
    note || 'Puedes revisar el detalle desde Kuota POS › Mis cobros (K6).',
    existing.link_id,
    ts
  );
  await audit({
    actorType: 'ADMIN',
    actorId: actor(req),
    action: 'DISPUTE_RESOLVED',
    target: existing.id,
    result: 'OK',
    ip: clientIp(req),
    details: { status, link_id: existing.link_id }
  });
  res.json({ id: existing.id, status, updated_at: ts });
});

internalRouter.get('/deletions', async (_req, res) => {
  const rows = await coreDb.all(
    'SELECT * FROM public.account_deletion_requests ORDER BY requested_at DESC LIMIT 100'
  );
  res.json({ data: rows });
});

// ── APK-076 · Salud operativa integral (monitoreo UptimeRobot/BetterStack + alertas webhook) ────
internalRouter.get('/ops/health', async (req, res) => {
  const since24h = new Date(Date.now() - 24 * 3600_000).toISOString();
  const stuckCutoff = new Date(Date.now() - 2 * 3600_000).toISOString();

  const openReviews = (await db
    .prepare('SELECT count(*) AS n FROM risk_reviews WHERE resolved_at IS NULL AND opened_at < ?')
    .get(stuckCutoff)) as { n: number };
  const failedWebhooks = (await db
    .prepare("SELECT count(*) AS n FROM webhook_events WHERE status = 'REJECTED' AND received_at >= ?")
    .get(since24h)) as { n: number };
  const listenerAgg = (await coreDb
    .prepare('SELECT coalesce(sum(received_count), 0) AS r, coalesce(sum(parsed_count), 0) AS p FROM public.listener_telemetry WHERE reported_at >= ?')
    .get(since24h)) as { r: number; p: number };
  const rejectedPayouts = (await coreDb
    .prepare("SELECT count(*) AS n FROM public.payout_events WHERE status IN ('REJECTED', 'RETURNED') AND occurred_at >= ?")
    .get(since24h)) as { n: number };
  const pendingAgent = (await coreDb
    .prepare("SELECT count(*) AS n FROM public.agent_payment_requests WHERE status = 'PENDING'")
    .get()) as { n: number };
  const pendingRuc = (await coreDb
    .prepare("SELECT count(*) AS n FROM public.merchant_profiles WHERE ruc_review_status = 'PENDING'")
    .get()) as { n: number };
  const openDisputes = (await coreDb
    .prepare("SELECT count(*) AS n FROM public.payment_disputes WHERE status IN ('OPEN', 'EVIDENCE_SUBMITTED')")
    .get()) as { n: number };

  const received = Number(listenerAgg?.r || 0);
  const parsed = Number(listenerAgg?.p || 0);
  const parseRatePct = received > 0 ? Math.round((parsed / received) * 100) : 100;

  const alerts: string[] = [];
  if (Number(openReviews?.n || 0) > 0) alerts.push(`${openReviews.n} revisiones de riesgo abiertas > 2h`);
  if (Number(failedWebhooks?.n || 0) >= 5) alerts.push(`${failedWebhooks.n} webhooks 360pay rechazados en 24h`);
  if (received >= 5 && parseRatePct < 80) alerts.push(`Tasa de parseo del validador degradada (${parseRatePct}%)`);
  if (Number(rejectedPayouts?.n || 0) > 0) alerts.push(`${rejectedPayouts.n} abonos rechazados/devueltos en 24h`);

  const status = alerts.length > 0 ? 'DEGRADED' : 'HEALTHY';
  const payload = {
    status,
    alerts,
    metrics: {
      stuck_risk_reviews: Number(openReviews?.n || 0),
      rejected_webhooks_24h: Number(failedWebhooks?.n || 0),
      listener_parse_rate_pct: parseRatePct,
      listener_received_24h: received,
      rejected_payouts_24h: Number(rejectedPayouts?.n || 0),
      agent_pending_reconciliations: Number(pendingAgent?.n || 0),
      pending_ruc_reviews: Number(pendingRuc?.n || 0),
      open_disputes: Number(openDisputes?.n || 0)
    },
    checked_at: nowIso()
  };

  const alertWebhook = process.env.KUOTA_OPS_ALERT_WEBHOOK_URL;
  if (status === 'DEGRADED' && alertWebhook && req.query.notify !== '0') {
    fetch(alertWebhook, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: `[Kuota Ops DEGRADED] ${alerts.join(' · ')}`, ...payload })
    }).catch(() => {});
  }

  const httpStatus = req.query.strict === '1' && status === 'DEGRADED' ? 503 : 200;
  res.status(httpStatus).json(payload);
});

// ── v4.1 · Diagnóstico integral de Pase a Dinero Real (Go-Live Readiness) ───────────────────────
// Nunca expone valores de secretos: solo estado booleano y recomendación accionable.
internalRouter.get('/golive-readiness', async (_req, res) => {
  let dbPingOk = false;
  try {
    await coreDb.get('SELECT 1 AS ok');
    dbPingOk = true;
  } catch {
    dbPingOk = false;
  }

  let auditValid = false;
  let auditChecked = 0;
  try {
    const ver = await verifyAuditChain();
    auditValid = Boolean(ver.ok);
    auditChecked = Number(ver.count || 0);
  } catch {
    auditValid = false;
  }

  const gatewayUrl = process.env.KUOTA_360PAY_BASE_URL || 'https://sandbox.api.360pay.pe/v1';
  const gatewayLive = Boolean(process.env.KUOTA_360PAY_API_KEY) && !/sandbox|localhost|127\.0\.0\.1/i.test(gatewayUrl);
  const httpsOrigin = config.payBaseUrl.startsWith('https://') && !/localhost|127\.0\.0\.1/i.test(config.payBaseUrl);
  const corsRaw = process.env.KUOTA_CORS_ORIGINS || '';
  const corsStrict = corsRaw.trim().length > 0 && !corsRaw.includes('*');
  const coreSecretsEnv = [
    'KUOTA_LINK_SIGNING_KEY',
    'KUOTA_WEBHOOK_SECRET',
    'KUOTA_SESSION_SECRET',
    'KUOTA_PIN_PEPPER',
    'KUOTA_ADMIN_TOKEN'
  ];
  const secretsInEnv = coreSecretsEnv.filter((k) => (process.env[k] || '').length >= 32).length;
  const diditReady = Boolean(process.env.DIDIT_API_KEY && process.env.DIDIT_WEBHOOK_SECRET && process.env.DIDIT_WORKFLOW_ID);
  const reniecReady = reniecEnabled();
  const sunatPaidReady = sunatPaidEnabled();
  const ocrCaps = dniOcrCapabilities();
  const waOtpReady = whatsappCloudEnabled() || twilioSmsEnabled();
  const sentryReady = sentryEnabled();
  const playIntegrityReady = Boolean(process.env.GOOGLE_PLAY_INTEGRITY_SA_JSON);
  const piMode = playIntegrityMode();
  const piInternalAllowlist = internalBuildAllowlist();
  const sunatOseReady = Boolean(process.env.NUBEFACT_API_URL && process.env.NUBEFACT_API_TOKEN);
  const waCloudReady = whatsappCloudEnabled();
  const opsAlertReady = Boolean(process.env.KUOTA_OPS_ALERT_WEBHOOK_URL);
  const paymentsDbIsolated = Boolean(process.env.PAYMENTS_DATABASE_URL);
  const dualControlEnabled = Boolean(process.env.KUOTA_ADMIN_SECOND_TOKEN || process.env.KUOTA_REQUIRE_DUAL_CONTROL === '1');
  const adminRbacSeparated = Boolean(process.env.KUOTA_ADMIN_READ_TOKEN && process.env.KUOTA_ADMIN_OPS_TOKEN);
  const mailReady = mailEnabled();
  const pgPoolerReady = isPoolerActive();
  const redisReady = upstashRedisEnabled();
  const mediaProvider = getMediaStorageProvider();
  const mediaExternalReady = mediaProvider !== 'postgres';
  const fcmReady = isFcmConfigured();
  let payDbPingOk = false;
  try {
    await db.get('SELECT 1 AS ok');
    payDbPingOk = true;
  } catch {
    payDbPingOk = false;
  }
  let coreDbLeastPrivilege = false;
  try {
    const r = (await coreDb.get<{ isolated: boolean }>(
      "SELECT pg_has_role(current_user, 'kuota_core_rw', 'MEMBER') AND NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) AS isolated"
    )) as { isolated?: boolean } | undefined;
    coreDbLeastPrivilege = Boolean(r?.isolated);
  } catch {
    coreDbLeastPrivilege = false;
  }

  const checks = [
    {
      id: 'sandbox_disabled',
      label: 'Simulador Sandbox desactivado',
      ok: !config.sandboxEnabled,
      required: true,
      detail: config.sandboxEnabled ? 'Configura KUOTA_SANDBOX=0 antes de cobrar dinero real.' : 'KUOTA_SANDBOX desactivado.'
    },
    {
      id: 'gateway_360pay_live',
      label: 'Pasarela 360 Pay en producción',
      ok: gatewayLive,
      required: true,
      detail: gatewayLive ? 'API key y endpoint de producción configurados.' : 'Define KUOTA_360PAY_API_KEY y KUOTA_360PAY_BASE_URL de producción.'
    },
    {
      id: 'postgres_live',
      label: 'PostgreSQL productivo conectado',
      ok: Boolean(process.env.DATABASE_URL) && dbPingOk,
      required: true,
      detail: Boolean(process.env.DATABASE_URL) && dbPingOk ? 'Conexión a DATABASE_URL verificada (SELECT 1).' : 'Configura DATABASE_URL apuntando a PostgreSQL administrado.'
    },
    {
      id: 'secrets_hardened',
      label: '5 secretos criptográficos (>=32 chars) en entorno',
      ok: secretsInEnv === coreSecretsEnv.length,
      required: true,
      detail: `${secretsInEnv}/${coreSecretsEnv.length} secretos presentes en variables de entorno.`
    },
    {
      id: 'https_public_origin',
      label: 'URL pública HTTPS de cobros y tienda',
      ok: httpsOrigin,
      required: true,
      detail: httpsOrigin ? `Origen público HTTPS activo (${new URL(config.payBaseUrl).origin}).` : 'Define KUOTA_PAY_BASE_URL con dominio HTTPS productivo.'
    },
    {
      id: 'cors_strict_prod',
      label: 'CORS explícito sin comodines (*)',
      ok: corsStrict,
      required: true,
      detail: corsStrict ? 'KUOTA_CORS_ORIGINS restringido a orígenes explícitos.' : 'Define KUOTA_CORS_ORIGINS con orígenes HTTPS exactos.'
    },
    {
      id: 'didit_kyc_live',
      label: 'KYC Biométrico Didit (API + Webhook + Workflow)',
      ok: diditReady,
      required: true,
      detail: diditReady ? 'Credenciales Didit KYC completas.' : 'Configura DIDIT_API_KEY, DIDIT_WEBHOOK_SECRET y DIDIT_WORKFLOW_ID.'
    },
    {
      id: 'reniec_dni_live',
      label: 'Consulta oficial RENIEC por DNI (API pagada)',
      ok: reniecReady,
      required: false,
      detail: reniecReady
        ? `Proveedor RENIEC activo (${reniecProviderName()}).`
        : 'Define KUOTA_RENIEC_API_TOKEN (Decolecta, apiperu.dev o Factiliza) para validar DNI en vivo.'
    },
    {
      id: 'sunat_ruc_paid_live',
      label: 'Consulta oficial SUNAT por RUC (API pagada)',
      ok: sunatPaidReady,
      required: false,
      detail: sunatPaidReady
        ? `Proveedor SUNAT pagado activo (${sunatPaidProviderName()}).`
        : 'Define KUOTA_RENIEC_API_TOKEN o KUOTA_SUNAT_API_TOKEN para evitar 429 en formalización RUC.'
    },
    {
      id: 'whatsapp_otp_live',
      label: 'OTP productivo (Meta WhatsApp Template / Twilio SMS)',
      ok: waOtpReady,
      required: false,
      detail: waOtpReady
        ? `Canal OTP activo (${whatsappCloudEnabled() ? 'Meta Cloud API Template' : 'Twilio SMS'}).`
        : 'Define WHATSAPP_PHONE_NUMBER_ID + WHATSAPP_ACCESS_TOKEN (+ WHATSAPP_OTP_TEMPLATE_NAME) o TWILIO_* para enviar OTP reales.'
    },
    {
      id: 'vision_ocr_live',
      label: 'Escáner OCR inteligente de DNI y vouchers (Visión IA)',
      ok: ocrCaps.live,
      required: false,
      detail: ocrCaps.live
        ? `Motor Visión IA activo (${ocrCaps.provider}).`
        : 'Define GEMINI_API_KEY o OPENAI_API_KEY para lectura automática de DNI y vouchers.'
    },
    {
      id: 'sentry_crash_monitoring',
      label: 'Monitoreo de crashes y excepciones (Sentry)',
      ok: sentryReady,
      required: false,
      detail: sentryReady
        ? 'SENTRY_DSN configurado (Envelope API activa con redacción PII).'
        : 'Opcional Nivel 1 (gratis): define SENTRY_DSN para alertas de crashes en producción.'
    },
    {
      id: 'play_integrity',
      label: 'Google Play Integrity (integridad del APK)',
      ok: playIntegrityReady,
      required: true,
      detail: playIntegrityReady
        ? `Google Play Integrity activo (modo: ${piMode}${piInternalAllowlist.certificates.length > 0 ? ` · ${piInternalAllowlist.certificates.length} cert(s) en allowlist interna` : ''}).`
        : 'Configura GOOGLE_PLAY_INTEGRITY_SA_JSON (y KUOTA_PLAY_INTEGRITY_MODE=warn|enforce) para validar el APK oficial en Play Store.'
    },
    {
      id: 'audit_hmac_valid',
      label: 'Integridad de bitácora HMAC-SHA256',
      ok: auditValid,
      required: true,
      detail: auditValid ? `Cadena íntegra (${auditChecked} eventos verificados).` : 'La cadena HMAC reportó inconsistencia; revisa /audit/verify.'
    },
    {
      id: 'sunat_ose_live',
      label: 'Emisor OSE/SUNAT para boletas reales (plataforma o por comercio)',
      ok: sunatOseReady,
      required: false,
      detail: sunatOseReady
        ? 'Credenciales OSE/SUNAT globales configuradas (además cada comercio puede cargar su propio token en PUT /billing).'
        : 'Opcional global: define NUBEFACT_API_URL + NUBEFACT_API_TOKEN o habilita que cada comercio formal cargue su propio token OSE en PUT /billing.'
    },
    {
      id: 'whatsapp_cloud_api',
      label: 'WhatsApp Business Cloud API (Meta) conectado',
      ok: waCloudReady,
      required: false,
      detail: waCloudReady
        ? 'Meta WhatsApp Cloud API activo en backend para el Agente IA.'
        : 'Configura WHATSAPP_PHONE_NUMBER_ID y WHATSAPP_ACCESS_TOKEN (o META_APP_ID + META_EMBEDDED_SIGNUP_CONFIG_ID).'
    },
    {
      id: 'ops_alerts_webhook',
      label: 'Alertas automáticas Ops (Slack / Discord / Webhook)',
      ok: opsAlertReady,
      required: false,
      detail: opsAlertReady ? 'Webhook de alertas críticas activo.' : 'Opcional: agrega KUOTA_OPS_ALERT_WEBHOOK_URL para recibir alertas DEGRADED.'
    },
    {
      id: 'payments_db_isolated',
      label: 'Credencial aislada de pagos (PAYMENTS_DATABASE_URL / kuota_payments_rw)',
      ok: paymentsDbIsolated && payDbPingOk,
      required: false,
      detail:
        paymentsDbIsolated && payDbPingOk
          ? 'Pool de pagos conectado con usuario dedicado de privilegio mínimo.'
          : 'Configura PAYMENTS_DATABASE_URL con un usuario miembro de kuota_payments_rw.'
    },
    {
      id: 'core_db_isolated',
      label: 'Credencial aislada del núcleo (DATABASE_URL / kuota_core_rw)',
      ok: coreDbLeastPrivilege,
      required: false,
      detail: coreDbLeastPrivilege
        ? 'Pool núcleo conectado con kuota_core_rw (sin acceso al esquema payments).'
        : 'Ejecuta migraciones pre-deploy con MIGRATE_DATABASE_URL y asigna kuota_core_rw a DATABASE_URL.'
    },
    {
      id: 'dual_control_rbac',
      label: 'Doble Control (Cuatro Ojos) y roles Admin separados (READ/OPS/SUPER)',
      ok: dualControlEnabled && adminRbacSeparated,
      required: false,
      detail:
        dualControlEnabled && adminRbacSeparated
          ? 'Doble control activo y tokens READ/OPS/SUPER segregados.'
          : 'Configura KUOTA_ADMIN_SECOND_TOKEN, KUOTA_ADMIN_READ_TOKEN y KUOTA_ADMIN_OPS_TOKEN.'
    },
    {
      id: 'mail_provider_live',
      label: 'Proveedor de correo transaccional (SMTP / Resend)',
      ok: mailReady,
      required: false,
      detail: mailReady
        ? 'Proveedor de correo configurado para Libro de Reclamaciones y avisos.'
        : 'Configura KUOTA_SMTP_URL o RESEND_API_KEY (+ KUOTA_MAIL_FROM).'
    },
    {
      id: 'scale_pg_pooler',
      label: 'Escala 5K · PostgreSQL Transaction Pooler (PgBouncer / Supavisor 6543)',
      ok: pgPoolerReady,
      required: false,
      detail: pgPoolerReady
        ? 'Pooler de transacciones activo (DATABASE_URL en modo pooler para serverless).'
        : 'Para 5,000+ comercios en Vercel apunta DATABASE_URL al Transaction Pooler (puerto 6543 / -pooler) con KUOTA_PG_PREFER_POOLER=1.'
    },
    {
      id: 'scale_upstash_redis',
      label: 'Escala 5K · Upstash Redis (rate limit distribuido + bus realtime)',
      ok: redisReady,
      required: false,
      detail: redisReady
        ? 'Upstash Redis REST activo para rate limiting fuera de PostgreSQL y difusión realtime.'
        : 'Define UPSTASH_REDIS_REST_URL + UPSTASH_REDIS_REST_TOKEN para liberar I/O de payments.rate_limit_buckets.'
    },
    {
      id: 'scale_media_storage',
      label: 'Escala 5K · Almacenamiento de fotos fuera de PostgreSQL (R2 / S3 / Blob)',
      ok: mediaExternalReady,
      required: false,
      detail: mediaExternalReady
        ? `Almacenamiento externo activo (${mediaProvider}).`
        : 'Configura Cloudflare R2 (KUOTA_S3_*) o BLOB_READ_WRITE_TOKEN para no inflar PostgreSQL con fotos de catálogo.'
    },
    {
      id: 'scale_fcm_push',
      label: 'Escala 5K · Push FCM HTTP v1 (alertas con app cerrada)',
      ok: fcmReady,
      required: false,
      detail: fcmReady
        ? 'FIREBASE_SERVICE_ACCOUNT_JSON configurado para notificaciones push instantáneas.'
        : 'Agrega FIREBASE_SERVICE_ACCOUNT_JSON para enviar alertas con sonido sin depender de polling.'
    }
  ];

  const requiredChecks = checks.filter((c) => c.required);
  const requiredPassed = requiredChecks.filter((c) => c.ok).length;
  const passed = checks.filter((c) => c.ok).length;
  const readyForLive = requiredPassed === requiredChecks.length;

  res.json({
    ready_for_live: readyForLive,
    mode: config.sandboxEnabled ? 'SANDBOX_BETA' : readyForLive ? 'PRODUCTION_LIVE' : 'PRODUCTION_PARTIAL',
    score_pct: Math.round((passed / checks.length) * 100),
    passed,
    total: checks.length,
    required_passed: requiredPassed,
    required_total: requiredChecks.length,
    checks,
    checked_at: nowIso()
  });
});

// ── v4.3 · Observabilidad SQL PostgreSQL (tamaño, conexiones, top tablas y pg_stat_statements) ─
internalRouter.get('/ops/db-stats', async (_req, res) => {
  let dbSizeBytes = 0;
  let dbSizePretty = 'N/D';
  try {
    const sz = (await coreDb
      .prepare('SELECT pg_database_size(current_database())::bigint AS bytes, pg_size_pretty(pg_database_size(current_database())) AS pretty')
      .get()) as { bytes: number; pretty: string } | undefined;
    dbSizeBytes = Number(sz?.bytes || 0);
    dbSizePretty = sz?.pretty || 'N/D';
  } catch {
    /* fallback seguro para PGlite / roles restringidos */
  }

  let connections = { total: 1, active: 1 };
  try {
    const conn = (await coreDb
      .prepare(
        "SELECT count(*)::int AS total, count(*) FILTER (WHERE state = 'active')::int AS active FROM pg_stat_activity WHERE datname = current_database()"
      )
      .get()) as { total: number; active: number } | undefined;
    if (conn) connections = { total: Number(conn.total || 0), active: Number(conn.active || 0) };
  } catch {
    /* fallback seguro */
  }

  let topTables: Array<{ table_name: string; rows_est: number; total_bytes: number; size_pretty: string }> = [];
  try {
    topTables = (await coreDb
      .prepare(
        `SELECT relname AS table_name,
                n_live_tup::bigint AS rows_est,
                pg_total_relation_size(relid)::bigint AS total_bytes,
                pg_size_pretty(pg_total_relation_size(relid)) AS size_pretty
         FROM pg_stat_user_tables
         ORDER BY pg_total_relation_size(relid) DESC
         LIMIT 12`
      )
      .all()) as Array<{ table_name: string; rows_est: number; total_bytes: number; size_pretty: string }>;
  } catch {
    topTables = [];
  }

  let pgStatStatementsEnabled = false;
  let slowQueries: Array<{ query_sample: string; calls: number; mean_ms: number; total_ms: number; rows: number }> = [];
  try {
    slowQueries = (await coreDb
      .prepare(
        `SELECT left(query, 180) AS query_sample,
                calls::bigint AS calls,
                round(mean_exec_time::numeric, 2)::float8 AS mean_ms,
                round(total_exec_time::numeric, 1)::float8 AS total_ms,
                rows::bigint AS rows
         FROM pg_stat_statements
         WHERE query NOT ILIKE '%pg_stat_statements%'
         ORDER BY mean_exec_time DESC
         LIMIT 10`
      )
      .all()) as Array<{ query_sample: string; calls: number; mean_ms: number; total_ms: number; rows: number }>;
    pgStatStatementsEnabled = true;
  } catch {
    pgStatStatementsEnabled = false;
    slowQueries = [];
  }

  res.json({
    checked_at: nowIso(),
    pg_stat_statements_enabled: pgStatStatementsEnabled,
    db_size_pretty: dbSizePretty,
    db_size_bytes: dbSizeBytes,
    connections,
    top_tables: topTables,
    slow_queries: slowQueries
  });
});

// ── v4.6 · Monitor de errores 5xx (sin PII): picos, rutas más afectadas y últimos eventos ─────────
// v4.7: incluye historial persistente (24 h / 7 días / 30 días) que sobrevive a despliegues.
internalRouter.get('/ops/errors', async (_req, res) => {
  res.json(await errorMonitorReport());
});
