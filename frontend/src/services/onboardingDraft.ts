// Borrador local del registro (Actividad y Productos): si la persona cierra la app a medias,
// al volver a ese paso encuentra lo que ya había escrito. Vive solo en este teléfono, no lleva
// DNI, celular ni PIN, y se borra al guardar el paso en el servidor y al cerrar sesión.

export interface ActivityDraft {
  businessName: string;
  category: string;
  seniority: string;
}
export interface ProductDraftRow {
  name: string;
  price: string;
  is_frequent: boolean;
}

export const DRAFT_KEYS = { activity: 'kuota.draft.activity', products: 'kuota.draft.products' } as const;
const MAX_ROWS = 50;
const MAX_TEXT = 120;

export interface DraftStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

function defaultStorage(): DraftStorage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

function readJson(key: string, store: DraftStorage | null): unknown {
  try {
    const raw = store?.getItem(key);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function writeJson(key: string, value: unknown, store: DraftStorage | null) {
  try {
    store?.setItem(key, JSON.stringify(value));
  } catch {
    /* sin almacenamiento: el borrador dura hasta cerrar la app */
  }
}

const text = (v: unknown) => (typeof v === 'string' ? v.slice(0, MAX_TEXT) : '');

export function loadActivityDraft(store: DraftStorage | null = defaultStorage()): ActivityDraft | null {
  const d = readJson(DRAFT_KEYS.activity, store) as Record<string, unknown> | null;
  if (!d || typeof d !== 'object') return null;
  const draft = { businessName: text(d.businessName), category: text(d.category), seniority: text(d.seniority) };
  return draft.businessName || draft.category || draft.seniority ? draft : null;
}

export function saveActivityDraft(draft: ActivityDraft, store: DraftStorage | null = defaultStorage()) {
  writeJson(DRAFT_KEYS.activity, draft, store);
}

export function loadProductsDraft(store: DraftStorage | null = defaultStorage()): ProductDraftRow[] | null {
  const d = readJson(DRAFT_KEYS.products, store);
  if (!Array.isArray(d)) return null;
  const rows = d
    .slice(0, MAX_ROWS)
    .filter((r): r is Record<string, unknown> => !!r && typeof r === 'object')
    .map((r) => ({ name: text(r.name), price: text(r.price).slice(0, 12), is_frequent: r.is_frequent === true }));
  // Una sola fila vacía no es un borrador.
  return rows.some((r) => r.name.trim() || r.price.trim()) ? rows : null;
}

export function saveProductsDraft(rows: ProductDraftRow[], store: DraftStorage | null = defaultStorage()) {
  writeJson(DRAFT_KEYS.products, rows, store);
}

export function clearOnboardingDrafts(store: DraftStorage | null = defaultStorage()) {
  for (const key of Object.values(DRAFT_KEYS)) {
    try {
      store?.removeItem(key);
    } catch {
      /* nada que borrar */
    }
  }
}

export function clearDraft(kind: keyof typeof DRAFT_KEYS, store: DraftStorage | null = defaultStorage()) {
  try {
    store?.removeItem(DRAFT_KEYS[kind]);
  } catch {
    /* nada que borrar */
  }
}
