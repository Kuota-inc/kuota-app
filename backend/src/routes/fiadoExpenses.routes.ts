// Rutas de Cuaderno de Fiado (Cuentas por Cobrar) y Gastos Diarios (Kuota App v3.9).
import { Router } from 'express';
import { getMerchantProfile } from '../security/merchantContext.js';
import {
  cancelReceivable,
  createExpense,
  createReceivable,
  deleteExpense,
  listExpenses,
  listReceivables,
  recordReceivablePayment,
  sendReceivableReminder
} from '../services/fiadoAndExpenses.service.js';

export const fiadoExpensesRouter = Router();

// ── Cuaderno de Fiado / Cuentas por Cobrar ──
fiadoExpensesRouter.get('/receivables', async (req, res) => {
  const merchant = (await getMerchantProfile(req)) as Record<string, any>;
  const raw = String(req.query?.status || 'open').toLowerCase();
  const filter = raw === 'paid' || raw === 'all' ? raw : 'open';
  res.json(await listReceivables(merchant.id, filter));
});

fiadoExpensesRouter.post('/receivables', async (req, res) => {
  const merchant = (await getMerchantProfile(req)) as Record<string, any>;
  const item = await createReceivable(merchant.id, {
    customer_name: req.body?.customer_name,
    customer_phone: req.body?.customer_phone,
    concept: req.body?.concept,
    total_cents: Number(req.body?.total_cents),
    due_date: req.body?.due_date
  });
  res.status(201).json({ receivable: item });
});

fiadoExpensesRouter.post('/receivables/:id/payments', async (req, res) => {
  const merchant = (await getMerchantProfile(req)) as Record<string, any>;
  const out = await recordReceivablePayment(merchant.id, String(req.params.id), {
    amount_cents: req.body?.amount_cents !== undefined ? Number(req.body.amount_cents) : undefined,
    channel: req.body?.channel,
    note: req.body?.note
  });
  res.status(201).json(out);
});

fiadoExpensesRouter.post('/receivables/:id/remind', async (req, res) => {
  const merchant = (await getMerchantProfile(req)) as Record<string, any>;
  const out = await sendReceivableReminder(merchant.id, String(req.params.id));
  res.json(out);
});

fiadoExpensesRouter.delete('/receivables/:id', async (req, res) => {
  const merchant = (await getMerchantProfile(req)) as Record<string, any>;
  res.json(await cancelReceivable(merchant.id, String(req.params.id)));
});

// ── Gastos Diarios ──
fiadoExpensesRouter.get('/expenses', async (req, res) => {
  const merchant = (await getMerchantProfile(req)) as Record<string, any>;
  const rawPeriod = String(req.query?.period || 'today').toLowerCase();
  const period = rawPeriod === 'week' || rawPeriod === 'month' ? rawPeriod : 'today';
  const date = typeof req.query?.date === 'string' ? req.query.date : undefined;
  res.json(await listExpenses(merchant.id, { date, period }));
});

fiadoExpensesRouter.post('/expenses', async (req, res) => {
  const merchant = (await getMerchantProfile(req)) as Record<string, any>;
  const item = await createExpense(merchant.id, {
    category: req.body?.category,
    description: req.body?.description,
    amount_cents: Number(req.body?.amount_cents),
    channel: req.body?.channel,
    occurred_at: req.body?.occurred_at,
    tags: req.body?.tags,
    note: req.body?.note
  });
  res.status(201).json({ expense: item });
});

fiadoExpensesRouter.delete('/expenses/:id', async (req, res) => {
  const merchant = (await getMerchantProfile(req)) as Record<string, any>;
  res.json(await deleteExpense(merchant.id, String(req.params.id)));
});
