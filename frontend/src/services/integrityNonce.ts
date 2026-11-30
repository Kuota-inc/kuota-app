// Sin dependencias del teléfono: así se prueba con Node puro (el CI de lógica no instala paquetes).
export type IntegrityAction = 'CREDIT_PURCHASE' | 'LINK_ISSUE';

/** Mismo cálculo que el servidor (backend/src/security/integrityPolicy.ts): liga el token a esta cuenta y a esta acción. */
export async function integrityNonce(merchantId: string, action: IntegrityAction): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`${merchantId}|${action}`));
  let bin = '';
  new Uint8Array(digest).forEach((b) => (bin += String.fromCharCode(b)));
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
