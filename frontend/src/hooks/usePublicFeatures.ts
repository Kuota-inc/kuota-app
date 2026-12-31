// Frente 5 · Lectura pública de banderas de lanzamiento (GET /api/v1/public/features).
// Permite ocultar en la app cualquier botón o pestaña que lleve a un módulo apagado.
import { useEffect, useState } from 'react';
import { apiRequest } from '../api/client';

export interface PublicFeatures {
  cx_voice: boolean;
  openpay: boolean;
  openwa: boolean;
  face_match: boolean;
  tiktok: boolean;
  office: boolean;
  archify: boolean;
  credit: boolean;
  agentic_commerce: boolean;
}

export const DEFAULT_PUBLIC_FEATURES: PublicFeatures = {
  cx_voice: false,
  openpay: false,
  openwa: false,
  face_match: false,
  tiktok: false,
  office: false,
  archify: false,
  credit: false,
  agentic_commerce: true
};

let cachedFeatures: PublicFeatures | null = null;
let inflight: Promise<PublicFeatures> | null = null;

export async function fetchPublicFeatures(force = false): Promise<PublicFeatures> {
  if (!force && cachedFeatures) return cachedFeatures;
  if (!force && inflight) return inflight;
  inflight = apiRequest<Partial<PublicFeatures>>('/public/features')
    .then((res) => {
      const merged: PublicFeatures = {
        cx_voice: Boolean(res?.cx_voice),
        openpay: Boolean(res?.openpay),
        openwa: Boolean(res?.openwa),
        face_match: Boolean(res?.face_match),
        tiktok: Boolean(res?.tiktok),
        office: Boolean(res?.office),
        archify: Boolean(res?.archify),
        credit: Boolean(res?.credit),
        agentic_commerce: res?.agentic_commerce !== false
      };
      cachedFeatures = merged;
      return merged;
    })
    .catch(() => cachedFeatures ?? DEFAULT_PUBLIC_FEATURES)
    .finally(() => {
      inflight = null;
    });
  return inflight;
}

export function usePublicFeatures(): PublicFeatures {
  const [features, setFeatures] = useState<PublicFeatures>(() => cachedFeatures ?? DEFAULT_PUBLIC_FEATURES);

  useEffect(() => {
    let alive = true;
    void fetchPublicFeatures().then((f) => {
      if (alive) setFeatures(f);
    });
    return () => {
      alive = false;
    };
  }, []);

  return features;
}
