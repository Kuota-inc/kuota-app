// Frente 5 · Banderas de lanzamiento para apagar módulos fuera de lanzamiento sin borrar código.
// Todas valen 0 (apagadas) por defecto en producción (`NODE_ENV=production`).
// Agentic Commerce permanece encendido (`agentic_commerce: true`).
import type { Request, Response } from 'express';
import { isProdEnv } from './config.js';

export type LaunchFeatureKey =
  | 'cx_voice'
  | 'openpay'
  | 'openwa'
  | 'face_match'
  | 'tiktok'
  | 'office'
  | 'archify'
  | 'credit';

interface LaunchFeatureMeta {
  env: string;
  label: string;
  defaultInNonProd: boolean;
}

export const LAUNCH_FEATURES: Record<LaunchFeatureKey, LaunchFeatureMeta> = {
  cx_voice: {
    env: 'KUOTA_FEATURE_CX_VOICE',
    label: 'Kuota CX Voz',
    defaultInNonProd: false
  },
  openpay: {
    env: 'KUOTA_FEATURE_OPENPAY',
    label: 'Openpay',
    defaultInNonProd: true
  },
  openwa: {
    env: 'KUOTA_FEATURE_OPENWA',
    label: 'OpenWA',
    defaultInNonProd: false
  },
  face_match: {
    env: 'KUOTA_FEATURE_FACE_MATCH',
    label: 'Verificación facial local',
    defaultInNonProd: false
  },
  tiktok: {
    env: 'KUOTA_FEATURE_TIKTOK',
    label: 'TikTok Shop',
    defaultInNonProd: false
  },
  office: {
    env: 'KUOTA_FEATURE_OFFICE',
    label: 'Kuota Office',
    defaultInNonProd: false
  },
  archify: {
    env: 'KUOTA_FEATURE_ARCHIFY',
    label: 'Archify',
    defaultInNonProd: false
  },
  credit: {
    env: 'KUOTA_FEATURE_CREDIT',
    label: 'Crédito Kuota',
    defaultInNonProd: true
  }
};

export function isLaunchFeatureEnabled(key: LaunchFeatureKey): boolean {
  const meta = LAUNCH_FEATURES[key];
  const raw = (process.env[meta.env] ?? '').trim().toLowerCase();
  if (raw === '1' || raw === 'true') return true;
  if (raw === '0' || raw === 'false') return false;
  if (isProdEnv()) return false;
  if (key === 'face_match') {
    const legacy = (process.env.FACE_MATCH_ENABLED ?? '').trim().toLowerCase();
    return legacy === '1' || legacy === 'true';
  }
  return meta.defaultInNonProd;
}

export interface PublicLaunchFeatures {
  cx_voice: boolean;
  openpay: boolean;
  openwa: boolean;
  face_match: boolean;
  tiktok: boolean;
  office: boolean;
  archify: boolean;
  credit: boolean;
  agentic_commerce: true;
}

export function getPublicLaunchFeatures(): PublicLaunchFeatures {
  return {
    cx_voice: isLaunchFeatureEnabled('cx_voice'),
    openpay: isLaunchFeatureEnabled('openpay'),
    openwa: isLaunchFeatureEnabled('openwa'),
    face_match: isLaunchFeatureEnabled('face_match'),
    tiktok: isLaunchFeatureEnabled('tiktok'),
    office: isLaunchFeatureEnabled('office'),
    archify: isLaunchFeatureEnabled('archify'),
    credit: isLaunchFeatureEnabled('credit'),
    agentic_commerce: true
  };
}

export function sendFeatureOff(res: Response, key: LaunchFeatureKey) {
  const meta = LAUNCH_FEATURES[key];
  return res.status(503).json({
    error: {
      code: 'FEATURE_OFF',
      message: `El módulo ${meta.label} está desactivado en este entorno de lanzamiento.`
    }
  });
}

export function featureOffHandler(key: LaunchFeatureKey) {
  return (_req: Request, res: Response) => {
    sendFeatureOff(res, key);
  };
}
