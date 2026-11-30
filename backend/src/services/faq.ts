// Preguntas frecuentes del soporte. Viven en el servidor para poder corregirlas sin sacar una versión nueva del APK;
// la comisión sale de la misma configuración que usa el cobro, así la respuesta nunca contradice lo que ve el comercio.
export interface FaqItem {
  id: string;
  q: string;
  a: string;
}

export const FAQ_VERSION = '2026-11-30';

export function buildFaq(feeBps: number): FaqItem[] {
  const feePct = `${feeBps / 100} %`;
  return [
    {
      id: 'liquidacion',
      q: '¿Cuándo me llega mi plata?',
      a: 'Cuando se conecte el banco, Kuota te liquida en 48 horas hábiles. Mientras estamos en pruebas, los pagos son simulados y no mueven dinero real.'
    },
    {
      id: 'comision',
      q: '¿Cuánto cobra Kuota?',
      a: `Cobramos ${feePct} por cada cobro, con un mínimo por cobro, más IGV. Antes de generar el link ves cuánto es la comisión y cuánto recibes neto.`
    },
    {
      id: 'no-paga',
      q: '¿Qué pasa si mi cliente no paga?',
      a: 'El link vence a las 48 horas y queda como «Vencido». En Nuevo cobro puedes tocar «Regenerar link» para crear otro con el mismo monto y concepto. Si ya pagó y no lo ves, escríbenos.'
    },
    {
      id: 'akuotas',
      q: '¿Cómo funciona aKuotas!?',
      a: 'Te permite comprar a tus proveedores y pagar en cuotas. Pagando a tiempo no pagas interés: el costo que ves antes de confirmar es el que pagas.'
    },
    {
      id: 'notificaciones',
      q: '¿Kuota lee mis mensajes privados?',
      a: 'No. Solo lee las notificaciones de pago de Yape y Plin para registrar el monto recibido, y solo si tú das el permiso. Puedes apagarlo cuando quieras en tu Perfil.'
    }
  ];
}
