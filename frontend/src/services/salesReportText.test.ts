import { test } from 'node:test';
import assert from 'node:assert/strict';
import { presetRange, reportText } from './salesReportText.ts';

test('rangos: últimos 7 días, este mes y mes anterior (incluye cambio de año)', () => {
  assert.deepEqual(presetRange('week', '2026-03-10'), { from: '2026-03-04', to: '2026-03-10' });
  assert.deepEqual(presetRange('month', '2026-03-10'), { from: '2026-03-01', to: '2026-03-10' });
  assert.deepEqual(presetRange('prev', '2026-03-10'), { from: '2026-02-01', to: '2026-02-28' });
  assert.deepEqual(presetRange('prev', '2026-01-05'), { from: '2025-12-01', to: '2025-12-31' });
  assert.deepEqual(presetRange('week', '2026-01-03'), { from: '2025-12-28', to: '2026-01-03' });
});

test('texto de WhatsApp: separa comprobado de declarado y singulariza', () => {
  const t = reportText({
    from: '2026-03-01', to: '2026-03-10', count: 1, total_cents: 12550, avg_ticket_cents: 12550,
    verified: { count: 0, total_cents: 0 }, declared: { count: 1, total_cents: 12550 }, by_day: []
  }, 'Bodega Ana');
  assert.match(t, /Bodega Ana/);
  assert.match(t, /Del 01\/03\/2026 al 10\/03\/2026/);
  assert.match(t, /en 1 venta$/m);
  assert.match(t, /Declarado, sin comprobar: S\/\s?125[.,]50 \(1\)/);
  assert.match(t, /Comprobado: S\/\s?0[.,]00 \(0\)/);
});
