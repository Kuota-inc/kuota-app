// Catálogo de productos del comercio: tope y lectura de CSV. El servidor decide qué se acepta.
export const MAX_PRODUCTS = 50;
export const MAX_NAME_LENGTH = 80;
export const MAX_PRICE_CENTS = 1_000_000_00; // S/ 1 000 000
export const MAX_CSV_CHARS = 20_000;

export interface CsvProduct { name: string; price_cents: number }
export interface CsvSkip { line: number; reason: string }

/** "12", "12.5", "12,50", "S/ 1,250.00", "1.250,00" → céntimos enteros; null si no es un precio válido. */
export function parsePriceToCents(raw: string): number | null {
  let t = raw.replace(/s\/\.?/i, '').replace(/\s/g, '');
  if (!/^\d[\d.,]*$/.test(t)) return null;
  const lastDot = t.lastIndexOf('.');
  const lastComma = t.lastIndexOf(',');
  const decSep = Math.max(lastDot, lastComma);
  let intPart = t;
  let frac = '';
  if (decSep >= 0) {
    const after = t.slice(decSep + 1);
    // Con 1–2 dígitos después del último separador es decimal; con 3 es separador de miles.
    if (after.length >= 1 && after.length <= 2) {
      intPart = t.slice(0, decSep);
      frac = after;
    }
  }
  intPart = intPart.replace(/[.,]/g, '');
  if (!/^\d+$/.test(intPart)) return null;
  const cents = Number(intPart) * 100 + Number((frac + '00').slice(0, 2));
  return Number.isSafeInteger(cents) ? cents : null;
}

/** Separa "nombre;precio", "nombre,precio" o "nombre<TAB>precio" usando el último separador de la línea. */
function splitLine(line: string): [string, string] | null {
  const delim = line.includes('\t') ? '\t' : line.includes(';') ? ';' : ',';
  const at = line.lastIndexOf(delim);
  if (at <= 0) return null;
  return [line.slice(0, at).trim().replace(/^"|"$/g, '').trim(), line.slice(at + 1).trim().replace(/^"|"$/g, '').trim()];
}

export function parseCatalogCsv(text: string): { products: CsvProduct[]; skipped: CsvSkip[] } {
  const products: CsvProduct[] = [];
  const skipped: CsvSkip[] = [];
  const seen = new Set<string>();
  const lines = text.replace(/^﻿/, '').split(/\r?\n/);
  lines.forEach((raw, idx) => {
    const line = raw.trim();
    if (!line) return;
    const n = idx + 1;
    const parts = splitLine(line);
    if (!parts) return void skipped.push({ line: n, reason: 'Usa el formato nombre;precio.' });
    const [name, priceText] = parts;
    const cents = parsePriceToCents(priceText);
    // Encabezado ("nombre;precio"): solo se tolera en la primera línea con contenido.
    if (cents === null && products.length === 0 && skipped.length === 0 && /^(nombre|producto)/i.test(name)) return;
    if (name.length < 2) return void skipped.push({ line: n, reason: 'Falta el nombre del producto.' });
    if (name.length > MAX_NAME_LENGTH) return void skipped.push({ line: n, reason: `El nombre supera ${MAX_NAME_LENGTH} caracteres.` });
    if (cents === null || cents <= 0) return void skipped.push({ line: n, reason: 'El precio debe ser mayor a S/ 0.' });
    if (cents > MAX_PRICE_CENTS) return void skipped.push({ line: n, reason: 'El precio es demasiado alto.' });
    const key = name.toLowerCase();
    if (seen.has(key)) return void skipped.push({ line: n, reason: 'Producto repetido en el archivo.' });
    seen.add(key);
    products.push({ name, price_cents: cents });
  });
  return { products, skipped };
}
