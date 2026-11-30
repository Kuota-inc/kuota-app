import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DRAFT_KEYS,
  clearDraft,
  clearOnboardingDrafts,
  loadActivityDraft,
  loadProductsDraft,
  saveActivityDraft,
  saveProductsDraft,
  type DraftStorage
} from './onboardingDraft.ts';

function memory(): DraftStorage & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (k) => data.get(k) ?? null,
    setItem: (k, v) => void data.set(k, v),
    removeItem: (k) => void data.delete(k)
  };
}

test('actividad: se guarda y se recupera tal cual', () => {
  const s = memory();
  assert.equal(loadActivityDraft(s), null);
  saveActivityDraft({ businessName: 'Bodega San Martín', category: 'FOOD', seniority: 'GROWING' }, s);
  assert.deepEqual(loadActivityDraft(s), { businessName: 'Bodega San Martín', category: 'FOOD', seniority: 'GROWING' });
});

test('productos: se recupera y una fila vacía sola no cuenta como borrador', () => {
  const s = memory();
  saveProductsDraft([{ name: '', price: '', is_frequent: false }], s);
  assert.equal(loadProductsDraft(s), null);
  saveProductsDraft([{ name: 'Pan', price: '0.50', is_frequent: true }, { name: '', price: '', is_frequent: false }], s);
  assert.deepEqual(loadProductsDraft(s), [
    { name: 'Pan', price: '0.50', is_frequent: true },
    { name: '', price: '', is_frequent: false }
  ]);
});

test('un borrador corrupto o con formas raras se ignora sin romper', () => {
  const s = memory();
  s.setItem(DRAFT_KEYS.activity, '{no es json');
  s.setItem(DRAFT_KEYS.products, '{"a":1}');
  assert.equal(loadActivityDraft(s), null);
  assert.equal(loadProductsDraft(s), null);
  s.setItem(DRAFT_KEYS.products, JSON.stringify([null, 5, { name: 7, price: {}, is_frequent: 'si' }, { name: 'x'.repeat(500), price: '1' }]));
  const rows = loadProductsDraft(s)!;
  assert.equal(rows.length, 2);
  assert.equal(rows[0].name, '');
  assert.equal(rows[0].is_frequent, false);
  assert.equal(rows[1].name.length, 120);
});

test('no restaura más de 50 filas', () => {
  const s = memory();
  saveProductsDraft(Array.from({ length: 80 }, (_, i) => ({ name: `P${i}`, price: '1', is_frequent: false })), s);
  assert.equal(loadProductsDraft(s)!.length, 50);
});

test('borrar: por paso y todo junto', () => {
  const s = memory();
  saveActivityDraft({ businessName: 'A', category: 'FOOD', seniority: 'STARTING' }, s);
  saveProductsDraft([{ name: 'Pan', price: '1', is_frequent: false }], s);
  clearDraft('activity', s);
  assert.equal(loadActivityDraft(s), null);
  assert.notEqual(loadProductsDraft(s), null);
  clearOnboardingDrafts(s);
  assert.equal(s.data.size, 0);
});

test('sin almacenamiento disponible no lanza', () => {
  assert.equal(loadActivityDraft(null), null);
  assert.doesNotThrow(() => saveProductsDraft([], null));
  assert.doesNotThrow(() => clearOnboardingDrafts(null));
});
