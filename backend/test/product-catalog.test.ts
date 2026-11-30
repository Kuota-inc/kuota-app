// Catálogo de productos: tope de 50, importación CSV validada por el servidor.
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';


const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kuota-catalog-'));
process.env.KUOTA_DEV_SECRETS_FILE = path.join(tmp, 'secrets.json');
process.env.NODE_ENV = 'test';
process.env.KUOTA_REQUIRE_MERCHANT_TOKEN = '1';

const { useTestDatabase } = await import('./helpers.js');
const dropTestDatabase = await useTestDatabase();
const { createApp } = await import('../src/app.js');
const { closeDatabases, db } = await import('../src/db/database.js');
const { resetRateLimits } = await import('../src/security/guards.js');

let base = '';
let server: ReturnType<Awaited<ReturnType<typeof createApp>>['listen']>;
before(async () => {
  const app = await createApp();
  await new Promise<void>((resolve) => { server = app.listen(0, () => resolve()); });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`;
});
after(async () => {
  server?.close();
  await closeDatabases();
  await dropTestDatabase();
  fs.rmSync(tmp, { recursive: true, force: true });
});

type Json = Record<string, any>;
async function call(method: string, url: string, body?: unknown, extra: Record<string, string> = {}) {
  const res = await fetch(`${base}${url}`, { method, headers: { 'Content-Type': 'application/json', ...extra }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, body: (text ? JSON.parse(text) : {}) as Json };
}
const PIN = '582947';
async function merchant(dni: string, fullName: string, phone: string) {
  const device = 'catalog_dev_' + crypto.randomBytes(4).toString('hex');
  const sid = (await call('POST', '/onboarding/sessions', { role: 'MERCHANT', device_id: device, accepted_terms_version: '2026.1', accepted_privacy_version: '2026.1' })).body.session_id;
  await call('POST', `/onboarding/sessions/${sid}/merchant-identity`, { account_type: 'PERSONAL', dni, full_name: fullName, phone, whatsapp_opt_in: true });
  await call('PUT', `/onboarding/sessions/${sid}/merchant-activity`, { category: 'FOOD', seniority_range: 'CONSOLIDATED', business_name: 'Tienda ' + dni });
  await call('PUT', `/onboarding/sessions/${sid}/products`, { products: [{ name: 'Pan', price_cents: 50, is_frequent: true }] });
  assert.equal((await call('POST', `/onboarding/sessions/${sid}/complete`, { business_name: 'Tienda ' + dni, phone })).status, 201);
  assert.equal((await call('POST', `/onboarding/sessions/${sid}/security-pin`, { pin: PIN })).status, 200);
  const login = await call('POST', '/auth/sessions', { pin: PIN, phone: `+51${phone}`, device_id: device });
  assert.equal(login.status, 201, JSON.stringify(login.body));
  return { 'X-Merchant-Id': login.body.merchant_id, 'X-Merchant-Token': login.body.identity_token, 'X-Device-Id': device } as Record<string, string>;
}

const { parsePriceToCents, parseCatalogCsv, MAX_PRODUCTS } = await import('../src/services/productCatalog.js');

describe('Lectura de precios y CSV', () => {
  test('precios en formatos peruanos comunes', () => {
    assert.equal(parsePriceToCents('12'), 1200);
    assert.equal(parsePriceToCents('12.5'), 1250);
    assert.equal(parsePriceToCents('12,50'), 1250);
    assert.equal(parsePriceToCents('S/ 1,250.00'), 125000);
    assert.equal(parsePriceToCents('1.250,00'), 125000);
    assert.equal(parsePriceToCents('1,250'), 125000);
    assert.equal(parsePriceToCents('abc'), null);
    assert.equal(parsePriceToCents('-3'), null);
    assert.equal(parsePriceToCents(''), null);
  });
  test('CSV: encabezado, comas decimales, repetidos y líneas inválidas', () => {
    const r = parseCatalogCsv('Nombre;Precio\nPan;1,50\n"Leche, entera";4.20\nPan;2\nSin precio;0\nX;3\nQueso,12.9\n');
    assert.deepEqual(r.products, [
      { name: 'Pan', price_cents: 150 },
      { name: 'Leche, entera', price_cents: 420 },
      { name: 'Queso', price_cents: 1290 }
    ]);
    assert.deepEqual(r.skipped.map((s) => s.line), [4, 5, 6]);
  });
});

describe('Catálogo: tope e importación', () => {
  test('alta manual con tope, precios enteros e importación sin pasarse del límite', async () => {
    resetRateLimits();
    const me = await merchant('73300040', 'PAZ ROJAS MARTA', '930300040');
    const other = await merchant('73300041', 'VEGA LUNA JOSE', '930300041');

    assert.equal((await call('POST', '/merchants/me/products', { name: 'Pan', price_cents: 12.5 }, me)).status, 422);
    assert.equal((await call('POST', '/merchants/me/products', { name: 'Pan', price_cents: 150 }, me)).status, 201);

    const before = (await call('GET', '/merchants/me/products', undefined, me)).body.length;
    assert.equal(before, 2, 'el producto del onboarding más el que acabo de crear');
    const rows = Array.from({ length: 60 }, (_, i) => `Producto ${i + 1};${i + 1}.00`);
    const imp = await call('POST', '/merchants/me/products/import', { csv: ['Pan;9', ...rows].join('\n') }, me);
    assert.equal(imp.status, 201, JSON.stringify(imp.body));
    assert.equal(imp.body.imported, MAX_PRODUCTS - before);
    assert.equal(imp.body.total, MAX_PRODUCTS);
    assert.ok(imp.body.skipped.some((s: Json) => /ya está en tu catálogo/.test(s.reason)));
    assert.ok(imp.body.skipped.some((s: Json) => /admite hasta 50/.test(s.reason)));

    const list = await call('GET', '/merchants/me/products', undefined, me);
    assert.equal(list.body.length, MAX_PRODUCTS);

    const full = await call('POST', '/merchants/me/products', { name: 'Uno más', price_cents: 100 }, me);
    assert.equal(full.status, 409);
    assert.equal(full.body.error.code, 'PRODUCT_LIMIT_REACHED');
    assert.equal((await call('POST', '/merchants/me/products/import', { csv: 'Otro;3' }, me)).status, 200);

    assert.equal((await call('POST', '/merchants/me/products/import', { csv: '' }, me)).status, 422);
    assert.equal((await call('POST', '/merchants/me/products/import', { csv: 'a'.repeat(30_000) }, me)).status, 413);
    const theirs = (await call('GET', '/merchants/me/products', undefined, other)).body as Json[];
    assert.equal(theirs.length, 1, 'solo su producto del onboarding');
    assert.ok(theirs.every((p) => p.price_cents === 50));
  });

  test('editar y borrar: validado, aislado por comercio y libera cupo', async () => {
    resetRateLimits();
    const me = await merchant('73300090', 'CRUZ LEON ROSA', '930300090');
    const other = await merchant('73300091', 'MEZA RIOS PABLO', '930300091');
    const mine = (await call('GET', '/merchants/me/products', undefined, me)).body[0];
    const path = `/merchants/me/products/${mine.id}`;

    const up = await call('PATCH', path, { name: '  Pan francés ', price_cents: 35 }, me);
    assert.equal(up.status, 200, JSON.stringify(up.body));
    assert.equal(up.body.name, 'Pan francés');
    assert.equal(up.body.price_cents, 35);
    assert.equal((await call('PATCH', path, { price_cents: 1.5 }, me)).status, 422);
    assert.equal((await call('PATCH', path, { price_cents: 0 }, me)).status, 422);
    assert.equal((await call('PATCH', path, { name: 'x' }, me)).status, 422);
    assert.equal((await call('PATCH', path, {}, me)).status, 422, 'sin cambios');
    assert.equal((await call('PATCH', path, { name: 'Robado' }, other)).status, 404, 'de otro comercio');
    assert.equal((await call('DELETE', path, undefined, other)).status, 404);

    assert.equal((await call('DELETE', path, undefined, me)).status, 204);
    assert.equal((await call('DELETE', path, undefined, me)).status, 404, 'ya borrado');
    assert.equal((await call('PATCH', path, { name: 'Otra vez' }, me)).status, 404);
    assert.deepEqual((await call('GET', '/merchants/me/products', undefined, me)).body, []);
    assert.equal((await call('POST', '/merchants/me/products', { name: 'Nuevo', price_cents: 100 }, me)).status, 201, 'el cupo se libera');
  });
});
