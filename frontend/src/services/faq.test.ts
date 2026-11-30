import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cachedFaq, FAQ_OFFLINE, fetchFaq, parseFaq } from './faq.ts';

const memory = () => {
  const m = new Map<string, string>();
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v) };
};
const ok = { items: [{ id: 'a', q: '¿Uno?', a: 'Uno.' }, { id: 'b', q: '', a: 'x' }, { nope: 1 }] };

test('parseFaq descarta ítems mal formados', () => {
  assert.deepEqual(parseFaq(ok), [{ id: 'a', q: '¿Uno?', a: 'Uno.' }]);
  assert.deepEqual(parseFaq(null), []);
  assert.deepEqual(parseFaq({ items: 'x' }), []);
});

test('con red: devuelve lo del servidor y lo guarda para después', async () => {
  const st = memory();
  assert.equal((await fetchFaq(async () => ok, st)).length, 1);
  assert.equal(cachedFaq(st)[0].id, 'a');
});

test('sin red: usa la última copia; sin copia, solo el camino a soporte', async () => {
  const st = memory();
  await fetchFaq(async () => ok, st);
  assert.equal((await fetchFaq(async () => { throw new Error('offline'); }, st))[0].id, 'a');
  assert.deepEqual(await fetchFaq(async () => { throw new Error('offline'); }, memory()), FAQ_OFFLINE);
});
