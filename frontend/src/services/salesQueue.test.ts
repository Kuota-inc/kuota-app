import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSalesQueue, type IngestResult, type QueueStorage } from './salesQueue.ts';

const mem = (): QueueStorage => {
  const m = new Map<string, string>();
  return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => void m.set(k, v) };
};
const sale = (id: string, cents = 1000) => ({ client_id: id, source: 'YAPE' as const, amount_cents: cents, payer_name: null, operation_ref: null, app_package: 'p', device_ts: '2026-11-30T12:00:00Z' });
const ok = (b: { client_id: string }[]): IngestResult[] => b.map((x) => ({ client_id: x.client_id, status: 'CREATED' }));

test('no encola dos veces el mismo aviso', () => {
  const q = createSalesQueue({ storage: mem(), send: async (b) => ok(b) });
  assert.equal(q.enqueue(sale('a')), true);
  assert.equal(q.enqueue(sale('a')), false);
  assert.equal(q.pending(), 1);
});

test('sin red conserva las ventas y al volver la red las envía una sola vez', async () => {
  let online = false;
  let sent = 0;
  const q = createSalesQueue({
    storage: mem(),
    send: async (b) => {
      if (!online) throw new Error('sin red');
      sent += b.length;
      return ok(b);
    }
  });
  q.enqueue(sale('a'));
  q.enqueue(sale('b'));
  const off = await q.flush();
  assert.deepEqual([off.failed, off.pending, sent], [true, 2, 0]);
  online = true;
  const on = await q.flush();
  assert.deepEqual([on.failed, on.created, on.pending, sent], [false, 2, 0, 2]);
  assert.equal((await q.flush()).created, 0, 'ya no queda nada por enviar');
});

test('un envío en curso no se duplica', async () => {
  let calls = 0;
  const q = createSalesQueue({ storage: mem(), send: async (b) => { calls++; await new Promise((r) => setTimeout(r, 10)); return ok(b); } });
  q.enqueue(sale('a'));
  const [x, y] = await Promise.all([q.flush(), q.flush()]);
  assert.equal(calls, 1);
  assert.equal(x, y);
});

test('duplicadas y rechazadas salen de la cola; lo que el servidor no responde se queda', async () => {
  const q = createSalesQueue({
    storage: mem(),
    send: async (b) => {
      const all: IngestResult[] = [{ client_id: 'a', status: 'DUPLICATE' }, { client_id: 'b', status: 'REJECTED', reason: 'AMOUNT' }];
      return all.filter((r) => b.some((x) => x.client_id === r.client_id));
    }
  });
  ['a', 'b', 'c'].forEach((id) => q.enqueue(sale(id)));
  const r = await q.flush();
  assert.deepEqual([r.duplicates, r.rejected, r.pending], [1, 1, 1]);
});

test('un lote mal formado se descarta y no bloquea a los demás', async () => {
  let n = 0;
  const q = createSalesQueue({
    storage: mem(),
    batchSize: 1,
    send: async (b) => {
      if (n++ === 0) throw Object.assign(new Error('422'), { retry: false });
      return ok(b);
    }
  });
  q.enqueue(sale('bad'));
  q.enqueue(sale('good'));
  const r = await q.flush();
  assert.deepEqual([r.rejected, r.created, r.pending], [1, 1, 0]);
});

test('lo que lleva más de siete días se descarta y el tope es de 200', async () => {
  let t = 0;
  const q = createSalesQueue({ storage: mem(), now: () => t, send: async (b) => ok(b), maxItems: 3 });
  for (const id of ['1', '2', '3', '4']) q.enqueue(sale(id));
  assert.equal(q.pending(), 3, 'se queda con las más recientes');
  t = 8 * 24 * 3_600_000;
  const r = await q.flush();
  assert.deepEqual([r.created, r.pending], [0, 0]);
});
