// RUC peruano: prefijo y dígito verificador (módulo 11 de SUNAT). Función pura, sin red.

const FACTORS = [5, 4, 3, 2, 7, 6, 5, 4, 3, 2];
// 10 persona natural, 15 y 17 natural extranjera, 20 persona jurídica.
const PREFIXES = new Set(['10', '15', '17', '20']);

export function isRucChecksumValid(input: string): boolean {
  const ruc = String(input).replace(/[\s\-.]/g, '');
  if (!/^\d{11}$/.test(ruc) || !PREFIXES.has(ruc.slice(0, 2))) return false;
  const sum = FACTORS.reduce((acc, f, i) => acc + Number(ruc[i]) * f, 0);
  const remainder = 11 - (sum % 11);
  const check = remainder === 10 ? 0 : remainder === 11 ? 1 : remainder;
  return Number(ruc[10]) === check;
}
