// ¿El detector de Yape/Plin parece mudo? Lo decide solo con lo que el servidor ya sabe: en los últimos 7 días hay
// ventas anotadas a mano pero ningún aviso del celular. Es una sospecha, no una certeza: por eso el aviso pide revisar
// y no afirma que falló.
import type { ListenerStatus } from './paymentListener';

export interface RecentSalesSignal {
  window_days: number;
  listener_count: number;
  manual_count: number;
  last_listener_at: string | null;
}

export function listenerSeemsSilent(status: ListenerStatus, recent: RecentSalesSignal | null | undefined): boolean {
  if (status !== 'ACTIVE' || !recent) return false;
  return recent.manual_count > 0 && recent.listener_count === 0;
}

/** Pasos para que Android deje de apagar el servicio. Los nombres cambian según la marca del teléfono. */
export const LISTENER_FIX_STEPS: readonly string[] = [
  'Abre Ajustes › Aplicaciones › Kuota › Batería y elige «Sin restricciones» (en algunas marcas dice «No optimizar»).',
  'En Xiaomi, Huawei, Oppo, Vivo o Samsung, permite también «Inicio automático» o «Ejecutar en segundo plano» para Kuota.',
  'Vuelve a «Acceso a notificaciones»: apaga y enciende Kuota. Con el botón de abajo llegas directo.',
  'Mientras tanto, anota tus ventas con «Venta Rápida» para no perder el registro.'
];
