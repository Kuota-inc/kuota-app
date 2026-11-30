// Catálogo del Proveedor: validación de lo que escribe y lectura para él y para quien le compra.
import { v4 as uuidv4 } from 'uuid';
import { db } from '../db/database.js';

export const MAX_PROVIDER_PRODUCTS = 100;
export const MAX_VARIANTS = 20;
const MAX_UNIT_PRICE_CENTS = 10_000_000; // S/ 100,000 por unidad
const MAX_MIN_QTY = 10_000;

export interface ProductInput {
  name: string;
  price_cents: number;
  min_qty: number;
  status: 'ACTIVE' | 'PAUSED';
  variants: string[];
}

const clean = (v: unknown, max: number) =>
  typeof v === 'string' ? v.replace(/[\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max) : '';

/** Valida el cuerpo de un producto. `partial` permite omitir campos (PATCH). */
export function parseProduct(body: any, partial = false): { ok: true; value: Partial<ProductInput> } | { ok: false; message: string } {
  const b = body ?? {};
  const out: Partial<ProductInput> = {};
  if (!partial || b.name !== undefined) {
    const name = clean(b.name, 80);
    if (!name) return { ok: false, message: 'Escribe el nombre del producto.' };
    out.name = name;
  }
  if (!partial || b.price_cents !== undefined) {
    if (!Number.isInteger(b.price_cents) || b.price_cents <= 0 || b.price_cents > MAX_UNIT_PRICE_CENTS) {
      return { ok: false, message: 'El precio no es válido.' };
    }
    out.price_cents = b.price_cents;
  }
  if (!partial || b.min_qty !== undefined) {
    const q = b.min_qty === undefined ? 1 : b.min_qty;
    if (!Number.isInteger(q) || q < 1 || q > MAX_MIN_QTY) return { ok: false, message: 'El pedido mínimo debe ser un número entero de 1 a 10000.' };
    out.min_qty = q;
  }
  if (b.status !== undefined) {
    if (b.status !== 'ACTIVE' && b.status !== 'PAUSED') return { ok: false, message: 'Estado no válido.' };
    out.status = b.status;
  } else if (!partial) out.status = 'ACTIVE';
  if (!partial || b.variants !== undefined) {
    const raw = b.variants === undefined ? [] : b.variants;
    if (!Array.isArray(raw) || raw.length > MAX_VARIANTS) return { ok: false, message: `Máximo ${MAX_VARIANTS} variantes por producto.` };
    const seen = new Set<string>();
    const variants: string[] = [];
    for (const v of raw) {
      const name = clean(v, 40);
      if (!name) return { ok: false, message: 'Una variante no puede estar vacía.' };
      if (seen.has(name.toLowerCase())) return { ok: false, message: `La variante «${name}» está repetida.` };
      seen.add(name.toLowerCase());
      variants.push(name);
    }
    out.variants = variants;
  }
  return { ok: true, value: out };
}

export interface CatalogProduct {
  id: string;
  name: string;
  price_cents: number;
  min_qty: number;
  status: 'ACTIVE' | 'PAUSED';
  variants: { id: string; name: string }[];
}

async function withVariants(rows: any[]): Promise<CatalogProduct[]> {
  if (rows.length === 0) return [];
  const vars = (await db.prepare(
    `SELECT id, product_id, name FROM provider_product_variants WHERE product_id IN (${rows.map(() => '?').join(',')}) ORDER BY position, name`
  ).all(...rows.map((r) => r.id))) as any[];
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    price_cents: Number(r.price_cents),
    min_qty: Number(r.min_qty),
    status: r.status,
    variants: vars.filter((v) => v.product_id === r.id).map((v) => ({ id: v.id, name: v.name }))
  }));
}

export async function listProducts(providerId: string, onlyActive = false): Promise<CatalogProduct[]> {
  const rows = (await db.prepare(
    `SELECT id, name, price_cents, min_qty, status FROM provider_products
     WHERE provider_id = ? AND deleted_at IS NULL ${onlyActive ? "AND status = 'ACTIVE'" : ''}
     ORDER BY created_at DESC, id LIMIT ${MAX_PROVIDER_PRODUCTS}`
  ).all(providerId)) as any[];
  return withVariants(rows);
}

export async function getProduct(providerId: string, productId: string): Promise<CatalogProduct | null> {
  const rows = (await db.prepare(
    'SELECT id, name, price_cents, min_qty, status FROM provider_products WHERE id = ? AND provider_id = ? AND deleted_at IS NULL'
  ).all(productId, providerId)) as any[];
  return (await withVariants(rows))[0] ?? null;
}

async function setVariants(productId: string, names: string[]) {
  await db.prepare('DELETE FROM provider_product_variants WHERE product_id = ?').run(productId);
  let pos = 0;
  for (const name of names) {
    await db.prepare('INSERT INTO provider_product_variants (id, product_id, name, position) VALUES (?, ?, ?, ?)').run('pvr_' + uuidv4().substring(0, 10), productId, name, pos++);
  }
}

/** Crea el producto. Devuelve null si el proveedor ya llegó al tope. */
export async function createProduct(providerId: string, input: ProductInput): Promise<CatalogProduct | null> {
  return db.tx(async () => {
    await db.lock('provider-products:' + providerId);
    const n = (await db.prepare('SELECT count(*) AS n FROM provider_products WHERE provider_id = ? AND deleted_at IS NULL').get(providerId)) as { n: number | string };
    if (Number(n.n) >= MAX_PROVIDER_PRODUCTS) return null;
    const id = 'ppr_' + uuidv4().substring(0, 10);
    await db.prepare('INSERT INTO provider_products (id, provider_id, name, price_cents, min_qty, status) VALUES (?, ?, ?, ?, ?, ?)')
      .run(id, providerId, input.name, input.price_cents, input.min_qty, input.status);
    await setVariants(id, input.variants);
    return getProduct(providerId, id);
  });
}

export async function updateProduct(providerId: string, productId: string, patch: Partial<ProductInput>): Promise<CatalogProduct | null> {
  return db.tx(async () => {
    const cur = await getProduct(providerId, productId);
    if (!cur) return null;
    await db.prepare('UPDATE provider_products SET name = ?, price_cents = ?, min_qty = ?, status = ?, updated_at = utc_now_text() WHERE id = ?')
      .run(patch.name ?? cur.name, patch.price_cents ?? cur.price_cents, patch.min_qty ?? cur.min_qty, patch.status ?? cur.status, productId);
    if (patch.variants) await setVariants(productId, patch.variants);
    return getProduct(providerId, productId);
  });
}

export async function deleteProduct(providerId: string, productId: string): Promise<boolean> {
  const r = await db.prepare("UPDATE provider_products SET deleted_at = utc_now_text() WHERE id = ? AND provider_id = ? AND deleted_at IS NULL").run(productId, providerId);
  return (r.changes ?? 0) > 0;
}
