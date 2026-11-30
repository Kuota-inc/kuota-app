// Preguntas frecuentes: el servidor es la fuente (GET /faq). Se guarda la última copia para verlas sin red; si nunca
// se descargaron, solo se muestra el camino a soporte (no se duplica aquí el contenido).
export interface FaqItem {
  id: string;
  q: string;
  a: string;
}

const CACHE_KEY = 'kuota.faq.v1';

export const FAQ_OFFLINE: FaqItem[] = [
  { id: 'sin-red', q: 'No puedo ver las preguntas frecuentes', a: 'Las descargamos cuando hay conexión. Escríbenos por WhatsApp y te ayudamos.' }
];

/** Acepta solo ítems bien formados: una respuesta rara del servidor no debe romper la pantalla. */
export function parseFaq(data: unknown): FaqItem[] {
  const items = (data as { items?: unknown } | null)?.items;
  if (!Array.isArray(items)) return [];
  return items.filter(
    (x): x is FaqItem => !!x && typeof x.id === 'string' && typeof x.q === 'string' && typeof x.a === 'string' && x.q.length > 0 && x.a.length > 0
  );
}

export function cachedFaq(storage: Pick<Storage, 'getItem'> = localStorage): FaqItem[] {
  try {
    const items = parseFaq(JSON.parse(storage.getItem(CACHE_KEY) ?? 'null'));
    return items.length ? items : FAQ_OFFLINE;
  } catch {
    return FAQ_OFFLINE;
  }
}

export async function fetchFaq(
  get: () => Promise<unknown>,
  storage: Pick<Storage, 'getItem' | 'setItem'> = localStorage
): Promise<FaqItem[]> {
  try {
    const data = await get();
    const items = parseFaq(data);
    if (items.length) {
      try {
        storage.setItem(CACHE_KEY, JSON.stringify({ items }));
      } catch {
        /* sin almacenamiento */
      }
      return items;
    }
  } catch {
    /* sin red: se usa la última copia */
  }
  return cachedFaq(storage);
}
