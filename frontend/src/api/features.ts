// Frente 5 · Lectura de banderas públicas desde GET /api/v1/public/features.
// Por defecto asume módulos fuera de lanzamiento apagados hasta confirmar con el servidor;
// Agentic Commerce siempre está encendido.
import { useEffect, useState } from 'react';
import { apiRequest } from './client';

export interface PublicLaunchFeatures {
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

export const DEFAULT_PUBLIC_FEATURES: PublicLaunchFeatures = {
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

let cachedFeatures: PublicLaunchFeatures | null = null;
let inflight: Promise<PublicLaunchFeatures> | null = null;

export async function fetchPublicFeatures(force = false): Promise<PublicLaunchFeatures> {
  if (!force && cachedFeatures) return cachedFeatures;
  if (!force && inflight) return inflight;

  inflight = apiRequest<{ features?: Partial<PublicLaunchFeatures> }>('/public/features')
    .then((res) => {
      const merged: PublicLaunchFeatures = {
        ...DEFAULT_PUBLIC_FEATURES,
        ...(res?.features ?? {}),
        agentic_commerce: true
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

export function usePublicFeatures(): PublicLaunchFeatures {
  const [features, setFeatures] = useState<PublicLaunchFeatures>(() => cachedFeatures ?? DEFAULT_PUBLIC_FEATURES);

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
