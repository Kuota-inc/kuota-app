// Política de integridad del dispositivo: QUÉ acciones exigen un token válido de Play Integrity.
// Un teléfono rooteado, emulado o con una app modificada puede leer su cuenta, pero no comprometer dinero:
// las acciones de esta lista se rechazan si Google no certifica el dispositivo y la app.
// El nonce que el teléfono pasa a Google lo deriva el servidor (comercio + acción): un token pedido para
// otra acción o para otro comercio no sirve aquí.
import { createHash } from 'node:crypto';
import type { Request } from 'express';
import { headerString } from './http.js';
import { verifyIntegrityToken, type IntegrityVerdict } from './playIntegrity.js';

export const INTEGRITY_PROTECTED_ACTIONS = ['CREDIT_PURCHASE', 'LINK_ISSUE'] as const;
export type IntegrityAction = (typeof INTEGRITY_PROTECTED_ACTIONS)[number];

/** Debe coincidir con `integrityNonce` del frontend (frontend/src/services/playIntegrity.ts). */
export function integrityNonce(merchantId: string, action: IntegrityAction): string {
  return createHash('sha256').update(`${merchantId}|${action}`).digest('base64url');
}

export async function checkIntegrity(
  req: Request,
  merchantId: string,
  action: IntegrityAction,
  verify: (token: string | undefined, nonce: string) => Promise<IntegrityVerdict> = verifyIntegrityToken
): Promise<IntegrityVerdict> {
  const token = headerString(req, 'x-integrity-token') || undefined;
  return verify(token, integrityNonce(merchantId, action));
}
