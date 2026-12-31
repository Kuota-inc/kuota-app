// Frente 5 · Banderas de lanzamiento (Modo Lanzamiento · 12 comercios reales).
// Todas las banderas tienen valor por defecto 0 (apagado) en producción (NODE_ENV=production).
// Fuera de producción quedan encendidas salvo que se fijen explícitamente en 0/false,
// para preservar las pruebas de desarrollo y poder probar el apagado con env=0 o NODE_ENV=production.
import type { NextFunction, Request, Response } from 'express';
import { isProductionEnv } from './config.js';

export type LaunchFeatureKey =
  | 'CX_VOICE'
  | 'OPENPAY'
  | 'OPENWA'
  | 'FACE_MATCH'
  | 'TIKTOK'
  | 'OFFICE'
  | 'ARCHIFY'
  | 'CREDIT';

export const LAUNCH_FEATURE_ENV: Record<LaunchFeatureKey, string> = {
  CX_VOICE: 'KUOTA_FEATURE_CX_VOICE',
  OPENPAY: 'KUOTA_FEATURE_OPENPAY',
  OPENWA: 'KUOTA_FEATURE_OPENWA',
  FACE_MATCH: 'KUOTA_FEATURE_FACE_MATCH',
  TIKTOK: 'KUOTA_FEATURE_TIKTOK',
  OFFICE: 'KUOTA_FEATURE_OFFICE',
  ARCHIFY: 'KUOTA_FEATURE_ARCHIFY',
  CREDIT: 'KUOTA_FEATURE_CREDIT'
};

const FEATURE_LABELS_ES: Record<LaunchFeatureKey, string> = {
  CX_VOICE: 'Kuota CX Voz',
  OPENPAY: 'Openpay',
  OPENWA: 'OpenWA',
  FACE_MATCH: 'Cotejo facial secundario',
  TIKTOK: 'Integración TikTok',
  OFFICE: 'Kuota Office',
  ARCHIFY: 'Kuota Archify',
  CREDIT: 'Crédito y líneas BNPL'
};

export function isLaunchFeatureEnabled(feature: LaunchFeatureKey): boolean {
  const envName = LAUNCH_FEATURE_ENV[feature];
  const raw = (process.env[envName] ?? '').trim().toLowerCase();
  if (raw === '1' || raw === 'true' || raw === 'on') return true;
  if (raw === '0' || raw === 'false' || raw === 'off') return false;
  // Por defecto: 0 (apagado) en producción; 1 fuera de producción.
  return !isProductionEnv();
}

export interface PublicFeaturesPayload {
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

export function getPublicFeatures(): PublicFeaturesPayload {
  return {
    cx_voice: isLaunchFeatureEnabled('CX_VOICE'),
    openpay: isLaunchFeatureEnabled('OPENPAY'),
    openwa: isLaunchFeatureEnabled('OPENWA'),
    face_match: isLaunchFeatureEnabled('FACE_MATCH'),
    tiktok: isLaunchFeatureEnabled('TIKTOK'),
    office: isLaunchFeatureEnabled('OFFICE'),
    archify: isLaunchFeatureEnabled('ARCHIFY'),
    credit: isLaunchFeatureEnabled('CREDIT'),
    // Agentic Commerce se mantiene siempre prendido en lanzamiento (sin costo fijo y argumento de venta).
    agentic_commerce: true
  };
}

export function featureOffResponse(res: Response, feature: LaunchFeatureKey) {
  const label = FEATURE_LABELS_ES[feature];
  return res.status(503).json({
    error: {
      code: 'FEATURE_OFF',
      message: `${label} no está habilitado en esta etapa de lanzamiento de Kuota.`
    }
  });
}

export function featureOffMiddleware(feature: LaunchFeatureKey) {
  return (_req: Request, res: Response) => {
    return featureOffResponse(res, feature);
  };
}

export function requireLaunchFeature(feature: LaunchFeatureKey) {
  return (_req: Request, res: Response, next: NextFunction) => {
    if (!isLaunchFeatureEnabled(feature)) {
      return featureOffResponse(res, feature);
    }
    next();
  };
}
